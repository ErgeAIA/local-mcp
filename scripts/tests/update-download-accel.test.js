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
  formatDurationLimitMs,
  classifyDownloadFailure,
  sanitizeDownloadErrorUrl,
  downloadUpdatePackage,
} = require("../../src/core/update-download.cjs");
const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");
const nodeFs = require("node:fs");
const { Writable } = require("node:stream");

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
      // Multi-source aggregate message stays brief; the checksum detail lives in `sources`.
      assert.match(err.message, /已尝试 2 个源/);
      assert.match(err.message, /CHECKSUM_MISMATCH/);
      assert.equal(err.sources.length, 2);
      assert.ok(err.sources.every((s) => s.code === "CHECKSUM_MISMATCH"));
      assert.ok(err.sources.every((s) => /SHA-256/.test(s.message)));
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
      assert.match(err.message, /已尝试 2 个源: HTTP 404, HTTP 403/);
      assert.equal(err.message.includes(urlA), false, "multi-source summary must stay brief and leave URLs to sources[]");
      assert.equal(err.message.includes(urlB), false);
      assert.match(err.sources[0].message, /HTTP 404/);
      assert.match(err.sources[1].message, /HTTP 403/);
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
  let phase = "partial";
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
    const slice = payload.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      "content-range": `bytes ${range.start}-${range.end}/${total}`,
      "content-length": String(slice.length),
    });
    res.write(slice.subarray(0, phase === "partial" ? 12000 : slice.length));
  });
  const url1 = `${server.origin}/asset.msi`;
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
  assert.equal(meta.activeUrl, url1);
  const persistedSizes = [];
  for (let i = 0; i < 3; i += 1) {
    const segPath = `${opts.partPath}.seg${i}`;
    assert.equal(existsSync(segPath), true, `segment ${i} must survive cancellation/restart`);
    persistedSizes.push((await stat(segPath)).size);
  }
  assert.ok(persistedSizes.every((size) => size > 0));

  phase = "full";
  const resumeRanges = [];
  const second = await downloadUpdatePackage({
    ...moduleOptions(dir, {
      rawUrl: url1,
      candidates: [url1],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 3,
      onProgress: () => {},
    }),
    fetchImpl: (input, init) => {
      if (init?.headers?.Range) resumeRanges.push(String(init.headers.Range));
      return fetch(input, init);
    },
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
    "updateErrorTitle",
  ];
  for (const [code, copy] of Object.entries(UI_LOCALES)) {
    const about = copy.desktop?.about || {};
    for (const key of requiredKeys) {
      assert.ok(typeof about[key] === "string" && about[key].trim().length > 0, `${key} missing in locale ${code}`);
    }
    assert.ok(about.updateModeHotWithSize.includes("{size}"));
    assert.equal(Object.hasOwn(about, "checkFailedTitle"), false, `obsolete checkFailedTitle key still present in locale ${code}`);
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

test("duration limit formatting uses milliseconds or one decimal instead of rounding sub-second caps", () => {
  assert.equal(formatDurationLimitMs(0), "1ms");
  assert.equal(formatDurationLimitMs(160), "160ms");
  assert.equal(formatDurationLimitMs(999), "999ms");
  assert.equal(formatDurationLimitMs(1000), "1s");
  assert.equal(formatDurationLimitMs(1500), "1.5s");
  assert.equal(formatDurationLimitMs(30 * 60 * 1000), "1800s");
});

test("total duration deadline keeps a source's earlier HTTP status when the in-flight attempt is aborted", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(4096, 137);
  let gets = 0;
  const held = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    gets += 1;
    if (gets === 1) {
      res.writeHead(503).end("unavailable");
      return;
    }
    // Second attempt stays in flight until the total-duration deadline aborts it.
    held.push(res);
    res.writeHead(200, { "content-length": String(payload.length) });
    res.write(payload.subarray(0, 16));
  });
  t.after(() => {
    for (const res of held) {
      try {
        res.destroy();
      } catch {}
    }
  });
  const url = `${server.origin}/asset.msi`;
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: url,
          candidates: [url],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          stallTimeoutMs: 5000,
          maxDurationMs: 220,
          retryBaseDelayMs: 10,
          retryMaxDelayMs: 20,
          retryJitterRatio: 0,
        })
      ),
    (err) => {
      assert.equal(err.code, "TOTAL_DURATION_EXCEEDED");
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].url, url);
      assert.equal(err.sources[0].code, "HTTP_503", "deadline abort must not replace the recorded HTTP status");
      assert.equal(err.sources[0].httpStatus, 503);
      assert.equal(err.sources[0].timedOut, true, "deadline abort must flag the source record as timedOut");
      assert.match(err.message, /超时/);
      assert.match(err.message, /HTTP 503/);
      const aggregateMentions = (err.message.match(/总时长上限/g) || []).length;
      assert.equal(aggregateMentions, 1, `aggregate message must mention the duration limit once, got: ${err.message}`);
      return true;
    }
  );
  assert.ok(gets >= 2, `expected an in-flight retry at deadline, got ${gets} requests`);
});

