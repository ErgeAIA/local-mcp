import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { UI_LOCALES } from "../../src/ui/copy.js";

const require = createRequire(import.meta.url);
const {
  DEFAULT_DOWNLOAD_CONCURRENCY,
  MAX_DOWNLOAD_CONCURRENCY,
  DEFAULT_RANGE_THRESHOLD_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_MAX_DOWNLOAD_DURATION_MS,
  normalizeUpdateMirrorUrls,
  normalizeDownloadConcurrency,
  normalizeRangeThresholdBytes,
  isTrustedUpdateUrl,
  buildMirrorCandidateUrls,
  parseManifestMirrors,
  computeBackoffDelay,
  classifyDownloadFailure,
  downloadUpdatePackage,
} = require("../../src/core/update-download.cjs");
const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makePayload(size, seed = 1) {
  const buf = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = state & 0xff;
  }
  return buf;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-update-accel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(t, handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  });
  return { server: srv, origin: `http://127.0.0.1:${srv.address().port}` };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function moduleOptions(dir, overrides = {}) {
  const assetName = overrides.assetName || "LocalMCP-9.9.9-win-x64.msi";
  const destPath = path.join(dir, assetName);
  return {
    destPath,
    partPath: `${destPath}.part`,
    metaPath: `${destPath}.part.meta.json`,
    verifiedPath: `${destPath}.verified.json`,
    isTrustedUrl: () => true,
    retryBaseDelayMs: 5,
    retryMaxDelayMs: 20,
    retryJitterRatio: 0,
    stallTimeoutMs: 200,
    maxDurationMs: 4000,
    probeTimeoutMs: 500,
    log: () => {},
    ...overrides,
  };
}

function parseRangeHeader(value) {
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(value || ""));
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]) };
}

async function listDir(dir) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

test("mirror URL normalization, whitelist validation and manifest mirror parsing enforce HTTPS-only trusted sources", () => {
  assert.equal(DEFAULT_DOWNLOAD_CONCURRENCY, 6);
  assert.equal(MAX_DOWNLOAD_CONCURRENCY, 8);
  assert.equal(DEFAULT_RANGE_THRESHOLD_BYTES, 32 * 1024 * 1024);
  assert.equal(DEFAULT_STALL_TIMEOUT_MS, 60000);
  assert.equal(DEFAULT_MAX_DOWNLOAD_DURATION_MS, 30 * 60 * 1000);
  assert.equal(normalizeDownloadConcurrency(3), 3);
  assert.equal(normalizeDownloadConcurrency(99), 8);
  assert.equal(normalizeDownloadConcurrency(undefined), 6);
  assert.equal(normalizeRangeThresholdBytes(1024), 1024);
  assert.equal(normalizeRangeThresholdBytes(-1), DEFAULT_RANGE_THRESHOLD_BYTES);

  assert.deepEqual(
    normalizeUpdateMirrorUrls(["https://mirror.example/", "https://mirror.example", "https://mirror.example/local/"]),
    ["https://mirror.example", "https://mirror.example/local"]
  );
  for (const bad of [
    "http://mirror.example",
    "https://user:pass@mirror.example",
    "https://mirror.example/releases/../secret",
    "https://mirror.example/%2e%2e/secret",
    "https://mirror.example/?x=1",
    "https://mirror.example:8443",
    "ftp://mirror.example",
    "",
  ]) {
    assert.deepEqual(normalizeUpdateMirrorUrls([bad]), [], `must reject mirror: ${bad}`);
  }
  assert.deepEqual(normalizeUpdateMirrorUrls(["http://127.0.0.1:9000"]), []);
  assert.deepEqual(normalizeUpdateMirrorUrls(["http://127.0.0.1:9000"], { allowLoopback: true }), [
    "http://127.0.0.1:9000",
  ]);

  const ghRelease = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  const mirrors = ["https://mirror.example"];
  assert.equal(isTrustedUpdateUrl(ghRelease, { mirrors }), true);
  assert.equal(isTrustedUpdateUrl("https://release-assets.githubusercontent.com/github-production-release-asset/x", { mirrors }), true);
  assert.equal(isTrustedUpdateUrl("https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi", { mirrors }), true);
  for (const bad of [
    "http://github.com/ssesweb/local-mcp/releases/download/v9.9.9/a.msi",
    "http://mirror.example/releases/download/v9.9.9/a.msi",
    "https://evil.example/releases/download/v9.9.9/a.msi",
    "https://mirror.example/../secret",
    "https://github.com/someone-else/local-mcp/releases/download/v9.9.9/a.msi",
  ]) {
    assert.equal(isTrustedUpdateUrl(bad, { mirrors }), false, `must reject untrusted url: ${bad}`);
  }

  const manifestMirrors = parseManifestMirrors({
    mirrors: ["https://mirror.example", "https://evil.example", "https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi"],
  });
  assert.deepEqual(manifestMirrors, [
    "https://mirror.example",
    "https://evil.example",
    "https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi",
  ]);
  const candidates = buildMirrorCandidateUrls({
    primaryUrl: ghRelease,
    mirrors,
    manifestMirrors,
  });
  assert.deepEqual(candidates, [
    "https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi",
  ]);
  assert.equal(candidates.some((u) => u.includes("evil.example")), false);
  assert.deepEqual(parseManifestMirrors({}), []);
});

