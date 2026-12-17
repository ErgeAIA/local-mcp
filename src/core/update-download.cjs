"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");

const DEFAULT_DOWNLOAD_CONCURRENCY = 6;
const MAX_DOWNLOAD_CONCURRENCY = 8;
const DEFAULT_RANGE_THRESHOLD_BYTES = 32 * 1024 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DOWNLOAD_DURATION_MS = 30 * 60 * 1000;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_RETRY_JITTER_RATIO = 0.2;
const DEFAULT_SEGMENT_RETRY_LIMIT = 4;
const MIN_PROGRESS_EMIT_INTERVAL_MS = 120;
const MAX_MIRROR_URLS = 16;

const RETRYABLE_NET_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_DESTROYED",
  "PREMATURE_CLOSE",
]);

const FETCH_WRAPPER_CODES = new Set(["UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

function hasUnsafeUrlPath(raw) {
  const text = String(raw || "");
  if (!text || text.length > 2048) return true;
  if (text.includes("\\")) return true;
  if (/(?:^|[/?#])\.\.(?:[/?#]|$)/.test(text)) return true;
  if (/%2e%2e|%2e\.|\.%2e|%5c/i.test(text)) return true;
  return false;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function normalizeMirrorBaseUrl(raw, { allowLoopback = false } = {}) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasUnsafeUrlPath(trimmed)) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    if (parsed.port && parsed.port !== "443") return "";
  } else if (allowLoopback && parsed.protocol === "http:" && isLoopbackHost(host)) {
    // Loopback HTTP is only permitted for local test harnesses.
  } else {
    return "";
  }
  let cleanPath = (parsed.pathname || "/").replace(/\/+$/, "");
  if (cleanPath === "/") cleanPath = "";
  if (cleanPath && hasUnsafeUrlPath(cleanPath)) return "";
  return `${parsed.origin}${cleanPath}`;
}

function normalizeUpdateMirrorUrls(input, { allowLoopback = false } = {}) {
  let items = [];
  if (Array.isArray(input)) {
    items = input;
  } else if (typeof input === "string") {
    items = input.split(/[\s,]+/);
  }
  const out = [];
  for (const item of items) {
    const normalized = normalizeMirrorBaseUrl(item, { allowLoopback });
    if (normalized && !out.includes(normalized)) out.push(normalized);
    if (out.length >= MAX_MIRROR_URLS) break;
  }
  return out;
}

function normalizeDownloadConcurrency(value, fallback = DEFAULT_DOWNLOAD_CONCURRENCY) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.floor(n);
  if (rounded < 1) return fallback;
  return Math.min(MAX_DOWNLOAD_CONCURRENCY, rounded);
}

function normalizeRangeThresholdBytes(value, fallback = DEFAULT_RANGE_THRESHOLD_BYTES) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function normalizeMaxDownloadDurationMs(value, fallback = DEFAULT_MAX_DOWNLOAD_DURATION_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function normalizeBandwidthLimitBytesPerSec(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function isBuiltInTrustedUpdateUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname || "";
  if (host === "github.com") return pathname.startsWith("/ssesweb/local-mcp/");
  if (host === "objects.githubusercontent.com" || host === "release-assets.githubusercontent.com") return true;
  if (host === "raw.githubusercontent.com") return pathname.startsWith("/ssesweb/local-mcp/main/");
  if (host === "dl.localmcp.net") return pathname.startsWith("/releases/");
  return false;
}

function isTrustedMirrorCandidate(rawUrl, mirrors) {
  const candidate = String(rawUrl || "").trim();
  if (!candidate || hasUnsafeUrlPath(candidate)) return false;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const list = Array.isArray(mirrors) ? mirrors : [];
  for (const baseRaw of list) {
    const base = normalizeMirrorBaseUrl(baseRaw, { allowLoopback: parsed.protocol === "http:" && isLoopbackHost(parsed.hostname) });
    if (!base) continue;
    let baseParsed;
    try {
      baseParsed = new URL(base);
    } catch {
      continue;
    }
    if (parsed.origin.toLowerCase() !== baseParsed.origin.toLowerCase()) continue;
    const basePath = baseParsed.pathname.replace(/\/+$/, "");
    const candidatePath = parsed.pathname || "";
    if (!basePath) return true;
    if (candidatePath === basePath || candidatePath.startsWith(`${basePath}/`)) return true;
  }
  return false;
}

function isTrustedUpdateUrl(rawUrl, { mirrors = [], allowLoopback = false } = {}) {
  const input = String(rawUrl || "").trim();
  if (!input || input.length > 2048) return false;
  if (hasUnsafeUrlPath(input)) return false;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "http:" && allowLoopback && isLoopbackHost(parsed.hostname)) return true;
  if (parsed.protocol !== "https:") return false;
  if (parsed.port && parsed.port !== "443") return false;
  if (hasUnsafeUrlPath(parsed.pathname || "")) return false;
  if (isBuiltInTrustedUpdateUrl(parsed)) return true;
  const normalizedMirrors = normalizeUpdateMirrorUrls(mirrors, { allowLoopback });
  return isTrustedMirrorCandidate(input, normalizedMirrors);
}

function extractReleaseRelativePath(primaryUrl) {
  let parsed;
  try {
    parsed = new URL(String(primaryUrl || "").trim());
  } catch {
    return "";
  }
  const pathname = parsed.pathname || "";
  if (hasUnsafeUrlPath(pathname)) return "";
  if (parsed.hostname.toLowerCase() === "github.com") {
    const prefix = "/ssesweb/local-mcp/";
    if (pathname.startsWith(prefix)) return pathname.slice(prefix.length - 1);
  }
  return pathname;
}

function buildMirrorCandidateUrls({
  primaryUrl,
  mirrors = [],
  manifestMirrors = [],
  allowLoopback = false,
} = {}) {
  const primary = String(primaryUrl || "").trim();
  if (!primary) return [];
  const relativePath = extractReleaseRelativePath(primary);
  if (!relativePath || relativePath === "/") return [];
  const safeMirrors = normalizeUpdateMirrorUrls(mirrors, { allowLoopback });
  const out = [];
  const push = (candidate) => {
    if (!candidate) return;
    if (!isTrustedUpdateUrl(candidate, { mirrors: safeMirrors, allowLoopback })) return;
    if (!out.includes(candidate)) out.push(candidate);
  };
  for (const base of safeMirrors) {
    push(`${base}${relativePath}`);
  }
  const primaryBase = path.posix.basename(relativePath);
  const rawManifest = Array.isArray(manifestMirrors) ? manifestMirrors : [];
  for (const entry of rawManifest.slice(0, MAX_MIRROR_URLS)) {
    const text = typeof entry === "string" ? entry.trim() : entry && typeof entry === "object" ? String(entry.url || "").trim() : "";
    if (!text || text.length > 2048) continue;
    if (/^https?:\/\//i.test(text)) {
      let parsed;
      try {
        parsed = new URL(text);
      } catch {
        continue;
      }
      const entryBase = path.posix.basename(parsed.pathname || "");
      if (entryBase && primaryBase && entryBase !== primaryBase) continue;
      if (!entryBase && primaryBase) {
        const base = normalizeMirrorBaseUrl(text, { allowLoopback });
        if (base) push(`${base}${relativePath}`);
        continue;
      }
      push(text);
      continue;
    }
    const base = normalizeMirrorBaseUrl(text, { allowLoopback });
    if (base) push(`${base}${relativePath}`);
  }
  return out;
}

function parseManifestMirrors(manifest) {
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.mirrors)) return [];
  const out = [];
  for (const item of manifest.mirrors.slice(0, MAX_MIRROR_URLS)) {
    const text = typeof item === "string" ? item.trim() : item && typeof item === "object" ? String(item.url || "").trim() : "";
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

const DISK_WRITE_ERROR_CODES = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EISDIR", "ENOTDIR"]);
const DISK_WRITE_SYSCALLS = new Set(["open", "write", "close", "rename", "unlink", "fsync", "mkdir"]);
const TIMEOUT_ABORT_CODES = new Set(["TOTAL_DURATION_EXCEEDED", "STALL_TIMEOUT", "ABORTED"]);

function isDiskWriteError(err) {
  let cur = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth += 1) {
    const code = typeof cur.code === "string" ? cur.code.toUpperCase() : "";
    if (DISK_WRITE_ERROR_CODES.has(code)) return true;
    const syscall = typeof cur.syscall === "string" ? cur.syscall.toLowerCase() : "";
    if (DISK_WRITE_SYSCALLS.has(syscall) && typeof cur.path === "string" && cur.path) return true;
    cur = cur.cause || null;
  }
  return false;
}

function describeDiskWriteError(err) {
  let code = "";
  let syscall = "";
  let fileName = "";
  let cur = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth += 1) {
    const curCode = typeof cur.code === "string" ? cur.code.toUpperCase() : "";
    if (!code && DISK_WRITE_ERROR_CODES.has(curCode)) code = curCode;
    const curSyscall = typeof cur.syscall === "string" ? cur.syscall.toLowerCase() : "";
    if (!syscall && DISK_WRITE_SYSCALLS.has(curSyscall)) syscall = curSyscall;
    if (!fileName && typeof cur.path === "string" && cur.path) fileName = path.basename(cur.path);
    cur = cur.cause || null;
  }
  const detail = [code || syscall || "I/O error", fileName ? `file=${fileName}` : "", syscall ? `op=${syscall}` : ""]
    .filter(Boolean)
    .join(", ");
  return `写入更新包失败 (${detail})，请检查磁盘空间与目录写权限`;
}

function formatDurationLimitMs(ms) {
  const total = Math.max(0, Number(ms) || 0);
  if (total < 1000) return `${Math.max(1, Math.round(total))}ms`;
  const sec = total / 1000;
  return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
}

function createAttemptError(
  code,
  message,
  { httpStatus = 0, retryable = true, switchSource = true, fatal = false, cause = null } = {}
) {
  const err = new Error(message);
  err.name = "UpdateDownloadError";
  err.downloadCode = code;
  err.httpStatus = Number(httpStatus) || 0;
  err.retryable = Boolean(retryable);
  err.switchSource = switchSource !== false;
  err.fatal = Boolean(fatal);
  if (cause) err.cause = cause;
  return err;
}