test("disk write failure (unwritable target) stops after one request with DISK_WRITE_FAILED and no progress growth", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(64 * 1024, 139);
  const expectedSha = sha256(payload);
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const partPath = `${destPath}.part`;
  await mkdir(partPath, { recursive: true }); // part path is a directory -> write stream open fails
  let gets = 0;
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    gets += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.write(payload.subarray(0, 8192));
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const progress = [];
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: url,
          candidates: [url],
          expectedSha256: expectedSha,
          expectedTotalBytes: payload.length,
          concurrency: 1,
          onProgress: (patch) => progress.push(patch),
        })
      ),
    (err) => {
      assert.equal(err.code, "DISK_WRITE_FAILED");
      assert.equal(err.retryable, false);
      assert.equal(err.action, "retry");
      assert.ok(err.actions.includes("retry"));
      assert.ok(err.actions.includes("open_browser"));
      assert.equal(err.actions.includes("switch_source"), false, "disk failures must not offer source switching");
      assert.match(err.message, /写入更新包失败/);
      assert.equal(err.message.includes(dir), false, "error message must not leak absolute local paths");
      assert.equal(err.message.includes(partPath), false);
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].code, "DISK_WRITE_FAILED");
      return true;
    }
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `disk write failure should abort quickly, took ${elapsed}ms`);
  assert.equal(gets, 1, "disk write failure must not be retried as a network error");
  const countAtFailure = progress.length;
  await delay(80);
  assert.equal(progress.length, countAtFailure, "progress must stop growing after a write failure");
  assert.equal(existsSync(destPath), false);
});

test("injected mid-stream write error (ENOSPC) cancels the response body and stops progress", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(512 * 1024, 149);
  const expectedSha = sha256(payload);
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const partPath = `${destPath}.part`;
  // The server withholds the remainder of the file once it has handed the client enough bytes to
  // fail its write (> 64 KiB): it never calls res.end(). How many bytes res.write() accepted is not
  // a cancellation signal, because that depends on kernel socket buffers: on Linux/macOS loopback
  // the buffers absorb the whole 512 KiB payload in the first synchronous pump before the client's
  // ENOSPC abort can travel back (Windows' smaller send buffer is why the old byte-count assertion
  // only passed there). Holding the response open makes client cancellation observable on every OS.
  const SERVED_PREFIX_BYTES = 256 * 1024;
  let gets = 0;
  let serverSent = 0;
  let serverSawClientAbort = false;
  const abortWaiters = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    gets += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.on("close", () => {
      if (!res.writableEnded) {
        serverSawClientAbort = true;
        for (const wake of abortWaiters.splice(0)) wake();
      }
    });
    let offset = 0;
    const pump = () => {
      while (offset < SERVED_PREFIX_BYTES && !res.destroyed) {
        const chunk = payload.subarray(offset, offset + 32 * 1024);
        offset += chunk.length;
        serverSent += chunk.length;
        if (!res.write(chunk)) {
          res.once("drain", pump);
          return;
        }
      }
    };
    pump();
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  // Observe what the client actually pulls from the response body and whether it explicitly cancels
  // the body stream; this does not depend on how much the server buffered in the kernel.
  const realFetch = globalThis.fetch;
  let bodyPulledBytes = 0;
  let bodyCancelCalls = 0;
  const countingFetch = async (input, init = {}) => {
    const res = await realFetch(input, init);
    if (String(init?.method || "GET").toUpperCase() === "HEAD" || !res.body) return res;
    const reader = res.body.getReader();
    const counted = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else {
            bodyPulledBytes += value.byteLength;
            controller.enqueue(value);
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) {
        bodyCancelCalls += 1;
        return reader.cancel(reason).catch(() => {});
      },
    });
    const cancelCountedStream = counted.cancel.bind(counted);
    counted.cancel = (reason) => {
      bodyCancelCalls += 1;
      return cancelCountedStream(reason);
    };
    return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  const realCreateWriteStream = nodeFs.createWriteStream;
  let fakeWritten = 0;
  nodeFs.createWriteStream = function patchedCreateWriteStream(filePath, options) {
    if (filePath !== partPath) return realCreateWriteStream.call(nodeFs, filePath, options);
    return new Writable({
      write(chunk, _enc, cb) {
        fakeWritten += chunk.length;
        if (fakeWritten > 64 * 1024) {
          const err = new Error("ENOSPC: no space left on device, write");
          err.code = "ENOSPC";
          err.syscall = "write";
          err.path = path.join(dir, "private-subdir", "LocalMCP-9.9.9-win-x64.msi.part");
          cb(err);
          return;
        }
        cb();
      },
    });
  };
  t.after(() => {
    nodeFs.createWriteStream = realCreateWriteStream;
  });
  const progress = [];
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        downloadUpdatePackage(
          moduleOptions(dir, {
            rawUrl: url,
            candidates: [url],
            expectedSha256: expectedSha,
            expectedTotalBytes: payload.length,
            concurrency: 1,
            fetchImpl: countingFetch,
            onProgress: (patch) => progress.push(patch),
          })
        ),
      (err) => {
        assert.equal(err.code, "DISK_WRITE_FAILED");
        assert.equal(err.retryable, false);
        assert.equal(err.actions.includes("switch_source"), false);
        assert.match(err.message, /ENOSPC/);
        assert.equal(err.message.includes(dir), false, "error message must not leak absolute local paths");
        assert.equal(err.message.includes("private-subdir"), false);
        return true;
      }
    );
  } finally {
    nodeFs.createWriteStream = realCreateWriteStream;
  }
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2000, `write error should abort quickly, took ${elapsed}ms`);
  assert.equal(gets, 1, "write failure must not be retried");
  assert.ok(serverSent < payload.length, `server never sent the whole file, sent ${serverSent}`);
  assert.ok(bodyCancelCalls >= 1, "ENOSPC must cancel the response body stream");
  assert.ok(bodyPulledBytes <= 128 * 1024, `client must stop pulling the response body after the error, pulled ${bodyPulledBytes}`);
  assert.ok(fakeWritten <= 128 * 1024, `write loop must stop after the error, wrote ${fakeWritten}`);
  // Cancellation must reach the network layer: the response held open by the server has to close.
  await new Promise((resolve) => {
    if (serverSawClientAbort) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 1500);
    timer.unref?.();
    abortWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  assert.equal(serverSawClientAbort, true, "server must observe the response being aborted by the client");
  const countAtFailure = progress.length;
  const pulledAtFailure = bodyPulledBytes;
  const lastBytes = progress.length ? Number(progress[progress.length - 1].downloadedBytes) || 0 : 0;
  await delay(80);
  assert.equal(progress.length, countAtFailure, "progress must not grow after a mid-stream write failure");
  assert.equal(bodyPulledBytes, pulledAtFailure, "response body must not be read further after a mid-stream write failure");
  assert.ok(lastBytes < payload.length);
});

