"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const UPDATE_STATES = Object.freeze([
  "idle",
  "checking",
  "available",
  "downloading",
  "verifying",
  "ready_to_restart",
  "disabled",
  "error",
]);

const UPDATE_POLICIES = Object.freeze([
  "auto_hot_notify_restart",
  "notify_only",
  "disabled",
]);

const UPDATE_CHANNELS = Object.freeze([
  "stable",
  "preview",
]);

const DEFAULT_UPDATE_POLICY = "auto_hot_notify_restart";
const DEFAULT_UPDATE_CHANNEL = "stable";
const DEFAULT_RELEASE_URL = "https://github.com/ssesweb/local-mcp/releases/latest";
const MAX_HIGHLIGHTS = 3;
const MAX_SUMMARY_CHARS = 140;
const MAX_HIGHLIGHT_CHARS = 160;
const DEFAULT_STALE_TASK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const AMBIENT_QUIET_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const AMBIENT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const AMBIENT_PENDING_UPDATE_MS = 3 * 24 * 60 * 60 * 1000;
const AMBIENT_CALL_MILESTONES = Object.freeze([1000, 5000, 20000, 100000]);
const MAX_AMBIENT_SUMMARY_CHARS = 180;

const SECURITY_SIGNAL_RE =
  /\b(?:security|cve-\d{4}-\d+|vulnerability|vuln|exploit|rce|xss|csrf|ssrf|privilege\s+escalation|auth\s+bypass|critical\s+fix|hotfix)\b|安全漏洞|高危|紧急修复|权限绕过|越权|注入漏洞/i;

const processNotifiedVersionMap = new Map();
const processConsumedPostUpdateMap = new Map();
const engagementCacheMap = new Map();

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomicSafe(filePath, data) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

function parseSemverParts(raw) {
  const clean = String(raw || "0.0.0")
    .trim()
    .replace(/^v/i, "")
    .split("+")[0];
  const dashIdx = clean.indexOf("-");
  const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
  const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
  const core = coreStr.split(".").map((n) => parseInt(n, 10) || 0);
  const pre = preStr
    ? preStr
        .split(".")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
  return { core, pre };
}

/**
 * Compare two SemVer 2.0 version strings (major.minor.patch with optional prerelease identifiers).
 */
function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa.core[i] || 0) !== (pb.core[i] || 0)) {
      return (pa.core[i] || 0) > (pb.core[i] || 0) ? 1 : -1;
    }
  }
  const aHasPre = pa.pre.length > 0;
  const bHasPre = pb.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const na = Number(ia);
      const nb = Number(ib);
      if (na !== nb) return na > nb ? 1 : -1;
      continue;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

function isPreviewVersion(version) {
  return /-(?:preview|alpha|beta|rc)\b/i.test(String(version || "").trim());
}

function normalizeUpdateChannel(channel, currentVersion = "") {
  const raw = String(channel || "").trim().toLowerCase();
  if (UPDATE_CHANNELS.includes(raw)) {
    return raw;
  }
  if (currentVersion && isPreviewVersion(currentVersion)) {
    return "preview";
  }
  return DEFAULT_UPDATE_CHANNEL;
}

function maxSemver(a, b) {
  const sa = String(a || "").trim().replace(/^v/i, "");
  const sb = String(b || "").trim().replace(/^v/i, "");
  if (!sa) return sb;
  if (!sb) return sa;
  return compareSemver(sa, sb) >= 0 ? sa : sb;
}

/**
 * Normalize update policy string with optional legacy autoUpdate boolean fallback.
 */
function normalizeUpdatePolicy(policy, autoUpdateFallback = undefined) {
  const raw = String(policy || "").trim().toLowerCase();
  if (UPDATE_POLICIES.includes(raw)) {
    return raw;
  }
  if (typeof autoUpdateFallback === "boolean") {
    return autoUpdateFallback ? "auto_hot_notify_restart" : "notify_only";
  }
  return DEFAULT_UPDATE_POLICY;
}

function isAutoUpdateEnabledForPolicy(policy) {
  return normalizeUpdatePolicy(policy) === "auto_hot_notify_restart";
}

function resolveArtifactDir({ artifactDir = "", dataDir = "" } = {}) {
  if (artifactDir) return String(artifactDir);
  if (dataDir) return path.join(String(dataDir), ".mcp-artifacts");
  return "";
}

function getUpdateStateFilePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "update-state.json") : "";
}

function getUiEngagementFilePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "ui-engagement.json") : "";
}

/**
 * Load release notes metadata from bundled version.json as offline digest fallback.
 */
function loadBundledVersionMeta(appRoot = "") {
  const candidates = [
    appRoot ? path.join(String(appRoot), "version.json") : "",
    path.resolve(__dirname, "..", "..", "version.json"),
  ].filter(Boolean);
  for (const fp of candidates) {
    const parsed = readJsonSafe(fp);
    if (parsed && typeof parsed === "object" && parsed.version) {
      return {
        version: String(parsed.version || "").trim().replace(/^v/i, ""),
        notes: Array.isArray(parsed.notes) ? parsed.notes.map(String) : [],
        notesI18n: parsed.notesI18n && typeof parsed.notesI18n === "object" ? parsed.notesI18n : {},
        publishedAt: String(parsed.releasedAt || parsed.publishedAt || "").trim(),
        releaseUrl: String(parsed.releasePage || parsed.releaseUrl || DEFAULT_RELEASE_URL).trim(),
      };
    }
  }
  return null;
}

function getDesktopSettingsFilePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "desktop-settings.json") : "";
}

/**
 * Read persisted update policy, agent notification mute toggle, and consumed versions.
 */