function createDiskWriteError(err) {
  return createAttemptError("DISK_WRITE_FAILED", describeDiskWriteError(err), {
    retryable: false,
    switchSource: false,
    fatal: true,
  });
}

function createDownloadError({
  code = "DOWNLOAD_FAILED",
  message = "",
  url = "",
  source = "",
  httpStatus = 0,
  attempt = 0,
  action = "retry",
  actions = null,
  retryable = false,
  sources = [],
  lastSwitchReason = "",
  cause = null,
} = {}) {
  const err = new Error(message || code);
  err.name = "UpdateDownloadError";
  err.code = code;
  err.url = String(url || "");
  err.source = String(source || "");
  err.httpStatus = Number(httpStatus) || 0;
  err.attempt = Number(attempt) || 0;
  err.action = String(action || "retry");
  err.actions = Array.isArray(actions) ? actions.slice() : [err.action];
  err.retryable = Boolean(retryable);
  err.sources = Array.isArray(sources) ? sources.slice() : [];
  err.lastSourceSwitchReason = String(lastSwitchReason || "");
  if (cause) err.cause = cause;
  return err;
}

function isRetryableHttpStatus(status) {
  const code = Number(status) || 0;
  return code === 408 || code === 429 || code >= 500;
}

function extractNetworkErrorCode(err) {
  let cur = err;
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    const code = cur.code || cur.errno;
    if (typeof code === "string" && code.trim()) return code.trim();
    cur = cur.cause || null;
  }
  return "";
}

function classifyDownloadFailure(err, { cancelled = false } = {}) {
  if (cancelled) {
    return { code: "CANCELLED", message: "UPDATE_DOWNLOAD_CANCELLED", httpStatus: 0, retryable: false, switchSource: false };
  }
  if (err && typeof err === "object" && err.downloadCode) {
    const code = String(err.downloadCode);
    return {
      code,
      message: err.message || code,
      httpStatus: Number(err.httpStatus) || 0,
      retryable: err.retryable !== false,
      switchSource: err.switchSource !== false,
      fatal: Boolean(err.fatal),
    };
  }
  const httpStatus = Number(err && err.httpStatus) || 0;
  if (httpStatus > 0) {
    return {
      code: `HTTP_${httpStatus}`,
      message: (err && err.message) || `下载失败 (HTTP ${httpStatus})`,
      httpStatus,
      retryable: isRetryableHttpStatus(httpStatus),
      switchSource: true,
    };
  }
  if (isDiskWriteError(err)) {
    return {
      code: "DISK_WRITE_FAILED",
      message: describeDiskWriteError(err),
      httpStatus: 0,
      retryable: false,
      switchSource: false,
      fatal: true,
    };
  }
  if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) {
    const reason = err.cause;
    if (reason && reason.downloadCode) return classifyDownloadFailure(reason);
    return { code: "ABORTED", message: err.message || "下载已中止", httpStatus: 0, retryable: true, switchSource: true };
  }
  const netCode = extractNetworkErrorCode(err);
  if (netCode && (RETRYABLE_NET_CODES.has(netCode) || FETCH_WRAPPER_CODES.has(netCode))) {
    return {
      code: netCode,
      message: `${netCode}: ${(err && err.message) || "network error"}`,
      httpStatus: 0,
      retryable: true,
      switchSource: true,
    };
  }
  const rawCode = err && err.code;
  if (typeof rawCode === "string" && /^ECONN|^ETIMEDOUT$|^EPIPE$|^ENOTFOUND$|^EAI_|^EHOST|^ENET/.test(rawCode)) {
    return {
      code: rawCode,
      message: `${rawCode}: ${(err && err.message) || "network error"}`,
      httpStatus: 0,
      retryable: true,
      switchSource: true,
    };
  }
  const msg = err instanceof Error ? err.message : String(err || "");
  const lower = msg.toLowerCase();
  if (lower.includes("fetch failed") || lower.includes("socket") || lower.includes("network") || lower.includes("terminated")) {
    return { code: netCode || "NETWORK_ERROR", message: msg || "network error", httpStatus: 0, retryable: true, switchSource: true };
  }
  return { code: "DOWNLOAD_FAILED", message: msg || "download failed", httpStatus: 0, retryable: true, switchSource: true };
}

function computeBackoffDelay(
  attempt,
  {
    baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
    jitterRatio = DEFAULT_RETRY_JITTER_RATIO,
    random = Math.random,
  } = {}
) {
  const index = Math.max(0, Math.floor(Number(attempt) || 0));
  const base = Math.max(0, Number(baseDelayMs) || 0);
  const max = Math.max(base, Number(maxDelayMs) || DEFAULT_RETRY_MAX_DELAY_MS);
  const exponential = Math.min(max, base * 2 ** Math.min(index, 30));
  const ratio = Math.max(0, Math.min(1, Number(jitterRatio) || 0));
  const rand = typeof random === "function" ? Math.max(0, Math.min(1, Number(random()) || 0)) : 0;
  const delay = exponential + exponential * ratio * rand;
  return Math.max(0, Math.min(max, Math.round(delay)));
}

function parseContentRangeTotal(headerVal) {
  const m = String(headerVal || "").match(/\/(\d+)\s*$/);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseContentRange(headerVal) {
  const m = String(headerVal || "").trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? 0 : Number(m[3]),
  };
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    let timer = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, Math.max(0, Number(ms) || 0));
    timer.unref?.();
    if (signal) signal.addEventListener("abort", finish, { once: true });
  });
}

function linkAbortSignal(parentSignal, ctrl) {
  if (!parentSignal) return () => {};
  const onAbort = () => {
    if (ctrl.signal.aborted) return;
    try {
      ctrl.abort(parentSignal.reason || createAttemptError("CANCELLED", "UPDATE_DOWNLOAD_CANCELLED", { retryable: false, switchSource: false }));
    } catch {}
  };
  if (parentSignal.aborted) onAbort();
  else parentSignal.addEventListener("abort", onAbort, { once: true });
  return () => parentSignal.removeEventListener("abort", onAbort);
}

function createRateLimiter(rateBytesPerSec, { now = Date.now, sleep = sleepAbortable, signal = null } = {}) {
  const rate = Math.max(0, Number(rateBytesPerSec) || 0);
  if (rate <= 0) {
    return { consume: async () => {} };
  }
  const capacity = Math.max(rate, Math.ceil(rate * 0.5));
  let tokens = capacity;
  let lastRefill = now();
  const refill = () => {
    const t = now();
    const dt = Math.max(0, t - lastRefill);
    lastRefill = t;
    tokens = Math.min(capacity, tokens + (rate * dt) / 1000);
  };
  return {
    async consume(bytes) {
      const need = Math.max(0, Number(bytes) || 0);
      if (need <= 0) return;
      refill();
      let remaining = need;
      while (remaining > 0) {
        if (signal && signal.aborted) return;
        const take = Math.min(remaining, tokens);
        tokens -= take;
        remaining -= take;
        if (remaining <= 0) break;
        const waitMs = Math.max(1, Math.ceil(((remaining - tokens) / rate) * 1000));
        await sleep(Math.min(waitMs, 1000), signal);
        refill();
      }
    },
  };
}

function writeJsonAtomic(filePath, obj) {
  try {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // ignore metadata persistence errors
  }
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    rs.on("error", reject);
  });
}

function removeFileSafe(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {}
}

/*
 * Multi-source update download state machine.
 *
 * Every invocation runs the same ordered-source state machine even when only one trusted
 * source is configured, so mirror configuration is purely additive.
 *
 * Per-source loop: try the active source -> on failure record the reason for that source ->
 *   - CHECKSUM_MISMATCH: discard partial data and exclude that source so a bad source is
 *     never retried in place. Single-connection resume may continue across trusted sources,
 *     which taints the attempt as `mixedSource`; if such an attempt fails SHA-256 the source
 *     is NOT excluded - the mixed partial is dropped and the source is retried from byte 0.
 *     Segmented resume state is only reused for the exact same activeUrl.
 *   - other non-retryable failures (4xx except 408/429, SOURCE_CHANGED, UNTRUSTED_REDIRECT):
 *     exclude that source and switch.
 *   - retryable failures (5xx, 408/429, network resets, stalls, truncation): switch to an
 *     untried source immediately; once every usable source had a turn, sleep with
 *     exponential backoff + jitter and start another round.
 *   - fatal local failures (DISK_WRITE_FAILED, CHECKSUM_UNAVAILABLE, VERIFY_FAILED): stop
 *     network I/O and report without switching sources. CHECKSUM_MISMATCH is not fatal (it
 *     excludes the source, switches, or retries from byte 0 after mixed-source resume); an
 *     exception thrown by a caller-supplied `verifyFile` is treated as a retryable verify
 *     failure (switchSource + retry), not as fatal.
 * The total duration cap (default 30 min) bounds every wait, probe and in-flight attempt.
 *
 * Error codes surfaced in `downloadError.code` / `downloadError.sources[].code`:
 *   TOTAL_DURATION_EXCEEDED  overall cap hit (per-source prior reasons are preserved)
 *   CHECKSUM_MISMATCH        all/remaining sources served bytes that failed SHA-256
 *   CHECKSUM_UNAVAILABLE     no expected SHA-256 available; package is rejected unverified (fatal)
 *   VERIFY_FAILED            verifyFile returned an invalid result (fatal)
 *   DISK_WRITE_FAILED        local mkdir/write failed (ENOSPC, EACCES, EISDIR, ...); fatal, not retried
 *   FINALIZE_FAILED          local rename of the verified package failed; message carries only basename + reason
 *   UNTRUSTED_REDIRECT       redirect left the trusted-domain whitelist; body not consumed, no files kept
 *   SOURCE_CHANGED           segmented source changed its total length; partial data cleared
 *   RANGE_UNSUPPORTED        server ignored Range; falls back to single connection
 *   HTTP_<status>            non-2xx response; retryable only for 408/429/5xx
 *   HTTP_416                 handled separately: offset == total counts as complete, otherwise
 *                            partial data is cleared and the request is retried (retryable)
 *   STALL_TIMEOUT / TRUNCATED_RESPONSE / network errno codes: retryable
 *   CANCELLED                user aborted; `.part` and segment files are kept for resume
 */