test("cross-source resume with a corrupt prefix retries the healthy source from byte zero instead of blacklisting it", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(64 * 1024, 151);
  const wrongPrefix = makePayload(20000, 999);
  const expectedSha = sha256(payload);
  let aGets = 0;
  const serverA = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    aGets += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.write(wrongPrefix, () => {
      setTimeout(() => {
        try {
          req.socket.destroy();
        } catch {}
      }, 10);
    });
  });
  const bRanges = [];
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    bRanges.push(rangeHeader);
    const m = /^bytes=(\d+)-(\d+)?$/.exec(rangeHeader);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        "content-range": `bytes ${start}-${end}/${payload.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });
  const urlA = `${serverA.origin}/asset.msi`;
  const urlB = `${serverB.origin}/asset.msi`;
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: urlA,
      candidates: [urlA, urlB],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
      retryBaseDelayMs: 5,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.currentSource, urlB);
  assert.equal(res.sha256, expectedSha);
  assert.equal(aGets, 1, "lagging source must not be retried");
  assert.ok(/^bytes=\d+-$/.test(bRanges[0] || ""), `first request to the healthy source resumes across sources, saw ${bRanges[0]}`);
  assert.equal(bRanges[bRanges.length - 1], "", "healthy source must be retried from byte zero after the mixed-data checksum failure");
  assert.ok(bRanges.length <= 3, `healthy source must be retried once, saw ${bRanges.join(" | ")}`);
  assert.deepEqual(await readFile(res.destPath), payload);
  assert.equal(
    res.triedSources.some((s) => s.url === urlB),
    false,
    "healthy source must not stay blacklisted after discarding mixed-source partial data"
  );
  assert.equal(res.triedSources.length, 1);
  assert.equal(res.triedSources[0].url, urlA);
});

test("segmented resume state from another source is discarded instead of reused", async (t) => {
  const dir = await tempDir(t);
  const total = 128 * 1024;
  const payload = makePayload(total, 157);
  const expectedSha = sha256(payload);
  const segLen = Math.ceil(total / 3);
  const bRanges = [];
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    bRanges.push(rangeHeader);
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert.ok(m, `expected bounded segment range, got ${rangeHeader}`);
    const start = Number(m[1]);
    const end = Number(m[2]);
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${end}/${total}`,
      "content-length": String(slice.length),
    });
    res.end(slice);
  });
  const urlA = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  const urlB = `${serverB.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const partPath = `${destPath}.part`;
  const segs = [];
  for (let i = 0; i < 3; i += 1) {
    const start = i * segLen;
    const end = Math.min(total, start + segLen) - 1;
    segs.push({ start, end, received: 1000 });
    await writeFile(`${partPath}.seg${i}`, Buffer.alloc(1000, 0xaa));
  }
  await writeFile(
    `${destPath}.part.meta.json`,
    JSON.stringify({
      version: 2,
      mode: "segmented",
      url: urlA,
      activeUrl: urlA,
      totalBytes: total,
      expectedSha256: expectedSha,
      segmentCount: 3,
      segments: segs,
    }),
    "utf8"
  );
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: urlA,
      candidates: [urlB],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 3,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, "segmented");
  assert.equal(res.currentSource, urlB);
  assert.equal(res.sha256, expectedSha);
  const starts = Array.from(new Set(bRanges.map((h) => parseRangeHeader(h).start))).sort((x, y) => x - y);
  assert.deepEqual(starts, [0, segLen, segLen * 2], "new source must download all segments from their starts");
  assert.deepEqual(await readFile(res.destPath), payload);
});

test("legacy .part.meta.json without new fields still resumes from the partial offset", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(64 * 1024, 163);
  const expectedSha = sha256(payload);
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const partPath = `${destPath}.part`;
  await writeFile(partPath, payload.subarray(0, 1000));
  await writeFile(
    `${destPath}.part.meta.json`,
    JSON.stringify({
      url: "PLACEHOLDER_URL",
      activeUrl: "PLACEHOLDER_URL",
      etag: '"legacy-etag"',
      lastModified: "Wed, 01 Jan 2025 00:00:00 GMT",
      totalBytes: payload.length,
      updatedAt: "2025-01-01T00:00:00.000Z",
    }),
    "utf8"
  );
  const seen = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length), "accept-ranges": "bytes" }).end();
      return;
    }
    seen.push({ range: String(req.headers.range || ""), ifRange: String(req.headers["if-range"] || "") });
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ""));
    if (!m) {
      res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
      return;
    }
    const start = Number(m[1]);
    const slice = payload.subarray(start);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
      "content-length": String(slice.length),
      etag: '"legacy-etag"',
    });
    res.end(slice);
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const legacyMetaText = (await readFile(`${destPath}.part.meta.json`, "utf8")).replaceAll("PLACEHOLDER_URL", url);
  await writeFile(`${destPath}.part.meta.json`, legacyMetaText, "utf8");
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: url,
      candidates: [url],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.sha256, expectedSha);
  assert.deepEqual(seen, [{ range: "bytes=1000-", ifRange: '"legacy-etag"' }]);
  assert.deepEqual(await readFile(res.destPath), payload);
});

test("changed expected SHA-256 invalidates stale partial data and redownloads from byte zero", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(48 * 1024, 167);
  const expectedSha = sha256(payload);
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const partPath = `${destPath}.part`;
  const ranges = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    ranges.push(String(req.headers.range || ""));
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  await writeFile(partPath, Buffer.alloc(2000, 0x11));
  await writeFile(
    `${destPath}.part.meta.json`,
    JSON.stringify({
      version: 2,
      mode: "single",
      url,
      activeUrl: url,
      totalBytes: payload.length,
      expectedSha256: "a".repeat(64),
      etag: '"old"',
    }),
    "utf8"
  );
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: url,
      candidates: [url],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.sha256, expectedSha);
  assert.deepEqual(ranges, [""], "stale metadata must be discarded and fetched without Range");
  assert.deepEqual(await readFile(res.destPath), payload);
});

test("RuntimeManager drops a stale expectedSha256 and downloads with the freshly resolved digest", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(32 * 1024, 173);
  const expectedSha = sha256(payload);
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.7-mac-arm64.zip" : "LocalMCP-9.9.7-win-x64.msi";
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const url = `${server.origin}/${assetName}`;
  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: dir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    enableMacPrestage: false,
    enableWinPrestage: false,
    enableAppDeltaPrestage: false,
    buildDownloadCandidatesFn: (u) => [u],
  });
  t.after(() => manager.dispose());
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.7",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: url,
    expectedBytes: payload.length,
    expectedSha256: "0".repeat(64),
    sha256Map: { [assetName]: expectedSha },
  };
  const res = await manager.downloadAndPrepareUpdate({ force: true, forceFull: true });
  assert.equal(res.ok, true);
  assert.equal(res.sha256, expectedSha);
  assert.equal(manager.updateInfo.downloadError, null);
});

test("HTTP 416 with offset equal to total is treated as complete and other 416 clears partial data", async (t) => {
  const payload = makePayload(32 * 1024, 179);
  const expectedSha = sha256(payload);

  // Case 1: offset == total -> already complete, verify existing bytes.
  const dir1 = await tempDir(t);
  const dest1 = path.join(dir1, "LocalMCP-9.9.9-win-x64.msi");
  await writeFile(`${dest1}.part`, payload);
  const ranges1 = [];
  const completeServer = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    ranges1.push(String(req.headers.range || ""));
    res.writeHead(416, {
      "content-range": `bytes */${payload.length}`,
      "content-length": "0",
    });
    res.end();
  });
  const url1 = `${completeServer.origin}/LocalMCP-9.9.9-win-x64.msi`;
  await writeFile(
    `${dest1}.part.meta.json`,
    JSON.stringify({
      version: 2,
      mode: "single",
      url: url1,
      activeUrl: url1,
      totalBytes: payload.length,
      expectedSha256: expectedSha,
    }),
    "utf8"
  );
  const res1 = await downloadUpdatePackage(
    moduleOptions(dir1, {
      rawUrl: url1,
      candidates: [url1],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
    })
  );
  assert.equal(res1.ok, true);
  assert.equal(res1.sha256, expectedSha);
  assert.deepEqual(ranges1, [`bytes=${payload.length}-`]);
  assert.deepEqual(await readFile(res1.destPath), payload);

  // Case 2: offset != total -> discard partial data and redownload from zero.
  const dir2 = await tempDir(t);
  const dest2 = path.join(dir2, "LocalMCP-9.9.9-win-x64.msi");
  await writeFile(`${dest2}.part`, payload.subarray(0, 1000));
  const ranges2 = [];
  let gets2 = 0;
  const mismatchServer = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    gets2 += 1;
    ranges2.push(String(req.headers.range || ""));
    if (gets2 === 1) {
      res.writeHead(416, {
        "content-range": `bytes */${payload.length}`,
        "content-length": "0",
      });
      res.end();
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const url2 = `${mismatchServer.origin}/LocalMCP-9.9.9-win-x64.msi`;
  await writeFile(
    `${dest2}.part.meta.json`,
    JSON.stringify({
      version: 2,
      mode: "single",
      url: url2,
      activeUrl: url2,
      totalBytes: payload.length,
      expectedSha256: expectedSha,
    }),
    "utf8"
  );
  const res2 = await downloadUpdatePackage(
    moduleOptions(dir2, {
      rawUrl: url2,
      candidates: [url2],
      expectedSha256: expectedSha,
      expectedTotalBytes: payload.length,
      concurrency: 1,
      retryBaseDelayMs: 5,
    })
  );
  assert.equal(res2.ok, true);
  assert.equal(res2.sha256, expectedSha);
  assert.deepEqual(ranges2, ["bytes=1000-", ""]);
  assert.deepEqual(await readFile(res2.destPath), payload);
});

test("segmented source changing its total length clears partial segments and switches source", async (t) => {
  const dir = await tempDir(t);
  const total = 128 * 1024;
  const payload = makePayload(total, 181);
  const expectedSha = sha256(payload);
  let aGets = 0;
  const serverA = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    aGets += 1;
    res.writeHead(416, {
      "content-range": `bytes */${total + 4096}`,
      "content-length": "0",
    });
    res.end();
  });
  const bRanges = [];
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(total), "accept-ranges": "bytes" }).end();
      return;
    }
    const rangeHeader = String(req.headers.range || "");
    bRanges.push(rangeHeader);
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert.ok(m, `expected bounded segment range, got ${rangeHeader}`);
    const start = Number(m[1]);
    const end = Number(m[2]);
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${end}/${total}`,
      "content-length": String(slice.length),
    });
    res.end(slice);
  });
  const urlA = `${serverA.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const urlB = `${serverB.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const res = await downloadUpdatePackage(
    moduleOptions(dir, {
      rawUrl: urlA,
      candidates: [urlA, urlB],
      expectedSha256: expectedSha,
      expectedTotalBytes: total,
      rangeThresholdBytes: 16 * 1024,
      concurrency: 2,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, "segmented");
  assert.equal(res.currentSource, urlB);
  assert.equal(res.sha256, expectedSha);
  assert.ok(aGets >= 1 && aGets <= 2, `stale source must not be retried, saw ${aGets} GETs`);
  const bStarts = Array.from(new Set(bRanges.map((h) => parseRangeHeader(h).start))).sort((x, y) => x - y);
  assert.deepEqual(bStarts, [0, total / 2]);
  assert.equal(res.triedSources.length, 1);
  assert.equal(res.triedSources[0].url, urlA);
  assert.equal(res.triedSources[0].code, "SOURCE_CHANGED");
  assert.deepEqual(await readFile(res.destPath), payload);
  assert.deepEqual(await listDir(dir), ["LocalMCP-9.9.9-win-x64.msi"]);
});

test("redirect to an untrusted host is rejected without writing any partial file", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(4096, 191);
  const sourceUrl = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      status: 200,
      ok: true,
      url: "https://evil.example/LocalMCP-9.9.9-win-x64.msi",
      headers: new Headers({ "content-length": String(payload.length) }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      }),
    };
  };
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: sourceUrl,
          candidates: [sourceUrl],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          fetchImpl,
          isTrustedUrl: (u) => u === sourceUrl,
        })
      ),
    (err) => {
      assert.equal(err.code, "UNTRUSTED_REDIRECT");
      assert.equal(err.httpStatus, 0);
      assert.equal(err.actions.includes("switch_source"), false);
      assert.ok(err.actions.includes("open_browser"));
      assert.match(err.message, /未受信任/);
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].code, "UNTRUSTED_REDIRECT");
      return true;
    }
  );
  assert.equal(calls, 1);
  assert.deepEqual(await listDir(dir), [], "untrusted redirect must not leave partial or final files");
});