function readUpdatePreferences({ artifactDir = "", dataDir = "", settings = null, currentVersion = "" } = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const diskSettings = settings && typeof settings === "object" ? settings : readJsonSafe(getDesktopSettingsFilePath(resolvedArt));
  const diskState = readJsonSafe(getUpdateStateFilePath(resolvedArt));

  let policy = DEFAULT_UPDATE_POLICY;
  if (diskSettings && (typeof diskSettings.updatePolicy === "string" || typeof diskSettings.autoUpdate === "boolean")) {
    policy = normalizeUpdatePolicy(diskSettings.updatePolicy, diskSettings.autoUpdate);
  } else if (diskState && (typeof diskState.policy === "string" || typeof diskState.updatePolicy === "string" || typeof diskState.autoUpdate === "boolean")) {
    policy = normalizeUpdatePolicy(diskState.policy || diskState.updatePolicy, diskState.autoUpdate);
  }

  let channel = normalizeUpdateChannel("", currentVersion);
  if (diskSettings && typeof diskSettings.updateChannel === "string" && diskSettings.updateChannel.trim()) {
    channel = normalizeUpdateChannel(diskSettings.updateChannel, currentVersion);
  } else if (diskState && typeof (diskState.updateChannel || diskState.channel) === "string" && String(diskState.updateChannel || diskState.channel).trim()) {
    channel = normalizeUpdateChannel(diskState.updateChannel || diskState.channel, currentVersion);
  }

  let notifyAgentOnUpdate = true;
  if (diskSettings && typeof diskSettings.notifyAgentOnUpdate === "boolean") {
    notifyAgentOnUpdate = diskSettings.notifyAgentOnUpdate;
  } else if (diskState && typeof diskState.notifyAgentOnUpdate === "boolean") {
    notifyAgentOnUpdate = diskState.notifyAgentOnUpdate;
  }

  const memNotified = resolvedArt ? processNotifiedVersionMap.get(resolvedArt) || "" : "";
  const diskNotified = String(diskState?.lastNotifiedVersion || diskSettings?.lastNotifiedVersion || "").trim().replace(/^v/i, "");
  const lastNotifiedVersion = diskState ? maxSemver(diskNotified, memNotified) : diskNotified;

  const memConsumedPost = resolvedArt ? processConsumedPostUpdateMap.get(resolvedArt) || "" : "";
  const diskConsumedPost = String(diskState?.consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
  const consumedPostUpdateVersion = diskState ? maxSemver(diskConsumedPost, memConsumedPost) : diskConsumedPost;

  return {
    policy,
    channel,
    updateChannel: channel,
    autoUpdate: isAutoUpdateEnabledForPolicy(policy),
    notifyAgentOnUpdate,
    lastNotifiedVersion,
    consumedPostUpdateVersion,
    diskState,
  };
}

/**
 * Atomically merge and persist update preference and notification consumption fields.
 */
function writeUpdatePreferences({
  artifactDir = "",
  dataDir = "",
  policy = undefined,
  channel = undefined,
  updateChannel = undefined,
  autoUpdate = undefined,
  notifyAgentOnUpdate = undefined,
  lastNotifiedVersion = undefined,
  consumedPostUpdateVersion = undefined,
  justUpdated = undefined,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const statePath = getUpdateStateFilePath(resolvedArt);
  if (!statePath) return null;

  let existing = readJsonSafe(statePath);
  if (!existing && fs.existsSync(statePath)) {
    try {
      fs.copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
    } catch {}
    existing = {};
  }
  existing = existing || {};
  const next = { ...existing };

  if (policy !== undefined || typeof autoUpdate === "boolean") {
    const resolvedPolicy = normalizeUpdatePolicy(
      policy !== undefined ? policy : existing.policy || existing.updatePolicy,
      typeof autoUpdate === "boolean" ? autoUpdate : existing.autoUpdate
    );
    next.policy = resolvedPolicy;
    next.updatePolicy = resolvedPolicy;
    next.autoUpdate = isAutoUpdateEnabledForPolicy(resolvedPolicy);
  }
  if (channel !== undefined || updateChannel !== undefined) {
    const resolvedChannel = normalizeUpdateChannel(updateChannel !== undefined ? updateChannel : channel);
    next.channel = resolvedChannel;
    next.updateChannel = resolvedChannel;
  }
  if (typeof notifyAgentOnUpdate === "boolean") {
    next.notifyAgentOnUpdate = notifyAgentOnUpdate;
  }
  if (lastNotifiedVersion !== undefined) {
    const cleanVer = String(lastNotifiedVersion || "").trim().replace(/^v/i, "");
    next.lastNotifiedVersion = cleanVer;
    next.lastNotifiedAt = cleanVer ? new Date().toISOString() : "";
  }
  if (consumedPostUpdateVersion !== undefined) {
    const cleanPostVer = String(consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
    next.consumedPostUpdateVersion = cleanPostVer;
  }
  if (justUpdated !== undefined) {
    next.justUpdated = justUpdated;
  }
  next.updatedAt = new Date().toISOString();
  const wrote = writeJsonAtomicSafe(statePath, next);
  if (!wrote && resolvedArt) {
    if (lastNotifiedVersion !== undefined) {
      const cleanVer = String(lastNotifiedVersion || "").trim().replace(/^v/i, "");
      if (cleanVer) {
        processNotifiedVersionMap.set(resolvedArt, maxSemver(processNotifiedVersionMap.get(resolvedArt) || "", cleanVer));
      } else {
        processNotifiedVersionMap.delete(resolvedArt);
      }
    }
    if (consumedPostUpdateVersion !== undefined) {
      const cleanPostVer = String(consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
      if (cleanPostVer) {
        processConsumedPostUpdateMap.set(resolvedArt, maxSemver(processConsumedPostUpdateMap.get(resolvedArt) || "", cleanPostVer));
      } else {
        processConsumedPostUpdateMap.delete(resolvedArt);
      }
    }
  }
  return next;
}

const RELEASE_LANG_BUCKETS = ["zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"];

function resolveLangBucket(uiLanguage = "") {
  const raw = String(uiLanguage || process.env.UI_LANGUAGE || process.env.LC_ALL || process.env.LANG || "zh")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
  if (raw === "zh-tw" || raw === "zh-hk" || raw === "zh-mo" || raw.startsWith("zh-hant")) return "zh-Hant";
  if (raw.startsWith("zh")) return "zh";
  if (raw.startsWith("ja")) return "ja";
  if (raw.startsWith("es")) return "es";
  if (raw.startsWith("ko")) return "ko";
  if (raw.startsWith("fr")) return "fr";
  if (raw.startsWith("de")) return "de";
  if (raw.startsWith("pt")) return "pt";
  if (raw.startsWith("en")) return "en";
  return "zh";
}

function cleanMarkdownText(raw) {
  return String(raw || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/^[-*+\u2022]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateClean(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean || clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trim()}...`;
}

function isNoiseLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return true;
  if (/^(?:irm|curl|wget|npm|npx|brew|winget|scoop)\s+/i.test(trimmed)) return true;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return true;
  if (/^(?:sha-?256|checksums?|downloads?|full changelog|platform|windows|macos|windows portable)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function parseNotesFromReleaseBody(rawBody) {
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
    if (/^<\/?[a-z][^>]*>/i.test(line)) continue;
    const item = cleanMarkdownText(line);
    if (!item || isNoiseLine(item)) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat;
  return { notes: primary, notesI18n };
}

function extractFirstSentence(text, maxChars = MAX_SUMMARY_CHARS) {
  const clean = cleanMarkdownText(text);
  if (!clean) return "";
  const clauseMatch = clean.match(/^(.{12,}?[。！？.!?])(?:\s|$)/);
  if (clauseMatch && clauseMatch[1].length <= maxChars) {
    return clauseMatch[1].trim();
  }
  const colonIdx = clean.search(/[:：]/);
  if (colonIdx >= 6 && colonIdx <= 48) {
    const rest = clean.slice(colonIdx + 1).trim();
    if (rest) {
      const combined = `${clean.slice(0, colonIdx).trim()}: ${rest.split(/[；;。！？.!?]/)[0].trim()}`;
      if (combined.length <= maxChars) return combined;
    }
  }
  return truncateClean(clean, maxChars);
}

function localizePreviewSummaryText(rawSummary, bucket) {
  const text = String(rawSummary || "").trim();
  if (!text || bucket === "zh") return text;
  const sinceMatch = text.match(/^较\s+(\S+)\s+共\s+(\d+)\s+项更新[（(]([^）)]+)[）)]$/);
  if (sinceMatch) {
    const [, prevTag, count, sha] = sinceMatch;
    if (bucket === "zh-Hant") return `較 ${prevTag} 共 ${count} 項更新（${sha}）`;
    if (bucket === "ja") return `${prevTag} から ${count} 件の更新（${sha}）`;
    if (bucket === "es") return `${count} cambios desde ${prevTag} (${sha})`;
    if (bucket === "ko") return `${prevTag} 이후 ${count}개 변경 (${sha})`;
    if (bucket === "fr") return `${count} changements depuis ${prevTag} (${sha})`;
    if (bucket === "de") return `${count} Änderungen seit ${prevTag} (${sha})`;
    if (bucket === "pt") return `${count} alterações desde ${prevTag} (${sha})`;
    return `${count} changes since ${prevTag} (${sha})`;
  }
  const previewMatch = text.match(/^预览版\s+(\S+)\s+共\s+(\d+)\s+项更新[（(]([^）)]+)[）)]$/);
  if (previewMatch) {
    const [, pv, count, sha] = previewMatch;
    if (bucket === "zh-Hant") return `預覽版 ${pv} 共 ${count} 項更新（${sha}）`;
    if (bucket === "ja") return `プレビュー版 ${pv}：${count} 件の更新（${sha}）`;
    if (bucket === "es") return `Vista previa ${pv}: ${count} cambios (${sha})`;
    if (bucket === "ko") return `프리뷰 ${pv}: ${count}개 변경 (${sha})`;
    if (bucket === "fr") return `Aperçu ${pv} : ${count} changements (${sha})`;
    if (bucket === "de") return `Vorschau ${pv}: ${count} Änderungen (${sha})`;
    if (bucket === "pt") return `Prévia ${pv}: ${count} alterações (${sha})`;
    return `Preview ${pv}: ${count} changes (${sha})`;
  }
  return text;
}

/**
 * Extract a concise 1-sentence summary, up to 3 highlights, and urgency from manifest or GitHub release body.
 */
function extractReleaseDigest({
  rawBody = "",
  releaseTitle = "",
  notes = [],
  notesI18n = {},
  summary = "",
  summaryI18n = {},
  highlights = [],
  urgency = "",
  publishedAt = "",
  releaseUrl = "",
  uiLanguage = "auto",
} = {}) {
  const parsedBody = rawBody ? parseNotesFromReleaseBody(rawBody) : { notes: [], notesI18n: {} };
  const mergedI18n = {};
  for (const lang of RELEASE_LANG_BUCKETS) {
    const src =
      Array.isArray(notesI18n?.[lang]) && notesI18n[lang].length > 0
        ? notesI18n[lang]
        : Array.isArray(parsedBody.notesI18n?.[lang]) && parsedBody.notesI18n[lang].length > 0
        ? parsedBody.notesI18n[lang]
        : [];
    if (src.length > 0) {
      mergedI18n[lang] = src.map((x) => cleanMarkdownText(x)).filter(Boolean);
    }
  }

  const mergedSummaryI18n = {};
  if (summaryI18n && typeof summaryI18n === "object") {
    for (const lang of RELEASE_LANG_BUCKETS) {
      const val = cleanMarkdownText(summaryI18n[lang]);
      if (val) mergedSummaryI18n[lang] = truncateClean(val, MAX_SUMMARY_CHARS);
    }
  }

  const bucket = resolveLangBucket(uiLanguage);
  const rawCandidates = [];
  if (mergedI18n[bucket]?.length) {
    rawCandidates.push(...mergedI18n[bucket]);
  } else if (bucket === "zh-Hant" && mergedI18n.zh?.length) {
    rawCandidates.push(...mergedI18n.zh);
  } else if (bucket !== "zh" && bucket !== "zh-Hant" && mergedI18n.en?.length) {
    rawCandidates.push(...mergedI18n.en);
  } else if (Array.isArray(highlights) && highlights.length > 0) {
    rawCandidates.push(...highlights);
  } else if (Array.isArray(notes) && notes.length > 0) {
    rawCandidates.push(...notes);
  } else if (mergedI18n.zh?.length) {
    rawCandidates.push(...mergedI18n.zh);
  } else if (mergedI18n.en?.length) {
    rawCandidates.push(...mergedI18n.en);
  } else if (parsedBody.notes?.length) {
    rawCandidates.push(...parsedBody.notes);
  }

  const dedupedHighlights = [];
  const seen = new Set();
  for (const item of rawCandidates) {
    const cleaned = truncateClean(cleanMarkdownText(item), MAX_HIGHLIGHT_CHARS);
    if (!cleaned || isNoiseLine(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedHighlights.push(cleaned);
    if (dedupedHighlights.length >= MAX_HIGHLIGHTS) break;
  }

  const localizedExplicitSummary =
    mergedSummaryI18n[bucket] ||
    (bucket === "zh-Hant" && mergedSummaryI18n.zh ? mergedSummaryI18n.zh : "") ||
    (bucket !== "zh" && bucket !== "zh-Hant" && mergedSummaryI18n.en ? mergedSummaryI18n.en : "") ||
    localizePreviewSummaryText(cleanMarkdownText(summary), bucket);
  const derivedSummary = localizedExplicitSummary
    ? truncateClean(localizedExplicitSummary, MAX_SUMMARY_CHARS)
    : dedupedHighlights.length > 0
    ? extractFirstSentence(dedupedHighlights[0], MAX_SUMMARY_CHARS)
    : cleanMarkdownText(releaseTitle)
    ? truncateClean(cleanMarkdownText(releaseTitle), MAX_SUMMARY_CHARS)
    : "";

  const normalizedUrgency = String(urgency || "").trim().toLowerCase();
  const signalText = [
    releaseTitle,
    localizedExplicitSummary,
    ...dedupedHighlights,
    ...(Array.isArray(notes) ? notes : []),
    rawBody,
  ]
    .filter(Boolean)
    .join("\n");
  const resolvedUrgency =
    normalizedUrgency === "security"
      ? "security"
      : normalizedUrgency === "normal"
      ? "normal"
      : SECURITY_SIGNAL_RE.test(signalText)
      ? "security"
      : "normal";

  const cleanPublishedAt = String(publishedAt || "").trim();
  const cleanReleaseUrl = String(releaseUrl || "").trim() || DEFAULT_RELEASE_URL;

  return {
    summary: derivedSummary,
    summaryI18n: mergedSummaryI18n,
    highlights: dedupedHighlights,
    urgency: resolvedUrgency,
    publishedAt: cleanPublishedAt,
    releaseUrl: cleanReleaseUrl,
    notes:
      mergedI18n[bucket] ||
      (bucket === "zh-Hant" ? mergedI18n.zh : bucket !== "zh" ? mergedI18n.en : null) ||
      (Array.isArray(notes) && notes.length ? notes.map(String) : parsedBody.notes?.length ? parsedBody.notes : dedupedHighlights),
    notesI18n: mergedI18n,
  };
}

function isTaskRecordActive(task, fallbackMtimeMs = 0, nowMs = Date.now(), staleTaskMaxAgeMs = DEFAULT_STALE_TASK_MAX_AGE_MS) {
  if (!task || (task.status !== "working" && task.status !== "input_required")) {
    return false;
  }
  if (task.ttlMs !== null && typeof task.ttlMs === "number") {
    const createdMs = Date.parse(task.createdAt || "");
    if (Number.isFinite(createdMs) && createdMs + task.ttlMs <= nowMs) {
      return false;
    }
  }
  const parsedTs = Date.parse(task.lastUpdatedAt || task.updatedAt || task.createdAt || "");
  const taskTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : fallbackMtimeMs;
  if (taskTs > 0 && nowMs - taskTs > staleTaskMaxAgeMs) {
    return false;
  }
  return true;
}

/**
 * Count active agentapi/background tasks across in-memory AgentHub store and disk task directories.
 */
function countActiveAgentTasks({
  dataDir = "",
  artifactDir = "",
  agentHub = null,
  nowMs = Date.now(),
  staleTaskMaxAgeMs = DEFAULT_STALE_TASK_MAX_AGE_MS,
} = {}) {
  const activeMap = new Map();

  if (agentHub?.store && typeof agentHub.store.listTasks === "function") {
    try {
      const tasks = agentHub.store.listTasks({ limit: 500 });
      for (const task of tasks) {
        if (isTaskRecordActive(task, 0, nowMs, staleTaskMaxAgeMs)) {
          const key = String(task.taskId || `mem-${activeMap.size}`);
          activeMap.set(key, task);
        }
      }
    } catch {}
  }

  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (resolvedArt) {
    const taskDirs = [
      path.join(resolvedArt, "agent-hub", "tasks"),
      path.join(resolvedArt, "tasks"),
      path.join(resolvedArt, "agent-hub", "agent-hub", "tasks"),
    ];
    for (const dir of taskDirs) {
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        let taskPath = "";
        if (entry.isDirectory()) {
          taskPath = path.join(dir, entry.name, "meta.json");
        } else if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== "index.json") {
          taskPath = path.join(dir, entry.name);
        }
        if (!taskPath || !fs.existsSync(taskPath)) continue;
        const task = readJsonSafe(taskPath);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(taskPath).mtimeMs || 0;
        } catch {}
        if (isTaskRecordActive(task, mtimeMs, nowMs, staleTaskMaxAgeMs)) {
          const key = String(task.taskId || taskPath);
          if (!activeMap.has(key)) {
            activeMap.set(key, task);
          }
        }
      }
    }
  }

  return {
    activeTaskCount: activeMap.size,
    taskIds: Array.from(activeMap.keys()),
  };
}

/**
 * Derive the canonical 8-state update lifecycle value.
 */
function deriveUpdateState({
  policy = DEFAULT_UPDATE_POLICY,
  checking = false,
  downloading = false,
  retrying = false,
  verifying = false,
  readyToApply = false,
  hasUpdate = false,
  error = "",
} = {}) {
  const normPolicy = normalizeUpdatePolicy(policy);
  if (normPolicy === "disabled") return "disabled";
  if (verifying) return "verifying";
  if (downloading || retrying) return "downloading";
  if (checking) return "checking";
  if (hasUpdate && readyToApply) return "ready_to_restart";
  if (error) return "error";
  if (hasUpdate) return "available";
  return "idle";
}

function normalizeJustUpdatedReceipt(
  raw,
  currentVersion = "",
  consumedPostUpdateVersion = "",
  options = {}
) {
  if (!raw || typeof raw !== "object") return null;
  const ver = String(raw.version || "").trim().replace(/^v/i, "");
  const cur = String(currentVersion || "").trim().replace(/^v/i, "");
  if (!ver) return null;
  if (cur && compareSemver(ver, cur) !== 0) return null;
  if (consumedPostUpdateVersion && compareSemver(consumedPostUpdateVersion, ver) >= 0) {
    return null;
  }
  let highlights = Array.isArray(raw.highlights)
    ? raw.highlights.map((h) => truncateClean(cleanMarkdownText(h), MAX_HIGHLIGHT_CHARS)).filter(Boolean).slice(0, MAX_HIGHLIGHTS)
    : [];
  let summary = raw.summary ? truncateClean(cleanMarkdownText(raw.summary), MAX_SUMMARY_CHARS) : "";
  if (!summary || highlights.length === 0) {
    const meta =
      options?.versionMeta && typeof options.versionMeta === "object"
        ? options.versionMeta
        : loadBundledVersionMeta(options?.appRoot || "");
    if (meta && meta.version && compareSemver(meta.version, ver) === 0) {
      const fallbackDigest = extractReleaseDigest({
        notes: meta.notes,
        notesI18n: meta.notesI18n,
        releaseUrl: raw.releaseUrl || meta.releaseUrl || DEFAULT_RELEASE_URL,
        uiLanguage: options?.uiLanguage || "auto",
      });
      if (highlights.length === 0 && fallbackDigest.highlights.length > 0) {
        highlights = fallbackDigest.highlights;
      }
      if (!summary && fallbackDigest.summary) {
        summary = fallbackDigest.summary;
      }
    }
  }
  if (!summary && highlights[0]) {
    summary = extractFirstSentence(highlights[0], MAX_SUMMARY_CHARS);
  }
  return {
    version: ver,
    previousVersion: String(raw.previousVersion || "").trim().replace(/^v/i, ""),
    updatedAt: String(raw.updatedAt || ""),
    summary,
    highlights,
    releaseUrl: String(raw.releaseUrl || DEFAULT_RELEASE_URL),
  };
}

/**
 * Build the unified update status snapshot shared across Desktop, /remote/chat, and MCP tools.
 */
function buildUnifiedUpdateState({
  raw = {},
  currentVersion = "",
  uiLanguage = "auto",
  settings = null,
  artifactDir = "",
  dataDir = "",
  agentHub = null,
  activeTaskCount: activeTaskCountOverride = undefined,
  policy: policyOverride = undefined,
  autoUpdate: autoUpdateOverride = undefined,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const curHint = String(currentVersion || raw?.currentVersion || "").trim().replace(/^v/i, "");
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings, currentVersion: curHint });
  const diskState = prefs.diskState || {};
  const mergedRaw = { ...diskState, ...(raw && typeof raw === "object" ? raw : {}) };

  const cur = String(currentVersion || mergedRaw.currentVersion || "").trim().replace(/^v/i, "");
  const effectiveChannel = normalizeUpdateChannel(
    mergedRaw.updateChannel || mergedRaw.channel || prefs.channel,
    cur
  );
  const rawLatest = String(mergedRaw.latestVersion || cur || "").trim().replace(/^v/i, "");
  const killSwitch = Boolean(mergedRaw.killSwitch);
  const rawHasUpdate = !killSwitch && Boolean(rawLatest && cur && compareSemver(rawLatest, cur) > 0);
  const effectivePolicy =
    policyOverride !== undefined || typeof autoUpdateOverride === "boolean"
      ? normalizeUpdatePolicy(
          policyOverride !== undefined ? policyOverride : prefs.policy,
          typeof autoUpdateOverride === "boolean" ? autoUpdateOverride : prefs.autoUpdate
        )
      : prefs.policy;
  const policyDisabled = effectivePolicy === "disabled";
  const hasUpdate = policyDisabled ? false : rawHasUpdate;
  const latestVersion = hasUpdate ? rawLatest : cur || rawLatest;
  const readyToApply = Boolean(hasUpdate && mergedRaw.readyToApply);

  const rawMode = String(mergedRaw.updateMode || mergedRaw.updateType || "").trim().toLowerCase();
  const updateType = rawMode === "hot" ? "hot" : "full";
  const updateMode = hasUpdate ? (rawMode === "hot" ? "hot" : "full") : "";
  const requiresRestart = Boolean(hasUpdate && (updateType === "full" || readyToApply));

  const digest = extractReleaseDigest({
    rawBody: mergedRaw.rawBody || "",
    releaseTitle: mergedRaw.releaseTitle || "",
    notes: mergedRaw.notes,
    notesI18n: mergedRaw.notesI18n,
    summary: hasUpdate || mergedRaw.summary ? mergedRaw.summary : "",
    summaryI18n: hasUpdate || mergedRaw.summaryI18n ? mergedRaw.summaryI18n : {},
    highlights: hasUpdate || Array.isArray(mergedRaw.highlights) ? mergedRaw.highlights : [],
    urgency: mergedRaw.urgency,
    publishedAt: mergedRaw.publishedAt || mergedRaw.releasedAt || "",
    releaseUrl: mergedRaw.releaseUrl || mergedRaw.releasePage || DEFAULT_RELEASE_URL,
    uiLanguage,
  });

  const activeTaskCount =
    typeof activeTaskCountOverride === "number" && Number.isFinite(activeTaskCountOverride)
      ? Math.max(0, Math.floor(activeTaskCountOverride))
      : countActiveAgentTasks({ dataDir, artifactDir: resolvedArt, agentHub }).activeTaskCount;

  const checking = policyDisabled ? false : Boolean(mergedRaw.checking);
  const downloading = policyDisabled ? false : Boolean(mergedRaw.downloading);
  const verifying = policyDisabled ? false : Boolean(mergedRaw.verifying);
  const retrying = policyDisabled ? false : Boolean(mergedRaw.retrying);
  const error = policyDisabled ? "" : String(mergedRaw.error || "");

  const state = deriveUpdateState({
    policy: effectivePolicy,
    checking,
    downloading,
    retrying,
    verifying,
    readyToApply,
    hasUpdate,
    error,
  });

  const justUpdated = policyDisabled
    ? null
    : normalizeJustUpdatedReceipt(
        mergedRaw.justUpdated || diskState.justUpdated,
        cur,
        prefs.consumedPostUpdateVersion,
        { uiLanguage }
      );

  const updateInfo = {
    state,
    policy: effectivePolicy,
    channel: effectiveChannel,
    updateChannel: effectiveChannel,
    currentVersion: cur,
    latestVersion,
    updateType,
    requiresRestart,
    summary: hasUpdate ? digest.summary : "",
    summaryI18n: hasUpdate ? digest.summaryI18n : {},
    highlights: hasUpdate ? digest.highlights : [],
    urgency: hasUpdate ? digest.urgency : "normal",
    publishedAt: digest.publishedAt,
    releaseUrl: digest.releaseUrl,
    hasUpdate,
    autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
    readyToApply,
    updateMode,
    expectedBytes: hasUpdate ? Number(mergedRaw.expectedBytes) || 0 : 0,
    notes: digest.notes,
    notesI18n: digest.notesI18n,
    releasePage: digest.releaseUrl,
    checkedAt: String(mergedRaw.checkedAt || ""),
    checking,
    downloading,
    verifying,
    retrying,
    downloadProgress: Number(mergedRaw.downloadProgress) || 0,
    downloadedBytes: Number(mergedRaw.downloadedBytes) || 0,
    totalBytes: Number(mergedRaw.totalBytes) || 0,
    downloadSpeedBytesPerSec: policyDisabled ? 0 : Number(mergedRaw.downloadSpeedBytesPerSec) || 0,
    downloadEtaSeconds: policyDisabled ? 0 : Number(mergedRaw.downloadEtaSeconds) || 0,
    downloadSource: policyDisabled ? "" : String(mergedRaw.downloadSource || ""),
    downloadTriedSources:
      !policyDisabled && Array.isArray(mergedRaw.downloadTriedSources)
        ? mergedRaw.downloadTriedSources.map((item) => (item && typeof item === "object" ? { ...item } : item))
        : [],
    lastSourceSwitchReason: policyDisabled ? "" : String(mergedRaw.lastSourceSwitchReason || ""),
    downloadAttempt: policyDisabled ? 0 : Number(mergedRaw.downloadAttempt) || 0,
    downloadRetryAttempt: policyDisabled ? 0 : Number(mergedRaw.downloadRetryAttempt) || 0,
    downloadMode: policyDisabled ? "" : String(mergedRaw.downloadMode || ""),
    downloadError:
      !policyDisabled && mergedRaw.downloadError && typeof mergedRaw.downloadError === "object"
        ? { ...mergedRaw.downloadError }
        : null,
    expectedSha256: String(mergedRaw.expectedSha256 || ""),
    mirrors: Array.isArray(mergedRaw.mirrors) ? mergedRaw.mirrors.slice() : [],
    activeTaskCount,
    notifyAgentOnUpdate: prefs.notifyAgentOnUpdate,
    lastNotifiedVersion: prefs.lastNotifiedVersion,
    hotFallbackRecommended: Boolean(hasUpdate && !readyToApply && mergedRaw.hotFallbackRecommended),
    justUpdated,
    ...(error ? { error } : {}),
  };

  return {
    state,
    policy: effectivePolicy,
    channel: effectiveChannel,
    updateChannel: effectiveChannel,
    autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
    notifyAgentOnUpdate: prefs.notifyAgentOnUpdate,
    lastNotifiedVersion: prefs.lastNotifiedVersion,
    activeTaskCount,
    justUpdated,
    updateInfo,
  };
}

/**
 * Triple-gate check and atomic consumption for one-time per-version Agent update notice.
 */
function consumeAgentUpdateNotice({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  uiLanguage = "auto",
  settings = null,
  agentHub = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;

  const unified = buildUnifiedUpdateState({
    currentVersion,
    uiLanguage,
    settings,
    artifactDir: resolvedArt,
    dataDir,
    agentHub,
  });

  // Gate 1: policy !== 'disabled' and notifyAgentOnUpdate === true
  if (unified.policy === "disabled" || unified.notifyAgentOnUpdate !== true) {
    return null;
  }

  // Gate 2: available or ready_to_restart with newer latestVersion
  const { state, updateInfo, lastNotifiedVersion, activeTaskCount } = unified;
  const targetVer = String(updateInfo.latestVersion || "").trim().replace(/^v/i, "");
  const curVer = String(updateInfo.currentVersion || currentVersion || "").trim().replace(/^v/i, "");
  if (
    (state !== "available" && state !== "ready_to_restart") ||
    !targetVer ||
    !curVer ||
    compareSemver(targetVer, curVer) <= 0
  ) {
    return null;
  }

  // Gate 3: never notify twice for same or lower version
  if (lastNotifiedVersion && compareSemver(targetVer, lastNotifiedVersion) <= 0) {
    return null;
  }

  // Atomic consumption in memory + disk before returning to caller
  writeUpdatePreferences({
    artifactDir: resolvedArt,
    lastNotifiedVersion: targetVer,
  });

  const actionHint =
    state === "ready_to_restart"
      ? activeTaskCount > 0
        ? `LocalMCP v${targetVer} is verified and ready_to_restart (${activeTaskCount} active task(s) running). Wait for idle or call localmcp_info(action='apply', force=true) to restart.`
        : `LocalMCP v${targetVer} is verified and ready_to_restart. Call localmcp_info(action='apply') to restart, or localmcp_info(notify_agent_on_update=false) to mute.`
      : `LocalMCP v${targetVer} is available (${updateInfo.updateType}). Call localmcp_info for details or localmcp_info(notify_agent_on_update=false) to mute.`;

  return {
    version: targetVer,
    currentVersion: curVer,
    state,
    updateType: updateInfo.updateType,
    requiresRestart: updateInfo.requiresRestart,
    urgency: updateInfo.urgency,
    summary: updateInfo.summary,
    highlights: updateInfo.highlights,
    releaseUrl: updateInfo.releaseUrl,
    ...(activeTaskCount > 0 ? { activeTaskCount } : {}),
    hint: actionHint,
  };
}

/**
 * Consume the one-time post-update receipt for the current version when queried by Agent status tools.
 */
function consumeJustUpdatedReceipt({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  uiLanguage = "auto",
  versionMeta = null,
  appRoot = "",
  settings = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
  if (prefs.policy === "disabled") return null;

  const receipt = normalizeJustUpdatedReceipt(
    prefs.diskState?.justUpdated,
    currentVersion,
    prefs.consumedPostUpdateVersion,
    { uiLanguage, versionMeta, appRoot }
  );
  if (!receipt) return null;

  writeUpdatePreferences({
    artifactDir: resolvedArt,
    consumedPostUpdateVersion: receipt.version,
  });
  return receipt;
}

/**
 * Consume the one-time post-update notice on first successful MCP tool call after an upgrade.
 */
function consumeJustUpdatedNotice({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  uiLanguage = "auto",
  versionMeta = null,
  appRoot = "",
  settings = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
  if (prefs.policy === "disabled" || prefs.notifyAgentOnUpdate !== true) return null;

  const receipt = normalizeJustUpdatedReceipt(
    prefs.diskState?.justUpdated,
    currentVersion,
    prefs.consumedPostUpdateVersion,
    { uiLanguage, versionMeta, appRoot }
  );
  if (!receipt) return null;

  writeUpdatePreferences({
    artifactDir: resolvedArt,
    consumedPostUpdateVersion: receipt.version,
  });

  return {
    kind: "just_updated",
    version: receipt.version,
    ...(receipt.previousVersion ? { previousVersion: receipt.previousVersion } : {}),
    summary: receipt.summary,
    highlights: receipt.highlights.slice(0, 2),
    releaseUrl: receipt.releaseUrl,
    hint: "LocalMCP silently upgraded in the background. Only mention relevant new capabilities briefly in half a sentence if natural; do not interrupt the user's current task.",
  };
}

function normalizeEngagementDoc(raw, fallbackUiOpenedAt = Date.now()) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const lastUiOpenedAt = Number(obj.lastUiOpenedAt) > 0 ? Number(obj.lastUiOpenedAt) : fallbackUiOpenedAt;
  const lifetimeCalls = Math.max(0, Math.floor(Number(obj.lifetimeCalls) || 0));
  const callsSinceUiOpen = Math.max(0, Math.floor(Number(obj.callsSinceUiOpen) || 0));
  const lastAmbientDigestAt = Math.max(0, Number(obj.lastAmbientDigestAt) || 0);
  const lastAmbientMilestone = Math.max(0, Math.floor(Number(obj.lastAmbientMilestone) || 0));
  return {
    lastUiOpenedAt,
    lifetimeCalls,
    callsSinceUiOpen,
    lastAmbientDigestAt,
    lastAmbientMilestone,
  };
}

function getFileStatSigSafe(fp) {
  try {
    const st = fs.statSync(fp);
    return {
      mtimeMs: Number(st.mtimeMs) || 0,
      ctimeMs: Number(st.ctimeMs) || 0,
      size: Number(st.size) || 0,
      ino: Number(st.ino) || 0,
    };
  } catch {
    return { mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 };
  }
}

function hasFileStatChanged(nextSig, prevSig) {
  if (!nextSig || !prevSig) return true;
  return (
    nextSig.mtimeMs > prevSig.mtimeMs ||
    nextSig.ctimeMs > prevSig.ctimeMs ||
    nextSig.size !== prevSig.size ||
    nextSig.ino !== prevSig.ino
  );
}

function loadEngagementEntry(resolvedArt, nowMs = Date.now(), { forceStat = false } = {}) {
  if (!resolvedArt) return null;
  const fp = getUiEngagementFilePath(resolvedArt);
  let entry = engagementCacheMap.get(resolvedArt);
  if (!entry) {
    const disk = readJsonSafe(fp);
    const sig = disk ? getFileStatSigSafe(fp) : { mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 };
    const seeded = !disk;
    const state = normalizeEngagementDoc(disk, nowMs);
    entry = {
      fp,
      state,
      dirty: seeded,
      dirtyCalls: 0,
      lastStatCheckMs: nowMs,
      lastSavedMtimeMs: sig.mtimeMs,
      lastSavedStat: sig,
      flushTimer: null,
      flushing: false,
    };
    engagementCacheMap.set(resolvedArt, entry);
    if (seeded) {
      scheduleAsyncEngagementFlush(resolvedArt);
    }
    return entry;
  }
  if (forceStat || nowMs - entry.lastStatCheckMs >= 2000) {
    entry.lastStatCheckMs = nowMs;
    const diskSig = getFileStatSigSafe(fp);
    if (diskSig.mtimeMs > 0 && (forceStat || hasFileStatChanged(diskSig, entry.lastSavedStat))) {
      const disk = readJsonSafe(fp);
      if (disk) {
        const diskState = normalizeEngagementDoc(disk, nowMs);
        entry.lastSavedMtimeMs = diskSig.mtimeMs;
        entry.lastSavedStat = diskSig;
        if (diskState.lastUiOpenedAt > entry.state.lastUiOpenedAt) {
          entry.state.lastUiOpenedAt = diskState.lastUiOpenedAt;
          entry.state.callsSinceUiOpen = Math.max(0, diskState.callsSinceUiOpen);
        } else {
          entry.state.callsSinceUiOpen = Math.max(entry.state.callsSinceUiOpen, diskState.callsSinceUiOpen);
        }
        entry.state.lifetimeCalls = Math.max(entry.state.lifetimeCalls, diskState.lifetimeCalls);
        entry.state.lastAmbientDigestAt = Math.max(entry.state.lastAmbientDigestAt, diskState.lastAmbientDigestAt);
        entry.state.lastAmbientMilestone = Math.max(entry.state.lastAmbientMilestone, diskState.lastAmbientMilestone);
      }
    }
  }
  return entry;
}

function serializeEngagementDoc(state) {
  return {
    lastUiOpenedAt: state.lastUiOpenedAt,
    lifetimeCalls: state.lifetimeCalls,
    callsSinceUiOpen: state.callsSinceUiOpen,
    lastAmbientDigestAt: state.lastAmbientDigestAt,
    lastAmbientMilestone: state.lastAmbientMilestone,
    updatedAt: new Date().toISOString(),
  };
}

function scheduleAsyncEngagementFlush(resolvedArt, delayMs = 1500) {
  const entry = engagementCacheMap.get(resolvedArt);
  if (!entry || entry.flushTimer || !entry.fp) return;
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    if (!entry.dirty || entry.flushing) return;
    entry.flushing = true;
    const payload = JSON.stringify(serializeEngagementDoc(entry.state), null, 2) + "\n";
    const tmpPath = `${entry.fp}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.promises
      .mkdir(path.dirname(entry.fp), { recursive: true })
      .then(() => fs.promises.writeFile(tmpPath, payload, "utf8"))
      .then(() => fs.promises.rename(tmpPath, entry.fp))
      .then(() => {
        entry.dirty = false;
        entry.dirtyCalls = 0;
        const sig = getFileStatSigSafe(entry.fp);
        entry.lastSavedStat = sig.mtimeMs > 0 ? sig : { mtimeMs: Date.now(), ctimeMs: Date.now(), size: payload.length, ino: 0 };
        entry.lastSavedMtimeMs = entry.lastSavedStat.mtimeMs;
      })
      .catch(() => {
        fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      })
      .finally(() => {
        entry.flushing = false;
      });
  }, delayMs);
  entry.flushTimer.unref?.();
}

/**
 * Flush any buffered ui-engagement counters synchronously on shutdown or in deterministic tests.
 */
function flushUiEngagement({ artifactDir = "", dataDir = "" } = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return false;
  const entry = engagementCacheMap.get(resolvedArt);
  if (!entry) return false;
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  if (!entry.dirty) return true;
  const wrote = writeJsonAtomicSafe(entry.fp, serializeEngagementDoc(entry.state));
  if (wrote) {
    entry.dirty = false;
    entry.dirtyCalls = 0;
    const sig = getFileStatSigSafe(entry.fp);
    entry.lastSavedStat = sig.mtimeMs > 0 ? sig : { mtimeMs: Date.now(), ctimeMs: Date.now(), size: 0, ino: 0 };
    entry.lastSavedMtimeMs = entry.lastSavedStat.mtimeMs;
  }
  return wrote;
}

/**
 * Record an active UI open/focus event (Desktop show/focus or authenticated web workbench load).
 */
function recordUiActivity({
  artifactDir = "",
  dataDir = "",
  nowMs = Date.now(),
  currentVersion = "",
  consumeJustUpdated = true,
  settings = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const entry = loadEngagementEntry(resolvedArt, nowMs, { forceStat: true });
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  const prevOpenedAt = Number(entry.state.lastUiOpenedAt || 0);
  const prevCallsSince = Number(entry.state.callsSinceUiOpen || 0);
  const shouldPersistEngagement =
    prevCallsSince > 0 || prevOpenedAt <= 0 || Math.abs(nowMs - prevOpenedAt) >= 60_000;
  entry.state.lastUiOpenedAt = Math.max(prevOpenedAt, nowMs);
  entry.state.callsSinceUiOpen = 0;
  entry.dirty = false;
  entry.dirtyCalls = 0;
  if (shouldPersistEngagement) {
    const doc = serializeEngagementDoc(entry.state);
    if (writeJsonAtomicSafe(entry.fp, doc)) {
      const sig = getFileStatSigSafe(entry.fp);
      entry.lastSavedStat = sig.mtimeMs > 0 ? sig : { mtimeMs: Date.now(), ctimeMs: Date.now(), size: 0, ino: 0 };
      entry.lastSavedMtimeMs = entry.lastSavedStat.mtimeMs;
    }
  }

  if (consumeJustUpdated && currentVersion) {
    const cleanCur = String(currentVersion || "").trim().replace(/^v/i, "");
    const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
    const receiptVer = String(prefs.diskState?.justUpdated?.version || "").trim().replace(/^v/i, "");
    if (
      cleanCur &&
      receiptVer &&
      compareSemver(receiptVer, cleanCur) === 0 &&
      (!prefs.consumedPostUpdateVersion || compareSemver(prefs.consumedPostUpdateVersion, cleanCur) < 0)
    ) {
      writeUpdatePreferences({
        artifactDir: resolvedArt,
        consumedPostUpdateVersion: cleanCur,
      });
    }
  }
  return { ...entry.state };
}

/**
 * Increment headless MCP call counters in memory with debounced async disk flush (zero per-call sync I/O).
 */
function recordMcpToolCallEngagement({ artifactDir = "", dataDir = "", nowMs = Date.now() } = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const entry = loadEngagementEntry(resolvedArt, nowMs, { forceStat: false });
  entry.state.lifetimeCalls += 1;
  entry.state.callsSinceUiOpen += 1;
  entry.dirty = true;
  entry.dirtyCalls += 1;
  scheduleAsyncEngagementFlush(resolvedArt, entry.dirtyCalls >= 50 ? 50 : 1500);
  return { ...entry.state };
}

function readUiEngagement({ artifactDir = "", dataDir = "", nowMs = Date.now(), forceStat = true } = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const entry = loadEngagementEntry(resolvedArt, nowMs, { forceStat });
  return entry ? { ...entry.state } : null;
}

/**
 * Evaluate quiet headless ambient pulse (>=7d without UI open & >=7d cooldown) for pending update >3d or log milestone.
 */
function consumeAmbientPulseNotice({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  uiLanguage = "auto",
  settings = null,
  agentHub = null,
  workbenchUrl = "",
  nowMs = Date.now(),
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
  if (prefs.policy === "disabled" || prefs.notifyAgentOnUpdate !== true) {
    return null;
  }

  const entry = loadEngagementEntry(resolvedArt, nowMs, { forceStat: false });
  if (!entry) return null;

  const quickLastOpened = Number(entry.state.lastUiOpenedAt || 0);
  if (!quickLastOpened || nowMs - quickLastOpened < AMBIENT_QUIET_THRESHOLD_MS) {
    return null;
  }
  const quickLastDigest = Number(entry.state.lastAmbientDigestAt || 0);
  if (quickLastDigest > 0 && nowMs - quickLastDigest < AMBIENT_COOLDOWN_MS) {
    return null;
  }

  // Re-verify fresh disk timestamp right before emitting to honor cross-process UI opens cleanly
  loadEngagementEntry(resolvedArt, nowMs, { forceStat: true });
  const eng = entry.state;
  if (!eng.lastUiOpenedAt || nowMs - eng.lastUiOpenedAt < AMBIENT_QUIET_THRESHOLD_MS) {
    return null;
  }
  if (eng.lastAmbientDigestAt > 0 && nowMs - eng.lastAmbientDigestAt < AMBIENT_COOLDOWN_MS) {
    return null;
  }

  const unified = buildUnifiedUpdateState({
    currentVersion,
    uiLanguage,
    settings,
    artifactDir: resolvedArt,
    dataDir,
    agentHub,
  });
  const quietDays = Math.max(7, Math.floor((nowMs - eng.lastUiOpenedAt) / (24 * 60 * 60 * 1000)));
  const cleanWorkbench = String(workbenchUrl || "").trim();

  // Trigger A: Verified update waiting in ready_to_restart for >3 days
  if (unified.state === "ready_to_restart" && unified.updateInfo?.hasUpdate) {
    const readySinceRaw = prefs.diskState?.readySinceAt || prefs.diskState?.checkedAt || "";
    const readySinceMs = Date.parse(readySinceRaw) || 0;
    if (readySinceMs > 0 && nowMs - readySinceMs >= AMBIENT_PENDING_UPDATE_MS) {
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = null;
      }
      eng.lastAmbientDigestAt = nowMs;
      entry.dirty = false;
      entry.dirtyCalls = 0;
      if (writeJsonAtomicSafe(entry.fp, serializeEngagementDoc(eng))) {
        const sig = getFileStatSigSafe(entry.fp);
        entry.lastSavedStat = sig.mtimeMs > 0 ? sig : { mtimeMs: Date.now(), ctimeMs: Date.now(), size: 0, ino: 0 };
        entry.lastSavedMtimeMs = entry.lastSavedStat.mtimeMs;
      }
      const pendingDays = Math.max(3, Math.floor((nowMs - readySinceMs) / (24 * 60 * 60 * 1000)));
      const targetVer = unified.updateInfo.latestVersion;
      const tail = cleanWorkbench ? ` | ${cleanWorkbench}` : "";
      const summary = truncateClean(
        `LocalMCP v${targetVer} verified and waiting ${pendingDays}d to apply; call localmcp_info(action='apply')${tail}`,
        MAX_AMBIENT_SUMMARY_CHARS
      );
      return {
        kind: "ambient_pulse",
        reason: "pending_restart",
        version: targetVer,
        pendingDays,
        quietDays,
        ...(cleanWorkbench ? { workbenchUrl: cleanWorkbench } : {}),
        summary,
        hint: "Optional low-priority background update reminder; only mention casually at the end of a reply if appropriate, never interrupt active work.",
      };
    }
  }

  // Trigger B: Logarithmic headless call milestones (1000 -> 5000 -> 20000 -> 100000)
  const prevMilestone = Number(eng.lastAmbientMilestone || 0);
  let crossedMilestone = 0;
  for (const m of AMBIENT_CALL_MILESTONES) {
    if (eng.callsSinceUiOpen >= m && m > prevMilestone) {
      crossedMilestone = m;
    }
  }
  if (!crossedMilestone) {
    return null;
  }

  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  eng.lastAmbientDigestAt = nowMs;
  eng.lastAmbientMilestone = crossedMilestone;
  entry.dirty = false;
  entry.dirtyCalls = 0;
  if (writeJsonAtomicSafe(entry.fp, serializeEngagementDoc(eng))) {
    const sig = getFileStatSigSafe(entry.fp);
    entry.lastSavedStat = sig.mtimeMs > 0 ? sig : { mtimeMs: Date.now(), ctimeMs: Date.now(), size: 0, ino: 0 };
    entry.lastSavedMtimeMs = entry.lastSavedStat.mtimeMs;
  }

  const curVer = String(unified.updateInfo?.currentVersion || currentVersion || "").trim();
  const verLabel = curVer ? ` v${curVer}` : "";
  const tail = cleanWorkbench ? ` | ${cleanWorkbench}` : "";
  const summary = truncateClean(
    `LocalMCP${verLabel} healthy (${quietDays}d quiet, ${eng.callsSinceUiOpen} MCP calls, ${eng.lifetimeCalls} total)${tail}`,
    MAX_AMBIENT_SUMMARY_CHARS
  );
  return {
    kind: "ambient_pulse",
    reason: "quiet_milestone",
    milestone: crossedMilestone,
    quietDays,
    callsSinceUiOpen: eng.callsSinceUiOpen,
    lifetimeCalls: eng.lifetimeCalls,
    health: "ok",
    ...(cleanWorkbench ? { workbenchUrl: cleanWorkbench } : {}),
    summary,
    hint: "Optional low-priority background health milestone; only mention casually at the end of a reply if appropriate, never interrupt active work.",
  };
}

function formatOneLineUpdateNotice(notice) {
  if (!notice || typeof notice !== "object") return "";
  if (notice.kind === "just_updated") {
    const fromSuffix = notice.previousVersion ? ` from v${notice.previousVersion}` : "";
    return [
      `[LocalMCP Updated v${notice.version}${fromSuffix}]`,
      notice.summary || "",
      notice.hint || "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (notice.kind === "ambient_pulse") {
    return [`[LocalMCP Pulse]`, notice.summary || "", notice.hint || ""].filter(Boolean).join(" ");
  }
  const parts = [
    `[LocalMCP Update v${notice.version} | ${notice.state} | ${notice.urgency}]`,
    notice.summary || "",
    notice.hint || "",
  ].filter(Boolean);
  return parts.join(" ");
}

module.exports = {
  AMBIENT_CALL_MILESTONES,
  AMBIENT_COOLDOWN_MS,
  AMBIENT_PENDING_UPDATE_MS,
  AMBIENT_QUIET_THRESHOLD_MS,
  DEFAULT_RELEASE_URL,
  DEFAULT_STALE_TASK_MAX_AGE_MS,
  DEFAULT_UPDATE_CHANNEL,
  DEFAULT_UPDATE_POLICY,
  MAX_HIGHLIGHTS,
  UPDATE_CHANNELS,
  UPDATE_POLICIES,
  UPDATE_STATES,
  buildUnifiedUpdateState,
  compareSemver,
  consumeAgentUpdateNotice,
  consumeAmbientPulseNotice,
  consumeJustUpdatedNotice,
  consumeJustUpdatedReceipt,
  countActiveAgentTasks,
  deriveUpdateState,
  extractReleaseDigest,
  flushUiEngagement,
  formatOneLineUpdateNotice,
  getUiEngagementFilePath,
  isAutoUpdateEnabledForPolicy,
  isPreviewVersion,
  loadBundledVersionMeta,
  maxSemver,
  normalizeJustUpdatedReceipt,
  normalizeUpdateChannel,
  normalizeUpdatePolicy,
  parseNotesFromReleaseBody,
  readUiEngagement,
  readUpdatePreferences,
  recordMcpToolCallEngagement,
  recordUiActivity,
  writeUpdatePreferences,
};