async function downloadUpdatePackage(options = {}) {
  const {
    destPath,
    partPath = `${destPath}.part`,
    metaPath = `${destPath}.part.meta.json`,
    verifiedPath = `${destPath}.verified.json`,
    rawUrl = "",
    candidates = [],
    expectedSha256 = "",
    expectedTotalBytes = 0,
    isTrustedUrl = null,
    rangeThresholdBytes = DEFAULT_RANGE_THRESHOLD_BYTES,
    concurrency = DEFAULT_DOWNLOAD_CONCURRENCY,
    maxConcurrency = MAX_DOWNLOAD_CONCURRENCY,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    maxDurationMs = DEFAULT_MAX_DOWNLOAD_DURATION_MS,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
    retryJitterRatio = DEFAULT_RETRY_JITTER_RATIO,
    retryDelaysMs = null,
    random = Math.random,
    bandwidthLimitBytesPerSec = 0,
    minSpeedBytesPerSec = 0,
    lowSpeedWarmupMs = 6000,
    lowSpeedWindowMs = 8000,
    fetchImpl = globalThis.fetch,
    signal = null,
    verifyFile = null,
    onProgress = null,
    onRetry = null,
    onSourceSwitch = null,
    log = null,
    now = Date.now,
    sleep = sleepAbortable,
    userAgent = "LocalMCP/1.0",
    segmentRetryLimit = DEFAULT_SEGMENT_RETRY_LIMIT,
    probeTimeoutMs = null,
  } = options || {};

  if (!destPath) throw new Error("downloadUpdatePackage requires destPath");
  if (typeof fetchImpl !== "function") throw new Error("downloadUpdatePackage requires fetch");
  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
  } catch (err) {
    // Local directory creation failures (EACCES, ENOSPC, ENOTDIR, ...) must not leak raw fs
    // messages with absolute paths, and must be classified like every other disk failure.
    const failure = classifyDownloadFailure(err);
    const isDisk = failure.code === "DISK_WRITE_FAILED";
    throw createDownloadError({
      code: isDisk ? "DISK_WRITE_FAILED" : failure.code || "DISK_WRITE_FAILED",
      message: isDisk ? failure.message : describeDiskWriteError(err),
      url: String(rawUrl || ""),
      source: String(rawUrl || ""),
      httpStatus: 0,
      attempt: 0,
      action: "retry",
      actions: ["retry", "open_browser", "copy_checksum"],
      retryable: false,
      sources: [],
      lastSwitchReason: "",
    });
  }

  const normalizedExpectedSha = /^[0-9a-f]{64}$/i.test(String(expectedSha256 || "").trim())
    ? String(expectedSha256).trim().toLowerCase()
    : "";
  const thresholdBytes = normalizeRangeThresholdBytes(rangeThresholdBytes);
  const concurrencyLimit = Math.max(
    1,
    Math.min(normalizeDownloadConcurrency(maxConcurrency, MAX_DOWNLOAD_CONCURRENCY), Math.floor(Number(concurrency) || DEFAULT_DOWNLOAD_CONCURRENCY))
  );
  const maxDuration = normalizeMaxDownloadDurationMs(maxDurationMs);
  const startedAt = now();
  const deadline = startedAt + maxDuration;
  const stallMs = Math.max(50, Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS);
  const effectiveProbeTimeoutMs = Math.max(50, Number(probeTimeoutMs) > 0 ? Number(probeTimeoutMs) : Math.min(stallMs, 10_000));
  const limiter = createRateLimiter(bandwidthLimitBytesPerSec, { now, sleep, signal });

  const isCancelled = () => Boolean(signal && signal.aborted);
  const cancelledError = () => createAttemptError("CANCELLED", "UPDATE_DOWNLOAD_CANCELLED", { retryable: false, switchSource: false });
  const deadlineError = () =>
    createAttemptError(
      "TOTAL_DURATION_EXCEEDED",
      `下载超时：超过总时长上限（${formatDurationLimitMs(maxDuration)}）`,
      { retryable: false, switchSource: false }
    );
  const remainingMs = () => deadline - now();

  const trustedList = [];
  for (const rawCandidate of Array.isArray(candidates) ? candidates : []) {
    const candidate = String(rawCandidate || "").trim();
    if (!candidate || trustedList.includes(candidate)) continue;
    const trusted = typeof isTrustedUrl === "function" ? isTrustedUrl(candidate) : isTrustedUpdateUrl(candidate);
    if (trusted) trustedList.push(candidate);
  }
  if (trustedList.length === 0) {
    throw createDownloadError({
      code: "NO_TRUSTED_SOURCE",
      message: "没有可信的更新下载源（仅允许 HTTPS 白名单域名）",
      url: String(rawUrl || ""),
      source: String(rawUrl || ""),
      action: "open_browser",
      actions: ["open_browser"],
      sources: [],
    });
  }

  const segmentFilePrefix = `${partPath}.seg`;
  const mergePath = `${partPath}.merge`;
  const segmentFileOf = (index) => `${segmentFilePrefix}${index}`;

  function removeSegmentFiles() {
    const dir = path.dirname(partPath);
    const base = path.basename(partPath);
    try {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(`${base}.seg`) && /^.+\.part\.seg\d+$/.test(name)) {
          removeFileSafe(path.join(dir, name));
        }
      }
    } catch {}
  }

  function cleanupAllParts({ includeDest = false, includeVerified = false } = {}) {
    removeFileSafe(partPath);
    removeFileSafe(metaPath);
    removeFileSafe(mergePath);
    removeSegmentFiles();
    if (includeDest) removeFileSafe(destPath);
    if (includeVerified) removeFileSafe(verifiedPath);
  }

  function readMeta() {
    return readJsonFile(metaPath);
  }

  function writeMeta(meta) {
    writeJsonAtomic(metaPath, { ...meta, version: 2, updatedAt: new Date(now()).toISOString() });
  }

  const initialMeta = readMeta();
  let totalBytesKnown = Math.max(0, Number(expectedTotalBytes) || 0);
  if (totalBytesKnown <= 0 && initialMeta && initialMeta.url === rawUrl && Number(initialMeta.totalBytes) > 0) {
    totalBytesKnown = Number(initialMeta.totalBytes);
  }
  if (initialMeta && initialMeta.url && initialMeta.url !== rawUrl) {
    cleanupAllParts();
  }

  const triedMap = new Map();
  const hardFailed = new Set();
  const checksumFailed = new Set();
  let attemptsMade = 0;
  let retryWaitCount = 0;
  let lastSwitchReason = "";
  let lastErrorInfo = null;
  let activeSource = trustedList[0];
  let downloadedNow = 0;
  let activeMode = "single";
  let roundAttempted = new Set();
  let lastEmitAt = 0;
  let lastPct = -1;
  const speedSample = { time: 0, bytes: 0, bps: 0 };

  function resetSpeedSample(bytes) {
    speedSample.time = now();
    speedSample.bytes = Math.max(0, Number(bytes) || 0);
    speedSample.bps = 0;
  }

  function triedSnapshot() {
    const out = [];
    for (const url of trustedList) {
      const item = triedMap.get(url);
      if (!item) continue;
      out.push({
        url: item.url,
        code: item.code,
        httpStatus: item.httpStatus,
        attempts: item.attempts,
        message: item.message,
        timedOut: Boolean(item.timedOut),
      });
    }
    return out;
  }

  function recordTried(url, failure) {
    const prev = triedMap.get(url) || { url, attempts: 0, code: "", httpStatus: 0, message: "", timedOut: false };
    prev.attempts += 1;
    prev.code = failure.code || "DOWNLOAD_FAILED";
    prev.httpStatus = Number(failure.httpStatus) || 0;
    prev.message = failure.message || prev.code;
    prev.timedOut = Boolean(failure.timedOut);
    triedMap.set(url, prev);
    lastErrorInfo = { ...failure, url, originalError: failure.originalError || null };
  }

  function usableSources() {
    return trustedList.filter((u) => !hardFailed.has(u) && !checksumFailed.has(u));
  }

  function emitProgress({ force = false, retrying = false, ...extra } = {}) {
    if (typeof onProgress !== "function") return;
    const t = now();
    const dt = t - speedSample.time;
    if (!speedSample.time) {
      speedSample.time = t;
      speedSample.bytes = downloadedNow;
    } else if (dt >= 200 || force) {
      const deltaBytes = Math.max(0, downloadedNow - speedSample.bytes);
      const instant = dt > 0 ? (deltaBytes * 1000) / dt : 0;
      speedSample.bps = speedSample.bps > 0 ? speedSample.bps * 0.6 + instant * 0.4 : instant;
      speedSample.time = t;
      speedSample.bytes = downloadedNow;
    }
    const total = Math.max(0, Number(extra.totalBytes ?? totalBytesKnown) || 0);
    const pct = total > 0 ? Math.min(99, Math.floor((downloadedNow / total) * 100)) : 0;
    if (!force && pct === lastPct && t - lastEmitAt < MIN_PROGRESS_EMIT_INTERVAL_MS) return;
    lastPct = pct;
    lastEmitAt = t;
    const speed = Math.max(0, Math.round(speedSample.bps));
    const eta = speed > 0 && total > downloadedNow ? Math.ceil((total - downloadedNow) / speed) : 0;
    try {
      onProgress({
        downloading: true,
        verifying: false,
        retrying: Boolean(retrying),
        downloadProgress: pct,
        downloadedBytes: downloadedNow,
        totalBytes: total,
        downloadSpeedBytesPerSec: speed,
        downloadEtaSeconds: eta,
        downloadSource: activeSource,
        downloadTriedSources: triedSnapshot(),
        lastSourceSwitchReason: lastSwitchReason,
        downloadAttempt: attemptsMade,
        downloadRetryAttempt: retryWaitCount,
        downloadMode: activeMode,
        ...extra,
      });
    } catch {}
  }

  function emitVerifying({ sourceUrl, size, total, mode }) {
    if (typeof onProgress !== "function") return;
    try {
      onProgress({
        downloading: false,
        verifying: true,
        retrying: false,
        downloadProgress: 100,
        downloadedBytes: size,
        totalBytes: Math.max(size, Number(total) || 0),
        expectedBytes: Math.max(size, Number(total) || 0),
        downloadSpeedBytesPerSec: 0,
        downloadEtaSeconds: 0,
        downloadSource: sourceUrl,
        downloadTriedSources: triedSnapshot(),
        lastSourceSwitchReason: lastSwitchReason,
        downloadAttempt: attemptsMade,
        downloadRetryAttempt: retryWaitCount,
        downloadMode: mode,
      });
    } catch {}
  }

  function nextRetryDelay(index) {
    if (Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0) {
      const raw = Number(retryDelaysMs[Math.min(index, retryDelaysMs.length - 1)]);
      return Number.isFinite(raw) && raw >= 0 ? raw : 0;
    }
    return computeBackoffDelay(index, {
      baseDelayMs: retryBaseDelayMs,
      maxDelayMs: retryMaxDelayMs,
      jitterRatio: retryJitterRatio,
      random,
    });
  }

  function persistSegmentedMeta(sourceUrl, total, segs) {
    writeMeta({
      mode: "segmented",
      url: rawUrl,
      activeUrl: sourceUrl,
      etag: "",
      lastModified: "",
      totalBytes: total,
      expectedSha256: normalizedExpectedSha,
      segmentCount: segs.length,
      segments: segs.map((s) => ({ start: s.start, end: s.end, received: s.have })),
    });
  }

  function hasOtherUsableSource(sourceUrl) {
    return trustedList.some((u) => u !== sourceUrl && !hardFailed.has(u) && !checksumFailed.has(u));
  }

  async function probeSourceRange(sourceUrl) {
    if (remainingMs() <= 0) throw deadlineError();
    const runProbeFetch = async (init, timeoutMs) => {
      const ctrl = new AbortController();
      const unlink = linkAbortSignal(signal, ctrl);
      const timer = setTimeout(() => {
        try {
          ctrl.abort(createAttemptError("STALL_TIMEOUT", `下载超时（${formatDurationLimitMs(stallMs)} 无响应）`));
        } catch {}
      }, Math.max(50, timeoutMs));
      timer.unref?.();
      try {
        return await fetchImpl(sourceUrl, { ...init, redirect: "follow", signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
        unlink();
      }
    };
    let total = 0;
    let acceptsRanges = false;
    try {
      const headRes = await runProbeFetch(
        { method: "HEAD", headers: { "User-Agent": userAgent } },
        Math.min(effectiveProbeTimeoutMs, Math.max(50, remainingMs()))
      );
      if (headRes) {
        if (headRes.ok) {
          const len = Number(headRes.headers?.get?.("content-length") || 0);
          if (Number.isFinite(len) && len > 0) total = len;
          const acceptRanges = String(headRes.headers?.get?.("accept-ranges") || "").toLowerCase();
          if (acceptRanges.includes("bytes")) acceptsRanges = true;
        }
        try {
          await headRes.body?.cancel?.();
        } catch {}
      }
    } catch {
      if (isCancelled()) throw cancelledError();
    }
    if (!acceptsRanges && remainingMs() > 0) {
      try {
        const probeRes = await runProbeFetch(
          { headers: { Range: "bytes=0-0", "User-Agent": userAgent } },
          Math.min(effectiveProbeTimeoutMs, Math.max(50, remainingMs()))
        );
        if (probeRes) {
          if (probeRes.status === 206) {
            const cr = parseContentRange(probeRes.headers?.get?.("content-range"));
            if (cr && cr.start === 0) {
              acceptsRanges = true;
              if (cr.total > 0) total = cr.total;
            }
          } else if (probeRes.ok) {
            const len = Number(probeRes.headers?.get?.("content-length") || 0);
            if (!total && Number.isFinite(len) && len > 0) total = len;
          }
          try {
            await probeRes.body?.cancel?.();
          } catch {}
        }
      } catch {
        if (isCancelled()) throw cancelledError();
      }
    }
    return { total, acceptsRanges };
  }

  async function pumpResponseBody({
    res,
    filePath,
    flags,
    onChunk,
    resetStall,
    externalSignal,
    attemptSignal,
    onWriteError,
  }) {
    let written = 0;
    let failed = null;
    let iterator = null;
    let ending = false;
    const ws = fs.createWriteStream(filePath, { flags });

    const cancelBody = () => {
      try {
        const ret = iterator?.return?.();
        if (ret && typeof ret.catch === "function") ret.catch(() => {});
      } catch {}
      try {
        const ret = res?.body?.cancel?.();
        if (ret && typeof ret.catch === "function") ret.catch(() => {});
      } catch {}
    };

    const failWrite = (err) => {
      if (!failed) {
        failed = err instanceof Error ? err : new Error(String(err || "write failed"));
      }
      // Stop network reads immediately: abort the fetch attempt and cancel the response body
      // so a failing disk never turns into a retry storm that keeps consuming bandwidth.
      try {
        onWriteError?.(failed);
      } catch {}
      cancelBody();
      try {
        ws.destroy();
      } catch {}
    };

    const onWsError = (err) => failWrite(err);
    const onWsClose = () => {
      if (!ending && !failed) {
        const err = new Error("下载文件写入流提前关闭");
        err.code = "ERR_STREAM_PREMATURE_CLOSE";
        err.syscall = "write";
        failWrite(err);
      }
    };
    ws.on("error", onWsError);
    ws.on("close", onWsClose);

    const closeStreamSafe = () =>
      new Promise((resolve) => {
        ending = true;
        if (ws.closed || ws.destroyed) {
          resolve();
          return;
        }
        let done = false;
        let safetyTimer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          resolve();
        };
        ws.once("close", finish);
        ws.once("error", finish);
        safetyTimer = setTimeout(finish, 2000);
        safetyTimer.unref?.();
        try {
          ws.end();
        } catch {
          finish();
        }
      });
    const waitDrain = () =>
      new Promise((resolve) => {
        if (ws.closed || ws.destroyed || failed) {
          resolve();
          return;
        }
        const onDone = () => {
          ws.removeListener("drain", onDone);
          ws.removeListener("close", onDone);
          ws.removeListener("error", onDone);
          if (attemptSignal) attemptSignal.removeEventListener("abort", onDone);
          resolve();
        };
        ws.once("drain", onDone);
        ws.once("close", onDone);
        ws.once("error", onDone);
        if (attemptSignal) attemptSignal.addEventListener("abort", onDone, { once: true });
      });
    const assertHealthy = () => {
      if (failed) throw failed;
      if (externalSignal?.aborted) throw cancelledError();
      if (attemptSignal?.aborted) throw attemptSignal.reason || createAttemptError("ABORTED", "下载已中止", { retryable: true });
    };

    try {
      assertHealthy();
      iterator = res.body[Symbol.asyncIterator]();
      while (true) {
        assertHealthy();
        const step = await iterator.next();
        if (step.done) break;
        assertHealthy();
        resetStall?.();
        const chunk = step.value;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!buf.length) continue;
        if (onChunk) await onChunk(buf);
        assertHealthy();
        let canContinue = true;
        try {
          canContinue = ws.write(buf);
        } catch (writeErr) {
          failWrite(writeErr);
          throw failed;
        }
        written += buf.length;
        if (!canContinue) {
          await waitDrain();
          assertHealthy();
        }
      }
      ending = true;
      await closeStreamSafe();
      if (failed) throw failed;
    } catch (err) {
      cancelBody();
      try {
        await closeStreamSafe();
      } catch {}
      throw failed || err;
    } finally {
      ws.removeListener("error", onWsError);
      ws.removeListener("close", onWsClose);
      try {
        if (!ws.closed && !ws.destroyed) ws.destroy();
      } catch {}
    }
    return written;
  }

  function createAttemptTimers({ ctrl, onDeadline }) {
    let stallTimer = null;
    let deadlineTimer = null;
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      const remaining = remainingMs();
      if (remaining <= 0) {
        onDeadline?.();
        try {
          ctrl.abort(deadlineError());
        } catch {}
        return;
      }
      // When the overall deadline lands before the stall window, the stall timer is what
      // fires first (it is scheduled earlier). Report the deadline reason in that case so the
      // abort is never misclassified as a plain STALL_TIMEOUT.
      const deadlineBound = remaining <= stallMs;
      const stallReason = deadlineBound
        ? deadlineError()
        : createAttemptError("STALL_TIMEOUT", `下载超时（${formatDurationLimitMs(stallMs)} 无响应）`);
      stallTimer = setTimeout(() => {
        if (deadlineBound) onDeadline?.();
        try {
          ctrl.abort(stallReason);
        } catch {}
      }, Math.min(stallMs, remaining));
      stallTimer.unref?.();
    };
    const startDeadline = () => {
      const remaining = Math.max(0, remainingMs());
      deadlineTimer = setTimeout(() => {
        onDeadline?.();
        try {
          ctrl.abort(deadlineError());
        } catch {}
      }, remaining);
      deadlineTimer.unref?.();
    };
    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      stallTimer = null;
      deadlineTimer = null;
    };
    return { resetStall, startDeadline, cleanup };
  }

  async function attemptSingle(sourceUrl) {
    let meta = readMeta();
    const metaShaMismatch =
      Boolean(meta && meta.expectedSha256) && String(meta.expectedSha256 || "") !== normalizedExpectedSha;
    if (
      meta &&
      (meta.url !== rawUrl ||
        (meta.mode && meta.mode !== "single") ||
        metaShaMismatch)
    ) {
      cleanupAllParts();
      meta = null;
    }
    if (!meta) {
      removeFileSafe(partPath);
      removeFileSafe(mergePath);
    }
    let offset = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    let total = Number(meta?.totalBytes) || totalBytesKnown || 0;
    if (total > 0 && offset > total) {
      cleanupAllParts();
      meta = null;
      offset = 0;
    }
    // Mirror -> fallback resume keeps Range continuity across trusted sources, but bytes from
    // another source (or an unknown legacy origin) mark this attempt as "mixed". If a mixed
    // attempt fails SHA-256 the source is not blacklisted: partial data is discarded and the
    // source is retried once from byte zero. The taint is persisted in meta so it survives
    // further retries of the same attempt.
    let crossSourceResume = Boolean(
      offset > 0 && (Boolean(meta && meta.mixedSource) || String(meta?.activeUrl || "") !== sourceUrl)
    );
    if (total > 0) totalBytesKnown = total;
    downloadedNow = offset;
    resetSpeedSample(offset);
    activeMode = "single";

    const ctrl = new AbortController();
    const unlinkExternal = linkAbortSignal(signal, ctrl);
    const timers = createAttemptTimers({ ctrl, onDeadline: () => {} });
    let lowSpeedTimer = null;
    try {
      if (isCancelled()) throw cancelledError();
      if (remainingMs() <= 0) throw deadlineError();
      timers.startDeadline();
      timers.resetStall();
      const headers = { "User-Agent": userAgent };
      if (offset > 0) {
        headers.Range = `bytes=${offset}-`;
        if (meta && meta.activeUrl === sourceUrl) {
          if (meta.etag) headers["If-Range"] = meta.etag;
          else if (meta.lastModified) headers["If-Range"] = meta.lastModified;
        }
      }
      const res = await fetchImpl(sourceUrl, { redirect: "follow", signal: ctrl.signal, headers });
      timers.resetStall();
      if (isCancelled()) {
        try {
          await res.body?.cancel?.();
        } catch {}
        throw cancelledError();
      }
      if (res.url && isTrustedUrl && res.url !== sourceUrl && !isTrustedUrl(res.url)) {
        try {
          await res.body?.cancel?.();
        } catch {}
        throw createAttemptError("UNTRUSTED_REDIRECT", "下载被重定向到未受信任的域名，已拒绝", {
          retryable: false,
          switchSource: true,
        });
      }
      if (res.status === 416) {
        const remoteTotal = parseContentRangeTotal(res.headers?.get?.("content-range")) || Number(meta?.totalBytes) || 0;
        try {
          await res.body?.cancel?.();
        } catch {}
        if (offset > 0 && remoteTotal > 0 && offset === remoteTotal) {
          totalBytesKnown = remoteTotal;
          downloadedNow = offset;
          return { totalBytes: remoteTotal, bytes: offset, crossSourceResume };
        }
        cleanupAllParts();
        throw createAttemptError("HTTP_416", "HTTP 416 range mismatch", { httpStatus: 416, retryable: true });
      }
      if (res.status !== 200 && res.status !== 206) {
        try {
          await res.body?.cancel?.();
        } catch {}
        throw createAttemptError(`HTTP_${res.status}`, `下载失败 (HTTP ${res.status})`, {
          httpStatus: res.status,
          retryable: isRetryableHttpStatus(res.status),
          switchSource: true,
        });
      }
      if (!res.body) {
        throw createAttemptError("EMPTY_BODY", "下载失败: 空响应体", { retryable: true });
      }

      let flags = "w";
      let received = 0;
      let totalBytes = 0;
      if (res.status === 206 && offset > 0) {
        const cr = parseContentRange(res.headers?.get?.("content-range"));
        if (cr && cr.start !== offset) {
          cleanupAllParts();
          throw createAttemptError("RANGE_MISMATCH", `HTTP 206 分段起点不匹配 (${cr.start} != ${offset})`, { retryable: true });
        }
        flags = "a";
        received = offset;
        const crTotal = cr?.total || parseContentRangeTotal(res.headers?.get?.("content-range"));
        const contentLength = Number(res.headers?.get?.("content-length") || 0);
        totalBytes = crTotal || (contentLength > 0 ? offset + contentLength : Number(meta?.totalBytes) || totalBytesKnown || 0);
      } else if (res.status === 206) {
        const cr = parseContentRange(res.headers?.get?.("content-range"));
        if (cr && cr.start !== 0) {
          try {
            await res.body?.cancel?.();
          } catch {}
          throw createAttemptError("RANGE_MISMATCH", `HTTP 206 分段起点不匹配 (${cr.start} != 0)`, { retryable: true });
        }
        flags = "w";
        received = 0;
        const contentLength = Number(res.headers?.get?.("content-length") || 0);
        totalBytes = cr?.total || contentLength || totalBytesKnown || 0;
      } else {
        flags = "w";
        offset = 0;
        received = 0;
        crossSourceResume = false;
        totalBytes = Number(res.headers?.get?.("content-length") || 0);
      }
      if (totalBytes > 0) totalBytesKnown = totalBytes;
      const etag = res.headers?.get?.("etag") || (meta?.activeUrl === sourceUrl ? meta?.etag || "" : "");
      const lastModified =
        res.headers?.get?.("last-modified") || (meta?.activeUrl === sourceUrl ? meta?.lastModified || "" : "");
      writeMeta({
        mode: "single",
        url: rawUrl,
        activeUrl: sourceUrl,
        etag,
        lastModified,
        totalBytes: totalBytesKnown || totalBytes || received,
        expectedSha256: normalizedExpectedSha,
        mixedSource: crossSourceResume,
      });

      downloadedNow = received;
      emitProgress({ force: true, retrying: false, downloadMode: "single", totalBytes: totalBytesKnown || totalBytes || received });

      const hasFallback = hasOtherUsableSource(sourceUrl);
      const minSpeedBps = Number(minSpeedBytesPerSec) || 0;
      const warmup = Math.max(0, Number(lowSpeedWarmupMs) || 0);
      const windowMs = Math.max(50, Number(lowSpeedWindowMs) || 8000);
      const streamStartAt = now();
      let windowStartAt = streamStartAt;
      let windowStartBytes = received;
      if (hasFallback && minSpeedBps > 0 && (totalBytesKnown === 0 || totalBytesKnown - received > minSpeedBps)) {
        const intervalMs = Math.max(50, Math.min(1000, Math.floor(windowMs / 2)));
        lowSpeedTimer = setInterval(() => {
          if (isCancelled() || ctrl.signal.aborted) return;
          const t = now();
          if (t - streamStartAt < warmup) {
            windowStartAt = t;
            windowStartBytes = received;
            return;
          }
          const elapsed = t - windowStartAt;
          if (elapsed < windowMs) return;
          const delta = Math.max(0, received - windowStartBytes);
          const avgBps = (delta * 1000) / Math.max(1, elapsed);
          if (avgBps < minSpeedBps) {
            try {
              ctrl.abort(
                createAttemptError(
                  "LOW_SPEED",
                  `下载速度过慢 (${Math.round(avgBps / 1024)} KB/s < ${Math.round(minSpeedBps / 1024)} KB/s)，切换更优下载源`,
                  { retryable: true, switchSource: true }
                )
              );
            } catch {}
            return;
          }
          windowStartAt = t;
          windowStartBytes = received;
        }, intervalMs);
        lowSpeedTimer.unref?.();
      }

      await pumpResponseBody({
        res,
        filePath: partPath,
        flags,
        resetStall: timers.resetStall,
        externalSignal: signal,
        attemptSignal: ctrl.signal,
        onWriteError: (writeErr) => {
          if (!ctrl.signal.aborted) {
            try {
              ctrl.abort(createDiskWriteError(writeErr));
            } catch {}
          }
        },
        onChunk: async (buf) => {
          await limiter.consume(buf.length);
          received += buf.length;
          downloadedNow = received;
          emitProgress({ retrying: false, downloadMode: "single", totalBytes: totalBytesKnown || totalBytes || received });
        },
      });
      if (isCancelled()) throw cancelledError();
      if (totalBytesKnown > 0 && received < totalBytesKnown) {
        throw createAttemptError("TRUNCATED_RESPONSE", `连接提前断开 (${received}/${totalBytesKnown} bytes)`, { retryable: true });
      }
      if (totalBytesKnown > 0 && received > totalBytesKnown) {
        throw createAttemptError("SIZE_MISMATCH", `下载体积超出预期 (${received}/${totalBytesKnown} bytes)`, { retryable: true });
      }
      return { totalBytes: totalBytesKnown || received, bytes: received, crossSourceResume };
    } catch (err) {
      if (isCancelled()) throw cancelledError();
      const reason = ctrl.signal.reason;
      if (reason && reason.downloadCode) throw reason;
      if (remainingMs() <= 0) throw deadlineError();
      throw err;
    } finally {
      if (lowSpeedTimer) clearInterval(lowSpeedTimer);
      timers.cleanup();
      unlinkExternal();
    }
  }

  async function attemptSegmented(sourceUrl, total) {
    const count = concurrencyLimit;
    if (count < 2 || total <= 0) {
      throw createAttemptError("RANGE_UNSUPPORTED", "并发分段不可用", { retryable: false, switchSource: false });
    }
    const segLen = Math.ceil(total / count);
    const segs = [];
    for (let i = 0; i < count; i += 1) {
      const start = i * segLen;
      const end = Math.min(total, start + segLen) - 1;
      if (start > end) break;
      segs.push({
        index: segs.length,
        start,
        end,
        len: end - start + 1,
        filePath: segmentFileOf(segs.length),
        have: 0,
      });
    }
    const existingMeta = readMeta();
    const canResume = Boolean(
      existingMeta &&
        existingMeta.mode === "segmented" &&
        existingMeta.url === rawUrl &&
        existingMeta.activeUrl === sourceUrl &&
        Number(existingMeta.totalBytes) === total &&
        Number(existingMeta.segmentCount) === segs.length &&
        String(existingMeta.expectedSha256 || "") === normalizedExpectedSha &&
        Array.isArray(existingMeta.segments) &&
        existingMeta.segments.length === segs.length &&
        existingMeta.segments.every((s, i) => Number(s.start) === segs[i].start && Number(s.end) === segs[i].end)
    );
    if (!canResume) {
      cleanupAllParts();
      removeFileSafe(partPath);
    } else {
      removeFileSafe(partPath);
      removeFileSafe(mergePath);
    }
    for (const seg of segs) {
      let have = 0;
      try {
        if (fs.existsSync(seg.filePath)) have = fs.statSync(seg.filePath).size;
      } catch {
        have = 0;
      }
      if (have > seg.len) {
        removeFileSafe(seg.filePath);
        have = 0;
      }
      seg.have = have;
    }
    activeMode = "segmented";
    totalBytesKnown = total;
    downloadedNow = segs.reduce((sum, seg) => sum + seg.have, 0);
    resetSpeedSample(downloadedNow);
    persistSegmentedMeta(sourceUrl, total, segs);
    emitProgress({ force: true, retrying: false, downloadMode: "segmented", totalBytes: total });

    let lastMetaWriteAt = now();
    const persistThrottled = () => {
      const t = now();
      if (t - lastMetaWriteAt >= 250) {
        lastMetaWriteAt = t;
        persistSegmentedMeta(sourceUrl, total, segs);
      }
    };

    const groupCtrl = new AbortController();
    const onExternalAbort = () => {
      if (!groupCtrl.signal.aborted) {
        try {
          groupCtrl.abort(cancelledError());
        } catch {}
      }
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    async function runSegment(seg) {
      let segRetries = 0;
      while (seg.have < seg.len) {
        if (isCancelled()) throw cancelledError();
        if (groupCtrl.signal.aborted) throw groupCtrl.signal.reason || cancelledError();
        if (remainingMs() <= 0) throw deadlineError();
        const bytesAtAttemptStart = seg.have;
        const ctrl = new AbortController();
        const unlinkGroup = linkAbortSignal(groupCtrl.signal, ctrl);
        const timers = createAttemptTimers({ ctrl, onDeadline: () => {} });
        try {
          timers.startDeadline();
          timers.resetStall();
          const res = await fetchImpl(sourceUrl, {
            redirect: "follow",
            signal: ctrl.signal,
            headers: {
              "User-Agent": userAgent,
              Range: `bytes=${seg.start + seg.have}-${seg.end}`,
            },
          });
          timers.resetStall();
          if (isCancelled()) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw cancelledError();
          }
          if (groupCtrl.signal.aborted) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw groupCtrl.signal.reason || cancelledError();
          }
          if (res.url && isTrustedUrl && res.url !== sourceUrl && !isTrustedUrl(res.url)) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw createAttemptError("UNTRUSTED_REDIRECT", "下载被重定向到未受信任的域名，已拒绝", {
              retryable: false,
              switchSource: true,
            });
          }
          if (res.status === 200) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw createAttemptError("RANGE_UNSUPPORTED", "服务器不支持分段 Range，回退单连接", {
              retryable: false,
              switchSource: false,
            });
          }
          if (res.status === 416) {
            const crTotal = parseContentRangeTotal(res.headers?.get?.("content-range"));
            try {
              await res.body?.cancel?.();
            } catch {}
            if (crTotal && crTotal !== total) {
              throw createAttemptError("SOURCE_CHANGED", `下载源文件总长变化 (${crTotal} != ${total})`, {
                retryable: false,
                switchSource: true,
              });
            }
            let size = 0;
            try {
              size = fs.existsSync(seg.filePath) ? fs.statSync(seg.filePath).size : 0;
            } catch {
              size = 0;
            }
            if (size === seg.len) {
              downloadedNow += seg.len - seg.have;
              seg.have = seg.len;
              persistSegmentedMeta(sourceUrl, total, segs);
              break;
            }
            downloadedNow = Math.max(0, downloadedNow - seg.have);
            seg.have = 0;
            removeFileSafe(seg.filePath);
            throw createAttemptError("HTTP_416", "HTTP 416 range mismatch", { httpStatus: 416, retryable: true });
          }
          if (res.status !== 206) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw createAttemptError(`HTTP_${res.status}`, `下载失败 (HTTP ${res.status})`, {
              httpStatus: res.status,
              retryable: isRetryableHttpStatus(res.status),
              switchSource: true,
            });
          }
          const cr = parseContentRange(res.headers?.get?.("content-range"));
          const expectedStart = seg.start + seg.have;
          if (!cr || cr.start !== expectedStart || cr.end !== seg.end || (cr.total && cr.total !== total)) {
            try {
              await res.body?.cancel?.();
            } catch {}
            throw createAttemptError(
              "RANGE_MISMATCH",
              `分段响应范围不匹配 (${res.headers?.get?.("content-range") || "missing"})`,
              { retryable: true }
            );
          }
          if (!res.body) {
            throw createAttemptError("EMPTY_BODY", "下载失败: 空响应体", { retryable: true });
          }
          const flags = seg.have === 0 ? "w" : "a";
          await pumpResponseBody({
            res,
            filePath: seg.filePath,
            flags,
            resetStall: timers.resetStall,
            externalSignal: signal,
            attemptSignal: ctrl.signal,
            onWriteError: (writeErr) => {
              if (!ctrl.signal.aborted) {
                try {
                  ctrl.abort(createDiskWriteError(writeErr));
                } catch {}
              }
            },
            onChunk: async (buf) => {
              await limiter.consume(buf.length);
              seg.have += buf.length;
              downloadedNow += buf.length;
              if (downloadedNow > total) downloadedNow = total;
              persistThrottled();
              emitProgress({ retrying: false, downloadMode: "segmented", totalBytes: total });
            },
          });
          if (seg.have < seg.len) {
            throw createAttemptError("TRUNCATED_RESPONSE", `连接提前断开 (${seg.have}/${seg.len} bytes)`, { retryable: true });
          }
          persistSegmentedMeta(sourceUrl, total, segs);
        } catch (err) {
          try {
            const diskSize = fs.existsSync(seg.filePath) ? fs.statSync(seg.filePath).size : 0;
            const clamped = Math.max(0, Math.min(seg.len, diskSize));
            if (clamped !== seg.have) {
              downloadedNow = Math.max(0, downloadedNow - seg.have + clamped);
              seg.have = clamped;
            }
          } catch {}
          if (isCancelled()) throw cancelledError();
          if (groupCtrl.signal.aborted) throw groupCtrl.signal.reason || cancelledError();
          const reason = ctrl.signal.reason;
          const effectiveErr = reason && reason.downloadCode ? reason : err;
          const failure = classifyDownloadFailure(effectiveErr);
          if (failure.fatal) {
            throw createAttemptError(failure.code, failure.message, {
              httpStatus: failure.httpStatus,
              retryable: false,
              switchSource: false,
              fatal: true,
            });
          }
          if (failure.code === "RANGE_UNSUPPORTED" || failure.code === "UNTRUSTED_REDIRECT") {
            throw createAttemptError(failure.code, failure.message, {
              httpStatus: failure.httpStatus,
              retryable: false,
              switchSource: failure.code !== "RANGE_UNSUPPORTED",
            });
          }
          if (!failure.retryable) {
            throw createAttemptError(failure.code, failure.message, {
              httpStatus: failure.httpStatus,
              retryable: false,
              switchSource: true,
            });
          }
          if (seg.have > bytesAtAttemptStart) segRetries = 0;
          else segRetries += 1;
          if (segRetries > Math.max(0, Number(segmentRetryLimit) || 0)) {
            throw createAttemptError(failure.code, failure.message, {
              httpStatus: failure.httpStatus,
              retryable: true,
              switchSource: true,
            });
          }
          retryWaitCount += 1;
          const delay = nextRetryDelay(segRetries - 1);
          persistSegmentedMeta(sourceUrl, total, segs);
          emitProgress({ force: true, retrying: true, downloadMode: "segmented", totalBytes: total });
          if (typeof onRetry === "function") {
            try {
              onRetry({ source: sourceUrl, attempt: attemptsMade, retry: retryWaitCount, delayMs: delay, code: failure.code, message: failure.message });
            } catch {}
          }
          const waitMs = Math.min(delay, Math.max(0, remainingMs()));
          await sleep(waitMs, groupCtrl.signal);
          if (isCancelled()) throw cancelledError();
          if (groupCtrl.signal.aborted) throw groupCtrl.signal.reason || cancelledError();
          if (remainingMs() <= 0) throw deadlineError();
        } finally {
          timers.cleanup();
          unlinkGroup();
        }
      }
    }

    const workers = segs.map((seg) =>
      runSegment(seg).catch((err) => {
        if (!groupCtrl.signal.aborted) {
          try {
            groupCtrl.abort(err);
          } catch {}
        }
        throw err;
      })
    );
    try {
      await Promise.all(workers);
    } catch (err) {
      try {
        if (!groupCtrl.signal.aborted) groupCtrl.abort(err);
      } catch {}
      await Promise.allSettled(workers);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      persistSegmentedMeta(sourceUrl, total, segs);
      if (isCancelled()) throw cancelledError();
      const reason = groupCtrl.signal.reason;
      const firstErr = err || reason;
      const firstFailure = classifyDownloadFailure(firstErr);
      const isDeadlineAbort = Boolean(firstErr && firstErr.downloadCode === "TOTAL_DURATION_EXCEEDED");
      // Hard failures (untrusted redirect, source changed, disk write failure, ...) must not
      // leave a meta file or partial segments behind; timeout/cancel keep them for resume.
      if (
        firstErr &&
        (firstErr.downloadCode === "RANGE_UNSUPPORTED" ||
          (!isDeadlineAbort && (firstFailure.fatal || !firstFailure.retryable)))
      ) {
        cleanupAllParts();
      }
      if (isDeadlineAbort) throw firstErr;
      throw firstErr;
    }
    if (signal) signal.removeEventListener("abort", onExternalAbort);

    if (isCancelled()) throw cancelledError();
    if (remainingMs() <= 0) throw deadlineError();
    for (const seg of segs) {
      let size = 0;
      try {
        size = fs.statSync(seg.filePath).size;
      } catch {
        size = 0;
      }
      if (size !== seg.len) {
        throw createAttemptError("SEGMENT_INCOMPLETE", `分段合并前校验失败 (${size}/${seg.len} bytes)`, { retryable: true });
      }
    }
    removeFileSafe(mergePath);
    try {
      for (const seg of segs) {
        await pipeline(
          fs.createReadStream(seg.filePath),
          fs.createWriteStream(mergePath, { flags: seg.index === 0 ? "w" : "a" })
        );
        if (isCancelled()) throw cancelledError();
      }
      const mergedSize = fs.statSync(mergePath).size;
      if (mergedSize !== total) {
        throw createAttemptError("SIZE_MISMATCH", `合并体积不匹配 (${mergedSize}/${total} bytes)`, { retryable: true });
      }
      removeFileSafe(partPath);
      fs.renameSync(mergePath, partPath);
      for (const seg of segs) removeFileSafe(seg.filePath);
      writeMeta({
        mode: "single",
        url: rawUrl,
        activeUrl: sourceUrl,
        etag: "",
        lastModified: "",
        totalBytes: total,
        expectedSha256: normalizedExpectedSha,
      });
      downloadedNow = total;
      emitProgress({ force: true, retrying: false, downloadMode: "single", totalBytes: total });
      return { totalBytes: total, bytes: total };
    } catch (err) {
      removeFileSafe(mergePath);
      if (isCancelled()) throw cancelledError();
      throw err;
    }
  }

  async function downloadFromSource(sourceUrl) {
    let meta = readMeta();
    if (meta && meta.url && meta.url !== rawUrl) {
      cleanupAllParts();
      meta = null;
    }
    let total = Math.max(0, Number(expectedTotalBytes) || 0);
    if (total <= 0 && meta && Number(meta.totalBytes) > 0) total = Number(meta.totalBytes);
    let useSegmented = false;
    if (concurrencyLimit >= 2) {
      if (total > thresholdBytes) {
        const probe = await probeSourceRange(sourceUrl);
        if (isCancelled()) throw cancelledError();
        if (probe.total > 0) total = probe.total;
        useSegmented = Boolean(probe.acceptsRanges && total > thresholdBytes);
      } else if (total === 0) {
        const probe = await probeSourceRange(sourceUrl);
        if (isCancelled()) throw cancelledError();
        if (probe.total > 0) total = probe.total;
        useSegmented = Boolean(probe.acceptsRanges && total > thresholdBytes);
      }
    }
    if (total > 0) totalBytesKnown = total;
    if (useSegmented) {
      try {
        const res = await attemptSegmented(sourceUrl, total);
        return { mode: "segmented", ...res };
      } catch (err) {
        if (isCancelled()) throw cancelledError();
        if (err && err.downloadCode === "RANGE_UNSUPPORTED") {
          cleanupAllParts();
          const res = await attemptSingle(sourceUrl);
          return { mode: "single", ...res };
        }
        if (err && err.downloadCode === "SOURCE_CHANGED") {
          cleanupAllParts();
        }
        throw err;
      }
    }
    const res = await attemptSingle(sourceUrl);
    return { mode: "single", ...res };
  }

  async function runVerification(partFile, sourceUrl, mode, total) {
    let size = 0;
    try {
      size = fs.statSync(partFile).size;
    } catch {
      size = 0;
    }
    emitVerifying({ sourceUrl, size, total, mode });
    const expected = normalizedExpectedSha;
    if (typeof verifyFile === "function") {
      try {
        const result = await verifyFile({
          filePath: partFile,
          sourceUrl,
          attempt: attemptsMade,
          expectedSha256: expected,
          bytes: size,
        });
        if (result && result.ok) {
          const sha = String(result.sha256 || "").toLowerCase();
          if (!/^[0-9a-f]{64}$/.test(sha)) {
            return { ok: false, code: "VERIFY_FAILED", message: "校验器未返回有效 SHA-256", fatal: true, switchSource: false };
          }
          return { ok: true, sha256: sha, bytes: Number(result.bytes) || size };
        }
        return {
          ok: false,
          code: result?.code || "CHECKSUM_MISMATCH",
          message: result?.message || "安装包 SHA-256 校验失败",
          switchSource: result?.switchSource !== false,
          fatal: Boolean(result?.fatal),
          retryable: Boolean(result?.retryable),
        };
      } catch (err) {
        if (isCancelled()) throw cancelledError();
        return {
          ok: false,
          code: err?.downloadCode || "VERIFY_FAILED",
          message: err instanceof Error ? err.message : String(err),
          switchSource: true,
          retryable: true,
        };
      }
    }
    const actualSha = await hashFileSha256(partFile);
    if (!expected) {
      return {
        ok: false,
        code: "CHECKSUM_UNAVAILABLE",
        message: "未能获取官方 SHA-256 校验摘要，已拒绝应用未校验安装包",
        switchSource: false,
        fatal: true,
      };
    }
    if (actualSha !== expected) {
      return {
        ok: false,
        code: "CHECKSUM_MISMATCH",
        message: `安装包 SHA-256 校验失败 (expected ${expected.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`,
        switchSource: true,
      };
    }
    return { ok: true, sha256: actualSha, bytes: size };
  }

  function buildAggregateError({ timedOut = false, fatal = false } = {}) {
    const sources = triedSnapshot();
    const last = lastErrorInfo || {};
    let code = fatal && last.code ? last.code : timedOut ? "TOTAL_DURATION_EXCEEDED" : last.code || "DOWNLOAD_FAILED";
    if (!timedOut && !fatal && sources.length > 0 && sources.every((s) => s.code === "CHECKSUM_MISMATCH")) {
      code = "CHECKSUM_MISMATCH";
    }
    const sourceRepeatsDurationLimit =
      timedOut && sources.length === 1 && String(sources[0].message || "").includes("总时长上限");
    const prefix = timedOut
      ? sourceRepeatsDurationLimit
        ? "更新包下载超时"
        : `更新包下载超时（超过 ${formatDurationLimitMs(maxDuration)} 总时长上限）`
      : "更新包下载失败";
    // Multi-source failures stay compact here; per-source URL/code/message live in `sources`.
    const briefReason = (s) => (Number(s.httpStatus) > 0 ? `HTTP ${s.httpStatus}` : s.code || "DOWNLOAD_FAILED");
    const message =
      sources.length > 1
        ? `${prefix}（已尝试 ${sources.length} 个源: ${sources.map(briefReason).join(", ")}）`
        : sources.length === 1
          ? `${prefix}: ${sources[0].url}: ${sources[0].message}`
          : `${prefix}: 无可用下载源`;
    const diskFatal = Boolean(fatal) && code === "DISK_WRITE_FAILED";
    const canSwitch = !fatal && trustedList.length > 1;
    const retryAllowed = timedOut || Boolean(last.retryable) || diskFatal;
    const actions = Array.from(
      new Set([...(canSwitch ? ["switch_source"] : []), ...(retryAllowed ? ["retry"] : []), "open_browser", "copy_checksum"])
    );
    const action = diskFatal ? "retry" : canSwitch ? "switch_source" : retryAllowed ? "retry" : "open_browser";
    return createDownloadError({
      code,
      message,
      url: String(rawUrl || activeSource || ""),
      source: String(activeSource || ""),
      httpStatus: Number(last.httpStatus) || 0,
      attempt: attemptsMade,
      action,
      actions,
      retryable: Boolean(last.retryable),
      sources,
      lastSwitchReason,
      cause: last.originalError || null,
    });
  }

  async function handleFailure(sourceUrl, failure) {
    const isDeadlineFailure = Boolean(failure.timedOut) || failure.code === "TOTAL_DURATION_EXCEEDED";
    if (isDeadlineFailure) {
      // Same preservation rule as the main loop deadline path: never overwrite a concrete
      // per-source reason with the generic timeout reason.
      const prev = triedMap.get(sourceUrl);
      if (prev) {
        prev.attempts += 1;
        prev.timedOut = true;
        triedMap.set(sourceUrl, prev);
      } else {
        recordTried(sourceUrl, { ...failure, code: "TOTAL_DURATION_EXCEEDED", timedOut: true });
      }
      log?.("warn", `Update download failure on ${sourceUrl} [TOTAL_DURATION_EXCEEDED]: ${failure.message}`);
      return { done: true, timedOut: true };
    }
    recordTried(sourceUrl, failure);
    log?.("warn", `Update download failure on ${sourceUrl} [${failure.code}]: ${failure.message}`);
    if (failure.fatal) {
      return { done: true, fatal: true };
    }
    const retryable = Boolean(failure.retryable);
    const isChecksum = failure.code === "CHECKSUM_MISMATCH";
    if (isChecksum && failure.mixedSourceBytes) {
      // The file was assembled while resuming across sources, so a checksum failure may come
      // from foreign prefix bytes rather than this source. Do not blacklist it: drop the
      // mixed data (already cleaned) and retry this same source once from byte zero.
      triedMap.delete(sourceUrl);
      if (lastErrorInfo && lastErrorInfo.url === sourceUrl) lastErrorInfo = null;
      roundAttempted.add(sourceUrl);
      resetSpeedSample(0);
      downloadedNow = 0;
      emitProgress({ force: true, retrying: true });
      log?.("warn", `Discarding mixed-source partial data for ${sourceUrl}; retrying from byte zero`);
      return { done: false };
    }
    if (isChecksum) {
      checksumFailed.add(sourceUrl);
    } else if (!retryable) {
      if (failure.code !== "RANGE_UNSUPPORTED") hardFailed.add(sourceUrl);
    }
    const usable = usableSources();
    if (usable.length === 0) return { done: true };
    roundAttempted.add(sourceUrl);
    const startIdx = trustedList.indexOf(sourceUrl);
    let nextSource = "";
    for (let offset = 1; offset <= trustedList.length; offset += 1) {
      const cand = trustedList[(startIdx + offset) % trustedList.length];
      if (!usable.includes(cand)) continue;
      if (!roundAttempted.has(cand)) {
        nextSource = cand;
        break;
      }
    }
    if (nextSource) {
      if (nextSource !== activeSource) {
        lastSwitchReason = failure.message || failure.code;
        activeSource = nextSource;
        resetSpeedSample(downloadedNow);
        emitProgress({ force: true, retrying: true });
        try {
          onSourceSwitch?.({
            from: sourceUrl,
            to: nextSource,
            reason: lastSwitchReason,
            code: failure.code,
            triedSources: triedSnapshot(),
          });
        } catch {}
        log?.("warn", `Switching update download source to ${nextSource} (${failure.code})`);
      }
      return { done: false, switched: true };
    }
    if (usable.length === 0) return { done: true };
    const remaining = remainingMs();
    if (remaining <= 0) return { done: true, timedOut: true };
    const delay = nextRetryDelay(retryWaitCount);
    retryWaitCount += 1;
    emitProgress({ force: true, retrying: true });
    try {
      onRetry?.({
        source: activeSource,
        attempt: attemptsMade,
        retry: retryWaitCount,
        delayMs: delay,
        code: failure.code,
        message: failure.message,
      });
    } catch {}
    log?.("warn", `Retrying update download in ${delay}ms (retry #${retryWaitCount}, ${failure.code})`);
    await sleep(Math.min(delay, Math.max(0, remaining)), signal);
    if (isCancelled()) throw cancelledError();
    if (remainingMs() <= 0) return { done: true, timedOut: true };
    roundAttempted = new Set();
    const afterIdx = trustedList.indexOf(activeSource);
    let retrySource = "";
    for (let offset = 1; offset <= trustedList.length; offset += 1) {
      const cand = trustedList[(afterIdx + offset) % trustedList.length];
      if (usable.includes(cand)) {
        retrySource = cand;
        break;
      }
    }
    if (!retrySource) retrySource = usable[0];
    if (retrySource !== activeSource) {
      lastSwitchReason = failure.message || failure.code;
      activeSource = retrySource;
      resetSpeedSample(downloadedNow);
      emitProgress({ force: true, retrying: true });
      try {
        onSourceSwitch?.({
          from: sourceUrl,
          to: retrySource,
          reason: lastSwitchReason,
          code: failure.code,
          triedSources: triedSnapshot(),
        });
      } catch {}
    }
    return { done: false };
  }

  while (true) {
    if (isCancelled()) throw cancelledError();
    if (remainingMs() <= 0) throw buildAggregateError({ timedOut: true });
    const usable = usableSources();
    if (usable.length === 0) throw buildAggregateError();
    if (!usable.includes(activeSource)) {
      const prevIdx = Math.max(0, trustedList.indexOf(activeSource));
      let picked = "";
      for (let offset = 1; offset <= trustedList.length; offset += 1) {
        const cand = trustedList[(prevIdx + offset) % trustedList.length];
        if (usable.includes(cand)) {
          picked = cand;
          break;
        }
      }
      activeSource = picked || usable[0];
      resetSpeedSample(downloadedNow);
    }
    attemptsMade += 1;
    resetSpeedSample(downloadedNow);
    emitProgress({ force: true, retrying: false });
    let downloaded;
    try {
      downloaded = await downloadFromSource(activeSource);
    } catch (err) {
      if (isCancelled()) throw cancelledError();
      const failure = classifyDownloadFailure(err);
      if (failure.code === "CANCELLED") throw cancelledError();
      if (remainingMs() <= 0) {
        // The deadline aborts whatever attempt is in flight. If this source already has a
        // concrete failure recorded, keep that reason (code/httpStatus/message) and only mark
        // it as timed out; the generic timeout reason is recorded only for a source that has
        // no recorded failure yet, so the per-source list always shows the real cause.
        const prev = triedMap.get(activeSource);
        if (prev) {
          prev.attempts += 1;
          prev.timedOut = true;
          triedMap.set(activeSource, prev);
        } else if (TIMEOUT_ABORT_CODES.has(failure.code)) {
          recordTried(activeSource, {
            ...failure,
            code: "TOTAL_DURATION_EXCEEDED",
            timedOut: true,
            message:
              failure.code === "TOTAL_DURATION_EXCEEDED"
                ? failure.message
                : `${failure.message}（已到时）`,
          });
        } else {
          recordTried(activeSource, {
            ...failure,
            timedOut: true,
            message: `${failure.message}（已到时）`,
          });
        }
        throw buildAggregateError({ timedOut: true });
      }
      const decision = await handleFailure(activeSource, failure);
      if (decision.done) throw buildAggregateError({ timedOut: Boolean(decision.timedOut), fatal: Boolean(decision.fatal) });
      continue;
    }
    const total = Number(downloaded.totalBytes) || totalBytesKnown || 0;
    totalBytesKnown = total || totalBytesKnown;
    downloadedNow = Number(downloaded.bytes) || 0;
    emitProgress({ force: true, retrying: false, totalBytes: totalBytesKnown });
    const verifyRes = await runVerification(partPath, activeSource, downloaded.mode, totalBytesKnown);
    if (verifyRes.ok) {
      const finalSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      if (totalBytesKnown > 0 && finalSize !== totalBytesKnown) {
        const sizeFailure = {
          code: "SIZE_MISMATCH",
          message: `文件体积校验不匹配 (${finalSize}/${totalBytesKnown} bytes)`,
          httpStatus: 0,
          retryable: true,
          switchSource: true,
        };
        cleanupAllParts({ includeDest: true, includeVerified: true });
        const decision = await handleFailure(activeSource, sizeFailure);
        if (decision.done) throw buildAggregateError({ timedOut: Boolean(decision.timedOut), fatal: Boolean(decision.fatal) });
        continue;
      }
      if (isCancelled()) throw cancelledError();
      try {
        if (fs.existsSync(destPath)) removeFileSafe(destPath);
        fs.renameSync(partPath, destPath);
      } catch (err) {
        throw createDownloadError({
          code: "FINALIZE_FAILED",
          message: describeDiskWriteError(err),
          url: rawUrl || activeSource,
          source: activeSource,
          httpStatus: 0,
          attempt: attemptsMade,
          action: "retry",
          actions: ["retry", "open_browser"],
          retryable: true,
          sources: triedSnapshot(),
          lastSwitchReason,
        });
      }
      removeFileSafe(metaPath);
      removeFileSafe(mergePath);
      removeSegmentFiles();
      return {
        ok: true,
        destPath,
        bytes: finalSize,
        sha256: verifyRes.sha256,
        attempts: attemptsMade,
        currentSource: activeSource,
        triedSources: triedSnapshot(),
        mode: downloaded.mode,
      };
    }
    const verifyFailure = {
      code: verifyRes.code || "CHECKSUM_MISMATCH",
      message: verifyRes.message || "安装包 SHA-256 校验失败",
      httpStatus: 0,
      retryable: Boolean(verifyRes.retryable),
      switchSource: verifyRes.switchSource !== false,
      fatal: Boolean(verifyRes.fatal),
      mixedSourceBytes: Boolean(downloaded.crossSourceResume) && (verifyRes.code || "CHECKSUM_MISMATCH") === "CHECKSUM_MISMATCH",
    };
    cleanupAllParts({ includeDest: true, includeVerified: true });
    const decision = await handleFailure(activeSource, verifyFailure);
    if (decision.done) throw buildAggregateError({ timedOut: Boolean(decision.timedOut), fatal: Boolean(decision.fatal) });
  }
}