test("RuntimeManager retry rotation moves past the recorded failed source before ranking wins", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(32 * 1024, 197);
  const expectedSha = sha256(payload);
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.4-mac-arm64.zip" : "LocalMCP-9.9.4-win-x64.msi";
  let aGets = 0;
  let bGets = 0;
  const serverA = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    aGets += 1;
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const serverB = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => res.writeHead(200, { "content-length": String(payload.length) }).end(), 30);
      return;
    }
    bGets += 1;
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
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
    downloadRetryBaseDelayMs: 5,
    downloadRetryMaxDelayMs: 10,
  });
  t.after(() => manager.dispose());
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.4",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: urlA,
    expectedBytes: payload.length,
    sha256Map: { [assetName]: expectedSha },
    downloadSource: urlB,
    downloadError: {
      code: "HTTP_503",
      message: "下载失败 (HTTP 503)",
      url: urlB,
      source: urlB,
      httpStatus: 503,
      attempt: 1,
      action: "open_browser",
      actions: ["open_browser"],
      sources: [],
    },
  };
  const res = await manager.retryUpdateDownload({ forceFull: true });
  assert.equal(res.ok, true);
  assert.equal(res.sha256, expectedSha);
  assert.equal(aGets, 1, "healthy non-failed source should be requested first after rotation");
  assert.equal(bGets, 0, "previously failed source must not be touched when the healthy source succeeds");
  assert.equal(manager.updateInfo.downloadError, null);
});