test("computeBackoffDelay uses exponential growth with cap and jitter", () => {
  const base = { baseDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0 };
  assert.equal(computeBackoffDelay(0, base), 1000);
  assert.equal(computeBackoffDelay(1, base), 2000);
  assert.equal(computeBackoffDelay(2, base), 4000);
  assert.equal(computeBackoffDelay(5, base), 32000);
  assert.equal(computeBackoffDelay(6, base), 60000);
  assert.equal(computeBackoffDelay(20, base), 60000);
  assert.equal(
    computeBackoffDelay(4, { baseDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0.2, random: () => 0.5 }),
    17600
  );
  const jittered = computeBackoffDelay(10, { baseDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0.2, random: () => 1 });
  assert.ok(jittered <= 60000 && jittered >= 60000);
});

test("update download switches from a 500 source to a healthy mirror and reports source state", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(48 * 1024, 11);
  const expectedSha = sha256(payload);
  let badHits = 0;
  let goodHits = 0;
  const bad = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    badHits += 1;
    res.writeHead(500).end("server error");
  });
  const good = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    goodHits += 1;
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payload.length) });
    res.end(payload);
  });
  const badUrl = `${bad.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const goodUrl = `${good.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const progress = [];
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: badUrl,
      candidates: [badUrl, goodUrl],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
      onProgress: (patch) => progress.push(patch),
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.sha256, expectedSha);
  assert.equal(res.currentSource, goodUrl);
  assert.equal(res.mode, "single");
  assert.equal(res.attempts, 2);
  assert.equal(badHits, 1, "failing source must not be retried when another source is available");
  assert.equal(goodHits, 1);
  assert.equal(res.triedSources.length, 1);
  assert.equal(res.triedSources[0].url, badUrl);
  assert.equal(res.triedSources[0].code, "HTTP_500");
  assert.equal(res.triedSources[0].httpStatus, 500);
  assert.deepEqual(await readFile(res.destPath), payload);
  assert.equal(existsSync(`${res.destPath}.part`), false);
  assert.equal(existsSync(`${res.destPath}.part.meta.json`), false);
  assert.ok(progress.some((p) => p.downloadSource === goodUrl && p.totalBytes === payload.length));
  assert.ok(progress.some((p) => p.retrying === true));
  assert.ok(progress.every((p) => typeof p.downloadSpeedBytesPerSec === "number"));
  assert.ok(progress.every((p) => typeof p.downloadEtaSeconds === "number"));
});

test("checksum mismatch on one source discards its data, switches source and redownloads from byte zero", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(40 * 1024, 23);
  const corrupted = Buffer.from(payload);
  for (let i = 0; i < corrupted.length; i += 1) corrupted[i] ^= 0x5a;
  const expectedSha = sha256(payload);
  let corruptHits = 0;
  const goodRangeHeaders = [];
  let goodHits = 0;
  const corrupt = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    corruptHits += 1;
    res.writeHead(200, { "content-length": String(corrupted.length) });
    res.end(corrupted);
  });
  const good = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    goodHits += 1;
    goodRangeHeaders.push(String(req.headers.range || ""));
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });
  const corruptUrl = `${corrupt.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const goodUrl = `${good.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: corruptUrl,
      candidates: [corruptUrl, goodUrl],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.currentSource, goodUrl);
  assert.equal(res.sha256, expectedSha);
  assert.equal(corruptHits, 1, "checksum-failed source must not be retried");
  assert.equal(goodHits, 1);
  assert.equal(goodRangeHeaders[0], "", "next source must restart from byte zero, not resume poisoned data");
  assert.deepEqual(await readFile(res.destPath), payload);
  const corruptEntry = res.triedSources.find((s) => s.url === corruptUrl);
  assert.equal(corruptEntry.code, "CHECKSUM_MISMATCH");
  assert.match(corruptEntry.message, /SHA-256/);
  const dirFiles = await listDir(dir);
  assert.equal(dirFiles.some((name) => name.includes(".part")), false);

  // All sources corrupted -> aggregate checksum error listing each source.
  const dir2 = await tempDir(t);
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir2, {
          rawUrl: corruptUrl,
          candidates: [corruptUrl, `${corrupt.origin}/mirror.msi`],
          expectedSha256: expectedSha,
          expectedTotalBytes: payload.length,
          concurrency: 1,
        })
      ),
    (err) => {
      assert.equal(err.code, "CHECKSUM_MISMATCH");
      assert.match(err.message, /SHA-256/);
      assert.equal(err.sources.length, 2);
      assert.ok(err.sources.every((s) => s.code === "CHECKSUM_MISMATCH"));
      assert.equal(err.action, "switch_source");
      assert.ok(err.actions.includes("open_browser"));
      assert.ok(err.actions.includes("copy_checksum"));
      return true;
    }
  );
  const files2 = await listDir(dir2);
  assert.equal(files2.some((name) => name.endsWith(".part") || name.endsWith(".verified.json")), false);
});