function serializeDownloadError(err, extra = {}) {
  if (!err || typeof err !== "object") {
    return {
      code: "DOWNLOAD_FAILED",
      message: String(err || "download failed"),
      url: "",
      source: "",
      httpStatus: 0,
      attempt: 0,
      action: "retry",
      actions: ["retry", "open_browser"],
      sources: [],
      ...extra,
    };
  }
  const action = String(err.action || "retry");
  return {
    code: String(err.code || err.downloadCode || "DOWNLOAD_FAILED"),
    message: String(err.message || err.code || "download failed"),
    url: String(err.url || extra.url || ""),
    source: String(err.source || extra.source || ""),
    httpStatus: Number(err.httpStatus) || 0,
    attempt: Number(err.attempt) || Number(extra.attempt) || 0,
    action,
    actions: Array.isArray(err.actions) && err.actions.length > 0 ? err.actions.slice() : [action],
    sources: Array.isArray(err.sources) ? err.sources.map((s) => ({ ...s })) : [],
    lastSourceSwitchReason: String(err.lastSourceSwitchReason || extra.lastSourceSwitchReason || ""),
  };
}

function sanitizeDownloadErrorUrl(serialized, isTrustedUrl) {
  if (!serialized || typeof serialized !== "object") return serialized;
  const url = String(serialized.url || "").trim();
  if (!url) return serialized;
  const trusted = typeof isTrustedUrl === "function" && Boolean(isTrustedUrl(url));
  return trusted ? serialized : { ...serialized, url: "" };
}

module.exports = {
  DEFAULT_DOWNLOAD_CONCURRENCY,
  MAX_DOWNLOAD_CONCURRENCY,
  DEFAULT_RANGE_THRESHOLD_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_MAX_DOWNLOAD_DURATION_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_RETRY_JITTER_RATIO,
  normalizeMirrorBaseUrl,
  normalizeUpdateMirrorUrls,
  normalizeDownloadConcurrency,
  normalizeRangeThresholdBytes,
  normalizeMaxDownloadDurationMs,
  normalizeBandwidthLimitBytesPerSec,
  isTrustedMirrorCandidate,
  isTrustedUpdateUrl,
  buildMirrorCandidateUrls,
  parseManifestMirrors,
  classifyDownloadFailure,
  isRetryableHttpStatus,
  isDiskWriteError,
  describeDiskWriteError,
  formatDurationLimitMs,
  computeBackoffDelay,
  createDownloadError,
  serializeDownloadError,
  sanitizeDownloadErrorUrl,
  downloadUpdatePackage,
  hashFileSha256,
};