test("downloadError.url is cleared when untrusted so the UI falls back to the release page", () => {
  const isTrusted = (u) => u.startsWith("https://github.com/ssesweb/local-mcp/");
  const trustedUrl = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  const kept = sanitizeDownloadErrorUrl({ code: "HTTP_500", url: trustedUrl }, isTrusted);
  assert.equal(kept.url, trustedUrl);
  const cleared = sanitizeDownloadErrorUrl({ code: "HTTP_500", url: "https://evil.example/a.msi" }, isTrusted);
  assert.equal(cleared.url, "");
  assert.equal(cleared.code, "HTTP_500");
  const alreadyEmpty = { code: "HTTP_500", url: "" };
  assert.equal(sanitizeDownloadErrorUrl(alreadyEmpty, isTrusted), alreadyEmpty);
});

test("App.jsx scopes download error actions to downloadError and renders other update errors as a plain row", async () => {
  const appSrc = await readFile(path.join(REPO_ROOT, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /const updateErrorInfo = state\.updateInfo\?\.downloadError \|\| null;/);
  assert.match(appSrc, /const showUpdateErrorRow = Boolean\(updateErrorText\) && !updateErrorIsDownloadSummary;/);
  assert.match(appSrc, /updateErrorText === `下载或预检失败: \$\{updateErrorInfoMessage\}`/, "generic row must hide only when it repeats the download error");
  const downloadIdx = appSrc.indexOf("data-update-download-error");
  const checkIdx = appSrc.indexOf("data-update-check-error");
  assert.ok(downloadIdx > 0, "download error panel marker missing");
  assert.ok(checkIdx > downloadIdx, "generic update error row must be separate and follow the download error panel");
  const downloadStart = appSrc.lastIndexOf("!state.updateInfo?.downloading", downloadIdx);
  const checkStart = appSrc.lastIndexOf("!state.updateInfo?.downloading", checkIdx);
  const afterPanels = appSrc.indexOf('state.updateInfo?.state === "ready_to_restart"', checkIdx);
  assert.ok(downloadStart > 0 && checkStart > downloadStart && afterPanels > checkIdx);
  const downloadSection = appSrc.slice(downloadStart, checkStart);
  const checkSection = appSrc.slice(checkStart, afterPanels);
  assert.match(downloadSection, /updateErrorInfo &&/, "download panel must be gated on the real downloadError");
  assert.doesNotMatch(downloadSection, /updateErrorInfo\s*\|\|\s*state\.updateInfo\?\.error/, "plain update errors must not open the download panel");
  assert.doesNotMatch(downloadSection, /updateErrorTitle/);
  for (const key of ["downloadFailedTitle", "switchSourceRetryBtn", "browserDownloadBtn", "copyChecksumBtn"]) {
    assert.ok(downloadSection.includes(`dCopy.about.${key}`), `download panel must render ${key}`);
  }
  assert.match(
    downloadSection,
    /updateErrorInfo\?\.url\s*\|\|[\s\S]*?state\.updateInfo\?\.downloadUrl[\s\S]*?state\.updateInfo\?\.releaseUrl[\s\S]*?state\.updateInfo\?\.releasePage/,
    "browser download must fall back from downloadError.url to the release page"
  );
  assert.match(checkSection, /showUpdateErrorRow &&/);
  assert.doesNotMatch(checkSection, /!updateErrorInfo/, "generic error row must stay visible even when a stale downloadError exists");
  assert.ok(checkSection.includes("dCopy.about.updateErrorTitle"));
  assert.ok(checkSection.includes("state.updateInfo.error"));
  for (const key of ["downloadFailedTitle", "switchSourceRetryBtn", "browserDownloadBtn", "copyChecksumBtn"]) {
    assert.equal(checkSection.includes(`dCopy.about.${key}`), false, `generic error row must not render ${key}`);
  }
  assert.match(appSrc, /raw > 0 && raw < 1\) return `\$\{Math\.max\(1, Math\.round\(raw \* 1000\)\)\}ms`/, "sub-second ETA should show milliseconds");
});