test("all sources failing returns an actionable aggregate error with per-source reasons and no 4xx retry", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(1024, 31);
  let hitsA = 0;
  let hitsB = 0;
  const a = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    hitsA += 1;
    res.writeHead(404).end("missing");
  });
  const b = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    hitsB += 1;
    res.writeHead(403).end("forbidden");
  });
  const urlA = `${a.origin}/asset.msi`;
  const urlB = `${b.origin}/asset.msi`;
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: urlA,
          candidates: [urlA, urlB],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          maxDurationMs: 1000,
        })
      ),
    (err) => {
      assert.equal(err.name, "UpdateDownloadError");
      assert.equal(err.code, "HTTP_403");
      assert.equal(err.url, urlA);
      assert.equal(err.source, urlB);
      assert.equal(err.httpStatus, 403);
      assert.equal(err.attempt, 2);
      assert.equal(typeof err.action, "string");
      assert.ok(err.action.length > 0);
      assert.ok(err.actions.includes("open_browser"));
      assert.ok(err.actions.includes("copy_checksum"));
      assert.equal(err.sources.length, 2);
      assert.deepEqual(
        err.sources.map((s) => [s.url, s.code, s.httpStatus]),
        [
          [urlA, "HTTP_404", 404],
          [urlB, "HTTP_403", 403],
        ]
      );
      assert.match(err.message, /HTTP 404/);
      assert.match(err.message, /HTTP 403/);
      assert.ok(err.message.includes(urlA));
      assert.ok(err.message.includes(urlB));
      return true;
    }
  );
  assert.equal(hitsA, 1, "404 must not be retried");
  assert.equal(hitsB, 1, "403 must not be retried");
});

test("retry policy retries 408/429/5xx with backoff and stalls with Range resume, but never 4xx", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(36 * 1024, 41);
  const expectedSha = sha256(payload);
  const statuses = [408, 429, 500];
  const seenAt = [];
  let idx = 0;
  const flaky = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    seenAt.push(Date.now());
    if (idx < statuses.length) {
      const status = statuses[idx];
      idx += 1;
      res.writeHead(status).end("retry me");
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const flakyUrl = `${flaky.origin}/asset.msi`;
  const retries = [];
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: flakyUrl,
      candidates: [flakyUrl],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
      retryBaseDelayMs: 20,
      retryMaxDelayMs: 40,
      retryJitterRatio: 0,
      onRetry: (info) => retries.push(info),
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 4);
  assert.deepEqual(retries.map((r) => r.code), ["HTTP_408", "HTTP_429", "HTTP_500"]);
  assert.deepEqual(retries.map((r) => r.delayMs), [20, 40, 40]);
  assert.ok(seenAt.length === 4);

  // 404 is not retried.
  const dir404 = await tempDir(t);
  let notFoundHits = 0;
  const notFound = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    notFoundHits += 1;
    res.writeHead(404).end("nope");
  });
  const notFoundUrl = `${notFound.origin}/asset.msi`;
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir404, {
          rawUrl: notFoundUrl,
          candidates: [notFoundUrl],
          expectedSha256: expectedSha,
          expectedTotalBytes: payload.length,
          concurrency: 1,
          retryBaseDelayMs: 5,
        })
      ),
    (err) => {
      assert.equal(err.code, "HTTP_404");
      assert.equal(err.httpStatus, 404);
      assert.equal(err.attempt, 1);
      assert.equal(err.action, "open_browser");
      assert.ok(err.actions.includes("open_browser"));
      return true;
    }
  );
  assert.equal(notFoundHits, 1);

  // Stall timeout aborts a hung stream, retries and resumes from the partial offset.
  const dirStall = await tempDir(t);
  const stallRanges = [];
  let stallHits = 0;
  const stalling = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length), "accept-ranges": "bytes" }).end();
      return;
    }
    stallHits += 1;
    const rangeHeader = String(req.headers.range || "");
    stallRanges.push(rangeHeader);
    if (stallHits === 1) {
      const partial = payload.subarray(0, 1000);
      res.writeHead(200, {
        "content-length": String(payload.length),
        "accept-ranges": "bytes",
        etag: '"stall-etag"',
      });
      res.write(partial);
      return;
    }
    const resumeMatch = /^bytes=(\d+)-$/.exec(rangeHeader);
    assert.ok(resumeMatch, `expected open-ended range resume, got: ${rangeHeader}`);
    const start = Number(resumeMatch[1]);
    const slice = payload.subarray(start);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
      "content-length": String(slice.length),
      etag: '"stall-etag"',
    });
    res.end(slice);
  });
  const stallUrl = `${stalling.origin}/asset.msi`;
  const stallRes = await downloadUpdatePackage(
    moduleOptions(dirStall, {
      rawUrl: stallUrl,
      candidates: [stallUrl],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
      stallTimeoutMs: 90,
      retryBaseDelayMs: 5,
      maxDurationMs: 3000,
    })
  );
  assert.equal(stallRes.ok, true);
  assert.equal(stallRes.attempts, 2);
  assert.deepEqual(stallRanges, ["", "bytes=1000-"]);
  assert.deepEqual(await readFile(stallRes.destPath), payload);
});

