"use strict";

const { EventEmitter } = require("node:events");
const { spawn, execFile } = require("node:child_process");
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const dotenv = require("dotenv");
const {
  buildFrpcToml,
  ensureFrpcBinary,
  isFrpConfigReady,
  normalizePublicOrigin,
  parseSimpleFrpToml,
  resolveFrpcBinary,
} = require("./frp-helper.cjs");
const {
  TSFUNNEL_ADMIN_URLS,
  buildDefaultTsfunnelHostname,
  ensureTsfunnelBinary,
  getDefaultTsfunnelStateDir,
  getTsfunnelStatus,
  hasTsfunnelAuthState,
  removeTsfunnelBinary,
  resolveTsfunnelBinary,
  sanitizeHostnameLabel,
} = require("./tsfunnel-helper.cjs");
const {
  cleanupLegacyHotUpdateArtifacts,
  compareSemver: compareSemverStrict,
  computeRuntimeAbi,
  evaluateRolloutGate,
  isLegacyProgramFilesInstall,
  isUpdateBlockedByCircuit,
  prestageAppDeltaZip,
  prestageMacZipUpdate,
  prestageWinZipUpdate,
  readPackagedBinVersions,
  recordUpdateApplyFailure,
  resolveMacAppBundlePath,
  safeRemoveDirSync,
  validateSafeDataDir,
} = require("./hot-updater.cjs");
const {
  detectHardwareProfile,
  normalizeLiteUiMode,
  normalizeWindowBounds,
  resolveEffectiveLiteMode,
} = require("./perf-profile.cjs");
const {
  acquireTunnelLease,
  buildFixedTunnelResourceKeys,
  inspectPortConflict,
  pickAvailablePort,
  registerActiveInstancePort,
  resolveCoordDir,
  unregisterActiveInstancePort,
} = require("../src/core/instance-coordination.cjs");
const {
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
} = require("./tunnel-subdomain.cjs");
const {
  DEFAULT_RELEASE_URL,
  DEFAULT_UPDATE_CHANNEL,
  DEFAULT_UPDATE_POLICY,
  buildUnifiedUpdateState,
  countActiveAgentTasks,
  extractReleaseDigest,
  flushUiEngagement,
  isAutoUpdateEnabledForPolicy,
  isPreviewVersion,
  loadBundledVersionMeta,
  maxSemver,
  normalizeUpdateChannel,
  normalizeUpdatePolicy,
  readUpdatePreferences,
  recordUiActivity,
  writeUpdatePreferences,
} = require("../src/core/update-state.cjs");

const {
  buildProxyTunnelEnv,
  createCloudflareEdgeProxyRelay,
  createProxyAwareFetch,
  detectSystemProxy,
} = require("../src/core/system-proxy.cjs");
const {
  buildReleaseDownloadCandidates,
  rankReleaseDownloadCandidates,
} = require("../src/core/release-mirror.cjs");
const {
  MAX_DOWNLOAD_CONCURRENCY,
  DEFAULT_DOWNLOAD_CONCURRENCY,
  DEFAULT_RANGE_THRESHOLD_BYTES,
  DEFAULT_MAX_DOWNLOAD_DURATION_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_RETRY_JITTER_RATIO,
  normalizeUpdateMirrorUrls,
  normalizeDownloadConcurrency,
  normalizeRangeThresholdBytes,
  normalizeMaxDownloadDurationMs,
  normalizeBandwidthLimitBytesPerSec,
  buildMirrorCandidateUrls,
  parseManifestMirrors,
  isTrustedUpdateUrl,
  downloadUpdatePackage,
  serializeDownloadError,
  sanitizeDownloadErrorUrl,
} = require("../src/core/update-download.cjs");

const execFileAsync = promisify(execFile);
const CLOUDFLARE_TUNNEL_PROTOCOL = "auto";
const CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS = 7000;
const CLOUDFLARE_PROTOCOL_PREF_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLOUDFLARE_PROXY_PREF_TTL_MS = 24 * 60 * 60 * 1000;

const UPDATE_SOURCES = [
  "https://dl.localmcp.net/version.json",
  "https://api.github.com/repos/ssesweb/local-mcp/releases/latest",
  "https://raw.githubusercontent.com/ssesweb/local-mcp/main/version.json",
  "https://cdn.jsdelivr.net/gh/ssesweb/local-mcp@main/version.json",
];

const PREVIEW_UPDATE_SOURCES = [
  "https://dl.localmcp.net/releases/download/preview/preview-version.json",
  "https://github.com/ssesweb/local-mcp/releases/download/preview/preview-version.json",
  "https://api.github.com/repos/ssesweb/local-mcp/releases/tags/preview",
];

const COMMUNITY_QQ_GROUP = "801123215";
const COMMUNITY_PROMPT_MILESTONES = [5, 50, 200, 1000];
const COMMUNITY_PROMPT_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;
const STICKY_PORT_MIN = 20000;
const STICKY_PORT_MAX = 45000;

function isExcludedStickyPort(port) {
  return port === 22083 || (port >= 20241 && port <= 20249);
}

const VALID_DEFAULT_SHELLS = new Set(["auto", "pwsh", "powershell", "cmd", "gitbash"]);

function normalizeDefaultShell(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  return VALID_DEFAULT_SHELLS.has(clean) ? clean : "auto";
}

function normalizePreferredLocalPort(value) {
  if (value === null || value === undefined || value === "" || value === 0) return null;
  const num = Number(value);
  if (!Number.isInteger(num)) return null;
  if (num < STICKY_PORT_MIN || num > STICKY_PORT_MAX) return null;
  if (isExcludedStickyPort(num)) return null;
  return num;
}

const EXPLICIT_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(mihomo|clash|meta|sing-?box|wintun)(?:$|[^a-z0-9])/i;
const GENERIC_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(utun\d*|tun\d*)(?:$|[^a-z0-9])/i;
const TUNNEL_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

function hasActiveTunInterface(interfaces = os.networkInterfaces()) {
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const nonInternal = entries.filter((item) => item && !item.internal && String(item.address || "").trim());
    if (nonInternal.length === 0) continue;
    if (EXPLICIT_TUN_ADAPTER_RE.test(name)) {
      return true;
    }
    if (GENERIC_TUN_ADAPTER_RE.test(name)) {
      const hasFakeIp = nonInternal.some((item) => {
        const addr = String(item.address || "").trim();
        return addr.startsWith("198.18.") || addr.startsWith("198.19.");
      });
      if (hasFakeIp) return true;
    }
  }
  return false;
}

const NON_LAN_INTERFACE_RE =
  /vethernet|wsl|hyper-v|default switch|docker|podman|br-|virbr|veth|vmnet|vmware|virtualbox|vbox|wintun|clash|mihomo|sing-box|nekobox|flclash|tun\d*|tap\d*|utun|tailscale|zerotier|loopback|isatap|teredo|npcap/i;
const PHYSICAL_LAN_INTERFACE_RE =
  /^(?:wi-?fi|wlan|ethernet|en\d+|eth\d+|以太网|无线|本地连接)/i;

function pickPreferredLanIpv4(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [ifaceName, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const name = String(ifaceName || "").trim();
    if (!name || NON_LAN_INTERFACE_RE.test(name)) continue;
    const physicalBoost = PHYSICAL_LAN_INTERFACE_RE.test(name) ? 0 : 1;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const fam = entry.family === 4 || entry.family === "IPv4" ? "IPv4" : "";
      if (fam !== "IPv4") continue;
      const ip = String(entry.address || "").trim();
      const parts = ip.split(".").map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
      const [a, b, c] = parts;
      if (a === 0 || a === 127 || a >= 224) continue;
      if (a === 169 && b === 254) continue;
      if (a === 198 && (b === 18 || b === 19)) continue;
      if (a === 100 && b >= 64 && b <= 127) continue;
      if (a === 192 && b === 168 && c === 56) continue;
      let subnetRank = -1;
      if (a === 192 && b === 168) subnetRank = 0;
      else if (a === 10) subnetRank = 1;
      else if (a === 172 && b >= 16 && b <= 31) subnetRank = 2;
      if (subnetRank < 0) continue;
      candidates.push({ ip, iface: name, score: subnetRank * 10 + physicalBoost });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => left.score - right.score);
  return { ip: candidates[0].ip, iface: candidates[0].iface };
}

function buildCleanTunnelEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[key];
  }
  const requiredNoProxy = ["127.0.0.1", "localhost", "::1"];
  const existingRaw = String(env.NO_PROXY || env.no_proxy || "").trim();
  const merged = Array.from(
    new Set([
      ...existingRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      ...requiredNoProxy,
    ])
  ).join(",");
  env.NO_PROXY = merged;
  if (Object.prototype.hasOwnProperty.call(env, "no_proxy")) {
    env.no_proxy = merged;
  }
  return env;
}

function isCloudflareAuthInvalidCacheError(text) {
  const msg = String(text || "");
  return /(?:tunnel\s+(?:[0-9a-f-]+\s+)?(?:not\s+found|deleted|does\s+not\s+exist|was\s+not\s+found)|failed\s+to\s+(?:get|find|load)\s+tunnel|invalid\s+tunnel(?:\s+(?:id|secret|token|credentials))?|provided\s+tunnel\s+(?:token|secret)\s+is\s+not\s+valid|failed\s+to\s+parse\s+credentials|credentials\s+(?:file\s+)?(?:not\s+found|invalid|mismatch|missing)|tunnel\s+secret|unauthorized|authentication\s+failed|error\s*(?:code\s*[=:]\s*)?1003\b)/i.test(
    msg
  );
}

function isCloudflareControlPlaneOrNonProtocolError(err, msg) {
  if (err?.isTunnelLeaseConflict) return true;
  if (err?.cfControlPlaneError) return true;
  if (err?.cfEnteredTunnelRun === false) return true;
  if (err?.cfTunnelRegistered) return true;
  return /429|限流|cert|凭证|绑定域名|未填写|授权登录|取消授权|already exists|no such host|tunnel list|tunnel create|tunnel route|tunnel not found|tunnel.*deleted|does not exist|unauthorized|invalid tunnel|provided tunnel token|failed to parse credentials|cloudflare api|api error|rate limit/i.test(
    String(msg || "")
  );
}

function isCloudflareRateLimitError(msg) {
  return /\b429\b|限流|rate limit/i.test(String(msg || ""));
}

function isCloudflareProxyFallbackEligibleError(err, msg) {
  if (!err && !msg) return false;
  if (err?.isTunnelLeaseConflict) return false;
  if (err?.cfTunnelRegistered) return false;
  const text = String(msg || err?.message || "");
  if (isCloudflareRateLimitError(text)) return false;
  if (
    /绑定域名|未填写|授权登录|取消授权|缺少或无效的隧道凭证|already exists|unauthorized|invalid tunnel|provided tunnel token|failed to parse credentials|tunnel not found|tunnel.*deleted|does not exist|cert\.pem|error\s*(?:code\s*[=:]\s*)?1003\b/i.test(
      text
    )
  ) {
    return false;
  }
  return Boolean(
    err?.cfRetryable ||
      err?.cfTimeout ||
      err?.cfQuicFailure ||
      /超时|timeout|no such host|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|EOF|fetch failed|暂未就绪|quic|udp|dial|提前退出|退出 \(code=|列表失败|创建 Cloudflare 命名隧道失败/i.test(
        text
      )
  );
}

function isTunnelTransportError(err) {
  if (!err) return false;
  let cur = err;
  let hasTransportSignal = false;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    const numCode = Number(cur.code);
    if (Number.isInteger(numCode) && numCode >= 400 && numCode <= 599) {
      return false;
    }
    const status = Number(cur.status || cur.statusCode);
    if (Number.isInteger(status) && status >= 400 && status <= 599) {
      return false;
    }
    const msg = String(cur.message || "");
    if (/\bHTTP\s+[45]\d{2}\b/i.test(msg) || /\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d{2}\b/i.test(msg)) {
      return false;
    }
    const strCode = String(cur.code || "").toUpperCase();
    if (TUNNEL_TRANSPORT_ERROR_CODES.has(strCode)) {
      hasTransportSignal = true;
    }
    if (cur.name === "TimeoutError" || cur.name === "AbortError") {
      hasTransportSignal = true;
    }
    if (
      /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|UND_ERR_SOCKET|socket hang up|network error|aborted|timed out/i.test(
        msg
      )
    ) {
      hasTransportSignal = true;
    }
    cur = cur.cause;
  }
  return hasTransportSignal;
}

function parseCloudflaredMetricsOrigin(line) {
  const m = String(line || "").match(
    /Starting metrics server on\s+(?:https?:\/\/)?(\[[^\]]+\]:\d+|[a-zA-Z0-9.-]+:\d+)/i
  );
  if (!m) return "";
  let hostPort = m[1];
  if (/^localhost:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("localhost:".length)}`;
  } else if (/^0\.0\.0\.0:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("0.0.0.0:".length)}`;
  } else if (/^\[::\]:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("[::]:".length)}`;
  }
  return `http://${hostPort}`;
}

function compareSemver(a, b) {
  return compareSemverStrict(a, b);
}

function extractPreviewSemverFromRelease(data) {
  const candidates = [String(data?.name || ""), String(data?.body || "")];
  for (const text of candidates) {
    const m = text.match(/\bv?(\d+\.\d+\.\d+-(?:preview|alpha|beta|rc)[0-9a-zA-Z.-]*)\b/i);
    if (m && m[1]) return m[1].trim();
  }
  return "";
}

function parseReleaseMarkdownNotes(rawBody) {
  const clean = String(rawBody || "").split(/(?:###|<summary[^>]*>(?:<b>)?)\s*SHA-256/i)[0];
  const lines = clean.split(/\r?\n/);
  const notesI18n = {};
  let currentLang = "";
  let inFence = false;
  const flat = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith("|") || line.startsWith(">")) continue;
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(繁體中文|繁体中文|Traditional Chinese)/i.test(line)) {
      currentLang = "zh-Hant";
      notesI18n["zh-Hant"] = notesI18n["zh-Hant"] || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(简体中文|中文)/i.test(line)) {
      currentLang = "zh";
      notesI18n.zh = notesI18n.zh || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*English\b/i.test(line)) {
      currentLang = "en";
      notesI18n.en = notesI18n.en || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(日本語|Japanese)/i.test(line)) {
      currentLang = "ja";
      notesI18n.ja = notesI18n.ja || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(Español|Spanish)/i.test(line)) {
      currentLang = "es";
      notesI18n.es = notesI18n.es || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(한국어|Korean)/i.test(line)) {
      currentLang = "ko";
      notesI18n.ko = notesI18n.ko || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(Français|French)/i.test(line)) {
      currentLang = "fr";
      notesI18n.fr = notesI18n.fr || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(Deutsch|German)/i.test(line)) {
      currentLang = "de";
      notesI18n.de = notesI18n.de || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(Português|Portuguese)/i.test(line)) {
      currentLang = "pt";
      notesI18n.pt = notesI18n.pt || [];
      continue;
    }
    if (/^<\/details>/i.test(line) || /^#{1,3}\s+/.test(line)) {
      currentLang = "";
      continue;
    }
    if (/^<\/?[a-z][^>]*>$/i.test(line)) continue;
    const item = line.replace(/^[-*]\s*/, "").trim();
    if (!item) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat.slice(0, 6);
  return { notes: primary, notesI18n };
}

function adoptDownloadedCloudflareCert({
  startedAt = 0,
  homeDir = os.homedir(),
  downloadsDir,
  targetCertPath,
} = {}) {
  const certPath = targetCertPath || path.join(homeDir, ".cloudflared", "cert.pem");
  if (fs.existsSync(certPath)) {
    return { adopted: false, exists: true, certPath };
  }
  const dlPath = path.join(downloadsDir || path.join(homeDir, "Downloads"), "cert.pem");
  if (!fs.existsSync(dlPath)) {
    return { adopted: false, exists: false, certPath, reason: "missing" };
  }
  try {
    const st = fs.statSync(dlPath);
    if (!st.isFile()) {
      return { adopted: false, exists: false, certPath, reason: "not_file" };
    }
    if (startedAt && st.mtimeMs < startedAt - 2000) {
      return { adopted: false, exists: false, certPath, reason: "stale" };
    }
    const content = fs.readFileSync(dlPath, "utf8");
    if (!content.includes("ARGO TUNNEL TOKEN")) {
      return { adopted: false, exists: false, certPath, reason: "invalid_token" };
    }
    fs.mkdirSync(path.dirname(certPath), { recursive: true });
    try {
      fs.renameSync(dlPath, certPath);
    } catch {
      fs.copyFileSync(dlPath, certPath);
      try {
        fs.unlinkSync(dlPath);
      } catch {}
    }
    return { adopted: true, exists: true, certPath, sourcePath: dlPath };
  } catch (err) {
    return { adopted: false, exists: false, certPath, reason: err?.message || "error" };
  }
}

const srcTreeHashCache = new Map();
const MAX_SRC_TREE_HASH_CACHE = 32;

function computeSrcCodeHash(rootDir) {
  const srcDir = path.join(String(rootDir || ""), "src");
  if (!fs.existsSync(srcDir)) return "";
  const relFiles = [];
  const statParts = [];
  const walk = (dirPath, prefix = "") => {
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".tmp") || name.endsWith(".bak")) {
        continue;
      }
      const fullPath = path.join(dirPath, name);
      const relPosix = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        relFiles.push({ relPosix, fullPath });
        try {
          const st = fs.statSync(fullPath, { bigint: true });
          statParts.push(`${relPosix}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
        } catch {
          statParts.push(`${relPosix}:err`);
        }
      }
    }
  };
  walk(srcDir);
  if (relFiles.length === 0) return "";
  const treeSig = statParts.join("|");
  const cached = srcTreeHashCache.get(srcDir);
  if (cached && cached.sig === treeSig) {
    return cached.hashHex;
  }
  const hash = crypto.createHash("sha256");
  for (const item of relFiles) {
    hash.update(item.relPosix);
    hash.update("\0");
    hash.update(fs.readFileSync(item.fullPath));
    hash.update("\0");
  }
  const hashHex = hash.digest("hex").slice(0, 16);
  if (srcTreeHashCache.size >= MAX_SRC_TREE_HASH_CACHE) {
    const oldest = srcTreeHashCache.keys().next().value;
    if (oldest !== undefined) srcTreeHashCache.delete(oldest);
  }
  srcTreeHashCache.set(srcDir, { sig: treeSig, hashHex });
  return hashHex;
}

const RELEASE_NOTE_LOCALES = ["zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"];

function normalizeRuntimeUiLocale(raw = "", fallback = "") {
  const clean = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (!clean || clean === "auto") return fallback;
  if (clean.startsWith("zh-hant") || /^zh-(?:tw|hk|mo)(?:-|$)/.test(clean)) return "zh-Hant";
  if (/^zh(?:-|$)/.test(clean)) return "zh";
  if (/^ja(?:-|$)/.test(clean)) return "ja";
  if (/^es(?:-|$)/.test(clean)) return "es";
  if (/^ko(?:-|$)/.test(clean)) return "ko";
  if (/^fr(?:-|$)/.test(clean)) return "fr";
  if (/^de(?:-|$)/.test(clean)) return "de";
  if (/^pt(?:-|$)/.test(clean)) return "pt";
  if (/^en(?:-|$)/.test(clean)) return "en";
  return fallback;
}

function resolveLangCodeSync(pref = "auto") {
  const explicit = normalizeRuntimeUiLocale(pref, "");
  if (explicit) return explicit;
  let sys = String(process.env.LOCAL_MCP_SYSTEM_LOCALE || process.env.LC_ALL || process.env.LANG || "").trim();
  if (!sys) {
    try {
      sys = Intl.DateTimeFormat().resolvedOptions().locale || "zh";
    } catch {
      sys = "zh";
    }
  }
  return normalizeRuntimeUiLocale(sys, "en");
}

function pickNotesSync(info, pref = "auto") {
  if (!info || typeof info !== "object") return [];
  const code = resolveLangCodeSync(pref);
  const map = info.notesI18n;
  if (map && typeof map === "object") {
    if (Array.isArray(map[code]) && map[code].length > 0) return map[code].map(String);
    if (code === "zh-Hant" && Array.isArray(map.zh) && map.zh.length > 0) return map.zh.map(String);
    if (code !== "zh" && code !== "zh-Hant" && Array.isArray(map.en) && map.en.length > 0) return map.en.map(String);
    if (Array.isArray(map.zh) && map.zh.length > 0) return map.zh.map(String);
  }
  return Array.isArray(info.notes) ? info.notes.map(String) : [];
}

/**
 * Probe local loopback HTTP health directly via node:http (agent: false), bypassing proxy env vars.
 */
function probeLoopbackHttpHealth(urlStr, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(urlStr);
    } catch {
      resolve(false);
      return;
    }
    const ms = Math.max(100, Number(timeoutMs) || 1500);
    let settled = false;
    let req = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      resolve(Boolean(ok));
    };
    const guardTimer = setTimeout(() => {
      try {
        req?.destroy();
      } catch {}
      finish(false);
    }, ms + 50);
    guardTimer.unref?.();

    try {
      req = http.request(
        {
          hostname: target.hostname || "127.0.0.1",
          port: target.port ? Number(target.port) : 80,
          path: `${target.pathname || "/"}${target.search || ""}`,
          method: "GET",
          agent: false,
          timeout: ms,
        },
        (res) => {
          const ok = res.statusCode === 200;
          res.resume();
          finish(ok);
        }
      );
      req.on("timeout", () => {
        try {
          req.destroy();
        } catch {}
        finish(false);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

function readLastNonEmptyLogLine(filePath, maxBytes = 8192) {
  if (!filePath) return "";
  let fd = -1;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return "";
    const len = Math.min(maxBytes, st.size);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, len, st.size - len);
    const lines = buf
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const last = lines[lines.length - 1] || "";
    return last.length > 240 ? last.slice(-240) : last;
  } catch {
    return "";
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

class RuntimeManager extends EventEmitter {
  constructor(rootDir, options = {}) {
    super();
    this.rootDir = rootDir;
    this.homedir = options.homedir || os.homedir();
    this.instanceId = String(options.instanceId || process.env.LOCALMCP_INSTANCE_ID || "").trim();
    this.isIsolatedInstance = Boolean(
      options.isIsolatedInstance || (this.instanceId && this.instanceId !== "default")
    );
    this.coordDir = options.coordDir || resolveCoordDir({ homedir: this.homedir });
    this.allowQuickFallbackOnConflict = options.allowQuickFallbackOnConflict !== false;
    this.activeTunnelLease = null;
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.bundledAppDir = options.bundledAppDir || process.env.LOCAL_MCP_BUNDLED_APP_DIR || rootDir;
    this.dataDir = options.dataDir || rootDir;
    this.binDir = options.binDir || "";
    this.isBundled = Boolean(options.isBundled);
    this.mode = options.mode || "dev";
    this.hasCustomUpdateSources = Array.isArray(options.updateSources) && options.updateSources.length > 0;
    this.updateSources = this.hasCustomUpdateSources ? options.updateSources : UPDATE_SOURCES;
    this.previewUpdateSources =
      Array.isArray(options.previewUpdateSources) && options.previewUpdateSources.length > 0
        ? options.previewUpdateSources
        : PREVIEW_UPDATE_SOURCES;
    this.allowLoopbackPatchForTests = Boolean(options.allowLoopbackPatchForTests);
    this.releaseMirrorOrigin = options.releaseMirrorOrigin;
    this.buildDownloadCandidatesFn =
      typeof options.buildDownloadCandidatesFn === "function" ? options.buildDownloadCandidatesFn : null;
    this.updateBucketSeed =
      String(options.updateBucketSeed || "").trim() ||
      crypto
        .createHash("sha256")
        .update(`${this.dataDir}|${os.hostname()}`)
        .digest("hex")
        .slice(0, 16);
    this.downloadRetryDelaysMs = Array.isArray(options.downloadRetryDelaysMs)
      ? options.downloadRetryDelaysMs
      : null;
    this.downloadStallTimeoutMs =
      Number(options.downloadStallTimeoutMs) > 0 ? Number(options.downloadStallTimeoutMs) : 60000;
    this.downloadRetryBaseDelayMs =
      options.downloadRetryBaseDelayMs !== undefined ? options.downloadRetryBaseDelayMs : DEFAULT_RETRY_BASE_DELAY_MS;
    this.downloadRetryMaxDelayMs =
      options.downloadRetryMaxDelayMs !== undefined ? options.downloadRetryMaxDelayMs : DEFAULT_RETRY_MAX_DELAY_MS;
    this.downloadRetryJitterRatio =
      options.downloadRetryJitterRatio !== undefined ? options.downloadRetryJitterRatio : DEFAULT_RETRY_JITTER_RATIO;
    this.downloadRandom = typeof options.downloadRandom === "function" ? options.downloadRandom : null;
    this.downloadSegmentRetryLimit =
      options.downloadSegmentRetryLimit !== undefined ? options.downloadSegmentRetryLimit : undefined;
    this.downloadProbeTimeoutMs = options.downloadProbeTimeoutMs;
    this._downloadOptionOverrides = {
      mirrorUrls:
        options.updateMirrorUrls !== undefined
          ? options.updateMirrorUrls
          : options.updateMirrors !== undefined
          ? options.updateMirrors
          : undefined,
      concurrency:
        options.updateDownloadConcurrency !== undefined
          ? options.updateDownloadConcurrency
          : options.downloadConcurrency,
      rangeThresholdBytes:
        options.updateDownloadRangeThresholdBytes !== undefined
          ? options.updateDownloadRangeThresholdBytes
          : options.downloadRangeThresholdBytes,
      maxDurationMs:
        options.updateDownloadMaxDurationMs !== undefined
          ? options.updateDownloadMaxDurationMs
          : options.downloadMaxDurationMs,
      bandwidthLimitBytesPerSec:
        options.updateDownloadBandwidthLimitBytesPerSec !== undefined
          ? options.updateDownloadBandwidthLimitBytesPerSec
          : options.downloadBandwidthLimitBytesPerSec,
    };
    this.downloadRaceTimeoutMs =
      Number(options.downloadRaceTimeoutMs) > 0 ? Number(options.downloadRaceTimeoutMs) : 2500;
    this.downloadRaceGraceMs =
      options.downloadRaceGraceMs !== undefined && Number(options.downloadRaceGraceMs) >= 0
        ? Number(options.downloadRaceGraceMs)
        : 300;
    this.downloadMinSpeedBytesPerSec =
      options.downloadMinSpeedBytesPerSec !== undefined && Number(options.downloadMinSpeedBytesPerSec) >= 0
        ? Number(options.downloadMinSpeedBytesPerSec)
        : 64 * 1024;
    this.downloadLowSpeedWarmupMs =
      options.downloadLowSpeedWarmupMs !== undefined && Number(options.downloadLowSpeedWarmupMs) >= 0
        ? Number(options.downloadLowSpeedWarmupMs)
        : 6000;
    this.downloadLowSpeedWindowMs =
      Number(options.downloadLowSpeedWindowMs) > 0 ? Number(options.downloadLowSpeedWindowMs) : 8000;
    this.execPath = String(options.execPath || process.execPath || "").trim();
    this.hotRetryDelaysMs = Array.isArray(options.hotRetryDelaysMs)
      ? options.hotRetryDelaysMs
      : [600, 1200, 2000];
    this.prestageMacZipFn =
      typeof options.prestageMacZipFn === "function" ? options.prestageMacZipFn : prestageMacZipUpdate;
    const resolvedMacAppBundle = resolveMacAppBundlePath(this.execPath);
    const isRealMacAppBundle =
      Boolean(resolvedMacAppBundle) &&
      path.basename(resolvedMacAppBundle).toLowerCase() !== "electron.app";
    this.enableMacPrestage =
      options.enableMacPrestage !== undefined
        ? Boolean(options.enableMacPrestage)
        : process.platform === "darwin" &&
          (typeof options.prestageMacZipFn === "function" || isRealMacAppBundle);
    this.prestageWinZipFn =
      typeof options.prestageWinZipFn === "function" ? options.prestageWinZipFn : prestageWinZipUpdate;
    this.winInstallDirOverride = String(options.winInstallDir || "").trim();
    this.enableWinPrestage =
      options.enableWinPrestage !== undefined
        ? Boolean(options.enableWinPrestage)
        : process.platform === "win32" &&
          (typeof options.prestageWinZipFn === "function" ||
            path.basename(this.execPath || "").toLowerCase() === "localmcp.exe" ||
            Boolean(this.winInstallDirOverride));
    this.prestageAppDeltaFn =
      typeof options.prestageAppDeltaFn === "function" ? options.prestageAppDeltaFn : prestageAppDeltaZip;
    this.enableAppDeltaPrestage =
      options.enableAppDeltaPrestage !== undefined
        ? Boolean(options.enableAppDeltaPrestage)
        : this.enableMacPrestage || this.enableWinPrestage || typeof options.prestageAppDeltaFn === "function";
    this.probeAppManifestFn =
      typeof options.probeAppManifestFn === "function" ? options.probeAppManifestFn : null;
    this.verifyingTimeoutMs = Math.max(50, Number(options.verifyingTimeoutMs) || 180_000);
    this._verifyingStartedAt = 0;
    this.sessionJustUpdatedReceipt = null;
    this.appVersion = this.readCurrentVersion();
    this.updateInfo = {
      state: "idle",
      policy: DEFAULT_UPDATE_POLICY,
      currentVersion: this.appVersion,
      latestVersion: this.appVersion,
      updateType: "full",
      requiresRestart: false,
      summary: "",
      highlights: [],
      urgency: "normal",
      publishedAt: "",
      releaseUrl: DEFAULT_RELEASE_URL,
      hasUpdate: false,
      readyToApply: false,
      updateMode: "",
      expectedBytes: 0,
      notes: [],
      notesI18n: {},
      rawBody: "",
      releaseTitle: "",
      releasePage: DEFAULT_RELEASE_URL,
      downloadUrl: "",
      appDeltaUrl: "",
      appDeltaSha256: "",
      appManifestUrl: "",
      checksumsUrl: "",
      expectedSha256: "",
      sha256Map: {},
      stagedInstallerPath: "",
      stagedAppBundlePath: "",
      stagedWinDirPath: "",
      stagedExePath: "",
      stagedAppDirPath: "",
      readySinceAt: "",
      applying: false,
      applyingVersion: "",
      verifiedSha256: "",
      killSwitch: false,
      rolloutAllowed: true,
      rolloutReason: "",
      circuitBlocked: false,
      circuitReason: "",
      checking: false,
      downloading: false,
      verifying: false,
      retrying: false,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeedBytesPerSec: 0,
      downloadEtaSeconds: 0,
      downloadSource: "",
      downloadTriedSources: [],
      lastSourceSwitchReason: "",
      downloadAttempt: 0,
      downloadRetryAttempt: 0,
      downloadMode: "",
      downloadError: null,
      mirrors: [],
      checkedAt: "",
      error: "",
      hotFallbackRecommended: false,
      justUpdated: null,
    };

    this.baseEnvPath = path.join(this.dataDir, ".env");
    this.guidePath = path.join(this.dataDir, "GUIDE.md");
    this.logDir = path.join(this.dataDir, ".mcp-logs");
    this.auditDir = path.join(this.dataDir, ".mcp-audit");
    this.artifactDir = path.join(this.dataDir, ".mcp-artifacts");
    this.downloadsDir = path.join(this.artifactDir, "downloads");
    this.macUpdateStageDir = path.join(this.artifactDir, "staged-mac-update");
    this.sessionEnvPath = path.join(this.artifactDir, "quick-session.env");
    this.settingsPath = path.join(this.artifactDir, "desktop-settings.json");
    this.settingsBackupPath = `${this.settingsPath}.bak`;
    this.updateCachePath = path.join(this.artifactDir, "update-state.json");
    this.tunnelStatePath = path.join(this.artifactDir, "tunnel-state.json");
    this.tsfunnelStateDir =
      options.tsfunnelStateDir ||
      (this.isIsolatedInstance
        ? path.join(this.artifactDir, "tsfunnel-state")
        : getDefaultTsfunnelStateDir({ homedir: this.homedir }));
    this.tsfunnelBinOverride = options.tsfunnelBin || "";
    this.tsfunnelSpawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;
    this.tsfunnelProbeFn = typeof options.tsfunnelProbeFn === "function" ? options.tsfunnelProbeFn : null;
    this.tsfunnelWarmupTimeoutMs =
      Number(options.tsfunnelWarmupTimeoutMs) > 0 ? Number(options.tsfunnelWarmupTimeoutMs) : 75000;
    this.tsfunnelWarmupPollMs =
      Number(options.tsfunnelWarmupPollMs) > 0 ? Number(options.tsfunnelWarmupPollMs) : 3000;
    this.tsfunnelStartupTimeoutMs =
      Number(options.tsfunnelStartupTimeoutMs) > 0 ? Number(options.tsfunnelStartupTimeoutMs) : 30000;
    this._deviceId = this.readCachedDeviceIdSync();
    this.mainLogPath = path.join(this.logDir, "desktop-main.log");
    this.serverLogPath = path.join(this.logDir, "quick-server.log");
    this.tunnelLogPath = path.join(this.logDir, "quick-tunnel.log");

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.mkdirSync(this.auditDir, { recursive: true });
    fs.mkdirSync(this.artifactDir, { recursive: true });
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    try {
      this.pruneDownloadedUpdates();
    } catch {
      // ignore startup download cleanup errors
    }
    try {
      cleanupLegacyHotUpdateArtifacts(this.dataDir);
    } catch {
      // ignore legacy hot-update cleanup errors
    }

    this.disposed = false;
    this.nodeBinary = this.resolveNodeBinary();
    this.bootSrcHash = computeSrcCodeHash(this.rootDir);
    this.backendLoadedCodeHash = "";
    this.settingsDiskMtimeMs = 0;
    this.settingsDiskSize = 0;
    this.settings = this.loadSettings();
    const diskStat = this.readSettingsDiskStat();
    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
    this.loadCachedUpdateState();
    const historyCalls = this.countAuditToolCalls();
    if (historyCalls > (Number(this.settings.totalToolCalls) || 0)) {
      this.settings.totalToolCalls = historyCalls;
    }

    // VPN-like session states: "idle" | "connecting" | "connected" | "disconnecting" | "error"
    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.sessionPort = null;
    this.sessionSecret = "";
    this.publicOrigin = "";
    this.generation = 0;

    this.backendChild = null;
    this.backendHotSwapping = false;
    this.hotSwapTimer = null;
    this.activeHotSwapPromise = null;
    this.reloadTimer = null;
    this.activeReloadPromise = null;
    this._quotaService = null;
    this.tunnelChild = null;
    this.trackedTunnelChildren = new Set();
    this.cfAuthChild = null;
    this.cfAuthLoginUrl = "";
    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: "",
      tailscaleIPs: [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: false,
    };
    this.tailscaleDownloadState = {
      downloading: false,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      stage: "",
      message: "",
      error: "",
    };
    this._tailscaleDownloadPromise = null;
    this._tailscaleRecheckWaiters = new Set();
    this.sseRequest = null;
    this.sseResponse = null;
    this.sseReadline = null;
    this.sseReconnectTimer = null;
    this.agentDiscoveryTimer = null;
    this.performanceContext = detectHardwareProfile();

    this.tunnelWatchdogTimer = null;
    this.tunnelWatchdogAbortController = null;
    this.tunnelWatchdogRunToken = 0;
    this.tunnelWatchdogGen = 0;
    this.tunnelWatchdogInFlight = null;
    this.tunnelWatchdogInFlightTrigger = "";
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.tunnelWatchdogIntervalMs =
      Number(options.tunnelWatchdogIntervalMs) > 0 ? Number(options.tunnelWatchdogIntervalMs) : 45000;
    this.tunnelWatchdogQuickIntervalMs =
      Number(options.tunnelWatchdogQuickIntervalMs) > 0 ? Number(options.tunnelWatchdogQuickIntervalMs) : 60000;
    this.tunnelWatchdogSshIntervalMs =
      Number(options.tunnelWatchdogSshIntervalMs) > 0 ? Number(options.tunnelWatchdogSshIntervalMs) : 150000;
    this.tunnelWatchdogFastRetryDelaysMs =
      Array.isArray(options.tunnelWatchdogFastRetryDelaysMs) && options.tunnelWatchdogFastRetryDelaysMs.length > 0
        ? options.tunnelWatchdogFastRetryDelaysMs.map((n) => Math.max(10, Number(n) || 2000))
        : [2000, 4000];
    this.tunnelWatchdogQuickFastRetryDelaysMs =
      Array.isArray(options.tunnelWatchdogQuickFastRetryDelaysMs) &&
      options.tunnelWatchdogQuickFastRetryDelaysMs.length > 0
        ? options.tunnelWatchdogQuickFastRetryDelaysMs.map((n) => Math.max(10, Number(n) || 3000))
        : [3000, 6000];
    this.tunnelWatchdogProbeTimeoutMs =
      Number(options.tunnelWatchdogProbeTimeoutMs) > 0 ? Number(options.tunnelWatchdogProbeTimeoutMs) : 5000;
    this.tunnelWatchdogMetricsTimeoutMs =
      Number(options.tunnelWatchdogMetricsTimeoutMs) > 0 ? Number(options.tunnelWatchdogMetricsTimeoutMs) : 2000;
    this.reconnectDelaysMs =
      Array.isArray(options.reconnectDelaysMs) && options.reconnectDelaysMs.length > 0
        ? options.reconnectDelaysMs.map((n) => Math.max(10, Number(n) || 2000))
        : [2000, 4000, 8000, 16000, 30000, 60000];
    this.reconnectJitterRatio =
      options.reconnectJitterRatio !== undefined && Number.isFinite(Number(options.reconnectJitterRatio))
        ? Math.max(0, Math.min(0.5, Number(options.reconnectJitterRatio)))
        : 0.2;
    this.reconnectWaitSec = 0;
    this.errorRecoveryIntervalMs =
      Number(options.errorRecoveryIntervalMs) > 0 ? Number(options.errorRecoveryIntervalMs) : 180000;
    this.errorRecoveryTimer = null;
    this.autoRecoverableError = false;
    this.errorRecoveryAttempt = 0;
    this._errorRecoveryInFlight = false;
    this.cfAutoProbeTimeoutMs =
      Number(options.cfAutoProbeTimeoutMs) > 0
        ? Number(options.cfAutoProbeTimeoutMs)
        : CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS;
    this.cfProtocolPrefTtlMs =
      Number(options.cfProtocolPrefTtlMs) > 0
        ? Number(options.cfProtocolPrefTtlMs)
        : CLOUDFLARE_PROTOCOL_PREF_TTL_MS;
    this.cfProxyPrefTtlMs =
      Number(options.cfProxyPrefTtlMs) > 0
        ? Number(options.cfProxyPrefTtlMs)
        : CLOUDFLARE_PROXY_PREF_TTL_MS;
    this._uiCopyMod = null;
    this.hasActiveTunInterfaceFn =
      typeof options.hasActiveTunInterface === "function" ? options.hasActiveTunInterface : hasActiveTunInterface;
    this.resolveElectronProxyFn =
      typeof options.resolveElectronProxy === "function" ? options.resolveElectronProxy : null;
    this.electronNetFetchFn =
      typeof options.electronNetFetch === "function" ? options.electronNetFetch : null;
    this.detectSystemProxyFn =
      typeof options.detectSystemProxy === "function" ? options.detectSystemProxy : null;
    this.createEdgeRelayFn =
      typeof options.createEdgeRelay === "function" ? options.createEdgeRelay : createCloudflareEdgeProxyRelay;
    this._publicFetch = createProxyAwareFetch({
      detectSystemProxy: (opts) => this.detectActiveSystemProxy(opts),
      electronNetFetch: this.electronNetFetchFn,
    });
    this._downloadInFlight = null;
    this._downloadSessionSeq = 0;
    this._downloadSessionId = 0;
    this._downloadAbortController = null;
    this._downloadSettledPromise = null;
    this._checkInFlight = null;
    this._discoverToolsCache = new Map();
    this._discoverToolsInFlight = new Map();
    this._agentProbeCache = new Map();
    this._lastAutoSyncByKey = new Map();
    this._agentQuotasCache = null;
    this._agentQuotasInFlight = null;
    this._logsPageCache = new Map();
  }

  invalidateDiscoverToolsCache({ includeAgentProbes = false } = {}) {
    this._discoverToolsCache.clear();
    if (includeAgentProbes) {
      this._agentProbeCache.clear();
      this._lastAutoSyncByKey.clear();
    }
  }

  _safeStatMtimeSize(targetPath) {
    try {
      const st = fs.statSync(targetPath);
      return { mtimeMs: st.mtimeMs || 0, size: st.size || 0 };
    } catch {
      return { mtimeMs: 0, size: 0 };
    }
  }

  _dirMtimesUnchanged(dirMtimes) {
    if (!Array.isArray(dirMtimes)) return false;
    for (const [dirPath, expectedMs] of dirMtimes) {
      if (this._safeStatMtimeSize(dirPath).mtimeMs !== expectedMs) return false;
    }
    return true;
  }

  _buildDiscoverToolsSignatures(homedir) {
    const cleanHome = String(homedir || this.homedir || os.homedir());
    const primarySkillDir = String(this.settings.primarySkillDir || "");
    const meshDir = String(this.settings.meshDir || "");
    const autoInject = this.settings.autoInjectMesh !== false ? "1" : "0";
    const locale = String(this.settings.language || "auto");
    const enabledPacks = JSON.stringify(this.settings.enabledSkillPacks || []);
    const perms = JSON.stringify(this.settings.permissions || {});
    const port = String(this.sessionPort || this.settings.preferredLocalPort || 0);
    const ver = String(this.appVersion || "");
    const autoSyncSig = [cleanHome, primarySkillDir, autoInject, locale, enabledPacks, perms, port, ver].join("|");
    const settingsSig = [
      autoSyncSig,
      meshDir,
      JSON.stringify(this.settings.disabledSkills || []),
      JSON.stringify(this.settings.pinnedSkills || []),
      JSON.stringify(this.settings.disabledSessionEngines || []),
    ].join("|");
    return { autoSyncSig, settingsSig };
  }

  setPerformanceContext(profile) {
    if (profile && typeof profile === "object") {
      this.performanceContext = { ...detectHardwareProfile(), ...profile };
    }
  }

  getPerformanceInfo() {
    const hw = this.performanceContext || detectHardwareProfile();
    const liteMode = normalizeLiteUiMode(this.settings?.liteUiMode);
    return {
      ...hw,
      liteMode,
      liteEffective: resolveEffectiveLiteMode(liteMode, hw),
    };
  }

  readCurrentVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, "package.json"), "utf8"));
      if (pkg?.version) return String(pkg.version);
    } catch {}
    return "0.2.0";
  }

  getBundledAppDir() {
    return process.env.LOCAL_MCP_BUNDLED_APP_DIR || this.bundledAppDir || this.rootDir;
  }

  importAppModule(...segments) {
    return import(pathToFileURL(path.join(this.rootDir, ...segments)).href);
  }

  computeCurrentSrcHash() {
    return computeSrcCodeHash(this.rootDir);
  }

  hasLocalCodeChanges(mcpRuntime = null) {
    if (mcpRuntime && typeof mcpRuntime.reloadRequired === "boolean" && mcpRuntime.reloadRequired) {
      return true;
    }
    if (
      mcpRuntime?.loadedCodeHash &&
      mcpRuntime?.diskCodeHash &&
      mcpRuntime.loadedCodeHash !== mcpRuntime.diskCodeHash
    ) {
      return true;
    }
    const diskHash = this.computeCurrentSrcHash();
    if (this.bootSrcHash && diskHash && diskHash !== this.bootSrcHash) {
      return true;
    }
    if (this.backendLoadedCodeHash && diskHash && diskHash !== this.backendLoadedCodeHash) {
      return true;
    }
    return false;
  }

  loadCachedUpdateState() {
    if (!this.updateCachePath || !fs.existsSync(this.updateCachePath)) return;
    try {
      const cached = JSON.parse(fs.readFileSync(this.updateCachePath, "utf8"));
      if (!cached || typeof cached !== "object") return;
      const activeChannel = normalizeUpdateChannel(this.settings?.updateChannel, this.appVersion);
      const cachedChannel = cached.updateChannel || cached.channel
        ? normalizeUpdateChannel(cached.updateChannel || cached.channel, this.appVersion)
        : activeChannel;
      if (cachedChannel !== activeChannel) {
        return;
      }
      const rawLatest = String(cached.latestVersion || this.appVersion).trim() || this.appVersion;
      const killSwitch = Boolean(cached.killSwitch);
      const blockedVersions = Array.isArray(cached.blockedVersions) ? cached.blockedVersions : [];
      const rolloutGate = evaluateRolloutGate({
        targetVersion: rawLatest,
        rolloutPercent: cached.rolloutPercent,
        killSwitch,
        blockedVersions,
        bucketSeed: this.updateBucketSeed,
        isManual: false,
      });
      const circuit = isUpdateBlockedByCircuit(this.dataDir, rawLatest);
      const channelAllowsVersion = activeChannel === "preview" || !isPreviewVersion(rawLatest);
      const versionAllowed = !killSwitch && !blockedVersions.includes(rawLatest) && channelAllowsVersion;
      const hasUpdate = versionAllowed && compareSemver(rawLatest, this.appVersion) > 0;
      const latestVersion = hasUpdate ? rawLatest : this.appVersion;
      const downloadUrl = String(cached.downloadUrl || "");
      const readyToApply =
        hasUpdate &&
        rolloutGate.allowed &&
        !circuit.blocked &&
        this.hasVerifiedFullInstaller(latestVersion, downloadUrl, cached.sha256Map);
      const cachedPath =
        readyToApply && downloadUrl
          ? path.join(this.downloadsDir, path.basename(new URL(downloadUrl).pathname))
          : "";
      const stagedBundle = readyToApply && cachedPath ? this.getVerifiedStagedAppBundlePath(cachedPath) : "";
      const notesI18n = {};
      if (cached.notesI18n && typeof cached.notesI18n === "object") {
        for (const k of RELEASE_NOTE_LOCALES) {
          if (Array.isArray(cached.notesI18n[k]) && cached.notesI18n[k].length > 0) {
            notesI18n[k] = cached.notesI18n[k].map(String);
          }
        }
      }
      const summaryI18n = {};
      if (cached.summaryI18n && typeof cached.summaryI18n === "object") {
        for (const k of RELEASE_NOTE_LOCALES) {
          if (typeof cached.summaryI18n[k] === "string" && cached.summaryI18n[k].trim()) {
            summaryI18n[k] = cached.summaryI18n[k].trim();
          }
        }
      }
      const unified = buildUnifiedUpdateState({
        raw: {
          ...cached,
          currentVersion: this.appVersion,
          latestVersion,
          hasUpdate,
          readyToApply,
          updateMode: hasUpdate ? String(cached.updateMode || "full") : "",
          expectedBytes: hasUpdate ? Number(cached.expectedBytes) || 0 : 0,
          notes: Array.isArray(cached.notes) ? cached.notes.map(String) : [],
          notesI18n,
          summaryI18n,
          checking: false,
          downloading: false,
          verifying: false,
          error: "",
        },
        currentVersion: this.appVersion,
        uiLanguage: this.settings?.language || "auto",
        settings: this.settings,
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
      });
      this.updateInfo = {
        ...this.updateInfo,
        ...unified.updateInfo,
        currentVersion: this.appVersion,
        latestVersion,
        hasUpdate,
        readyToApply,
        stagedInstallerPath: readyToApply ? cachedPath || this.updateInfo.stagedInstallerPath || "" : "",
        stagedAppBundlePath: readyToApply ? stagedBundle : "",
        updateMode: hasUpdate ? "full" : "",
        expectedBytes: hasUpdate ? Number(cached.expectedBytes) || 0 : 0,
        notes: Array.isArray(cached.notes) ? cached.notes.map(String) : [],
        notesI18n,
        summaryI18n,
        releasePage: String(cached.releasePage || cached.releaseUrl || this.updateInfo.releasePage),
        releaseUrl: String(cached.releaseUrl || cached.releasePage || this.updateInfo.releaseUrl),
        publishedAt: String(cached.publishedAt || ""),
        downloadUrl,
        checksumsUrl: String(cached.checksumsUrl || ""),
        sha256Map: cached.sha256Map && typeof cached.sha256Map === "object" ? cached.sha256Map : {},
        killSwitch,
        rolloutAllowed: rolloutGate.allowed,
        rolloutReason: rolloutGate.reason,
        circuitBlocked: Boolean(circuit.blocked),
        circuitReason: circuit.reason || "",
        checkedAt: String(cached.checkedAt || ""),
        hotFallbackRecommended: Boolean(hasUpdate && !readyToApply && cached.hotFallbackRecommended),
        justUpdated: unified.justUpdated,
      };
    } catch {}
  }

  saveCachedUpdateState() {
    if (!this.updateCachePath) return;
    try {
      let existing = {};
      try {
        if (fs.existsSync(this.updateCachePath)) {
          const parsed = JSON.parse(fs.readFileSync(this.updateCachePath, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            existing = parsed;
          }
        }
      } catch {}

      const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
      const channel = normalizeUpdateChannel(this.settings.updateChannel, this.appVersion);
      const notifyAgentOnUpdate = this.settings.notifyAgentOnUpdate !== false;
      const unified = buildUnifiedUpdateState({
        raw: this.updateInfo,
        currentVersion: this.appVersion,
        uiLanguage: this.settings?.language || "auto",
        settings: this.settings,
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
      });
      const mergedLastNotified = maxSemver(
        String(existing.lastNotifiedVersion || ""),
        String(this.updateInfo.lastNotifiedVersion || "")
      );
      const mergedConsumedPost = maxSemver(
        String(existing.consumedPostUpdateVersion || ""),
        String(this.updateInfo.consumedPostUpdateVersion || "")
      );
      const payload = {
        ...existing,
        state: unified.state,
        policy,
        updatePolicy: policy,
        channel,
        updateChannel: channel,
        autoUpdate: isAutoUpdateEnabledForPolicy(policy),
        notifyAgentOnUpdate,
        lastNotifiedVersion: mergedLastNotified,
        consumedPostUpdateVersion: mergedConsumedPost,
        currentVersion: this.appVersion,
        latestVersion: this.updateInfo.latestVersion || this.appVersion,
        hasUpdate: Boolean(this.updateInfo.hasUpdate),
        readyToApply: Boolean(this.updateInfo.readyToApply),
        readySinceAt: this.updateInfo.readyToApply ? String(this.updateInfo.readySinceAt || "") : "",
        updateMode: String(this.updateInfo.updateMode || ""),
        updateType: unified.updateInfo.updateType,
        requiresRestart: unified.updateInfo.requiresRestart,
        summary: unified.updateInfo.summary,
        summaryI18n: this.updateInfo.summaryI18n || {},
        highlights: unified.updateInfo.highlights,
        urgency: unified.updateInfo.urgency,
        publishedAt: String(this.updateInfo.publishedAt || ""),
        releaseUrl: String(this.updateInfo.releaseUrl || this.updateInfo.releasePage || DEFAULT_RELEASE_URL),
        expectedBytes: Number(this.updateInfo.expectedBytes) || 0,
        notes: Array.isArray(this.updateInfo.notes) ? this.updateInfo.notes : [],
        notesI18n: this.updateInfo.notesI18n || {},
        releasePage: this.updateInfo.releasePage || DEFAULT_RELEASE_URL,
        downloadUrl: this.updateInfo.downloadUrl || "",
        appDeltaUrl: this.updateInfo.appDeltaUrl || "",
        appManifestUrl: this.updateInfo.appManifestUrl || "",
        checksumsUrl: this.updateInfo.checksumsUrl || "",
        sha256Map: this.updateInfo.sha256Map || {},
        killSwitch: Boolean(this.updateInfo.killSwitch),
        checkedAt: this.updateInfo.checkedAt || "",
        error: this.updateInfo.error || "",
        hotFallbackRecommended: Boolean(
          this.updateInfo.hasUpdate &&
            !this.updateInfo.readyToApply &&
            this.updateInfo.updateMode === "hot" &&
            this.updateInfo.hotFallbackRecommended
        ),
        justUpdated: this.updateInfo.justUpdated || existing.justUpdated || null,
      };
      const serialized = JSON.stringify(payload, null, 2) + "\n";
      try {
        if (fs.existsSync(this.updateCachePath) && fs.readFileSync(this.updateCachePath, "utf8") === serialized) {
          return;
        }
      } catch {}
      const tmp = `${this.updateCachePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, serialized, "utf8");
      fs.renameSync(tmp, this.updateCachePath);
    } catch {}
  }

  getUnifiedUpdateSnapshot(langPref = "") {
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const pref = langPref || this.settings.language || "auto";
    return buildUnifiedUpdateState({
      raw: {
        ...this.updateInfo,
        justUpdated: this.sessionJustUpdatedReceipt || this.updateInfo.justUpdated,
      },
      currentVersion: this.appVersion,
      uiLanguage: pref,
      settings: this.settings,
      artifactDir: this.artifactDir,
      dataDir: this.dataDir,
    });
  }

  buildUpgradeInfoSnapshot(langPref = "") {
    const unified = this.getUnifiedUpdateSnapshot(langPref);
    return {
      ...unified.updateInfo,
      applying: Boolean(this.updateInfo.applying),
      applyingVersion: String(this.updateInfo.applyingVersion || ""),
      readySinceAt: String(this.updateInfo.readySinceAt || ""),
      justUpdated: this.sessionJustUpdatedReceipt || unified.justUpdated,
      state: unified.state,
      policy: unified.policy,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
    };
  }

  recordUiOpened() {
    try {
      recordUiActivity({
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
        currentVersion: this.appVersion,
        consumeJustUpdated: true,
        settings: this.settings,
      });
    } catch {}
  }

  recordPostUpdateSuccess(postUpdate = {}) {
    const ver = String(this.appVersion || postUpdate?.targetVersion || "").trim().replace(/^v/i, "");
    if (!ver) return null;
    const prevVer = String(postUpdate?.previousVersion || "").trim().replace(/^v/i, "");
    let highlights =
      Array.isArray(postUpdate?.highlights) && postUpdate.highlights.length > 0
        ? postUpdate.highlights.slice(0, 3)
        : Array.isArray(this.updateInfo.highlights)
        ? this.updateInfo.highlights.slice(0, 3)
        : [];
    let summary = String(postUpdate?.summary || this.updateInfo.summary || "").trim();
    const releaseUrl = String(postUpdate?.releaseUrl || this.updateInfo.releaseUrl || DEFAULT_RELEASE_URL).trim();
    if (!summary || highlights.length === 0) {
      const meta = loadBundledVersionMeta(this.getBundledAppDir());
      if (meta && meta.version && compareSemverStrict(meta.version, ver) === 0) {
        const digest = extractReleaseDigest({
          notes: meta.notes,
          notesI18n: meta.notesI18n,
          releaseUrl: releaseUrl || meta.releaseUrl || DEFAULT_RELEASE_URL,
          uiLanguage: this.settings?.language || "auto",
        });
        if (!highlights.length && digest.highlights.length > 0) highlights = digest.highlights;
        if (!summary && digest.summary) summary = digest.summary;
      }
    }
    if (!summary && highlights[0]) summary = highlights[0];
    const receipt = {
      version: ver,
      previousVersion: prevVer,
      updatedAt: new Date().toISOString(),
      summary,
      highlights,
      releaseUrl,
    };
    this.sessionJustUpdatedReceipt = receipt;
    this.updateInfo = {
      ...this.updateInfo,
      currentVersion: this.appVersion,
      latestVersion: this.appVersion,
      hasUpdate: false,
      readyToApply: false,
      readySinceAt: "",
      applying: false,
      applyingVersion: "",
      updateMode: "",
      verifying: false,
      downloading: false,
      justUpdated: receipt,
    };
    writeUpdatePreferences({
      artifactDir: this.artifactDir,
      justUpdated: receipt,
    });
    this.saveCachedUpdateState();
    this.emitState();
    return receipt;
  }

  getRuntimeAbi() {
    const bundledDir = this.getBundledAppDir();
    let electronVer = process.versions.electron;
    if (!electronVer) {
      try {
        const elPkg = JSON.parse(
          fs.readFileSync(path.join(bundledDir, "node_modules", "electron", "package.json"), "utf8")
        );
        if (elPkg?.version) electronVer = elPkg.version;
      } catch {}
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(bundledDir, "package.json"), "utf8"));
      if (!electronVer && pkg?.localmcpRuntime?.electronVersion) {
        electronVer = String(pkg.localmcpRuntime.electronVersion).replace(/^[^\d]*/, "");
      }
      if (!electronVer && pkg?.devDependencies?.electron) {
        electronVer = String(pkg.devDependencies.electron).replace(/^[^\d]*/, "");
      }
      if (!electronVer && pkg?.localmcpRuntime?.electronMajor) {
        electronVer = `${pkg.localmcpRuntime.electronMajor}.0.0`;
      }
      const binVersions = readPackagedBinVersions(pkg, this.rootDir);
      return computeRuntimeAbi(pkg, electronVer, binVersions);
    } catch {
      return computeRuntimeAbi({}, electronVer);
    }
  }

  resolveWinInstallDir() {
    if (this.winInstallDirOverride) return path.resolve(this.winInstallDirOverride);
    if (this.mode === "portable") {
      return path.dirname(this.execPath || process.execPath);
    }
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Programs", "LocalMCP");
  }

  resolveWinFullStageDir(targetVersion = "") {
    const cleanVer = String(targetVersion || "").replace(/[^\w.-]/g, "") || String(Date.now());
    const instDir = this.resolveWinInstallDir();
    const base = this.mode === "portable" ? instDir : path.dirname(instDir);
    return path.join(base, `.LocalMCP-stage-${cleanVer}`);
  }

  resolveAppDeltaStageDir(targetVersion = "") {
    const cleanVer = String(targetVersion || "").replace(/[^\w.-]/g, "") || String(Date.now());
    if (process.platform === "win32") {
      return path.join(this.resolveWinInstallDir(), "resources", `.app-stage-${cleanVer}`);
    }
    const macApp = resolveMacAppBundlePath(this.execPath || "");
    if (macApp) {
      const resDir = path.join(macApp, "Contents", "Resources");
      try {
        fs.accessSync(resDir, fs.constants.W_OK);
        return path.join(resDir, `.app-stage-${cleanVer}`);
      } catch {}
    }
    return path.join(this.artifactDir, `staged-app-delta-${cleanVer}`);
  }

  isValidWinStagedDir(dirPath) {
    try {
      const p = String(dirPath || "").trim();
      if (!p || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "LocalMCP.exe")) &&
        fs.existsSync(path.join(p, "resources", "app", "desktop", "main.cjs"))
      );
    } catch {
      return false;
    }
  }

  isValidStagedAppDir(dirPath) {
    try {
      const p = String(dirPath || "").trim();
      if (!p || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "package.json")) &&
        fs.existsSync(path.join(p, "desktop", "main.cjs")) &&
        fs.existsSync(path.join(p, "src", "server.js"))
      );
    } catch {
      return false;
    }
  }

  async ensureWinPrestagedDir({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableWinPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return { stagedRoot: "", stagedExePath: "" };
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedWinDirPath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidWinStagedDir(existing)) {
          return { stagedRoot: existing, stagedExePath: path.join(existing, "LocalMCP.exe") };
        }
      } catch {}
    }
    const stageDir = this.resolveWinFullStageDir(version);
    const res = await this.prestageWinZipFn({
      zipPath,
      stageDir,
      mode: this.mode === "portable" ? "portable" : "installed",
      runSmokeCheck: true,
      signal,
    });
    const stagedRoot = String(res?.stagedRoot || "").trim();
    const stagedExePath = String(res?.stagedExePath || (stagedRoot ? path.join(stagedRoot, "LocalMCP.exe") : "")).trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedWinDirPath: stagedRoot,
            stagedExePath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return { stagedRoot, stagedExePath };
  }

  resolveSmokeNodeBinary({
    electronVersion = process.versions.electron,
    execPath = process.execPath,
  } = {}) {
    const useElectronAsNode =
      Boolean(electronVersion) && (this.isBundled || !fs.existsSync(this.nodeBinary));
    if (useElectronAsNode && execPath) {
      return execPath;
    }
    return this.nodeBinary || execPath || process.execPath;
  }

  async ensureAppDeltaPrestaged({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableAppDeltaPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return "";
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedAppDirPath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidStagedAppDir(existing)) {
          return existing;
        }
      } catch {}
    }
    const stageDir = this.resolveAppDeltaStageDir(version);
    const res = await this.prestageAppDeltaFn({
      zipPath,
      stageDir,
      platform: process.platform,
      nodeBinary: this.resolveSmokeNodeBinary(),
      runSmokeCheck: true,
      signal,
    });
    const stagedAppDirPath = String(res?.stagedAppDir || "").trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedAppDirPath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return stagedAppDirPath;
  }

  hasVerifiedFullInstaller(targetVer, downloadUrl, sha256Map = this.updateInfo?.sha256Map) {
    try {
      const rawUrl = String(downloadUrl || "").trim();
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
      const baseName = path.basename(new URL(rawUrl).pathname);
      if (!baseName) return false;
      const destPath = path.join(this.downloadsDir, baseName);
      const verifiedPath = `${destPath}.verified.json`;
      if (!fs.existsSync(destPath) || !fs.existsSync(verifiedPath)) return false;
      const meta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
      const st = fs.statSync(destPath);
      const actualMetaSha = String(meta?.sha256 || "").trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(actualMetaSha)) return false;
      if (meta.expectedShaVerified !== true) return false;
      const mapExpected = String(sha256Map?.[baseName] || "").trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(mapExpected) && actualMetaSha !== mapExpected) {
        return false;
      }
      return Boolean(
        meta &&
          meta.version === targetVer &&
          meta.url === rawUrl &&
          Number(meta.bytes) === st.size
      );
    } catch {
      return false;
    }
  }

  isValidMacStagedBundle(bundlePath) {
    try {
      const p = String(bundlePath || "").trim();
      if (!p || !p.endsWith(".app") || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "Contents", "MacOS")) &&
        fs.existsSync(path.join(p, "Contents", "Resources", "app", "desktop", "main.cjs"))
      );
    } catch {
      return false;
    }
  }

  getVerifiedStagedAppBundlePath(installerPath) {
    try {
      if (!installerPath) return "";
      const verifiedPath = `${installerPath}.verified.json`;
      if (!fs.existsSync(verifiedPath)) return "";
      const meta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
      const staged = String(meta?.stagedAppBundlePath || "").trim();
      return this.isValidMacStagedBundle(staged) ? staged : "";
    } catch {
      return "";
    }
  }

  async ensureMacPrestagedApp({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableMacPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return "";
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedAppBundlePath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidMacStagedBundle(existing)) {
          return existing;
        }
      } catch {}
    }

    const res = await this.prestageMacZipFn({
      zipPath,
      stageDir: this.macUpdateStageDir,
      runSmokeCheck: true,
      signal,
    });
    const stagedAppBundlePath = String(res?.stagedAppBundlePath || "").trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedAppBundlePath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return stagedAppBundlePath;
  }

  pickPlatformDownloadUrl(downloads, fallbackPage) {
    if (!downloads || typeof downloads !== "object") return fallbackPage;
    if (process.platform === "darwin") {
      if (process.arch !== "arm64") return fallbackPage;
      return downloads.macZip || downloads.macDmg || fallbackPage;
    }
    if (this.mode === "portable") return downloads.winPortable || fallbackPage;
    return downloads.winPortable || downloads.winSetup || fallbackPage;
  }

  async fetchSingleUpdateSource(url, signal = null) {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort(signal?.reason || new Error("Request aborted"));
    if (signal) {
      if (signal.aborted) onParentAbort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "User-Agent": `LocalMCP/${this.appVersion}`,
        },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      let latestVersion = "";
      let notes = [];
      let notesI18n = {};
      let releasePage = DEFAULT_RELEASE_URL;
      let downloadUrl = releasePage;
      let checksumsUrl = "";
      let sha256Map = {};
      let expectedBytes = 0;
      let hasManifestDownloads = false;
      let sourceKind = "manifest";
      let killSwitch = false;
      let rolloutPercent = 100;
      let blockedVersions = [];
      let publishedAt = "";
      let releaseTitle = "";
      let rawBody = "";
      let explicitSummary = "";
      let explicitSummaryI18n = {};
      let explicitHighlights = [];
      let explicitUrgency = "";
      let manifestMirrors = [];

      if (data?.version) {
        const platformKey = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "";
        const perPlatformVer =
          platformKey && data?.platformVersions && typeof data.platformVersions === "object"
            ? String(data.platformVersions[platformKey] || "").trim()
            : "";
        latestVersion = (perPlatformVer || String(data.version)).replace(/^v/i, "").trim();
        killSwitch = Boolean(data.killSwitch || data.autoUpdateHalted);
        publishedAt = String(data.publishedAt || data.releasedAt || "").trim();
        explicitSummary = String(data.summary || "").trim();
        if (data.summaryI18n && typeof data.summaryI18n === "object") {
          for (const k of RELEASE_NOTE_LOCALES) {
            if (typeof data.summaryI18n[k] === "string" && data.summaryI18n[k].trim()) {
              explicitSummaryI18n[k] = data.summaryI18n[k].trim();
            }
          }
        }
        explicitHighlights = Array.isArray(data.highlights) ? data.highlights.map(String) : [];
        explicitUrgency = String(data.urgency || "").trim();
        if (data.rolloutPercent !== undefined && data.rolloutPercent !== null && data.rolloutPercent !== "") {
          rolloutPercent = Number(data.rolloutPercent);
        }
        if (Array.isArray(data.blockedVersions)) {
          blockedVersions = data.blockedVersions.map((v) => String(v || "").replace(/^v/i, "").trim()).filter(Boolean);
        }
        if (data.notesI18n && typeof data.notesI18n === "object") {
          for (const k of RELEASE_NOTE_LOCALES) {
            if (Array.isArray(data.notesI18n[k]) && data.notesI18n[k].length > 0) {
              notesI18n[k] = data.notesI18n[k].map(String);
            }
          }
        }
        notes = Array.isArray(data.notes) ? data.notes.map(String) : notesI18n.zh || [];
        releasePage = data.releasePage || data.releaseUrl || releasePage;
        downloadUrl = this.pickPlatformDownloadUrl(data.downloads, releasePage);
        var appDeltaZip = String(data.downloads?.appDeltaZip || "").trim();
        var appManifestUrl = String(data.downloads?.appManifest || "").trim();
        if (data.downloads?.sha256 && typeof data.downloads.sha256 === "object") {
          sha256Map = { ...data.downloads.sha256 };
        }
        checksumsUrl = String(data.downloads?.checksums || "").trim();
        if (!checksumsUrl && downloadUrl && downloadUrl !== releasePage) {
          try {
            const u = new URL(downloadUrl);
            const dirPath = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
            checksumsUrl = `${u.origin}${dirPath}SHA256SUMS.txt`;
          } catch {}
        }
        hasManifestDownloads = Boolean(data.downloads);
        manifestMirrors = parseManifestMirrors(data);
      } else if (data?.tag_name) {
        sourceKind = "github_release";
        const rawTag = String(data.tag_name).replace(/^v/i, "").trim();
        const extractedPreview =
          !/^\d+\.\d+\.\d+/.test(rawTag) || Boolean(data.prerelease)
            ? extractPreviewSemverFromRelease(data)
            : "";
        latestVersion = extractedPreview || rawTag;
        publishedAt = String(data.published_at || data.created_at || "").trim();
        releaseTitle = String(data.name || "").trim();
        rawBody = String(data.body || "");
        const parsed = parseReleaseMarkdownNotes(rawBody);
        notes = parsed.notes;
        notesI18n = parsed.notesI18n;
        releasePage = data.html_url || releasePage;
        const assetDownloads = {};
        const assetSizes = {};
        let sumsMain = "";
        let sumsWin = "";
        let sumsMac = "";
        if (Array.isArray(data.assets)) {
          for (const a of data.assets) {
            const name = String(a?.name || "");
            const dl = String(a?.browser_download_url || "");
            if (!name || !dl) continue;
            if (Number(a?.size) > 0) assetSizes[dl] = Number(a.size);
            const digest = String(a?.digest || "").trim();
            if (/^sha256:[0-9a-f]{64}$/i.test(digest)) {
              sha256Map[name] = digest.slice("sha256:".length).toLowerCase();
            }
            if (name.endsWith("-win-x64.msi") || name.includes("-win-x64-setup.")) assetDownloads.winSetup = dl;
            else if (name.endsWith("-win-x64-portable.zip")) assetDownloads.winPortable = dl;
            else if (name.endsWith("-mac-arm64.zip")) assetDownloads.macZip = dl;
            else if (name.endsWith("-mac-arm64.dmg")) assetDownloads.macDmg = dl;
            else if (name.endsWith("-app.zip")) assetDownloads.appDeltaZip = dl;
            else if (name === "LocalMCP-app-manifest.json") assetDownloads.appManifestUrl = dl;
            else if (name === "SHA256SUMS.txt" || name === "SHA256SUMS-preview.txt") sumsMain = dl;
            else if (name === "SHA256SUMS-win.txt") sumsWin = dl;
            else if (name === "SHA256SUMS-mac.txt") sumsMac = dl;
          }
        }
        downloadUrl = this.pickPlatformDownloadUrl(assetDownloads, releasePage);
        var appDeltaZip = String(assetDownloads.appDeltaZip || "").trim();
        var appManifestUrl = String(assetDownloads.appManifestUrl || "").trim();
        expectedBytes = Number(assetSizes[downloadUrl] || 0);
        checksumsUrl = sumsMain || (process.platform === "darwin" ? sumsMac : sumsWin) || "";
      }

      if (!latestVersion) {
        throw new Error("Empty version");
      }
      return {
        latestVersion,
        notes,
        notesI18n,
        releasePage,
        publishedAt,
        releaseTitle,
        rawBody,
        summary: explicitSummary,
        summaryI18n: explicitSummaryI18n,
        highlights: explicitHighlights,
        urgency: explicitUrgency,
        downloadUrl,
        appDeltaZip: appDeltaZip || "",
        appManifestUrl: appManifestUrl || "",
        checksumsUrl,
        sha256Map,
        expectedBytes,
        hasManifestDownloads,
        sourceKind,
        killSwitch,
        rolloutPercent,
        blockedVersions,
        mirrors: manifestMirrors,
      };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onParentAbort);
      }
    }
  }

  async verifyReleaseAssetsPublished(cand) {
    if (!cand || cand.sourceKind === "github_release") return true;
    const probeUrl = cand.downloadUrl;
    if (!probeUrl || probeUrl === cand.releasePage) return false;
    const candidates = this.getReleaseDownloadCandidates(probeUrl);
    for (const candidateUrl of candidates) {
      try {
        const res = await fetch(candidateUrl, {
          method: "HEAD",
          redirect: "follow",
          signal: AbortSignal.timeout(4000),
          headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (res.ok) return true;
      } catch {
        // Try next release mirror/origin candidate
      }
    }
    return false;
  }

  recoverStuckVerifyingIfExpired() {
    if (!this.updateInfo?.verifying) return false;
    const startedAt = Number(this._verifyingStartedAt || 0);
    if (!startedAt) {
      this._verifyingStartedAt = Date.now();
      return false;
    }
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs < this.verifyingTimeoutMs) return false;
    const ctrl = this._downloadAbortController;
    this._downloadSessionId = 0;
    this._downloadInFlight = null;
    this._downloadAbortController = null;
    this._downloadSettledPromise = null;
    this._verifyingStartedAt = 0;
    if (ctrl && !ctrl.signal.aborted) {
      try {
        ctrl.abort(new Error("UPDATE_VERIFY_STUCK_TIMEOUT"));
      } catch {}
    }
    safeRemoveDirSync(this.macUpdateStageDir);
    if (this.updateInfo?.latestVersion) {
      safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion));
    }
    this.updateInfo = {
      ...this.updateInfo,
      readyToApply: false,
      readySinceAt: "",
      stagedAppBundlePath: "",
      stagedWinDirPath: "",
      stagedExePath: "",
      stagedAppDirPath: "",
      downloading: false,
      retrying: false,
      verifying: false,
      error: "更新校验与预检超时，已自动重置状态",
    };
    this.saveCachedUpdateState();
    this.emitState();
    this.writeAppLog(
      "warn",
      `Recovered stuck update verifying state after ${Math.round(elapsedMs / 1000)}s (target=${this.updateInfo.latestVersion || "unknown"})`
    );
    return true;
  }

  isDownloadActive() {
    this.recoverStuckVerifyingIfExpired();
    return Boolean(
      this._downloadInFlight ||
        this._downloadSessionId > 0 ||
        this.updateInfo.downloading ||
        this.updateInfo.retrying ||
        this.updateInfo.verifying
    );
  }

  cancelUpdateDownload() {
    const hadActive = Boolean(
      this._downloadInFlight ||
        this._downloadSessionId > 0 ||
        this._downloadAbortController ||
        this.updateInfo.downloading ||
        this.updateInfo.retrying ||
        this.updateInfo.verifying
    );
    const ctrl = this._downloadAbortController;
    this._downloadSessionId = 0;
    this._downloadInFlight = null;
    this._downloadAbortController = null;
    this._verifyingStartedAt = 0;
    if (ctrl && !ctrl.signal.aborted) {
      try {
        ctrl.abort(new Error("UPDATE_DOWNLOAD_CANCELLED"));
      } catch {}
    }
    if (!hadActive) {
      return { ok: true, cancelled: false, reason: "not_downloading" };
    }
    this.updateInfo = {
      ...this.updateInfo,
      readyToApply: false,
      readySinceAt: "",
      stagedAppBundlePath: "",
      stagedWinDirPath: "",
      stagedExePath: "",
      stagedAppDirPath: "",
      downloading: false,
      retrying: false,
      verifying: false,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeedBytesPerSec: 0,
      downloadEtaSeconds: 0,
      downloadSource: "",
      downloadTriedSources: [],
      lastSourceSwitchReason: "",
      downloadAttempt: 0,
      downloadRetryAttempt: 0,
      downloadMode: "",
      downloadError: null,
      error: "",
    };
    safeRemoveDirSync(this.macUpdateStageDir);
    if (this.updateInfo?.latestVersion) {
      safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion));
    }
    this.saveCachedUpdateState();
    this.emitState();
    this.writeAppLog("info", "Update download cancelled by user (.part retained for resume)");
    return { ok: true, cancelled: true };
  }

  async checkForUpdates({ silent = false, force = false, _downloadSessionId = 0 } = {}) {
    const isOwnedByActiveDownload =
      _downloadSessionId > 0 && _downloadSessionId === this._downloadSessionId;
    if (_downloadSessionId > 0 && !isOwnedByActiveDownload) {
      return this.updateInfo;
    }
    if (this.isDownloadActive() && !isOwnedByActiveDownload) {
      return this.updateInfo;
    }
    if (!isOwnedByActiveDownload && this._checkInFlight) {
      return await this._checkInFlight;
    }

    const runCheck = async () => {
      this.syncSettingsFromDiskIfChanged({ emit: false });
      const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
      if (policy === "disabled" && !force) {
        if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
          return this.updateInfo;
        }
        if (this.isDownloadActive() && !isOwnedByActiveDownload) {
          return this.updateInfo;
        }
        this.updateInfo = {
          ...this.updateInfo,
          state: "disabled",
          policy: "disabled",
          checking: false,
          downloading: false,
          verifying: false,
          retrying: false,
          hasUpdate: false,
          readyToApply: false,
          error: "",
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      const channel = normalizeUpdateChannel(this.settings.updateChannel, this.appVersion);
      this.updateInfo = {
        ...this.updateInfo,
        state: "checking",
        channel,
        updateChannel: channel,
        checking: true,
        error: "",
        downloadError: null,
      };
      this.emitState();

      const checkSignal = isOwnedByActiveDownload ? this._downloadAbortController?.signal || null : null;
      const sources =
        channel === "preview"
          ? Array.from(new Set([...(this.previewUpdateSources || PREVIEW_UPDATE_SOURCES), ...(this.updateSources || UPDATE_SOURCES)]))
          : this.updateSources || UPDATE_SOURCES;
      const settled = await Promise.allSettled(sources.map((url) => this.fetchSingleUpdateSource(url, checkSignal)));

      if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
        if (this.updateInfo.checking) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
        }
        return this.updateInfo;
      }
      if (!isOwnedByActiveDownload && this.isDownloadActive()) {
        this.updateInfo = { ...this.updateInfo, checking: false };
        this.emitState();
        return this.updateInfo;
      }

      const valid = [];
      let lastErr = "";
      for (const item of settled) {
        if (item.status === "rejected") {
          lastErr = item.reason instanceof Error ? item.reason.message : String(item.reason);
          continue;
        }
        valid.push(item.value);
      }

      const globalKillSwitch = valid.some((v) => Boolean(v.killSwitch));
      const globalBlocked = Array.from(new Set(valid.flatMap((v) => (Array.isArray(v.blockedVersions) ? v.blockedVersions : []))));

      // Group by version so version.json notesI18n enriches github_release of the same version without wiping sha256Map
      const byVersion = new Map();
      for (const cand of valid) {
        const prev = byVersion.get(cand.latestVersion);
        if (!prev) {
          byVersion.set(cand.latestVersion, { ...cand });
          continue;
        }
        const mergedShaMap = { ...(prev.sha256Map || {}), ...(cand.sha256Map || {}) };
        byVersion.set(cand.latestVersion, {
          ...prev,
          ...(cand.hasManifestDownloads ? cand : {}),
          sha256Map: mergedShaMap,
          checksumsUrl: cand.checksumsUrl || prev.checksumsUrl || "",
          appDeltaZip: cand.appDeltaZip || prev.appDeltaZip || "",
          appManifestUrl: cand.appManifestUrl || prev.appManifestUrl || "",
          expectedBytes: Number(cand.expectedBytes) || Number(prev.expectedBytes) || 0,
          notes: cand.notes?.length ? cand.notes : prev.notes,
          notesI18n: Object.keys(cand.notesI18n || {}).length ? cand.notesI18n : prev.notesI18n,
          publishedAt: cand.publishedAt || prev.publishedAt || "",
          releaseTitle: cand.releaseTitle || prev.releaseTitle || "",
          rawBody: cand.rawBody || prev.rawBody || "",
          summary: cand.summary || prev.summary || "",
          summaryI18n: Object.keys(cand.summaryI18n || {}).length ? cand.summaryI18n : prev.summaryI18n || {},
          highlights: cand.highlights?.length ? cand.highlights : prev.highlights || [],
          urgency: cand.urgency || prev.urgency || "",
          killSwitch: Boolean(prev.killSwitch || cand.killSwitch),
          rolloutPercent:
            cand.sourceKind === "manifest" && cand.rolloutPercent !== undefined
              ? cand.rolloutPercent
              : prev.rolloutPercent,
          blockedVersions: Array.from(new Set([...(prev.blockedVersions || []), ...(cand.blockedVersions || [])])),
          mirrors: Array.from(new Set([...(prev.mirrors || []), ...(cand.mirrors || [])])),
          sourceKind: prev.sourceKind === "github_release" || cand.sourceKind === "github_release" ? "github_release" : prev.sourceKind,
        });
      }

      const sorted = Array.from(byVersion.values()).sort((a, b) => compareSemver(b.latestVersion, a.latestVersion));
      let best = null;
      for (const cand of sorted) {
        if (globalKillSwitch || cand.killSwitch || globalBlocked.includes(cand.latestVersion)) {
          continue;
        }
        if (channel !== "preview" && isPreviewVersion(cand.latestVersion)) {
          continue;
        }
        if (compareSemver(cand.latestVersion, this.appVersion) > 0) {
          const published = await this.verifyReleaseAssetsPublished(cand);
          if (!published) continue;
        }
        best = cand;
        break;
      }
      if (!best && sorted.length > 0) {
        best =
          sorted.find(
            (c) => (channel === "preview" || !isPreviewVersion(c.latestVersion)) && compareSemver(c.latestVersion, this.appVersion) <= 0
          ) || null;
      }

      if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
        if (this.updateInfo.checking) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
        }
        return this.updateInfo;
      }
      if (!isOwnedByActiveDownload && this.isDownloadActive()) {
        this.updateInfo = { ...this.updateInfo, checking: false };
        this.emitState();
        return this.updateInfo;
      }

      if (globalKillSwitch) {
        this.updateInfo = {
          ...this.updateInfo,
          currentVersion: this.appVersion,
          latestVersion: this.appVersion,
          hasUpdate: false,
          readyToApply: false,
          updateMode: "",
          expectedBytes: 0,
          stagedInstallerPath: "",
          verifiedSha256: "",
          killSwitch: true,
          rolloutAllowed: false,
          rolloutReason: "kill_switch_active",
          checking: false,
          downloading: false,
          verifying: false,
          retrying: false,
          checkedAt: new Date().toISOString(),
          error: "",
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      if (best) {
        const hasUpdate = compareSemver(best.latestVersion, this.appVersion) > 0;
        const rolloutGate = evaluateRolloutGate({
          targetVersion: best.latestVersion,
          rolloutPercent: best.rolloutPercent,
          killSwitch: best.killSwitch,
          blockedVersions: [...globalBlocked, ...(best.blockedVersions || [])],
          bucketSeed: this.updateBucketSeed,
          isManual: false,
        });
        const circuit = hasUpdate ? isUpdateBlockedByCircuit(this.dataDir, best.latestVersion) : { blocked: false, reason: "" };
        const activePreparedUrl =
          best.updateMode === "hot" || (this.updateInfo.updateMode === "hot" && this.updateInfo.appDeltaUrl)
            ? this.updateInfo.appDeltaUrl || best.appDeltaZip || best.downloadUrl
            : best.downloadUrl;
        let readyToApply =
          hasUpdate &&
          rolloutGate.allowed &&
          !circuit.blocked &&
          this.hasVerifiedFullInstaller(best.latestVersion, activePreparedUrl, best.sha256Map);
        let updateMode = "";
        let expectedBytes = 0;
        let appDeltaUrl = best.appDeltaZip || "";
        let appDeltaSha256 = "";
        if (hasUpdate) {
          const probe = await this.probeUpdateModeAndSize(best);
          updateMode = probe.updateMode;
          expectedBytes = probe.expectedBytes;
          if (probe.appDeltaUrl) appDeltaUrl = probe.appDeltaUrl;
          if (probe.appDeltaSha256) appDeltaSha256 = probe.appDeltaSha256;
          if (probe.sha256Extra) {
            best.sha256Map = { ...(best.sha256Map || {}), ...probe.sha256Extra };
          }
          const verifyUrl = updateMode === "hot" && appDeltaUrl ? appDeltaUrl : best.downloadUrl;
          readyToApply =
            rolloutGate.allowed &&
            !circuit.blocked &&
            this.hasVerifiedFullInstaller(best.latestVersion, verifyUrl, best.sha256Map);
        }
        if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
          if (this.updateInfo.checking) {
            this.updateInfo = { ...this.updateInfo, checking: false };
            this.emitState();
          }
          return this.updateInfo;
        }
        if (!isOwnedByActiveDownload && this.isDownloadActive()) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
          return this.updateInfo;
        }
        const digest = extractReleaseDigest({
          rawBody: best.rawBody || "",
          releaseTitle: best.releaseTitle || "",
          notes: best.notes || [],
          notesI18n: best.notesI18n || {},
          summary: best.summary || "",
          summaryI18n: best.summaryI18n || {},
          highlights: best.highlights || [],
          urgency: best.urgency || "",
          publishedAt: best.publishedAt || "",
          releaseUrl: best.releasePage || DEFAULT_RELEASE_URL,
          uiLanguage: this.settings.language || "auto",
        });
        const sameReadyVersion =
          readyToApply &&
          this.updateInfo.latestVersion === best.latestVersion &&
          Boolean(this.updateInfo.readySinceAt);
        this.updateInfo = {
          ...this.updateInfo,
          currentVersion: this.appVersion,
          latestVersion: hasUpdate ? best.latestVersion : this.appVersion,
          hasUpdate,
          readyToApply,
          readySinceAt: sameReadyVersion ? this.updateInfo.readySinceAt : readyToApply ? new Date().toISOString() : "",
          updateMode,
          updateType: updateMode === "hot" ? "hot" : "full",
          requiresRestart: Boolean(hasUpdate),
          summary: hasUpdate ? digest.summary : "",
          summaryI18n: hasUpdate ? digest.summaryI18n : {},
          highlights: hasUpdate ? digest.highlights : [],
          urgency: hasUpdate ? digest.urgency : "normal",
          publishedAt: digest.publishedAt,
          releaseUrl: digest.releaseUrl,
          expectedBytes,
          notes: best.notes || [],
          notesI18n: best.notesI18n || {},
          rawBody: best.rawBody || "",
          releaseTitle: best.releaseTitle || "",
          releasePage: best.releasePage,
          downloadUrl: best.downloadUrl,
          appDeltaUrl,
          appDeltaSha256,
          appManifestUrl: best.appManifestUrl || "",
          checksumsUrl: best.checksumsUrl || "",
          sha256Map: best.sha256Map || {},
          expectedSha256: "",
          mirrors: Array.isArray(best.mirrors) ? best.mirrors : [],
          stagedInstallerPath: readyToApply ? this.updateInfo.stagedInstallerPath : "",
          stagedAppBundlePath:
            readyToApply && this.isValidMacStagedBundle(this.updateInfo.stagedAppBundlePath)
              ? this.updateInfo.stagedAppBundlePath
              : "",
          stagedWinDirPath:
            readyToApply && this.isValidWinStagedDir(this.updateInfo.stagedWinDirPath)
              ? this.updateInfo.stagedWinDirPath
              : "",
          stagedExePath:
            readyToApply && this.isValidWinStagedDir(this.updateInfo.stagedWinDirPath)
              ? this.updateInfo.stagedExePath
              : "",
          stagedAppDirPath:
            readyToApply && this.isValidStagedAppDir(this.updateInfo.stagedAppDirPath)
              ? this.updateInfo.stagedAppDirPath
              : "",
          verifiedSha256: readyToApply ? this.updateInfo.verifiedSha256 : "",
          killSwitch: false,
          rolloutAllowed: rolloutGate.allowed,
          rolloutReason: rolloutGate.reason,
          circuitBlocked: Boolean(circuit.blocked),
          circuitReason: circuit.reason || "",
          checking: false,
          downloading: isOwnedByActiveDownload ? Boolean(this.updateInfo.downloading) : false,
          verifying: isOwnedByActiveDownload ? Boolean(this.updateInfo.verifying) : false,
          retrying: isOwnedByActiveDownload ? Boolean(this.updateInfo.retrying) : false,
          hotFallbackRecommended: Boolean(
            hasUpdate &&
              !readyToApply &&
              updateMode === "hot" &&
              this.updateInfo.latestVersion === best.latestVersion &&
              this.updateInfo.hotFallbackRecommended
          ),
          checkedAt: new Date().toISOString(),
          error: "",
          downloadError: null,
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      this.updateInfo = {
        ...this.updateInfo,
        ...(valid.length > 0 ? { hasUpdate: false, readyToApply: false, latestVersion: this.appVersion, stagedInstallerPath: "" } : {}),
        checking: false,
        verifying: isOwnedByActiveDownload ? Boolean(this.updateInfo.verifying) : false,
        checkedAt: new Date().toISOString(),
        error: silent ? "" : `检查失败: ${lastErr || "网络不可达"}`,
      };
      this.saveCachedUpdateState();
      this.emitState();
      return this.updateInfo;
    };

    if (isOwnedByActiveDownload) {
      return await runCheck();
    }

    let checkPromise = null;
    checkPromise = runCheck().finally(() => {
      if (this._checkInFlight === checkPromise) {
        this._checkInFlight = null;
      }
    });
    this._checkInFlight = checkPromise;
    return await checkPromise;
  }

  getTrustedReleaseHostRegex() {
    return this.allowLoopbackPatchForTests
      ? /^https?:\/\/(127\.0\.0\.1:\d+\/|dl\.localmcp\.net\/releases\/|github\.com\/ssesweb\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i
      : /^https:\/\/(dl\.localmcp\.net\/releases\/|github\.com\/ssesweb\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i;
  }

  getUpdateMirrorUrls() {
    const overrides = this._downloadOptionOverrides || {};
    const source = overrides.mirrorUrls !== undefined ? overrides.mirrorUrls : this.settings?.updateMirrorUrls;
    return normalizeUpdateMirrorUrls(source, { allowLoopback: this.allowLoopbackPatchForTests });
  }

  getUpdateDownloadConcurrency() {
    const overrides = this._downloadOptionOverrides || {};
    const source =
      overrides.concurrency !== undefined ? overrides.concurrency : this.settings?.updateDownloadConcurrency;
    return normalizeDownloadConcurrency(source, DEFAULT_DOWNLOAD_CONCURRENCY);
  }

  getUpdateDownloadRangeThresholdBytes() {
    const overrides = this._downloadOptionOverrides || {};
    const source =
      overrides.rangeThresholdBytes !== undefined
        ? overrides.rangeThresholdBytes
        : this.settings?.updateDownloadRangeThresholdBytes;
    return normalizeRangeThresholdBytes(source, DEFAULT_RANGE_THRESHOLD_BYTES);
  }

  getUpdateDownloadMaxDurationMs() {
    const overrides = this._downloadOptionOverrides || {};
    const source =
      overrides.maxDurationMs !== undefined ? overrides.maxDurationMs : this.settings?.updateDownloadMaxDurationMs;
    return normalizeMaxDownloadDurationMs(source, DEFAULT_MAX_DOWNLOAD_DURATION_MS);
  }

  getUpdateDownloadBandwidthLimitBytesPerSec() {
    const overrides = this._downloadOptionOverrides || {};
    const source =
      overrides.bandwidthLimitBytesPerSec !== undefined
        ? overrides.bandwidthLimitBytesPerSec
        : this.settings?.updateDownloadBandwidthLimitBytesPerSec;
    return normalizeBandwidthLimitBytesPerSec(source, 0);
  }

  isTrustedUpdateDownloadUrl(rawUrl) {
    const input = String(rawUrl || "").trim();
    if (!input) return false;
    const trustedRe = this.getTrustedReleaseHostRegex();
    if (trustedRe.test(input)) return true;
    return isTrustedUpdateUrl(input, {
      mirrors: this.getUpdateMirrorUrls(),
      allowLoopback: this.allowLoopbackPatchForTests,
    });
  }

  getReleaseDownloadCandidates(primaryUrl, { includeManifestMirrors = false } = {}) {
    const clean = String(primaryUrl || "").trim();
    if (!clean) return [];
    const trustedRe = this.getTrustedReleaseHostRegex();
    const rawList = this.buildDownloadCandidatesFn
      ? this.buildDownloadCandidatesFn(clean)
      : buildReleaseDownloadCandidates(clean, {
          mirrorOrigin: this.releaseMirrorOrigin,
          allowLoopback: this.allowLoopbackPatchForTests,
        });
    const list = (Array.isArray(rawList) ? rawList : [clean])
      .map((u) => String(u || "").trim())
      .filter((u) => u && trustedRe.test(u));
    const mirrorCandidates = buildMirrorCandidateUrls({
      primaryUrl: clean,
      mirrors: this.getUpdateMirrorUrls(),
      manifestMirrors: includeManifestMirrors && Array.isArray(this.updateInfo?.mirrors) ? this.updateInfo.mirrors : [],
      allowLoopback: this.allowLoopbackPatchForTests,
    }).filter((u) => this.isTrustedUpdateDownloadUrl(u));
    for (const candidate of mirrorCandidates) {
      if (!list.includes(candidate)) list.push(candidate);
    }
    return Array.from(new Set(list.length > 0 ? list : [clean]));
  }

  async fetchContentLengthHead(url, timeoutMs = 3500, signal = null) {
    if (!url || !/^https?:\/\//i.test(url)) return 0;
    const candidates = this.getReleaseDownloadCandidates(url);
    for (const candidateUrl of candidates) {
      try {
        const timeoutSig = AbortSignal.timeout(timeoutMs);
        const combinedSig = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;
        const res = await fetch(candidateUrl, {
          method: "HEAD",
          redirect: "follow",
          signal: combinedSig,
          headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (!res.ok) continue;
        const len = Number(res.headers.get("content-length") || 0);
        if (Number.isFinite(len) && len > 0) return len;
      } catch {
        if (signal?.aborted) return 0;
      }
    }
    return 0;
  }

  async probeUpdateModeAndSize(cand) {
    const manifestUrl = String(cand?.appManifestUrl || "").trim();
    const deltaUrl = String(cand?.appDeltaZip || "").trim();
    const trustedRe = this.getTrustedReleaseHostRegex();
    if (manifestUrl && deltaUrl && trustedRe.test(manifestUrl) && trustedRe.test(deltaUrl)) {
      try {
        let manifest = null;
        if (this.probeAppManifestFn) {
          manifest = await this.probeAppManifestFn(manifestUrl, cand);
        } else {
          const fetched = await this.fetchBufferWithRetry(manifestUrl, {
            accept: "application/json",
            timeoutMs: 3500,
          });
          if (fetched.ok && fetched.buffer) {
            manifest = JSON.parse(fetched.buffer.toString("utf8"));
          }
        }
        const curAbi = this.getRuntimeAbi();
        const remoteVer = String(manifest?.version || "").replace(/^v/i, "").trim();
        const targetVer = String(cand?.latestVersion || "").replace(/^v/i, "").trim();
        const manifestSha = String(manifest?.sha256 || "").trim().toLowerCase();
        const manifestSize = Number(manifest?.size || 0);
        const minHotFromVersion = String(manifest?.minHotFromVersion || "").replace(/^v/i, "").trim();
        const curAppVer = String(this.appVersion || "").replace(/^v/i, "").trim();
        const meetsMinHot =
          !minHotFromVersion || (curAppVer && compareSemverStrict(curAppVer, minHotFromVersion) >= 0);
        if (
          manifest &&
          manifest.runtimeAbi &&
          curAbi &&
          manifest.runtimeAbi === curAbi &&
          meetsMinHot &&
          remoteVer &&
          targetVer &&
          compareSemverStrict(remoteVer, targetVer) === 0 &&
          /^[0-9a-f]{64}$/.test(manifestSha) &&
          manifestSize > 0
        ) {
          const deltaBase = path.basename(new URL(deltaUrl).pathname);
          return {
            updateMode: "hot",
            expectedBytes: manifestSize,
            appDeltaUrl: deltaUrl,
            appDeltaSha256: manifestSha,
            sha256Extra: { [deltaBase]: manifestSha },
          };
        }
        if (manifest && !meetsMinHot) {
          this.writeAppLog(
            "info",
            `App-delta hot update skipped (v${curAppVer || "unknown"} < minHotFromVersion v${minHotFromVersion}); falling back to full installer`
          );
        }
      } catch {}
    }

    const dlUrl = String(cand?.downloadUrl || "").trim();
    const cachedBytes = Number(cand?.expectedBytes || 0);
    const expectedBytes =
      cachedBytes > 0
        ? cachedBytes
        : dlUrl && dlUrl !== cand?.releasePage
        ? await this.fetchContentLengthHead(dlUrl, 3500)
        : 0;
    return {
      updateMode: "full",
      expectedBytes,
    };
  }

  parseSha256SumsText(text, targetFileName) {
    const want = String(targetFileName || "").trim().toLowerCase();
    if (!want || !text) return "";
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (!m) continue;
      const name = path.basename(m[2].trim()).toLowerCase();
      if (name === want) {
        return m[1].toLowerCase();
      }
    }
    return "";
  }

  async computeFileSha256(filePath) {
    return await new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const rs = fs.createReadStream(filePath);
      rs.on("data", (chunk) => hash.update(chunk));
      rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
      rs.on("error", reject);
    });
  }

  async resolveExpectedSha256(baseName, updateInfo = this.updateInfo, signal = null) {
    const direct = String(updateInfo?.expectedSha256 || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(direct)) return direct;
    const mapHit = String(updateInfo?.sha256Map?.[baseName] || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(mapHit)) return mapHit;
    const checksumsUrl = String(updateInfo?.checksumsUrl || "").trim();
    if (!checksumsUrl || !this.isTrustedUpdateDownloadUrl(checksumsUrl)) {
      return "";
    }
    const candidates = this.getReleaseDownloadCandidates(checksumsUrl);
    for (const candidateUrl of candidates) {
      if (!this.isTrustedUpdateDownloadUrl(candidateUrl)) continue;
      try {
        const fetched = await this.fetchBufferWithRetry(candidateUrl, {
          accept: "text/plain",
          timeoutMs: 6000,
          signal,
        });
        if (!fetched.ok || !fetched.buffer) continue;
        const found = this.parseSha256SumsText(fetched.buffer.toString("utf8"), baseName);
        if (/^[0-9a-f]{64}$/.test(found)) return found;
      } catch {
        if (signal?.aborted) return "";
      }
    }
    return "";
  }

  pruneDownloadedUpdates({ nowMs = Date.now(), maxAgeMs = 48 * 60 * 60 * 1000, scanDirs } = {}) {
    const dirs = Array.isArray(scanDirs)
      ? Array.from(new Set(scanDirs.filter(Boolean)))
      : Array.from(new Set([this.downloadsDir, os.tmpdir()].filter(Boolean)));
    const installerRe = /^LocalMCP-.*(?:\.msi|\.exe|\.dmg|-portable\.zip|-mac-arm64\.zip|-app\.zip)$/i;
    const versionRe =
      /^LocalMCP-v?(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|preview)[0-9A-Za-z.-]*?)?)(?=-(?:win|mac|portable|app)\b|\.(?:msi|exe|dmg)\b|-setup\.exe$)/i;
    const removed = [];
    const kept = [];

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const entryNames = new Set(entries.map((e) => e.name));
      const maxCompletedVerByKind = new Map();
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (
          name.endsWith(".part") ||
          name.endsWith(".part.meta.json") ||
          name.endsWith(".part.merge") ||
          /\.part\.seg\d+$/.test(name) ||
          name.endsWith(".verified.json")
        ) {
          continue;
        }
        if (!installerRe.test(name)) continue;
        const vm = name.match(versionRe);
        if (!vm || !vm[1]) continue;
        const ver = vm[1];
        const kindKey = name.slice(vm[0].length).toLowerCase();
        const prevMax = maxCompletedVerByKind.get(kindKey);
        if (!prevMax || compareSemver(ver, prevMax) > 0) {
          maxCompletedVerByKind.set(kindKey, ver);
        }
      }

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        let isPart = false;
        let isMeta = false;
        let isVerifiedSidecar = false;
        let baseName = name;
        if (name.endsWith(".part.meta.json")) {
          isMeta = true;
          baseName = name.slice(0, -".part.meta.json".length);
        } else if (name.endsWith(".part")) {
          isPart = true;
          baseName = name.slice(0, -".part".length);
        } else if (name.endsWith(".part.merge")) {
          isPart = true;
          baseName = name.slice(0, -".part.merge".length);
        } else if (/\.part\.seg\d+$/.test(name)) {
          isPart = true;
          baseName = name.replace(/\.part\.seg\d+$/, "");
        } else if (name.endsWith(".verified.json")) {
          isVerifiedSidecar = true;
          baseName = name.slice(0, -".verified.json".length);
        }
        if (!installerRe.test(baseName)) continue;

        const fullPath = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const ageMs = nowMs - stat.mtimeMs;
        const vm = baseName.match(versionRe);
        const fileVer = vm ? vm[1] : "";
        const kindKey = vm ? baseName.slice(vm[0].length).toLowerCase() : "";
        const newestCompletedVer = kindKey ? maxCompletedVerByKind.get(kindKey) || "" : "";
        const isOutdatedVersion = Boolean(fileVer && compareSemver(fileVer, this.appVersion) <= 0);
        const isSupersededCompleted = Boolean(
          !isPart &&
            !isMeta &&
            fileVer &&
            newestCompletedVer &&
            compareSemver(fileVer, newestCompletedVer) < 0
        );
        const isExpired = ageMs > maxAgeMs;
        const hasPartArtifacts =
          isMeta &&
          (entryNames.has(`${baseName}.part`) ||
            entryNames.has(`${baseName}.part.merge`) ||
            Array.from(entryNames).some((n) => n.startsWith(`${baseName}.part.seg`)));
        const isOrphanMeta = isMeta && !hasPartArtifacts;
        const isOrphanVerified = isVerifiedSidecar && !entryNames.has(baseName);
        const isFinishedUnversionedOrWrongDir =
          !isPart &&
          !isMeta &&
          !isVerifiedSidecar &&
          (!fileVer && path.resolve(dir) !== path.resolve(this.downloadsDir));

        if (
          isOutdatedVersion ||
          isSupersededCompleted ||
          isExpired ||
          isOrphanMeta ||
          isOrphanVerified ||
          isFinishedUnversionedOrWrongDir
        ) {
          try {
            fs.rmSync(fullPath, { force: true });
            removed.push(fullPath);
          } catch {
            // ignore locked file cleanup error
          }
        } else {
          kept.push(fullPath);
        }
      }
    }
    return { removed, kept };
  }

  hasBundledCuaDriver() {
    if (typeof this._cachedHasBundledCuaDriver === "boolean") {
      return this._cachedHasBundledCuaDriver;
    }
    if (!this.binDir) {
      this._cachedHasBundledCuaDriver = false;
      return false;
    }
    const exe = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
    this._cachedHasBundledCuaDriver = fs.existsSync(path.join(this.binDir, exe));
    return this._cachedHasBundledCuaDriver;
  }

  readBundledBaseVersion() {
    if (typeof this._cachedBundledBaseVersion === "string") {
      return this._cachedBundledBaseVersion;
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.getBundledAppDir(), "package.json"), "utf8"));
      this._cachedBundledBaseVersion = String(pkg?.version || "").trim();
      return this._cachedBundledBaseVersion;
    } catch {
      this._cachedBundledBaseVersion = "";
      return "";
    }
  }

  async fetchBufferWithRetry(url, { accept = "*/*", timeoutMs = 15000, onRetry, signal = null } = {}) {
    const delays = Array.isArray(this.hotRetryDelaysMs) ? this.hotRetryDelaysMs : [600, 1200, 2000];
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
      }
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort(signal?.reason || new Error("Request aborted"));
      if (signal) {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ctrl.abort(new Error("Request timeout")), timeoutMs);
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: ctrl.signal,
          headers: { Accept: accept, "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (res.status === 404) {
          return { ok: false, status: 404, buffer: null };
        }
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          return { ok: true, status: res.status, buffer: buf };
        }
        const err = new Error(`HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          return { ok: false, status: res.status, buffer: null, error: err };
        }
        lastErr = err;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
      } finally {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onParentAbort);
        }
      }
      if (attempt < delays.length) {
        if (typeof onRetry === "function") onRetry(attempt + 1, lastErr);
        await new Promise((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          let sleepTimer = null;
          const onAbortSleep = () => {
            if (sleepTimer) clearTimeout(sleepTimer);
            resolve();
          };
          if (signal) {
            signal.addEventListener("abort", onAbortSleep, { once: true });
          }
          sleepTimer = setTimeout(() => {
            if (signal) signal.removeEventListener("abort", onAbortSleep);
            resolve();
          }, delays[attempt]);
        });
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
        }
      }
    }
    throw lastErr || new Error("Network error");
  }

  async prepareFullUpdateIfCompatible({ silent = false, force = false, forceFull = false } = {}) {
    if (!this.isBundled || this.mode === "dev") {
      return { mode: "skipped", reason: "dev_mode" };
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    if (policy === "disabled" && !force) {
      return { mode: "skipped", reason: "updates_disabled" };
    }
    if (silent && !force) {
      if (policy !== "auto_hot_notify_restart" || this.settings.autoUpdate === false) {
        return { mode: "skipped", reason: "auto_update_disabled" };
      }
      if (this.hasLocalCodeChanges()) {
        return { mode: "skipped", reason: "local_code_modified" };
      }
      if (this.isDownloadActive()) {
        return { mode: "skipped", reason: "download_in_progress" };
      }
    }
    if (this.isDownloadActive()) {
      const prep = await this.downloadAndPrepareUpdate({ force, forceFull });
      if (prep?.cancelled) {
        return { mode: "cancelled", prep };
      }
      return { mode: prep?.updateMode || "full", prep };
    }
    if (!this.updateInfo.hasUpdate || !this.updateInfo.latestVersion) {
      await this.checkForUpdates({ silent, force });
    }
    if (!this.updateInfo.hasUpdate || this.updateInfo.killSwitch) {
      return { mode: "none" };
    }
    if (silent && !force) {
      if (this.updateInfo.rolloutAllowed === false) {
        return { mode: "skipped", reason: this.updateInfo.rolloutReason || "outside_rollout_cohort" };
      }
      const circuit = isUpdateBlockedByCircuit(this.dataDir, this.updateInfo.latestVersion);
      if (circuit.blocked) {
        return { mode: "skipped", reason: circuit.reason || "circuit_blocked" };
      }
      if (this.isDownloadActive()) {
        return { mode: "skipped", reason: "download_in_progress" };
      }
    }
    try {
      const prep = await this.downloadAndPrepareUpdate({ force, forceFull });
      if (prep?.cancelled) {
        return { mode: "cancelled", prep };
      }
      return { mode: prep?.updateMode || "full", prep };
    } catch (err) {
      if (silent && !force && this.updateInfo.latestVersion) {
        recordUpdateApplyFailure(
          this.dataDir,
          this.updateInfo.latestVersion,
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    }
  }

  async _finalizePreparedArchive({
    useHotDelta = false,
    activeUpdateMode = "full",
    ext = "",
    destPath = "",
    verifiedPath = "",
    rawUrl = "",
    bytes = 0,
    actualSha = "",
    knownTotal = 0,
    reused = false,
    attempts = 0,
    sessionAbortCtrl = null,
    isSessionActive = () => true,
    updateSessionInfo = () => false,
  }) {
    let stagedAppBundlePath = "";
    let stagedWinDirPath = "";
    let stagedExePath = "";
    let stagedAppDirPath = "";
    try {
      fs.writeFileSync(
        verifiedPath,
        JSON.stringify({
          version: this.updateInfo.latestVersion || "",
          url: rawUrl,
          bytes,
          sha256: actualSha,
          expectedShaVerified: true,
          verifiedAt: new Date().toISOString(),
        }),
        "utf8"
      );
    } catch {}
    if (useHotDelta && ext === ".zip" && this.enableAppDeltaPrestage) {
      stagedAppDirPath = await this.ensureAppDeltaPrestaged({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      if (!isSessionActive()) {
        safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion || ""));
        return { ok: false, cancelled: true };
      }
    } else if (this.enableMacPrestage && ext === ".zip") {
      stagedAppBundlePath = await this.ensureMacPrestagedApp({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      if (!isSessionActive()) {
        safeRemoveDirSync(this.macUpdateStageDir);
        return { ok: false, cancelled: true };
      }
    } else if (this.enableWinPrestage && ext === ".zip") {
      const winStaged = await this.ensureWinPrestagedDir({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      stagedWinDirPath = winStaged.stagedRoot || "";
      stagedExePath = winStaged.stagedExePath || "";
      if (!isSessionActive()) {
        safeRemoveDirSync(this.resolveWinFullStageDir(this.updateInfo.latestVersion || ""));
        return { ok: false, cancelled: true };
      }
    }
    const readyAt = this.updateInfo.readySinceAt || new Date().toISOString();
    const effectiveTotal = knownTotal > 0 ? knownTotal : bytes;
    if (
      !updateSessionInfo({
        updateMode: activeUpdateMode,
        updateType: activeUpdateMode === "hot" ? "hot" : "full",
        expectedBytes: effectiveTotal,
        readyToApply: true,
        readySinceAt: readyAt,
        stagedInstallerPath: destPath,
        stagedAppBundlePath,
        stagedWinDirPath,
        stagedExePath,
        stagedAppDirPath,
        verifiedSha256: actualSha,
        downloading: false,
        verifying: false,
        retrying: false,
        downloadProgress: 100,
        downloadedBytes: bytes,
        totalBytes: effectiveTotal,
        hotFallbackRecommended: false,
        downloadSpeedBytesPerSec: 0,
        downloadEtaSeconds: 0,
        downloadError: null,
        error: "",
      })
    ) {
      return { ok: false, cancelled: true };
    }
    this.saveCachedUpdateState();
    this.emitState();
    return {
      ok: true,
      updateMode: activeUpdateMode,
      installerPath: destPath,
      stagedAppBundlePath,
      stagedWinDirPath,
      stagedExePath,
      stagedAppDirPath,
      ext,
      ...(reused ? { reused: true } : {}),
      bytes,
      sha256: actualSha,
      ...(attempts ? { attempts } : {}),
    };
  }

  retryUpdateDownload({ forceFull = false, rotateSource = true } = {}) {
    return this.downloadAndPrepareUpdate({ force: true, forceFull, rotateSource });
  }

  downloadAndPrepareUpdate({ force = false, forceFull = false, rotateSource = false } = {}) {
    this.recoverStuckVerifyingIfExpired();
    if (this._downloadInFlight) {
      return this._downloadInFlight;
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    if (policy === "disabled" && !force) {
      return Promise.reject(new Error("当前更新策略已设为 disabled，已禁止下载更新包"));
    }
    if (this.updateInfo.downloading || this.updateInfo.verifying) {
      return Promise.reject(new Error("更新包正在下载或校验中，请稍候"));
    }

    this._downloadSessionSeq = (this._downloadSessionSeq || 0) + 1;
    const sessionId = this._downloadSessionSeq;
    const sessionAbortCtrl = new AbortController();
    const prevSettled = this._downloadSettledPromise;
    this._downloadSessionId = sessionId;
    this._downloadAbortController = sessionAbortCtrl;

    let run = null;
    let settled = null;
    run = this._runDownloadAndPrepareUpdate({
      force,
      forceFull,
      rotateSource,
      sessionId,
      sessionAbortCtrl,
      prevSettled,
    }).finally(() => {
      if (this._downloadSessionId === sessionId) {
        this._downloadSessionId = 0;
        this._verifyingStartedAt = 0;
      }
      if (this._downloadInFlight === run) {
        this._downloadInFlight = null;
      }
      if (this._downloadAbortController === sessionAbortCtrl) {
        this._downloadAbortController = null;
      }
      if (this._downloadSettledPromise === settled) {
        this._downloadSettledPromise = null;
      }
    });
    settled = run.catch(() => {});
    this._downloadInFlight = run;
    this._downloadSettledPromise = settled;
    return run;
  }

  async _runDownloadAndPrepareUpdate({
    force = false,
    forceFull = false,
    rotateSource = false,
    sessionId = 0,
    sessionAbortCtrl = new AbortController(),
    prevSettled = null,
  } = {}) {
    // Capture the source that failed in the previous run before any status reset below clears
    // downloadError/downloadSource, so rotateSource always moves past the real failed source.
    const lastFailedSource = String(
      this.updateInfo?.downloadError?.source || this.updateInfo?.downloadSource || ""
    ).trim();
    const isSessionActive = () =>
      !this.disposed &&
      sessionId > 0 &&
      this._downloadSessionId === sessionId &&
      !sessionAbortCtrl.signal.aborted;

    const sanitizeDownloadError = (serialized) =>
      sanitizeDownloadErrorUrl(serialized, (candidateUrl) => this.isTrustedUpdateDownloadUrl(candidateUrl));

    const updateSessionInfo = (patch) => {
      if (!isSessionActive()) return false;
      if (patch && Object.prototype.hasOwnProperty.call(patch, "verifying")) {
        this._verifyingStartedAt = patch.verifying ? Date.now() : 0;
      }
      this.updateInfo = { ...this.updateInfo, ...patch };
      return true;
    };

    const runWithVerifyingWatchdog = async (workFn) => {
      const verifyCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => {
        if (!verifyCtrl.signal.aborted) {
          try {
            verifyCtrl.abort(sessionAbortCtrl.signal.reason || new Error("UPDATE_DOWNLOAD_CANCELLED"));
          } catch {}
        }
      };
      if (sessionAbortCtrl.signal.aborted) {
        onParentAbort();
      } else {
        sessionAbortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });
      }
      let timer = null;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (!verifyCtrl.signal.aborted) {
            try {
              verifyCtrl.abort(new Error("UPDATE_VERIFY_TIMEOUT"));
            } catch {}
          }
          reject(new Error(`更新校验与预检超时 (${Math.round(this.verifyingTimeoutMs / 1000)}s)，已自动重置状态`));
        }, this.verifyingTimeoutMs);
        timer.unref?.();
      });
      try {
        return await Promise.race([Promise.resolve().then(() => workFn(verifyCtrl)), timeoutPromise]);
      } catch (err) {
        if (timedOut) {
          throw new Error(`更新校验与预检超时 (${Math.round(this.verifyingTimeoutMs / 1000)}s)，已自动重置状态`);
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        sessionAbortCtrl.signal.removeEventListener("abort", onParentAbort);
      }
    };

    const sleepAbortable = (ms) =>
      new Promise((resolve) => {
        if (!isSessionActive()) {
          resolve();
          return;
        }
        let sleepTimer = null;
        const onAbort = () => {
          if (sleepTimer) clearTimeout(sleepTimer);
          resolve();
        };
        sessionAbortCtrl.signal.addEventListener("abort", onAbort, { once: true });
        sleepTimer = setTimeout(() => {
          sessionAbortCtrl.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
      });

    if (prevSettled) {
      await prevSettled.catch(() => {});
    }
    if (!isSessionActive()) {
      return { ok: false, cancelled: true };
    }

    if (!this.updateInfo.downloadUrl) {
      await this.checkForUpdates({ silent: false, force, _downloadSessionId: sessionId });
    }
    if (!isSessionActive()) {
      return { ok: false, cancelled: true };
    }
    if (this.updateInfo.killSwitch) {
      throw new Error("远程更新通道已临时暂停（killSwitch）");
    }
    const useHotDelta = Boolean(!forceFull && this.updateInfo.updateMode === "hot" && this.updateInfo.appDeltaUrl);
    const activeUpdateMode = useHotDelta ? "hot" : "full";
    const rawUrl = String((useHotDelta ? this.updateInfo.appDeltaUrl : this.updateInfo.downloadUrl) || "").trim();
    const trustedHostRe = this.getTrustedReleaseHostRegex();
    if (!rawUrl || !this.isTrustedUpdateDownloadUrl(rawUrl)) {
      throw new Error("未获取到直连安装包地址，请在浏览器打开下载页");
    }
    const parsed = new URL(rawUrl);
    const baseName =
      path.basename(parsed.pathname) || `LocalMCP-${this.updateInfo.latestVersion || "latest"}-win-x64-portable.zip`;
    const ext = path.extname(baseName).toLowerCase();
    if (![".exe", ".dmg", ".zip", ".msi"].includes(ext)) {
      throw new Error("当前更新链接为网页地址，请在浏览器打开下载");
    }
    if (process.platform === "darwin") {
      if (process.arch !== "arm64") {
        throw new Error("当前 macOS 架构不支持自动更新，请前往下载页手动获取对应版本");
      }
      if (ext !== ".zip" && ext !== ".dmg") {
        throw new Error("macOS 更新包格式不匹配，已拒绝下载");
      }
    } else if (process.platform === "win32") {
      if (this.mode === "portable" && ext !== ".zip") {
        throw new Error("便携版仅支持 portable ZIP 更新包，已拒绝下载安装版");
      }
    }

    fs.mkdirSync(this.downloadsDir, { recursive: true });
    const destPath = path.join(this.downloadsDir, baseName);
    const partPath = `${destPath}.part`;
    const metaPath = `${destPath}.part.meta.json`;
    const verifiedPath = `${destPath}.verified.json`;

    const readPartMeta = () => {
      try {
        if (!fs.existsSync(metaPath)) return null;
        return JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        return null;
      }
    };
    const writePartMeta = (meta) => {
      try {
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
      } catch {
        // ignore metadata write errors
      }
    };
    const parseContentRangeTotal = (headerVal) => {
      const m = String(headerVal || "").match(/\/(\d+)\s*$/);
      if (!m) return 0;
      const n = Number(m[1]);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    if (this.updateInfo.expectedSha256) {
      updateSessionInfo({ expectedSha256: "" });
    }

    try {
      if (fs.existsSync(destPath)) {
        let destSize = 0;
        try {
          destSize = fs.statSync(destPath).size;
        } catch {
          destSize = 0;
        }
        let knownTotal =
          this.updateInfo.updateMode === "full" && Number(this.updateInfo.expectedBytes) > 0
            ? Number(this.updateInfo.expectedBytes)
            : 0;
        if (!knownTotal) {
          const meta = readPartMeta();
          if (meta && meta.url === rawUrl && Number(meta.totalBytes) > 0) {
            knownTotal = Number(meta.totalBytes);
          }
        }
        if (!knownTotal && destSize > 0) {
          knownTotal = await this.fetchContentLengthHead(rawUrl, 3500, sessionAbortCtrl.signal);
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
        }
        if (destSize > 0 && knownTotal > 0 && destSize === knownTotal) {
          if (
            !updateSessionInfo({
              downloading: false,
              verifying: true,
              retrying: false,
              hotFallbackRecommended: false,
              error: "",
              downloadError: null,
            })
          ) {
            return { ok: false, cancelled: true };
          }
          this.emitState();
          const reusedResult = await runWithVerifyingWatchdog(async (verifyCtrl) => {
            const expectedSha = await this.resolveExpectedSha256(
              baseName,
              this.updateInfo,
              verifyCtrl.signal
            );
            if (!isSessionActive()) {
              return { ok: false, cancelled: true };
            }
            const actualSha = await this.computeFileSha256(destPath);
            if (!isSessionActive()) {
              return { ok: false, cancelled: true };
            }
            if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
              fs.rmSync(destPath, { force: true });
              fs.rmSync(verifiedPath, { force: true });
              fs.rmSync(partPath, { force: true });
              fs.rmSync(metaPath, { force: true });
              if (updateSessionInfo({ verifying: false })) {
                this.emitState();
              }
              throw new Error("未能获取官方 SHA-256 校验摘要，已拒绝复用未校验安装包");
            }
            if (actualSha !== expectedSha) {
              fs.rmSync(destPath, { force: true });
              fs.rmSync(verifiedPath, { force: true });
              fs.rmSync(partPath, { force: true });
              fs.rmSync(metaPath, { force: true });
              if (updateSessionInfo({ verifying: false })) {
                this.emitState();
              }
              return null;
            }
            fs.rmSync(partPath, { force: true });
            fs.rmSync(metaPath, { force: true });
            return await this._finalizePreparedArchive({
              useHotDelta,
              activeUpdateMode,
              ext,
              destPath,
              verifiedPath,
              rawUrl,
              bytes: destSize,
              actualSha,
              knownTotal,
              reused: true,
              sessionAbortCtrl: verifyCtrl,
              isSessionActive,
              updateSessionInfo,
            });
          });
          if (reusedResult) {
            return reusedResult;
          }
        }
      }

      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }

      const initialMeta = readPartMeta();
      const initialMetaMatches = !initialMeta?.url || initialMeta.url === rawUrl;
      let initialPartSize = 0;
      if (initialMetaMatches) {
        if (initialMeta?.mode === "segmented" && Array.isArray(initialMeta.segments)) {
          for (let i = 0; i < initialMeta.segments.length; i += 1) {
            const segPath = `${partPath}.seg${i}`;
            try {
              if (fs.existsSync(segPath)) initialPartSize += fs.statSync(segPath).size;
            } catch {}
          }
        } else if (fs.existsSync(partPath)) {
          initialPartSize = fs.statSync(partPath).size;
        }
      }
      const initialTotal =
        (initialMetaMatches ? Number(initialMeta?.totalBytes) : 0) ||
        (this.updateInfo.updateMode === "full" ? Number(this.updateInfo.expectedBytes) || 0 : 0);
      const initialPct =
        initialTotal > 0 && initialPartSize > 0
          ? Math.min(99, Math.floor((initialPartSize / initialTotal) * 100))
          : 0;

      if (
        !updateSessionInfo({
          updateMode: activeUpdateMode,
          expectedBytes: initialTotal,
          downloading: true,
          retrying: false,
          verifying: false,
          downloadProgress: initialPct,
          downloadedBytes: initialPartSize,
          totalBytes: initialTotal,
          hotFallbackRecommended: false,
          error: "",
          downloadError: null,
          downloadSpeedBytesPerSec: 0,
          downloadEtaSeconds: 0,
          downloadSource: "",
          downloadTriedSources: [],
          lastSourceSwitchReason: "",
          downloadAttempt: 0,
          downloadRetryAttempt: 0,
          downloadMode: "",
        })
      ) {
        return { ok: false, cancelled: true };
      }
      this.emitState();

      const stallTimeoutMs = this.downloadStallTimeoutMs || 60000;
      const rawCandidates = this.getReleaseDownloadCandidates(rawUrl, { includeManifestMirrors: true });
      let downloadCandidates = rawCandidates;
      let knownTotal = initialTotal;

      if (rawCandidates.length >= 2) {
        try {
          const ranked = await rankReleaseDownloadCandidates(rawCandidates, {
            signal: sessionAbortCtrl.signal,
            timeoutMs: this.downloadRaceTimeoutMs,
            graceMs: this.downloadRaceGraceMs,
            userAgent: `LocalMCP/${this.appVersion}`,
          });
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
          if (Array.isArray(ranked.urls) && ranked.urls.length > 0) {
            downloadCandidates = ranked.urls;
          }
          const healthyProbe = (ranked.probes || []).find((p) => p.ok && p.contentLength > 0);
          if (!knownTotal && healthyProbe) {
            knownTotal = healthyProbe.contentLength;
          }
          const probeSummary = (ranked.probes || [])
            .map((p) => `${p.url} (${p.ok ? `${p.latencyMs}ms` : p.status ? `HTTP ${p.status}` : "err"})`)
            .join(", ");
          if (probeSummary) {
            this.writeAppLog("info", `Ranked update download sources: ${probeSummary}`);
          }
        } catch {
          // Fall back to default candidate ordering if racing fails
        }
      }

      if (rotateSource && lastFailedSource && downloadCandidates.length > 1) {
        let lastIdx = downloadCandidates.indexOf(lastFailedSource);
        if (lastIdx < 0) lastIdx = 0;
        downloadCandidates = [
          ...downloadCandidates.slice(lastIdx + 1),
          ...downloadCandidates.slice(0, lastIdx + 1),
        ];
      }

      const expectedSha = await this.resolveExpectedSha256(baseName, this.updateInfo, sessionAbortCtrl.signal);
      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      if (expectedSha) {
        updateSessionInfo({ expectedSha256: expectedSha });
      }

      let moduleResult;
      try {
        moduleResult = await downloadUpdatePackage({
          destPath,
          partPath,
          metaPath,
          verifiedPath,
          rawUrl,
          candidates: downloadCandidates,
          expectedSha256: expectedSha,
          expectedTotalBytes: knownTotal,
          isTrustedUrl: (candidateUrl) => this.isTrustedUpdateDownloadUrl(candidateUrl),
          rangeThresholdBytes: this.getUpdateDownloadRangeThresholdBytes(),
          concurrency: this.getUpdateDownloadConcurrency(),
          maxConcurrency: MAX_DOWNLOAD_CONCURRENCY,
          stallTimeoutMs,
          maxDurationMs: this.getUpdateDownloadMaxDurationMs(),
          retryBaseDelayMs: this.downloadRetryBaseDelayMs,
          retryMaxDelayMs: this.downloadRetryMaxDelayMs,
          retryJitterRatio: this.downloadRetryJitterRatio,
          retryDelaysMs: Array.isArray(this.downloadRetryDelaysMs) ? this.downloadRetryDelaysMs : null,
          random: typeof this.downloadRandom === "function" ? this.downloadRandom : Math.random,
          bandwidthLimitBytesPerSec: this.getUpdateDownloadBandwidthLimitBytesPerSec(),
          minSpeedBytesPerSec: Number(this.downloadMinSpeedBytesPerSec || 0),
          lowSpeedWarmupMs: Number(this.downloadLowSpeedWarmupMs || 0),
          lowSpeedWindowMs: Number(this.downloadLowSpeedWindowMs || 8000),
          fetchImpl: fetch,
          signal: sessionAbortCtrl.signal,
          userAgent: `LocalMCP/${this.appVersion}`,
          segmentRetryLimit: this.downloadSegmentRetryLimit,
          probeTimeoutMs: this.downloadProbeTimeoutMs || null,
          log: (level, msg) => this.writeAppLog(level, msg),
          verifyFile: async ({ filePath: verifyPath, bytes: verifyBytes }) => {
            if (!isSessionActive()) throw new Error("UPDATE_DOWNLOAD_CANCELLED");
            const actualSha = await this.computeFileSha256(verifyPath);
            if (!isSessionActive()) throw new Error("UPDATE_DOWNLOAD_CANCELLED");
            if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
              return {
                ok: false,
                code: "CHECKSUM_UNAVAILABLE",
                message: "未能获取官方 SHA-256 校验摘要，已拒绝应用未校验安装包",
                switchSource: false,
                fatal: true,
              };
            }
            if (actualSha !== expectedSha) {
              return {
                ok: false,
                code: "CHECKSUM_MISMATCH",
                message: `安装包 SHA-256 校验失败 (expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`,
                sha256: actualSha,
                switchSource: true,
              };
            }
            return { ok: true, sha256: actualSha, bytes: verifyBytes };
          },
          onProgress: (patch) => {
            if (!isSessionActive()) return;
            const next = { ...patch };
            if (Number(next.totalBytes) > 0) next.expectedBytes = Number(next.totalBytes);
            if (updateSessionInfo(next)) {
              this.emitState();
            }
          },
        });
      } catch (dlErr) {
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
        const serialized = serializeDownloadError(dlErr, {
          url: rawUrl,
          source: this.updateInfo.downloadSource || rawUrl,
          attempt: this.updateInfo.downloadAttempt || 0,
          lastSourceSwitchReason: this.updateInfo.lastSourceSwitchReason || "",
        });
        dlErr.downloadError = sanitizeDownloadError(serialized);
        throw dlErr;
      }

      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      const finalSize = Number(moduleResult.bytes) || 0;
      const actualSha = String(moduleResult.sha256 || "").toLowerCase();
      knownTotal = finalSize;
      const finalized = await runWithVerifyingWatchdog(async (verifyCtrl) => {
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
        return await this._finalizePreparedArchive({
          useHotDelta,
          activeUpdateMode,
          ext,
          destPath,
          verifiedPath,
          rawUrl,
          bytes: finalSize,
          actualSha,
          knownTotal: finalSize,
          attempts: moduleResult.attempts || 0,
          sessionAbortCtrl: verifyCtrl,
          isSessionActive,
          updateSessionInfo,
        });
      });
      if (finalized && typeof finalized === "object") {
        finalized.currentSource = moduleResult.currentSource || "";
        finalized.triedSources = moduleResult.triedSources || [];
        finalized.downloadMode = moduleResult.mode || "";
      }
      return finalized;
    } catch (err) {
      if (!isSessionActive()) {
        safeRemoveDirSync(this.macUpdateStageDir);
        if (this.updateInfo?.latestVersion) {
          safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion));
        }
        return { ok: false, cancelled: true };
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.writeAppLog("error", `Update prepare/verify failed: ${msg}`);
      if (fs.existsSync(verifiedPath)) {
        fs.rmSync(verifiedPath, { force: true });
      }
      safeRemoveDirSync(this.macUpdateStageDir);
      if (this.updateInfo?.latestVersion) {
        safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion));
      }
      const fullDlUrl = String(this.updateInfo.downloadUrl || "").trim();
      const canFallbackToFull = Boolean(
        useHotDelta &&
          fullDlUrl &&
          fullDlUrl !== this.updateInfo.releasePage &&
          trustedHostRe.test(fullDlUrl)
      );
      const serializedDownloadError = sanitizeDownloadError(
        err && err.downloadError
          ? err.downloadError
          : serializeDownloadError(err, {
              url: rawUrl,
              source: this.updateInfo.downloadSource || rawUrl,
              attempt: this.updateInfo.downloadAttempt || 0,
              lastSourceSwitchReason: this.updateInfo.lastSourceSwitchReason || "",
            })
      );
      if (
        updateSessionInfo({
          readyToApply: false,
          readySinceAt: "",
          stagedAppBundlePath: "",
          stagedWinDirPath: "",
          stagedExePath: "",
          stagedAppDirPath: "",
          downloading: false,
          verifying: false,
          retrying: false,
          hotFallbackRecommended: canFallbackToFull,
          downloadSpeedBytesPerSec: 0,
          downloadEtaSeconds: 0,
          downloadError: serializedDownloadError,
          error: `下载或预检失败: ${msg}`,
        })
      ) {
        this.saveCachedUpdateState();
        this.emitState();
      }
      throw err;
    }
  }

  appendBoundedLog(filePath, text, maxBytes = 5 * 1024 * 1024) {
    try {
      const incoming = Buffer.byteLength(text, "utf8");
      if (!this._trackedLogSizes) this._trackedLogSizes = new Map();
      let rec = this._trackedLogSizes.get(filePath);
      if (!rec || rec.writesSinceStat >= 32 || rec.size + incoming > maxBytes - 65536) {
        let size = 0;
        try {
          size = fs.statSync(filePath).size;
        } catch {
          size = 0;
        }
        rec = { size, writesSinceStat: 0 };
      }
      if (rec.size > 0 && rec.size + incoming > maxBytes) {
        const backupPath = `${filePath}.1`;
        try {
          fs.rmSync(backupPath, { force: true });
        } catch {}
        try {
          fs.renameSync(filePath, backupPath);
        } catch {
          fs.writeFileSync(filePath, "", "utf8");
        }
        rec.size = 0;
        rec.writesSinceStat = 0;
      }
      fs.appendFileSync(filePath, text, "utf8");
      rec.size += incoming;
      rec.writesSinceStat += 1;
      this._trackedLogSizes.set(filePath, rec);
    } catch {}
  }

  writeAppLog(level, message) {
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}\n`;
    this.appendBoundedLog(this.mainLogPath, line);
  }

  resolveNodeBinary() {
    const startupCfgPath = path.join(this.artifactDir, "startup-config.json");
    try {
      if (fs.existsSync(startupCfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(startupCfgPath, "utf8"));
        if (cfg.NodePath && fs.existsSync(cfg.NodePath)) {
          return cfg.NodePath;
        }
      }
    } catch {}

    const candidates =
      process.platform === "win32"
        ? [
            path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
            process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, "node.exe") : "",
            process.env.FNM_MULTISHELL_PATH ? path.join(process.env.FNM_MULTISHELL_PATH, "node.exe") : "",
            process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin", "node.exe") : "",
          ]
        : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

    for (const item of candidates) {
      if (item && fs.existsSync(item)) return item;
    }
    return process.platform === "win32" ? "node.exe" : "node";
  }

  resolveSshBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `ssh${ext}`) : "",
      path.join(this.rootDir, "bin", `ssh${ext}`),
      process.platform === "win32" ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "ssh.exe" : "ssh";
  }

  resolveCloudflaredBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `cloudflared${ext}`) : "",
      path.join(this.rootDir, "bin", `cloudflared${ext}`),
      path.join(this.rootDir, ".bin", `cloudflared${ext}`),
      process.platform === "darwin" ? "/opt/homebrew/bin/cloudflared" : "",
      process.platform === "darwin" ? "/usr/local/bin/cloudflared" : "",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  }

  readInitialSeedFromDotEnv() {
    try {
      if (!fs.existsSync(this.baseEnvPath)) return {};
      return dotenv.parse(fs.readFileSync(this.baseEnvPath, "utf8"));
    } catch {
      return {};
    }
  }

  detectSystemDrives({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._cachedSystemDrives && now - this._cachedSystemDrivesAt < 180_000) {
      return [...this._cachedSystemDrives];
    }
    const found = [];
    if (process.platform === "win32") {
      for (let code = 67; code <= 90; code += 1) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(drive)) found.push(drive);
        } catch {}
      }
    } else if (process.platform === "darwin") {
      found.push("/");
      try {
        if (fs.existsSync("/Volumes")) {
          for (const entry of fs.readdirSync("/Volumes", { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")) {
              found.push(path.join("/Volumes", entry.name));
            }
          }
        }
      } catch {}
    } else {
      found.push(os.homedir());
      for (const mountParent of ["/mnt", "/media"]) {
        try {
          if (fs.existsSync(mountParent)) {
            for (const entry of fs.readdirSync(mountParent, { withFileTypes: true })) {
              if (entry.isDirectory() && !entry.name.startsWith(".")) {
                found.push(path.join(mountParent, entry.name));
              }
            }
          }
        } catch {}
      }
    }
    const result = found.length > 0 ? Array.from(new Set(found)) : [os.homedir()];
    this._cachedSystemDrives = result;
    this._cachedSystemDrivesAt = now;
    return [...result];
  }

  loadSettings() {
    const seed = this.readInitialSeedFromDotEnv();
    const seedRoots = String(seed.LOCAL_CONTROL_ROOTS || "")
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter((s) => s && fs.existsSync(s));
    const detectedDrives = this.detectSystemDrives();
    const defaultManualRoots = seedRoots.length > 0 ? seedRoots : [os.homedir()];

    let seedCfHost = "";
    try {
      if (seed.PUBLIC_MCP_URL) seedCfHost = new URL(seed.PUBLIC_MCP_URL).host;
    } catch {}

    const suggestedCfPrefix = this.getDefaultCfAuthPrefix();
    this._suggestedCfPrefix = suggestedCfPrefix;

    const defaults = {
      connectionMode: seed.CONNECTION_MODE === "local" ? "local" : "tunnel",
      primarySkillDir: seed.PRIMARY_SKILL_DIR || "",
      guideSourceMode: "auto",
      guideSourceFile: "",
      theme: "auto",
      language: "auto",
      defaultShell: normalizeDefaultShell(seed.DEFAULT_SHELL || "auto"),
      liteUiMode: "auto",
      tunnelProvider: "auto",
      preferredLocalPort: null,
      deviceName: String(seed.MCP_SERVER_NAME || "").trim(),
      cfAuthHostname: seedCfHost,
      cfAuthPrefix: suggestedCfPrefix,
      cfAuthZoneName: "",
      cfAuthZoneId: "",
      cfAuthTunnelName: "mcp-local-control",
      frpServerAddr: "",
      frpServerPort: 7000,
      frpAuthToken: "",
      frpUser: "",
      frpProtocol: "tcp",
      frpTlsEnable: false,
      frpProxyType: "http",
      frpRemotePort: "",
      frpCustomDomain: "",
      frpSubdomain: "",
      frpPublicUrl: "",
      tailscaleEnabled: false,
      tailscaleHostname: "",
      tailscaleAuthKey: "",
      tailscaleLastFqdn: "",
      autoConnect: false,
      autoUpdate: true,
      updatePolicy: DEFAULT_UPDATE_POLICY,
      updateChannel: normalizeUpdateChannel("", this.appVersion),
      notifyAgentOnUpdate: true,
      updateMirrorUrls: [],
      updateDownloadConcurrency: DEFAULT_DOWNLOAD_CONCURRENCY,
      updateDownloadRangeThresholdBytes: DEFAULT_RANGE_THRESHOLD_BYTES,
      updateDownloadMaxDurationMs: DEFAULT_MAX_DOWNLOAD_DURATION_MS,
      updateDownloadBandwidthLimitBytesPerSec: 0,
      autoScanDrives: true,
      autoInjectMesh: true,
      enabledSkillPacks: [],
      disabledSkills: [],
      pinnedSkills: [],
      disabledSessionEngines: [],
      launchAtStartup: false,
      silentStartup: false,
      lightweightModeOnClose: true,
      allowLanAccess: true,
      rotateKeyEachSession: false,
      allowPublicShare: seed.ALLOW_PUBLIC_SHARE !== undefined ? seed.ALLOW_PUBLIC_SHARE === "1" : true,
      antigravityOfficialAcpOnly: seed.LOCALMCP_AGY_OFFICIAL_ACP_ONLY === "1",
      persistedSecretKey: seed.SECRET_KEY?.trim() || this.generateShortSecret(),
      launchCount: 0,
      everConnected: false,
      totalToolCalls: 0,
      communityPromptDismissed: false,
      communityPromptSnoozeUntil: 0,
      communityPromptSnoozedLaunch: 0,
      communityPromptSnoozedCalls: 0,
      onboardingDismissed: false,
      copySecurityAcked: false,
      trayLightweightNotified: false,
      windowMaximized: false,
      windowBounds: null,
      permissions: {
        ALLOW_WRITES: seed.ALLOW_WRITES !== undefined ? seed.ALLOW_WRITES === "1" : true,
        ALLOW_SHELL: seed.ALLOW_SHELL !== undefined ? seed.ALLOW_SHELL === "1" : true,
        ALLOW_SCREENSHOT: seed.ALLOW_SCREENSHOT !== undefined ? seed.ALLOW_SCREENSHOT === "1" : true,
        ALLOW_OPEN: seed.ALLOW_OPEN !== undefined ? seed.ALLOW_OPEN === "1" : true,
        ALLOW_GUI: seed.ALLOW_GUI !== undefined ? seed.ALLOW_GUI === "1" : true,
        ALLOW_APPLESCRIPT:
          seed.ALLOW_APPLESCRIPT !== undefined
            ? seed.ALLOW_APPLESCRIPT === "1"
            : process.platform === "darwin",
        ALLOW_AGENTS: seed.ALLOW_AGENTS !== undefined ? seed.ALLOW_AGENTS === "1" : true,
      },
      manualAllowedRoots: defaultManualRoots,
      allowedRoots: Array.from(new Set([...detectedDrives, ...seedRoots])),
    };

    const parseSettingsFile = (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid settings object");
      }
      return parsed;
    };

    let saved = null;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      saved = parseSettingsFile(this.settingsPath);
    } catch {
      try {
        if (fs.existsSync(this.settingsPath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          fs.copyFileSync(this.settingsPath, `${this.settingsPath}.corrupt-${stamp}`);
        }
      } catch {}
      try {
        saved = parseSettingsFile(bakPath);
        if (saved) {
          fs.writeFileSync(this.settingsPath, JSON.stringify(saved, null, 2), "utf8");
        }
      } catch {
        saved = null;
      }
    }

    try {
      if (saved) {
        const autoScanDrives = saved.autoScanDrives !== undefined ? Boolean(saved.autoScanDrives) : true;
        const savedValidRoots =
          Array.isArray(saved.allowedRoots) && saved.allowedRoots.length > 0
            ? saved.allowedRoots.filter((p) => p && fs.existsSync(p))
            : [];
        const savedManualRoots =
          Array.isArray(saved.manualAllowedRoots) && saved.manualAllowedRoots.length > 0
            ? saved.manualAllowedRoots.filter((p) => p && fs.existsSync(p))
            : savedValidRoots.filter((p) => !detectedDrives.includes(p));
        const manualAllowedRoots = savedManualRoots.length > 0 ? savedManualRoots : defaultManualRoots;
        const effectiveRoots = !autoScanDrives && Array.isArray(saved.allowedRoots) ? savedValidRoots : autoScanDrives
          ? Array.from(new Set([...detectedDrives, ...savedValidRoots]))
          : savedValidRoots.length > 0
          ? savedValidRoots
          : manualAllowedRoots;

        const loadedPolicy = normalizeUpdatePolicy(saved.updatePolicy, saved.autoUpdate);
        const loadedChannel = normalizeUpdateChannel(saved.updateChannel, this.appVersion);
        return {
          ...defaults,
          ...saved,
          defaultShell: normalizeDefaultShell(saved.defaultShell),
          liteUiMode: normalizeLiteUiMode(saved.liteUiMode),
          windowMaximized: Boolean(saved.windowMaximized),
          windowBounds: normalizeWindowBounds(saved.windowBounds),
          preferredLocalPort: normalizePreferredLocalPort(saved.preferredLocalPort),
          autoConnect: Boolean(saved.autoConnect),
          updatePolicy: loadedPolicy,
          updateChannel: loadedChannel,
          autoUpdate: isAutoUpdateEnabledForPolicy(loadedPolicy),
          notifyAgentOnUpdate: saved.notifyAgentOnUpdate !== false,
          updateMirrorUrls: normalizeUpdateMirrorUrls(saved.updateMirrorUrls),
          updateDownloadConcurrency: normalizeDownloadConcurrency(saved.updateDownloadConcurrency),
          updateDownloadRangeThresholdBytes: normalizeRangeThresholdBytes(saved.updateDownloadRangeThresholdBytes),
          updateDownloadMaxDurationMs: normalizeMaxDownloadDurationMs(saved.updateDownloadMaxDurationMs),
          updateDownloadBandwidthLimitBytesPerSec: normalizeBandwidthLimitBytesPerSec(
            saved.updateDownloadBandwidthLimitBytesPerSec
          ),
          autoScanDrives,
          autoInjectMesh: saved.autoInjectMesh !== false,
          enabledSkillPacks: Array.isArray(saved.enabledSkillPacks)
            ? Array.from(new Set(saved.enabledSkillPacks.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          disabledSkills: Array.isArray(saved.disabledSkills)
            ? Array.from(new Set(saved.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          pinnedSkills: Array.isArray(saved.pinnedSkills)
            ? Array.from(new Set(saved.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))).slice(0, 10)
            : [],
          disabledSessionEngines: Array.isArray(saved.disabledSessionEngines)
            ? Array.from(new Set(saved.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
            : [],
          manualAllowedRoots,
          permissions: {
            ...defaults.permissions,
            ...(saved.permissions && typeof saved.permissions === "object" ? saved.permissions : {}),
          },
          allowedRoots: effectiveRoots,
        };
      }
    } catch (err) {
      this.writeAppLog("error", `loadSettings normalization failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return defaults;
  }

  generateShortSecret() {
    return crypto.randomUUID();
  }

  readCachedDeviceIdSync() {
    try {
      const p = path.join(this.artifactDir, "device-id.json");
      if (!fs.existsSync(p)) return "";
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      return String(parsed?.deviceId || "").trim();
    } catch {
      return "";
    }
  }

  getDefaultTsfunnelHostname() {
    const devId = this._deviceId || this.readCachedDeviceIdSync();
    return buildDefaultTsfunnelHostname({ deviceId: devId, hostname: os.hostname() });
  }

  getEffectiveTsfunnelHostname() {
    const fallback = this.getDefaultTsfunnelHostname();
    const custom = String(this.settings?.tailscaleHostname || "").trim();
    return custom ? sanitizeHostnameLabel(custom, fallback) : fallback;
  }

  getTsfunnelEnv() {
    return this.tsfunnelBinOverride
      ? { ...process.env, LOCAL_MCP_TSFUNNEL_BIN: this.tsfunnelBinOverride }
      : process.env;
  }

  getTailscaleFunnelStatus() {
    const tsStatus = getTsfunnelStatus({
      binDir: this.binDir,
      dataDir: this.dataDir,
      homedir: this.homedir,
      stateDir: this.tsfunnelStateDir,
      env: this.getTsfunnelEnv(),
    });
    const fqdn = String(this.tailscaleState?.fqdn || this.settings?.tailscaleLastFqdn || "").trim();
    return {
      installed: Boolean(tsStatus.installed),
      binarySource: tsStatus.source || "",
      binaryPath: tsStatus.path || "",
      managedPath: tsStatus.managedPath || "",
      managedInstalled: Boolean(tsStatus.managedInstalled),
      sizeBytes: tsStatus.sizeBytes || 0,
      enabled: Boolean(this.settings?.tailscaleEnabled),
      authorized: Boolean(tsStatus.stateExists || this.settings?.tailscaleLastFqdn),
      stateExists: Boolean(tsStatus.stateExists),
      stateDir: tsStatus.stateDir,
      hostname: this.getEffectiveTsfunnelHostname(),
      defaultHostname: this.getDefaultTsfunnelHostname(),
      fqdn,
      publicOrigin: fqdn ? `https://${fqdn}` : "",
      tailscaleIPs: Array.isArray(this.tailscaleState?.tailscaleIPs)
        ? [...this.tailscaleState.tailscaleIPs]
        : [],
      downloading: Boolean(this.tailscaleDownloadState?.downloading),
      downloadProgress: Number(this.tailscaleDownloadState?.progress) || 0,
      downloadedBytes: Number(this.tailscaleDownloadState?.downloadedBytes) || 0,
      totalBytes: Number(this.tailscaleDownloadState?.totalBytes) || 0,
      downloadStage: this.tailscaleDownloadState?.stage || "",
      downloadMessage: this.tailscaleDownloadState?.message || "",
      downloadError: this.tailscaleDownloadState?.error || "",
      step: this.tailscaleState?.step || "idle",
      authUrl: this.tailscaleState?.authUrl || "",
      httpsAdminUrl: TSFUNNEL_ADMIN_URLS.dns,
      funnelAdminUrl: TSFUNNEL_ADMIN_URLS.funnel,
      machinesAdminUrl: TSFUNNEL_ADMIN_URLS.machines,
      errorCode: this.tailscaleState?.errorCode || "",
      errorMessage: this.tailscaleState?.errorMessage || "",
      probeAttempt: Number(this.tailscaleState?.probeAttempt) || 0,
      lastProbeAt: this.tailscaleState?.lastProbeAt || "",
      guidanceActive: Boolean(this.tailscaleState?.guidanceActive),
      coldStartNote: Boolean(this.tailscaleState?.coldStartNote),
    };
  }

  isTailscaleFunnelAutoReady() {
    const status = this.getTailscaleFunnelStatus();
    return Boolean(
      this.settings?.tailscaleEnabled &&
        status.installed &&
        (status.stateExists || String(this.settings?.tailscaleAuthKey || process.env.TS_AUTHKEY || "").trim())
    );
  }

  getDefaultDeviceName() {
    const rawHost = String(os.hostname() || "")
      .trim()
      .replace(/\.local$/i, "");
    const fallback = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    return rawHost ? `LocalMCP (${rawHost})` : `LocalMCP (${fallback})`;
  }

  getDefaultCfAuthPrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  suggestCloudflarePrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  readSettingsDiskStat() {
    try {
      if (!this.settingsPath || !fs.existsSync(this.settingsPath)) return { mtimeMs: 0, size: 0 };
      const st = fs.statSync(this.settingsPath);
      return { mtimeMs: st.mtimeMs || 0, size: st.size || 0 };
    } catch {
      return { mtimeMs: 0, size: 0 };
    }
  }

  syncSettingsFromDiskIfChanged({ emit = true } = {}) {
    const diskStat = this.readSettingsDiskStat();
    if (
      !diskStat.mtimeMs ||
      (diskStat.mtimeMs === this.settingsDiskMtimeMs && diskStat.size === this.settingsDiskSize)
    ) {
      return false;
    }
    let diskObj = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return false;
      }
      diskObj = parsed;
    } catch (err) {
      this.writeAppLog("warn", `syncSettingsFromDiskIfChanged failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }

    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
    const has = (k) => Object.prototype.hasOwnProperty.call(diskObj, k);
    const next = { ...this.settings };

    if (
      has("connectionMode") &&
      ["local", "tunnel"].includes(diskObj.connectionMode) &&
      ["stopped", "idle", "error"].includes(this.phase)
    ) {
      next.connectionMode = diskObj.connectionMode;
    }
    for (const key of [
      "tunnelProvider",
      "deviceName",
      "language",
      "theme",
      "primarySkillDir",
      "guideSourceMode",
      "guideSourceFile",
      "cfAuthPrefix",
      "cfAuthZoneName",
      "cfAuthZoneId",
      "cfAuthTunnelName",
      "frpServerAddr",
      "frpAuthToken",
      "frpUser",
      "frpCustomDomain",
      "frpSubdomain",
      "tailscaleHostname",
      "tailscaleAuthKey",
      "tailscaleLastFqdn",
    ]) {
      if (has(key) && diskObj[key] !== undefined && diskObj[key] !== null) {
        next[key] = String(diskObj[key]).trim();
      }
    }
    if (has("cfAuthHostname") && diskObj.cfAuthHostname !== undefined && diskObj.cfAuthHostname !== null) {
      next.cfAuthHostname = String(diskObj.cfAuthHostname)
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .toLowerCase();
    }
    if (has("frpServerPort")) {
      const port = Number(diskObj.frpServerPort);
      next.frpServerPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7000;
    }
    if (has("preferredLocalPort")) {
      next.preferredLocalPort = normalizePreferredLocalPort(diskObj.preferredLocalPort);
    }
    if (has("frpProtocol")) {
      const proto = String(diskObj.frpProtocol || "").trim().toLowerCase();
      if (["tcp", "kcp", "quic", "websocket"].includes(proto)) {
        next.frpProtocol = proto;
      }
    }
    if (has("frpTlsEnable")) {
      next.frpTlsEnable = Boolean(diskObj.frpTlsEnable);
    }
    if (has("frpProxyType")) {
      const pType = String(diskObj.frpProxyType || "").trim().toLowerCase();
      if (["http", "https", "tcp"].includes(pType)) {
        next.frpProxyType = pType;
      }
    }
    if (has("frpRemotePort")) {
      next.frpRemotePort =
        diskObj.frpRemotePort === undefined || diskObj.frpRemotePort === null
          ? ""
          : String(diskObj.frpRemotePort).trim();
    }
    if (has("frpPublicUrl")) {
      const rawUrl = String(diskObj.frpPublicUrl ?? "").trim();
      if (!rawUrl) {
        next.frpPublicUrl = "";
      } else {
        try {
          next.frpPublicUrl = normalizePublicOrigin(rawUrl);
        } catch {
          next.frpPublicUrl = rawUrl;
        }
      }
    }
    if (has("liteUiMode")) {
      next.liteUiMode = normalizeLiteUiMode(diskObj.liteUiMode);
    }
    if (has("defaultShell")) {
      next.defaultShell = normalizeDefaultShell(diskObj.defaultShell);
    }
    for (const boolKey of [
      "tailscaleEnabled",
      "autoConnect",
      "autoUpdate",
      "notifyAgentOnUpdate",
      "autoScanDrives",
      "autoInjectMesh",
      "launchAtStartup",
      "silentStartup",
      "lightweightModeOnClose",
      "allowLanAccess",
      "rotateKeyEachSession",
      "allowPublicShare",
      "antigravityOfficialAcpOnly",
      "communityPromptDismissed",
      "onboardingDismissed",
      "copySecurityAcked",
      "trayLightweightNotified",
      "windowMaximized",
    ]) {
      if (has(boolKey)) {
        next[boolKey] = Boolean(diskObj[boolKey]);
      }
    }
    if (has("updatePolicy") || has("autoUpdate")) {
      const syncedPolicy = normalizeUpdatePolicy(
        has("updatePolicy") ? diskObj.updatePolicy : next.updatePolicy,
        has("autoUpdate") ? diskObj.autoUpdate : next.autoUpdate
      );
      next.updatePolicy = syncedPolicy;
      next.autoUpdate = isAutoUpdateEnabledForPolicy(syncedPolicy);
    }
    if (has("updateChannel")) {
      next.updateChannel = normalizeUpdateChannel(diskObj.updateChannel, this.appVersion);
    }
    if (has("updateMirrorUrls")) {
      next.updateMirrorUrls = normalizeUpdateMirrorUrls(diskObj.updateMirrorUrls);
    }
    if (has("updateDownloadConcurrency")) {
      next.updateDownloadConcurrency = normalizeDownloadConcurrency(diskObj.updateDownloadConcurrency);
    }
    if (has("updateDownloadRangeThresholdBytes")) {
      next.updateDownloadRangeThresholdBytes = normalizeRangeThresholdBytes(diskObj.updateDownloadRangeThresholdBytes);
    }
    if (has("updateDownloadMaxDurationMs")) {
      next.updateDownloadMaxDurationMs = normalizeMaxDownloadDurationMs(diskObj.updateDownloadMaxDurationMs);
    }
    if (has("updateDownloadBandwidthLimitBytesPerSec")) {
      next.updateDownloadBandwidthLimitBytesPerSec = normalizeBandwidthLimitBytesPerSec(
        diskObj.updateDownloadBandwidthLimitBytesPerSec
      );
    }
    if (has("windowBounds")) {
      next.windowBounds = normalizeWindowBounds(diskObj.windowBounds);
    }
    if (has("persistedSecretKey")) {
      const key = String(diskObj.persistedSecretKey || "").trim();
      if (key.length >= 8 && !/\s/.test(key)) {
        next.persistedSecretKey = key;
      }
    }
    if (has("permissions") && diskObj.permissions && typeof diskObj.permissions === "object") {
      const sanitizedPerms = { ...next.permissions };
      for (const permKey of [
        "ALLOW_WRITES",
        "ALLOW_SHELL",
        "ALLOW_SCREENSHOT",
        "ALLOW_OPEN",
        "ALLOW_GUI",
        "ALLOW_APPLESCRIPT",
        "ALLOW_AGENTS",
      ]) {
        if (Object.prototype.hasOwnProperty.call(diskObj.permissions, permKey)) {
          sanitizedPerms[permKey] = Boolean(diskObj.permissions[permKey]);
        }
      }
      next.permissions = sanitizedPerms;
    }
    if (has("allowedRoots") && Array.isArray(diskObj.allowedRoots)) {
      next.allowedRoots = Array.from(
        new Set(diskObj.allowedRoots.map((p) => String(p || "").trim()).filter((p) => p && fs.existsSync(p)))
      );
    }
    if (has("manualAllowedRoots") && Array.isArray(diskObj.manualAllowedRoots)) {
      const validManual = Array.from(
        new Set(diskObj.manualAllowedRoots.map((p) => String(p || "").trim()).filter((p) => p && fs.existsSync(p)))
      );
      if (validManual.length > 0) next.manualAllowedRoots = validManual;
    }
    if (has("disabledSkills") && Array.isArray(diskObj.disabledSkills)) {
      next.disabledSkills = Array.from(
        new Set(diskObj.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean))
      );
    }
    if (has("pinnedSkills") && Array.isArray(diskObj.pinnedSkills)) {
      next.pinnedSkills = Array.from(
        new Set(diskObj.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))
      ).slice(0, 10);
    }
    if (has("disabledSessionEngines") && Array.isArray(diskObj.disabledSessionEngines)) {
      next.disabledSessionEngines = Array.from(
        new Set(diskObj.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean))
      );
    }
    if (has("enabledSkillPacks") && Array.isArray(diskObj.enabledSkillPacks)) {
      next.enabledSkillPacks = Array.from(
        new Set(diskObj.enabledSkillPacks.map((s) => String(s || "").trim()).filter(Boolean))
      );
    }

    const prevSecret = this.settings.persistedSecretKey;
    const prevDefaultShell = this.settings.defaultShell;
    const prevLanguage = this.settings.language;
    if (JSON.stringify(next) === JSON.stringify(this.settings)) {
      return false;
    }
    this.settings = next;
    if (
      prevSecret !== next.persistedSecretKey &&
      this.phase === "connected" &&
      this.sessionPort &&
      !next.rotateKeyEachSession
    ) {
      this.sessionSecret = next.persistedSecretKey;
      void this._triggerActiveBackendReload();
    } else if (
      (prevDefaultShell !== next.defaultShell || prevLanguage !== next.language) &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      void this._triggerActiveBackendReload();
    }
    if (emit) {
      this.emitState();
    }
    return true;
  }

  saveSettings(partial = {}) {
    this.syncSettingsFromDiskIfChanged({ emit: false });
    if (partial.connectionMode !== undefined && (!["local", "tunnel"].includes(partial.connectionMode) || !["stopped", "idle", "error"].includes(this.phase))) throw new Error("请先停止服务");
    const nextPerms = partial.permissions
      ? { ...this.settings.permissions, ...partial.permissions }
      : this.settings.permissions;

    let nextRoots = this.settings.allowedRoots;
    if (Array.isArray(partial.allowedRoots)) {
      const valid = Array.from(
        new Set(
          partial.allowedRoots
            .map((r) => String(r || "").trim())
            .filter((r) => r && fs.existsSync(r))
        )
      );

      nextRoots = valid;
    }

    let nextSecret = this.settings.persistedSecretKey;
    if (partial.customSecretKey !== undefined) {
      const cleaned = String(partial.customSecretKey || "").trim();
      if (cleaned.length < 8 || /\s/.test(cleaned)) {
        throw new Error("自定义密钥需至少 8 位且不能包含空格");
      }
      nextSecret = cleaned;
    }
    if (partial.randomizeSecretKey) {
      nextSecret = this.generateShortSecret();
    }

    const rest = { ...partial };
    if (partial.primarySkillDir && /[\r\n]/.test(partial.primarySkillDir)) throw Error("目录路径含换行符");
    delete rest.customSecretKey;
    delete rest.randomizeSecretKey;
    delete rest.randomizeCfAuthPrefix;
    if (partial.randomizeCfAuthPrefix && rest.cfAuthPrefix === undefined) {
      const currentPrefix = String(this.settings.cfAuthPrefix || "").trim().toLowerCase();
      let nextPrefix = this.getDefaultCfAuthPrefix();
      for (let i = 0; i < 3 && nextPrefix === currentPrefix; i += 1) {
        nextPrefix = this.getDefaultCfAuthPrefix();
      }
      this._suggestedCfPrefix = nextPrefix;
      rest.cfAuthPrefix = nextPrefix;
    }
    if (rest.deviceName !== undefined) {
      rest.deviceName = String(rest.deviceName || "").trim();
    }
    if (rest.language !== undefined) {
      rest.language = normalizeRuntimeUiLocale(rest.language, "auto") || "auto";
    }
    if (rest.defaultShell !== undefined) {
      rest.defaultShell = normalizeDefaultShell(rest.defaultShell);
    }
    if (rest.liteUiMode !== undefined) {
      rest.liteUiMode = normalizeLiteUiMode(rest.liteUiMode);
    }
    if (rest.windowMaximized !== undefined) {
      rest.windowMaximized = Boolean(rest.windowMaximized);
    }
    if (rest.windowBounds !== undefined) {
      rest.windowBounds = normalizeWindowBounds(rest.windowBounds);
    }
    const languageChanged = rest.language !== undefined && rest.language !== this.settings.language;
    if (rest.cfAuthHostname !== undefined) {
      rest.cfAuthHostname = String(rest.cfAuthHostname || "")
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .toLowerCase();
    }
    if (rest.cfAuthPrefix !== undefined) {
      const rawPrefix = String(rest.cfAuthPrefix ?? "").trim();
      const cleanedPrefix = sanitizeCfAuthPrefixInput(rawPrefix, {
        maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
      });
      if (rawPrefix && !cleanedPrefix) {
        throw new Error("子域名前缀仅支持小写字母、数字和连字符（最多 32 位）");
      }
      rest.cfAuthPrefix = cleanedPrefix;
      const zone = String(rest.cfAuthZoneName ?? this.settings.cfAuthZoneName ?? "").trim();
      if (zone && rest.cfAuthHostname === undefined) {
        rest.cfAuthHostname = cleanedPrefix ? `${cleanedPrefix}.${zone}` : zone;
      }
    }

    if (rest.disabledSkills !== undefined) {
      rest.disabledSkills = Array.isArray(rest.disabledSkills)
        ? Array.from(new Set(rest.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
        : [];
    }

    if (rest.pinnedSkills !== undefined) {
      rest.pinnedSkills = Array.isArray(rest.pinnedSkills)
        ? Array.from(new Set(rest.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))).slice(0, 10)
        : [];
    }

    if (rest.disabledSessionEngines !== undefined) {
      rest.disabledSessionEngines = Array.isArray(rest.disabledSessionEngines)
        ? Array.from(new Set(rest.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
        : [];
    }

    if (rest.preferredLocalPort !== undefined) {
      rest.preferredLocalPort = normalizePreferredLocalPort(rest.preferredLocalPort);
    }
    if (rest.updatePolicy !== undefined || rest.policy !== undefined) {
      const nextPolicy = normalizeUpdatePolicy(rest.updatePolicy ?? rest.policy);
      rest.updatePolicy = nextPolicy;
      rest.autoUpdate = isAutoUpdateEnabledForPolicy(nextPolicy);
      delete rest.policy;
    } else if (rest.autoUpdate !== undefined) {
      const nextAuto = Boolean(rest.autoUpdate);
      rest.autoUpdate = nextAuto;
      rest.updatePolicy = nextAuto ? "auto_hot_notify_restart" : "notify_only";
    }
    if (rest.updateChannel !== undefined || rest.channel !== undefined) {
      rest.updateChannel = normalizeUpdateChannel(rest.updateChannel ?? rest.channel, this.appVersion);
      delete rest.channel;
    }
    if (rest.notifyAgentOnUpdate !== undefined) {
      rest.notifyAgentOnUpdate = Boolean(rest.notifyAgentOnUpdate);
    }
    if (rest.updateMirrorUrls !== undefined) {
      rest.updateMirrorUrls = normalizeUpdateMirrorUrls(rest.updateMirrorUrls);
    }
    if (rest.updateDownloadConcurrency !== undefined) {
      rest.updateDownloadConcurrency = normalizeDownloadConcurrency(rest.updateDownloadConcurrency);
    }
    if (rest.updateDownloadRangeThresholdBytes !== undefined) {
      rest.updateDownloadRangeThresholdBytes = normalizeRangeThresholdBytes(rest.updateDownloadRangeThresholdBytes);
    }
    if (rest.updateDownloadMaxDurationMs !== undefined) {
      rest.updateDownloadMaxDurationMs = normalizeMaxDownloadDurationMs(rest.updateDownloadMaxDurationMs);
    }
    if (rest.updateDownloadBandwidthLimitBytesPerSec !== undefined) {
      rest.updateDownloadBandwidthLimitBytesPerSec = normalizeBandwidthLimitBytesPerSec(
        rest.updateDownloadBandwidthLimitBytesPerSec
      );
    }
    if (rest.tailscaleEnabled !== undefined) {
      rest.tailscaleEnabled = Boolean(rest.tailscaleEnabled);
    }
    if (rest.tailscaleHostname !== undefined) {
      const cleanTsHost = String(rest.tailscaleHostname || "").trim();
      rest.tailscaleHostname = cleanTsHost ? sanitizeHostnameLabel(cleanTsHost, "") : "";
    }
    if (rest.tailscaleAuthKey !== undefined) {
      rest.tailscaleAuthKey = String(rest.tailscaleAuthKey || "").trim();
    }
    if (rest.tailscaleLastFqdn !== undefined) {
      rest.tailscaleLastFqdn = String(rest.tailscaleLastFqdn || "").trim();
    }

    if (rest.allowPublicShare !== undefined) {
      rest.allowPublicShare = Boolean(rest.allowPublicShare);
    }
    if (rest.antigravityOfficialAcpOnly !== undefined) {
      rest.antigravityOfficialAcpOnly = Boolean(rest.antigravityOfficialAcpOnly);
    }
    if (rest.allowLanAccess !== undefined) {
      rest.allowLanAccess = Boolean(rest.allowLanAccess);
    }

    const prevPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    const prevChannel = normalizeUpdateChannel(this.settings.updateChannel, this.appVersion);
    const prevAutoUpdate = this.settings.autoUpdate !== false;
    const prevNotifyAgent = this.settings.notifyAgentOnUpdate !== false;
    const prevAllowLanAccess = this.settings.allowLanAccess !== false;
    this.settings = {
      ...this.settings,
      ...rest,
      persistedSecretKey: nextSecret || this.generateShortSecret(),
      permissions: nextPerms,
      allowedRoots: nextRoots,
    };
    this.writeSettingsAtomic(this.settings);
    const nextAllowLanAccess = this.settings.allowLanAccess !== false;
    if (prevAllowLanAccess !== nextAllowLanAccess) {
      this.backendBindHost = this.getBackendBindHost();
    }
    const nextPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    const nextChannel = normalizeUpdateChannel(this.settings.updateChannel, this.appVersion);
    const nextAutoUpdate = this.settings.autoUpdate !== false;
    const nextNotifyAgent = this.settings.notifyAgentOnUpdate !== false;
    if (prevChannel !== nextChannel) {
      this.cancelUpdateDownload();
      this.updateInfo = {
        ...this.updateInfo,
        channel: nextChannel,
        updateChannel: nextChannel,
        latestVersion: this.appVersion,
        hasUpdate: false,
        readyToApply: false,
        readySinceAt: "",
        stagedInstallerPath: "",
        stagedAppBundlePath: "",
        stagedWinDirPath: "",
        stagedExePath: "",
        stagedAppDirPath: "",
        verifiedSha256: "",
        notes: [],
        notesI18n: {},
        summary: "",
        highlights: [],
        error: "",
      };
      this.saveCachedUpdateState();
      this.emit("update-channel-changed", nextChannel);
      this.emitState();
      if (nextPolicy !== "disabled") {
        void this.checkForUpdates({ silent: false, force: true });
      }
    } else if (prevPolicy !== nextPolicy || prevAutoUpdate !== nextAutoUpdate || prevNotifyAgent !== nextNotifyAgent) {
      this.saveCachedUpdateState();
      if (prevAutoUpdate !== nextAutoUpdate) {
        this.emit("auto-update-changed", nextAutoUpdate);
      }
      if (prevPolicy !== nextPolicy) {
        this.emit("update-policy-changed", nextPolicy);
      }
    }

    if (
      prevAllowLanAccess !== nextAllowLanAccess &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      void this.reloadBackendInPlace().catch(() => {});
    } else if (
      (partial.customSecretKey !== undefined || partial.randomizeSecretKey) &&
      this.phase === "connected" &&
      this.sessionPort
    ) {
      this.sessionSecret = this.settings.persistedSecretKey;
      void this._triggerActiveBackendReload();
    } else if (
      (partial.deviceName !== undefined ||
        partial.language !== undefined ||
        partial.defaultShell !== undefined ||
        partial.disabledSessionEngines !== undefined ||
        partial.guideSourceMode !== undefined ||
        partial.guideSourceFile !== undefined ||
        partial.allowPublicShare !== undefined ||
        partial.antigravityOfficialAcpOnly !== undefined) &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      void this._triggerActiveBackendReload();
    }

    if (languageChanged) {
      void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    }

    return this.settings;
  }

  writeSettingsAtomic(data) {
    const serialized = JSON.stringify(data, null, 2);
    const tmpPath = `${this.settingsPath}.tmp`;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        const prev = fs.readFileSync(this.settingsPath, "utf8");
        if (prev === serialized) {
          return;
        }
        JSON.parse(prev);
        fs.writeFileSync(bakPath, prev, "utf8");
      }
    } catch {}
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, this.settingsPath);
    const diskStat = this.readSettingsDiskStat();
    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
  }

  resetSettingsToDefaults() {
    const bakPath = this.settingsBackupPath || `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        fs.copyFileSync(this.settingsPath, bakPath);
      }
    } catch {}
    try {
      fs.rmSync(this.settingsPath, { force: true });
    } catch {}
    this.settings = this.loadSettings();
    this.writeSettingsAtomic(this.settings);
    this.emitState();
    return this.getSnapshot();
  }

  _measurePathBytes(targetPath) {
    try {
      const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st) return 0;
      if (st.isSymbolicLink()) return 0;
      if (st.isFile()) return st.size || 0;
      if (st.isDirectory()) {
        let total = 0;
        for (const entry of fs.readdirSync(targetPath)) {
          total += this._measurePathBytes(path.join(targetPath, entry));
        }
        return total;
      }
    } catch {}
    return 0;
  }

  _cleanupRuntimeArtifacts({ preserveActiveHotDir = true } = {}) {
    let freedBytes = 0;
    const normKey = (p) => {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };

    const downloadsDir = path.join(this.artifactDir, "downloads");
    if (fs.existsSync(downloadsDir)) {
      for (const entry of fs.readdirSync(downloadsDir)) {
        const full = path.join(downloadsDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          freedBytes += bytes;
        } catch {}
      }
    }

    const oauthClientsPath = path.join(this.artifactDir, "oauth-clients.json");
    if (fs.existsSync(oauthClientsPath)) {
      const bytes = this._measurePathBytes(oauthClientsPath);
      try {
        fs.rmSync(oauthClientsPath, { force: true });
        freedBytes += bytes;
      } catch {}
    }

    const activeLogFiles = new Set(
      [this.mainLogPath, this.serverLogPath, this.tunnelLogPath].map((p) => normKey(p))
    );
    if (fs.existsSync(this.logDir)) {
      for (const entry of fs.readdirSync(this.logDir)) {
        const full = path.join(this.logDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (activeLogFiles.has(normKey(full))) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    this._cachedAuditCalls = 0;
    const auditActionsPath = path.join(this.auditDir, "actions.jsonl");
    if (fs.existsSync(this.auditDir)) {
      for (const entry of fs.readdirSync(this.auditDir)) {
        const full = path.join(this.auditDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (normKey(full) === normKey(auditActionsPath)) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    const hotLegacyDir = path.join(this.artifactDir, "hot-update");
    if (fs.existsSync(hotLegacyDir)) {
      const bytes = this._measurePathBytes(hotLegacyDir);
      const res = cleanupLegacyHotUpdateArtifacts(this.dataDir);
      if (res.cleaned) {
        freedBytes += bytes;
      }
    }

    return { freedBytes };
  }

  async cleanCachesAndInjections({ disableAutoInject = true, homedir = os.homedir(), preserveActiveHotDir = true } = {}) {
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    if (disableAutoInject) {
      this.saveSettings({
        autoInjectMesh: false,
        enabledSkillPacks: [],
        meshDir: "",
      });
    }
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir });
    if (disableAutoInject) {
      await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
      await this.notifyActiveBackendReload().catch(() => {});
      this.emitState();
    }
    return {
      ok: true,
      removedSkills: skillCleanup.removedCount,
      removedPaths: skillCleanup.removedPaths,
      freedBytes,
    };
  }

  async factoryReset({ clearGuide = false, homedir = os.homedir() } = {}) {
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    cleanupAllManagedSkillsEverywhere(this.settings.primarySkillDir || this.settings.meshDir, homedir);
    this._cleanupRuntimeArtifacts({ preserveActiveHotDir: true });

    for (const filePath of [
      this.sessionEnvPath,
      this.settingsPath,
      this.settingsBackupPath,
      `${this.settingsPath}.tmp`,
      this.baseEnvPath,
    ]) {
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
      } catch {}
    }

    try {
      if (fs.existsSync(this.artifactDir)) {
        for (const entry of fs.readdirSync(this.artifactDir)) {
          if (entry.startsWith("desktop-settings.json.corrupt-")) {
            fs.rmSync(path.join(this.artifactDir, entry), { force: true });
          }
        }
      }
    } catch {}

    if (clearGuide) {
      try {
        if (fs.existsSync(this.guidePath)) {
          fs.rmSync(this.guidePath, { force: true });
        }
      } catch {}
    }

    this.settings = this.loadSettings();
    this.settings.persistedSecretKey = this.generateShortSecret();
    this.writeSettingsAtomic(this.settings);
    await this.notifyActiveBackendReload().catch(() => {});
    await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async prepareUninstall({ purgeAllData = false, homedir = os.homedir() } = {}) {
    if (this.mode === "dev") {
      throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
    }
    if (purgeAllData) {
      const safeData = validateSafeDataDir(this.dataDir, { homedir });
      if (!safeData.ok) {
        throw new Error(`数据目录未通过安全校验，已拦截清除操作 (${safeData.reason})。`);
      }
    }
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    try {
      if (fs.existsSync(this.sessionEnvPath)) {
        fs.rmSync(this.sessionEnvPath, { force: true });
      }
    } catch {}
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir: false });
    return {
      ok: true,
      mode: this.mode,
      dataDir: this.dataDir,
      purgeAllData: Boolean(purgeAllData),
      removedSkills: skillCleanup.removedCount,
      freedBytes,
    };
  }

  isSessionLocalMode() {
    return this.settings.connectionMode === "local" || Boolean(this.sessionForcedLocal);
  }

  getConnectorUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.isSessionLocalMode()) return this.publicOrigin + "/mcp";
    const key = masked ? "••••••••" : this.sessionSecret;
    return `${this.publicOrigin}/mcp?secret-key=${key}`;
  }

  getWebUiUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.isSessionLocalMode()) return `${this.publicOrigin}/remote/chat`;
    const key = masked ? "••••••••" : encodeURIComponent(this.sessionSecret);
    return `${this.publicOrigin}/remote/chat#k=${key}`;
  }

  getWebUiEndpoints() {
    const connected = this.phase === "connected";
    const localMode = this.isSessionLocalMode();
    const port = Number(this.sessionPort) || 0;
    const secret = String(this.sessionSecret || "");
    const hash = !localMode && secret ? `#k=${encodeURIComponent(secret)}` : "";
    const maskedHash = !localMode && secret ? "#k=••••••••" : "";
    const hasPublic = Boolean(
      connected &&
        !localMode &&
        this.publicOrigin &&
        secret &&
        !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(this.publicOrigin)
    );
    const lan = pickPreferredLanIpv4();
    const bindHost = String(
      this.backendBindHost ||
        (typeof this.getBackendBindHost === "function" ? this.getBackendBindHost() : "127.0.0.1")
    ).trim();
    const lanBound = bindHost === "0.0.0.0" || bindHost === "::";
    const hasLan = Boolean(connected && port > 0 && lan?.ip && lanBound);
    const hasLocal = Boolean(connected && port > 0);
    return {
      public: hasPublic
        ? {
            available: true,
            url: `${this.publicOrigin}/remote/chat${hash}`,
            maskedUrl: `${this.publicOrigin}/remote/chat${maskedHash}`,
            reason: "",
          }
        : {
            available: false,
            url: "",
            maskedUrl: "",
            reason: "tunnel_off",
          },
      lan: hasLan
        ? {
            available: true,
            ip: lan.ip,
            iface: lan.iface,
            url: `http://${lan.ip}:${port}/remote/chat${hash}`,
            maskedUrl: `http://${lan.ip}:${port}/remote/chat${maskedHash}`,
            reason: "",
          }
        : {
            available: false,
            ip: lan?.ip || "",
            iface: lan?.iface || "",
            url: "",
            maskedUrl: "",
            reason: !lanBound ? "loopback_only" : "no_lan_ip",
          },
      local: hasLocal
        ? {
            available: true,
            url: `http://127.0.0.1:${port}/remote/chat${hash}`,
            maskedUrl: `http://127.0.0.1:${port}/remote/chat${maskedHash}`,
            reason: "",
          }
        : {
            available: false,
            url: "",
            maskedUrl: "",
            reason: "disconnected",
          },
    };
  }

  computeTrayLevel() {
    if (this.phase === "connected") {
      return (this.tunnelWatchdogConsecutiveFailures || 0) >= 2 ? "partial" : "healthy";
    }
    if (this.phase === "connecting" || this.phase === "disconnecting") return "partial";
    if (this.phase === "error") return "error";
    return "stopped";
  }

  countAuditToolCalls() {
    if (typeof this._cachedAuditCalls === "number") {
      return this._cachedAuditCalls;
    }
    let count = 0;
    for (const name of ["actions.jsonl.1", "actions.jsonl"]) {
      const p = path.join(this.auditDir, name);
      try {
        if (!fs.existsSync(p)) continue;
        const buf = fs.readFileSync(p);
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] === 10) count += 1;
        }
      } catch {}
    }
    this._cachedAuditCalls = count;
    return count;
  }

  getCommunityPromptState(now = Date.now()) {
    const totalToolCalls = Number(this.settings.totalToolCalls) || 0;
    const launchCount = Number(this.settings.launchCount) || 0;
    const everConnected = Boolean(this.settings.everConnected);
    const dismissed = Boolean(this.settings.communityPromptDismissed);
    const snoozeUntil = Number(this.settings.communityPromptSnoozeUntil) || 0;
    const snoozedCalls = Number(this.settings.communityPromptSnoozedCalls) || 0;

    let highestMilestone = 0;
    for (const m of COMMUNITY_PROMPT_MILESTONES) {
      if (totalToolCalls >= m) highestMilestone = m;
    }

    let shouldShow = false;
    if (!dismissed && highestMilestone > 0) {
      const crossedNewMilestone = snoozedCalls < highestMilestone;
      shouldShow = crossedNewMilestone || now >= snoozeUntil;
    }
    return {
      shouldShow,
      totalToolCalls,
      launchCount,
      everConnected,
      dismissed,
      snoozeUntil,
      milestone: highestMilestone,
      qqGroup: COMMUNITY_QQ_GROUP,
    };
  }

  respondCommunityPrompt(action, now = Date.now()) {
    if (action === "dismiss") {
      this.saveSettings({ communityPromptDismissed: true });
    } else if (action === "snooze") {
      this.saveSettings({
        communityPromptSnoozeUntil: now + COMMUNITY_PROMPT_SNOOZE_MS,
        communityPromptSnoozedLaunch: Number(this.settings.launchCount) || 0,
        communityPromptSnoozedCalls: Number(this.settings.totalToolCalls) || 0,
      });
    } else {
      throw new Error(`Unsupported community prompt action: ${action}`);
    }
    this.emitState();
    return this.getSnapshot();
  }

  getSnapshot() {
    const unified = buildUnifiedUpdateState({
      raw: this.updateInfo,
      currentVersion: this.appVersion,
      uiLanguage: this.settings?.language || "auto",
      settings: this.settings,
      artifactDir: this.artifactDir,
      dataDir: this.dataDir,
    });
    return {
      platform: process.platform,
      arch: process.arch,
      mode: this.mode,
      dataDir: this.dataDir,
      instanceId: this.instanceId,
      isIsolatedInstance: this.isIsolatedInstance,
      deviceId: this._deviceId || "",
      effectiveLocalMode: this.isSessionLocalMode(),
      tunnelConflict: this.tunnelConflictNotice || null,
      phase: this.phase,
      phaseDetail: this.phaseDetail,
      errorMessage: this.errorMessage,
      trayLevel: this.computeTrayLevel(),
      connectedAt: this.connectedAt,
      sessionPort: this.sessionPort,
      publicOrigin: this.publicOrigin,
      activeProvider: this.activeProvider || "",
      connectorUrl: this.getConnectorUrl({ masked: false }),
      connectorUrlMasked: this.getConnectorUrl({ masked: true }),
      webUiUrl: this.getWebUiUrl({ masked: false }),
      webUiUrlMasked: this.getWebUiUrl({ masked: true }),
      webUiEndpoints: this.getWebUiEndpoints(),
      hasConnectorUrl: Boolean(this.phase === "connected" && this.publicOrigin && this.sessionSecret),
      pendingQuestionCount: Number(this.pendingQuestionCount || 0),
      roomCount: Number(this.roomCount || 0),
      permissions: { ...this.settings.permissions },
      allowedRoots: [...this.settings.allowedRoots],
      detectedDrives: this.detectSystemDrives(),
      updateState: unified.state,
      updatePolicy: unified.policy,
      updateChannel: unified.channel,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
      justUpdated: unified.justUpdated,
      updateInfo: {
        ...this.updateInfo,
        ...unified.updateInfo,
        baseVersion: this.readBundledBaseVersion(),
        needsFullInstaller: Boolean(
          this.isBundled &&
            this.mode !== "dev" &&
            (!this.hasBundledCuaDriver() || (this.mode === "installed" && isLegacyProgramFilesInstall()))
        ),
      },
      communityPrompt: this.getCommunityPromptState(),
      performance: this.getPerformanceInfo(),
      tunnelWatchdog: {
        active: Boolean(this.tunnelWatchdogTimer || this.tunnelWatchdogInFlight),
        consecutiveFailures: this.tunnelWatchdogConsecutiveFailures || 0,
        maxStrikes: this.getTunnelWatchdogPolicy().fastRetryDelaysMs.length + 1,
        lastCheckAt: this.tunnelWatchdogLastCheckAt ? new Date(this.tunnelWatchdogLastCheckAt).toISOString() : "",
        lastReason: this.tunnelWatchdogLastReason || "",
        lastResult: this.tunnelWatchdogLastResult || "",
      },
      reconnectState:
        this.reconnectAttempt > 0
          ? {
              attempt: this.reconnectAttempt,
              maxAttempts: (this.reconnectDelaysMs || []).length || 6,
              waitSec: this.reconnectWaitSec || 0,
            }
          : null,
      settings: {
        connectionMode: this.settings.connectionMode,
        primarySkillDir: this.settings.primarySkillDir,
        guideSourceMode: this.settings.guideSourceMode || "auto",
        guideSourceFile: this.settings.guideSourceFile || "",
        theme: this.settings.theme,
        language: this.settings.language || "auto",
        defaultShell: normalizeDefaultShell(this.settings.defaultShell),
        liteUiMode: normalizeLiteUiMode(this.settings.liteUiMode),
        tunnelProvider: this.settings.tunnelProvider || "auto",
        preferredLocalPort: normalizePreferredLocalPort(this.settings.preferredLocalPort),
        deviceName: this.settings.deviceName || "",
        defaultDeviceName: this.getDefaultDeviceName(),
        cfAuthAuthorized: this.hasCloudflareCert(),
        cfAuthHostname: this.settings.cfAuthHostname || "",
        cfAuthPrefix: (() => {
          const host = String(this.settings.cfAuthHostname || "").trim().toLowerCase();
          const zone = String(this.settings.cfAuthZoneName || "").trim().toLowerCase();
          if (host && zone) {
            if (host === zone) return "";
            if (host.endsWith(`.${zone}`)) return host.slice(0, -(zone.length + 1));
          }
          if (this.settings.cfAuthPrefix !== undefined && this.settings.cfAuthPrefix !== null) {
            return String(this.settings.cfAuthPrefix);
          }
          return this._suggestedCfPrefix || this.getDefaultCfAuthPrefix();
        })(),
        defaultCfAuthPrefix: this._suggestedCfPrefix || this.getDefaultCfAuthPrefix(),
        cfAuthPrefixMaxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
        cfAuthZoneName: this.settings.cfAuthZoneName || "",
        cfAuthLoginUrl: this.cfAuthLoginUrl || "",
        frpServerAddr: this.settings.frpServerAddr || "",
        frpServerPort: Number(this.settings.frpServerPort) || 7000,
        frpAuthToken: this.settings.frpAuthToken || "",
        frpUser: this.settings.frpUser || "",
        frpProtocol: this.settings.frpProtocol || "tcp",
        frpTlsEnable: Boolean(this.settings.frpTlsEnable),
        frpProxyType: this.settings.frpProxyType || "http",
        frpRemotePort: this.settings.frpRemotePort ? String(this.settings.frpRemotePort) : "",
        frpCustomDomain: this.settings.frpCustomDomain || "",
        frpSubdomain: this.settings.frpSubdomain || "",
        frpPublicUrl: this.settings.frpPublicUrl || "",
        frpConfigured: isFrpConfigReady(this.settings),
        frpBinaryReady: (() => {
          const now = Date.now();
          if (
            typeof this._cachedFrpBinaryReady === "boolean" &&
            now - (this._cachedFrpBinaryReadyAt || 0) < 15_000
          ) {
            return this._cachedFrpBinaryReady;
          }
          const ready = Boolean(resolveFrpcBinary({ binDir: this.binDir, dataDir: this.dataDir }));
          this._cachedFrpBinaryReady = ready;
          this._cachedFrpBinaryReadyAt = now;
          return ready;
        })(),
        tailscaleEnabled: Boolean(this.settings.tailscaleEnabled),
        tailscaleHostname: this.settings.tailscaleHostname || "",
        tailscaleAuthKey: this.settings.tailscaleAuthKey || "",
        tailscaleDefaultHostname: this.getDefaultTsfunnelHostname(),
        tailscaleLastFqdn: this.settings.tailscaleLastFqdn || "",
        autoConnect: Boolean(this.settings.autoConnect),
        autoUpdate: unified.autoUpdate,
        updatePolicy: unified.policy,
        updateChannel: unified.channel,
        notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
        updateMirrorUrls: this.getUpdateMirrorUrls(),
        updateDownloadConcurrency: this.getUpdateDownloadConcurrency(),
        updateDownloadRangeThresholdBytes: this.getUpdateDownloadRangeThresholdBytes(),
        updateDownloadMaxDurationMs: this.getUpdateDownloadMaxDurationMs(),
        updateDownloadBandwidthLimitBytesPerSec: this.getUpdateDownloadBandwidthLimitBytesPerSec(),
        lastNotifiedVersion: unified.lastNotifiedVersion,
        autoScanDrives: Boolean(this.settings.autoScanDrives),
        autoInjectMesh: this.settings.autoInjectMesh !== false,
        disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
        pinnedSkills: Array.isArray(this.settings.pinnedSkills) ? [...this.settings.pinnedSkills] : [],
        launchAtStartup: Boolean(this.settings.launchAtStartup),
        silentStartup: Boolean(this.settings.silentStartup),
        lightweightModeOnClose: this.settings.lightweightModeOnClose !== false,
        allowLanAccess: this.settings.allowLanAccess !== false,
        rotateKeyEachSession: Boolean(this.settings.rotateKeyEachSession),
        allowPublicShare: this.settings.allowPublicShare !== false,
        antigravityOfficialAcpOnly: Boolean(this.settings.antigravityOfficialAcpOnly),
        onboardingDismissed: Boolean(this.settings.onboardingDismissed),
        copySecurityAcked: Boolean(this.settings.copySecurityAcked),
        trayLightweightNotified: Boolean(this.settings.trayLightweightNotified),
        customSecretKey: this.settings.persistedSecretKey || "",
      },
      tailscaleFunnel: this.getTailscaleFunnelStatus(),
    };
  }

  emitState() {
    if (!this.disposed) {
      this.emit("state", this.getSnapshot());
    }
  }

  async initialize() {
    if (!this._uiCopyMod) {
      this._uiCopyMod = await this.importAppModule("src", "ui", "copy.js").catch(() => null);
    }
    try {
      const devMod = await this.importAppModule("src", "core", "device-id.js");
      const devRes = devMod?.resolveOrCreateDeviceId?.({
        artifactDir: this.artifactDir,
        instanceId: this.instanceId,
      });
      if (devRes?.deviceId) {
        this._deviceId = String(devRes.deviceId).trim();
      }
    } catch {}
    const nextLaunchCount = (Number(this.settings.launchCount) || 0) + 1;
    this.saveSettings({
      launchCount: nextLaunchCount,
      totalToolCalls: Math.max(Number(this.settings.totalToolCalls) || 0, this.countAuditToolCalls()),
    });
    this.emitState();
    if (this.hasCloudflareCert() && !this.settings.cfAuthZoneName) {
      void this.resolveCloudflareZoneInfo().catch(() => {});
    }
    void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
    }
    this.agentDiscoveryTimer = setInterval(() => {
      if (!this.disposed) {
        void this.discoverLocalTools({ autoSync: true }).catch(() => {});
      }
    }, 15 * 60 * 1000);
    this.agentDiscoveryTimer.unref?.();
  }

  async isPortBindable(port, host = "127.0.0.1") {
    return await inspectPortConflict({
      port,
      host,
      coordDir: this.coordDir,
      selfPid: process.pid,
      selfDataDir: this.dataDir,
      extraPidFiles: [path.join(this.homedir, ".local-mcp", "cli.pid.json")],
    });
  }

  async pickFreePort({ min = STICKY_PORT_MIN, max = STICKY_PORT_MAX, excludePort = null } = {}) {
    const res = await pickAvailablePort({
      preferredPort: null,
      excludePorts: excludePort ? [excludePort] : [],
      min,
      max,
      host: "127.0.0.1",
      coordDir: this.coordDir,
      selfPid: process.pid,
      selfDataDir: this.dataDir,
      extraPidFiles: [path.join(this.homedir, ".local-mcp", "cli.pid.json")],
    });
    return res.port;
  }

  async resolveStickyLocalPort() {
    const previousPort = normalizePreferredLocalPort(this.settings.preferredLocalPort);
    if (previousPort) {
      const probe = await this.isPortBindable(previousPort, "127.0.0.1");
      if (probe.ok) {
        return previousPort;
      }
      const nextPort = await this.pickFreePort({ excludePort: previousPort });
      this.saveSettings({ preferredLocalPort: nextPort });
      if (probe.code === "EADDRINUSE" || probe.code === "EACCES") {
        const ownerTag =
          probe.ownerKind === "localmcp-instance"
            ? `active LocalMCP instance (pid=${probe.ownerInfo?.pid || "?"}, mode=${probe.ownerInfo?.mode || "?"})`
            : "external process";
        this.writeAppLog(
          "warn",
          `Preferred local port ${previousPort} occupied by ${ownerTag} (${probe.code}); switched to ${nextPort}`
        );
        this.emit("local-port-changed", {
          previousPort,
          nextPort,
          reason: probe.code,
          ownerKind: probe.ownerKind || "external",
          ownerInfo: probe.ownerInfo || null,
        });
      }
      return nextPort;
    }

    const initialPort = await this.pickFreePort();
    this.saveSettings({ preferredLocalPort: initialPort });
    return initialPort;
  }

  getBackendBindHost() {
    return this.settings.allowLanAccess !== false ? "0.0.0.0" : "127.0.0.1";
  }

  writeSessionEnvFile(port, secret, options = {}) {
    const p = this.settings.permissions;
    const effectiveLocal = this.isSessionLocalMode();
    const tunnelMode = String(
      options.tunnelMode ||
        (effectiveLocal
          ? "local"
          : this.activeProvider ||
            (this.settings.tunnelProvider && this.settings.tunnelProvider !== "auto"
              ? this.settings.tunnelProvider
              : "cloudflare_quick"))
    ).trim();
    const frpProxyType = String(this.settings.frpProxyType || "http").trim().toLowerCase() || "http";
    const publicMcpUrl = String(
      options.publicMcpUrl ??
        (!effectiveLocal && this.publicOrigin ? `${this.publicOrigin}/mcp` : "")
    ).trim();
    const bindHost = this.getBackendBindHost();
    this.backendBindHost = bindHost;
    const lines = [
      `PORT=${port}`,
      `HOST=${bindHost}`,
      "MCP_PATH=/mcp",
      "CONNECTION_MODE=" + (effectiveLocal ? "local" : this.settings.connectionMode),
      ...(this.instanceId ? [`LOCALMCP_INSTANCE_ID=${this.instanceId}`] : []),
      `PRIMARY_SKILL_DIR=${JSON.stringify(this.settings.primarySkillDir || "")}`,
      `DISABLED_SKILLS=${JSON.stringify((this.settings.disabledSkills || []).join(","))}`,
      `PINNED_SKILLS=${JSON.stringify((this.settings.pinnedSkills || []).join(","))}`,
      `DISABLED_SESSION_ENGINES=${JSON.stringify((this.settings.disabledSessionEngines || []).join(","))}`,
      `TUNNEL_MODE=${tunnelMode}`,
      `FRP_PROXY_TYPE=${frpProxyType}`,
      `PUBLIC_MCP_URL=${publicMcpUrl}`,
      `SECRET_KEY=${secret}`,
      `MCP_SERVER_NAME=${String(this.settings.deviceName || "").trim()}`,
      `UI_LANGUAGE=${String(this.settings.language || "auto").trim()}`,
      `DEFAULT_SHELL=${normalizeDefaultShell(this.settings.defaultShell)}`,
      `GUIDE_SOURCE_MODE=${String(this.settings.guideSourceMode || "auto").trim()}`,
      `GUIDE_SOURCE_FILE=${JSON.stringify(this.settings.guideSourceFile || "")}`,
      `LOCAL_CONTROL_ROOTS=${this.settings.allowedRoots.join(path.delimiter)}`,
      `ALLOW_WRITES=${p.ALLOW_WRITES ? "1" : "0"}`,
      `ALLOW_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_UNSAFE_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_SCREENSHOT=${p.ALLOW_SCREENSHOT ? "1" : "0"}`,
      `ALLOW_OPEN=${p.ALLOW_OPEN ? "1" : "0"}`,
      `ALLOW_GUI=${p.ALLOW_GUI ? "1" : "0"}`,
      `ALLOW_APPLESCRIPT=${p.ALLOW_APPLESCRIPT ? "1" : "0"}`,
      `ALLOW_AGENTS=${p.ALLOW_AGENTS !== false ? "1" : "0"}`,
      `ALLOW_PUBLIC_SHARE=${this.settings.allowPublicShare !== false ? "1" : "0"}`,
      `LOCALMCP_AGY_OFFICIAL_ACP_ONLY=${this.settings.antigravityOfficialAcpOnly ? "1" : "0"}`,
      ...(this.binDir ? [`LOCAL_MCP_BIN_DIR=${this.binDir}`] : []),
      "",
    ];
    fs.writeFileSync(this.sessionEnvPath, lines.join(os.EOL), "utf8");
  }

  async startSession(options = {}) {
    if (this.phase === "connecting" || this.phase === "connected") {
      return this.getSnapshot();
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });

    if (options.permissions || options.allowedRoots) {
      this.saveSettings({
        permissions: options.permissions,
        allowedRoots: options.allowedRoots,
      });
    } else if (this.settings.autoScanDrives) {
      const drives = this.detectSystemDrives();
      const merged = Array.from(new Set([...drives, ...this.settings.allowedRoots]));
      if (merged.length !== this.settings.allowedRoots.length) {
        this.saveSettings({ allowedRoots: merged });
      }
    }

    if (!options._autoRecover) {
      this.clearErrorRecovery();
    }
    this.stopTunnelWatchdog();
    this.reconnectAttempt = 0;
    this.reconnectWaitSec = 0;
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.generation += 1;
    const gen = this.generation;
    this.phase = "connecting";
    this.phaseDetail = "正在启动本地 MCP 服务";
    this.errorMessage = "";
    this.publicOrigin = "";
    this.connectedAt = null;
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.emitState();

    try {
      let port = await this.resolveStickyLocalPort();
      const secret = this.settings.rotateKeyEachSession
        ? this.generateShortSecret()
        : this.settings.persistedSecretKey && this.settings.persistedSecretKey.length >= 8
        ? this.settings.persistedSecretKey
        : this.generateShortSecret();

      this.sessionPort = port;
      this.sessionSecret = secret;
      this.writeSessionEnvFile(port, secret);

      await fsp.writeFile(this.serverLogPath, "", "utf8").catch(() => {});
      await fsp.writeFile(this.tunnelLogPath, "", "utf8").catch(() => {});

      for (let bindTry = 0; bindTry < 4; bindTry += 1) {
        try {
          await this.spawnBackend(gen, port);
          break;
        } catch (bindErr) {
          const errMsg = String(bindErr?.message || "");
          if (!/EADDRINUSE/i.test(errMsg) || bindTry === 3 || this.generation !== gen || this.disposed) {
            throw bindErr;
          }
          const conflict = await inspectPortConflict({
            port,
            host: "127.0.0.1",
            coordDir: this.coordDir,
            selfPid: process.pid,
            selfDataDir: this.dataDir,
          }).catch(() => ({ ownerKind: "external", ownerInfo: null }));
          const nextPort = await this.pickFreePort({ excludePort: port });
          this.saveSettings({ preferredLocalPort: nextPort });
          this.emit("local-port-changed", {
            previousPort: port,
            nextPort,
            reason: "EADDRINUSE",
            ownerKind: conflict?.ownerKind || "external",
            ownerInfo: conflict?.ownerInfo || null,
          });
          port = nextPort;
          this.sessionPort = port;
          this.writeSessionEnvFile(port, secret);
        }
      }
      if (this.generation !== gen) return this.getSnapshot();
      registerActiveInstancePort({
        coordDir: this.coordDir,
        instanceKey: this.dataDir,
        pid: process.pid,
        backendPid: this.backendChild?.pid || 0,
        mode: "desktop",
        instanceId: this.instanceId,
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
      });
      this.ensureBackendSse(port, secret);

      const provider = this.settings.tunnelProvider || "auto";
      this.activeProvider = "";
      this.phaseDetail = provider === "auto" ? "智能路由 · 正在探测最优通道" : "正在建立临时隧道";
      this.emitState();

      const origin = this.settings.connectionMode === "local"
        ? "http://127.0.0.1:" + port
        : await this.connectAndVerifyTunnel(provider, gen, port, secret);
      if (this.generation !== gen) return this.getSnapshot();

      this.publicOrigin = origin;
      this.writeSessionEnvFile(port, secret, {
        tunnelMode: this.isSessionLocalMode() ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.isSessionLocalMode() || !origin ? "" : `${origin}/mcp`,
      });
      registerActiveInstancePort({
        coordDir: this.coordDir,
        instanceKey: this.dataDir,
        pid: process.pid,
        backendPid: this.backendChild?.pid || 0,
        mode: "desktop",
        instanceId: this.instanceId,
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
        publicOrigin: this.isSessionLocalMode() ? "" : origin,
        provider: this.isSessionLocalMode() ? "local" : this.activeProvider || "",
      });
      await this.notifyBackendReload(port, secret);
      this.clearErrorRecovery();
      this.phase = "connected";
      this.phaseDetail = "";
      this.connectedAt = new Date().toISOString();
      if (this.activeProvider === "tailscale_funnel") {
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "ready",
          authUrl: "",
          errorCode: "",
          errorMessage: "",
          guidanceActive: false,
        };
      } else {
        this.resetTailscaleStateForUi();
      }
      if (!this.settings.everConnected) {
        this.saveSettings({ everConnected: true });
      }
      this.ensureBackendSse(port, secret);
      if (!this.isSessionLocalMode()) {
        this.startTunnelWatchdog(gen);
      }
      this.writeAppLog("info", `Session ready on ${origin} (${this.activeProvider})`);
      this.emitState();
      return this.getSnapshot();
    } catch (err) {
      if (this.generation === gen) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.cleanupChildrenOnly();
        this.resetTailscaleStateForUi();
        this.phase = "error";
        this.phaseDetail = "";
        this.errorMessage = msg;
        this.writeAppLog("error", `Session start failed: ${msg}`);
        this.emitState();
      }
      return this.getSnapshot();
    }
  }

  async stopSession() {
    this.clearErrorRecovery();
    if (
      this.phase === "idle" &&
      !this.backendChild &&
      !this.tunnelChild &&
      (!this.trackedTunnelChildren || this.trackedTunnelChildren.size === 0)
    ) {
      return this.getSnapshot();
    }
    this.stopTunnelWatchdog();
    this.generation += 1;
    this.phase = "disconnecting";
    this.phaseDetail = "正在关闭隧道与本地服务";
    this.emitState();

    await this.cleanupChildrenOnly();

    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.publicOrigin = "";
    this.activeProvider = "";
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.sessionPort = null;
    this.sessionSecret = "";
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.resetTailscaleStateForUi();
    this.writeAppLog("info", "Quick tunnel session stopped");
    this.emitState();
    return this.getSnapshot();
  }

  _registerTunnelChild(child) {
    if (!child) return child;
    if (!this.trackedTunnelChildren) {
      this.trackedTunnelChildren = new Set();
    }
    this.trackedTunnelChildren.add(child);
    this.tunnelChild = child;
    child.once("exit", () => {
      this.trackedTunnelChildren?.delete(child);
      if (child._cfEdgeRelay) {
        const relay = child._cfEdgeRelay;
        child._cfEdgeRelay = null;
        void relay.close?.().catch(() => {});
      }
    });
    return child;
  }

  async _terminateChildInstance(child) {
    if (!child) return;
    this.trackedTunnelChildren?.delete(child);
    if (this.tunnelChild === child) {
      this.tunnelChild = null;
    }
    if (this.backendChild === child) {
      this.backendChild = null;
    }
    if (child._cfEdgeRelay) {
      const relay = child._cfEdgeRelay;
      child._cfEdgeRelay = null;
      await relay.close?.().catch(() => {});
    }
    const alive = child.pid && child.exitCode == null && child.signalCode == null;
    if (!alive) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await this.killProcessTree(child.pid).catch(() => {});
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
  }

  async reapStaleConfigProcesses(configFilePath) {
    const cleanPath = String(configFilePath || "").trim();
    if (!cleanPath) return 0;
    const resolved = path.resolve(cleanPath);
    const excludePids = new Set(
      [process.pid, this.backendChild?.pid, this.cfAuthChild?.pid].filter((p) => Number.isFinite(p))
    );
    const pidsToKill = [];

    if (process.platform === "win32") {
      try {
        const psBin = path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe"
        );
        const psScript = [
          "$cfg = $env:__LMCP_REAP_CFG",
          "if (-not $cfg) { exit 0 }",
          "$cfgSlash = $cfg.Replace('\\', '/')",
          "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
          "  $_.CommandLine -and $_.Name -match '^(cloudflared|frpc|localmcp-tsfunnel|node|electron)(\\.exe)?$' -and (",
          "    $_.CommandLine.IndexOf($cfg, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or",
          "    $_.CommandLine.IndexOf($cfgSlash, [StringComparison]::OrdinalIgnoreCase) -ge 0",
          "  )",
          "} | ForEach-Object { Write-Output $_.ProcessId }",
        ].join("\n");
        const { stdout } = await execFileAsync(
          psBin,
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
          {
            env: { ...process.env, __LMCP_REAP_CFG: resolved },
            timeout: 5000,
            windowsHide: true,
          }
        );
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const pid = Number.parseInt(line.trim(), 10);
          if (Number.isFinite(pid) && pid > 0 && !excludePids.has(pid)) {
            pidsToKill.push(pid);
          }
        }
      } catch {}
    } else {
      try {
        const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,args="], {
          timeout: 4000,
          windowsHide: true,
        });
        for (const rawLine of String(stdout || "").split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || !line.includes(resolved)) continue;
          const m = line.match(/^(\d+)\s+(.+)$/);
          if (!m) continue;
          const pid = Number.parseInt(m[1], 10);
          const cmd = m[2];
          if (
            Number.isFinite(pid) &&
            pid > 0 &&
            !excludePids.has(pid) &&
            /\b(cloudflared|frpc|localmcp-tsfunnel|node|electron)\b/i.test(cmd)
          ) {
            pidsToKill.push(pid);
          }
        }
      } catch {}
    }

    for (const pid of pidsToKill) {
      this.writeAppLog("warn", `Reaping stale orphan tunnel process pid=${pid} matching ${path.basename(resolved)}`);
      await this.killProcessTree(pid).catch(() => {});
    }
    return pidsToKill.length;
  }

  async cleanupChildrenOnly() {
    this.stopTunnelWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.reconnectWaitSec = 0;
    this.stopBackendSse();
    this._wakeTailscaleRecheckWaiters();
    const backend = this.backendChild;
    this.backendChild = null;
    await Promise.all([
      this.killTunnelOnly(),
      this._terminateChildInstance(backend),
    ]);
    unregisterActiveInstancePort({
      coordDir: this.coordDir,
      instanceKey: this.dataDir,
      pid: process.pid,
    });
  }

  async notifyBackendReload(port, secret) {
    if (!port || !secret) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": secret },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  _triggerActiveBackendReload() {
    if (this.phase !== "connected" || !this.sessionPort || !this.sessionSecret) {
      return Promise.resolve(false);
    }
    const port = this.sessionPort;
    const secret = this.sessionSecret;
    this.writeSessionEnvFile(port, secret);
    const p = this.notifyBackendReload(port, secret)
      .then((ok) => {
        if (!this.disposed && this.phase === "connected" && this.sessionPort === port && this.sessionSecret === secret) {
          this.ensureBackendSse(port, secret);
          this.ensurePeerUiSse(port, secret);
        }
        return ok;
      })
      .finally(() => {
        if (this._pendingReloadPromise === p) {
          this._pendingReloadPromise = null;
        }
      });
    this._pendingReloadPromise = p;
    return p;
  }

  async waitForPendingReload() {
    if (this._pendingReloadPromise) {
      await this._pendingReloadPromise.catch(() => {});
    }
  }

  async spawnBackend(gen, port) {
    await this._disposeIdlePeerServices();
    if (this.disposed || this.generation !== gen) {
      throw new Error("本地 MCP 服务启动已取消");
    }
    if (this.publicOrigin && this.sessionSecret) {
      this.writeSessionEnvFile(port, this.sessionSecret, {
        tunnelMode: this.isSessionLocalMode() ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.isSessionLocalMode() ? "" : `${this.publicOrigin}/mcp`,
      });
    }
    const useElectronAsNode =
      Boolean(process.versions.electron) && (this.isBundled || !fs.existsSync(this.nodeBinary));
    const bin = useElectronAsNode ? process.execPath : this.nodeBinary;
    const bindHost = this.getBackendBindHost();
    this.backendBindHost = bindHost;
    const env = {
      ...process.env,
      DOTENV_CONFIG_PATH: this.sessionEnvPath,
      MCP_GUIDE_FILE: this.guidePath,
      PORT: String(port),
      HOST: bindHost,
      MCP_PATH: "/mcp",
      CONNECTION_MODE: this.isSessionLocalMode() ? "local" : this.settings.connectionMode,
      ...(this.instanceId ? { LOCALMCP_INSTANCE_ID: this.instanceId } : {}),
      FRP_PROXY_TYPE: String(this.settings.frpProxyType || "http").trim().toLowerCase() || "http",
      PRIMARY_SKILL_DIR: this.settings.primarySkillDir || "",
      DISABLED_SKILLS: (this.settings.disabledSkills || []).join(","),
      PINNED_SKILLS: (this.settings.pinnedSkills || []).join(","),
      DISABLED_SESSION_ENGINES: (this.settings.disabledSessionEngines || []).join(","),
      SECRET_KEY: this.sessionSecret,
      MCP_SERVER_NAME: String(this.settings.deviceName || "").trim(),
      UI_LANGUAGE: String(this.settings.language || "auto").trim(),
      DEFAULT_SHELL: normalizeDefaultShell(this.settings.defaultShell),
      LOCAL_CONTROL_ROOTS: this.settings.allowedRoots.join(path.delimiter),
      ALLOW_WRITES: this.settings.permissions.ALLOW_WRITES ? "1" : "0",
      ALLOW_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_UNSAFE_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_SCREENSHOT: this.settings.permissions.ALLOW_SCREENSHOT ? "1" : "0",
      ALLOW_OPEN: this.settings.permissions.ALLOW_OPEN ? "1" : "0",
      ALLOW_GUI: this.settings.permissions.ALLOW_GUI ? "1" : "0",
      ALLOW_APPLESCRIPT: this.settings.permissions.ALLOW_APPLESCRIPT ? "1" : "0",
      ALLOW_AGENTS: this.settings.permissions.ALLOW_AGENTS !== false ? "1" : "0",
      ALLOW_PUBLIC_SHARE: this.settings.allowPublicShare !== false ? "1" : "0",
      LOCALMCP_AGY_OFFICIAL_ACP_ONLY: this.settings.antigravityOfficialAcpOnly ? "1" : "0",
      FORCE_COLOR: "0",
    };
    if (useElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }

    const serverArgs = ["--optimize-for-size", "--max-old-space-size=192", path.join(this.rootDir, "src", "server.js")];
    const child = spawn(bin, serverArgs, {
      cwd: this.dataDir,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.backendChild = child;
    this.pipeChildLogs("backend", gen, child, this.serverLogPath);
    child.on("message", (msg) => {
      void this.handleBackendIpcMessage(child, msg);
    });

    child.once("exit", (code) => {
      if (this.generation !== gen || this.backendHotSwapping) return;
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (this.phase === "connected") {
        this.phase = "error";
        this.errorMessage = `本地 MCP 服务意外退出 (code=${code ?? 0})`;
        void this.cleanupChildrenOnly();
        this.emitState();
      }
    });

    const ready = await this.waitForHttpReady(`http://127.0.0.1:${port}/health`, 15000, gen, child);
    if (!ready || this.disposed || this.generation !== gen) {
      const earlyExit =
        child.exitCode !== null || child.signalCode !== null
          ? `exit=${child.exitCode ?? child.signalCode}`
          : "";
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        await this.killProcessTree(child.pid).catch(() => {});
        if (child.exitCode == null && child.signalCode == null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
      }
      if (this.disposed || this.generation !== gen) {
        throw new Error("本地 MCP 服务启动已取消");
      }
      if (earlyExit) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const tailLine = readLastNonEmptyLogLine(this.serverLogPath);
      const baseMsg = earlyExit ? `本地 MCP 服务启动前已退出 (${earlyExit})` : "本地 MCP 服务启动超时";
      throw new Error(tailLine ? `${baseMsg}: ${tailLine}` : baseMsg);
    }
  }

  async handleBackendIpcMessage(child, msg) {
    if (!msg || msg.type !== "mcp-supervisor-req" || !msg.requestId) return;
    const reply = (ok, payload) => {
      try {
        if (child.connected) {
          child.send({
            type: "mcp-supervisor-res",
            requestId: msg.requestId,
            ok,
            ...(ok ? { result: payload } : { error: payload }),
          });
        }
      } catch {}
    };

    try {
      this.syncSettingsFromDiskIfChanged({ emit: false });
      if (msg.mcpRuntime?.loadedCodeHash) {
        this.backendLoadedCodeHash = String(msg.mcpRuntime.loadedCodeHash);
      }

      const rawAction = String(msg.action || "status").trim().toLowerCase();
      const action = ["status", "check", "apply", "reload", "configure"].includes(rawAction)
        ? rawAction
        : "status";
      const hasAutoUpdateArg = typeof msg.autoUpdate === "boolean";
      const hasPolicyArg = typeof msg.policy === "string" && msg.policy.trim().length > 0;
      const hasNotifyArg = typeof msg.notifyAgentOnUpdate === "boolean";
      const langPref = String(msg.uiLanguage || this.settings.language || "auto");
      const liveHotSwapSupported = Boolean(this.isBundled && this.mode !== "dev");

      let configured = false;
      if (hasAutoUpdateArg || hasPolicyArg || hasNotifyArg) {
        const settingsPatch = {};
        if (hasPolicyArg) {
          settingsPatch.updatePolicy = normalizeUpdatePolicy(msg.policy);
        } else if (hasAutoUpdateArg) {
          settingsPatch.autoUpdate = Boolean(msg.autoUpdate);
        }
        if (hasNotifyArg) {
          settingsPatch.notifyAgentOnUpdate = Boolean(msg.notifyAgentOnUpdate);
        }
        this.saveSettings(settingsPatch);
        configured = true;
        this.emitState();
      }

      const currentPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);

      if (action === "configure") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: true,
          configured: true,
          state: upgradeInfo.state,
          policy: upgradeInfo.policy,
          autoUpdate: upgradeInfo.autoUpdate,
          notifyAgentOnUpdate: upgradeInfo.notifyAgentOnUpdate,
          lastNotifiedVersion: upgradeInfo.lastNotifiedVersion,
          activeTaskCount: upgradeInfo.activeTaskCount,
          justUpdated: upgradeInfo.justUpdated,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: `已持久化桌面更新策略：policy=${upgradeInfo.policy}, notifyAgentOnUpdate=${upgradeInfo.notifyAgentOnUpdate}。`,
        });
        return;
      }

      if (action === "status") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: true,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (action === "reload") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        const tunnelPreserved = this.phase === "connected";
        reply(true, {
          ok: true,
          reloading: true,
          mode: "desktop-ipc-reload",
          version: this.appVersion,
          port: this.sessionPort,
          tunnelPreserved,
          connectorUrlUnchanged: true,
          swapDelayMs: 200,
          state: upgradeInfo.state,
          policy: upgradeInfo.policy,
          autoUpdate: upgradeInfo.autoUpdate,
          notifyAgentOnUpdate: upgradeInfo.notifyAgentOnUpdate,
          skillsRefreshed: true,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: `正在原地平滑重载 MCP 后端子进程（端口 ${this.sessionPort || "local"} 与外层隧道保持不断连），200ms 后完成切换。`,
        });

        clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          if (this.disposed) return;
          const reloadPromise = this.reloadBackendInPlace().catch((err) => {
            this.writeAppLog("error", `In-place reloadBackendInPlace failed: ${err?.message || err}`);
          });
          this.activeReloadPromise = reloadPromise;
          reloadPromise.finally(() => {
            if (this.activeReloadPromise === reloadPromise) {
              this.activeReloadPromise = null;
            }
          });
        }, 200);
        this.reloadTimer.unref?.();
        return;
      }

      if (currentPolicy === "disabled" && !msg.force) {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        const isApply = action === "apply";
        reply(true, {
          ok: !isApply,
          updated: false,
          blocked: true,
          requiresForce: true,
          reason: "updates_disabled",
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message:
            "当前更新策略为 disabled（已关闭自动检查、下载与提醒）。如需恢复请先切换 policy，或传入 force=true 强制执行。",
        });
        return;
      }

      const info = await this.checkForUpdates({ silent: false, force: Boolean(msg.force) });
      const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);

      if (action === "check") {
        reply(true, {
          ok: !info.error,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (!info.hasUpdate && !msg.force) {
        reply(true, {
          ok: true,
          updated: false,
          alreadyLatest: true,
          mode: "desktop-ipc",
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (info.killSwitch) {
        reply(true, {
          ok: false,
          updated: false,
          blocked: true,
          reason: "kill_switch_active",
          mode: "desktop-ipc",
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: "远端更新通道当前处于安全熔断状态（killSwitch），已阻止自动更新。",
        });
        return;
      }

      if (!msg.force) {
        if (this.hasLocalCodeChanges(msg.mcpRuntime)) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: "local_code_modified_reload_required",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message:
              "检测到磁盘 src/ 存在未重载的本地代码改动（reloadRequired=true）。为防止覆盖本地定制代码，已拦截覆盖升级；如需重载本地代码请调用 action='reload'，确需强制覆盖远端版本请传入 force=true。",
          });
          return;
        }
        if (this.settings.autoUpdate === false) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: "auto_update_disabled",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message:
              "当前已禁用自动更新（autoUpdate=false）。为防止意外覆盖本地配置或改动，未直接执行升级；如确认要应用远端更新，请传入 force=true 调用 action='apply'。",
          });
          return;
        }
        const circuit = isUpdateBlockedByCircuit(this.dataDir, info.latestVersion);
        if (circuit.blocked) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: circuit.reason || "circuit_blocked",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message: `版本 v${info.latestVersion} 近期升级多次失败已触发退避熔断（${circuit.reason}）；如确需重试请传入 force=true。`,
          });
          return;
        }
      }

      let prep;
      try {
        prep = await this.downloadAndPrepareUpdate({ force: Boolean(msg.force) });
      } catch (dlErr) {
        reply(true, {
          ok: false,
          updated: false,
          retryable: true,
          reason: "full_installer_download_or_sha_failed",
          downloadUrl: info.downloadUrl,
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: dlErr instanceof Error ? dlErr.message : String(dlErr),
        });
        return;
      }
      if (prep?.cancelled) {
        const latestUpgrade = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: false,
          updated: false,
          cancelled: true,
          reason: "download_cancelled",
          ...latestUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: latestUpgrade,
          upgradeInfo: latestUpgrade,
          message: "更新包下载已取消，已保留断点文件供下次续传。",
        });
        return;
      }

      const previousVersion = this.appVersion;
      const targetVersion = info.latestVersion;
      const tunnelWillReconnect = this.phase === "connected";
      const freshUpgrade = this.buildUpgradeInfoSnapshot(langPref);

      if (!msg.force && freshUpgrade.activeTaskCount > 0) {
        reply(true, {
          ok: false,
          updated: false,
          downloaded: true,
          readyToApply: true,
          blocked: true,
          deferred: true,
          requiresForce: true,
          reason: "active_agent_tasks_running",
          activeTaskCount: freshUpgrade.activeTaskCount,
          mode: "full-installer-deferred",
          updateMode: "full",
          previousVersion,
          targetVersion,
          installerPath: prep.installerPath,
          sha256: prep.sha256 || "",
          ...freshUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: freshUpgrade,
          upgradeInfo: freshUpgrade,
          message: `v${targetVersion} 已校验就绪（state=ready_to_restart），但检测到 ${freshUpgrade.activeTaskCount} 个运行中的代理/后台任务，已延后重启以避免中断任务；可等待空闲自动生效或传入 force=true 确认重启。`,
        });
        return;
      }

      if (this.listenerCount("request-full-apply") > 0) {
        reply(true, {
          ok: true,
          updated: true,
          mode: "full-installer",
          updateMode: "full",
          previousVersion,
          targetVersion,
          installerPath: prep.installerPath,
          sha256: prep.sha256 || "",
          swapDelayMs: 350,
          tunnelWillReconnect,
          ...freshUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: freshUpgrade,
          upgradeInfo: freshUpgrade,
          message: `已校验 v${targetVersion} 全量安装包（SHA-256 验证通过），将在 350ms 后启动静默替换并自动恢复连接。`,
        });

        clearTimeout(this.hotSwapTimer);
        this.hotSwapTimer = setTimeout(() => {
          this.hotSwapTimer = null;
          if (this.disposed) return;
          this.emit("request-full-apply", prep);
        }, 350);
        this.hotSwapTimer.unref?.();
        return;
      }

      reply(true, {
        ok: true,
        updated: false,
        downloaded: true,
        readyToApply: true,
        mode: "full-installer-prepared",
        updateMode: "full",
        previousVersion,
        targetVersion,
        installerPath: prep.installerPath,
        sha256: prep.sha256 || "",
        ...freshUpgrade,
        mcpRuntime: msg.mcpRuntime || null,
        updateInfo: freshUpgrade,
        upgradeInfo: freshUpgrade,
        message: `已下载并校验 v${targetVersion} 全量安装包（${prep.installerPath}）。`,
      });
    } catch (err) {
      reply(false, err instanceof Error ? err.message : String(err));
    }
  }

  async reloadBackendInPlace() {
    if (this.disposed) return this.getSnapshot();
    this.syncSettingsFromDiskIfChanged({ emit: false });
    this.appVersion = this.readCurrentVersion();
    this.bootSrcHash = this.computeCurrentSrcHash();
    this.backendLoadedCodeHash = this.bootSrcHash;

    await this.discoverLocalTools({ autoSync: true, forceReloadMeshModule: true }).catch(() => {});

    if (this.phase === "connected" && this.sessionPort && this.sessionSecret && !this.disposed) {
      const swapGen = this.generation;
      this.backendHotSwapping = true;
      try {
        this.stopBackendSse();
        const oldChild = this.backendChild;
        const oldPid = oldChild?.pid;
        this.backendChild = null;
        try {
          if (oldChild?.connected) oldChild.disconnect();
        } catch {}
        if (oldPid) {
          await this.killProcessTree(oldPid);
          if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
          await new Promise((r) => setTimeout(r, 150));
        }
        if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
        this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
        await this.spawnBackend(swapGen, this.sessionPort);
        if (this.disposed || this.generation !== swapGen) {
          await this.cleanupChildrenOnly();
          return this.getSnapshot();
        }
        this.ensureBackendSse(this.sessionPort, this.sessionSecret);
        this.writeAppLog(
          "info",
          `In-place reloaded MCP backend v${this.appVersion} on port ${this.sessionPort} preserving tunnel ${this.publicOrigin || "local"}`
        );
      } finally {
        this.backendHotSwapping = false;
      }
    }

    if (!this.disposed) {
      this.emitState();
    }
    return this.getSnapshot();
  }

  hasCloudflareCert() {
    return fs.existsSync(path.join(os.homedir(), ".cloudflared", "cert.pem"));
  }

  tryAdoptDownloadedCloudflareCert(opts = {}) {
    const res = adoptDownloadedCloudflareCert(opts);
    if (res.adopted) {
      this.writeAppLog("info", `Adopted browser-downloaded Cloudflare cert into ${res.certPath}`);
    }
    return res;
  }

  readCloudflareCertMeta() {
    const certPath = path.join(os.homedir(), ".cloudflared", "cert.pem");
    if (!fs.existsSync(certPath)) return null;
    try {
      const raw = fs.readFileSync(certPath, "utf8");
      const m = raw.match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/);
      if (!m) return null;
      const decoded = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ""), "base64").toString("utf8"));
      return {
        zoneID: String(decoded?.zoneID || "").trim(),
        accountID: String(decoded?.accountID || "").trim(),
        apiToken: String(decoded?.apiToken || "").trim(),
      };
    } catch {
      return null;
    }
  }

  async detectActiveSystemProxy(options = {}) {
    if (this.detectSystemProxyFn) {
      try {
        return await this.detectSystemProxyFn(options);
      } catch {
        return null;
      }
    }
    if (this.hasActiveTunInterfaceFn()) {
      return null;
    }
    try {
      return await detectSystemProxy({
        ...options,
        electronResolveProxy: this.resolveElectronProxyFn,
      });
    } catch {
      return null;
    }
  }

  async fetchPublicUrl(input, init = {}) {
    return await this._publicFetch(input, init);
  }

  async resolveCloudflareZoneInfo({ force = false } = {}) {
    const meta = this.readCloudflareCertMeta();
    if (!meta?.zoneID || !meta?.apiToken) {
      return { zoneName: this.settings.cfAuthZoneName || "", zoneID: "" };
    }
    if (!force && this.settings.cfAuthZoneId === meta.zoneID && this.settings.cfAuthZoneName) {
      return { zoneName: this.settings.cfAuthZoneName, zoneID: meta.zoneID };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await this.fetchPublicUrl(`https://api.cloudflare.com/client/v4/zones/${meta.zoneID}`, {
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${meta.apiToken}`,
          Accept: "application/json",
        },
      });
      if (!res.ok) return { zoneName: this.settings.cfAuthZoneName || "", zoneID: meta.zoneID };
      const data = await res.json();
      const zoneName = String(data?.result?.name || "").trim().toLowerCase();
      if (!zoneName) return { zoneName: this.settings.cfAuthZoneName || "", zoneID: meta.zoneID };

      const hasSavedPrefix =
        this.settings.cfAuthPrefix !== undefined && this.settings.cfAuthPrefix !== null;
      const prefix = hasSavedPrefix
        ? sanitizeCfAuthPrefixInput(this.settings.cfAuthPrefix, {
            maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
          })
        : (this._suggestedCfPrefix || this.getDefaultCfAuthPrefix());
      const currentHost = String(this.settings.cfAuthHostname || "").trim().toLowerCase();
      const hostMatchesZone =
        Boolean(currentHost) && (currentHost === zoneName || currentHost.endsWith(`.${zoneName}`));
      const nextHost = hostMatchesZone
        ? currentHost
        : (prefix ? `${prefix}.${zoneName}` : zoneName);
      const nextPatch = {
        cfAuthZoneId: meta.zoneID,
        cfAuthZoneName: zoneName,
        cfAuthHostname: nextHost,
      };
      if (!hostMatchesZone && !hasSavedPrefix) {
        nextPatch.cfAuthPrefix = prefix;
      }
      this.saveSettings(nextPatch);
      this.emitState();
      return { zoneName, zoneID: meta.zoneID, hostname: nextHost };
    } finally {
      clearTimeout(timer);
    }
  }

  cancelCloudflareAuth() {
    if (this.cfAuthChild) {
      try {
        this.cfAuthChild.kill();
      } catch {}
      this.cfAuthChild = null;
    }
    this.cfAuthLoginUrl = "";
    this.emitState();
    return { ok: true };
  }

  async authorizeCloudflareLogin({ reset = false } = {}) {
    const cfBin = this.resolveCloudflaredBinary();
    const certPath = path.join(this.cfConfigDir || path.join(os.homedir(), ".cloudflared"), "cert.pem");
    if (reset && fs.existsSync(certPath)) {
      this.clearCloudflareAuthTunnelState();
      try {
        fs.unlinkSync(certPath);
      } catch {}
    }
    this.cancelCloudflareAuth();
    const sysProxy = await this.detectActiveSystemProxy({ targetUrl: "https://dash.cloudflare.com" });
    const loginEnv = sysProxy ? buildProxyTunnelEnv(sysProxy) : buildCleanTunnelEnv();
    const startedAt = Date.now();
    return await new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(cfBin, ["tunnel", "login"], {
        cwd: this.dataDir,
        env: loginEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.cfAuthChild = child;
      let errText = "";
      const inspectChunk = (chunk) => {
        const text = chunk.toString();
        errText += text;
        const urlMatch = text.match(/https:\/\/dash\.cloudflare\.com\/[^\s"'<>]+/i);
        if (urlMatch && urlMatch[0] !== this.cfAuthLoginUrl) {
          this.cfAuthLoginUrl = urlMatch[0];
          this.emitState();
        }
      };
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        stream.on("data", inspectChunk);
      }
      const finishSuccess = async () => {
        this.cfAuthChild = null;
        this.cfAuthLoginUrl = "";
        let zoneInfo = { zoneName: "", hostname: this.settings.cfAuthHostname || "" };
        try {
          zoneInfo = await this.resolveCloudflareZoneInfo({ force: true });
        } catch {}
        this.emitState();
        this.emit("cf-auth-succeeded", zoneInfo);
        resolve({ ok: true, ...zoneInfo });
      };
      const poll = setInterval(() => {
        if (settled) return;
        if (!this.hasCloudflareCert()) {
          this.tryAdoptDownloadedCloudflareCert({ startedAt });
        }
        if (this.hasCloudflareCert()) {
          settled = true;
          clearInterval(poll);
          setTimeout(() => {
            try {
              child.kill();
            } catch {}
          }, 800);
          void finishSuccess();
        }
      }, 500);
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearInterval(poll);
          this.cfAuthChild = null;
          this.cfAuthLoginUrl = "";
          this.emitState();
          reject(err);
        }
      });
      child.once("exit", (code) => {
        clearInterval(poll);
        if (settled) return;
        settled = true;
        this.cfAuthChild = null;
        this.cfAuthLoginUrl = "";
        const adoptRes = this.hasCloudflareCert()
          ? { adopted: false }
          : this.tryAdoptDownloadedCloudflareCert({ startedAt });
        if (this.hasCloudflareCert() && (code === 0 || adoptRes.adopted)) {
          void finishSuccess();
        } else {
          this.emitState();
          reject(new Error(errText.trim().slice(-140) || "Cloudflare 浏览器授权未完成"));
        }
      });
    });
  }

  async testFrpConnection({ serverAddr, serverPort } = {}) {
    this.syncSettingsFromDiskIfChanged({ emit: true });
    const host = String(serverAddr ?? this.settings.frpServerAddr ?? "").trim();
    const port = Number(serverPort ?? this.settings.frpServerPort) || 7000;
    if (!host) {
      throw new Error("请先填写 FRP 服务器地址");
    }
    const start = Date.now();
    return await new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch {}
        resolve(result);
      };
      sock.setTimeout(5000);
      sock.once("connect", () => finish({ ok: true, latencyMs: Date.now() - start, host, port }));
      sock.once("timeout", () => finish({ ok: false, error: `连接超时 (${host}:${port})` }));
      sock.once("error", (err) => finish({ ok: false, error: err?.message || `无法连接到 ${host}:${port}` }));
    });
  }

  importFrpConfigFromFile(filePath) {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseSimpleFrpToml(content);
    if (!parsed.serverAddr) {
      return { found: false, error: "文件中未识别到 serverAddr / server_addr" };
    }
    return { found: true, ...parsed, sourceName: path.basename(filePath) };
  }

  releaseActiveTunnelLease() {
    if (this.activeTunnelLease) {
      try {
        this.activeTunnelLease.release();
      } catch {}
      this.activeTunnelLease = null;
    }
  }

  acquireFixedTunnelLease(provider, params = {}, port = 0) {
    this.releaseActiveTunnelLease();
    const meta = buildFixedTunnelResourceKeys({ provider, ...params });
    if (!meta.keys.length) return null;
    const res = acquireTunnelLease({
      coordDir: this.coordDir,
      provider,
      displayTarget: meta.displayTarget,
      keys: meta.keys,
      owner: {
        pid: process.pid,
        instanceId: this.instanceId || "desktop:default",
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
        mode: "desktop",
      },
    });
    if (!res.ok) {
      throw res.error;
    }
    this.activeTunnelLease = res.lease;
    return res.lease;
  }

  buildTunnelConflictNotice(conflictErr, downgradedTo) {
    const provider = String(conflictErr?.provider || "");
    const displayTarget = String(conflictErr?.displayTarget || provider || "");
    const holderPid = Number(conflictErr?.conflict?.ownerPid) || 0;
    const holderInstanceId = String(conflictErr?.conflict?.ownerInstanceId || "");
    const copy = this.getLocalizedCopy?.() || this._uiCopyMod?.getUiCopy?.(this.settings?.language || "auto");
    const tpl = copy?.desktop?.tunnelConflictNotice || {
      bodyQuick: "固定隧道 {target} 正被本机另一实例占用（PID {pid}），已保留原连接并将当前实例切换为独立临时隧道。",
      bodyLocal: "固定隧道 {target} 正被本机另一实例占用（PID {pid}），已保留原连接并将当前实例安全降级为仅本机模式。",
    };
    const rawBody = downgradedTo === "local" ? tpl.bodyLocal : tpl.bodyQuick;
    const message = String(rawBody || "")
      .replace(/\{target\}/g, displayTarget)
      .replace(/\{pid\}/g, String(holderPid || "?"));
    return {
      provider,
      displayTarget,
      holderPid,
      holderInstanceId,
      downgradedTo,
      message,
    };
  }

  async killTunnelOnly() {
    const targets = Array.from(
      new Set([...(this.trackedTunnelChildren || []), this.tunnelChild].filter(Boolean))
    );
    this.tunnelChild = null;
    this.trackedTunnelChildren?.clear();
    if (targets.length > 0) {
      await Promise.all(targets.map((child) => this._terminateChildInstance(child)));
    }
    this.releaseActiveTunnelLease();
  }

  getAutoProviderOrder(tunActive = hasActiveTunInterface()) {
    const order = [];
    if (this.hasCloudflareCert() && String(this.settings.cfAuthHostname || "").trim()) {
      order.push("cloudflare_auth");
    }
    if (this.isTailscaleFunnelAutoReady()) {
      order.push("tailscale_funnel");
    }
    if (isFrpConfigReady(this.settings)) {
      order.push("frp_custom");
    }
    order.push("localhost_run", "cloudflare_quick");
    if (!tunActive) {
      order.push("tunnl_gg");
    }
    return order;
  }

  getProviderLabel(id) {
    const map = {
      auto: "智能路由",
      tunnl_gg: "Tunnl.gg",
      localhost_run: "localhost.run",
      cloudflare_quick: "CF 临时隧道",
      cloudflare_auth: "CF 账号授权",
      frp_custom: "自定义 FRP",
      tailscale_funnel: "Tailscale Funnel",
    };
    return map[id] || id;
  }

  readTunnelRuntimeState() {
    if (!this.tunnelStatePath || !fs.existsSync(this.tunnelStatePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.tunnelStatePath, "utf8").replace(/^\uFEFF/, ""));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  writeTunnelRuntimeState(payload) {
    if (!this.tunnelStatePath) return false;
    const clean =
      payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload } : {};
    if (Object.keys(clean).length === 0) {
      try {
        fs.rmSync(this.tunnelStatePath, { force: true });
        return true;
      } catch {
        return false;
      }
    }
    try {
      fs.mkdirSync(path.dirname(this.tunnelStatePath), { recursive: true });
      const tmp = `${this.tunnelStatePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.tunnelStatePath);
      return true;
    } catch {
      return false;
    }
  }

  isValidCloudflareCredentialsFile(credFile, expectedTunnelId = "") {
    const cleanPath = String(credFile || "").trim();
    if (!cleanPath || !fs.existsSync(cleanPath)) return false;
    try {
      const raw = fs.readFileSync(cleanPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const fileTunnelId = String(parsed.TunnelID || parsed.tunnel_id || "").trim();
      const expected = String(expectedTunnelId || "").trim();
      if (expected && fileTunnelId && fileTunnelId.toLowerCase() !== expected.toLowerCase()) {
        return false;
      }
      const hasSecretOrAccount = Boolean(
        String(parsed.TunnelSecret || parsed.tunnel_secret || "").trim() ||
          String(parsed.AccountTag || parsed.account_tag || "").trim()
      );
      return Boolean(fileTunnelId || hasSecretOrAccount);
    } catch {
      return false;
    }
  }

  getCloudflareAuthTunnelState() {
    const state = this.readTunnelRuntimeState();
    const entry = state?.cloudflareAuth;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    return entry;
  }

  getReusableCloudflareAuthTunnelState(tunnelName, hostname) {
    const entry = this.getCloudflareAuthTunnelState();
    if (!entry) return null;
    const cleanName = String(tunnelName || "").trim();
    const cleanHost = String(hostname || "").trim().toLowerCase();
    const entryName = String(entry.tunnelName || "").trim();
    const entryHost = String(entry.hostname || "").trim().toLowerCase();
    const tunnelId = String(entry.tunnelId || "").trim();
    const credentialsFile = String(entry.credentialsFile || "").trim();
    if (!cleanName || !cleanHost || !tunnelId || !credentialsFile) return null;
    if (entryName !== cleanName || entryHost !== cleanHost) return null;
    if (!this.isValidCloudflareCredentialsFile(credentialsFile, tunnelId)) return null;
    return {
      tunnelName: entryName,
      tunnelId,
      credentialsFile,
      hostname: String(entry.hostname || "").trim(),
      verifiedAt: Number(entry.verifiedAt) || 0,
    };
  }

  saveCloudflareAuthTunnelState({ tunnelName, tunnelId, credentialsFile, hostname, now = Date.now() } = {}) {
    const cleanName = String(tunnelName || "").trim();
    const cleanId = String(tunnelId || "").trim();
    const cleanCred = String(credentialsFile || "").trim();
    const cleanHost = String(hostname || "").trim();
    if (!cleanName || !cleanId || !cleanCred || !cleanHost) return false;
    const existing = this.readTunnelRuntimeState() || {};
    return this.writeTunnelRuntimeState({
      ...existing,
      cloudflareAuth: {
        tunnelName: cleanName,
        tunnelId: cleanId,
        credentialsFile: cleanCred,
        hostname: cleanHost,
        verifiedAt: now,
      },
    });
  }

  clearCloudflareAuthTunnelState() {
    const existing = this.readTunnelRuntimeState();
    if (!existing || !("cloudflareAuth" in existing)) return false;
    const next = { ...existing };
    delete next.cloudflareAuth;
    return this.writeTunnelRuntimeState(next);
  }

  findLocalCloudflareAuthFallback(tunnelName, cfDir, { bypassTunnelCache = false } = {}) {
    if (bypassTunnelCache) return null;
    const cleanName = String(tunnelName || "").trim();
    if (!cleanName) return null;
    const cached = this.getCloudflareAuthTunnelState();
    if (
      cached &&
      String(cached.tunnelName || "").trim() === cleanName &&
      String(cached.tunnelId || "").trim() &&
      this.isValidCloudflareCredentialsFile(cached.credentialsFile, cached.tunnelId)
    ) {
      return {
        tunnelId: String(cached.tunnelId).trim(),
        credentialsFile: String(cached.credentialsFile).trim(),
        source: "tunnel-state",
      };
    }

    const cfgPath = this.artifactDir ? path.join(this.artifactDir, "cf-auth-session.yml") : "";
    if (cfgPath && fs.existsSync(cfgPath)) {
      try {
        const ymlText = fs.readFileSync(cfgPath, "utf8");
        const nameMatch = ymlText.match(/^#\s*tunnel-name:\s*([^\r\n]+)$/m);
        const recordedName = nameMatch ? String(nameMatch[1] || "").trim() : "";
        if (!recordedName || recordedName === cleanName) {
          const idMatch = ymlText.match(/^tunnel:\s*([^\r\n#]+)$/m);
          const cfgTunnelId = idMatch ? String(idMatch[1] || "").trim() : "";
          if (cfgTunnelId) {
            const credMatch = ymlText.match(/^credentials-file:\s*([^\r\n#]+)$/m);
            const candidateCred = credMatch
              ? String(credMatch[1] || "").trim()
              : path.join(cfDir, `${cfgTunnelId}.json`);
            if (this.isValidCloudflareCredentialsFile(candidateCred, cfgTunnelId)) {
              return {
                tunnelId: cfgTunnelId,
                credentialsFile: candidateCred,
                source: "cf-auth-session.yml",
              };
            }
          }
        }
      } catch {
        // Ignore malformed legacy session yaml.
      }
    }
    return null;
  }

  getPreferredCloudflareProtocol(now = Date.now()) {
    const state = this.readTunnelRuntimeState();
    if (!state) return CLOUDFLARE_TUNNEL_PROTOCOL;
    const proto = String(state.preferredCloudflareProtocol || "").trim().toLowerCase();
    const expiresAt = Number(state.expiresAt);
    if (proto === "http2" && Number.isFinite(expiresAt) && expiresAt > now) {
      return "http2";
    }
    if (proto) {
      this.clearCloudflareProtocolPreference();
    }
    return CLOUDFLARE_TUNNEL_PROTOCOL;
  }

  rememberCloudflareProtocolPreference(
    protocol,
    { reason = "", ttlMs = this.cfProtocolPrefTtlMs, now = Date.now() } = {}
  ) {
    if (protocol !== "http2") {
      this.clearCloudflareProtocolPreference();
      return false;
    }
    if (!this.tunnelStatePath) return false;
    const safeTtlMs =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Number(ttlMs)
        : CLOUDFLARE_PROTOCOL_PREF_TTL_MS;
    const existing = this.readTunnelRuntimeState() || {};
    const payload = {
      ...existing,
      preferredCloudflareProtocol: "http2",
      updatedAt: now,
      expiresAt: now + safeTtlMs,
      reason: String(reason || ""),
    };
    return this.writeTunnelRuntimeState(payload);
  }

  clearCloudflareProtocolPreference() {
    if (!this.tunnelStatePath) return false;
    const existing = this.readTunnelRuntimeState();
    if (!existing) {
      try {
        fs.rmSync(this.tunnelStatePath, { force: true });
        return true;
      } catch {
        return false;
      }
    }
    const next = { ...existing };
    delete next.preferredCloudflareProtocol;
    delete next.updatedAt;
    delete next.expiresAt;
    delete next.reason;
    return this.writeTunnelRuntimeState(next);
  }

  redactProxyUrl(rawUrl) {
    const text = String(rawUrl || "").trim();
    if (!text) return "";
    try {
      const parsed = new URL(text);
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
      }
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/i, "$1");
    }
  }

  getPreferredCloudflareProxyMode(proxyInfo, now = Date.now()) {
    const state = this.readTunnelRuntimeState();
    const activeProxyUrl = this.redactProxyUrl(proxyInfo?.primaryUrl);
    if (!state) return "direct";
    const mode = String(state.preferredCloudflareProxyMode || "").trim().toLowerCase();
    const savedProxyUrl = this.redactProxyUrl(state.preferredCloudflareProxyUrl);
    const expiresAt = Number(state.proxyPrefExpiresAt);
    if (!activeProxyUrl) {
      if (mode) this.clearCloudflareProxyMode();
      return "direct";
    }
    if (
      (mode === "control_plane" || mode === "edge_relay") &&
      savedProxyUrl === activeProxyUrl &&
      Number.isFinite(expiresAt) &&
      expiresAt > now
    ) {
      return mode;
    }
    if (mode) {
      this.clearCloudflareProxyMode();
    }
    return "direct";
  }

  rememberCloudflareProxyMode(
    mode,
    proxyInfo,
    { reason = "", ttlMs = this.cfProxyPrefTtlMs, now = Date.now() } = {}
  ) {
    const activeProxyUrl = this.redactProxyUrl(proxyInfo?.primaryUrl);
    if ((mode !== "control_plane" && mode !== "edge_relay") || !activeProxyUrl) {
      this.clearCloudflareProxyMode();
      return false;
    }
    if (!this.tunnelStatePath) return false;
    const safeTtlMs =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Number(ttlMs)
        : CLOUDFLARE_PROXY_PREF_TTL_MS;
    const existing = this.readTunnelRuntimeState() || {};
    const payload = {
      ...existing,
      preferredCloudflareProxyMode: mode,
      preferredCloudflareProxyUrl: activeProxyUrl,
      proxyPrefUpdatedAt: now,
      proxyPrefExpiresAt: now + safeTtlMs,
      proxyPrefReason: String(reason || ""),
    };
    return this.writeTunnelRuntimeState(payload);
  }

  clearCloudflareProxyMode() {
    if (!this.tunnelStatePath) return false;
    const existing = this.readTunnelRuntimeState();
    if (!existing) return true;
    const next = { ...existing };
    delete next.preferredCloudflareProxyMode;
    delete next.preferredCloudflareProxyUrl;
    delete next.proxyPrefUpdatedAt;
    delete next.proxyPrefExpiresAt;
    delete next.proxyPrefReason;
    return this.writeTunnelRuntimeState(next);
  }

  async _connectSingleTunnelProvider(candidate, gen, port, secret, verifyDetail = "正在验证公网端到端握手", providerOptions = {}) {
    const isCf = candidate === "cloudflare_auth" || candidate === "cloudflare_quick" || candidate === "cloudflare";
    const autoProbeMs = Math.max(
      100,
      Number(this.cfAutoProbeTimeoutMs) > 0 ? Number(this.cfAutoProbeTimeoutMs) : CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
    );

    const attemptWithProtocol = async (protocol, attemptOpts = {}) => {
      let spawnedChild = null;
      const tunnelStartedAt = Date.now();
      const effectiveProxyMode = attemptOpts.proxyMode || "direct";
      const effectiveSystemProxy = attemptOpts.systemProxy || null;
      const effectiveProtocol = effectiveProxyMode === "edge_relay" ? "http2" : protocol;
      const useFastAutoProbe = Boolean(
        isCf && effectiveProtocol === "auto" && attemptOpts.fastAutoProbe !== false
      );
      const baseTimeoutMs =
        candidate === "cloudflare_auth"
          ? this.cfAuthRegisterTimeoutMs || 25000
          : this.cfQuickRegisterTimeoutMs || 35000;
      const registerTimeoutMs = attemptOpts.registerTimeoutMs
        ? attemptOpts.registerTimeoutMs
        : useFastAutoProbe
        ? Math.min(baseTimeoutMs, autoProbeMs)
        : undefined;
      try {
        const origin = await this.spawnTunnelByProvider(candidate, gen, port, {
          ...providerOptions,
          protocol: effectiveProtocol,
          ...(effectiveProxyMode !== "direct" ? { proxyMode: effectiveProxyMode } : {}),
          ...(effectiveSystemProxy ? { systemProxy: effectiveSystemProxy } : {}),
          ...(registerTimeoutMs ? { registerTimeoutMs } : {}),
          onChild: (c) => {
            spawnedChild = c;
          },
        });
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        this.publicOrigin = origin;
        this.phaseDetail = verifyDetail;
        this.emitState();
        const verifyOptions = useFastAutoProbe
          ? {
              tunnelStartedAt,
              unregisteredProbeTimeoutMs: registerTimeoutMs || autoProbeMs,
            }
          : undefined;
        await (verifyOptions
          ? this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret, verifyOptions)
          : this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret));
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        if (candidate === "cloudflare_auth" && spawnedChild?._cfAuthTunnelInfo) {
          this.saveCloudflareAuthTunnelState(spawnedChild._cfAuthTunnelInfo);
        }
        return origin;
      } catch (err) {
        err.cfTunnelRegistered = Boolean(err.cfTunnelRegistered || spawnedChild?._tunnelRegistered);
        err.cfQuicFailure = Boolean(err.cfQuicFailure || spawnedChild?._cfQuicFailure);
        err.cfProxyMode = effectiveProxyMode;
        if (spawnedChild?._cfEnteredTunnelRun && !err.cfControlPlaneError) {
          err.cfEnteredTunnelRun = true;
        }
        await this.killTunnelOnly();
        throw err;
      }
    };

    if (!isCf) {
      return await attemptWithProtocol(CLOUDFLARE_TUNNEL_PROTOCOL);
    }

    const systemProxy = await this.detectActiveSystemProxy({ targetUrl: "https://api.cloudflare.com" });
    const preferredProtocol = this.getPreferredCloudflareProtocol();
    const initialProtocol = preferredProtocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    if (initialProtocol === "http2") {
      this.writeAppLog("info", `Cloudflare ${candidate} using remembered http2 protocol preference`);
    }

    const rememberedProxyMode = this.getPreferredCloudflareProxyMode(systemProxy);
    if (rememberedProxyMode !== "direct" && systemProxy) {
      this.writeAppLog(
        "info",
        `Cloudflare ${candidate} using remembered system proxy mode (${rememberedProxyMode} via ${this.redactProxyUrl(systemProxy.primaryUrl)})`
      );
      try {
        return await attemptWithProtocol(
          rememberedProxyMode === "edge_relay" ? "http2" : initialProtocol,
          {
            proxyMode: rememberedProxyMode,
            systemProxy,
            fastAutoProbe: rememberedProxyMode !== "edge_relay" && initialProtocol === "auto",
          }
        );
      } catch (rememberedErr) {
        const rememberedMsg = String(rememberedErr instanceof Error ? rememberedErr.message : rememberedErr || "");
        if (
          this.generation !== gen ||
          rememberedErr?.isTunnelLeaseConflict ||
          isCloudflareRateLimitError(rememberedMsg)
        ) {
          throw rememberedErr;
        }
        this.clearCloudflareProxyMode();
        this.writeAppLog(
          "warn",
          `Cloudflare ${candidate} failed on remembered proxy mode ${rememberedProxyMode} (${rememberedMsg}); cleared preference and retrying standard path`
        );
      }
    }

    const runDirectProtocolChain = async () => {
      try {
        const origin = await attemptWithProtocol(initialProtocol, {
          fastAutoProbe: initialProtocol === "auto",
          ...(systemProxy ? { systemProxy } : {}),
        });
        if (initialProtocol === "auto" && origin) {
          const curState = this.readTunnelRuntimeState();
          if (curState?.preferredCloudflareProtocol) {
            this.clearCloudflareProtocolPreference();
          }
        }
        return origin;
      } catch (err) {
        const msg = String(err instanceof Error ? err.message : err || "");
        const isNonProtocolError = isCloudflareControlPlaneOrNonProtocolError(err, msg);

        if (initialProtocol === "http2") {
          if (this.generation !== gen || isNonProtocolError) {
            throw err;
          }
          this.clearCloudflareProtocolPreference();
          this.writeAppLog(
            "warn",
            `Cloudflare ${candidate} failed on remembered http2 protocol (${msg}); cleared http2 preference and falling back to auto`
          );
          return await attemptWithProtocol("auto", {
            fastAutoProbe: false,
            ...(systemProxy ? { systemProxy } : {}),
          });
        }

        const shouldFallbackHttp2 =
          CLOUDFLARE_TUNNEL_PROTOCOL === "auto" &&
          this.generation === gen &&
          !err?.cfTunnelRegistered &&
          !isNonProtocolError &&
          (Boolean(err?.cfQuicFailure) || Boolean(err?.cfTimeout) || /注册超时|暂未就绪|quic|timeout|udp/i.test(msg));
        if (!shouldFallbackHttp2) {
          throw err;
        }
        this.writeAppLog(
          "warn",
          `Cloudflare ${candidate} stalled on auto protocol before registration (${msg}); retrying with http2`
        );
        const origin = await attemptWithProtocol("http2", {
          ...(systemProxy ? { systemProxy } : {}),
        });
        if (origin && this.generation === gen) {
          this.rememberCloudflareProtocolPreference("http2", {
            reason: `auto_quic_fallback:${candidate}`,
          });
          this.writeAppLog(
            "info",
            `Remembered Cloudflare http2 protocol preference after pre-registration fallback succeeded (${candidate})`
          );
        }
        return origin;
      }
    };

    try {
      return await runDirectProtocolChain();
    } catch (directErr) {
      const directMsg = String(directErr instanceof Error ? directErr.message : directErr || "");
      if (
        this.generation !== gen ||
        !systemProxy ||
        !isCloudflareProxyFallbackEligibleError(directErr, directMsg)
      ) {
        throw directErr;
      }

      // If cloudflare_auth control plane already ran with systemProxy and still failed, don't duplicate list/create calls.
      if (directErr?.cfControlPlaneError && directErr?.cfUsedControlPlaneProxy) {
        throw directErr;
      }

      let lastProxyErr = directErr;

      // Stage A: proxy control-plane API calls while letting cloudflared dial edge directly (useful when 443 is blocked but 7844 direct works).
      if (candidate !== "cloudflare_auth" && !directErr?.cfUsedControlPlaneProxy) {
        const controlProto = directErr?.cfQuicFailure ? "http2" : initialProtocol;
        this.writeAppLog(
          "warn",
          `Cloudflare ${candidate} failed directly (${directMsg}); retrying with system proxy control-plane (${this.redactProxyUrl(systemProxy.primaryUrl)}, protocol=${controlProto})`
        );
        try {
          const origin = await attemptWithProtocol(controlProto, {
            proxyMode: "control_plane",
            systemProxy,
            fastAutoProbe: controlProto === "auto",
          });
          if (origin && this.generation === gen) {
            this.rememberCloudflareProxyMode("control_plane", systemProxy, {
              reason: `system_proxy_control_plane:${candidate}`,
            });
          }
          return origin;
        } catch (cpErr) {
          lastProxyErr = cpErr;
          const cpMsg = String(cpErr instanceof Error ? cpErr.message : cpErr || "");
          if (
            this.generation !== gen ||
            !isCloudflareProxyFallbackEligibleError(cpErr, cpMsg)
          ) {
            throw cpErr;
          }
        }
      }

      // Stage B: proxy both control-plane AND edge connections via local TCP CONNECT/SOCKS5 relay (--edge + --protocol http2).
      if (!lastProxyErr?.cfControlPlaneError) {
        const lastMsg = String(lastProxyErr instanceof Error ? lastProxyErr.message : lastProxyErr || "");
        this.writeAppLog(
          "warn",
          `Cloudflare ${candidate} edge connection failed directly (${lastMsg}); retrying via local system-proxy edge relay (${this.redactProxyUrl(systemProxy.primaryUrl)})`
        );
        try {
          const origin = await attemptWithProtocol("http2", {
            proxyMode: "edge_relay",
            systemProxy,
            fastAutoProbe: false,
          });
          if (origin && this.generation === gen) {
            this.rememberCloudflareProxyMode("edge_relay", systemProxy, {
              reason: `system_proxy_edge_relay:${candidate}`,
            });
          }
          return origin;
        } catch (relayErr) {
          this.writeAppLog(
            "warn",
            `Cloudflare ${candidate} system-proxy edge relay failed: ${relayErr?.message || relayErr}`
          );
          throw directErr;
        }
      }

      throw lastProxyErr;
    }
  }

  async connectAndVerifyTunnel(provider, gen, port, secret) {
    const handleConflictFallback = async (conflictErr) => {
      this.writeAppLog("warn", `Fixed tunnel lease conflict: ${conflictErr.message}`);
      await this.killTunnelOnly();
      if (this.generation !== gen) return "";
      if (this.allowQuickFallbackOnConflict) {
        const cfBin = this.resolveCloudflaredBinary?.() || "";
        const hasCfBin = Boolean(cfBin && (path.isAbsolute(cfBin) ? fs.existsSync(cfBin) : true));
        if (hasCfBin) {
          this.phaseDetail = "固定隧道已被占用 · 正在切换为独立临时隧道";
          this.emitState();
          try {
            const origin = await this._connectSingleTunnelProvider(
              "cloudflare_quick",
              gen,
              port,
              secret,
              "正在验证独立临时隧道握手",
              { fastAutoProbe: true }
            );
            this.activeProvider = "cloudflare_quick";
            const notice = this.buildTunnelConflictNotice(conflictErr, "cloudflare_quick");
            this.tunnelConflictNotice = notice;
            this.emit("tunnel-conflict-downgrade", notice);
            return origin;
          } catch (qErr) {
            this.writeAppLog("warn", `Quick tunnel fallback after conflict failed: ${qErr?.message || qErr}`);
            await this.killTunnelOnly();
          }
        }
      }
      this.sessionForcedLocal = true;
      this.activeProvider = "local";
      const notice = this.buildTunnelConflictNotice(conflictErr, "local");
      this.tunnelConflictNotice = notice;
      this.emit("tunnel-conflict-downgrade", notice);
      return `http://127.0.0.1:${port}`;
    };

    if (provider !== "auto") {
      this.activeProvider = provider;
      try {
        return await this._connectSingleTunnelProvider(provider, gen, port, secret, "正在验证公网端到端握手");
      } catch (err) {
        if (err?.isTunnelLeaseConflict && this.generation === gen) {
          return await handleConflictFallback(err);
        }
        throw err;
      }
    }

    const candidates = this.getAutoProviderOrder();
    let lastError = "";
    let lastConflictErr = null;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (this.generation !== gen) {
        await this.killTunnelOnly();
        return "";
      }
      const label = this.getProviderLabel(candidate);
      this.phaseDetail = `智能路由 · 尝试 ${label} (${idx + 1}/${candidates.length})`;
      this.emitState();
      try {
        const origin = await this._connectSingleTunnelProvider(
          candidate,
          gen,
          port,
          secret,
          `智能路由 · 验证 ${label}`,
          candidate === "tailscale_funnel" ? { interactiveGuide: false, warmupTimeoutMs: 25000 } : {}
        );
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        this.activeProvider = candidate;
        this.writeAppLog("info", `Smart route selected ${candidate} -> ${origin}`);
        if (lastConflictErr) {
          const notice = this.buildTunnelConflictNotice(lastConflictErr, candidate);
          this.tunnelConflictNotice = notice;
          this.emit("tunnel-conflict-downgrade", notice);
        }
        return origin;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err?.isTunnelLeaseConflict) {
          lastConflictErr = err;
        }
        this.writeAppLog("warn", `Smart route candidate ${candidate} failed: ${lastError}`);
        await this.killTunnelOnly();
      }
    }
    if (lastConflictErr && this.generation === gen) {
      this.sessionForcedLocal = true;
      this.activeProvider = "local";
      const notice = this.buildTunnelConflictNotice(lastConflictErr, "local");
      this.tunnelConflictNotice = notice;
      this.emit("tunnel-conflict-downgrade", notice);
      return `http://127.0.0.1:${port}`;
    }
    throw new Error(`智能路由全部通道不可用: ${lastError || "请检查网络"}`);
  }

  async spawnTunnelByProvider(provider, gen, port, options = {}) {
    await this.killTunnelOnly();
    if (provider === "tunnl_gg") {
      return await this.spawnTunnlGgTunnel(gen, port);
    }
    if (provider === "cloudflare_auth") {
      return await this.spawnCloudflareAuthTunnel(gen, port, options);
    }
    if (provider === "tailscale_funnel") {
      return await this.spawnTailscaleFunnelTunnel(gen, port, options);
    }
    if (provider === "frp_custom") {
      return await this.spawnFrpCustomTunnel(gen, port);
    }
    if (provider === "localhost_run") {
      return await this.spawnLocalhostRunTunnel(gen, port);
    }
    if (provider === "cloudflare" || provider === "cloudflare_quick") {
      return await this.spawnQuickTunnelAndWaitOrigin(gen, port, options);
    }
    throw new Error(`暂未启用隧道提供方: ${provider}`);
  }

  async spawnFrpCustomTunnel(gen, port) {
    const publicOrigin = normalizePublicOrigin(this.settings.frpPublicUrl);
    if (!publicOrigin) {
      throw new Error("请在系统设置中填写 FRP 对应的公网 HTTPS 地址");
    }

    const proxyName = `mcp-local-control-${crypto.randomBytes(2).toString("hex")}`;
    const toml = buildFrpcToml(this.settings, port, proxyName);

    const frpLease = this.acquireFixedTunnelLease("frp_custom", {
      frpServerAddr: this.settings.frpServerAddr,
      frpServerPort: this.settings.frpServerPort,
      frpProxyType: this.settings.frpProxyType,
      frpRemotePort: this.settings.frpRemotePort,
      frpCustomDomain: this.settings.frpCustomDomain,
      frpSubdomain: this.settings.frpSubdomain,
      frpPublicUrl: publicOrigin,
    }, port);

    const frpcBin = await ensureFrpcBinary({
      binDir: this.binDir,
      dataDir: this.dataDir,
      onProgress: (msg) => {
        if (this.generation !== gen) return;
        this.phaseDetail = msg;
        this.emitState();
      },
    });
    if (this.generation !== gen) return "";

    this.phaseDetail = "正在启动自定义 FRP 隧道";
    this.emitState();

    const cfgPath = path.join(this.artifactDir, "frpc-session.toml");
    fs.writeFileSync(cfgPath, toml, "utf8");
    await this.reapStaleConfigProcesses(cfgPath);
    if (this.generation !== gen) return "";

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("自定义 FRP 隧道连接超时，请检查服务器地址、端口与 Token"));
        }
      }, 25000);

      child = spawn(frpcBin, ["-c", cfgPath], {
        cwd: this.dataDir,
        env: buildCleanTunnelEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this._registerTunnelChild(child);
      frpLease?.renew?.({ childPid: child.pid, port });

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        if (/error|failed|doesn't match|already used|refused|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (/start proxy success/i.test(line) && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(publicOrigin);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 frpc 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `FRP 隧道退出 (code=${code ?? 1})`;
          if (/token.*doesn't match|authorization failed/i.test(lastErrLine)) {
            reason = "FRP Token 校验失败，请检查鉴权密钥";
          } else if (/already used/i.test(lastErrLine)) {
            reason = "FRP 远端端口或域名已被占用，请更换后重试";
          } else if (/login to server failed/i.test(lastErrLine)) {
            reason = "无法连接 FRP 服务端，请检查地址与端口";
          } else if (lastErrLine) {
            reason = `FRP 连接失败: ${lastErrLine.slice(0, 80)}`;
          }
          reject(new Error(reason));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "frp_custom", "自定义 FRP 隧道已断开");
        }
      });
    });
  }

  _wakeTailscaleRecheckWaiters() {
    if (!this._tailscaleRecheckWaiters) return;
    for (const resolveFn of Array.from(this._tailscaleRecheckWaiters)) {
      this._tailscaleRecheckWaiters.delete(resolveFn);
      try {
        resolveFn();
      } catch {}
    }
  }

  resetTailscaleStateForUi() {
    this._wakeTailscaleRecheckWaiters();
    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: String(this.tailscaleState?.fqdn || this.settings?.tailscaleLastFqdn || "").trim(),
      tailscaleIPs: Array.isArray(this.tailscaleState?.tailscaleIPs)
        ? [...this.tailscaleState.tailscaleIPs]
        : [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: Boolean(this.tailscaleState?.coldStartNote),
    };
  }

  recheckTailscaleFunnel() {
    if (this.tailscaleState?.step === "cert_pending") {
      this.tailscaleState = {
        ...this.tailscaleState,
        step: "cert_provisioning",
        errorCode: "",
        errorMessage: "",
      };
      this.phaseDetail = "正在自动签发 HTTPS 证书，首次约 15–30 秒…";
    }
    this._wakeTailscaleRecheckWaiters();
    this.emitState();
    return { ok: true, snapshot: this.getSnapshot() };
  }

  async installTailscaleFunnelExtension(options = {}) {
    if (this._tailscaleDownloadPromise) {
      return await this._tailscaleDownloadPromise;
    }
    const runInstall = async () => {
      this.tailscaleDownloadState = {
        downloading: true,
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        stage: "downloading",
        message: "正在准备下载 Tailscale Funnel 扩展包",
        error: "",
      };
      this.emitState();
      try {
        const binPath = await ensureTsfunnelBinary({
          binDir: this.binDir,
          dataDir: this.dataDir,
          env: this.getTsfunnelEnv(),
          baseUrl: options.baseUrl,
          downloadUrl: options.downloadUrl,
          checksumsUrl: options.checksumsUrl,
          expectedSha256: options.expectedSha256,
          fetchFn: options.fetchFn,
          onProgress: (prog = {}) => {
            this.tailscaleDownloadState = {
              downloading: prog.stage !== "ready",
              progress: Number(prog.percent) || 0,
              downloadedBytes: Number(prog.downloadedBytes) || 0,
              totalBytes: Number(prog.totalBytes) || 0,
              stage: String(prog.stage || "downloading"),
              message: String(prog.message || ""),
              error: "",
            };
            this.emitState();
          },
        });
        this.tailscaleDownloadState = {
          downloading: false,
          progress: 100,
          downloadedBytes: this.tailscaleDownloadState.downloadedBytes,
          totalBytes: this.tailscaleDownloadState.totalBytes,
          stage: "ready",
          message: "Tailscale Funnel 扩展包已就绪",
          error: "",
        };
        this.saveSettings({ tailscaleEnabled: true });
        this.emitState();
        return { ok: true, path: binPath, ...this.getTailscaleFunnelStatus(), snapshot: this.getSnapshot() };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.tailscaleDownloadState = {
          downloading: false,
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          stage: "error",
          message: "",
          error: msg,
        };
        this.emitState();
        throw err;
      }
    };

    const p = runInstall().finally(() => {
      if (this._tailscaleDownloadPromise === p) {
        this._tailscaleDownloadPromise = null;
      }
    });
    this._tailscaleDownloadPromise = p;
    return await p;
  }

  async removeTailscaleFunnelExtension({ removeState = false } = {}) {
    if (
      (this.activeProvider === "tailscale_funnel" || this.settings.tunnelProvider === "tailscale_funnel") &&
      this.phase !== "idle"
    ) {
      await this.stopSession();
    }
    const res = removeTsfunnelBinary({
      dataDir: this.dataDir,
      removeState: Boolean(removeState),
      stateDir: this.tsfunnelStateDir,
    });
    const patch = { tailscaleEnabled: false };
    if (this.settings.tunnelProvider === "tailscale_funnel") {
      patch.tunnelProvider = "auto";
    }
    if (removeState) {
      patch.tailscaleLastFqdn = "";
    }
    this.saveSettings(patch);
    this.resetTailscaleStateForUi();
    if (removeState) {
      this.tailscaleState.fqdn = "";
      this.tailscaleState.tailscaleIPs = [];
      this.tailscaleState.coldStartNote = false;
    }
    this.emitState();
    return { ...res, ...this.getTailscaleFunnelStatus(), snapshot: this.getSnapshot() };
  }

  classifyTailscaleWarmupError(err) {
    const parts = [
      err?.code,
      err?.cause?.code,
      err?.message,
      err?.cause?.message,
    ]
      .filter(Boolean)
      .map((s) => String(s));
    const joined = parts.join(" ");
    if (
      /\b(ENOTFOUND|EAI_AGAIN|ESERVFAIL|NXDOMAIN)\b/i.test(joined) ||
      /getaddrinfo|could not resolve|dns/i.test(joined)
    ) {
      return "dns_provisioning";
    }
    return "cert_provisioning";
  }

  isFakeIpAddress(ip) {
    return /^198\.(?:18|19)\.\d{1,3}\.\d{1,3}$/.test(String(ip || "").trim());
  }

  async resolvePublicIpv4ViaDoH(hostname, { fetchFn = null, timeoutMs = 6000 } = {}) {
    const cleanHost = String(hostname || "").trim().replace(/\.$/, "");
    if (!cleanHost) return [];
    const doFetch = typeof fetchFn === "function" ? fetchFn : fetch;
    const endpoints = [
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(cleanHost)}&type=A`,
      `https://dns.google/resolve?name=${encodeURIComponent(cleanHost)}&type=A`,
    ];
    for (const url of endpoints) {
      try {
        const resp = await doFetch(url, {
          method: "GET",
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp || !resp.ok) continue;
        const json = await resp.json().catch(() => null);
        const ips = Array.from(
          new Set(
            (Array.isArray(json?.Answer) ? json.Answer : [])
              .filter((a) => Number(a?.type) === 1 && typeof a?.data === "string")
              .map((a) => a.data.trim())
              .filter((ip) => net.isIPv4(ip) && !this.isFakeIpAddress(ip))
          )
        );
        if (ips.length > 0) return ips;
      } catch {}
    }
    return [];
  }

  probeHttpsViaDirectIp(ip, hostname, reqPath = "/health", { timeoutMs = 20000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new Error("aborted"));
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (signal) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
        fn(val);
      };
      const req = https.request(
        {
          host: ip,
          port: 443,
          path: reqPath,
          method: "GET",
          servername: hostname,
          headers: { Host: hostname },
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          const status = Number(res.statusCode) || 0;
          done(resolve, { ok: status >= 200 && status < 300, status });
        }
      );
      const onAbort = () => {
        req.destroy(signal?.reason || new Error("aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("timeout", () => {
        req.destroy(new Error(`direct IP ${ip} HTTPS probe timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => done(reject, err));
      req.end();
    });
  }

  async warmUpTailscaleFunnelPublicEndpoint(gen, origin, child, options = {}) {
    const interactiveGuide = options.interactiveGuide !== false;
    const pollMs = Math.max(10, Number(options.pollIntervalMs) || this.tsfunnelWarmupPollMs || 3000);
    const initialWindowMs = Math.max(
      pollMs,
      Number(options.warmupTimeoutMs) || this.tsfunnelWarmupTimeoutMs || 75000
    );
    const probeTimeoutMs = Math.max(5000, Number(options.probeTimeoutMs) || 20000);
    const systemProxy =
      options.systemProxy !== undefined
        ? options.systemProxy
        : await detectSystemProxy({ env: process.env }).catch(() => null);
    const proxyAwareFetch = createProxyAwareFetch({
      getProxy: async () => systemProxy,
      timeoutMs: probeTimeoutMs,
    });
    let cachedDohIps = [];
    const probeFn =
      typeof options.probeFn === "function"
        ? options.probeFn
        : typeof this.tsfunnelProbeFn === "function"
        ? this.tsfunnelProbeFn
        : async (targetUrl, { signal } = {}) => {
            const parsed = new URL(targetUrl);
            const hostname = parsed.hostname;
            const reqPath = `${parsed.pathname || "/health"}${parsed.search || ""}`;

            // Detect TUN FakeIP (198.18.0.0/15) before attempting default DNS fetch so we bypass hijacked handshakes immediately.
            let resolvedFakeIp = false;
            try {
              const lookedUp = await dns.lookup(hostname, { family: 4 });
              if (lookedUp?.address && this.isFakeIpAddress(lookedUp.address)) {
                resolvedFakeIp = true;
              }
            } catch {}

            let primaryErr = null;
            if (!resolvedFakeIp) {
              try {
                const resp = await proxyAwareFetch(targetUrl, {
                  method: "GET",
                  redirect: "manual",
                  signal,
                });
                await resp.body?.cancel?.().catch(() => {});
                if (resp.status >= 200 && resp.status < 300) {
                  return { ok: true, status: resp.status };
                }
                primaryErr = new Error(`HTTP ${resp.status}`);
              } catch (err) {
                primaryErr = err;
              }
            }

            if (cachedDohIps.length === 0) {
              cachedDohIps = await this.resolvePublicIpv4ViaDoH(hostname, {
                fetchFn: proxyAwareFetch,
                timeoutMs: 6000,
              });
            }
            if (cachedDohIps.length > 0) {
              let lastDohErr = null;
              for (const ip of cachedDohIps) {
                try {
                  const directRes = await this.probeHttpsViaDirectIp(ip, hostname, reqPath, {
                    timeoutMs: probeTimeoutMs,
                    signal,
                  });
                  if (directRes.ok) {
                    return directRes;
                  }
                  lastDohErr = new Error(`HTTP ${directRes.status}`);
                } catch (err) {
                  lastDohErr = err;
                }
              }
              if (lastDohErr) throw lastDohErr;
            }
            if (primaryErr) throw primaryErr;
            throw new Error(`DNS lookup for ${hostname} returned FakeIP and DoH fallback had no public IPv4`);
          };

    const waitNextPollOrRecheck = (delayMs) =>
      new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this._tailscaleRecheckWaiters.delete(finish);
          resolve();
        };
        this._tailscaleRecheckWaiters.add(finish);
        const timer = setTimeout(finish, delayMs);
        timer.unref?.();
      });

    const waitManualRecheck = () =>
      new Promise((resolve) => {
        const finish = () => {
          this._tailscaleRecheckWaiters.delete(finish);
          resolve();
        };
        this._tailscaleRecheckWaiters.add(finish);
      });

    const isChildDead = () =>
      !child || child.exitCode !== null || child.signalCode !== null;

    let windowDeadline = Date.now() + initialWindowMs;
    let attempt = 0;

    while (this.generation === gen && !this.disposed) {
      if (isChildDead()) {
        throw new Error("Tailscale Funnel 进程在公网域名预热期间退出");
      }

      attempt += 1;
      let probeOk = false;
      let nextStep = "cert_provisioning";
      let lastDetail = "";

      try {
        const res = await probeFn(`${origin}/health`, {
          signal: AbortSignal.timeout(probeTimeoutMs),
          attempt,
        });
        if (res && (res.ok || (Number(res.status) >= 200 && Number(res.status) < 300))) {
          probeOk = true;
        } else {
          lastDetail = res?.status ? `HTTP ${res.status}` : "probe not ready";
          nextStep = "cert_provisioning";
        }
      } catch (err) {
        lastDetail = err?.cause?.message || err?.message || "probe error";
        nextStep = this.classifyTailscaleWarmupError(err);
      }

      if (this.generation !== gen || this.disposed) return false;
      if (probeOk) {
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "ready",
          authUrl: "",
          errorCode: "",
          errorMessage: "",
          probeAttempt: attempt,
          lastProbeAt: new Date().toISOString(),
          coldStartNote: attempt > 1 || Boolean(this.tailscaleState?.coldStartNote),
        };
        this.emitState();
        return true;
      }

      if (Date.now() >= windowDeadline) {
        if (!interactiveGuide) {
          throw new Error(`Tailscale Funnel 公网域名或 HTTPS 证书尚未就绪 (${lastDetail || nextStep})`);
        }
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "cert_pending",
          authUrl: "",
          errorCode: "cert_pending",
          errorMessage: lastDetail,
          probeAttempt: attempt,
          lastProbeAt: new Date().toISOString(),
          guidanceActive: true,
          coldStartNote: true,
        };
        this.phaseDetail = "域名/证书仍在生效中";
        this.emitState();
        await waitManualRecheck();
        if (this.generation !== gen || this.disposed) return false;
        windowDeadline = Date.now() + Math.min(initialWindowMs, 35000);
        continue;
      }

      this.tailscaleState = {
        ...this.tailscaleState,
        step: nextStep,
        authUrl: "",
        errorCode: "",
        errorMessage: "",
        probeAttempt: attempt,
        lastProbeAt: new Date().toISOString(),
        guidanceActive: Boolean(interactiveGuide),
        coldStartNote: true,
      };
      this.phaseDetail =
        nextStep === "dns_provisioning"
          ? "正在签发公网域名…"
          : "正在自动签发 HTTPS 证书，首次约 15–30 秒…";
      this.emitState();

      await waitNextPollOrRecheck(pollMs);
    }
    return false;
  }

  async spawnTailscaleFunnelTunnel(gen, port, options = {}) {
    const interactiveGuide = options.interactiveGuide !== false;
    const hostname = this.getEffectiveTsfunnelHostname();
    const tsLease = this.acquireFixedTunnelLease("tailscale_funnel", {
      tsHostname: hostname,
      tsStateDir: this.tsfunnelStateDir,
    }, port);
    let tsBin = resolveTsfunnelBinary({
      binDir: this.binDir,
      dataDir: this.dataDir,
      env: this.getTsfunnelEnv(),
    });
    if (!tsBin) {
      if (!interactiveGuide) {
        throw new Error("未安装 Tailscale Funnel 扩展包");
      }
      this.phaseDetail = "正在下载 Tailscale Funnel 扩展包";
      this.emitState();
      const installed = await this.installTailscaleFunnelExtension();
      tsBin = installed.path;
    }
    if (this.generation !== gen) return "";

    fs.mkdirSync(this.tsfunnelStateDir, { recursive: true });
    await this.reapStaleConfigProcesses(this.tsfunnelStateDir).catch(() => {});
    if (this.generation !== gen) return "";

    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: String(this.settings?.tailscaleLastFqdn || "").trim(),
      tailscaleIPs: [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: false,
    };
    this.phaseDetail = "正在连接 Tailscale 网络";
    this.emitState();

    const systemProxy = await detectSystemProxy({ env: process.env }).catch(() => null);
    const spawned = await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      let startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("Tailscale Funnel 启动超时，请检查网络连接"));
        }
      }, this.tsfunnelStartupTimeoutMs);

      const clearStartupTimer = () => {
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimer = null;
        }
      };

      const args = [
        "--hostname",
        hostname,
        "--state-dir",
        this.tsfunnelStateDir,
        "--target",
        `http://127.0.0.1:${port}`,
        "--retry-interval",
        "3s",
      ];

      const tsEnv = systemProxy
        ? buildProxyTunnelEnv(buildCleanTunnelEnv(), systemProxy)
        : buildCleanTunnelEnv();
      const tsAuthKey = String(this.settings?.tailscaleAuthKey || process.env.TS_AUTHKEY || "").trim();
      if (tsAuthKey) {
        tsEnv.TS_AUTHKEY = tsAuthKey;
      }

      child = this.tsfunnelSpawnFn(tsBin, args, {
        cwd: this.dataDir,
        env: tsEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this._registerTunnelChild(child);
      tsLease?.renew?.({ childPid: child.pid, port });
      options.onChild?.(child);

      let lastErrMsg = "";

      const handleEvent = (ev) => {
        if (!ev || typeof ev !== "object" || this.generation !== gen) return;
        if (ev.event === "cert_ready") {
          this.writeAppLog("info", `Tailscale Funnel certificate provisioned for ${ev.fqdn || hostname}`);
          this._wakeTailscaleRecheckWaiters();
          return;
        }
        if (ev.event === "auth_url" && ev.url) {
          clearStartupTimer();
          if (!interactiveGuide) {
            if (!settled) {
              settled = true;
              void this._terminateChildInstance(child);
              reject(new Error("Tailscale 尚未完成登录授权"));
            }
            return;
          }
          this.tailscaleState = {
            ...this.tailscaleState,
            step: "auth_login",
            authUrl: String(ev.url).trim(),
            errorCode: "",
            errorMessage: "",
            guidanceActive: true,
          };
          this.phaseDetail = "请在浏览器登录 Tailscale 账号";
          this.emitState();
          return;
        }

        if (ev.event === "connected") {
          const fqdn = String(ev.fqdn || "").trim().replace(/\.$/, "");
          const ips = Array.isArray(ev.tailscaleIPs) ? ev.tailscaleIPs : [];
          this.tailscaleState = {
            ...this.tailscaleState,
            fqdn: fqdn || this.tailscaleState.fqdn,
            tailscaleIPs: ips,
            authUrl: "",
          };
          if (fqdn && fqdn !== this.settings.tailscaleLastFqdn) {
            this.saveSettings({ tailscaleLastFqdn: fqdn, tailscaleEnabled: true });
          }
          this.phaseDetail = "正在检测 Tailscale HTTPS 与 Funnel 状态";
          this.emitState();
          return;
        }

        if (ev.event === "error") {
          const code = String(ev.code || "other").trim();
          const msg = String(ev.message || "").trim();
          if (msg) lastErrMsg = msg;
          if (code === "https_disabled" || code === "funnel_disabled") {
            clearStartupTimer();
            if (!interactiveGuide) {
              if (!settled) {
                settled = true;
                void this._terminateChildInstance(child);
                reject(new Error(msg || `Tailscale Funnel 未就绪 (${code})`));
              }
              return;
            }
            const step = code === "https_disabled" ? "enable_https" : "enable_funnel";
            this.tailscaleState = {
              ...this.tailscaleState,
              step,
              authUrl: "",
              errorCode: code,
              errorMessage: msg,
              probeAttempt: (Number(this.tailscaleState?.probeAttempt) || 0) + 1,
              lastProbeAt: new Date().toISOString(),
              guidanceActive: true,
            };
            this.phaseDetail =
              code === "https_disabled"
                ? "请在 Tailscale 控制台开启 MagicDNS 与 HTTPS"
                : "请在 Tailscale 控制台开启 Funnel 权限";
            this.emitState();
            return;
          }
          if (!settled) {
            settled = true;
            clearStartupTimer();
            void this._terminateChildInstance(child);
            reject(new Error(msg || "Tailscale Funnel 启动失败"));
          }
          return;
        }

        if (ev.event === "ready" && ev.url) {
          clearStartupTimer();
          let origin = "";
          let fqdn = "";
          try {
            const parsed = new URL(String(ev.url).trim());
            origin = parsed.origin;
            fqdn = parsed.hostname;
          } catch {}
          if (!origin) return;
          child._tunnelRegistered = true;
          this.tailscaleState = {
            ...this.tailscaleState,
            fqdn: fqdn || this.tailscaleState.fqdn,
            authUrl: "",
            errorCode: "",
            errorMessage: "",
          };
          if (fqdn) {
            this.saveSettings({ tailscaleLastFqdn: fqdn, tailscaleEnabled: true });
          }
          if (!settled) {
            settled = true;
            resolve({ origin, child });
          }
        }
      };

      let prevLoggedSignature = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const trimmed = String(line || "").trim();
        if (!trimmed) return;
        if (trimmed.startsWith("{")) {
          try {
            const ev = JSON.parse(trimmed);
            if (ev && typeof ev === "object" && ev.event) {
              const sig = `${ev.event}:${ev.code || ""}:${ev.url || ""}`;
              if (sig !== prevLoggedSignature) {
                prevLoggedSignature = sig;
              }
              handleEvent(ev);
              return;
            }
          } catch {}
        }
        if (/error|failed|denied|timeout/i.test(trimmed)) {
          lastErrMsg = trimmed;
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearStartupTimer();
          reject(new Error(`启动 localmcp-tsfunnel 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        this._wakeTailscaleRecheckWaiters();
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearStartupTimer();
          reject(
            new Error(
              lastErrMsg
                ? `Tailscale Funnel 退出: ${lastErrMsg.slice(0, 120)}`
                : `Tailscale Funnel 意外退出 (code=${code ?? 1})`
            )
          );
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "tailscale_funnel", "Tailscale Funnel 隧道已断开");
        }
      });
    });

    if (this.generation !== gen) {
      await this.killTunnelOnly();
      return "";
    }

    await this.warmUpTailscaleFunnelPublicEndpoint(gen, spawned.origin, spawned.child, {
      interactiveGuide,
      warmupTimeoutMs: options.warmupTimeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      probeFn: options.probeFn,
    });
    if (this.generation !== gen) {
      await this.killTunnelOnly();
      return "";
    }
    return spawned.origin;
  }

  _getConnectCopy() {
    try {
      return this._uiCopyMod?.getUiCopy?.(this.settings?.language || "auto")?.desktop?.connect || null;
    } catch {
      return null;
    }
  }

  scheduleTunnelReconnect(gen, provider, reason) {
    if (this.generation !== gen) return;
    this.stopTunnelWatchdog();
    const targetMode = this.settings.tunnelProvider === "auto" ? "auto" : provider;
    const delays = this.reconnectDelaysMs || [2000, 4000, 8000, 16000, 30000, 60000];
    const attempt = (this.reconnectAttempt || 0) + 1;
    const connectCopy = this._getConnectCopy();
    if (attempt > delays.length) {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
      this.phase = "error";
      this.phaseDetail = "";
      const exhaustedTpl = connectCopy?.reconnectExhausted || "自动重连失败 ({max}/{max})";
      this.errorMessage = `${reason}（${exhaustedTpl.replace(/\{max\}/g, String(delays.length))}）`;
      void this.cleanupChildrenOnly();
      if (!this.disposed && this.settings.connectionMode !== "local") {
        this.autoRecoverableError = true;
        this.scheduleErrorRecovery(reason);
      }
      this.emitState();
      return;
    }
    this.reconnectAttempt = attempt;
    const baseWaitMs = delays[attempt - 1];
    const jitterFactor =
      this.reconnectJitterRatio > 0 ? 1 + (Math.random() * 2 - 1) * this.reconnectJitterRatio : 1;
    const waitMs = Math.max(10, Math.round(baseWaitMs * jitterFactor));
    const waitSec = Math.max(1, Math.round(waitMs / 1000));
    this.reconnectWaitSec = waitSec;
    this.phase = "connecting";
    const reconnectTpl = connectCopy?.reconnecting || "重连 {attempt}/{max} · {sec}s";
    this.phaseDetail = reconnectTpl
      .replace("{attempt}", String(attempt))
      .replace("{max}", String(delays.length))
      .replace("{sec}", String(waitSec));
    this.writeAppLog(
      "warn",
      `Scheduling tunnel reconnect (${targetMode}, attempt ${attempt}/${delays.length}, base=${baseWaitMs}ms, wait=${waitMs}ms): ${reason}`
    );
    this.emitState();

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.generation !== gen || !this.sessionPort) return;
      try {
        await this.killTunnelOnly();
        if (this.generation !== gen || !this.sessionPort) return;
        const origin = await this.connectAndVerifyTunnel(targetMode, gen, this.sessionPort, this.sessionSecret);
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return;
        }
        this.reconnectAttempt = 0;
        this.reconnectWaitSec = 0;
        this.publicOrigin = origin;
        this.writeSessionEnvFile(this.sessionPort, this.sessionSecret, {
          tunnelMode: this.activeProvider || "cloudflare_quick",
          publicMcpUrl: origin ? `${origin}/mcp` : "",
        });
        await this.notifyBackendReload(this.sessionPort, this.sessionSecret);
        this.phase = "connected";
        this.phaseDetail = "";
        this.errorMessage = "";
        this.startTunnelWatchdog(gen);
        this.writeAppLog("info", `Tunnel auto-reconnected on ${origin} (${this.activeProvider})`);
        this.emitState();
      } catch (err) {
        await this.killTunnelOnly();
        if (this.generation !== gen) return;
        this.scheduleTunnelReconnect(gen, targetMode, err.message || reason);
      }
    }, waitMs);
    this.reconnectTimer.unref?.();
  }

  clearErrorRecovery() {
    if (this.errorRecoveryTimer) {
      clearTimeout(this.errorRecoveryTimer);
      this.errorRecoveryTimer = null;
    }
    this.autoRecoverableError = false;
    this.errorRecoveryAttempt = 0;
  }

  scheduleErrorRecovery(reason = "") {
    if (this.disposed || !this.autoRecoverableError || this.settings.connectionMode === "local") {
      return;
    }
    if (this.errorRecoveryTimer) {
      clearTimeout(this.errorRecoveryTimer);
      this.errorRecoveryTimer = null;
    }
    const baseWaitMs = Math.max(10, Number(this.errorRecoveryIntervalMs) || 180000);
    const attemptCount = Math.max(0, Number(this.errorRecoveryAttempt || 0));
    const scaledBaseMs =
      baseWaitMs >= 10_000
        ? Math.min(30 * 60 * 1000, baseWaitMs * Math.pow(2, Math.min(attemptCount, 3)))
        : baseWaitMs;
    const jitterFactor =
      this.reconnectJitterRatio > 0 ? 1 + (Math.random() * 2 - 1) * this.reconnectJitterRatio : 1;
    const waitMs = Math.max(10, Math.round(scaledBaseMs * jitterFactor));
    const nextAttempt = attemptCount + 1;
    this.writeAppLog(
      "warn",
      `[Watchdog] Scheduling low-frequency auto-recovery #${nextAttempt} (base=${scaledBaseMs}ms, wait=${waitMs}ms): ${reason || this.errorMessage || "tunnel_error"}`
    );
    this.errorRecoveryTimer = setTimeout(() => {
      this.errorRecoveryTimer = null;
      void this.triggerAutoRecoveryFromError("error_recovery_timer").catch((err) => {
        this.writeAppLog("warn", `[Watchdog] Low-frequency auto-recovery error: ${err?.message || err}`);
      });
    }, waitMs);
    this.errorRecoveryTimer.unref?.();
  }

  async triggerAutoRecoveryFromError(trigger = "error_recovery_timer") {
    if (
      this.disposed ||
      this._errorRecoveryInFlight ||
      !this.autoRecoverableError ||
      this.phase !== "error" ||
      this.settings.connectionMode === "local"
    ) {
      return { handled: false, phase: this.phase };
    }
    if (this.errorRecoveryTimer) {
      clearTimeout(this.errorRecoveryTimer);
      this.errorRecoveryTimer = null;
    }
    this._errorRecoveryInFlight = true;
    this.errorRecoveryAttempt = (this.errorRecoveryAttempt || 0) + 1;
    const attempt = this.errorRecoveryAttempt;
    this.writeAppLog(
      "info",
      `[Watchdog] Auto-recovery attempt #${attempt} (${trigger}); restarting tunnel session`
    );
    try {
      await this.startSession({ _autoRecover: true });
      const recovered = this.phase === "connected";
      if (!recovered && !this.disposed && this.autoRecoverableError && this.phase === "error") {
        this.scheduleErrorRecovery(this.errorMessage || `auto_recovery_${trigger}_failed`);
      }
      return { handled: true, phase: this.phase, recovered, attempt };
    } catch (err) {
      if (!this.disposed && this.autoRecoverableError && this.phase === "error") {
        this.scheduleErrorRecovery(err?.message || `auto_recovery_${trigger}_error`);
      }
      return { handled: true, phase: this.phase, recovered: false, attempt, error: err?.message || String(err) };
    } finally {
      this._errorRecoveryInFlight = false;
    }
  }

  async spawnTunnlGgTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();
    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("Tunnl.gg 隧道建立超时，请检查网络"));
        }
      }, 30000);

      child = spawn(
        sshBin,
        [
          "-n",
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-R",
          `80:127.0.0.1:${port}`,
          "proxy.tunnl.gg",
        ],
        {
          cwd: this.dataDir,
          env: buildCleanTunnelEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this._registerTunnelChild(child);

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/[a-zA-Z0-9.-]+\.tunnl\.gg\b/);
        if (match && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Tunnl.gg 通道退出 (code=${code ?? 1})`));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "tunnl_gg", "Tunnl.gg 通道已断开");
        }
      });
    });
  }

  async spawnCloudflareAuthTunnel(gen, port, options = {}) {
    const proxyMode = options.proxyMode || "direct";
    const systemProxy =
      options.systemProxy !== undefined
        ? options.systemProxy
        : await this.detectActiveSystemProxy({ targetUrl: "https://api.cloudflare.com" });
    const useEdgeRelay = Boolean(systemProxy && proxyMode === "edge_relay");
    const useControlPlaneProxy = Boolean(systemProxy);
    const protocol = useEdgeRelay || options.protocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    const markControlPlaneError = (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err || "Cloudflare 控制面准备失败"));
      wrapped.cfControlPlaneError = true;
      wrapped.cfEnteredTunnelRun = false;
      wrapped.cfUsedControlPlaneProxy = useControlPlaneProxy;
      return wrapped;
    };

    const hostname = String(this.settings.cfAuthHostname || "").trim();
    let tunnelName = String(this.settings.cfAuthTunnelName || "mcp-local-control").trim() || "mcp-local-control";
    let cfLease = this.acquireFixedTunnelLease("cloudflare_auth", {
      hostname,
      cfTunnelName: tunnelName,
    }, port);

    if (!this.hasCloudflareCert()) {
      this.phaseDetail = "请在浏览器中点击授权 (仅此一次)";
      this.emitState();
      try {
        await this.authorizeCloudflareLogin();
      } catch (err) {
        throw markControlPlaneError(err);
      }
      if (this.generation !== gen) return "";
    }
    if (!hostname) {
      throw markControlPlaneError(new Error("请在设置中填写一次绑定域名"));
    }

    const cfBin = this.resolveCloudflaredBinary();
    const cfDir = this.cfConfigDir || path.join(os.homedir(), ".cloudflared");
    const isActiveTunnel = (t) => Boolean(t?.id) && (!t.deleted_at || String(t.deleted_at).startsWith("0001-01-01"));
    const hasLocalCred = (id) => Boolean(id) && this.isValidCloudflareCredentialsFile(path.join(cfDir, `${id}.json`), id);
    const cfEnv = useControlPlaneProxy ? buildProxyTunnelEnv(systemProxy) : buildCleanTunnelEnv();

    let tunnelId = "";
    let credFile = "";
    let usedFastCache = false;
    if (!options.bypassTunnelCache) {
      const cachedAuth = this.getReusableCloudflareAuthTunnelState(tunnelName, hostname);
      if (cachedAuth) {
        tunnelId = cachedAuth.tunnelId;
        credFile = cachedAuth.credentialsFile;
        usedFastCache = true;
        this.writeAppLog(
          "info",
          `Cloudflare auth fast-reconnect reusing cached tunnel ${tunnelName} (${tunnelId}) for ${hostname}`
        );
      }
    }

    if (!usedFastCache) {
      this.phaseDetail = "正在准备 Cloudflare 命名隧道";
      this.emitState();

      let activeTunnels = [];
      let listFailedErr = null;
      try {
        const { stdout } = await execFileAsync(cfBin, ["tunnel", "list", "--output", "json"], {
          env: cfEnv,
          timeout: 12000,
          windowsHide: true,
        });
        const rawOut = String(stdout || "").trim();
        let parsed = null;
        if (rawOut === "null" || /(?:^|\r?\n)null$/.test(rawOut)) {
          parsed = [];
        } else {
          const arrIdx = rawOut.indexOf("[");
          parsed = arrIdx >= 0 ? JSON.parse(rawOut.slice(arrIdx)) : null;
        }
        if (!Array.isArray(parsed)) {
          throw new Error("Cloudflare tunnel list 返回格式无效");
        }
        activeTunnels = parsed.filter(isActiveTunnel);
      } catch (err) {
        listFailedErr = err instanceof Error ? err : new Error(String(err || "tunnel list failed"));
      }

      if (listFailedErr) {
        const localFallback = this.findLocalCloudflareAuthFallback(tunnelName, cfDir, {
          bypassTunnelCache: Boolean(options.bypassTunnelCache),
        });
        if (localFallback) {
          tunnelId = localFallback.tunnelId;
          credFile = localFallback.credentialsFile;
          this.writeAppLog(
            "warn",
            `Cloudflare tunnel list failed (${listFailedErr.message}); reusing local cached tunnel ${tunnelName} (${tunnelId}) without calling tunnel create`
          );
        } else {
          const detail = String(listFailedErr.stderr || listFailedErr.message || "网络超时").trim().slice(0, 120);
          const netErr = markControlPlaneError(
            new Error(`查询 Cloudflare 命名隧道列表失败，请检查网络后重试: ${detail}`)
          );
          netErr.cfRetryable = true;
          netErr.cause = listFailedErr;
          throw netErr;
        }
      } else {
        const exactMatch = activeTunnels.find((t) => t.name === tunnelName && hasLocalCred(t.id));
        if (exactMatch) {
          tunnelId = exactMatch.id;
        } else {
          const hostSlug = String(os.hostname() || "")
            .toLowerCase()
            .replace(/\.local$/i, "")
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 20);
          const hostTunnelName = hostSlug ? `mcp-local-control-${hostSlug}` : "";
          const hostMatch = hostTunnelName
            ? activeTunnels.find((t) => t.name === hostTunnelName && hasLocalCred(t.id))
            : null;
          if (hostMatch) {
            tunnelName = hostTunnelName;
            tunnelId = hostMatch.id;
            this.saveSettings({ cfAuthTunnelName: tunnelName });
          }
        }

        if (!tunnelId) {
          const remoteNames = new Set(activeTunnels.map((t) => t.name));
          if (remoteNames.has(tunnelName)) {
            const hostSlug =
              String(os.hostname() || "host")
                .toLowerCase()
                .replace(/\.local$/i, "")
                .replace(/[^a-z0-9-]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 18) || "host";
            let candidate = `mcp-local-control-${hostSlug}`;
            if (remoteNames.has(candidate)) {
              candidate = `mcp-local-control-${hostSlug}-${crypto.randomBytes(2).toString("hex")}`;
            }
            tunnelName = candidate;
          }

          try {
            const { stdout, stderr } = await execFileAsync(cfBin, ["tunnel", "create", tunnelName], {
              env: cfEnv,
              timeout: 15000,
              windowsHide: true,
            });
            const m = `${stdout}\n${stderr}`.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (!m) throw new Error("创建 Cloudflare 命名隧道失败");
            tunnelId = m[1];
            if (tunnelName !== this.settings.cfAuthTunnelName) {
              this.saveSettings({ cfAuthTunnelName: tunnelName });
            }
          } catch (err) {
            throw markControlPlaneError(err);
          }
        }
      }

      this.phaseDetail = "正在绑定 DNS 域名";
      this.emitState();

      try {
        await execFileAsync(cfBin, ["tunnel", "route", "dns", "--overwrite-dns", tunnelId, hostname], {
          env: cfEnv,
          timeout: 15000,
          windowsHide: true,
        });
      } catch {
        // Ignore if DNS record already points to this tunnel.
      }
    }

    this.phaseDetail = "正在启动 Cloudflare 授权隧道";
    this.emitState();

    credFile = credFile || path.join(cfDir, `${tunnelId}.json`);
    if (!this.isValidCloudflareCredentialsFile(credFile, tunnelId)) {
      throw markControlPlaneError(new Error(`缺少或无效的隧道凭证文件: ${path.basename(credFile)}`));
    }
    cfLease = this.acquireFixedTunnelLease("cloudflare_auth", {
      hostname,
      cfTunnelId: tunnelId,
      cfTunnelName: tunnelName,
    }, port);
    const cfgPath = path.join(this.artifactDir, "cf-auth-session.yml");
    let metricsPort = 0;
    try {
      const yml = [
        `# tunnel-name: ${tunnelName}`,
        `tunnel: ${tunnelId}`,
        `credentials-file: ${credFile.replace(/\\/g, "/")}`,
        `protocol: ${protocol}`,
        "no-autoupdate: true",
        "ingress:",
        `  - hostname: ${hostname}`,
        `    service: http://127.0.0.1:${port}`,
        "  - service: http_status:404",
        "",
      ].join(os.EOL);
      fs.writeFileSync(cfgPath, yml, "utf8");
      await this.reapStaleConfigProcesses(cfgPath);
      if (this.generation !== gen) return "";

      metricsPort = await this.pickFreeMetricsPort();
      if (this.generation !== gen) return "";
    } catch (err) {
      throw markControlPlaneError(err);
    }

    const defaultRegisterTimeoutMs =
      protocol === "auto"
        ? Math.min(
            this.cfAuthRegisterTimeoutMs || 25000,
            this.cfAutoProbeTimeoutMs || CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
          )
        : this.cfAuthRegisterTimeoutMs || 25000;
    const registerTimeoutMs =
      Number(options.registerTimeoutMs) > 0 ? Number(options.registerTimeoutMs) : defaultRegisterTimeoutMs;

    let edgeRelay = null;
    if (useEdgeRelay) {
      edgeRelay = await this.createEdgeRelayFn(systemProxy, {
        onError: (err, target) => {
          this.writeAppLog(
            "warn",
            `Cloudflare edge proxy relay error (${target?.host || "edge"}:${target?.port || 7844}): ${err?.message || err}`
          );
        },
      });
      if (this.generation !== gen) {
        await edgeRelay.close?.().catch(() => {});
        return "";
      }
    }
    const edgeArgs = [];
    if (edgeRelay?.edges?.length) {
      for (const edgeAddr of edgeRelay.edges) {
        edgeArgs.push("--edge", edgeAddr);
      }
    }

    const runTunnelProcess = () =>
      new Promise((resolve, reject) => {
        let settled = false;
        let child = null;
        let lastErrLine = "";
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            void this._terminateChildInstance(child);
            const timeoutErr = new Error("Cloudflare 授权隧道注册超时");
            timeoutErr.cfTimeout = true;
            timeoutErr.cfEnteredTunnelRun = true;
            timeoutErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
            timeoutErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
            timeoutErr.cfLastErrLine = lastErrLine;
            reject(timeoutErr);
          }
        }, registerTimeoutMs);

        child = spawn(
          cfBin,
          [
            "tunnel",
            "--config",
            cfgPath,
            "--protocol",
            protocol,
            ...edgeArgs,
            "--no-autoupdate",
            "--metrics",
            `127.0.0.1:${metricsPort}`,
            "run",
          ],
          {
            cwd: this.dataDir,
            env: cfEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          }
        );
        child._cfProtocol = protocol;
        child._cfProxyMode = useEdgeRelay ? "edge_relay" : useControlPlaneProxy ? "control_plane" : "direct";
        child._cfEdgeRelay = edgeRelay;
        child._cfQuicFailure = false;
        child._cfEnteredTunnelRun = true;
        child._cfMetricsCandidateOrigin = `http://127.0.0.1:${metricsPort}`;
        this._registerTunnelChild(child);
        cfLease?.renew?.({ childPid: child.pid, port });
        options.onChild?.(child);

        this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
          const metricsOrigin = parseCloudflaredMetricsOrigin(line);
          if (metricsOrigin) {
            child._cfMetricsOrigin = metricsOrigin;
          }
          if (/failed to dial (?:a )?quic|quic:\s*timeout|no recent network activity|udp.*blocked/i.test(line)) {
            child._cfQuicFailure = true;
          }
          if (/failed|error|ERR|FTL|unauthorized|invalid|timeout|not found|deleted|does not exist/i.test(line)) {
            lastErrLine = line.trim();
          }
          if (usedFastCache && !settled && !child._tunnelRegistered && isCloudflareAuthInvalidCacheError(line)) {
            settled = true;
            clearTimeout(timer);
            void this._terminateChildInstance(child);
            const staleErr = new Error(`Cloudflare 缓存隧道或凭证已失效: ${line.trim().slice(0, 100)}`);
            staleErr.cfEnteredTunnelRun = true;
            staleErr.cfTunnelRegistered = false;
            staleErr.cfQuicFailure = false;
            staleErr.cfLastErrLine = line.trim();
            staleErr.cfStaleAuthCache = true;
            reject(staleErr);
            return;
          }
          if (line.includes("Registered tunnel connection") && !settled) {
            child._tunnelRegistered = true;
            child._cfAuthTunnelInfo = {
              tunnelName,
              tunnelId,
              credentialsFile: credFile,
              hostname,
            };
            settled = true;
            clearTimeout(timer);
            resolve(`https://${hostname}`);
          }
        });

        child.once("error", (err) => {
          if (child?._cfEdgeRelay) {
            const relay = child._cfEdgeRelay;
            child._cfEdgeRelay = null;
            void relay.close?.().catch(() => {});
          }
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const spawnErr = new Error(`启动 cloudflared 失败: ${err.message}`);
            spawnErr.cfEnteredTunnelRun = true;
            spawnErr.cfLastErrLine = lastErrLine;
            reject(spawnErr);
          }
        });

        child.once("exit", (code) => {
          const wasCurrent = this.tunnelChild === child;
          this.trackedTunnelChildren?.delete(child);
          if (wasCurrent) {
            this.tunnelChild = null;
          }
          if (this.generation !== gen) return;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const detail = lastErrLine ? `: ${lastErrLine.slice(0, 90)}` : "";
            const exitErr = new Error(`Cloudflare 授权隧道退出 (code=${code ?? 1})${detail}`);
            exitErr.cfEnteredTunnelRun = true;
            exitErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
            exitErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
            exitErr.cfLastErrLine = lastErrLine;
            reject(exitErr);
          } else if (wasCurrent && this.phase === "connected") {
            this.scheduleTunnelReconnect(gen, "cloudflare_auth", "Cloudflare 授权隧道已断开");
          }
        });
      });

    try {
      return await runTunnelProcess();
    } catch (runErr) {
      const runMsg = `${runErr?.message || ""}\n${runErr?.cfLastErrLine || ""}`;
      if (
        usedFastCache &&
        !options.bypassTunnelCache &&
        this.generation === gen &&
        !runErr?.cfTunnelRegistered &&
        (runErr?.cfStaleAuthCache || isCloudflareAuthInvalidCacheError(runMsg))
      ) {
        this.writeAppLog(
          "warn",
          `Cloudflare auth fast-reconnect failed (${runErr?.message || runMsg}); clearing cached tunnel state and falling back to full setup`
        );
        this.clearCloudflareAuthTunnelState();
        await this.killTunnelOnly();
        if (this.generation !== gen) return "";
        return await this.spawnCloudflareAuthTunnel(gen, port, {
          ...options,
          bypassTunnelCache: true,
        });
      }
      throw runErr;
    }
  }

  async spawnLocalhostRunTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("localhost.run 连接超时, 请检查 2222 端口或网络"));
        }
      }, 25000);

      child = spawn(
        sshBin,
        [
          "-p",
          "2222",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-T",
          "-R",
          `80:127.0.0.1:${port}`,
          "nokey@localhost.run",
        ],
        {
          cwd: this.dataDir,
          env: buildCleanTunnelEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this._registerTunnelChild(child);

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/(?!(?:admin|www|docs)\.)[a-zA-Z0-9.-]+\.(?:lhr\.life|localhost\.run)\b/i);
        if (match && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`localhost.run 通道退出 (code=${code ?? 1})`));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "localhost_run", "localhost.run 临时隧道已断开");
        }
      });
    });
  }

  async spawnQuickTunnelAndWaitOrigin(gen, port, options = {}) {
    const proxyMode = options.proxyMode || "direct";
    const systemProxy = options.systemProxy || null;
    const useProxyEnv = Boolean(systemProxy && (proxyMode === "control_plane" || proxyMode === "edge_relay"));
    const useEdgeRelay = Boolean(systemProxy && proxyMode === "edge_relay");
    const protocol = useEdgeRelay || options.protocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    const cfBin = this.resolveCloudflaredBinary();
    const localUrl = `http://127.0.0.1:${port}`;
    let metricsPort = 0;
    try {
      metricsPort = await this.pickFreeMetricsPort();
    } catch (err) {
      const wrapped = err instanceof Error ? err : new Error(String(err || "获取本地端口失败"));
      wrapped.cfControlPlaneError = true;
      wrapped.cfEnteredTunnelRun = false;
      throw wrapped;
    }
    if (this.generation !== gen) return "";

    let edgeRelay = null;
    if (useEdgeRelay) {
      edgeRelay = await this.createEdgeRelayFn(systemProxy, {
        onError: (err, target) => {
          this.writeAppLog(
            "warn",
            `Cloudflare quick edge proxy relay error (${target?.host || "edge"}:${target?.port || 7844}): ${err?.message || err}`
          );
        },
      });
      if (this.generation !== gen) {
        await edgeRelay.close?.().catch(() => {});
        return "";
      }
    }
    const edgeArgs = [];
    if (edgeRelay?.edges?.length) {
      for (const edgeAddr of edgeRelay.edges) {
        edgeArgs.push("--edge", edgeAddr);
      }
    }
    const cfEnv = useProxyEnv ? buildProxyTunnelEnv(systemProxy) : buildCleanTunnelEnv();

    const defaultRegisterTimeoutMs =
      protocol === "auto"
        ? Math.min(
            this.cfQuickRegisterTimeoutMs || 35000,
            this.cfAutoProbeTimeoutMs || CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
          )
        : this.cfQuickRegisterTimeoutMs || 35000;
    const registerTimeoutMs =
      Number(options.registerTimeoutMs) > 0 ? Number(options.registerTimeoutMs) : defaultRegisterTimeoutMs;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          const timeoutErr = new Error("申请 Cloudflare 临时隧道超时, 请检查网络或 DNS");
          timeoutErr.cfTimeout = true;
          timeoutErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
          timeoutErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
          reject(timeoutErr);
        }
      }, registerTimeoutMs);

      child = spawn(
        cfBin,
        [
          "tunnel",
          "--url",
          localUrl,
          "--protocol",
          protocol,
          ...edgeArgs,
          "--no-autoupdate",
          "--metrics",
          `127.0.0.1:${metricsPort}`,
        ],
        {
          cwd: this.dataDir,
          env: cfEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      child._cfProtocol = protocol;
      child._cfProxyMode = useEdgeRelay ? "edge_relay" : useProxyEnv ? "control_plane" : "direct";
      child._cfEdgeRelay = edgeRelay;
      child._cfQuicFailure = false;
      child._cfEnteredTunnelRun = true;
      child._cfMetricsCandidateOrigin = `http://127.0.0.1:${metricsPort}`;
      this._registerTunnelChild(child);
      options.onChild?.(child);

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const metricsOrigin = parseCloudflaredMetricsOrigin(line);
        if (metricsOrigin) {
          child._cfMetricsOrigin = metricsOrigin;
        }
        if (/failed to dial (?:a )?quic|quic:\s*timeout|no recent network activity|udp.*blocked/i.test(line)) {
          child._cfQuicFailure = true;
        }
        if (/429|failed|error|ERR|FTL|no such host|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (line.includes("Registered tunnel connection")) {
          child._tunnelRegistered = true;
        }
        const match = line.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (child?._cfEdgeRelay) {
          const relay = child._cfEdgeRelay;
          child._cfEdgeRelay = null;
          void relay.close?.().catch(() => {});
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 cloudflared 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `cloudflared 提前退出 (code=${code ?? 1})`;
          if (/429/.test(lastErrLine)) {
            reason = "CF 临时隧道限流 (429), 请稍后重试或切换出口 IP";
          } else if (lastErrLine) {
            reason = lastErrLine.slice(0, 72);
          }
          const exitErr = new Error(reason);
          exitErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
          exitErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
          reject(exitErr);
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "cloudflare_quick", "Cloudflare 临时隧道已断开");
        }
      });
    });
  }

  async isLocalBackendHealthy(port = this.sessionPort, timeoutMs = 2000) {
    if (!port) return false;
    return await probeLoopbackHttpHealth(`http://127.0.0.1:${port}/health`, timeoutMs);
  }

  async pickFreeMetricsPort() {
    for (let port = 20241; port <= 20249; port += 1) {
      const probe = await this.isPortBindable(port, "127.0.0.1");
      if (probe.ok) return port;
    }
    return await this.pickFreePort({ min: 45100, max: 49999 });
  }

  getTunnelWatchdogPolicy(provider = this.activeProvider || this.settings.tunnelProvider) {
    const normalized = provider === "cloudflare" ? "cloudflare_quick" : String(provider || "").trim();
    if (normalized === "cloudflare_auth") {
      return {
        provider: "cloudflare_auth",
        tier: "fixed",
        intervalMs: this.tunnelWatchdogIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogFastRetryDelaysMs],
        checkLocalMetrics: true,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: true,
      };
    }
    if (normalized === "frp_custom" || normalized === "tailscale_funnel") {
      return {
        provider: normalized,
        tier: "fixed",
        intervalMs: this.tunnelWatchdogIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogFastRetryDelaysMs],
        checkLocalMetrics: false,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: true,
      };
    }
    if (normalized === "tunnl_gg" || normalized === "localhost_run") {
      return {
        provider: normalized,
        tier: "free_ssh",
        intervalMs: this.tunnelWatchdogSshIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogQuickFastRetryDelaysMs],
        checkLocalMetrics: false,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: false,
      };
    }
    return {
      provider: "cloudflare_quick",
      tier: "free_ephemeral",
      intervalMs: this.tunnelWatchdogQuickIntervalMs,
      fastRetryDelaysMs: [...this.tunnelWatchdogQuickFastRetryDelaysMs],
      checkLocalMetrics: true,
      allowPublicTimeoutFailure: false,
      allowGateway502_503Failure: false,
      allowUnlockScreenTrigger: true,
    };
  }

  async probeCloudflaredMetrics(child = this.tunnelChild, { signal } = {}) {
    const confirmedOrigin = String(child?._cfMetricsOrigin || "").trim();
    const candidateOrigin = String(child?._cfMetricsCandidateOrigin || "").trim();
    const origin = confirmedOrigin || candidateOrigin;
    if (!origin) {
      return { available: false, ok: null, reason: "metrics_not_configured" };
    }
    const timeoutSignal = AbortSignal.timeout(this.tunnelWatchdogMetricsTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      const res = await fetch(`${origin}/ready`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: combinedSignal,
      });
      const text = await res.text().catch(() => "");
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {}
      }
      const hasReadyField = Boolean(
        data && typeof data === "object" && Object.prototype.hasOwnProperty.call(data, "readyConnections")
      );
      if (!confirmedOrigin && !hasReadyField) {
        return { available: false, ok: null, reason: "metrics_unexpected_response" };
      }
      if (child && !child._cfMetricsOrigin) {
        child._cfMetricsOrigin = origin;
      }
      const readyConnections =
        hasReadyField && Number.isFinite(Number(data.readyConnections)) ? Number(data.readyConnections) : null;
      if (res.status === 200 && (readyConnections === null || readyConnections > 0)) {
        return {
          available: true,
          ok: true,
          status: res.status,
          readyConnections: readyConnections ?? 1,
          origin,
        };
      }
      return {
        available: true,
        ok: false,
        status: res.status,
        readyConnections: readyConnections ?? 0,
        origin,
        reason: readyConnections === 0 ? "ready_connections_zero" : `metrics_http_${res.status}`,
      };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (confirmedOrigin) {
        return {
          available: true,
          ok: false,
          readyConnections: 0,
          origin,
          reason: `metrics_unreachable:${err?.code || err?.name || err?.message || "error"}`,
        };
      }
      return { available: false, ok: null, reason: "metrics_not_ready" };
    }
  }

  async probePublicHealth(origin, options = {}) {
    const cleanOrigin = String(origin || "").trim().replace(/\/+$/, "");
    if (!cleanOrigin) {
      return { ok: false, reason: "missing_public_origin" };
    }
    const provider = options.provider || this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = options.policy || this.getTunnelWatchdogPolicy(provider);
    const metrics = options.metrics || null;
    const localPort = options.localPort ?? this.sessionPort;
    const child = options.child !== undefined ? options.child : this.tunnelChild;
    const signal = options.signal || null;
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs || this.tunnelWatchdogProbeTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const res = await this.fetchPublicUrl(`${cleanOrigin}/health`, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": "localmcp-watchdog/1.0",
        },
        signal: combinedSignal,
      });
      await res.body?.cancel?.().catch(() => {});
      const status = res.status;

      if (status === 200) {
        return { ok: true, status: 200 };
      }
      if (status === 429) {
        return { ok: true, status: 429, rateLimited: true, reason: "http_429_rate_limited" };
      }
      if (status === 401 || status === 403 || status === 405) {
        return { ok: true, status, authProtected: true };
      }
      if (status === 530) {
        return { ok: false, status: 530, reason: "http_530" };
      }
      if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 526)) {
        if (policy.tier === "free_ephemeral" && !policy.allowGateway502_503Failure && metrics?.available && metrics.ok) {
          return {
            ok: true,
            status,
            jitterIgnored: true,
            reason: `quick_http_${status}_ignored_with_ready_metrics`,
          };
        }
        return { ok: false, status, reason: `http_${status}` };
      }
      if (status >= 500) {
        return { ok: false, status, reason: `http_${status}` };
      }
      return { ok: true, status };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const isTransport = isTunnelTransportError(err);
      if (policy.tier === "free_ephemeral" && !policy.allowPublicTimeoutFailure && isTransport) {
        return {
          ok: true,
          jitterIgnored: true,
          reason: `quick_transport_ignored:${err?.code || err?.name || "timeout"}`,
        };
      }
      const tunActive =
        options.tunActive !== undefined ? Boolean(options.tunActive) : Boolean(this.hasActiveTunInterfaceFn());
      if (tunActive && isTransport) {
        const childAlive = !child || (child.exitCode === null && child.signalCode === null);
        const localOk = await this.isLocalBackendHealthy(localPort);
        if (localOk && childAlive && (!metrics?.available || metrics.ok)) {
          return {
            ok: true,
            tunLoopbackSkipped: true,
            reason: "tun_transport_error_skipped",
          };
        }
      }
      const errTag =
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? "timeout"
          : err?.code || err?.message || "fetch_failed";
      return {
        ok: false,
        reason: `network_error:${errTag}`,
      };
    }
  }

  async probeTunnelLiveness({ provider, origin, policy, signal } = {}) {
    const resolvedProvider = provider || this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const resolvedPolicy = policy || this.getTunnelWatchdogPolicy(resolvedProvider);
    const resolvedOrigin = origin || this.publicOrigin;
    const child = this.tunnelChild;

    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return { ok: false, reason: "tunnel_process_exited" };
    }

    let metrics = null;
    if (resolvedPolicy.checkLocalMetrics) {
      metrics = await this.probeCloudflaredMetrics(child, { signal });
      if (metrics.available && !metrics.ok) {
        return {
          ok: false,
          reason: metrics.reason || "cloudflared_not_ready",
          readyConnections: metrics.readyConnections ?? 0,
          metrics,
        };
      }
    }

    const pub = await this.probePublicHealth(resolvedOrigin, {
      provider: resolvedPolicy.provider,
      policy: resolvedPolicy,
      metrics,
      localPort: this.sessionPort,
      child,
      signal,
    });
    return {
      ...pub,
      ...(metrics ? { readyConnections: metrics.readyConnections, metrics } : {}),
    };
  }

  startTunnelWatchdog(gen = this.generation) {
    this.stopTunnelWatchdog();
    if (
      this.disposed ||
      this.generation !== gen ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return;
    }
    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    this.tunnelWatchdogGen = gen;
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.writeAppLog(
      "info",
      `[Watchdog] Started (${policy.provider}, tier=${policy.tier}, interval=${policy.intervalMs}ms, fastRetry=${policy.fastRetryDelaysMs.join("/")}ms)`
    );
    this._scheduleNextTunnelWatchdog(gen, this.tunnelWatchdogRunToken, policy.intervalMs, "periodic");
  }

  stopTunnelWatchdog() {
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (this.tunnelWatchdogAbortController) {
      try {
        this.tunnelWatchdogAbortController.abort();
      } catch {}
      this.tunnelWatchdogAbortController = null;
    }
    this.tunnelWatchdogRunToken = (this.tunnelWatchdogRunToken || 0) + 1;
    this.tunnelWatchdogGen = 0;
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
  }

  _scheduleNextTunnelWatchdog(gen, token, delayMs, trigger = "periodic") {
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (
      this.disposed ||
      this.generation !== gen ||
      this.tunnelWatchdogRunToken !== token ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return;
    }
    const safeDelay = Math.max(10, Number(delayMs) || 45000);
    this.tunnelWatchdogTimer = setTimeout(() => {
      this.tunnelWatchdogTimer = null;
      if (this.disposed || this.generation !== gen || this.tunnelWatchdogRunToken !== token) {
        return;
      }
      void this._runTunnelWatchdogProbe(gen, token, trigger);
    }, safeDelay);
    this.tunnelWatchdogTimer.unref?.();
  }

  async _runTunnelWatchdogProbe(gen, token, trigger = "periodic") {
    const isStale = () =>
      this.disposed ||
      this.generation !== gen ||
      this.tunnelWatchdogRunToken !== token ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin;

    if (isStale()) {
      return { checked: false, aborted: true };
    }

    if (this.backendHotSwapping) {
      this._scheduleNextTunnelWatchdog(gen, token, 2000, trigger);
      return { checked: false, skipped: true, reason: "backend_hot_swapping" };
    }

    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    const ac = new AbortController();
    this.tunnelWatchdogAbortController = ac;
    this.tunnelWatchdogInFlightTrigger = trigger;

    const runPromise = (async () => {
      try {
        const probe = await this.probeTunnelLiveness({
          gen,
          provider,
          origin: this.publicOrigin,
          policy,
          trigger,
          signal: ac.signal,
        });

        if (isStale()) {
          return { checked: false, aborted: true };
        }

        this.tunnelWatchdogLastCheckAt = Date.now();

        if (probe.ok) {
          const prevFailures = this.tunnelWatchdogConsecutiveFailures;
          this.tunnelWatchdogConsecutiveFailures = 0;
          this.tunnelWatchdogFirstFailAt = 0;
          this.tunnelWatchdogLastReason = probe.reason || "";
          this.tunnelWatchdogLastResult = probe.rateLimited
            ? "rate_limited_ignored"
            : probe.tunLoopbackSkipped
            ? "tun_skipped"
            : probe.jitterIgnored
            ? "jitter_ignored"
            : "healthy";

          if (prevFailures > 0) {
            this.writeAppLog(
              "info",
              `[Watchdog] Tunnel recovered on check #${prevFailures + 1} (${policy.provider}, trigger=${trigger}${probe.rateLimited ? ", 429_ignored" : ""}); anomaly state cleared`
            );
            if (prevFailures >= 2) {
              this.emitState();
            }
          } else if (trigger === "power_resume" || trigger === "unlock_screen") {
            this.writeAppLog(
              "info",
              `[Watchdog] Tunnel verified healthy after ${trigger} (${policy.provider}, ${this.publicOrigin})`
            );
          } else if (probe.rateLimited) {
            this.writeAppLog(
              "warn",
              `[Watchdog] Public probe received HTTP 429 (${policy.provider}); keeping active tunnel and skipping penalty`
            );
          }

          this._scheduleNextTunnelWatchdog(gen, token, policy.intervalMs, "periodic");
          return { checked: true, ok: true, ...probe };
        }

        const nextStrike = this.tunnelWatchdogConsecutiveFailures + 1;
        this.tunnelWatchdogConsecutiveFailures = nextStrike;
        if (nextStrike === 1) {
          this.tunnelWatchdogFirstFailAt = Date.now();
        }
        const reason = probe.reason || "probe_failed";
        this.tunnelWatchdogLastReason = reason;
        this.tunnelWatchdogLastResult = `failed_${nextStrike}`;
        const maxStrikes = policy.fastRetryDelaysMs.length + 1;

        if (nextStrike < maxStrikes) {
          const fastDelayMs = policy.fastRetryDelaysMs[nextStrike - 1];
          this.writeAppLog(
            "warn",
            `[Watchdog] Tunnel check #${nextStrike}/${maxStrikes} failed (${policy.provider}, trigger=${trigger}, reason=${reason}); scheduling fast recheck in ${fastDelayMs}ms`
          );
          if (nextStrike >= 2) {
            this.emitState();
          }
          this._scheduleNextTunnelWatchdog(gen, token, fastDelayMs, `fast_recheck_${nextStrike + 1}`);
          return {
            checked: true,
            ok: false,
            strike: nextStrike,
            maxStrikes,
            action: "recheck_scheduled",
            nextDelayMs: fastDelayMs,
            reason,
          };
        }

        this.writeAppLog(
          "error",
          `[Watchdog] Tunnel confirmed dead after ${nextStrike}/${maxStrikes} consecutive checks (${policy.provider}, trigger=${trigger}, reason=${reason}); terminating stale child and reconnecting`
        );
        this.stopTunnelWatchdog();
        await this.killTunnelOnly();
        if (this.disposed || this.generation !== gen || this.phase === "idle" || this.phase === "disconnecting") {
          return { checked: true, ok: false, strike: nextStrike, maxStrikes, aborted: true, reason };
        }
        const reconnectLabel = `${this.getProviderLabel(policy.provider)}运行期探活失败 (${reason})`;
        this.scheduleTunnelReconnect(gen, policy.provider, reconnectLabel);
        return {
          checked: true,
          ok: false,
          strike: nextStrike,
          maxStrikes,
          action: "reconnect_triggered",
          reason,
        };
      } catch (err) {
        if (isStale() || ac.signal.aborted) {
          return { checked: false, aborted: true };
        }
        this.writeAppLog("warn", `[Watchdog] Unexpected probe exception: ${err?.message || err}`);
        this._scheduleNextTunnelWatchdog(gen, token, policy.intervalMs, "periodic");
        return { checked: true, ok: false, error: err?.message || String(err) };
      } finally {
        if (this.tunnelWatchdogAbortController === ac) {
          this.tunnelWatchdogAbortController = null;
        }
        if (this.tunnelWatchdogInFlight === runPromise) {
          this.tunnelWatchdogInFlight = null;
          this.tunnelWatchdogInFlightTrigger = "";
        }
      }
    })();

    this.tunnelWatchdogInFlight = runPromise;
    return await runPromise;
  }

  async triggerTunnelHealthCheck(trigger = "power_resume") {
    if (trigger === "power_resume") {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
    }
    if (
      this.disposed ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return { checked: false, skipped: true, reason: "not_connected" };
    }
    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    if (trigger === "unlock_screen" && !policy.allowUnlockScreenTrigger) {
      return { checked: false, skipped: true, reason: "unlock_screen_skipped_for_free_ssh" };
    }
    if (this.tunnelWatchdogInFlight && this.tunnelWatchdogInFlightTrigger === trigger) {
      return await this.tunnelWatchdogInFlight;
    }
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (this.tunnelWatchdogAbortController) {
      try {
        this.tunnelWatchdogAbortController.abort();
      } catch {}
      this.tunnelWatchdogAbortController = null;
    }
    this.tunnelWatchdogRunToken = (this.tunnelWatchdogRunToken || 0) + 1;
    this.tunnelWatchdogGen = this.generation;
    return await this._runTunnelWatchdogProbe(this.generation, this.tunnelWatchdogRunToken, trigger);
  }

  async handlePowerResume(trigger = "power_resume") {
    if (this.disposed) {
      return { handled: false, reason: "disposed" };
    }
    if (trigger === "power_resume") {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
    }
    if (this.settings.connectionMode === "local") {
      return { handled: false, reason: "local_mode" };
    }
    if (this.phase === "connected") {
      const checkRes = await this.triggerTunnelHealthCheck(trigger);
      return { handled: true, phase: this.phase, checkRes };
    }
    if (this.phase === "error" && this.autoRecoverableError) {
      this.writeAppLog("info", `[Watchdog] System ${trigger} detected recoverable error state; retrying session start immediately`);
      const recoveryRes = await this.triggerAutoRecoveryFromError(trigger);
      return { handled: true, phase: this.phase, recoveredFromError: true, recoveryRes };
    }
    if (trigger === "power_resume" && this.phase === "connecting" && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
      this.writeAppLog("info", "[Watchdog] System power_resume cleared pending backoff timer; retrying reconnect immediately");
      this.scheduleTunnelReconnect(this.generation, provider, "系统休眠唤醒恢复重连");
      return { handled: true, phase: this.phase, resetBackoff: true };
    }
    return { handled: false, phase: this.phase };
  }

  async verifyPublicEndpoint(gen, endpointUrl, secret, options = {}) {
    let clientMod = options.clientMod;
    let transportMod = options.transportMod;
    if (!clientMod || !transportMod) {
      const sdkRoot = fs.existsSync(path.join(this.rootDir, "node_modules", "@modelcontextprotocol"))
        ? this.rootDir
        : this.getBundledAppDir();
      if (!clientMod) {
        clientMod = await import(
          pathToFileURL(
            path.join(
              sdkRoot,
              "node_modules",
              "@modelcontextprotocol",
              "sdk",
              "dist",
              "esm",
              "client",
              "index.js"
            )
          ).href
        );
      }
      if (!transportMod) {
        transportMod = await import(
          pathToFileURL(
            path.join(
              sdkRoot,
              "node_modules",
              "@modelcontextprotocol",
              "sdk",
              "dist",
              "esm",
              "client",
              "streamableHttp.js"
            )
          ).href
        );
      }
    }

    const tunActive = options.tunActive !== undefined ? Boolean(options.tunActive) : hasActiveTunInterface();
    const localPort = options.localPort ?? this.sessionPort;
    const probeTimeoutMs = options.probeTimeoutMs || 5000;
    const probeIntervalMs = options.probeIntervalMs ?? 1500;
    const maxDurationMs = options.maxDurationMs || 30000;
    const unregisteredProbeTimeoutMs =
      Number(options.unregisteredProbeTimeoutMs) > 0 ? Number(options.unregisteredProbeTimeoutMs) : 0;
    const tunnelStartedAt = Number(options.tunnelStartedAt) > 0 ? Number(options.tunnelStartedAt) : Date.now();
    const unregisteredDeadline = unregisteredProbeTimeoutMs > 0 ? tunnelStartedAt + unregisteredProbeTimeoutMs : 0;

    let localHealthOk = await this.isLocalBackendHealthy(localPort);
    let consecutiveTunTransportErrors = 0;

    const deadline = Date.now() + maxDurationMs;
    let lastErr = null;
    while (Date.now() < deadline && this.generation === gen) {
      const activeChild = options.tunnelChild !== undefined ? options.tunnelChild : this.tunnelChild;
      const isUnregisteredProbe = Boolean(unregisteredDeadline > 0 && activeChild && !activeChild._tunnelRegistered);
      const effectiveProbeTimeoutMs = isUnregisteredProbe
        ? Math.max(500, Math.min(probeTimeoutMs, unregisteredDeadline - Date.now()))
        : probeTimeoutMs;
      const client = new clientMod.Client({ name: "quick-mcp-verify", version: "1.0.0" });
      try {
        const urlObj = new URL(endpointUrl);
        urlObj.searchParams.set("secret-key", secret);
        const transport = new transportMod.StreamableHTTPClientTransport(urlObj, {
          requestInit: { headers: { "x-secret-key": secret } },
          fetch: (input, init) =>
            this.fetchPublicUrl(input, {
              ...init,
              signal: AbortSignal.any([
                ...(init?.signal ? [init.signal] : []),
                AbortSignal.timeout(effectiveProbeTimeoutMs),
              ]),
            }),
        });
        await client.connect(transport);
        const tools = await client.listTools();
        if (!tools.tools?.some((t) => t.name === "computer_status")) {
          throw new Error("未识别到 MCP 工具列表");
        }
        return true;
      } catch (err) {
        lastErr = err;
        const currentChild = options.tunnelChild !== undefined ? options.tunnelChild : this.tunnelChild;
        if (unregisteredDeadline > 0 && currentChild && !currentChild._tunnelRegistered) {
          const elapsed = Date.now() - tunnelStartedAt;
          const quicFastFailThreshold = Math.min(unregisteredProbeTimeoutMs, 3000);
          if (Date.now() >= unregisteredDeadline || (currentChild._cfQuicFailure && elapsed >= quicFastFailThreshold)) {
            const fastErr = new Error(
              currentChild._cfQuicFailure
                ? "Cloudflare QUIC 建连失败（未注册），触发快速回退"
                : "Cloudflare 边缘注册探测超时（未注册），触发快速回退"
            );
            fastErr.cfTimeout = true;
            fastErr.cfQuicFailure = Boolean(currentChild._cfQuicFailure);
            fastErr.cfTunnelRegistered = false;
            fastErr.cause = err;
            throw fastErr;
          }
        }
        if (tunActive && isTunnelTransportError(err)) {
          consecutiveTunTransportErrors += 1;
          const child = currentChild;
          const childAlive = Boolean(child && child.exitCode === null && child.signalCode === null);
          const childRegistered = Boolean(child?._tunnelRegistered);
          if (consecutiveTunTransportErrors >= 3 && childAlive && childRegistered) {
            localHealthOk = await this.isLocalBackendHealthy(localPort);
            if (localHealthOk) {
              this.writeAppLog(
                "warn",
                `检测到本地 TUN 虚拟网卡回环限制，本地服务 /health 正常且隧道进程已注册，跳过公网回连自检并放行连接 (${endpointUrl})`
              );
              return true;
            }
          }
        } else {
          consecutiveTunTransportErrors = 0;
        }
        await new Promise((r) => setTimeout(r, probeIntervalMs));
      } finally {
        await client.close().catch(() => {});
      }
    }
    throw new Error(
      `隧道地址暂未就绪: ${lastErr instanceof Error ? lastErr.message : "DNS 传播等待超时"}`
    );
  }

  pipeChildLogs(source, gen, child, logFile, onLine = null) {
    const redact = (s) =>
      String(s || "")
        .replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]")
        .replace(/(token\s*[=:]\s*["']?)[^\s"']+/gi, "$1[REDACTED]");

    const handleLine = (line) => {
      if (this.generation !== gen) return;
      const safeLine = redact(line);
      const stamped = `${new Date().toISOString()} ${safeLine}\n`;
      this.appendBoundedLog(logFile, stamped);
      this.emit("log-line", { source, line: stamped.trimEnd() });
      if (onLine) onLine(line);
    };

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.on("error", () => {});
      const rl = readline.createInterface({ input: stream });
      rl.on("error", () => {});
      rl.on("line", handleLine);
    }
  }

  schedulePersistToolCalls({ immediate = false } = {}) {
    if (immediate) {
      if (this._toolCallsFlushTimer) {
        clearTimeout(this._toolCallsFlushTimer);
        this._toolCallsFlushTimer = null;
      }
      if (this._toolCallsDirty) {
        this._toolCallsDirty = false;
        try {
          this.writeSettingsAtomic(this.settings);
        } catch {}
      }
      return;
    }
    this._toolCallsDirty = true;
    if (this._toolCallsFlushTimer) return;
    this._toolCallsFlushTimer = setTimeout(() => {
      this._toolCallsFlushTimer = null;
      if (!this._toolCallsDirty) return;
      this._toolCallsDirty = false;
      try {
        this.writeSettingsAtomic(this.settings);
      } catch {}
    }, 30_000);
    this._toolCallsFlushTimer.unref?.();
  }

  ensureBackendSse(port, secret) {
    this.stopBackendSse();
    if (!port || !secret || this.disposed) return;
    this.ensurePeerUiSse(port, secret);

    const scheduleReconnect = () => {
      if (this.disposed || this.backendHotSwapping) return;
      if (this.sessionPort !== port || this.sessionSecret !== secret || !this.backendChild) return;
      clearTimeout(this.sseReconnectTimer);
      const attempt = Math.min(Number(this._sseReconnectAttempts || 0), 5);
      this._sseReconnectAttempts = attempt + 1;
      const baseMs = Math.min(15_000, 1000 * Math.pow(2, attempt));
      const delayMs = Math.round(baseMs * (0.85 + Math.random() * 0.3));
      this.sseReconnectTimer = setTimeout(() => {
        this.sseReconnectTimer = null;
        if (!this.disposed && !this.backendHotSwapping && this.sessionPort === port && this.backendChild) {
          this.ensureBackendSse(port, secret);
        }
      }, delayMs);
      this.sseReconnectTimer.unref?.();
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__local_admin/events",
        method: "GET",
        headers: {
          "x-secret-key": secret,
          accept: "text/event-stream",
        },
      },
      (res) => {
        res.on("error", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
        if (res.statusCode !== 200) {
          res.resume();
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
          return;
        }
        this._sseReconnectAttempts = 0;
        this.sseResponse = res;
        const rl = readline.createInterface({ input: res });
        this.sseReadline = rl;
        rl.on("error", () => {});
        rl.on("line", (line) => {
          if (!line.startsWith("data:")) return;
          const raw = line.slice(5).trim();
          if (!raw) return;
          try {
            const event = JSON.parse(raw);
            if (event.tool) {
              const prevShow = this.getCommunityPromptState().shouldShow;
              const nextCalls = (Number(this.settings.totalToolCalls) || 0) + 1;
              this.settings.totalToolCalls = nextCalls;
              if (COMMUNITY_PROMPT_MILESTONES.includes(nextCalls)) {
                this._toolCallsDirty = true;
                this.schedulePersistToolCalls({ immediate: true });
              } else {
                this.schedulePersistToolCalls({ immediate: false });
              }
              this.emit("audit-event", event);
              if (!prevShow && this.getCommunityPromptState().shouldShow) {
                this.emitState();
              }
            }
          } catch {}
        });
        res.on("close", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
      }
    );

    this.sseRequest = req;
    req.on("error", () => {
      if (this.sseRequest === req) {
        this.stopBackendSse();
        scheduleReconnect();
      }
    });
    req.end();
  }

  stopBackendSse() {
    this.stopPeerUiSse();
    clearTimeout(this.sseReconnectTimer);
    this.sseReconnectTimer = null;
    const rl = this.sseReadline;
    const res = this.sseResponse;
    const req = this.sseRequest;
    this.sseReadline = null;
    this.sseResponse = null;
    this.sseRequest = null;
    try {
      rl?.close();
    } catch {}
    try {
      res?.destroy();
    } catch {}
    try {
      req?.destroy();
    } catch {}
  }

  ensurePeerUiSse(port, secret) {
    this.stopPeerUiSse();
    if (!port || !secret || this.disposed) return;

    const scheduleReconnect = () => {
      if (this.disposed || this.backendHotSwapping) return;
      if (this.sessionPort !== port || this.sessionSecret !== secret || !this.backendChild) return;
      clearTimeout(this.peerSseReconnectTimer);
      const attempt = Math.min(Number(this._peerSseReconnectAttempts || 0), 5);
      this._peerSseReconnectAttempts = attempt + 1;
      const baseMs = Math.min(15_000, 1000 * Math.pow(2, attempt));
      const delayMs = Math.round(baseMs * (0.85 + Math.random() * 0.3));
      this.peerSseReconnectTimer = setTimeout(() => {
        this.peerSseReconnectTimer = null;
        if (!this.disposed && !this.backendHotSwapping && this.sessionPort === port && this.backendChild) {
          this.ensurePeerUiSse(port, secret);
        }
      }, delayMs);
      this.peerSseReconnectTimer.unref?.();
    };

    const clientId = `desktop-peers-${process.pid}`;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/ui/stream?clientId=${encodeURIComponent(clientId)}`,
        method: "GET",
        headers: {
          "x-secret-key": secret,
          accept: "text/event-stream",
        },
      },
      (res) => {
        res.on("error", () => {
          if (this.peerSseRequest === req) {
            this.stopPeerUiSse();
            scheduleReconnect();
          }
        });
        if (res.statusCode !== 200) {
          res.resume();
          if (this.peerSseRequest === req) {
            this.stopPeerUiSse();
            scheduleReconnect();
          }
          return;
        }
        this._peerSseReconnectAttempts = 0;
        this.peerSseResponse = res;
        void this.refreshRoomMeshSummary().catch(() => {});
        const rl = readline.createInterface({ input: res });
        this.peerSseReadline = rl;
        rl.on("error", () => {});
        rl.on("line", (line) => {
          if (!line.startsWith("data:")) return;
          const raw = line.slice(5).trim();
          if (!raw) return;
          try {
            const event = JSON.parse(raw);
            if (typeof event?.type === "string" && event.type.startsWith("peer_")) {
              this.emit("peer-event", event);
            } else if (
              typeof event?.type === "string" &&
              (event.type === "question_created" ||
                event.type === "question_answered" ||
                event.type.startsWith("room_") ||
                event.type === "bot_templates_updated" ||
                event.type === "global_policy_updated")
            ) {
              if (event.pendingCount !== undefined) {
                this.pendingQuestionCount = Number(event.pendingCount || 0);
              }
              this.emit("question-event", event);
              this.emitState();
            }
          } catch {}
        });
        res.on("close", () => {
          if (this.peerSseRequest === req) {
            this.stopPeerUiSse();
            scheduleReconnect();
          }
        });
      }
    );

    this.peerSseRequest = req;
    req.on("error", () => {
      if (this.peerSseRequest === req) {
        this.stopPeerUiSse();
        scheduleReconnect();
      }
    });
    req.end();
  }

  stopPeerUiSse() {
    clearTimeout(this.peerSseReconnectTimer);
    this.peerSseReconnectTimer = null;
    const rl = this.peerSseReadline;
    const res = this.peerSseResponse;
    const req = this.peerSseRequest;
    this.peerSseReadline = null;
    this.peerSseResponse = null;
    this.peerSseRequest = null;
    try {
      rl?.close();
    } catch {}
    try {
      res?.destroy();
    } catch {}
    try {
      req?.destroy();
    } catch {}
  }

  _hasLivePeerBackend() {
    return Boolean(this.sessionPort > 0 && this.sessionSecret && this.backendChild && !this.disposed);
  }

  async _requestPeerBackend(method, apiPath, body = null, timeoutMs = 8000) {
    if (!this._hasLivePeerBackend()) {
      throw new Error("Local backend session is not active.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers = {
        "x-secret-key": this.sessionSecret,
        accept: "application/json",
      };
      const init = {
        method,
        headers,
        signal: controller.signal,
      };
      if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await fetch(`http://127.0.0.1:${this.sessionPort}${apiPath}`, init);
      const data = await res.json().catch(() => ({ ok: res.ok }));
      if (!data || typeof data !== "object") {
        return { ok: res.ok };
      }
      return data.ok === undefined ? { ok: res.ok, ...data } : data;
    } finally {
      clearTimeout(timer);
    }
  }

  async refreshRoomMeshSummary() {
    if (!this._hasLivePeerBackend()) return;
    try {
      const [qRes, rRes] = await Promise.all([
        this._requestPeerBackend("GET", "/api/ui/questions?status=pending&limit=20").catch(() => null),
        this._requestPeerBackend("GET", "/api/ui/rooms").catch(() => null),
      ]);
      const nextQ = Number(qRes?.pendingCount ?? (Array.isArray(qRes?.questions) ? qRes.questions.length : 0));
      const nextR = Array.isArray(rRes?.rooms) ? rRes.rooms.length : 0;
      if (nextQ !== Number(this.pendingQuestionCount || 0) || nextR !== Number(this.roomCount || 0)) {
        this.pendingQuestionCount = nextQ;
        this.roomCount = nextR;
        this.emitState();
      }
    } catch {}
  }

  async listPendingQuestions() {
    if (!this._hasLivePeerBackend()) return { ok: true, questions: [], pendingCount: 0, offline: true };
    const res = await this._requestPeerBackend("GET", "/api/ui/questions?limit=50");
    if (res?.pendingCount !== undefined) {
      this.pendingQuestionCount = Number(res.pendingCount || 0);
      this.emitState();
    }
    return res;
  }

  async answerPendingQuestion(questionId, body = {}) {
    const res = await this._requestPeerBackend(
      "POST",
      `/api/ui/questions/${encodeURIComponent(String(questionId || ""))}/answer`,
      body
    );
    if (res?.pendingCount !== undefined) {
      this.pendingQuestionCount = Number(res.pendingCount || 0);
      this.emitState();
    }
    return res;
  }

  async dismissPendingQuestion(questionId) {
    const res = await this._requestPeerBackend(
      "POST",
      `/api/ui/questions/${encodeURIComponent(String(questionId || ""))}/dismiss`,
      {}
    );
    if (res?.pendingCount !== undefined) {
      this.pendingQuestionCount = Number(res.pendingCount || 0);
      this.emitState();
    }
    return res;
  }

  async listBotTemplates() {
    if (!this._hasLivePeerBackend()) return { ok: true, templates: [], offline: true };
    return await this._requestPeerBackend("GET", "/api/ui/bot-templates");
  }

  async upsertBotTemplate(body = {}) {
    return await this._requestPeerBackend("POST", "/api/ui/bot-templates", body);
  }

  async deleteBotTemplate(id) {
    return await this._requestPeerBackend("DELETE", `/api/ui/bot-templates/${encodeURIComponent(String(id || ""))}`);
  }

  async getGlobalPolicy() {
    if (!this._hasLivePeerBackend()) return { ok: true, policy: null, offline: true };
    return await this._requestPeerBackend("GET", "/api/ui/policy");
  }

  async saveGlobalPolicy(body = {}) {
    return await this._requestPeerBackend("PUT", "/api/ui/policy", body);
  }

  _isCurrentTunnelTemporary() {
    const connMode = String(this.settings?.connectionMode || "tunnel").trim().toLowerCase();
    if (connMode === "local" || this.sessionForcedLocal) return false;
    const prov = String(this.activeProvider || this.settings?.tunnelProvider || "auto").trim().toLowerCase();
    return prov === "auto" || prov === "cloudflare_quick" || prov === "tunnl" || prov === "localhost_run" || !prov;
  }

  _buildIdlePeerConfigShim() {
    const prov = String(this.activeProvider || this.settings?.tunnelProvider || "cloudflare_quick").trim().toLowerCase();
    const connMode = String(this.settings?.connectionMode || "tunnel").trim().toLowerCase();
    const isQuick = this._isCurrentTunnelTemporary();
    return {
      state: {
        artifactDir: this.artifactDir,
        port: 0,
        connectionMode: connMode,
        publicMcpUrl: "",
        tunnelMode: prov === "auto" ? "cloudflare_quick" : prov,
        quickTunnel: isQuick,
        deviceName: String(this.settings?.deviceName || "").trim(),
      },
    };
  }

  async _ensureIdlePeerServices() {
    if (this.disposed) return null;
    if (this._idlePeerServicesPromise) {
      return this._idlePeerServicesPromise;
    }
    this._idlePeerServicesPromise = (async () => {
      const storeFile = path.join(this.rootDir, "src", "peers", "store.js");
      const discoveryFile = path.join(this.rootDir, "src", "peers", "lan-discovery.js");
      if (!fs.existsSync(storeFile)) {
        return null;
      }
      const storeMod = await import(pathToFileURL(storeFile).href);
      const discoveryMod = fs.existsSync(discoveryFile) ? await import(pathToFileURL(discoveryFile).href) : null;
      const idleConfig = this._buildIdlePeerConfigShim();
      const peerStore = storeMod.createPeerStore({ config: idleConfig, artifactDir: this.artifactDir });
      const lanDiscovery = discoveryMod?.createLanDiscovery
        ? discoveryMod.createLanDiscovery({
            config: idleConfig,
            peerStore,
            onEvent: (ev) => {
              if (ev && typeof ev.type === "string") {
                this.emit("peer-event", ev);
              }
            },
          })
        : null;
      this._idlePeerServices = { peerStore, lanDiscovery, idleConfig };
      return this._idlePeerServices;
    })();
    try {
      return await this._idlePeerServicesPromise;
    } catch {
      this._idlePeerServicesPromise = null;
      return null;
    }
  }

  async _disposeIdlePeerServices() {
    const pending = this._idlePeerServicesPromise;
    this._idlePeerServicesPromise = null;
    const svc = this._idlePeerServices || (pending ? await pending.catch(() => null) : null);
    this._idlePeerServices = null;
    try {
      svc?.lanDiscovery?.close?.();
    } catch {}
  }

  _buildEmptyPeersPayload() {
    const isTemporaryTunnel = this._isCurrentTunnelTemporary();
    const connMode = String(this.settings?.connectionMode || "tunnel").trim().toLowerCase();
    const tunnelKind = connMode === "local" || this.sessionForcedLocal ? "local" : isTemporaryTunnel ? "temporary" : "fixed";
    return {
      ok: true,
      self: {
        deviceId: "",
        displayName: String(this.settings?.deviceName || os.hostname() || "LocalMCP").trim(),
        platform: process.platform,
        isTemporaryTunnel,
        tunnelKind,
      },
      isTemporaryTunnel,
      tunnelKind,
      peers: [],
      discovery: { active: false, nearby: [], pendingRequests: [] },
    };
  }

  async getPeersState() {
    if (this._hasLivePeerBackend()) {
      try {
        return await this._requestPeerBackend("GET", "/api/peers");
      } catch {}
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc) {
      return this._buildEmptyPeersPayload();
    }
    const prov = String(this.activeProvider || this.settings?.tunnelProvider || "cloudflare_quick").trim().toLowerCase();
    const isTemporaryTunnel = this._isCurrentTunnelTemporary();
    svc.idleConfig.state.tunnelMode = prov === "auto" ? "cloudflare_quick" : prov;
    svc.idleConfig.state.quickTunnel = isTemporaryTunnel;
    svc.idleConfig.state.connectionMode = String(this.settings?.connectionMode || "tunnel").trim().toLowerCase();
    svc.idleConfig.state.deviceName = String(this.settings?.deviceName || "").trim();
    const self = svc.peerStore.getSelfInfo();
    const nearby = svc.lanDiscovery?.getNearbyPeers?.() || [];
    const presenceMap = new Map(nearby.map((item) => [item.deviceId, { online: true, directLan: true }]));
    const peers = svc.peerStore.listPeers({ sanitize: true, presenceMap });
    const discovery = svc.lanDiscovery?.getStatus?.() || { active: false, nearby: [], pendingRequests: [] };
    return {
      ok: true,
      self,
      isTemporaryTunnel: Boolean(self.isTemporaryTunnel),
      tunnelKind: self.tunnelKind || "local",
      peers,
      discovery,
    };
  }

  async createPeerInvite(payload = {}) {
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", "/api/peers/invite", payload);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc) return { ok: false, error: "Peer pairing service unavailable." };
    const invite = svc.peerStore.createPairingInvite({
      ttlMs: payload.ttlMs,
      permission: payload.permission,
    });
    return { ok: true, ...invite };
  }

  async joinPeerUri(payload = {}) {
    const rawUri = String(payload?.uri || payload?.code || payload?.input || "").trim();
    if (!rawUri) return { ok: false, error: "Missing pairing link or code." };
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", "/api/peers/join", { ...payload, uri: rawUri });
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc) return { ok: false, error: "Peer service requires an active connection." };
    const parsed = svc.peerStore.parsePairingInput(rawUri);
    const self = svc.peerStore.getSelfInfo();
    if (parsed.hubId && parsed.hubId === self.hubId) {
      return { ok: false, error: "Cannot pair a device with itself." };
    }
    const candidateOrigins = [];
    for (const addr of parsed?.endpoints?.lanAddresses || []) {
      const origin = /^https?:\/\//i.test(addr) ? addr : `http://${addr}`;
      candidateOrigins.push(origin.replace(/\/+$/, ""));
    }
    const pub = parsed?.endpoints?.publicHttpUrl || "";
    if (pub) candidateOrigins.push(pub.replace(/\/+$/, ""));
    if (candidateOrigins.length === 0) {
      return { ok: false, error: "Start LocalMCP connection or use full pairing URI." };
    }
    const inboundTokenForRemote = `lmcp_pt_${crypto.randomBytes(24).toString("base64url")}`;
    let remoteResp = null;
    let lastError = "Failed to reach peer device.";
    for (const origin of candidateOrigins) {
      try {
        const resRemote = await fetch(`${origin}/api/peers/accept-invite`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            token: parsed.token || parsed.shortCode,
            deviceId: self.hubId,
            alias: self.displayName,
            name: self.displayName,
            hostname: self.hostname,
            platform: self.platform,
            role: "peer",
            endpoints: self.endpoints,
            outboundTokenForHub: inboundTokenForRemote,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(4000),
        });
        const data = await resRemote.json().catch(() => null);
        if (resRemote.ok && data?.ok && data?.peerToken && data?.hub?.hubId) {
          remoteResp = data;
          break;
        }
        lastError = data?.error || `HTTP ${resRemote.status}`;
      } catch (err) {
        lastError = err?.message || "Connection failed";
      }
    }
    if (!remoteResp) {
      return { ok: false, error: lastError };
    }
    const savedPeer = svc.peerStore.upsertPeer({
      deviceId: remoteResp.hub.hubId,
      alias: payload.alias || remoteResp.hub.displayName || parsed.name || remoteResp.hub.hubId,
      hostname: remoteResp.hub.hostname || "",
      platform: remoteResp.hub.platform || parsed.platform || "linux",
      role: "peer",
      permission: payload.permission === "readonly" ? "readonly" : "full",
      peerToken: inboundTokenForRemote,
      outboundToken: remoteResp.peerToken,
      endpoints: remoteResp.hub.endpoints || parsed.endpoints || {},
    });
    this.emit("peer-event", { type: "peer_paired", peer: savedPeer, time: new Date().toISOString() });
    return {
      ok: true,
      peer: savedPeer,
      remotePermission: remoteResp.permission || "full",
      isTemporaryTunnel: Boolean(parsed.isTemporaryTunnel),
    };
  }

  async leasePeerDiscovery(payload = {}) {
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", "/api/peers/discovery/lease", payload);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc?.lanDiscovery) {
      return { ok: true, active: false, nearby: [], pendingRequests: [] };
    }
    const status = await svc.lanDiscovery.lease(payload);
    return { ok: true, ...status };
  }

  async stopPeerDiscovery() {
    if (this._hasLivePeerBackend()) {
      try {
        return await this._requestPeerBackend("POST", "/api/peers/discovery/stop", {});
      } catch {}
    }
    const svc = this._idlePeerServices;
    if (!svc?.lanDiscovery) {
      return { ok: true, active: false, nearby: [], pendingRequests: [] };
    }
    const status = svc.lanDiscovery.stop({ sendBye: true, clearNearby: true });
    return { ok: true, ...status };
  }

  async requestLanPair(payload = {}) {
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", "/api/peers/lan-request", payload);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc?.lanDiscovery) return { ok: false, error: "LAN discovery unavailable." };
    const result = await svc.lanDiscovery.requestPairing(payload);
    return { ok: true, ...result };
  }

  async approveLanPair(payload = {}) {
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", "/api/peers/lan-approve", payload);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc?.lanDiscovery) return { ok: false, error: "LAN discovery unavailable." };
    const result = await svc.lanDiscovery.approvePairing(payload);
    if (result?.approved && result?.peer) {
      this.emit("peer-event", { type: "peer_paired", peer: result.peer, time: new Date().toISOString() });
    }
    return { ok: true, ...result };
  }

  async updatePeer(payload = {}) {
    const deviceId = String(payload?.deviceId || "").trim();
    if (!deviceId) return { ok: false, error: "Missing deviceId." };
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("PATCH", `/api/peers/${encodeURIComponent(deviceId)}`, payload);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc?.peerStore) return { ok: false, error: "Peer store unavailable." };
    const updated = svc.peerStore.updatePeer(deviceId, {
      ...(payload.alias !== undefined ? { alias: payload.alias } : {}),
      ...(payload.name !== undefined ? { name: payload.name } : {}),
      ...(payload.permission !== undefined ? { permission: payload.permission } : {}),
    });
    if (!updated) return { ok: false, error: "Peer device not found." };
    this.emit("peer-event", { type: "peer_updated", peer: updated, time: new Date().toISOString() });
    return { ok: true, peer: updated };
  }

  async removePeer(payload = {}) {
    const deviceId = String(payload?.deviceId || "").trim();
    if (!deviceId) return { ok: false, error: "Missing deviceId." };
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("DELETE", `/api/peers/${encodeURIComponent(deviceId)}`);
    }
    const svc = await this._ensureIdlePeerServices();
    if (!svc?.peerStore) return { ok: false, error: "Peer store unavailable." };
    const removed = svc.peerStore.removePeer(deviceId);
    if (!removed) return { ok: false, error: "Peer device not found." };
    this.emit("peer-event", { type: "peer_revoked", deviceId, time: new Date().toISOString() });
    return { ok: true, deleted: true, deviceId };
  }

  async pingPeer(payload = {}) {
    const deviceId = String(payload?.deviceId || "").trim();
    if (!deviceId) return { ok: false, error: "Missing deviceId." };
    if (this._hasLivePeerBackend()) {
      return await this._requestPeerBackend("POST", `/api/peers/${encodeURIComponent(deviceId)}/ping`, {});
    }
    return { ok: false, connected: false, error: "Peer transport requires an active connection." };
  }

  async notifyActiveBackendReload() {
    if (this.phase !== "connected" || !this.sessionPort || !this.sessionSecret) {
      return false;
    }
    this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
    try {
      const res = await fetch(`http://127.0.0.1:${this.sessionPort}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": this.sessionSecret },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  getSharesDirPath() {
    return path.join(this.dataDir, ".mcp-artifacts", "shares");
  }

  async getPublicShareStats() {
    if (this.phase === "connected" && this.sessionPort && this.sessionSecret) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.sessionPort}/__local_admin/shares`, {
          headers: { "x-secret-key": this.sessionSecret },
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok) {
            return {
              ok: true,
              enabled: this.settings.allowPublicShare !== false,
              activeCount: Number(data.activeCount || 0),
              totalBlobBytes: Number(data.totalBlobBytes || 0),
            };
          }
        }
      } catch {}
    }
    const idxPath = path.join(this.getSharesDirPath(), "index.json");
    let activeCount = 0;
    let totalBlobBytes = 0;
    if (fs.existsSync(idxPath)) {
      try {
        const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
        const nowMs = Date.now();
        for (const rec of Object.values(idx?.shares || {})) {
          if (!rec) continue;
          if (rec.expiresAt && Date.parse(rec.expiresAt) <= nowMs) continue;
          activeCount += 1;
          totalBlobBytes += Number(rec.snapshotArtifactBytes || 0);
        }
      } catch {}
    }
    return {
      ok: true,
      enabled: this.settings.allowPublicShare !== false,
      activeCount,
      totalBlobBytes,
    };
  }

  async revokeAllPublicShares() {
    if (this.phase === "connected" && this.sessionPort && this.sessionSecret) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.sessionPort}/__local_admin/shares/revoke-all`, {
          method: "POST",
          headers: { "x-secret-key": this.sessionSecret },
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok) {
            return { ok: true, revokedCount: Number(data.revokedCount || 0) };
          }
        }
      } catch {}
    }
    const sharesDir = this.getSharesDirPath();
    let revokedCount = 0;
    const idxPath = path.join(sharesDir, "index.json");
    if (fs.existsSync(idxPath)) {
      try {
        const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
        revokedCount = Object.keys(idx?.shares || {}).length;
      } catch {}
    }
    if (fs.existsSync(sharesDir)) {
      try {
        fs.rmSync(sharesDir, { recursive: true, force: true });
      } catch {}
    }
    return { ok: true, revokedCount };
  }

  async updatePermission(key, enabled) {
    const nextPerms = { ...this.settings.permissions, [key]: Boolean(enabled) };
    this.saveSettings({ permissions: nextPerms });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async updatePermissionsBatch(permissionsMap) {
    this.saveSettings({ permissions: permissionsMap });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async setWorkspaceRoots(roots) {
    this.saveSettings({ autoScanDrives: false, manualAllowedRoots: roots, allowedRoots: roots });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async updateAllowedRoots(roots) {
    const drives = this.detectSystemDrives();
    const cleaned = Array.isArray(roots) ? roots.filter((p) => p && fs.existsSync(p)) : [];
    const manualOnly = cleaned.filter((p) => !drives.includes(p));
    const nextRoots = this.settings.autoScanDrives
      ? Array.from(new Set([...drives, ...cleaned]))
      : cleaned;
    this.saveSettings({
      allowedRoots: nextRoots,
      manualAllowedRoots: this.settings.autoScanDrives
        ? manualOnly.length > 0
          ? manualOnly
          : this.settings.manualAllowedRoots
        : cleaned,
    });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async setAutoScanDrives(enabled) {
    const on = Boolean(enabled);
    const drives = this.detectSystemDrives();
    if (on) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p));
      const merged = Array.from(new Set([...drives, ...extra]));
      this.saveSettings({ autoScanDrives: true, allowedRoots: merged });
    } else {
      const manual = Array.isArray(this.settings.manualAllowedRoots)
        ? this.settings.manualAllowedRoots.filter((p) => p && fs.existsSync(p) && !drives.includes(p))
        : [];
      const fallback = manual.length > 0 ? manual : [os.homedir()];
      this.saveSettings({ autoScanDrives: false, allowedRoots: fallback, manualAllowedRoots: fallback });
    }
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async rescanDrives() {
    const drives = this.detectSystemDrives();
    if (this.settings.autoScanDrives) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p) && !drives.includes(p));
      this.saveSettings({ allowedRoots: Array.from(new Set([...drives, ...extra])) });
      await this.notifyActiveBackendReload();
    }
    this.emitState();
    return this.getSnapshot();
  }

  readGuideContent() {
    if (!fs.existsSync(this.guidePath)) return "";
    try {
      return fs.readFileSync(this.guidePath, "utf8");
    } catch (err) {
      this.writeAppLog("error", `readGuideContent failed (${this.guidePath}): ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  saveGuideContent(content) {
    fs.writeFileSync(this.guidePath, String(content ?? ""), "utf8");
    void this.notifyActiveBackendReload();
    return { ok: true };
  }

  async buildInstructionPreview(guideRawOverride, { homedir = os.homedir() } = {}) {
    const { buildServerInstructions, resolveGlobalInstructionSource } = await this.importAppModule(
      "src",
      "core",
      "context-discovery.js"
    );
    const serverName = String(this.settings.deviceName || "").trim() || this.getDefaultDeviceName();
    const guideSourceMode = this.settings.guideSourceMode || "auto";
    const guideSourceFile = this.settings.guideSourceFile || "";
    const guideSources = resolveGlobalInstructionSource({
      mode: guideSourceMode,
      filePath: guideSourceFile,
      homedir,
    });
    const instructions = buildServerInstructions({
      config: {
        state: {
          platform: process.platform,
          serverName,
          version: this.appVersion,
          allowedRoots: this.settings.allowedRoots,
          guideFilePath: this.guidePath,
          guideSourceMode,
          guideSourceFile,
          homedir,
          primarySkillDir: this.settings.primarySkillDir || "",
          disabledSkills: this.settings.disabledSkills || [],
          pinnedSkills: this.settings.pinnedSkills || [],
          uiLanguage: this.settings.language || "auto",
        },
      },
      ...(guideRawOverride !== undefined ? { guideRawOverride: String(guideRawOverride) } : {}),
    });
    return {
      instructions,
      length: instructions.length,
      firstWindowChars: 512,
      guideSources: {
        mode: guideSources.mode,
        filePath: guideSources.filePath,
        activeFile: guideSources.activeFile,
        files: guideSources.files,
        missing: guideSources.missing || [],
      },
    };
  }

  async setAutoInjectMesh(enabled, { homedir = os.homedir() } = {}) {
    const on = Boolean(enabled);
    const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { withExecutableLookupCache } = await this.importAppModule("src", "agents", "availability.js");
    const locale = this.settings.language || "auto";
    if (on) {
      const cachedProbes = this._agentProbeCache.get(homedir);
      const detectedEngines =
        cachedProbes && Date.now() - cachedProbes.at < 30_000
          ? cachedProbes.detectedEngines
          : withExecutableLookupCache(() => {
              const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
              return new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
            });
      const res = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale, {
        version: this.appVersion,
        localPort: this.sessionPort || this.settings.preferredLocalPort || 0,
        platform: process.platform,
        permissions: this.settings.permissions,
      });
      const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
      this.saveSettings({ autoInjectMesh: true, meshDir: res.ok ? primaryDir : this.settings.meshDir || "" });
    } else {
      cleanupOwnedMeshEverywhere(this.settings.meshDir || this.settings.primarySkillDir, homedir);
      this.saveSettings({ autoInjectMesh: false, meshDir: "" });
    }
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async setSkillPackEnabled(packId, enabled, { homedir = os.homedir() } = {}) {
    const id = String(packId || "").trim();
    const on = Boolean(enabled);
    const { installSkillPack, uninstallSkillPack } = await this.importAppModule("src", "core", "skill-packs.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { withExecutableLookupCache } = await this.importAppModule("src", "agents", "availability.js");
    const current = new Set(Array.isArray(this.settings.enabledSkillPacks) ? this.settings.enabledSkillPacks : []);
    if (on) {
      const cachedProbes = this._agentProbeCache.get(homedir);
      const detectedEngines =
        cachedProbes && Date.now() - cachedProbes.at < 30_000
          ? cachedProbes.detectedEngines
          : withExecutableLookupCache(() => {
              const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
              return new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
            });
      installSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale: this.settings.language || "auto",
        detectedEngines,
      });
      current.add(id);
    } else {
      uninstallSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
      });
      current.delete(id);
    }
    this.saveSettings({ enabledSkillPacks: Array.from(current) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async setSessionEngineEnabled(engine, enabled, { homedir = os.homedir() } = {}) {
    const clean = String(engine || "").trim().toLowerCase();
    if (!clean) throw new Error("Missing engine id.");
    const next = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );
    if (enabled) next.delete(clean);
    else next.add(clean);
    this.saveSettings({ disabledSessionEngines: Array.from(next) });
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async launchAgentEngine(engine, { homedir = os.homedir() } = {}) {
    const clean = String(engine || "").trim().toLowerCase();
    if (!clean) throw new Error("Missing engine id.");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { launchAgentEngine } = await this.importAppModule("src", "agents", "launch.js");
    const providers = createDefaultProviders({ homeDir: homedir });
    const provider = providers.get(clean) || null;
    const res = await launchAgentEngine({
      engine: clean,
      provider,
      homeDir: homedir,
      waitReadyMs: 4500,
    });
    this.invalidateDiscoverToolsCache({ includeAgentProbes: true });
    const library = await this.discoverLocalTools({ autoSync: false, homedir, force: true });
    return {
      ok: true,
      engine: res.engine || clean,
      launched: Boolean(res.launched),
      alreadyRunning: Boolean(res.alreadyRunning),
      ready: Boolean(res.ready),
      library,
    };
  }

  async setSkillExposed(name, exposed, { homedir = os.homedir() } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Missing skill name.");
    const key = clean.toLowerCase();
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    if (exposed) next.delete(key);
    else next.set(key, clean);
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async setSkillsExposedBatch(names, exposed, { homedir = os.homedir() } = {}) {
    const list = Array.isArray(names)
      ? names.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    for (const item of list) {
      const key = item.toLowerCase();
      if (exposed) next.delete(key);
      else next.set(key, item);
    }
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async setSkillPinned(name, pinned, { homedir = os.homedir() } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Missing skill name.");
    const key = clean.toLowerCase();
    const maxPinned = 10;
    const next = new Map(
      (Array.isArray(this.settings.pinnedSkills) ? this.settings.pinnedSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    if (pinned) {
      if (!next.has(key) && next.size >= maxPinned) {
        const current = await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
        return { ...current, pinLimitReached: true, maxPinnedSkills: maxPinned };
      }
      next.set(key, clean);
    } else {
      next.delete(key);
    }
    this.saveSettings({ pinnedSkills: Array.from(next.values()).slice(0, maxPinned) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    this.invalidateDiscoverToolsCache({ includeAgentProbes: false });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir, reuseAgentProbes: true });
  }

  async discoverLocalTools({
    autoSync = true,
    homedir = this.homedir,
    forceReloadMeshModule = false,
    force = false,
    reuseAgentProbes = false,
  } = {}) {
    const DISCOVER_CACHE_TTL_MS = 30_000;
    const { autoSyncSig, settingsSig } = this._buildDiscoverToolsSignatures(homedir);
    const now = Date.now();
    const needsAutoSyncNow =
      Boolean(autoSync) &&
      (Boolean(force) ||
        Boolean(forceReloadMeshModule) ||
        now - (this._lastAutoSyncByKey.get(autoSyncSig) || 0) >= DISCOVER_CACHE_TTL_MS);

    if (!force && !forceReloadMeshModule && !needsAutoSyncNow) {
      const cached = this._discoverToolsCache.get(settingsSig);
      if (cached && now - cached.at < DISCOVER_CACHE_TTL_MS && this._dirMtimesUnchanged(cached.dirMtimes)) {
        return cached.value;
      }
    }

    const flightKey = `${settingsSig}|${needsAutoSyncNow ? 1 : 0}`;
    if (!force && !forceReloadMeshModule) {
      const existingFlight =
        this._discoverToolsInFlight.get(`${settingsSig}|1`) ||
        (!needsAutoSyncNow ? this._discoverToolsInFlight.get(flightKey) : null);
      if (existingFlight) {
        return await existingFlight;
      }
    }

    const runPromise = this._discoverLocalToolsInternal({
      autoSync: needsAutoSyncNow,
      autoSyncSig,
      homedir,
      forceReloadMeshModule,
      force,
      reuseAgentProbes,
    });
    this._discoverToolsInFlight.set(flightKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this._discoverToolsInFlight.get(flightKey) === runPromise) {
        this._discoverToolsInFlight.delete(flightKey);
      }
    }
  }

  async _discoverLocalToolsInternal({
    autoSync = true,
    autoSyncSig = "",
    homedir = this.homedir,
    forceReloadMeshModule = false,
    force = false,
    reuseAgentProbes = false,
  } = {}) {
    const DISCOVER_CACHE_TTL_MS = 30_000;
    const { discoverLocalSkills, invalidateDiscoveryCache } = await this.importAppModule(
      "src",
      "core",
      "context-discovery.js"
    );
    const { TOOL_CATALOG, resolveCatalogParentDir, resolveCatalogSkillDir } = await this.importAppModule(
      "src",
      "core",
      "tool-catalog.js"
    );
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { withExecutableLookupCache } = await this.importAppModule("src", "agents", "availability.js");
    const meshModuleUrl = pathToFileURL(path.join(this.rootDir, "src", "core", "mesh.js")).href;
    const { autoSyncMesh, meshInstalled } = await import(
      forceReloadMeshModule ? `${meshModuleUrl}?reload=${Date.now()}` : meshModuleUrl
    );
    const { listSkillPacks, syncEnabledSkillPacks } = await this.importAppModule("src", "core", "skill-packs.js");
    const { detectAllAcpAgents, enrichProbeWithAcp } = await this.importAppModule("src", "agents", "acp-registry.js");

    if (force) {
      invalidateDiscoveryCache();
      this.invalidateDiscoverToolsCache({ includeAgentProbes: true });
      try {
        const { clearEcosystemScanCache } = await this.importAppModule("src", "agents", "ecosystem-discovery.js");
        clearEcosystemScanCache?.();
      } catch {}
      try {
        const { clearEmbeddedRuntimeCache } = await this.importAppModule("src", "agents", "embedded-runtimes.js");
        clearEmbeddedRuntimeCache?.();
      } catch {}
    }

    const canReuseProbeCache =
      !force &&
      !forceReloadMeshModule &&
      (Boolean(reuseAgentProbes) || homedir === this.homedir);
    const cachedProbes = canReuseProbeCache ? this._agentProbeCache.get(homedir) : null;
    let agents;
    let acpDetected;
    let acpByEngine;
    let detectedEngines;
    if (cachedProbes && Date.now() - cachedProbes.at < DISCOVER_CACHE_TTL_MS) {
      ({ agents, acpDetected, acpByEngine, detectedEngines } = cachedProbes);
    } else {
      const probed = withExecutableLookupCache(() => {
        const rawAgents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
        const nextAcpDetected = detectAllAcpAgents();
        const nextAcpByEngine = new Map(
          nextAcpDetected.map((item) => [String(item.engine || "").toLowerCase(), item])
        );
        const nextAgents = rawAgents.map((probe) =>
          enrichProbeWithAcp(probe, { precomputedByEngine: nextAcpByEngine })
        );
        const nextDetectedEngines = new Set(
          [
            ...nextAgents.filter((a) => a.installed || a.running).map((a) => a.engine),
            ...nextAcpDetected.filter((a) => a.acpSupported).map((a) => a.engine),
          ].filter(Boolean)
        );
        return {
          agents: nextAgents,
          acpDetected: nextAcpDetected,
          acpByEngine: nextAcpByEngine,
          detectedEngines: nextDetectedEngines,
        };
      });
      ({ agents, acpDetected, acpByEngine, detectedEngines } = probed);
      this._agentProbeCache.set(homedir, {
        at: Date.now(),
        agents,
        acpDetected,
        acpByEngine,
        detectedEngines,
      });
      if (this._agentProbeCache.size > 8) {
        const oldestKey = this._agentProbeCache.keys().next().value;
        if (oldestKey !== undefined) this._agentProbeCache.delete(oldestKey);
      }
    }

    const autoInject = this.settings.autoInjectMesh !== false;
    const locale = this.settings.language || "auto";

    let didAutoSync = false;
    if (autoSync) {
      didAutoSync = true;
      if (autoInject) {
        const syncRes = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale, {
          version: this.appVersion,
          localPort: this.sessionPort || this.settings.preferredLocalPort || 0,
          platform: process.platform,
          permissions: this.settings.permissions,
        });
        if (syncRes.ok) {
          const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
          if (this.settings.meshDir !== primaryDir) {
            this.saveSettings({ meshDir: primaryDir });
          }
        }
      }
      syncEnabledSkillPacks({
        enabledPackIds: this.settings.enabledSkillPacks || [],
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale,
        detectedEngines,
      });
      if (autoSyncSig) {
        this._lastAutoSyncByKey.set(autoSyncSig, Date.now());
        if (this._lastAutoSyncByKey.size > 16) {
          const oldestKey = this._lastAutoSyncByKey.keys().next().value;
          if (oldestKey !== undefined) this._lastAutoSyncByKey.delete(oldestKey);
        }
      }
    }

    const skills = discoverLocalSkills({
      homedir,
      primarySkillDir: this.settings.primarySkillDir,
      disabledSkills: this.settings.disabledSkills || [],
      pinnedSkills: this.settings.pinnedSkills || [],
      includeDisabled: true,
      useCache: !force && !didAutoSync,
    });
    const installed = meshInstalled(this.settings.meshDir || this.settings.primarySkillDir, homedir);
    const skillPacks = listSkillPacks({
      primarySkillDir: this.settings.primarySkillDir,
      homedir,
      locale,
      enabledPackIds: this.settings.enabledSkillPacks || [],
    });

    const statusRank = {
      primary: 0,
      running: 1,
      ready: 2,
      session: 3,
      linked: 4,
      detected: 5,
      missing: 6,
    };

    const disabledSet = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );

    const catalogRows = [];
    if (skills.activeDirectory.id === "custom") {
      const customDirRec = skills.directories.find((d) => d.id === "custom");
      catalogRows.push({
        id: "custom",
        label: skills.activeDirectory.label,
        engine: "",
        isPrimary: true,
        installedProgram: false,
        sessionEnabled: false,
        detected: true,
        status: "primary",
        skillDir: skills.activeDirectory.path,
        executable: "",
        openTargetPath: skills.activeDirectory.path,
        skillCount: skills.activeDirectory.skillCount,
        dirSkills: customDirRec?.skills || [],
        linked: false,
        hasMesh: installed,
      });
    }

    const catalogEngines = new Set();
    for (const entry of TOOL_CATALOG) {
      const skillDir = resolveCatalogSkillDir(entry, homedir);
      const parentDir = resolveCatalogParentDir(entry, homedir);
      const dirRecord = skills.directories.find((d) => d.id === entry.id) || null;
      const engineKey = String(entry.engine || "").toLowerCase();
      if (engineKey) catalogEngines.add(engineKey);
      const agentRecord = entry.engine ? agents.find((a) => a.engine === entry.engine) || null : null;
      const acpRecord = engineKey ? acpByEngine.get(engineKey) || null : null;
      const acpSupported = Boolean(agentRecord?.acpSupported || acpRecord?.acpSupported);
      const acpCommand = agentRecord?.acpCommand || acpRecord?.acpCommand || "";
      const isPrimary = path.relative(skillDir, skills.activeDirectory.path) === "";
      const skillDirExists = fs.existsSync(skillDir);
      const parentExists = skillDirExists || fs.existsSync(parentDir);
      const installedProgram = Boolean(agentRecord?.installed || agentRecord?.running || acpSupported);
      const detected = Boolean(isPrimary || dirRecord || parentExists || installedProgram);
      const executable = agentRecord?.executable || acpRecord?.acpBin || acpRecord?.commandPath || "";
      const openTargetPath = skillDirExists
        ? skillDir
        : fs.existsSync(parentDir)
        ? parentDir
        : executable && fs.existsSync(executable)
        ? path.dirname(executable)
        : "";

      let status = "missing";
      if (isPrimary) status = "primary";
      else if (agentRecord?.running) status = "running";
      else if (agentRecord ? agentRecord.available : acpSupported) status = "ready";
      else if (agentRecord?.installed || acpSupported) status = "session";
      else if (dirRecord?.linked) status = "linked";
      else if (detected) status = "detected";

      const hostLabel = agentRecord?.hostLabel || acpRecord?.hostLabel || "";
      const hostId = agentRecord?.hostId || acpRecord?.hostId || "";
      const embeddedHosts = Array.isArray(agentRecord?.embeddedHosts) ? agentRecord.embeddedHosts : [];

      catalogRows.push({
        id: entry.id,
        label: entry.label,
        engine: entry.engine || "",
        isPrimary,
        installedProgram,
        sessionEnabled: Boolean(entry.engine && !disabledSet.has(engineKey)),
        detected,
        status,
        agentIssue: agentRecord?.issue || null,
        agentNextStep: agentRecord?.nextStep || "",
        agentActivationMode: agentRecord?.activationMode || (acpSupported ? "acp" : ""),
        canLaunch: Boolean(agentRecord?.canLaunch),
        ...(hostId ? { hostId } : {}),
        ...(hostLabel ? { hostLabel } : {}),
        ...(embeddedHosts.length > 0 ? { embeddedHosts } : {}),
        skillDir,
        executable,
        openTargetPath,
        skillCount: dirRecord?.skillCount ?? 0,
        dirSkills: dirRecord?.skills || [],
        linked: Boolean(dirRecord?.linked),
        hasMesh: Boolean(dirRecord?.hasMesh || (isPrimary && installed)),
        acpSupported,
        acpCommand,
      });
    }

    for (const acp of acpDetected) {
      const engineKey = String(acp.engine || "").toLowerCase();
      if (!acp.acpSupported || !engineKey || catalogEngines.has(engineKey)) continue;
      const executable = acp.acpBin || acp.commandPath || "";
      const openTargetPath = executable && fs.existsSync(executable) ? path.dirname(executable) : "";
      catalogRows.push({
        id: `acp-${engineKey}`,
        label: acp.label || acp.engine,
        engine: acp.engine,
        isPrimary: false,
        installedProgram: true,
        sessionEnabled: !disabledSet.has(engineKey),
        detected: true,
        status: "ready",
        agentIssue: null,
        agentNextStep: "",
        agentActivationMode: "acp",
        ...(acp.hostId ? { hostId: acp.hostId } : {}),
        ...(acp.hostLabel ? { hostLabel: acp.hostLabel } : {}),
        skillDir: "",
        executable,
        openTargetPath,
        skillCount: 0,
        dirSkills: [],
        linked: false,
        hasMesh: false,
        acpSupported: true,
        acpCommand: acp.acpCommand || "",
      });
    }

    catalogRows.sort((a, b) => {
      const ra = statusRank[a.status] ?? 9;
      const rb = statusRank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (b.skillCount !== a.skillCount) return b.skillCount - a.skillCount;
      return a.label.localeCompare(b.label);
    });

    const result = {
      ...skills,
      installed,
      autoInjectMesh: autoInject,
      disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
      pinnedSkills: Array.isArray(this.settings.pinnedSkills) ? [...this.settings.pinnedSkills] : [],
      maxPinnedSkills: 10,
      disabledSessionEngines: Array.from(disabledSet),
      skillPacks,
      agents,
      catalogRows,
    };

    const primaryPath = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
    const trackedDirs = new Set([primaryPath]);
    for (const d of skills.directories || []) {
      if (d?.path) trackedDirs.add(d.path);
    }
    const dirMtimes = Array.from(trackedDirs, (dirPath) => [dirPath, this._safeStatMtimeSize(dirPath).mtimeMs]);
    const { settingsSig: finalSig } = this._buildDiscoverToolsSignatures(homedir);
    this._discoverToolsCache.set(finalSig, {
      at: Date.now(),
      dirMtimes,
      value: result,
    });
    if (this._discoverToolsCache.size > 12) {
      const oldestKey = this._discoverToolsCache.keys().next().value;
      if (oldestKey !== undefined) this._discoverToolsCache.delete(oldestKey);
    }
    return result;
  }

  async _ensureStandbyQuotaService() {
    if (this._quotaService) return this._quotaService;
    const { createQuotaService } = await this.importAppModule("src", "ui", "engine-quota.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { withExecutableLookupCache } = await this.importAppModule("src", "agents", "availability.js");
    const { enrichProbeWithAcp } = await this.importAppModule("src", "agents", "acp-registry.js");
    const providers = createDefaultProviders({ env: process.env, homeDir: this.homedir });
    const service = createQuotaService({
      homeDir: this.homedir,
      env: process.env,
      getProbes: () => {
        const cached = this._agentProbeCache.get(this.homedir);
        if (cached && Date.now() - cached.at < 30_000 && Array.isArray(cached.agents)) {
          return cached.agents;
        }
        return withExecutableLookupCache(() =>
          Array.from(providers.values(), (provider) => enrichProbeWithAcp(provider.probe(), { home: this.homedir }))
        );
      },
    });
    if (this.disposed) {
      service.close?.();
      return null;
    }
    this._quotaService = service;
    return service;
  }

  async getAgentQuotas({ forceRefresh = false } = {}) {
    const QUOTA_CACHE_TTL_MS = 15_000;
    if (!forceRefresh && this._agentQuotasCache && Date.now() - this._agentQuotasCache.at < QUOTA_CACHE_TTL_MS) {
      return this._agentQuotasCache.value;
    }
    if (!forceRefresh && this._agentQuotasInFlight) {
      return await this._agentQuotasInFlight;
    }

    const fetchPromise = (async () => {
      if (this.phase === "connected" && this.sessionPort && this.sessionSecret) {
        try {
          const res = await fetch(
            `http://127.0.0.1:${this.sessionPort}/__local_admin/quota${forceRefresh ? "?refresh=1" : ""}`,
            {
              method: "GET",
              headers: { "x-secret-key": this.sessionSecret },
              signal: AbortSignal.timeout(forceRefresh ? 8000 : 4000),
            }
          );
          if (res.ok) {
            const data = await res.json();
            if (data && Array.isArray(data.engines)) {
              const payload = { ok: true, ...data };
              this._agentQuotasCache = { at: Date.now(), value: payload };
              return payload;
            }
          }
        } catch {
          // Fallback to local standby shared quota service
        }
      }
      const service = await this._ensureStandbyQuotaService();
      if (!service) {
        return { ok: true, generatedAt: new Date().toISOString(), engines: [] };
      }
      const overview = await service.getOverview({ forceRefresh: Boolean(forceRefresh) });
      const payload = { ok: true, ...overview };
      this._agentQuotasCache = { at: Date.now(), value: payload };
      return payload;
    })();

    if (!forceRefresh) {
      this._agentQuotasInFlight = fetchPromise;
    }
    try {
      return await fetchPromise;
    } finally {
      if (this._agentQuotasInFlight === fetchPromise) {
        this._agentQuotasInFlight = null;
      }
    }
  }

  _readTailLinesForLogPage(file, size, safeLimit) {
    const TAIL_THRESHOLD = 512 * 1024;
    if (!size || size <= TAIL_THRESHOLD) {
      const allLines = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      return {
        lines: allLines.slice(-safeLimit),
        totalCount: allLines.length,
      };
    }
    const tailBytes = Math.min(size, Math.max(256 * 1024, safeLimit * 1024));
    const startOffset = Math.max(0, size - tailBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(tailBytes);
      const readLen = fs.readSync(fd, buf, 0, tailBytes, startOffset);
      let text = buf.subarray(0, readLen).toString("utf8");
      if (startOffset > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      const tailLines = text.split(/\r?\n/).filter(Boolean);
      const lines = tailLines.slice(-safeLimit);
      let approxTotal = tailLines.length;
      if (startOffset > 0) {
        const avgLineBytes = Math.max(48, Math.round(readLen / Math.max(1, tailLines.length)));
        approxTotal = tailLines.length + Math.max(1, Math.round(startOffset / avgLineBytes));
      }
      return { lines, totalCount: approxTotal };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  readLogsPage(source = "audit", limit = 300) {
    const safeLimit = Math.max(1, Number(limit) || 300);
    const cacheKey = `${source}|${safeLimit}`;
    const redact = (text) =>
      String(text || "").replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]");

    if (source === "audit") {
      const file = path.join(this.auditDir, "actions.jsonl");
      if (!fs.existsSync(file)) return { records: [], totalCount: 0, truncated: false, omittedCount: 0 };
      const st = this._safeStatMtimeSize(file);
      const cached = this._logsPageCache.get(cacheKey);
      if (cached && cached.file === file && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.value;
      }
      const { lines, totalCount } = this._readTailLinesForLogPage(file, st.size, safeLimit);
      const records = lines.map((line, idx) => {
        try {
          const obj = JSON.parse(line);
          const isError =
            obj.ok === false ||
            obj.status === "error" ||
            (typeof obj.exitCode === "number" && obj.exitCode !== 0);
          const parts = [];
          if (isError) parts.push("调用失败");
          if (typeof obj.durationMs === "number") parts.push(`${obj.durationMs}ms`);
          if (obj.authKind) {
            parts.push(
              obj.authKind === "secret-key"
                ? "密钥鉴权"
                : obj.authKind === "oauth"
                ? "OAuth"
                : String(obj.authKind)
            );
          }
          if (obj.caller) parts.push(String(obj.caller));
          if (obj.path) parts.push(obj.path);
          if (Array.isArray(obj.command)) parts.push(obj.command.join(" "));
          if (obj.target && parts.length === 0) parts.push(obj.target);
          if (obj.x !== undefined && obj.y !== undefined) parts.push(`(${obj.x}, ${obj.y})`);
          if (Array.isArray(obj.keys)) parts.push(obj.keys.join("+"));
          const toolName = obj.tool || "call";
          return {
            id: `${obj.time || idx}-${idx}`,
            time: obj.time || "",
            level: isError ? "error" : "info",
            tool: toolName,
            message: parts.length > 0 ? `[${toolName}]  ${parts.join(" · ")}` : `[${toolName}]`,
            raw: redact(line),
          };
        } catch {
          return { id: `raw-${idx}`, time: "", level: "info", tool: "call", message: redact(line), raw: redact(line) };
        }
      });
      const result = {
        records,
        totalCount,
        truncated: totalCount > records.length,
        omittedCount: Math.max(0, totalCount - records.length),
      };
      this._logsPageCache.set(cacheKey, { file, mtimeMs: st.mtimeMs, size: st.size, value: result });
      return result;
    }

    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;

    if (!fs.existsSync(file)) return { records: [], totalCount: 0, truncated: false, omittedCount: 0 };
    const st = this._safeStatMtimeSize(file);
    const cached = this._logsPageCache.get(cacheKey);
    if (cached && cached.file === file && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.value;
    }
    const { lines, totalCount } = this._readTailLinesForLogPage(file, st.size, safeLimit);

    const records = lines.map((rawLine, idx) => {
      const clean = redact(rawLine);
      let level = "info";
      if (/\b(ERR|ERROR|FTL|FATAL)\b/i.test(clean)) level = "error";
      else if (/\b(WARN|WARNING)\b/i.test(clean)) level = "warn";
      const timeMatch = clean.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)/);
      return {
        id: `${source}-${idx}`,
        time: timeMatch ? timeMatch[1] : "",
        level,
        message: clean,
        raw: clean,
      };
    });
    const result = {
      records,
      totalCount,
      truncated: totalCount > records.length,
      omittedCount: Math.max(0, totalCount - records.length),
    };
    this._logsPageCache.set(cacheKey, { file, mtimeMs: st.mtimeMs, size: st.size, value: result });
    return result;
  }

  readLogs(source = "audit", limit = 300) {
    return this.readLogsPage(source, limit).records;
  }

  async clearLog(source = "audit") {
    for (const k of Array.from(this._logsPageCache.keys())) {
      if (k.startsWith(`${source}|`)) this._logsPageCache.delete(k);
    }
    if (source === "audit") {
      this._cachedAuditCalls = 0;
      const f = path.join(this.auditDir, "actions.jsonl");
      if (fs.existsSync(f)) {
        await fsp.writeFile(f, "", "utf8").catch(() => {});
      }
      return { ok: true };
    }
    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;
    if (fs.existsSync(file)) {
      await fsp.writeFile(file, "", "utf8").catch(() => {});
    }
    return { ok: true };
  }

  async waitForHttpReady(url, timeoutMs, gen, child = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && this.generation === gen) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        return false;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      if (await probeLoopbackHttpHealth(url, Math.min(1500, Math.max(100, remainingMs)))) {
        return true;
      }
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        return false;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  async killProcessTree(pid) {
    if (!pid || !Number.isFinite(Number(pid))) return;
    if (process.platform === "win32") {
      try {
        await execFileAsync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        try { process.kill(Number(pid)); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      return;
    }
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        process.kill(Number(pid), 0);
      } catch (err) {
        if (err?.code === "ESRCH") return;
      }
    }
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }

  async dispose() {
    this.disposed = true;
    try {
      this.schedulePersistToolCalls({ immediate: true });
    } catch {}
    await this._disposeIdlePeerServices().catch(() => {});
    try {
      flushUiEngagement({ artifactDir: this.artifactDir, dataDir: this.dataDir });
    } catch {}
    this._downloadSessionId = 0;
    this._downloadInFlight = null;
    if (this._downloadAbortController && !this._downloadAbortController.signal.aborted) {
      try {
        this._downloadAbortController.abort(new Error("RUNTIME_DISPOSED"));
      } catch {}
    }
    this._downloadAbortController = null;
    this.clearErrorRecovery();
    this.stopTunnelWatchdog();
    if (this.hotSwapTimer) {
      clearTimeout(this.hotSwapTimer);
      this.hotSwapTimer = null;
    }
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
      this.agentDiscoveryTimer = null;
    }
    if (this._quotaService) {
      this._quotaService.close?.();
      this._quotaService = null;
    }
    this.generation += 1;
    await this.cleanupChildrenOnly();
    for (const pending of [this.activeHotSwapPromise, this.activeReloadPromise, this._downloadSettledPromise]) {
      if (pending) {
        await Promise.race([
          pending.catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
        await this.cleanupChildrenOnly();
      }
    }
  }
}

module.exports = {
  RuntimeManager,
  adoptDownloadedCloudflareCert,
  STICKY_PORT_MIN,
  STICKY_PORT_MAX,
  isExcludedStickyPort,
  normalizePreferredLocalPort,
  hasActiveTunInterface,
  pickPreferredLanIpv4,
  buildCleanTunnelEnv,
  isTunnelTransportError,
  parseCloudflaredMetricsOrigin,
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
};