test("deadline timeout on a source without prior failures records one duration mention and flags timedOut", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(2048, 211);
  const held = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    held.push(res); // first GET never responds; the total-duration deadline aborts it
  });
  t.after(() => {
    for (const res of held) {
      try {
        res.destroy();
      } catch {}
    }
  });
  const url = `${server.origin}/asset.msi`;
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: url,
          candidates: [url],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          stallTimeoutMs: 5000,
          maxDurationMs: 180,
          retryBaseDelayMs: 10,
          retryMaxDelayMs: 20,
          retryJitterRatio: 0,
        })
      ),
    (err) => {
      assert.equal(err.code, "TOTAL_DURATION_EXCEEDED");
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].code, "TOTAL_DURATION_EXCEEDED");
      assert.equal(err.sources[0].timedOut, true);
      const mentions = (err.sources[0].message.match(/总时长上限/g) || []).length;
      assert.equal(mentions, 1, `duration limit must be mentioned once, got: ${err.sources[0].message}`);
      assert.match(err.sources[0].message, /180ms/);
      assert.match(err.message, /超时/);
      const aggregateMentions = (err.message.match(/总时长上限/g) || []).length;
      assert.equal(aggregateMentions, 1, `aggregate message must mention the duration limit once, got: ${err.message}`);
      assert.match(err.message, /180ms/);
      return true;
    }
  );
});