test("total duration cap bounds endless retries and still lists per-source failure reasons", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(1024, 53);
  let hits = 0;
  const failing = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    hits += 1;
    res.writeHead(503).end("unavailable");
  });
  const url = `${failing.origin}/asset.msi`;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: url,
          candidates: [url],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          maxDurationMs: 160,
          retryBaseDelayMs: 20,
          retryMaxDelayMs: 40,
          retryJitterRatio: 0,
        })
      ),
    (err) => {
      assert.equal(err.code, "TOTAL_DURATION_EXCEEDED");
      assert.ok(err.attempt > 1);
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].url, url);
      assert.equal(err.sources[0].code, "HTTP_503");
      assert.match(err.message, /超时/);
      assert.match(err.message, /HTTP 503/);
      assert.ok(err.actions.includes("retry"));
      assert.ok(err.actions.includes("open_browser"));
      return true;
    }
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 3000, `duration cap took too long: ${elapsed}ms`);
  assert.ok(hits > 1);
});

test("large packages download with concurrent Range segments, merge in order and verify SHA-256", async (t) => {
  const dir = await tempDir(t);
  const total = 256 * 1024;
  const payload = makePayload(total, 67);
  const expectedSha = sha256(payload);
  const ranges = [];
  let active = 0;
  let maxActive = 0;
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const range = parseRangeHeader(req.headers.range);
    if (!range) {
      res.writeHead(200, { "content-length": String(total) }).end(payload);
      return;
    }
    active += 1;
    maxActive = Math.max(maxActive, active);
    ranges.push(range);
    setTimeout(() => {
      active -= 1;
      const slice = payload.subarray(range.start, range.end + 1);
      res.writeHead(206, {
        "content-range": `bytes ${range.start}-${range.end}/${total}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
    }, 25);
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const progress = [];
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: url,
      candidates: [url],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 32 * 1024,
      concurrency: 4,
      onProgress: (patch) => progress.push(patch),
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, "segmented");
  assert.equal(res.sha256, expectedSha);
  assert.ok(maxActive >= 2, `expected concurrent segment requests, maxActive=${maxActive}`);
  assert.equal(ranges.length, 4);
  const sorted = [...ranges].sort((x, y) => x.start - y.start);
  assert.deepEqual(
    sorted.map((r) => [r.start, r.end]),
    [
      [0, 65535],
      [65536, 131071],
      [131072, 196607],
      [196608, 262143],
    ]
  );
  assert.deepEqual(await readFile(res.destPath), payload);
  const files = await listDir(dir);
  assert.deepEqual(files, ["LocalMCP-9.9.9-win-x64.msi"]);
  assert.ok(progress.some((p) => p.downloadMode === "segmented"));
  assert.ok(progress.some((p) => p.downloading && p.totalBytes === total && p.downloadedBytes > 0));
});

test("interrupted segment retries independently with Range resume while other segments finish", async (t) => {
  const dir = await tempDir(t);
  const total = 192 * 1024;
  const payload = makePayload(total, 71);
  const expectedSha = sha256(payload);
  const rangeHeaders = [];
  let dropped = false;
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    rangeHeaders.push(rangeHeader);
    const range = parseRangeHeader(rangeHeader);
    if (!range) {
      res.writeHead(200, { "content-length": String(total) }).end(payload);
      return;
    }
    const slice = payload.subarray(range.start, range.end + 1);
    if (range.start === 131072 && !dropped) {
      dropped = true;
      res.writeHead(206, {
        "content-range": `bytes ${range.start}-${range.end}/${total}`,
        "content-length": String(slice.length),
      });
      res.write(slice.subarray(0, 20000), () => {
        setTimeout(() => {
          try {
            req.socket.destroy();
          } catch {}
        }, 15);
      });
      return;
    }
    res.writeHead(206, {
      "content-range": `bytes ${range.start}-${range.end}/${total}`,
      "content-length": String(slice.length),
    });
    res.end(slice);
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: url,
      candidates: [url],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 3,
      retryBaseDelayMs: 8,
      retryMaxDelayMs: 16,
      segmentRetryLimit: 4,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, "segmented");
  assert.equal(res.sha256, expectedSha);
  assert.ok(rangeHeaders.includes("bytes=151072-196607"), `expected resumed segment range, saw ${rangeHeaders.join(", ")}`);
  assert.deepEqual(await readFile(res.destPath), payload);
});

test("server without Range support falls back to a single connection", async (t) => {
  const payload = makePayload(128 * 1024, 83);
  const expectedSha = sha256(payload);

  // Variant A: honest server without Accept-Ranges.
  const dirA = await tempDir(t);
  const requestsA = [];
  const honest = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    requestsA.push(String(req.headers.range || ""));
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const urlA = `${honest.origin}/asset.msi`;
  const resA = await downloadUpdatePackage(
    moduleOptions(dirA, {
      rawUrl: urlA,
      candidates: [urlA],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 4,
    })
  );
  assert.equal(resA.mode, "single");
  assert.equal(resA.ok, true);
  assert.ok(requestsA.some((h) => h === ""), "single fallback must issue a plain GET without Range");

  // Variant B: HEAD advertises Accept-Ranges but GET Range is ignored (200 full body).
  const dirB = await tempDir(t);
  const requestsB = [];
  const liar = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    requestsB.push(rangeHeader);
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const urlB = `${liar.origin}/asset.msi`;
  const resB = await downloadUpdatePackage(
    moduleOptions(dirB, {
      rawUrl: urlB,
      candidates: [urlB],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 4,
    })
  );
  assert.equal(resB.mode, "single");
  assert.equal(resB.ok, true);
  assert.ok(requestsB.some((h) => h.startsWith("bytes=")), "segmented attempt should have probed with Range first");
  assert.ok(requestsB.some((h) => h === ""), "fallback must finish with a plain single GET");
  assert.deepEqual(await readFile(resB.destPath), payload);
});

test("segmented progress persists across restart: new invocation resumes each segment from disk state", async (t) => {
  const dir = await tempDir(t);
  const total = 192 * 1024;
  const payload = makePayload(total, 97);
  const expectedSha = sha256(payload);
  const firstServer = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const range = parseRangeHeader(req.headers.range);
    if (!range) {
      res.writeHead(200, { "content-length": String(total) }).end(payload);
      return;
    }
    const slice = payload.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      "content-range": `bytes ${range.start}-${range.end}/${total}`,
      "content-length": String(slice.length),
    });
    res.write(slice.subarray(0, 12000));
  });
  const url1 = `${firstServer.origin}/asset.msi`;
  const opts = moduleOptions(dir, {
    rawUrl: url1,
    candidates: [url1],
    expectedSha256: expectedSha,
    expectedTotalBytes: total,
    rangeThresholdBytes: 16 * 1024,
    concurrency: 3,
    stallTimeoutMs: 5000,
    maxDurationMs: 10000,
  });
  const controller = new AbortController();
  let aborted = false;
  await assert.rejects(
    () =>
      downloadUpdatePackage({
        ...opts,
        signal: controller.signal,
        onProgress: (patch) => {
          if (!aborted && patch.downloadMode === "segmented" && patch.downloadedBytes >= 30000) {
            aborted = true;
            setTimeout(() => controller.abort(), 40);
          }
        },
      }),
    (err) => {
      assert.equal(err.downloadCode, "CANCELLED");
      return true;
    }
  );
  const meta = JSON.parse(await readFile(opts.metaPath, "utf8"));
  assert.equal(meta.mode, "segmented");
  assert.equal(meta.segmentCount, 3);
  const persistedSizes = [];
  for (let i = 0; i < 3; i += 1) {
    const segPath = `${opts.partPath}.seg${i}`;
    assert.equal(existsSync(segPath), true, `segment ${i} must survive cancellation/restart`);
    persistedSizes.push((await stat(segPath)).size);
  }
  assert.ok(persistedSizes.every((size) => size > 0));

  const resumeRanges = [];
  const secondServer = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    resumeRanges.push(rangeHeader);
    const range = parseRangeHeader(rangeHeader);
    const slice = payload.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      "content-range": `bytes ${range.start}-${range.end}/${total}`,
      "content-length": String(slice.length),
    });
    res.end(slice);
  });
  const url2 = `${secondServer.origin}/asset.msi`;
  const second = await downloadUpdatePackage({
    ...moduleOptions(dir, {
      rawUrl: url1,
      candidates: [url2],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 3,
    }),
  });
  assert.equal(second.ok, true);
  assert.equal(second.mode, "segmented");
  assert.equal(second.sha256, expectedSha);
  const segLen = Math.ceil(total / 3);
  for (let i = 0; i < 3; i += 1) {
    const start = i * segLen;
    const end = Math.min(total, start + segLen) - 1;
    const expectedRange = `bytes=${start + persistedSizes[i]}-${end}`;
    assert.ok(
      resumeRanges.includes(expectedRange),
      `segment ${i} must resume from persisted bytes (${expectedRange}); saw ${resumeRanges.join(", ")}`
    );
  }
  assert.deepEqual(await readFile(second.destPath), payload);
  assert.deepEqual(await listDir(dir), ["LocalMCP-9.9.9-win-x64.msi"]);
});

test("RuntimeManager settings default to legacy behavior, normalize mirror/concurrency knobs, and accept hot-synced config", async (t) => {
  const dir = await tempDir(t);
  const manager = new RuntimeManager(REPO_ROOT, { dataDir: dir, mode: "installed" });
  t.after(() => manager.dispose());
  assert.equal(manager.downloadStallTimeoutMs, 60000);
  assert.deepEqual(manager.settings.updateMirrorUrls, []);
  assert.equal(manager.getUpdateMirrorUrls().length, 0);
  assert.equal(manager.getUpdateDownloadConcurrency(), 6);
  assert.equal(manager.getUpdateDownloadRangeThresholdBytes(), 32 * 1024 * 1024);
  assert.equal(manager.getUpdateDownloadMaxDurationMs(), 30 * 60 * 1000);
  assert.equal(manager.getUpdateDownloadBandwidthLimitBytesPerSec(), 0);
  assert.deepEqual(normalizeUpdateMirrorUrls(manager.settings.updateMirrorUrls), []);
  const ghReleaseDefault = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  assert.deepEqual(manager.getReleaseDownloadCandidates(ghReleaseDefault), [
    "https://dl.localmcp.net/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi",
    ghReleaseDefault,
  ]);

  await mkdir(path.dirname(manager.settingsPath), { recursive: true });
  await writeFile(
    manager.settingsPath,
    JSON.stringify({
      updateMirrorUrls: ["http://insecure.example", "https://mirror.example/", "https://mirror.example"],
      updateDownloadConcurrency: 99,
      updateDownloadRangeThresholdBytes: 12345,
      updateDownloadMaxDurationMs: 600000,
      updateDownloadBandwidthLimitBytesPerSec: 500000,
    }),
    "utf8"
  );
  manager.syncSettingsFromDiskIfChanged({ emit: false });
  assert.deepEqual(manager.getUpdateMirrorUrls(), ["https://mirror.example"]);
  assert.equal(manager.settings.updateDownloadConcurrency, 8);
  assert.equal(manager.getUpdateDownloadRangeThresholdBytes(), 12345);
  assert.equal(manager.getUpdateDownloadMaxDurationMs(), 600000);
  assert.equal(manager.getUpdateDownloadBandwidthLimitBytesPerSec(), 500000);

  const ghRelease = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  manager.updateInfo = { ...manager.updateInfo, mirrors: ["https://evil.example", "https://mirror.example"] };
  const candidates = manager.getReleaseDownloadCandidates(ghRelease, { includeManifestMirrors: true });
  assert.ok(candidates.includes("https://dl.localmcp.net/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi"));
  assert.ok(candidates.includes(ghRelease));
  assert.ok(candidates.includes("https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi"));
  assert.equal(candidates.some((u) => u.includes("evil.example")), false);
  assert.equal(manager.isTrustedUpdateDownloadUrl("http://mirror.example/x.msi"), false);
  assert.equal(manager.isTrustedUpdateDownloadUrl("https://evil.example/x.msi"), false);
  assert.equal(
    manager.isTrustedUpdateDownloadUrl("https://mirror.example/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi"),
    true
  );

  const strictManager = new RuntimeManager(REPO_ROOT, {
    dataDir: await tempDir(t),
    mode: "installed",
    updateMirrorUrls: ["http://127.0.0.1:9123", "https://mirror.example"],
  });
  t.after(() => strictManager.dispose());
  assert.deepEqual(strictManager.getUpdateMirrorUrls(), ["https://mirror.example"]);
});

test("RuntimeManager falls back from GitHub source to configured loopback mirror and records progress/source state", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(48 * 1024, 101);
  const expectedSha = sha256(payload);
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.9-mac-arm64.zip" : "LocalMCP-9.9.9-win-x64.msi";
  let primaryGets = 0;
  let mirrorGets = 0;
  const primary = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    primaryGets += 1;
    res.writeHead(500).end("primary down");
  });
  const mirror = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => res.writeHead(200, { "content-length": String(payload.length) }).end(), 60);
      return;
    }
    mirrorGets += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });
  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: dir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    enableMacPrestage: false,
    enableWinPrestage: false,
    enableAppDeltaPrestage: false,
    updateMirrorUrls: [mirror.origin],
    downloadRaceTimeoutMs: 1000,
    downloadRaceGraceMs: 120,
    downloadRetryBaseDelayMs: 5,
    downloadRetryMaxDelayMs: 10,
    updateDownloadConcurrency: 4,
  });
  t.after(() => manager.dispose());
  const primaryUrl = `${primary.origin}/${assetName}`;
  const mirrorUrl = `${mirror.origin}/${assetName}`;
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.9",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: primaryUrl,
    checksumsUrl: `${mirror.origin}/SHA256SUMS.txt`,
    expectedBytes: payload.length,
    sha256Map: { [assetName]: expectedSha },
  };
  const snapshots = [];
  manager.on("state", (snap) => {
    const info = snap?.updateInfo;
    if (info && (info.downloading || info.verifying)) snapshots.push({ ...info });
  });
  const result = await manager.downloadAndPrepareUpdate({ force: true, forceFull: true });
  assert.equal(result.ok, true);
  assert.equal(result.sha256, expectedSha);
  assert.ok(primaryGets >= 1);
  assert.ok(mirrorGets >= 1);
  assert.equal(manager.updateInfo.downloadError, null);
  assert.equal(manager.updateInfo.error, "");
  assert.equal(manager.updateInfo.readyToApply, true);
  assert.ok(String(manager.updateInfo.downloadSource || "").startsWith(mirror.origin));
  assert.equal(manager.updateInfo.downloadTriedSources.length, 1);
  assert.equal(manager.updateInfo.downloadTriedSources[0].url, primaryUrl);
  assert.equal(manager.updateInfo.downloadTriedSources[0].code, "HTTP_500");
  assert.match(String(manager.updateInfo.lastSourceSwitchReason || ""), /HTTP 500/);
  assert.ok(snapshots.length >= 1);
  assert.ok(snapshots.some((s) => typeof s.downloadSpeedBytesPerSec === "number"));
  assert.ok(snapshots.some((s) => Number(s.totalBytes) === payload.length));
  const snapshot = manager.getSnapshot();
  assert.equal(snapshot.updateInfo.downloadSource, manager.updateInfo.downloadSource);
  assert.equal(snapshot.settings.updateMirrorUrls[0], mirror.origin);
  assert.equal(snapshot.settings.updateDownloadConcurrency, 4);
});

test("RuntimeManager surfaces actionable download errors and retryUpdateDownload rotates to another source", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(32 * 1024, 113);
  const expectedSha = sha256(payload);
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.8-mac-arm64.zip" : "LocalMCP-9.9.8-win-x64.msi";
  const stateA = { fail: true, gets: 0 };
  const stateB = { fail: true, gets: 0 };
  const serverA = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    stateA.gets += 1;
    if (stateA.fail) {
      res.writeHead(503).end("down");
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => res.writeHead(200, { "content-length": String(payload.length) }).end(), 30);
      return;
    }
    stateB.gets += 1;
    res.writeHead(503).end("down");
  });
  const urlA = `${serverA.origin}/${assetName}`;
  const urlB = `${serverB.origin}/${assetName}`;
  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: dir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    enableMacPrestage: false,
    enableWinPrestage: false,
    enableAppDeltaPrestage: false,
    buildDownloadCandidatesFn: (u) => (u === urlA ? [urlA, urlB] : [u]),
    downloadRaceTimeoutMs: 1000,
    downloadRaceGraceMs: 100,
    downloadRetryBaseDelayMs: 15,
    downloadRetryMaxDelayMs: 30,
    downloadRetryJitterRatio: 0,
    updateDownloadMaxDurationMs: 180,
  });
  t.after(() => manager.dispose());
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.8",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: urlA,
    expectedBytes: payload.length,
    sha256Map: { [assetName]: expectedSha },
  };
  await assert.rejects(() => manager.downloadAndPrepareUpdate({ force: true, forceFull: true }), /更新包下载/);
  const dlError = manager.updateInfo.downloadError;
  assert.ok(dlError, "failed download must store actionable error object");
  assert.equal(dlError.code, "TOTAL_DURATION_EXCEEDED");
  assert.equal(dlError.url, urlA);
  assert.ok(typeof dlError.source === "string" && dlError.source.length > 0);
  assert.equal(typeof dlError.httpStatus, "number");
  assert.ok(dlError.attempt >= 2);
  assert.ok(typeof dlError.action === "string" && dlError.action.length > 0);
  assert.ok(Array.isArray(dlError.actions) && dlError.actions.includes("open_browser"));
  assert.ok(Array.isArray(dlError.sources) && dlError.sources.length === 2);
  assert.ok(dlError.sources.every((s) => s.code === "HTTP_503"));
  assert.equal(manager.updateInfo.downloading, false);
  assert.equal(manager.updateInfo.retrying, false);
  assert.equal(manager.updateInfo.verifying, false);
  assert.match(manager.updateInfo.error, /下载或预检失败/);

  stateA.fail = false;
  const retryRes = await manager.retryUpdateDownload();
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.sha256, expectedSha);
  assert.equal(manager.updateInfo.readyToApply, true);
  assert.equal(manager.updateInfo.downloadError, null);
  assert.equal(manager.updateInfo.error, "");
});

test("UI copy locales include download progress, retry and actionable error labels", () => {
  const requiredKeys = [
    "updateModeHotWithSize",
    "updateModeFullWithSize",
    "downloadSpeedLabel",
    "downloadEtaLabel",
    "downloadEtaUnknown",
    "downloadSourceLabel",
    "downloadAttemptLabel",
    "switchSourceRetryBtn",
    "browserDownloadBtn",
    "copyChecksumBtn",
    "copiedChecksumToast",
    "downloadFailedTitle",
  ];
  for (const [code, copy] of Object.entries(UI_LOCALES)) {
    const about = copy.desktop?.about || {};
    for (const key of requiredKeys) {
      assert.ok(typeof about[key] === "string" && about[key].trim().length > 0, `${key} missing in locale ${code}`);
    }
    assert.ok(about.updateModeHotWithSize.includes("{size}"));
  }
});

test("hot delta downloads use the same multi-source retry path and keep hot mode", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(40 * 1024, 127);
  const expectedSha = sha256(payload);
  const assetName = "LocalMCP-9.9.6-app.zip";
  const state = { aGets: 0, bGets: 0 };
  const serverA = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    state.aGets += 1;
    res.writeHead(503).end("delta source down");
  });
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => res.writeHead(200, { "content-length": String(payload.length) }).end(), 30);
      return;
    }
    state.bGets += 1;
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const urlA = `${serverA.origin}/${assetName}`;
  const urlB = `${serverB.origin}/${assetName}`;
  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: dir,
    mode: "installed",
    isBundled: true,
    allowLoopbackPatchForTests: true,
    enableAppDeltaPrestage: true,
    enableMacPrestage: false,
    enableWinPrestage: false,
    buildDownloadCandidatesFn: (u) => (u === urlA ? [urlA, urlB] : [u]),
    prestageAppDeltaFn: async ({ stageDir }) => {
      await mkdir(path.join(stageDir, "desktop"), { recursive: true });
      await mkdir(path.join(stageDir, "src"), { recursive: true });
      await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ version: "9.9.6" }), "utf8");
      await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// staged", "utf8");
      await writeFile(path.join(stageDir, "src", "server.js"), "// staged", "utf8");
      return { ok: true, stageDir, stagedAppDir: stageDir };
    },
    downloadRaceTimeoutMs: 1000,
    downloadRaceGraceMs: 100,
    downloadRetryBaseDelayMs: 5,
    downloadRetryMaxDelayMs: 10,
  });
  t.after(() => manager.dispose());
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.6",
    hasUpdate: true,
    updateMode: "hot",
    downloadUrl: urlA,
    appDeltaUrl: urlA,
    appDeltaSha256: expectedSha,
    expectedBytes: payload.length,
    sha256Map: { [assetName]: expectedSha },
  };
  const res = await manager.downloadAndPrepareUpdate({ force: true });
  assert.equal(res.ok, true);
  assert.equal(res.updateMode, "hot");
  assert.equal(res.sha256, expectedSha);
  assert.ok(res.stagedAppDirPath);
  assert.equal(state.aGets, 1);
  assert.equal(state.bGets, 1);
  assert.equal(manager.updateInfo.updateMode, "hot");
  assert.equal(manager.updateInfo.expectedBytes, payload.length);
  assert.equal(manager.updateInfo.downloadError, null);
  assert.ok(manager.updateInfo.downloadTriedSources.some((s) => s.url === urlA && s.code === "HTTP_503"));
});

test("manifest mirrors field is parsed into update state and only trusted mirrors enter candidate list", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(2048, 131);
  let origin = "";
  const server = await listen(t, (req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.5",
          notes: ["mirror manifest test"],
          releasePage: `${origin}/release`,
          mirrors: ["https://mirror.example", "https://evil.example"],
          downloads: {
            winSetup: `${origin}/LocalMCP-9.9.5-win-x64.msi`,
            macZip: `${origin}/LocalMCP-9.9.5-mac-arm64.zip`,
          },
        })
      );
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  origin = server.origin;
  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: dir,
    mode: "installed",
    isBundled: true,
    allowLoopbackPatchForTests: true,
    updateSources: [`${origin}/version.json`],
    updateMirrorUrls: ["https://mirror.example"],
  });
  t.after(() => manager.dispose());
  const info = await manager.checkForUpdates({ silent: false });
  assert.equal(info.hasUpdate, true);
  assert.deepEqual(info.mirrors, ["https://mirror.example", "https://evil.example"]);
  const assetName = path.basename(new URL(info.downloadUrl).pathname);
  const candidates = manager.getReleaseDownloadCandidates(info.downloadUrl, { includeManifestMirrors: true });
  assert.ok(candidates.includes(`https://mirror.example/${assetName}`));
  assert.equal(candidates.some((u) => u.includes("evil.example")), false);
});

test("pruneDownloadedUpdates retains live segmented artifacts and removes outdated or orphan segment files", async (t) => {
  const dir = await tempDir(t);
  const manager = new RuntimeManager(REPO_ROOT, { dataDir: dir, mode: "installed" });
  t.after(() => manager.dispose());
  await mkdir(manager.downloadsDir, { recursive: true });
  const outdatedSeg = path.join(manager.downloadsDir, "LocalMCP-0.0.1-win-x64.msi.part.seg0");
  const freshSeg = path.join(manager.downloadsDir, "LocalMCP-99.8.8-win-x64.msi.part.seg0");
  const freshMeta = path.join(manager.downloadsDir, "LocalMCP-99.8.8-win-x64.msi.part.meta.json");
  const orphanMeta = path.join(manager.downloadsDir, "LocalMCP-99.7.7-win-x64.msi.part.meta.json");
  await writeFile(outdatedSeg, "old-segment");
  await writeFile(freshSeg, "fresh-segment");
  await writeFile(freshMeta, JSON.stringify({ mode: "segmented", url: "https://example.invalid/a" }));
  await writeFile(orphanMeta, JSON.stringify({ mode: "segmented", url: "https://example.invalid/b" }));
  const res = manager.pruneDownloadedUpdates({ scanDirs: [manager.downloadsDir] });
  assert.ok(res.removed.includes(outdatedSeg));
  assert.ok(res.removed.includes(orphanMeta));
  assert.ok(res.kept.includes(freshSeg));
  assert.ok(res.kept.includes(freshMeta));
});