test("sub-second stall timeout message reports milliseconds rather than 0s", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(2048, 317);
  const held = [];
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    held.push(res); // never respond, so the 300ms stall timer fires
  });
  t.after(() => {
    for (const res of held) {
      try {
        res.destroy();
      } catch {}
    }
  });
  const url = `${server.origin}/asset.msi`;
  const controller = new AbortController();
  const retries = [];
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: url,
          candidates: [url],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          stallTimeoutMs: 300,
          maxDurationMs: 5000,
          retryBaseDelayMs: 200,
          retryMaxDelayMs: 200,
          retryJitterRatio: 0,
          signal: controller.signal,
          onRetry: (info) => {
            retries.push(info);
            controller.abort();
          },
        })
      ),
    (err) => {
      assert.equal(err.downloadCode, "CANCELLED");
      return true;
    }
  );
  assert.equal(retries.length, 1);
  assert.equal(retries[0].code, "STALL_TIMEOUT");
  assert.match(retries[0].message, /300ms/);
  assert.equal(retries[0].message.includes("0s 无响应"), false, `must not show a rounded 0s stall: ${retries[0].message}`);
});

test("destination directory creation failure is DISK_WRITE_FAILED without leaking absolute paths", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(1024, 223);
  const sourceUrl = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  const assetName = path.join("secret-user", "nested", "LocalMCP-9.9.9-win-x64.msi");
  const destPath = path.join(dir, assetName);
  const realMkdirSync = nodeFs.mkdirSync;
  let fetchCalls = 0;
  nodeFs.mkdirSync = function patchedMkdirSync(target, options) {
    if (String(target) === path.dirname(destPath)) {
      const err = new Error(`EACCES: permission denied, mkdir '${path.dirname(destPath)}'`);
      err.code = "EACCES";
      err.syscall = "mkdir";
      err.path = path.dirname(destPath);
      throw err;
    }
    return realMkdirSync.call(nodeFs, target, options);
  };
  t.after(() => {
    nodeFs.mkdirSync = realMkdirSync;
  });
  try {
    await assert.rejects(
      () =>
        downloadUpdatePackage(
          moduleOptions(dir, {
            assetName,
            rawUrl: sourceUrl,
            candidates: [sourceUrl],
            expectedSha256: sha256(payload),
            expectedTotalBytes: payload.length,
            concurrency: 1,
            fetchImpl: async () => {
              fetchCalls += 1;
              throw new Error("must not fetch after mkdir failure");
            },
          })
        ),
      (err) => {
        assert.equal(err.code, "DISK_WRITE_FAILED");
        assert.equal(err.retryable, false);
        assert.equal(err.action, "retry");
        assert.ok(err.actions.includes("retry"));
        assert.ok(err.actions.includes("open_browser"));
        assert.equal(err.actions.includes("switch_source"), false);
        assert.match(err.message, /EACCES/);
        assert.equal(err.message.includes(dir), false, "message must not leak the absolute directory");
        assert.equal(err.message.includes("secret-user"), false);
        assert.equal(/[A-Za-z]:\\/.test(err.message), false, "message must not contain a drive-letter path");
        return true;
      }
    );
  } finally {
    nodeFs.mkdirSync = realMkdirSync;
  }
  assert.equal(fetchCalls, 0);

  // Real filesystem probe: a regular file blocks creation of the destination directory.
  const dir2 = await tempDir(t);
  const blocker = path.join(dir2, "blocker");
  await writeFile(blocker, "x");
  const blockedDest = path.join(blocker, "nested", "LocalMCP-9.9.9-win-x64.msi");
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir2, {
          destPath: blockedDest,
          rawUrl: sourceUrl,
          candidates: [sourceUrl],
          expectedSha256: sha256(payload),
          expectedTotalBytes: payload.length,
          concurrency: 1,
          fetchImpl: async () => {
            throw new Error("must not fetch after mkdir failure");
          },
        })
      ),
    (err) => {
      assert.equal(err.code, "DISK_WRITE_FAILED");
      assert.equal(err.retryable, false);
      assert.equal(err.message.includes(dir2), false, "message must not leak the absolute directory");
      assert.equal(err.message.includes("blocker"), false);
      assert.equal(/[A-Za-z]:\\/.test(err.message), false, "message must not contain a drive-letter path");
      return true;
    }
  );
});

test("FINALIZE_FAILED reports a disk error without leaking absolute paths", async (t) => {
  const dir = await tempDir(t);
  const payload = makePayload(16 * 1024, 227);
  const expectedSha = sha256(payload);
  const destPath = path.join(dir, "LocalMCP-9.9.9-win-x64.msi");
  const server = await listen(t, (req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) }).end();
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  const url = `${server.origin}/LocalMCP-9.9.9-win-x64.msi`;
  const realRenameSync = nodeFs.renameSync;
  nodeFs.renameSync = function patchedRenameSync(from, to) {
    if (from === `${destPath}.part` && to === destPath) {
      const err = new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`);
      err.code = "EACCES";
      err.syscall = "rename";
      err.path = from;
      err.dest = to;
      throw err;
    }
    return realRenameSync.call(nodeFs, from, to);
  };
  t.after(() => {
    nodeFs.renameSync = realRenameSync;
  });
  try {
    await assert.rejects(
      () =>
        downloadUpdatePackage(
          moduleOptions(dir, {
            rawUrl: url,
            candidates: [url],
            expectedSha256: expectedSha,
            expectedTotalBytes: payload.length,
            concurrency: 1,
          })
        ),
      (err) => {
        assert.equal(err.code, "FINALIZE_FAILED");
        assert.equal(err.retryable, true);
        assert.equal(err.action, "retry");
        assert.ok(err.actions.includes("retry"));
        assert.ok(err.actions.includes("open_browser"));
        assert.match(err.message, /EACCES/);
        assert.equal(err.message.includes(dir), false, "message must not leak the absolute directory");
        assert.equal(/[A-Za-z]:\\/.test(err.message), false, "message must not contain a drive-letter path");
        assert.equal(err.message.includes("LocalMCP-9.9.9-win-x64.msi"), true, "file basename may be shown");
        return true;
      }
    );
  } finally {
    nodeFs.renameSync = realRenameSync;
  }
});

test("segmented redirect to an untrusted host is rejected and leaves zero files in the download directory", async (t) => {
  const dir = await tempDir(t);
  const total = 64 * 1024;
  const payload = makePayload(total, 229);
  const sourceUrl = "https://github.com/ssesweb/local-mcp/releases/download/v9.9.9/LocalMCP-9.9.9-win-x64.msi";
  let gets = 0;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === "HEAD") {
      return {
        status: 200,
        ok: true,
        url: sourceUrl,
        headers: new Headers({ "content-length": String(total), "accept-ranges": "bytes" }),
        body: null,
      };
    }
    gets += 1;
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(init.headers?.Range || ""));
    const start = m ? Number(m[1]) : 0;
    const end = m ? Number(m[2]) : total - 1;
    const len = end - start + 1;
    return {
      status: 206,
      ok: true,
      url: "https://evil.example/redirected.msi",
      headers: new Headers({
        "content-range": `bytes ${start}-${end}/${total}`,
        "content-length": String(len),
      }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(start, end + 1));
          controller.close();
        },
      }),
    };
  };
  await assert.rejects(
    () =>
      downloadUpdatePackage(
        moduleOptions(dir, {
          rawUrl: sourceUrl,
          candidates: [sourceUrl],
          expectedSha256: sha256(payload),
          expectedTotalBytes: total,
          rangeThresholdBytes: 16 * 1024,
          concurrency: 2,
          fetchImpl,
          isTrustedUrl: (u) => u === sourceUrl,
        })
      ),
    (err) => {
      assert.equal(err.code, "UNTRUSTED_REDIRECT");
      assert.equal(err.sources.length, 1);
      assert.equal(err.sources[0].code, "UNTRUSTED_REDIRECT");
      return true;
    }
  );
  assert.ok(gets >= 1, "segmented workers should have attempted range requests");
  assert.deepEqual(await listDir(dir), [], "hard failure must not leave .part.meta.json or segment files behind");
});
