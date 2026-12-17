import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  ArrowLeftRight,
  ArrowUpRight,
  BookOpen,
  Workflow,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Folder,
  FolderOpen,
  Link2,
  Radar,
  Layers,
  Minus,
  Monitor,
  MonitorSmartphone,
  Moon,
  Package,
  Pin,
  Power,
  QrCode,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Square,
  Star,
  Sun,
  Terminal,
  Users,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import qqGroupQr from "./assets/qq-group-qr.webp";
import wechatQr from "./assets/wechat-qr.webp";
import { PeerSignalBars, PeerTelemetryPopover } from "./PeerTelemetryPopover.jsx";
const QuickGuideModal = lazy(() =>
  import("./QuickGuideModal.jsx").then((m) => ({ default: m.QuickGuideModal }))
);
const CopySecurityModal = lazy(() =>
  import("./QuickGuideModal.jsx").then((m) => ({ default: m.CopySecurityModal }))
);
const PeerManagerModal = lazy(() =>
  import("./PeerManagerModal.jsx").then((m) => ({ default: m.PeerManagerModal }))
);
const GroupMeshModal = lazy(() =>
  import("./GroupMeshModal.jsx").then((m) => ({ default: m.GroupMeshModal }))
);
import {
  dispatchProtocolJoinRequest,
  installProtocolPasteInterceptor,
} from "../../src/ui/public/protocol-paste.js";
import { DeviceIconPicker } from "./components/DeviceIconPicker.jsx";
import { QuotaRing } from "./components/QuotaRing.jsx";
import { StageOpticalBackdrop } from "./components/StageOpticalBackdrop.jsx";
import { formatResetCompact, formatTokensCompact, mapEngineQuotaToRingModel } from "./lib/quota-rings.js";
import {
  clearAllViewCaches,
  clearLogsCache,
  fetchLibrarySWR,
  fetchQuotasSWR,
  getCachedLibrary,
  getCachedLogs,
  getCachedQuotas,
  setCachedLibrary,
  setCachedLogs,
  scheduleIdleTask,
} from "./lib/view-cache.js";
import {
  ICON_CLS,
  ICON_SIZE,
  ICON_STROKE,
  ICON_STROKE_BRAND,
  ICON_STROKE_CHECK,
} from "@/lib/icons";
import {
  getUiCopy,
  isPlaceholderModelName,
  localizeCommandOrSkillMeta,
  localizePermDescription,
  localizeToolMeta,
  normalizeUiLocale,
  pickLocalizedHighlights,
  pickLocalizedNotes,
  pickLocalizedSummary,
  resolveAgentAvailabilityHint,
  resolveUiLocale,
} from "../../src/ui/copy.js";
import { renderQrSvg } from "../../src/ui/qr.js";
import {
  MAX_TOAST_COUNT,
  TOAST_EXIT_ANIM_MS,
  enqueueToastItem,
  markToastLeaving,
  removeToastItem,
  resolveToastDuration,
} from "../../src/ui/public/toast-queue.js";

const VERNIER_TICKS = Array.from({ length: 60 }, (_, i) => i);
const AUTHOR_WECHAT = "Quiet_Phoenix";
const AUTHOR_QQ_GROUP = "801123215";
const AUTHOR_X_HANDLE = "@sses_alain";
const AUTHOR_X_URL = "https://x.com/sses_alain";
const WECHAT_GROUP_NAME = "LocalMCP";
const WECHAT_GROUP_META_URLS = [
  "https://cdn.jsdelivr.net/gh/ssesweb/local-mcp@assets/community/wechat-group-meta.json",
  "https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-meta.json",
];
const WECHAT_GROUP_QR_URLS = [
  "https://cdn.jsdelivr.net/gh/ssesweb/local-mcp@assets/community/wechat-group-qr.webp",
  "https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp",
];
const getAuthorEmail = () => ["tongfeng5861", String.fromCharCode(64), "foxmail.com"].join("");

const api = typeof window !== "undefined" ? window.mcpDesktop : null;

function getModShortBtnClass(label) {
  const text = String(label || "").trim();
  const needsFluidWidth = text.length >= 8 || /[^\x00-\x7f]{5,}|[A-Za-z0-9]{8,}/.test(text);
  return needsFluidWidth
    ? "h-8 min-w-[64px] shrink-0 px-2 justify-center"
    : "h-8 w-[64px] shrink-0 px-0 justify-center";
}

function resolveFooterUpdateBadge(updateInfo, settings, navCopy) {
  const policy = settings?.updatePolicy || "auto_hot_notify_restart";
  if (policy === "disabled" || !updateInfo) return null;
  if (updateInfo.downloading || updateInfo.retrying) {
    const pct = Math.max(0, Math.min(99, Number(updateInfo.downloadProgress) || 0));
    return {
      kind: "downloading",
      label: String(navCopy?.updateDownloadingTip || "更新下载 {pct}%").replace("{pct}", String(pct)),
    };
  }
  if (updateInfo.verifying) {
    return {
      kind: "verifying",
      label: String(navCopy?.updateVerifyingTip || "更新预检中"),
    };
  }
  if (updateInfo.readyToApply && updateInfo.hasUpdate) {
    const ver = String(updateInfo.latestVersion || "").trim();
    if (!ver) return null;
    return {
      kind: "ready",
      label: String(navCopy?.updateReadyTip || "v{ver} 已就绪").replace("{ver}", ver),
    };
  }
  return null;
}

function deriveCfPrefix(settings) {
  const host = String(settings?.cfAuthHostname || "").trim().toLowerCase();
  const zone = String(settings?.cfAuthZoneName || "").trim().toLowerCase();
  if (host && zone) {
    if (host === zone) return "";
    if (host.endsWith(`.${zone}`)) {
      return host.slice(0, -(zone.length + 1));
    }
  }
  if (settings?.cfAuthPrefix !== undefined && settings?.cfAuthPrefix !== null) {
    return String(settings.cfAuthPrefix);
  }
  return settings?.defaultCfAuthPrefix || "";
}

const CF_PREFIX_MAX_LENGTH = 32;

function sanitizeCfPrefixInput(raw, maxLength = CF_PREFIX_MAX_LENGTH) {
  const limit = Math.max(1, Math.min(63, Number(maxLength) || CF_PREFIX_MAX_LENGTH));
  const normalized = String(raw ?? "")
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) return "";
  return normalized.slice(0, limit).replace(/-+$/g, "");
}

function toRemoteChatUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return "";
  return value.replace(/(\/\/[^/?#]+)\/ui(?=$|[?#])/i, "$1/remote/chat");
}

function formatDuration(isoStart) {
  if (!isoStart) return "00:00";
  const startMs = new Date(isoStart).getTime();
  if (!Number.isFinite(startMs)) return "00:00";
  const diffSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = String(Math.floor((diffSec % 3600) / 60)).padStart(2, "0");
  const secs = String(diffSec % 60).padStart(2, "0");
  return hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mins}:${secs}` : `${mins}:${secs}`;
}

const SessionClock = React.memo(function SessionClock({ connectedAt }) {
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !connectedAt) return undefined;
    const startMs = new Date(connectedAt).getTime();
    if (!Number.isFinite(startMs)) {
      el.textContent = "00:00";
      return undefined;
    }
    let timer = null;
    let winVisible = !document.documentElement.classList.contains("perf-hidden");
    let lastText = el.textContent || "";
    const sync = () => {
      if (!ref.current) return;
      const nextText = formatDuration(connectedAt);
      if (nextText !== lastText) {
        lastText = nextText;
        ref.current.textContent = nextText;
      }
    };
    const stop = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const scheduleNext = () => {
      stop();
      if (!winVisible || document.hidden) return;
      const elapsedMs = Math.max(0, Date.now() - startMs);
      const delay = Math.max(50, 1000 - (elapsedMs % 1000) + 15);
      timer = setTimeout(() => {
        timer = null;
        if (!winVisible || document.hidden) return;
        sync();
        scheduleNext();
      }, delay);
    };
    const start = () => {
      if (timer || !winVisible || document.hidden) return;
      sync();
      scheduleNext();
    };
    const onVisibility = () => {
      if (document.hidden || !winVisible) stop();
      else start();
    };
    const onPerfPause = (e) => {
      if (typeof e?.detail?.visible === "boolean") {
        winVisible = e.detail.visible;
      } else {
        winVisible = !document.documentElement.classList.contains("perf-hidden");
      }
      if (!winVisible || document.hidden) stop();
      else start();
    };
    if (!document.hidden && winVisible) start();
    else sync();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("localmcp:perf-pause", onPerfPause);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("localmcp:perf-pause", onPerfPause);
    };
  }, [connectedAt]);

  return (
    <span
      ref={ref}
      className="hg-core-clock relative z-10 font-mono font-semibold tracking-tight tabular-nums"
    >
      {formatDuration(connectedAt)}
    </span>
  );
});

const StageCoord = React.memo(function StageCoord({ coordRef, liteEffective }) {
  return (
    <span ref={coordRef} className="truncate">
      {liteEffective ? "LITE // MCP.LOCAL" : "X:000 Y:000 // MCP.LOCAL"}
    </span>
  );
});

const PerfHud = React.memo(function PerfHud({ resetHint }) {
  const dotRef = useRef(null);
  const textRef = useRef(null);
  const resetFnRef = useRef(null);

  useEffect(() => {
    const capacity = 120;
    const samples = new Float64Array(capacity);
    const scratch = new Float64Array(capacity);
    let count = 0;
    let cursor = 0;
    let warmup = 10;
    let rafId = 0;
    let lastFrameTs = 0;
    let lastPaintTs = 0;
    let active = !document.hidden;

    const resetSamples = () => {
      count = 0;
      cursor = 0;
      warmup = 4;
      lastFrameTs = 0;
      lastPaintTs = 0;
    };
    resetFnRef.current = resetSamples;

    const renderIdle = () => {
      if (dotRef.current) dotRef.current.dataset.level = "idle";
    };

    const tick = (now) => {
      rafId = 0;
      if (!active) return;
      if (lastFrameTs > 0) {
        const dt = now - lastFrameTs;
        if (warmup > 0) {
          warmup -= 1;
        } else if (dt > 0.5 && dt < 250) {
          samples[cursor] = dt;
          cursor = (cursor + 1) % capacity;
          if (count < capacity) count += 1;
        }
      }
      lastFrameTs = now;

      if (count >= 8 && now - lastPaintTs >= 500) {
        lastPaintTs = now;
        let sum = 0;
        for (let i = 0; i < count; i += 1) {
          const v = samples[i];
          scratch[i] = v;
          sum += v;
        }
        const slice = scratch.subarray(0, count);
        slice.sort();
        const avgDt = sum / count;
        const p50Dt = slice[Math.floor(count * 0.5)];
        const p99Idx = Math.min(count - 1, Math.floor(count * 0.99));
        const p99Dt = slice[p99Idx];
        const avgFps = Math.max(1, Math.min(999, Math.round(1000 / Math.max(0.5, avgDt))));
        const lowFps = Math.max(1, Math.min(avgFps, Math.round(1000 / Math.max(0.5, p99Dt))));
        if (textRef.current) {
          textRef.current.textContent = `${avgFps} FPS · LOW ${lowFps} · ${p50Dt.toFixed(1)}ms`;
        }
        if (dotRef.current) {
          dotRef.current.dataset.level = lowFps >= 45 ? "good" : lowFps >= 25 ? "warn" : "bad";
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    let perfPaused = document.documentElement.classList.contains("perf-paused");
    let perfUnfocused = document.documentElement.classList.contains("perf-unfocused");
    const isPerfLite = () => document.documentElement.classList.contains("perf-lite");

    const start = () => {
      if (active && rafId) return;
      if (document.hidden || perfPaused || perfUnfocused || isPerfLite()) return;
      active = true;
      lastFrameTs = 0;
      rafId = requestAnimationFrame(tick);
    };

    const stop = (keepEcoDot = false) => {
      active = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastFrameTs = 0;
      if (!keepEcoDot) renderIdle();
    };

    const onVisibility = () => {
      if (document.hidden || perfPaused || isPerfLite()) stop(false);
      else if (perfUnfocused) stop(true);
      else start();
    };
    const onPerfPause = (e) => {
      const nextPaused = Boolean(e?.detail?.paused);
      const nextUnfocused = Boolean(e?.detail?.unfocused);
      const resumingFocused = !nextPaused && !nextUnfocused && (perfPaused || perfUnfocused);
      perfPaused = nextPaused;
      perfUnfocused = nextUnfocused;
      if (perfPaused || isPerfLite()) {
        stop(false);
      } else if (perfUnfocused) {
        stop(true);
        if (dotRef.current) dotRef.current.dataset.level = "eco";
      } else {
        if (resumingFocused) resetSamples();
        start();
      }
    };
    const onOpticalFps = (e) => {
      if (!perfUnfocused || perfPaused || document.hidden) return;
      const d = e?.detail;
      if (!d || typeof d.fps !== "number") return;
      if (textRef.current) {
        textRef.current.textContent = `${d.fps} FPS · ECO · ${Number(d.ms || 33.3).toFixed(1)}ms`;
      }
      if (dotRef.current) {
        dotRef.current.dataset.level = "eco";
      }
    };

    if (!document.hidden && !perfPaused && !perfUnfocused) start();
    else if (perfUnfocused && dotRef.current) dotRef.current.dataset.level = "eco";
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("localmcp:perf-pause", onPerfPause);
    window.addEventListener("localmcp:optical-fps", onOpticalFps);
    return () => {
      stop();
      resetFnRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("localmcp:perf-pause", onPerfPause);
      window.removeEventListener("localmcp:optical-fps", onOpticalFps);
    };
  }, []);

  return (
    <button
      type="button"
      className="hg-fps-hud"
      title={resetHint}
      onClick={() => resetFnRef.current?.()}
    >
      <span ref={dotRef} className="hg-fps-dot" data-level="idle" aria-hidden="true" />
      <span ref={textRef}>-- FPS · LOW -- · --ms</span>
    </button>
  );
});

function formatShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
  return d.toTimeString().slice(0, 8);
}

function formatUpdateMbValue(bytes) {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return mb < 1 ? mb.toFixed(2) : mb.toFixed(1);
}

function formatUpdateBadgeMb(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return "";
  const mb = num / (1024 * 1024);
  if (mb < 1) return `${mb.toFixed(2)} MB`;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatUpdateSpeed(bytesPerSec) {
  const num = Math.max(0, Number(bytesPerSec) || 0);
  if (num <= 0) return "0 KB/s";
  if (num < 1024 * 1024) return `${Math.max(1, Math.round(num / 1024))} KB/s`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatUpdateEta(seconds) {
  const raw = Number(seconds) || 0;
  if (raw > 0 && raw < 1) return `${Math.max(1, Math.round(raw * 1000))}ms`;
  const total = Math.max(0, Math.ceil(raw));
  if (total <= 0) return "";
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

function formatUpdateSourceLabel(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

function formatFreedBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAuditEntry(rec, idx = 0, logsCopy, uiCopyOrLocale) {
  if (!rec || typeof rec !== "object") return rec;
  if (rec.raw && String(rec.raw).trim().startsWith("{")) {
    try {
      const obj = JSON.parse(rec.raw);
      if (obj && obj.tool) {
        const isError =
          obj.ok === false ||
          obj.status === "error" ||
          (typeof obj.exitCode === "number" && obj.exitCode !== 0);
        const authText = obj.authKind
          ? obj.authKind === "secret-key"
            ? logsCopy?.authSecret || "密钥鉴权"
            : obj.authKind === "ui-session"
            ? logsCopy?.authCockpit || "远程工作台"
            : obj.authKind === "oauth"
            ? "OAuth"
            : String(obj.authKind)
          : "";
        const durationText = typeof obj.durationMs === "number" ? `${obj.durationMs}ms` : "";
        const parts = [];
        if (isError) parts.push(logsCopy?.auditFailed || "调用失败");
        if (durationText) parts.push(durationText);
        if (authText) parts.push(authText);
        const toolMeta = localizeToolMeta(obj.tool, uiCopyOrLocale);
        const label = toolMeta.name || "";
        const head = label && label !== obj.tool ? `${label} [${obj.tool}]` : `[${obj.tool}]`;
        return {
          ...rec,
          id: rec.id || `${obj.time || idx}-${idx}`,
          time: obj.time || rec.time || "",
          level: isError ? "error" : "info",
          tool: obj.tool,
          message: parts.length > 0 ? `${head}  ${parts.join(" · ")}` : head,
          auditMeta: {
            label: label || obj.tool,
            tool: obj.tool,
            description: toolMeta.description || "",
            durationText,
            authText,
          },
        };
      }
    } catch {}
  }
  return rec;
}

function getPermDefs(platform, permsCopy, uiCopyOrLocale) {
  const p = permsCopy || {};
  const list = [
    { key: "ALLOW_WRITES", code: "FS.WRITE", title: p.writes || "文件写入", desc: localizePermDescription("ALLOW_WRITES", uiCopyOrLocale) },
    { key: "ALLOW_SHELL", code: "SH.EXEC", title: p.shell || "命令执行", desc: localizePermDescription("ALLOW_SHELL", uiCopyOrLocale) },
    { key: "ALLOW_SCREENSHOT", code: "UI.SNAP", title: p.screenshot || "屏幕截图", desc: localizePermDescription("ALLOW_SCREENSHOT", uiCopyOrLocale) },
    { key: "ALLOW_OPEN", code: "OS.OPEN", title: p.open || "打开应用与链接", desc: localizePermDescription("ALLOW_OPEN", uiCopyOrLocale) },
    { key: "ALLOW_GUI", code: "UI.CTRL", title: p.gui || "后台桌面与键鼠控制", desc: localizePermDescription("ALLOW_GUI", uiCopyOrLocale) },
  ];
  if (platform === "darwin") {
    list.push({
      key: "ALLOW_APPLESCRIPT",
      code: "OS.ASCR",
      title: p.applescript || "AppleScript 自动化",
      desc: localizePermDescription("ALLOW_APPLESCRIPT", uiCopyOrLocale),
    });
  }
  list.push({
    key: "ALLOW_AGENTS",
    code: "AG.HUB",
    title: p.agents || "智能体调度与通知",
    desc: localizePermDescription("ALLOW_AGENTS", uiCopyOrLocale),
  });
  return list;
}

const TEMP_TUNNEL_PROVIDER_IDS = [
  "auto",
  "cloudflare_quick",
  "tunnl_gg",
  "localhost_run",
];

const FIXED_TUNNEL_PROVIDER_IDS = [
  "cloudflare_auth",
  "tailscale_funnel",
  "frp_custom",
];

const TUNNEL_PROVIDER_IDS = [
  ...TEMP_TUNNEL_PROVIDER_IDS,
  ...FIXED_TUNNEL_PROVIDER_IDS,
];

const TUNNEL_SHELF_VISIBLE = 3;

function compactHomePath(rawPath) {
  const str = String(rawPath || "");
  if (!str) return "";
  return str
    .replace(/^[A-Za-z]:\\Users\\[^\\/]+/i, "~")
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~");
}

function formatToolLocation(row) {
  const compactSkill = compactHomePath(row?.skillDir);
  if (row?.executable) {
    const exeBase = String(row.executable).split(/[\\/]/).pop() || row.executable;
    return compactSkill ? `${exeBase} · ${compactSkill}` : exeBase;
  }
  return compactSkill || "—";
}

function getPathBasename(rawPath) {
  const parts = String(rawPath || "")
    .split(/[\\/]/)
    .filter(Boolean);
  return parts[parts.length - 1] || "";
}

function applyOptimisticExposure(prevLibrary, targetNames, exposed) {
  if (!prevLibrary) return prevLibrary;
  const targets = new Set(
    (Array.isArray(targetNames) ? targetNames : [])
      .map((s) => String(s || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (targets.size === 0) return prevLibrary;
  const patchList = (list) =>
    Array.isArray(list)
      ? list.map((item) =>
          targets.has(String(item?.name || "").trim().toLowerCase())
            ? { ...item, exposed }
            : item
        )
      : list;
  return {
    ...prevLibrary,
    skills: patchList(prevLibrary.skills),
    directories: Array.isArray(prevLibrary.directories)
      ? prevLibrary.directories.map((dir) => ({
          ...dir,
          skills: patchList(dir.skills),
        }))
      : prevLibrary.directories,
    catalogRows: Array.isArray(prevLibrary.catalogRows)
      ? prevLibrary.catalogRows.map((row) => ({
          ...row,
          dirSkills: patchList(row.dirSkills),
        }))
      : prevLibrary.catalogRows,
  };
}

function LibraryPage({
  libCopy,
  sessionCopy = {},
  engineNames = {},
  uiLocale,
  pushToast,
  section = "agents",
  initialScope = "",
  onJumpToSkills,
  onRefreshGuidePreview,
}) {
  const [library, setLibrary] = useState(() => getCachedLibrary());
  const [busy, setBusy] = useState(false);
  const [revalidating, setRevalidating] = useState(() => !getCachedLibrary());
  const [error, setError] = useState("");
  const [quotaData, setQuotaData] = useState(() => (section === "agents" ? getCachedQuotas() : null));
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotaError, setQuotaError] = useState("");
  const [showMissing, setShowMissing] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const [selectedScope, setSelectedScope] = useState(initialScope || "");
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const [launchingEngine, setLaunchingEngine] = useState("");
  const mutationSeqRef = useRef(0);
  const quotaSeqRef = useRef(0);
  const quotaDataRef = useRef(quotaData);
  quotaDataRef.current = quotaData;

  const commitLibrary = useCallback(
    (next, { persist = true } = {}) => {
      setLibrary(next);
      if (next && typeof next === "object") {
        setCachedLibrary(next, { locale: uiLocale, persist });
      }
    },
    [uiLocale]
  );

  const loadQuotas = useCallback(async ({ forceRefresh = false } = {}) => {
    if (!api || section !== "agents") return;
    const seq = ++quotaSeqRef.current;
    const showSpinner = Boolean(forceRefresh || !quotaDataRef.current);
    if (showSpinner) setQuotaLoading(true);
    setQuotaError("");
    try {
      const data = await fetchQuotasSWR(api, { forceRefresh });
      if (seq === quotaSeqRef.current && data && Array.isArray(data.engines)) {
        setQuotaData(data);
      }
    } catch (err) {
      if (seq === quotaSeqRef.current) {
        setQuotaError(err?.message || String(err));
      }
    } finally {
      if (seq === quotaSeqRef.current) {
        setQuotaLoading(false);
      }
    }
  }, [section]);

  useEffect(() => {
    if (initialScope) {
      setSelectedScope(initialScope);
    }
  }, [initialScope]);

  useEffect(() => {
    if (!api) return undefined;
    let active = true;
    const cached = getCachedLibrary();
    if (cached && !library) {
      setLibrary(cached);
    }
    setRevalidating(true);
    fetchLibrarySWR(api, { force: false, autoSync: false, locale: uiLocale })
      .then((data) => {
        if (active && data) setLibrary(data);
      })
      .catch((err) => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setRevalidating(false);
      });
    return () => {
      active = false;
    };
  }, [uiLocale]);

  useEffect(() => {
    if (section === "agents") {
      const cached = getCachedQuotas();
      if (cached && !quotaDataRef.current) {
        setQuotaData(cached);
      }
      void loadQuotas({ forceRefresh: false });
    }
  }, [section, loadQuotas]);

  async function refresh(action, payload) {
    setBusy(true);
    setError("");
    if (section === "agents" && !action) {
      void loadQuotas({ forceRefresh: true });
    }
    try {
      if (action) await api.invoke(action, payload);
      const next = await fetchLibrarySWR(api, {
        force: true,
        autoSync: true,
        locale: uiLocale,
      });
      if (next) setLibrary(next);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleAutoInject(checked) {
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("setAutoInjectMesh", { enabled: checked });
      commitLibrary(next);
      pushToast?.(checked ? libCopy.autoInjectOnToast : libCopy.autoInjectOffToast);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSkillPack(pack, checked) {
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("toggleSkillPack", { id: pack.id, enabled: checked });
      commitLibrary(next);
      const tpl = checked ? libCopy.packEnabledToast : libCopy.packDisabledToast;
      pushToast?.(tpl.replace("{name}", pack.skillName));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSessionEngine(row, checked) {
    if (!row.engine) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.invoke("setSessionEngineEnabled", { engine: row.engine, enabled: checked });
      commitLibrary(next);
      const tpl = checked ? libCopy.sessionEnabledToast : libCopy.sessionDisabledToast;
      pushToast?.((tpl || "{name}").replace("{name}", getScopeDisplayName(row) || row.label));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLaunchAgent(row) {
    if (!row?.engine || launchingEngine) return;
    setLaunchingEngine(row.engine);
    setError("");
    const displayName = resolveCatalogLabel(row) || row.label || row.engine;
    try {
      const res = await api.invoke("launchAgentEngine", { engine: row.engine });
      if (res?.library) commitLibrary(res.library);
      const tpl = res?.ready
        ? libCopy.launchAgentReadyToast || "{engine} started"
        : libCopy.launchAgentStartedToast || "Starting {engine}...";
      pushToast?.(tpl.replace("{engine}", displayName));
    } catch (err) {
      const fallback = (libCopy.launchAgentFailedToast || "Failed to launch {engine}").replace("{engine}", displayName);
      pushToast?.(err?.message || fallback, "error");
    } finally {
      setLaunchingEngine("");
    }
  }

  async function handleLockDefaultDir(targetDir, label) {
    if (!targetDir) return;
    setBusy(true);
    setError("");
    setDirPickerOpen(false);
    try {
      await api.invoke("setPrimarySkillDir", { dir: targetDir });
      const next = await fetchLibrarySWR(api, { force: true, autoSync: false, locale: uiLocale });
      if (next) setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", label || targetDir));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePrimaryDir() {
    setBusy(true);
    setError("");
    try {
      const res = await api.invoke("setPrimarySkillDir", { reset: false });
      if (res?.canceled) return;
      const next = await fetchLibrarySWR(api, { force: true, autoSync: false, locale: uiLocale });
      if (next) setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      const nextName =
        next?.activeDirectory?.id === "custom"
          ? getPathBasename(next?.activeDirectory?.path) || next?.activeDirectory?.label
          : next?.activeDirectory?.label || next?.activeDirectory?.path || "";
      if (nextName) {
        pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", nextName));
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPrimaryDir() {
    setBusy(true);
    setError("");
    try {
      await api.invoke("setPrimarySkillDir", { reset: true });
      const next = await fetchLibrarySWR(api, { force: true, autoSync: false, locale: uiLocale });
      if (next) setLibrary(next);
      setSelectedScope(next?.activeDirectory?.id || "all");
      onRefreshGuidePreview?.();
      const nextName = next?.activeDirectory?.label || next?.activeDirectory?.path || "";
      if (nextName) {
        pushToast?.((libCopy.defaultDirUpdatedToast || "{name}").replace("{name}", nextName));
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSkillExposed(skill, exposed) {
    if (!skill?.name) return;
    const prevLibrary = library;
    const seq = ++mutationSeqRef.current;
    setError("");
    setLibrary((curr) => {
      const optimistic = applyOptimisticExposure(curr, [skill.name], exposed);
      if (optimistic) setCachedLibrary(optimistic, { locale: uiLocale, persist: false });
      return optimistic;
    });
    try {
      const next = await api.invoke("setSkillExposed", { name: skill.name, exposed });
      if (seq === mutationSeqRef.current) {
        commitLibrary(next);
      }
      onRefreshGuidePreview?.();
      const tpl = exposed ? libCopy.skillExposedToast : libCopy.skillHiddenToast;
      pushToast?.((tpl || "{name}").replace("{name}", skill.name));
    } catch (err) {
      if (seq === mutationSeqRef.current) {
        commitLibrary(prevLibrary, { persist: false });
      }
      setError(err.message || String(err));
    }
  }

  async function handleToggleSkillPinned(skill, pinned) {
    if (!skill?.name) return;
    const seq = ++mutationSeqRef.current;
    setError("");
    try {
      const next = await api.invoke("setSkillPinned", { name: skill.name, pinned });
      if (next?.pinLimitReached) {
        const limit = String(next.maxPinnedSkills || 10);
        pushToast?.((libCopy.skillPinLimitToast || "最多置顶 {n} 个常用技能").replace("{n}", limit));
        return;
      }
      if (seq === mutationSeqRef.current) {
        commitLibrary(next);
      }
      onRefreshGuidePreview?.();
      const tpl = pinned ? libCopy.skillPinnedToast : libCopy.skillUnpinnedToast;
      pushToast?.((tpl || "{name}").replace("{name}", skill.name));
    } catch (err) {
      setError(err.message || String(err));
    }
  }

  async function handleToggleSkillsBatch(exposed) {
    const names = filteredSkills.map((s) => s.name).filter(Boolean);
    if (names.length === 0) return;
    const prevLibrary = library;
    const seq = ++mutationSeqRef.current;
    setBusy(true);
    setError("");
    setLibrary((curr) => {
      const optimistic = applyOptimisticExposure(curr, names, exposed);
      if (optimistic) setCachedLibrary(optimistic, { locale: uiLocale, persist: false });
      return optimistic;
    });
    try {
      const next = await api.invoke("setSkillsExposedBatch", { names, exposed });
      if (seq === mutationSeqRef.current) {
        commitLibrary(next);
      }
      onRefreshGuidePreview?.();
      const tpl = exposed ? libCopy.skillsBatchExposedToast : libCopy.skillsBatchHiddenToast;
      pushToast?.((tpl || "{n}").replace("{n}", String(names.length)));
    } catch (err) {
      if (seq === mutationSeqRef.current) {
        commitLibrary(prevLibrary, { persist: false });
      }
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  const skillPacks = library?.skillPacks || [];
  const discoveredDirs = library?.directories || [];
  const catalogRows = library?.catalogRows || [];
  const agentRows = catalogRows.filter((r) => Boolean(r.engine));
  const installedAgentRows = agentRows.filter((r) => r.installedProgram);
  const detectedAgentRows = agentRows.filter((r) => r.status !== "missing");
  const missingAgentRows = agentRows.filter((r) => r.status === "missing");
  const visibleAgentRows =
    showMissing || detectedAgentRows.length === 0 ? agentRows : detectedAgentRows;

  const primarySkillNameSet = useMemo(() => {
    const primaryDir = (library?.directories || []).find((d) => d.id === library?.activeDirectory?.id);
    return new Set((primaryDir?.skills || []).map((s) => s.name));
  }, [library?.directories, library?.activeDirectory?.id]);

  const resolveCatalogLabel = useCallback(
    (row) => {
      if (!row) return "";
      if (row.id === "custom") {
        return getPathBasename(row.skillDir) || engineNames.custom || row.label;
      }
      const engKey = String(row.engine || "").trim().toLowerCase();
      const idKey = String(row.id || "").trim().toLowerCase();
      return (engKey && engineNames[engKey]) || (idKey && engineNames[idKey]) || row.label || engKey || idKey;
    },
    [engineNames]
  );

  const activeDirDisplayName = useMemo(() => {
    const ad = library?.activeDirectory;
    if (!ad) return "";
    if (ad.id === "custom") {
      return getPathBasename(ad.path) || engineNames.custom || ad.label || "";
    }
    const idKey = String(ad.id || "").trim().toLowerCase();
    return (idKey && engineNames[idKey]) || ad.label || "";
  }, [library?.activeDirectory, engineNames]);

  const scopeRows = useMemo(
    () =>
      catalogRows.filter(
        (r) => r.status !== "missing" && (r.isPrimary || r.skillCount > 0 || Boolean(r.engine))
      ),
    [catalogRows]
  );

  const getScopeDisplayName = (row) => resolveCatalogLabel(row);

  const scopeTabs = useMemo(() => {
    const tabs = [
      {
        id: "all",
        label: (libCopy.allSkillsTab || "全部 ({n})").replace("{n}", String(library?.skills?.length || 0)),
        isDefault: false,
      },
    ];
    for (const row of scopeRows) {
      tabs.push({
        id: row.id,
        label: `${getScopeDisplayName(row)} (${row.skillCount})`,
        isDefault: Boolean(row.isPrimary),
      });
    }
    return tabs;
  }, [scopeRows, library?.skills?.length, libCopy.allSkillsTab]);

  useEffect(() => {
    if (!library) return;
    const defaultScope = library.activeDirectory?.id || "all";
    if (!selectedScope) {
      setSelectedScope(defaultScope);
      return;
    }
    if (selectedScope !== "all" && !scopeTabs.some((t) => t.id === selectedScope)) {
      setSelectedScope(defaultScope);
    }
  }, [library, selectedScope, scopeTabs]);

  const activeScopeRow = useMemo(
    () =>
      selectedScope && selectedScope !== "all"
        ? catalogRows.find((r) => r.id === selectedScope) || null
        : null,
    [catalogRows, selectedScope]
  );

  const statusTextMap = {
    primary: libCopy.statusPrimary,
    running: libCopy.statusRunning,
    ready: libCopy.statusReady,
    session: libCopy.statusSession,
    linked: libCopy.onlyLinkedTag || libCopy.statusLinked,
    detected: libCopy.onlyLinkedTag || libCopy.statusDetected,
    missing: libCopy.statusMissing,
  };

  const filteredSkills = useMemo(() => {
    const base = (activeScopeRow ? activeScopeRow.dirSkills || [] : library?.skills || []).map((s) => {
      const meta = localizeCommandOrSkillMeta(s.name, s.description || "", uiLocale);
      return {
        ...s,
        displayLabel:
          meta.localized && meta.label && meta.label.toLowerCase() !== String(s.name || "").toLowerCase()
            ? meta.label
            : "",
        displayDescription: meta.description || s.description || "",
      };
    });
    const kw = skillQuery.trim().toLowerCase();
    if (!kw) return base;
    return base.filter(
      (s) =>
        String(s.name || "").toLowerCase().includes(kw) ||
        String(s.description || "").toLowerCase().includes(kw) ||
        String(s.displayLabel || "").toLowerCase().includes(kw) ||
        String(s.displayDescription || "").toLowerCase().includes(kw)
    );
  }, [activeScopeRow, library?.skills, skillQuery, uiLocale]);

  const exposedCount = useMemo(
    () => filteredSkills.filter((s) => s.exposed !== false).length,
    [filteredSkills]
  );

  const isAgentsPage = section === "agents";
  const isSkillsPage = section === "skills";
  const isPacksPage = section === "packs";

  const quotaModels = useMemo(() => {
    if (!isAgentsPage || !Array.isArray(quotaData?.engines)) return [];
    return quotaData.engines.map((item) =>
      mapEngineQuotaToRingModel(item, { sessionCopy, libCopy, engineNames, uiLocale })
    );
  }, [isAgentsPage, quotaData?.engines, sessionCopy, libCopy, engineNames, uiLocale]);

  const quotaTimeLabel = useMemo(() => {
    const raw = quotaData?.generatedAt;
    if (!raw) return "";
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return (libCopy.quotaUpdatedAt || "采集 {time}").replace("{time}", `${hh}:${mm}:${ss}`);
  }, [quotaData?.generatedAt, libCopy.quotaUpdatedAt]);

  const isInitialLoading = !library && (revalidating || busy);

  return (
    <section
      key={section}
      className="hg-view-enter hg-page-flow-wide flex h-full min-w-0 flex-col gap-4 overflow-x-hidden overflow-y-auto"
      aria-busy={busy || isInitialLoading}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border pb-2.5">
        <div className="flex items-baseline gap-2.5">
          <span className="font-mono text-[13px] text-muted-foreground">
            {isAgentsPage ? "[ 04 // AGENTS ]" : isPacksPage ? "[ 07 // PACKS ]" : "[ 06 // SKILLS ]"}
          </span>
          <h2 className="text-[16px] font-semibold">
            {isAgentsPage
              ? libCopy.agentsHeading
              : isPacksPage
              ? libCopy.packsHeading
              : libCopy.skillsPageHeading || libCopy.skillsHeading}
          </h2>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => refresh()}>
          {busy ? libCopy.rescanningBtn || libCopy.rescanBtn : libCopy.rescanBtn}
        </Button>
      </div>

      {error && (
        <p role="alert" className="text-[13.5px] text-destructive">
          {error}
        </p>
      )}

      {isAgentsPage && (
        <section className="flex shrink-0 flex-col gap-2">
          <div className="flex items-baseline gap-2.5">
            <span className="font-mono text-[13px] text-muted-foreground">
              [ AGENTS // {library ? installedAgentRows.length : "--"} ]
            </span>
            <h3 className="text-[14.5px] font-semibold text-foreground">
              {(libCopy.installedAgentsHeading || "本机智能体（已安装 {n} 个）").replace(
                "{n}",
                library ? String(installedAgentRows.length) : "--"
              )}
            </h3>
          </div>
          <div className="hg-panel shrink-0 overflow-hidden rounded-[3px]">
            <div className="hg-hatch grid h-9 grid-cols-[172px_84px_minmax(0,1fr)_56px_124px_60px] items-center gap-2 border-b border-border px-3.5 font-mono text-[13px] text-muted-foreground">
              <span className="truncate whitespace-nowrap">{libCopy.colName}</span>
              <span className="truncate whitespace-nowrap">{libCopy.colProgram || "程序"}</span>
              <span className="min-w-0 truncate whitespace-nowrap">{libCopy.colSkillDir || libCopy.colLocation}</span>
              <span className="whitespace-nowrap text-center">{libCopy.openDirBtn}</span>
              <span className="whitespace-nowrap text-right">{libCopy.colSkillStatus}</span>
              <span className="whitespace-nowrap text-right">{libCopy.colSessionAccess || "接入会话"}</span>
            </div>
            <div className="divide-y divide-border">
              {isInitialLoading && (
                <>
                  {[0, 1, 2, 3].map((idx) => (
                    <div
                      key={`agent-skel-${idx}`}
                      className="grid min-h-11 grid-cols-[172px_84px_minmax(0,1fr)_56px_124px_60px] items-center gap-2 px-3.5 py-2"
                    >
                      <div className="h-4 w-32 animate-pulse rounded-[2px] bg-muted/40" />
                      <div className="h-4 w-16 animate-pulse rounded-[2px] bg-muted/35" />
                      <div className="h-4 w-48 max-w-full animate-pulse rounded-[2px] bg-muted/30" />
                      <div className="mx-auto h-4 w-9 animate-pulse rounded-[2px] bg-muted/30" />
                      <div className="ml-auto h-4 w-20 animate-pulse rounded-[2px] bg-muted/35" />
                      <div className="ml-auto h-5 w-9 animate-pulse rounded-[2px] bg-muted/35" />
                    </div>
                  ))}
                  <div className="px-3.5 py-2 font-mono text-[13px] text-muted-foreground">
                    {libCopy.loadingList || "正在加载..."}
                  </div>
                </>
              )}
              {visibleAgentRows.map((row) => {
                const exeName = row.executable
                  ? String(row.executable).split(/[\\/]/).pop() || row.executable
                  : "—";
                const hostNames =
                  Array.isArray(row.embeddedHosts) && row.embeddedHosts.length > 0
                    ? row.embeddedHosts
                        .map((h) => (typeof h === "string" ? h : h?.hostLabel || h?.hostId || ""))
                        .filter(Boolean)
                    : row.hostLabel
                    ? [row.hostLabel]
                    : [];
                const hostSuffix = hostNames.join(", ");
                const compactDir = compactHomePath(row.skillDir) || hostSuffix || "—";
                const countText = libCopy.skillUnit.replace("{n}", String(row.skillCount));
                const issueStatusText =
                  row.agentIssue === "not_logged_in"
                    ? libCopy.statusNotLoggedIn || "未登录"
                    : row.agentIssue === "not_configured"
                    ? libCopy.statusNotConfigured || "未配置"
                    : row.agentActivationMode === "needs_desktop_open"
                    ? libCopy.statusNeedsDesktopOpen || "待打开"
                    : "";
                const statusText =
                  row.status === "session" && issueStatusText
                    ? issueStatusText
                    : row.status === "ready" && row.acpSupported
                    ? libCopy.statusAcpReady || "ACP 就绪"
                    : statusTextMap[row.status] || libCopy.statusDetected;
                const isRunning = row.status === "running";
                const isMissing = row.status === "missing";
                const badgeTitle = row.isPrimary
                  ? libCopy.badgePrimaryTip || ""
                  : row.installedProgram && row.hasMesh
                  ? row.acpSupported && row.acpCommand
                    ? `${libCopy.badgeMeshTip || ""} · ${libCopy.badgeAcpTip || "ACP"} (${row.acpCommand})`
                    : libCopy.badgeMeshTip || ""
                  : row.installedProgram && row.acpSupported
                  ? `${libCopy.badgeAcpTip || "ACP"}${row.acpCommand ? ` (${row.acpCommand})` : ""}`
                  : "";
                return (
                  <div
                    key={row.id}
                    onClick={() => row.skillDir && onJumpToSkills?.(row.id)}
                    className={`grid min-h-11 grid-cols-[172px_84px_minmax(0,1fr)_56px_124px_60px] items-center gap-2 px-3.5 py-2 text-[14px] transition-colors hover:bg-muted/30 ${
                      row.skillDir ? "cursor-pointer" : ""
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="flex w-[72px] shrink-0 items-center" title={badgeTitle}>
                        {row.isPrimary ? (
                          <span className="inline-flex w-full justify-center whitespace-nowrap rounded-[2px] border border-[#e0ac42]/60 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] leading-tight text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                            {libCopy.badgePrimary}
                          </span>
                        ) : row.installedProgram && row.hasMesh ? (
                          <span className="inline-flex w-full justify-center whitespace-nowrap rounded-[2px] border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[13px] leading-tight text-muted-foreground">
                            {libCopy.badgeMesh}
                          </span>
                        ) : row.installedProgram && row.acpSupported ? (
                          <span className="inline-flex w-full justify-center whitespace-nowrap rounded-[2px] border border-foreground/25 bg-muted/60 px-1.5 py-0.5 font-mono text-[13px] leading-tight text-foreground">
                            {libCopy.badgeAcp || "ACP"}
                          </span>
                        ) : null}
                      </div>
                      <span
                        className={`min-w-0 flex-1 truncate font-medium ${
                          isMissing ? "text-muted-foreground" : "text-foreground"
                        }`}
                      >
                        {resolveCatalogLabel(row)}
                      </span>
                    </div>

                    <span
                      className={`truncate font-mono text-[13px] ${
                        row.executable ? "text-foreground" : "text-muted-foreground"
                      }`}
                      title={
                        hostSuffix
                          ? `${row.acpCommand || row.executable || ""} (${hostSuffix})`
                          : row.acpCommand || row.executable || ""
                      }
                    >
                      {exeName}
                    </span>

                    <span
                      className="min-w-0 truncate font-mono text-[13px] text-muted-foreground select-text"
                      title={
                        hostSuffix && row.skillDir
                          ? `${row.skillDir} (${hostSuffix})`
                          : row.skillDir || row.acpCommand || hostSuffix || ""
                      }
                    >
                      {compactDir}
                    </span>

                    <div
                      className="flex justify-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {row.openTargetPath ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => api.invoke("openPath", { path: row.openTargetPath })}
                        >
                          {libCopy.openDirBtn}
                        </Button>
                      ) : (
                        <span className="font-mono text-[13px] text-muted-foreground">—</span>
                      )}
                    </div>

                    <div
                      className="flex min-w-0 items-center justify-end gap-1.5"
                      onClick={(e) => {
                        if (row.canLaunch) e.stopPropagation();
                      }}
                    >
                      {row.status === "session" && row.canLaunch ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={Boolean(launchingEngine)}
                          title={resolveAgentAvailabilityHint(row, uiLocale) || ""}
                          onClick={() => handleLaunchAgent(row)}
                        >
                          {launchingEngine === row.engine
                            ? libCopy.launchingAgentBtn || "启动中"
                            : libCopy.launchAgentBtn || "启动"}
                        </Button>
                      ) : (
                        <span
                          className={`shrink-0 truncate whitespace-nowrap text-right font-mono text-[13.5px] tabular-nums ${
                            isRunning
                              ? "font-semibold text-[#b8821e] dark:text-[#dfb053]"
                              : !row.installedProgram
                              ? "text-muted-foreground"
                              : "text-foreground"
                          }`}
                          title={
                            resolveAgentAvailabilityHint(row, uiLocale) ||
                            row.acpCommand ||
                            hostSuffix ||
                            ""
                          }
                        >
                          {row.skillDir ? `${countText} / ${statusText}` : statusText}
                        </span>
                      )}
                    </div>

                    <div
                      className="flex justify-end"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Switch
                        checked={Boolean(row.sessionEnabled)}
                        disabled={busy || !row.engine}
                        onCheckedChange={(checked) => handleToggleSessionEngine(row, checked)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            {missingAgentRows.length > 0 && detectedAgentRows.length > 0 && (
              <button
                type="button"
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 border-t border-border bg-muted/20 py-2 font-mono text-[13px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                onClick={() => setShowMissing((v) => !v)}
              >
                <span>
                  {showMissing
                    ? libCopy.hideMissingBtn
                    : libCopy.showMissingBtn.replace("{n}", String(missingAgentRows.length))}
                </span>
                <ChevronDown
                  size={ICON_SIZE.sm}
                  strokeWidth={ICON_STROKE}
                  className={`${ICON_CLS.sm} transition-transform ${showMissing ? "rotate-180" : ""}`}
                />
              </button>
            )}
          </div>

          <div className="flex shrink-0 flex-col gap-2 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2.5">
                <span className="font-mono text-[13px] text-muted-foreground">
                  [ QUOTA // {quotaModels.length} ]
                </span>
                <h3 className="text-[14.5px] font-semibold text-foreground">
                  {libCopy.quotaSectionHeading || "引擎额度与用量"}
                </h3>
              </div>
              <div className="flex items-center gap-2.5">
                {quotaTimeLabel ? (
                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                    {quotaTimeLabel}
                  </span>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={quotaLoading}
                  onClick={() => loadQuotas({ forceRefresh: true })}
                  className="min-w-[120px] justify-center gap-1.5 tabular-nums"
                >
                  <RefreshCw
                    size={ICON_SIZE.xs}
                    strokeWidth={ICON_STROKE}
                    className={cn(ICON_CLS.xs, quotaLoading && "animate-spin")}
                  />
                  <span>
                    {quotaLoading
                      ? libCopy.quotaRefreshingBtn || sessionCopy.quotaRefreshing || "刷新中..."
                      : libCopy.quotaRefreshBtn || sessionCopy.quotaRefresh || "刷新额度"}
                  </span>
                </Button>
              </div>
            </div>

            {quotaError && !quotaData && (
              <p role="alert" className="text-[13.5px] text-destructive">
                {quotaError}
              </p>
            )}

            {quotaLoading && !quotaData ? (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {[0, 1].map((idx) => (
                  <div
                    key={idx}
                    className="hg-panel h-[156px] animate-pulse rounded-[3px] bg-muted/25"
                  />
                ))}
              </div>
            ) : quotaModels.length === 0 ? (
              <div className="hg-panel rounded-[3px] px-4 py-5 text-[13.5px] text-muted-foreground">
                {libCopy.quotaEmpty || "暂未检测到已安装或已配置额度的智能体引擎"}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {quotaModels.map((m) => {
                  const badgeCls =
                    m.badgeTone === "live"
                      ? "border-[#e0ac42]/60 bg-[#e0ac42]/12 text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/14 dark:text-[#dfb053]"
                      : m.badgeTone === "third_party"
                      ? "border-[#3fb984]/45 bg-[#3fb984]/10 text-[#1b8a5a] dark:text-[#3fb984]"
                      : m.badgeTone === "auth"
                      ? "border-foreground/25 bg-muted/60 text-foreground"
                      : "border-border bg-muted/40 text-muted-foreground";
                  const visibleTiers = m.allTiers.slice(0, 5);
                  const hiddenTierCount = Math.max(0, m.allTiers.length - visibleTiers.length);
                  const visibleProviders = m.providers.slice(0, 3);
                  const hiddenProviderCount = Math.max(0, m.providers.length - visibleProviders.length);

                  return (
                    <article
                      key={m.engine}
                      className="hg-panel flex flex-col justify-between gap-3 rounded-[3px] p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate text-[14.5px] font-semibold text-foreground">
                            {m.displayName}
                          </span>
                          {m.planType ? (
                            <span className="truncate font-mono text-[13px] text-muted-foreground">
                              {m.planType}
                            </span>
                          ) : null}
                          {m.creditsBalance && (m.mode === "layered" || m.centerPrimary !== m.creditsBalance) ? (
                            <span className="shrink-0 font-mono text-[13px] text-muted-foreground tabular-nums">
                              {/^[¥$€£]/.test(m.creditsBalance)
                                ? m.creditsBalance
                                : `${sessionCopy.quotaCredits || "额度点"} ${m.creditsBalance}`}
                            </span>
                          ) : null}
                        </div>
                        <span
                          className={cn(
                            "shrink-0 rounded-[2px] border px-2 py-0.5 font-mono text-[13px] leading-tight",
                            badgeCls
                          )}
                          title={m.badgeText}
                        >
                          {m.badgeText}
                        </span>
                      </div>

                      <div
                        className={cn(
                          "flex items-center gap-4",
                          visibleTiers.length === 0 &&
                            visibleProviders.length === 0 &&
                            !m.error &&
                            "justify-center"
                        )}
                      >
                        <QuotaRing model={m} size={116} />

                        {(visibleTiers.length > 0 || visibleProviders.length > 0 || m.error) && (
                          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                            {visibleTiers.length > 0 ? (
                              <div className="flex flex-col gap-1">
                                {visibleTiers.map((tier) => (
                                  <div
                                    key={tier.id}
                                    className="flex items-center justify-between gap-2 text-[13px]"
                                  >
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span
                                        className="size-2 shrink-0 rounded-[1px]"
                                        style={{ backgroundColor: tier.colorVar }}
                                        aria-hidden="true"
                                      />
                                      <span className="truncate text-foreground" title={tier.label}>
                                        {tier.label}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                                      {tier.resetAt ? (
                                        <span className="text-[13px] text-muted-foreground">
                                          {formatResetCompact(tier.resetAt, uiLocale)}
                                        </span>
                                      ) : null}
                                      <span className="text-[13.5px] font-semibold text-foreground">
                                        {`${Math.round(tier.remainingPct)}%`}
                                      </span>
                                    </div>
                                  </div>
                                ))}
                                {hiddenTierCount > 0 ? (
                                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                                    {(libCopy.quotaMoreTiers || "+{n} 项").replace(
                                      "{n}",
                                      String(hiddenTierCount)
                                    )}
                                  </span>
                                ) : null}
                              </div>
                            ) : m.error ? (
                              <p className="text-[13px] leading-snug text-muted-foreground">
                                {m.error}
                              </p>
                            ) : null}

                          {visibleProviders.length > 0 ? (
                            <div className="flex flex-col gap-1 pt-0.5">
                              {visibleProviders.map((p) => {
                                const isOfficial = p.sourceType === "official";
                                const statusLive = p.quotaStatus === "ok" && Boolean(p.quotaText);
                                const statusErr = p.quotaStatus === "error";
                                const pStatusText = statusLive
                                  ? p.quotaText
                                  : statusErr
                                  ? p.errorCode === "timeout"
                                    ? sessionCopy.quotaProviderProbeTimeout || "查询超时"
                                    : p.errorCode === "auth_failed" && p.httpStatus
                                    ? (sessionCopy.quotaProviderProbeAuthErr || "认证失败 ({status})").replace(
                                        "{status}",
                                        String(p.httpStatus)
                                      )
                                    : sessionCopy.quotaProviderProbeErr || "查询失败"
                                  : isOfficial
                                  ? sessionCopy.quotaSourceOfficial || "官方"
                                  : libCopy.quotaRingThirdParty || sessionCopy.quotaSourceThirdParty || "第三方";

                                return (
                                  <div
                                    key={p.id}
                                    className="flex items-center justify-between gap-2 text-[13px]"
                                  >
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="shrink-0 rounded-[2px] border border-border bg-muted/50 px-1 font-mono text-[13px] text-muted-foreground">
                                        {isOfficial
                                          ? sessionCopy.quotaSourceOfficial || "官方"
                                          : libCopy.quotaRingThirdParty || sessionCopy.quotaSourceThirdParty || "第三方"}
                                      </span>
                                      <span
                                        className="truncate text-foreground"
                                        title={p.host ? `${p.name || p.id} (${p.host})` : p.name || p.id}
                                      >
                                        {p.name || p.id}
                                      </span>
                                    </div>
                                    <span
                                      className={cn(
                                        "shrink-0 font-mono text-[13px] tabular-nums",
                                        statusLive
                                          ? "font-medium text-[#1b8a5a] dark:text-[#3fb984]"
                                          : statusErr
                                          ? "text-destructive"
                                          : "text-muted-foreground"
                                      )}
                                    >
                                      {pStatusText}
                                    </span>
                                  </div>
                                );
                              })}
                              {hiddenProviderCount > 0 ? (
                                <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                                  {(libCopy.quotaMoreTiers || "+{n} 项").replace(
                                    "{n}",
                                    String(hiddenProviderCount)
                                  )}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-2 font-mono text-[13px] text-muted-foreground tabular-nums">
                        <span>
                          {`${sessionCopy.quotaRecentSessions || "近期会话"} ${m.usage.sessionCount}`}
                        </span>
                        {m.usage.latestModel && !isPlaceholderModelName(m.usage.latestModel) ? (
                          <span className="max-w-[180px] truncate" title={m.usage.latestModel}>
                            {m.usage.latestModel}
                          </span>
                        ) : null}
                        {m.usage.totalTokensObserved > 0 ? (
                          <span>
                            {`${sessionCopy.quotaCumulative || "累计观测"} ${formatTokensCompact(
                              m.usage.totalTokensObserved
                            )}`}
                          </span>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {isSkillsPage && (
        <>
          <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[3px] px-4">
            <div className="flex min-h-11 items-center justify-between gap-3 py-2">
              <span className="text-[14px] text-foreground">{libCopy.autoInjectLabel}</span>
              <Switch
                checked={Boolean(library?.autoInjectMesh ?? true)}
                disabled={busy || !library}
                onCheckedChange={handleToggleAutoInject}
              />
            </div>
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="shrink-0 text-[14px] font-medium text-foreground">
                  {libCopy.skillsHeading}
                </span>
                <span className="shrink-0 rounded-[2px] border border-[#e0ac42]/60 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                  {(libCopy.defaultSourceBadge || "默认 · {name}").replace(
                    "{name}",
                    activeDirDisplayName || "—"
                  )}
                </span>
                <span
                  className="min-w-0 truncate font-mono text-[13.5px] text-muted-foreground select-text"
                  title={library?.activeDirectory?.path || ""}
                >
                  {library?.activeDirectory?.path || ""}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {discoveredDirs.length > 0 && (
                  <Popover open={dirPickerOpen} onOpenChange={setDirPickerOpen}>
                    <PopoverTrigger asChild>
                      <Button size="sm" variant="outline" disabled={busy} className="gap-1 font-mono">
                        <span>
                          {(libCopy.foundDirsBtn || "已发现 {n} 个").replace(
                            "{n}",
                            String(discoveredDirs.length)
                          )}
                        </span>
                        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-96 p-1.5">
                      <div className="max-h-72 divide-y divide-border overflow-y-auto">
                        {discoveredDirs.map((dirItem) => {
                          const isCurrent = dirItem.id === library?.activeDirectory?.id;
                          const dirTitle = getScopeDisplayName(dirItem);
                          return (
                            <div
                              key={dirItem.id}
                              role="button"
                              tabIndex={0}
                              onClick={() => handleLockDefaultDir(dirItem.path, dirTitle)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  handleLockDefaultDir(dirItem.path, dirTitle);
                                }
                              }}
                              className="flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-[2px] px-2.5 py-2 text-left text-[13.5px] transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            >
                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-foreground">{dirTitle}</span>
                                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                                    {libCopy.skillUnit.replace("{n}", String(dirItem.skillCount || 0))}
                                  </span>
                                </div>
                                <span className="truncate font-mono text-[13px] text-muted-foreground">
                                  {compactHomePath(dirItem.path)}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {isCurrent && (
                                  <Check
                                    size={ICON_SIZE.sm}
                                    strokeWidth={ICON_STROKE_CHECK}
                                    className={`${ICON_CLS.sm} text-[#b8821e] dark:text-[#dfb053]`}
                                  />
                                )}
                                <button
                                  type="button"
                                  title={dirItem.path}
                                  aria-label={`${libCopy.openDirBtn}: ${dirItem.path}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    api.invoke("openPath", { path: dirItem.path });
                                  }}
                                  className="hg-dir-open-btn"
                                >
                                  <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </PopoverContent>
                  </Popover>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={handleChangePrimaryDir}
                >
                  {libCopy.changeDirBtn}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={handleResetPrimaryDir}
                >
                  {libCopy.resetDirBtn}
                </Button>
              </div>
            </div>
          </div>

          {library ? (
            <section className="flex shrink-0 flex-col gap-2.5 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <span className="font-mono text-[13px] tabular-nums text-muted-foreground">
                    [ INDEX // {filteredSkills.length} ]
                  </span>
                  <h2 className="text-[16px] font-semibold tabular-nums">
                    {activeScopeRow
                      ? `${getScopeDisplayName(activeScopeRow)}（${filteredSkills.length}）`
                      : libCopy.indexHeading.replace("{n}", String(library.skills.length))}
                  </h2>
                  <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                    {(libCopy.exposedCountMeta || "已暴露 {x} / {y}")
                      .replace("{x}", String(exposedCount))
                      .replace("{y}", String(filteredSkills.length))}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || filteredSkills.length === 0 || exposedCount === filteredSkills.length}
                    onClick={() => handleToggleSkillsBatch(true)}
                  >
                    {libCopy.exposeAllBtn || "全开"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || filteredSkills.length === 0 || exposedCount === 0}
                    onClick={() => handleToggleSkillsBatch(false)}
                  >
                    {libCopy.hideAllBtn || "全关"}
                  </Button>
                  <Input
                    type="text"
                    className="h-8 w-48 text-[13.5px]"
                    placeholder={libCopy.searchSkillsPlaceholder}
                    value={skillQuery}
                    onChange={(e) => setSkillQuery(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {scopeTabs.map((tab) => {
                  const active = selectedScope === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setSelectedScope(tab.id)}
                      className={`inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-[2px] border px-2.5 py-1 font-mono text-[13px] font-medium tabular-nums transition-colors ${
                        active
                          ? "border-[#e0ac42] bg-[#e0ac42]/15 text-[#b8821e] dark:border-[#dfb053] dark:bg-[#dfb053]/15 dark:text-[#dfb053]"
                          : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                      }`}
                    >
                      {tab.isDefault && (
                        <span className="size-1.5 shrink-0 rounded-full bg-[#e0ac42] dark:bg-[#dfb053]" />
                      )}
                      <span>{tab.label}</span>
                      {tab.isDefault && (
                        <span className="text-[13px] opacity-85">
                          · {libCopy.defaultTag || "默认"}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="hg-panel divide-y divide-border rounded-[3px] px-4">
                {filteredSkills.map((skill) => {
                  const isShared = activeScopeRow && primarySkillNameSet.has(skill.name);
                  const isExposed = skill.exposed !== false;
                  const openTarget = skill.dirPath || skill.path || "";
                  return (
                    <div
                      key={skill.name}
                      className="flex min-h-11 items-center justify-between gap-3 py-2 text-[14px]"
                    >
                      <div className="flex w-[252px] min-w-0 shrink-0 items-center gap-2.5">
                        {activeScopeRow && (
                          <span className="inline-flex w-[56px] shrink-0 justify-center rounded-[2px] border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[13px] leading-tight text-muted-foreground">
                            {isShared
                              ? libCopy.skillSourceShared || "主目录"
                              : libCopy.skillSourceLocal || "独立"}
                          </span>
                        )}
                        <span
                          className={`min-w-0 flex-1 truncate font-mono text-[13.5px] font-medium ${
                            isExposed ? "text-foreground" : "text-muted-foreground/70"
                          }`}
                          title={skill.name}
                        >
                          {skill.name}
                        </span>
                      </div>
                      <span
                        className={`min-w-0 max-w-[460px] flex-1 truncate text-[13.5px] ${
                          isExposed ? "text-muted-foreground" : "text-muted-foreground/60"
                        }`}
                        title={
                          skill.displayLabel && skill.displayDescription
                            ? `${skill.displayLabel} — ${skill.displayDescription}`
                            : skill.displayDescription || ""
                        }
                      >
                        {skill.displayDescription || "—"}
                      </span>
                      <div className="flex shrink-0 items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className={`size-8 shrink-0 ${
                            skill.pinned
                              ? "bg-[#e0ac42]/12 text-[#b8821e] hover:bg-[#e0ac42]/20 hover:text-[#b8821e] dark:bg-[#dfb053]/15 dark:text-[#dfb053] dark:hover:bg-[#dfb053]/25"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                          disabled={busy}
                          title={skill.pinned ? libCopy.unpinSkillAria : libCopy.pinSkillAria}
                          aria-label={skill.pinned ? libCopy.unpinSkillAria : libCopy.pinSkillAria}
                          aria-pressed={Boolean(skill.pinned)}
                          onClick={() => handleToggleSkillPinned(skill, !skill.pinned)}
                        >
                          <Pin size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
                          disabled={!openTarget}
                          title={openTarget}
                          aria-label={libCopy.openSkillDirAria || libCopy.openDirBtn}
                          onClick={() =>
                            api.invoke(
                              "openPath",
                              skill.dirPath
                                ? { path: skill.dirPath }
                                : { path: skill.path, reveal: true }
                            )
                          }
                        >
                          <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        </Button>
                        <Switch
                          className="before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-['']"
                          checked={isExposed}
                          disabled={busy}
                          aria-label={skill.name}
                          onCheckedChange={(checked) => handleToggleSkillExposed(skill, checked)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : isInitialLoading ? (
            <section className="flex shrink-0 flex-col gap-2.5 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
                <div className="flex items-baseline gap-2.5">
                  <span className="font-mono text-[13px] text-muted-foreground">
                    [ INDEX // -- ]
                  </span>
                  <span className="font-mono text-[13.5px] text-muted-foreground">
                    {libCopy.loadingList || "正在加载..."}
                  </span>
                </div>
              </div>
              <div className="hg-panel divide-y divide-border rounded-[3px] px-4">
                {[0, 1, 2, 3, 4].map((idx) => (
                  <div
                    key={`skill-skel-${idx}`}
                    className="flex min-h-11 items-center justify-between gap-3 py-2"
                  >
                    <div className="h-4 w-44 animate-pulse rounded-[2px] bg-muted/40" />
                    <div className="h-4 flex-1 max-w-[360px] animate-pulse rounded-[2px] bg-muted/30" />
                    <div className="flex shrink-0 items-center gap-2">
                      <div className="h-6 w-6 animate-pulse rounded-[2px] bg-muted/30" />
                      <div className="h-5 w-9 animate-pulse rounded-[2px] bg-muted/35" />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}

      {isPacksPage && (
        <section className="flex shrink-0 flex-col gap-2">
          <div className="hg-panel divide-y divide-border rounded-[3px] px-4">
            {isInitialLoading && (
              <>
                {[0, 1].map((idx) => (
                  <div
                    key={`pack-skel-${idx}`}
                    className="flex min-h-12 items-center justify-between gap-4 py-2.5"
                  >
                    <div className="flex flex-1 flex-col gap-1.5">
                      <div className="h-4 w-48 animate-pulse rounded-[2px] bg-muted/40" />
                      <div className="h-3.5 w-80 max-w-full animate-pulse rounded-[2px] bg-muted/30" />
                    </div>
                    <div className="h-5 w-9 animate-pulse rounded-[2px] bg-muted/35" />
                  </div>
                ))}
                <div className="py-2 font-mono text-[13px] text-muted-foreground">
                  {libCopy.loadingList || "正在加载..."}
                </div>
              </>
            )}
            {skillPacks.map((pack) => {
              const localPack =
                (uiLocale &&
                  (pack.i18n?.[uiLocale] ||
                    (uiLocale === "zh-Hant" ? pack.i18n?.zh : pack.i18n?.en))) ||
                pack;
              return (
                <div
                  key={pack.id}
                  className="flex min-h-12 items-center justify-between gap-4 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-medium text-foreground">
                        {localPack.title}
                      </span>
                      <span className="rounded-[2px] border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                        {pack.skillName}
                      </span>
                      {pack.platformBadge && (
                        <span className="rounded-[2px] border border-[#e0ac42]/50 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/45 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                          {pack.platformBadge}
                        </span>
                      )}
                    </div>
                    <span
                      className="line-clamp-2 text-[13px] leading-snug text-muted-foreground"
                      title={localPack.summary}
                    >
                      {localPack.summary}
                    </span>
                  </div>
                  <Switch
                    checked={Boolean(pack.installed)}
                    disabled={busy}
                    onCheckedChange={(checked) => handleToggleSkillPack(pack, checked)}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}
    </section>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [view, setView] = useState("connect");
  const [advancedNavOpen, setAdvancedNavOpen] = useState(false);
  const [skillScopeJump, setSkillScopeJump] = useState("");
  const [isDark, setIsDark] = useState(false);
  const [guideText, setGuideText] = useState("");
  const [guidePreview, setGuidePreview] = useState({ instructions: "", length: 0, guideSources: null });
  const [guidePreviewOpen, setGuidePreviewOpen] = useState(false);
  const [guideManualOpen, setGuideManualOpen] = useState(false);
  const [guideSourcePickerOpen, setGuideSourcePickerOpen] = useState(false);
  const [guideShowMissing, setGuideShowMissing] = useState(false);
  const guideMissingSectionRef = useRef(null);
  const guideManualCardRef = useRef(null);
  const guidePreviewCardRef = useRef(null);
  const [deviceNameDraft, setDeviceNameDraft] = useState("");
  const [cfHostDraft, setCfHostDraft] = useState("");
  const [cfPrefixDraft, setCfPrefixDraft] = useState("");
  const [secretDraft, setSecretDraft] = useState("");
  const [frpTesting, setFrpTesting] = useState(false);
  const frpFromSettings = (s = {}) => ({
    frpServerAddr: s.frpServerAddr || "",
    frpServerPort: String(s.frpServerPort || 7000),
    frpAuthToken: s.frpAuthToken || "",
    frpProxyType: s.frpProxyType || "http",
    frpRemotePort: s.frpRemotePort || "",
    frpCustomDomain: s.frpCustomDomain || "",
    frpSubdomain: s.frpSubdomain || "",
    frpPublicUrl: s.frpPublicUrl || "",
  });
  const [frpDraft, setFrpDraft] = useState(() => frpFromSettings());
  const lastSyncedFrpRef = useRef(frpFromSettings());
  const syncFrpDraftFromSettings = (settingsObj) => {
    if (!settingsObj) return;
    const nextFrp = frpFromSettings(settingsObj);
    const prevFrp = lastSyncedFrpRef.current;
    const keys = Object.keys(nextFrp);
    if (keys.some((k) => nextFrp[k] !== prevFrp[k])) {
      setFrpDraft((draft) => {
        const merged = { ...draft };
        for (const k of keys) {
          if (nextFrp[k] !== prevFrp[k]) {
            merged[k] = nextFrp[k];
          }
        }
        return merged;
      });
      lastSyncedFrpRef.current = nextFrp;
    }
  };
  const [showFrpToken, setShowFrpToken] = useState(false);
  const [tsHostnameDraft, setTsHostnameDraft] = useState("");
  const [tsAuthKeyDraft, setTsAuthKeyDraft] = useState("");
  const [showTsAuthKey, setShowTsAuthKey] = useState(false);
  const [tsAdvancedOpen, setTsAdvancedOpen] = useState(false);
  const [tsDownloadModalOpen, setTsDownloadModalOpen] = useState(false);
  const [tsDownloadError, setTsDownloadError] = useState("");
  const tsAutoConnectRef = useRef(false);
  const lastSyncedTsRef = useRef({ tailscaleHostname: "", tailscaleAuthKey: "" });
  const syncTsDraftsFromSettings = (settingsObj) => {
    if (!settingsObj) return;
    const nextHost = String(settingsObj.tailscaleHostname || "");
    const nextKey = String(settingsObj.tailscaleAuthKey || "");
    const prev = lastSyncedTsRef.current;
    if (nextHost !== prev.tailscaleHostname) {
      setTsHostnameDraft(nextHost);
    }
    if (nextKey !== prev.tailscaleAuthKey) {
      setTsAuthKeyDraft(nextKey);
    }
    lastSyncedTsRef.current = { tailscaleHostname: nextHost, tailscaleAuthKey: nextKey };
  };
  const [cfAuthorizing, setCfAuthorizing] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [copiedUiFlag, setCopiedUiFlag] = useState(false);
  const [copiedInfoFlag, setCopiedInfoFlag] = useState(false);
  const [showUrlSecret, setShowUrlSecret] = useState(false);
  const [showKeyInput, setShowKeyInput] = useState(false);

  useEffect(() => {
    setShowUrlSecret(false);
    setShowKeyInput(false);
    setShowFrpToken(false);
    setShowTsAuthKey(false);
  }, [view]);

  useEffect(() => {
    if (!showUrlSecret && !showKeyInput && !showFrpToken && !showTsAuthKey) return;
    const hideAll = () => {
      setShowUrlSecret(false);
      setShowKeyInput(false);
      setShowFrpToken(false);
      setShowTsAuthKey(false);
    };
    const onPointerDown = (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (showUrlSecret && !target?.closest('[data-secret-scope="url"]')) {
        setShowUrlSecret(false);
      }
      if (showKeyInput && !target?.closest('[data-secret-scope="key"]')) {
        setShowKeyInput(false);
      }
      if (showFrpToken && !target?.closest('[data-secret-scope="frp"]')) {
        setShowFrpToken(false);
      }
      if (showTsAuthKey && !target?.closest('[data-secret-scope="ts"]')) {
        setShowTsAuthKey(false);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") hideAll();
    };
    window.addEventListener("blur", hideAll);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("blur", hideAll);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [showUrlSecret, showKeyInput, showFrpToken, showTsAuthKey]);
  const [providerOpen, setProviderOpen] = useState(false);
  const [tempShelfPage, setTempShelfPage] = useState(0);
  const [fixedShelfPage, setFixedShelfPage] = useState(0);
  const [manualCommunityOpen, setManualCommunityOpen] = useState(false);
  const [manualGuideOpen, setManualGuideOpen] = useState(false);
  const [autoGuideClosedSession, setAutoGuideClosedSession] = useState(false);
  const [sessionOnboardingAcked, setSessionOnboardingAcked] = useState(false);
  const [copySecurityOpen, setCopySecurityOpen] = useState(false);
  const [sessionCopyAcked, setSessionCopyAcked] = useState(false);
  const [peerModalOpen, setPeerModalOpen] = useState(false);
  const [peerTelemetryOpen, setPeerTelemetryOpen] = useState(false);
  const [peerTriggerRect, setPeerTriggerRect] = useState(null);
  const peerTriggerRef = useRef(null);
  const peerTelemetryCloseTimerRef = useRef(null);
  const [groupMeshModalOpen, setGroupMeshModalOpen] = useState(false);
  const [groupMeshTab, setGroupMeshTab] = useState("ask");
  const [peersState, setPeersState] = useState({
    ok: true,
    self: null,
    isTemporaryTunnel: false,
    tunnelKind: "temporary",
    peers: [],
    discovery: { active: false, nearby: [], pendingRequests: [] },
  });
  const handleClosePeerModal = useCallback(() => setPeerModalOpen(false), []);
  const refreshPeersState = useCallback(async () => {
    if (!api) return null;
    try {
      const res = await api.invoke("getPeersState");
      if (res && typeof res === "object") {
        setPeersState((prev) => ({
          ...prev,
          ...res,
          peers: Array.isArray(res.peers) ? res.peers : Array.isArray(res.devices) ? res.devices : prev.peers,
          discovery: res.discovery || prev.discovery,
        }));
      }
      return res;
    } catch {
      return null;
    }
  }, []);
  const handlePingPeer = useCallback(
    async (deviceId) => {
      if (!api || !deviceId) return null;
      try {
        const res = await api.invoke("pingPeer", { deviceId });
        await refreshPeersState();
        return res;
      } catch {
        return null;
      }
    },
    [refreshPeersState]
  );
  const openPeerTelemetry = useCallback(() => {
    if (peerTelemetryCloseTimerRef.current) {
      clearTimeout(peerTelemetryCloseTimerRef.current);
      peerTelemetryCloseTimerRef.current = null;
    }
    const el = peerTriggerRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      setPeerTriggerRect({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    }
    setPeerTelemetryOpen(true);
    void refreshPeersState();
  }, [refreshPeersState]);
  const scheduleClosePeerTelemetry = useCallback(() => {
    if (peerTelemetryCloseTimerRef.current) {
      clearTimeout(peerTelemetryCloseTimerRef.current);
    }
    peerTelemetryCloseTimerRef.current = setTimeout(() => {
      peerTelemetryCloseTimerRef.current = null;
      setPeerTelemetryOpen(false);
    }, 140);
  }, []);
  useEffect(() => {
    if (peerModalOpen) setPeerTelemetryOpen(false);
  }, [peerModalOpen]);
  useEffect(() => {
    return () => {
      if (peerTelemetryCloseTimerRef.current) clearTimeout(peerTelemetryCloseTimerRef.current);
    };
  }, []);
  const [protocolJoinState, setProtocolJoinState] = useState(null);
  const [communityQrTab, setCommunityQrTab] = useState("wechat");
  const [wechatQrSourceIdx, setWechatQrSourceIdx] = useState(0);
  const [wechatGroupVersion, setWechatGroupVersion] = useState(() => new Date().toISOString().slice(0, 10));
  const [wechatGroupExpired, setWechatGroupExpired] = useState(false);
  const [remoteQrOpen, setRemoteQrOpen] = useState(false);
  const [remoteEndpointKey, setRemoteEndpointKey] = useState("public");
  const [copiedEndpointKey, setCopiedEndpointKey] = useState("");
  const [agentsOnly, setAgentsOnly] = useState(false);

  const [restartingApp, setRestartingApp] = useState(false);
  const [cancellingDownload, setCancellingDownload] = useState(false);
  const [retryingUpdateDownload, setRetryingUpdateDownload] = useState(false);
  const [cleaningCache, setCleaningCache] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetClearGuide, setResetClearGuide] = useState(false);
  const [resettingFactory, setResettingFactory] = useState(false);
  const [uninstallConfirmOpen, setUninstallConfirmOpen] = useState(false);
  const [uninstallPurgeAll, setUninstallPurgeAll] = useState(false);
  const [uninstallingApp, setUninstallingApp] = useState(false);

  const [logSource, setLogSource] = useState("audit");
  const [logRecords, setLogRecords] = useState([]);
  const [logMeta, setLogMeta] = useState({ totalCount: 0, truncated: false, omittedCount: 0 });
  const [logLoading, setLogLoading] = useState(false);
  const [logKeyword, setLogKeyword] = useState("");
  const [logNewestFirst, setLogNewestFirst] = useState(true);
  const [followTail, setFollowTail] = useState(true);
  const logBodyRef = useRef(null);
  const logScrollHeightRef = useRef(0);
  const followTailRef = useRef(true);
  const logNewestFirstRef = useRef(true);
  const logSourceRef = useRef(logSource);
  const logReqSeqRef = useRef(0);
  followTailRef.current = followTail;
  logNewestFirstRef.current = logNewestFirst;
  logSourceRef.current = logSource;

  const attachLogBodyRef = useCallback((node) => {
    logBodyRef.current = node;
    if (!node) return;
    if (followTailRef.current) {
      node.scrollTop = logNewestFirstRef.current ? 0 : node.scrollHeight;
    }
    logScrollHeightRef.current = node.scrollHeight;
  }, []);

  const [toasts, setToasts] = useState([]);
  const [applyingCutoverVer, setApplyingCutoverVer] = useState("");
  const lastPhaseRef = useRef("idle");
  const arrivedToastShownRef = useRef("");
  const stageRef = useRef(null);
  const crosshairXRef = useRef(null);
  const crosshairYRef = useRef(null);
  const coreFrameRef = useRef(null);
  const connectPanelRef = useRef(null);
  const gimbalRef = useRef(null);
  const caliperRef = useRef(null);
  const vernierRef = useRef(null);
  const discShellRef = useRef(null);
  const dividerRef = useRef(null);
  const coordRef = useRef(null);
  const signalRingRef = useRef(null);
  const perfPausedRef = useRef(false);
  const perfLiteRef = useRef(false);
  const viewRef = useRef(view);
  const applyPauseRef = useRef(null);
  viewRef.current = view;
  const lastSignalKickRef = useRef(0);
  const [recentSignal, setRecentSignal] = useState(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const recentSignalTimerRef = useRef(null);

  const hasState = Boolean(state);
  const liteEffective = Boolean(
    state?.performance?.liteEffective ?? (state?.settings?.liteUiMode === "on")
  );
  perfLiteRef.current = liteEffective;

  useEffect(() => {
    document.documentElement.classList.toggle("perf-lite", liteEffective);
    if (liteEffective && coordRef.current) {
      coordRef.current.textContent = "LITE // MCP.LOCAL";
    } else if (!liteEffective && coordRef.current && coordRef.current.textContent === "LITE // MCP.LOCAL") {
      coordRef.current.textContent = "X:000 Y:000 // MCP.LOCAL";
    }
  }, [liteEffective]);

  useEffect(() => {
    let winFocused =
      typeof document !== "undefined" && typeof document.hasFocus === "function"
        ? document.hasFocus()
        : true;
    let winVisible = typeof document !== "undefined" ? !document.hidden : true;
    let winDragging = false;
    let lastPaused = null;
    let lastUnfocused = null;
    let lastVisible = null;

    const applyPause = () => {
      const visible = winVisible && !document.hidden;
      const isConnect = viewRef.current === "connect";
      const unfocused = visible && !winFocused && !winDragging && isConnect;
      const paused = !visible || winDragging || (!winFocused && !isConnect);
      perfPausedRef.current = paused || unfocused;
      document.documentElement.classList.toggle("perf-paused", paused);
      document.documentElement.classList.toggle("perf-unfocused", unfocused);
      document.documentElement.classList.toggle("perf-hidden", !visible);
      if (paused !== lastPaused || unfocused !== lastUnfocused || visible !== lastVisible) {
        lastPaused = paused;
        lastUnfocused = unfocused;
        lastVisible = visible;
        window.dispatchEvent(
          new CustomEvent("localmcp:perf-pause", {
            detail: { paused, unfocused, visible, focused: winFocused, dragging: winDragging, isConnect },
          })
        );
      }
    };
    applyPauseRef.current = applyPause;

    const onFocus = () => {
      winFocused = true;
      applyPause();
    };
    const onBlur = () => {
      winFocused = false;
      winDragging = false;
      applyPause();
    };
    const onVisibility = () => {
      winVisible = !document.hidden;
      if (document.hidden) winDragging = false;
      applyPause();
    };
    const offActivity = api?.onWindowActivity?.((act) => {
      if (!act || typeof act !== "object") return;
      if (typeof act.focused === "boolean") winFocused = act.focused;
      if (typeof act.visible === "boolean") winVisible = act.visible;
      if (typeof act.dragging === "boolean") winDragging = act.dragging;
      if (typeof act.maximized === "boolean") setIsMaximized(act.maximized);
      applyPause();
    });

    applyPause();
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      applyPauseRef.current = null;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      offActivity?.();
    };
  }, []);

  useEffect(() => {
    applyPauseRef.current?.();
  }, [view]);

  useEffect(() => {
    const el = stageRef.current;
    const resetStageMotion = () => {
      coreFrameRef.current?.classList.remove("is-dial-hovered");
      if (crosshairXRef.current) {
        crosshairXRef.current.style.opacity = "";
        crosshairXRef.current.style.transform = "";
      }
      if (crosshairYRef.current) {
        crosshairYRef.current.style.opacity = "";
        crosshairYRef.current.style.transform = "";
      }
      if (gimbalRef.current) {
        gimbalRef.current.style.transform = "";
      }
      if (caliperRef.current) {
        caliperRef.current.style.transform = "";
      }
      if (discShellRef.current) {
        discShellRef.current.style.transform = "";
      }
      if (dividerRef.current) {
        dividerRef.current.style.transform = "";
      }
    };

    if (!el || view !== "connect" || liteEffective) {
      resetStageMotion();
      return undefined;
    }

    let rect = el.getBoundingClientRect();
    let coreCenterX = 0;
    let coreCenterY = 0;
    let coreRadius = 0;
    let discRadius = 0;
    let hasCoreCenter = false;

    let rafId = 0;
    let lastFrameTs = 0;
    let lastCoordMs = 0;

    let pointerInside = false;
    let pointerBlocked = false;
    let pendingClientX = 0;
    let pendingClientY = 0;
    let targetX = 0;
    let targetY = 0;
    let curX = 0;
    let curY = 0;

    let curDeg = -45;
    let targetDeg = -45;
    let orbitSpeed = 0;
    let orbitIntervalMs = 0;
    let lastOrbitDrawMs = 0;
    const reducedMotionMq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let isHardPaused = document.documentElement.classList.contains("perf-paused") || document.hidden;
    let isUnfocusedOrbit = document.documentElement.classList.contains("perf-unfocused") && !isHardPaused;
    if (isUnfocusedOrbit) {
      orbitSpeed = 18;
      orbitIntervalMs = 30;
    }

    let frameHovered = false;
    let discHovered = false;
    let curFrameHover = 0;
    let curDiscHover = 0;
    let targetTrack = 0;
    let curTrack = 0;
    let targetPress = 0;
    let curPress = 0;

    const shortestAngleDelta = (nextDeg, prevDeg) => {
      let diff = (nextDeg - prevDeg) % 360;
      if (diff > 180) diff -= 360;
      if (diff <= -180) diff += 360;
      return diff;
    };

    const syncRect = () => {
      rect = el.getBoundingClientRect();
      const coreEl = coreFrameRef.current;
      if (coreEl) {
        const cRect = coreEl.getBoundingClientRect();
        if (cRect.width > 0) {
          coreCenterX = cRect.left + cRect.width / 2;
          coreCenterY = cRect.top + cRect.height / 2;
          coreRadius = cRect.width / 2;
          const discEl = discShellRef.current;
          discRadius = discEl && discEl.offsetWidth > 0 ? discEl.offsetWidth / 2 : coreRadius * 0.679;
          hasCoreCenter = true;
        }
      }
    };
    syncRect();
    const ro = new ResizeObserver(syncRect);
    ro.observe(el);
    if (coreFrameRef.current) ro.observe(coreFrameRef.current);

    const applyVisuals = () => {
      if (crosshairXRef.current) {
        crosshairXRef.current.style.transform = `translate(0,${curY.toFixed(1)}px)`;
        crosshairXRef.current.style.opacity = curTrack.toFixed(3);
      }
      if (crosshairYRef.current) {
        crosshairYRef.current.style.transform = `translate(${curX.toFixed(1)}px,0)`;
        crosshairYRef.current.style.opacity = curTrack.toFixed(3);
      }
      if (gimbalRef.current) {
        gimbalRef.current.style.transform = `rotate(${curDeg.toFixed(2)}deg)`;
      }
      if (caliperRef.current) {
        if (curFrameHover === 0 && curPress === 0) {
          caliperRef.current.style.transform = "";
        } else {
          const cScale = 1 + 0.045 * curFrameHover - 0.08 * curPress;
          const cRot = 12 * curFrameHover - 12 * curPress;
          caliperRef.current.style.transform = `scale(${cScale.toFixed(4)}) rotate(${cRot.toFixed(2)}deg)`;
        }
      }
      if (discShellRef.current) {
        if (curDiscHover === 0 && curPress === 0) {
          discShellRef.current.style.transform = "";
        } else {
          const dScale = 1 + 0.016 * curDiscHover - 0.056 * curPress;
          discShellRef.current.style.transform = `scale(${dScale.toFixed(4)})`;
        }
      }
      if (dividerRef.current) {
        if (curFrameHover === 0) {
          dividerRef.current.style.transform = "";
        } else {
          const divScaleX = 1 + 0.5833 * curFrameHover;
          dividerRef.current.style.transform = `scaleX(${divScaleX.toFixed(4)})`;
        }
      }
    };

    const step = (now) => {
      rafId = 0;
      if (isHardPaused || perfLiteRef.current) {
        lastFrameTs = 0;
        return;
      }

      const orbitWanted = isUnfocusedOrbit && !reducedMotionMq?.matches;
      if (orbitWanted) {
        const rawDt = lastFrameTs > 0 ? Math.min(0.15, Math.max(0.001, (now - lastFrameTs) / 1000)) : 1 / 60;
        orbitIntervalMs += (100 - orbitIntervalMs) * (1 - Math.exp(-2.1 * rawDt));
        if (lastOrbitDrawMs > 0 && now - lastOrbitDrawMs < orbitIntervalMs) {
          lastFrameTs = now;
          rafId = requestAnimationFrame(step);
          return;
        }
        const orbitDt = lastOrbitDrawMs > 0 ? Math.min(0.15, Math.max(0.001, (now - lastOrbitDrawMs) / 1000)) : rawDt;
        lastOrbitDrawMs = now;
        lastFrameTs = now;
        orbitSpeed += (18 - orbitSpeed) * (1 - Math.exp(-3.0 * orbitDt));
        curDeg += orbitSpeed * orbitDt;
        targetDeg = curDeg;
        if (gimbalRef.current) {
          gimbalRef.current.style.transform = `rotate(${curDeg.toFixed(2)}deg)`;
        }
        rafId = requestAnimationFrame(step);
        return;
      }

      const dt = lastFrameTs > 0 ? Math.min(0.05, Math.max(0.001, (now - lastFrameTs) / 1000)) : 1 / 60;
      lastFrameTs = now;
      orbitIntervalMs = 0;
      lastOrbitDrawMs = 0;

      if (orbitSpeed > 0.05) {
        orbitSpeed *= Math.exp(-8.5 * dt);
        if (!pointerInside) {
          curDeg += orbitSpeed * dt;
          targetDeg = curDeg;
        }
        if (orbitSpeed <= 0.05) orbitSpeed = 0;
      }

      const alphaPos = 1 - Math.exp(-28 * dt);
      const alphaAngle = 1 - Math.exp(-16 * dt);
      const alphaHover = 1 - Math.exp(-14 * dt);
      const alphaTrack = 1 - Math.exp(-18 * dt);
      const alphaPress = 1 - Math.exp(-26 * dt);

      curX += (targetX - curX) * alphaPos;
      curY += (targetY - curY) * alphaPos;
      curDeg += (targetDeg - curDeg) * alphaAngle;
      const targetFrame = frameHovered ? 1 : 0;
      const targetDisc = discHovered ? 1 : 0;
      curFrameHover += (targetFrame - curFrameHover) * alphaHover;
      curDiscHover += (targetDisc - curDiscHover) * alphaHover;
      curTrack += (targetTrack - curTrack) * alphaTrack;
      curPress += (targetPress - curPress) * alphaPress;

      const settled =
        orbitSpeed === 0 &&
        Math.abs(targetX - curX) < 0.05 &&
        Math.abs(targetY - curY) < 0.05 &&
        Math.abs(targetDeg - curDeg) < 0.02 &&
        Math.abs(targetFrame - curFrameHover) < 0.002 &&
        Math.abs(targetDisc - curDiscHover) < 0.002 &&
        Math.abs(targetTrack - curTrack) < 0.003 &&
        Math.abs(targetPress - curPress) < 0.003;

      if (settled) {
        curX = targetX;
        curY = targetY;
        curDeg = targetDeg;
        curFrameHover = targetFrame;
        curDiscHover = targetDisc;
        curTrack = targetTrack;
        curPress = targetPress;
        lastFrameTs = 0;
      }

      applyVisuals();

      if (coordRef.current && pointerInside && now - lastCoordMs >= 120) {
        lastCoordMs = now;
        coordRef.current.textContent = `X:${String(Math.round(targetX)).padStart(3, "0")} Y:${String(Math.round(targetY)).padStart(3, "0")} // MCP.LOCAL`;
      }

      if (!settled) {
        rafId = requestAnimationFrame(step);
      }
    };

    const ensureLoop = () => {
      if (!rafId && !isHardPaused && !perfLiteRef.current) {
        rafId = requestAnimationFrame(step);
      }
    };

    const updateRadialHover = () => {
      if (!pointerInside || pointerBlocked || !hasCoreCenter || coreRadius <= 0) {
        if (frameHovered) {
          frameHovered = false;
          coreFrameRef.current?.classList.remove("is-dial-hovered");
        }
        discHovered = false;
        return;
      }
      const dx = pendingClientX - coreCenterX;
      const dy = pendingClientY - coreCenterY;
      const dist = Math.hypot(dx, dy);

      const frameEnterR = coreRadius * 0.96;
      const frameExitR = coreRadius * 1.03;
      if (!frameHovered && dist <= frameEnterR) {
        frameHovered = true;
        coreFrameRef.current?.classList.add("is-dial-hovered");
      } else if (frameHovered && dist > frameExitR) {
        frameHovered = false;
        coreFrameRef.current?.classList.remove("is-dial-hovered");
      }

      const discEnterR = Math.max(12, discRadius - 2);
      const discExitR = discRadius + 3;
      if (!discHovered && dist <= discEnterR) {
        discHovered = true;
      } else if (discHovered && dist > discExitR) {
        discHovered = false;
      }

      if (dist >= 8) {
        const rawDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
        targetDeg = curDeg + shortestAngleDelta(rawDeg, curDeg);
      }
    };

    const onMove = (e) => {
      if (perfPausedRef.current || perfLiteRef.current) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      pointerBlocked = Boolean(
        targetEl?.closest('[role="dialog"], [data-radix-popper-content-wrapper]')
      );
      pendingClientX = e.clientX;
      pendingClientY = e.clientY;
      const nextX = Math.max(0, Math.round(e.clientX - rect.left));
      const nextY = Math.max(0, Math.round(e.clientY - rect.top));

      if (!pointerInside && curTrack < 0.02) {
        curX = nextX;
        curY = nextY;
      }
      pointerInside = true;
      targetX = nextX;
      targetY = nextY;
      targetTrack = pointerBlocked ? 0 : 1;
      updateRadialHover();
      ensureLoop();
    };

    const onLeave = () => {
      pointerInside = false;
      pointerBlocked = false;
      targetTrack = 0;
      targetPress = 0;
      updateRadialHover();
      ensureLoop();
    };

    const onPointerDown = (e) => {
      if (e.button !== 0 || perfPausedRef.current || perfLiteRef.current) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (targetEl?.closest(".hg-core-disc")) {
        targetPress = 1;
        ensureLoop();
      }
    };

    const onPointerUp = () => {
      if (targetPress !== 0) {
        targetPress = 0;
        ensureLoop();
      }
    };

    const onPerfPause = (e) => {
      const nextPaused = Boolean(e?.detail?.paused);
      const nextUnfocused = Boolean(e?.detail?.unfocused) && !nextPaused;
      const enteringOrbit = nextUnfocused && !isUnfocusedOrbit;
      isHardPaused = nextPaused;
      isUnfocusedOrbit = nextUnfocused;
      if (isHardPaused || isUnfocusedOrbit) {
        pointerInside = false;
        frameHovered = false;
        discHovered = false;
        targetTrack = 0;
        targetPress = 0;
        curTrack = 0;
        curFrameHover = 0;
        curDiscHover = 0;
        curPress = 0;
        coreFrameRef.current?.classList.remove("is-dial-hovered");
        applyVisuals();
      }
      if (isHardPaused) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        lastFrameTs = 0;
        lastOrbitDrawMs = 0;
        orbitSpeed = 0;
        orbitIntervalMs = 0;
      } else if (isUnfocusedOrbit) {
        if (enteringOrbit) {
          lastFrameTs = 0;
          lastOrbitDrawMs = 0;
          orbitIntervalMs = 0;
          targetDeg = curDeg;
        }
        ensureLoop();
      } else if (orbitSpeed > 0) {
        ensureLoop();
      }
    };

    if (isUnfocusedOrbit && !reducedMotionMq?.matches) {
      ensureLoop();
    }

    el.addEventListener("mousemove", onMove, { passive: true });
    el.addEventListener("mouseleave", onLeave, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerUp, { passive: true });
    window.addEventListener("blur", onLeave);
    window.addEventListener("localmcp:perf-pause", onPerfPause);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      el.removeEventListener("mousemove", onMove);
      el.removeEventListener("mouseleave", onLeave);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onLeave);
      window.removeEventListener("localmcp:perf-pause", onPerfPause);
      resetStageMotion();
    };
  }, [hasState, view, liteEffective]);

  const toastTimersRef = useRef(new Map());
  const pushToastRef = useRef(null);

  const clearToastTimers = (id) => {
    const entry = toastTimersRef.current.get(id);
    if (!entry) return;
    if (entry.autoTimer) clearTimeout(entry.autoTimer);
    if (entry.exitTimer) clearTimeout(entry.exitTimer);
    toastTimersRef.current.delete(id);
  };

  const dismissToast = useCallback((id) => {
    if (!id) return;
    const prevTimers = toastTimersRef.current.get(id);
    if (prevTimers?.autoTimer) {
      clearTimeout(prevTimers.autoTimer);
      prevTimers.autoTimer = null;
    }
    setToasts((prev) => {
      const { queue, changed } = markToastLeaving(prev, id);
      return changed ? queue : prev;
    });
    if (prevTimers?.exitTimer) return;
    const exitTimer = setTimeout(() => {
      clearToastTimers(id);
      setToasts((prev) => removeToastItem(prev, id));
    }, TOAST_EXIT_ANIM_MS);
    toastTimersRef.current.set(id, { autoTimer: null, exitTimer });
  }, []);

  const pushToast = useCallback((message, isError = false, durationMs = null) => {
    const text = String(message || "").trim();
    if (!text) return;
    const id = `${Date.now()}-${Math.random()}`;
    const errFlag = Boolean(isError);
    const dur =
      Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
        ? Number(durationMs)
        : resolveToastDuration(errFlag);
    setToasts((prev) => {
      const { queue, evictedIds } = enqueueToastItem(
        prev,
        { id, message: text, isError: errFlag, leaving: false },
        MAX_TOAST_COUNT
      );
      for (const eid of evictedIds) {
        clearToastTimers(eid);
      }
      return queue;
    });
    const autoTimer = setTimeout(() => {
      dismissToast(id);
    }, dur);
    toastTimersRef.current.set(id, { autoTimer, exitTimer: null });
  }, [dismissToast]);

  pushToastRef.current = pushToast;

  useEffect(() => () => {
    for (const id of Array.from(toastTimersRef.current.keys())) {
      clearToastTimers(id);
    }
  }, []);

  const langPref = state?.settings?.language || "auto";
  const resolvedLang = useMemo(() => resolveUiLocale(langPref), [langPref]);
  const UI_COPY = useMemo(() => getUiCopy(langPref), [langPref]);
  const dCopy = UI_COPY.desktop;
  const [publicShareStats, setPublicShareStats] = useState({ activeCount: 0, totalBlobBytes: 0 });
  const [revokingAllShares, setRevokingAllShares] = useState(false);

  const loadPublicShareStats = useCallback(async () => {
    if (!api) return;
    try {
      const res = await api.invoke("getPublicShareStats");
      if (res?.ok) {
        setPublicShareStats({
          activeCount: Number(res.activeCount || 0),
          totalBlobBytes: Number(res.totalBlobBytes || 0),
        });
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (view === "settings") {
      void loadPublicShareStats();
    }
  }, [view, state?.phase, loadPublicShareStats]);

  useEffect(() => {
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : resolvedLang;
  }, [resolvedLang]);

  const showArrivalToastForState = (snap) => {
    const arrivedVer = String(
      snap?.updateInfo?.justUpdated?.version || snap?.justUpdated?.version || ""
    ).trim();
    if (!arrivedVer || arrivedToastShownRef.current === arrivedVer) return;
    arrivedToastShownRef.current = arrivedVer;
    const snapCopy = getUiCopy(snap?.settings?.language || langPref || "auto");
    const tpl = snapCopy?.desktop?.about?.postUpdateArrivedToast || "Updated to v{ver}";
    pushToast(tpl.replace("{ver}", arrivedVer), false, 3600);
  };

  useEffect(() => {
    if (!api) return undefined;
    let mounted = true;
    const cancelIdlePrewarms = [];
    api
      .invoke("getState")
      .then((initState) => {
        if (!mounted || !initState) return;
        setState(initState);
        lastPhaseRef.current = initState.phase;
        setDeviceNameDraft(initState.settings?.deviceName || "");
        setCfHostDraft(initState.settings?.cfAuthHostname || "");
        setCfPrefixDraft(deriveCfPrefix(initState.settings));
        setSecretDraft(initState.settings?.customSecretKey || "");
        const initFrp = frpFromSettings(initState.settings);
        lastSyncedFrpRef.current = initFrp;
        setFrpDraft(initFrp);
        syncTsDraftsFromSettings(initState.settings);
        showArrivalToastForState(initState);

        // Idle pre-warm high-frequency secondary tabs after first screen (01 Connect) stabilizes
        const initLocale = resolveUiLocale(initState.settings?.language || "auto");
        cancelIdlePrewarms.push(
          scheduleIdleTask(
            () => {
              if (!mounted) return;
              void fetchLibrarySWR(api, { force: false, autoSync: false, locale: initLocale }).catch(() => {});
            },
            { delayMs: 320, idleTimeoutMs: 1200 }
          )
        );
        cancelIdlePrewarms.push(
          scheduleIdleTask(
            () => {
              if (!mounted) return;
              void fetchQuotasSWR(api, { forceRefresh: false }).catch(() => {});
            },
            { delayMs: 850, idleTimeoutMs: 2200 }
          )
        );
        cancelIdlePrewarms.push(
          scheduleIdleTask(
            () => {
              if (!mounted) return;
              void loadLogs("audit", { silent: true });
            },
            { delayMs: 1250, idleTimeoutMs: 2600 }
          )
        );
      })
      .catch(() => {});

    api
      .invoke("getGuide")
      .then((guideResp) => {
        if (!mounted || !guideResp) return;
        setGuideText(guideResp.content || "");
        if (guideResp.preview) {
          setGuidePreview(guideResp.preview);
        }
      })
      .catch(() => {});

    const offState = api.onState((next) => {
      const prevPhase = lastPhaseRef.current;
      const becameConnected =
        prevPhase !== "connected" && next.phase === "connected";
      lastPhaseRef.current = next.phase;
      setState(next);
      syncFrpDraftFromSettings(next?.settings);
      syncTsDraftsFromSettings(next?.settings);
      if (next.phase !== "connected") setRemoteQrOpen(false);
      showArrivalToastForState(next);
      if (becameConnected) {
        const nextCopy = getUiCopy(next?.settings?.language || "auto");
        const isLocalConn = next?.settings?.connectionMode === "local";
        if (!isLocalConn && !next?.settings?.copySecurityAcked) {
          setCopySecurityOpen(true);
        } else {
          api
            .invoke("copyConnectorUrl")
            .then(() => pushToast(nextCopy.desktop.connect.autoCopiedToast))
            .catch(() => {});
        }
        void refreshPeersState();
      } else if (prevPhase !== "idle" && next?.phase === "idle") {
        void refreshPeersState();
      }
    });

    const offToast = api.onToast?.((payload) => {
      if (payload?.message) {
        pushToastRef.current?.(payload.message, Boolean(payload.isError), payload.durationMs);
      }
    });

    const offPeerEvent = api.onPeerEvent?.(() => {
      void refreshPeersState();
    });

    const offQuestionEvent = api.onQuestionEvent?.((ev) => {
      if (ev?.type === "question_created" && ev.question) {
        const qTitle = String(ev.question.title || "").slice(0, 60);
        pushToastRef.current?.(`@${ev.question.callerAgent || "agent"}: ${qTitle}`, false, 4500);
      }
    });

    void refreshPeersState();

    const openProtocolConfirm = ({ parsed, trigger, targetElement, clearOnConfirm }) => {
      if (!parsed || !parsed.ok) return;
      setProtocolJoinState({
        parsed,
        trigger: trigger || "paste",
        sourceElement: targetElement || null,
        clearOnConfirm: Boolean(clearOnConfirm),
        busy: false,
        error: "",
      });
    };

    const offProtocolUri = api.onProtocolUri?.((item) => {
      if (!mounted || !item?.parsed?.ok) return;
      openProtocolConfirm({
        parsed: item.parsed,
        trigger: item.source || "protocol",
        clearOnConfirm: false,
      });
    });

    api
      .invoke("consumePendingProtocolUris")
      .then((items) => {
        if (!mounted || !Array.isArray(items) || items.length === 0) return;
        const latest = items[items.length - 1];
        if (latest?.parsed?.ok) {
          openProtocolConfirm({
            parsed: latest.parsed,
            trigger: latest.source || "cold-start",
            clearOnConfirm: false,
          });
        }
      })
      .catch(() => {});

    const protocolInterceptor = installProtocolPasteInterceptor({
      root: document,
      win: window,
      showConfirmPrompt: openProtocolConfirm,
    });

    return () => {
      mounted = false;
      for (const cancel of cancelIdlePrewarms) cancel?.();
      offState?.();
      offToast?.();
      offPeerEvent?.();
      offQuestionEvent?.();
      offProtocolUri?.();
      protocolInterceptor?.dispose?.();
    };
  }, [refreshPeersState]);

  useEffect(() => {
    if (!api) return undefined;
    const formatAuditEventRecord = (obj) => {
      const redact = (text) =>
        String(text || "").replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]");
      const isError =
        obj?.ok === false ||
        obj?.status === "error" ||
        (typeof obj?.exitCode === "number" && obj.exitCode !== 0);
      const parts = [];
      if (isError) parts.push("调用失败");
      if (typeof obj?.durationMs === "number") parts.push(`${obj.durationMs}ms`);
      if (obj?.authKind) {
        parts.push(
          obj.authKind === "secret-key"
            ? "密钥鉴权"
            : obj.authKind === "oauth"
            ? "OAuth"
            : String(obj.authKind)
        );
      }
      if (obj?.caller) parts.push(String(obj.caller));
      if (obj?.path) parts.push(obj.path);
      if (Array.isArray(obj?.command)) parts.push(obj.command.join(" "));
      if (obj?.target && parts.length === 0) parts.push(obj.target);
      if (obj?.x !== undefined && obj?.y !== undefined) parts.push(`(${obj.x}, ${obj.y})`);
      if (Array.isArray(obj?.keys)) parts.push(obj.keys.join("+"));
      const toolName = obj?.tool || obj?.name || "call";
      let raw = "";
      try {
        raw = redact(JSON.stringify(obj || {}));
      } catch {
        raw = redact(String(toolName));
      }
      const time = obj?.time || new Date().toISOString();
      return {
        id: `${time}|${raw}#live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time,
        level: isError ? "error" : "info",
        tool: toolName,
        message: parts.length > 0 ? `[${toolName}]  ${parts.join(" · ")}` : `[${toolName}]`,
        raw,
      };
    };
    const offAudit = api.onAuditEvent((entry) => {
      if (view === "logs" && logSource === "audit") {
        const nextRec = formatAuditEventRecord(entry);
        setLogRecords((prev) => {
          const merged = [...prev, nextRec];
          const trimmed = merged.length > 300 ? merged.slice(-300) : merged;
          setLogMeta((prevMeta) => {
            const nextTotal = Math.max(trimmed.length, (Number(prevMeta?.totalCount) || prev.length) + 1);
            const nextMeta = {
              totalCount: nextTotal,
              truncated: nextTotal > trimmed.length,
              omittedCount: Math.max(0, nextTotal - trimmed.length),
            };
            setCachedLogs("audit", { records: trimmed, meta: nextMeta });
            return nextMeta;
          });
          return trimmed;
        });
      }
      const toolName = String(entry?.tool || entry?.name || "mcp").trim();
      const isErr =
        entry?.ok === false ||
        entry?.status === "error" ||
        (typeof entry?.exitCode === "number" && entry.exitCode !== 0);
      const isAgent = /^(?:agent_|ui_session_)/.test(toolName);
      const isWrite =
        /^(?:write_file|edit_file|apply_patch|run_shell|run_command|run_powershell|run_applescript|desktop_act|move_mouse|mouse_click|press_keys|type_text|gui_|open_target|open_|transfer_file|expose_port|localmcp_info)/.test(
          toolName
        );
      const kind = isErr ? "error" : isAgent ? "agent" : isWrite ? "write" : "read";
      const signalColor =
        kind === "error"
          ? "#e55353"
          : kind === "agent"
          ? "#a78bfa"
          : kind === "write"
          ? "#fba648"
          : "#3fb984";
      const now = performance.now();
      if (now - lastSignalKickRef.current >= 260 && !perfLiteRef.current) {
        lastSignalKickRef.current = now;
        // Dispatch GPU optical wave through the fluted-glass backdrop even on side-monitor unfocused windows
        window.dispatchEvent(
          new CustomEvent("localmcp:optical-pulse", {
            detail: { kind, color: signalColor, tool: toolName },
          })
        );
        const frameEl = coreFrameRef.current;
        if (frameEl) {
          frameEl.style.setProperty("--hg-signal-color", signalColor);
        }
        const ringEl = signalRingRef.current;
        if (ringEl && !perfPausedRef.current) {
          ringEl.style.setProperty("--hg-signal-color", signalColor);
          ringEl.classList.remove("is-firing");
          void ringEl.offsetWidth;
          ringEl.classList.add("is-firing");
        }
      }
      setRecentSignal({ tool: toolName, kind, color: signalColor, id: Date.now() });
      if (recentSignalTimerRef.current) clearTimeout(recentSignalTimerRef.current);
      recentSignalTimerRef.current = setTimeout(() => {
        setRecentSignal(null);
      }, 2800);
    });

    const offLog = api.onLogLine((entry) => {
      if (view === "logs" && entry.source === logSource) {
        setLogRecords((prev) => {
          const next = [
            ...prev.slice(-399),
            {
              id: `${Date.now()}-${Math.random()}`,
              time: new Date().toISOString(),
              level: /\b(ERR|ERROR|FTL)\b/i.test(entry.line) ? "error" : "info",
              message: entry.line,
              raw: entry.line,
            },
          ];
          if (prev.length >= 400) {
            setLogMeta((m) => {
              const totalCount = Math.max((m.totalCount || prev.length) + 1, 401);
              return { totalCount, truncated: true, omittedCount: Math.max(0, totalCount - next.length) };
            });
          }
          return next;
        });
      }
    });

    return () => {
      offAudit?.();
      offLog?.();
    };
  }, [view, logSource]);

  useEffect(() => {
    const mode = state?.settings?.theme || "auto";
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const dark = mode === "dark" || (mode === "auto" && mq.matches);
      document.documentElement.classList.toggle("dark", dark);
      setIsDark(dark);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [state?.settings?.theme]);

  const loadLogs = async (src = logSource, { silent = false } = {}) => {
    const reqSeq = silent ? logReqSeqRef.current : ++logReqSeqRef.current;
    try {
      const res = await api.invoke("getLogs", { source: src, limit: 300 });
      const list = Array.isArray(res?.records) ? res.records : [];
      const seenCounts = new Map();
      const withStableIds = list.map((r) => {
        const sig = `${r?.time || ""}|${r?.raw || r?.message || ""}`;
        const occ = (seenCounts.get(sig) || 0) + 1;
        seenCounts.set(sig, occ);
        return { ...r, id: `${sig}#${occ}` };
      });
      const meta = {
        totalCount: Number(res?.totalCount ?? list.length) || list.length,
        truncated: Boolean(res?.truncated),
        omittedCount: Number(res?.omittedCount ?? 0) || 0,
      };
      setCachedLogs(src, { records: withStableIds, meta });
      if (!silent && reqSeq === logReqSeqRef.current && src === logSourceRef.current) {
        setLogMeta(meta);
        setLogRecords(withStableIds);
        setLogLoading(false);
      }
    } catch (err) {
      if (!silent && reqSeq === logReqSeqRef.current) {
        setLogLoading(false);
        pushToast(err.message || String(err), true);
      }
    }
  };

  useEffect(() => {
    if (view === "logs") {
      followTailRef.current = true;
      setFollowTail(true);
      const cached = getCachedLogs(logSource);
      if (cached) {
        setLogRecords(cached.records);
        setLogMeta(cached.meta);
        setLogLoading(false);
      } else {
        setLogRecords([]);
        setLogMeta({ totalCount: 0, truncated: false, omittedCount: 0 });
        setLogLoading(true);
      }
      void loadLogs(logSource);
    }
  }, [view, logSource]);

  const refreshGuidePreview = () => {
    if (!api) return;
    api
      .invoke("previewGuide", { content: guideText })
      .then((res) => {
        if (res) setGuidePreview(res);
      })
      .catch((err) => pushToast(err?.message || String(err), true));
  };

  useEffect(() => {
    if (view !== "guide" || !api) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      api
        .invoke("previewGuide", { content: guideText })
        .then((res) => {
          if (active && res) setGuidePreview(res);
        })
        .catch((err) => {
          if (active) pushToast(err?.message || String(err), true);
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    view,
    guideText,
    state?.settings?.deviceName,
    state?.allowedRoots?.length,
    state?.settings?.primarySkillDir,
    JSON.stringify(state?.settings?.disabledSkills || []),
    JSON.stringify(state?.settings?.pinnedSkills || []),
  ]);

  useEffect(() => {
    if (view !== "about" || !state) return;
    const effectivePolicy =
      state.settings.updatePolicy ||
      (state.settings.autoUpdate === false ? "notify_only" : "auto_hot_notify_restart");
    if (effectivePolicy === "disabled" || state.settings.autoUpdate === false) return;
    if (
      state.updateInfo?.checking ||
      state.updateInfo?.downloading ||
      state.updateInfo?.retrying ||
      state.updateInfo?.verifying
    ) {
      return;
    }
    const lastTs = state.updateInfo?.checkedAt ? Date.parse(state.updateInfo.checkedAt) : 0;
    if (!lastTs || Date.now() - lastTs > 60_000) {
      void api.invoke("checkUpdates", { silent: true }).catch((err) => {
        pushToast(err?.message || String(err), true);
      });
    }
  }, [view]);

  const permDefs = useMemo(
    () => getPermDefs(state?.platform || "win32", dCopy.perms, UI_COPY),
    [state?.platform, dCopy.perms, UI_COPY]
  );

  const tunnelProviders = useMemo(
    () =>
      TUNNEL_PROVIDER_IDS.map((id) => ({
        id,
        ...(dCopy.connect.providers[id] || { name: id, short: "", meta: "" }),
      })),
    [dCopy.connect.providers]
  );

  const localizedLogRecords = useMemo(
    () =>
      logSource === "audit"
        ? logRecords.map((r, i) => formatAuditEntry(r, i, dCopy.logs, UI_COPY))
        : logRecords,
    [logRecords, logSource, dCopy.logs, UI_COPY]
  );

  const filteredLogs = useMemo(() => {
    const kw = logKeyword.trim().toLowerCase();
    const records =
      logSource === "audit" && agentsOnly
        ? localizedLogRecords.filter(
            (r) =>
              r.tool?.startsWith("agent_") ||
              r.tool?.startsWith("ui_session_") ||
              /\[(?:agent_|ui_session_)/.test(r.message)
          )
        : localizedLogRecords;
    if (!kw) return records;
    return records.filter(
      (r) =>
        String(r.message || "").toLowerCase().includes(kw) ||
        String(r.tool || "").toLowerCase().includes(kw) ||
        String(r.auditMeta?.label || "").toLowerCase().includes(kw) ||
        String(r.auditMeta?.description || "").toLowerCase().includes(kw) ||
        String(r.level || "").toLowerCase().includes(kw)
    );
  }, [localizedLogRecords, logKeyword, logSource, agentsOnly]);

  const displayedLogs = useMemo(
    () => (logNewestFirst ? [...filteredLogs].reverse() : filteredLogs),
    [filteredLogs, logNewestFirst]
  );

  useLayoutEffect(() => {
    const el = logBodyRef.current;
    if (!el || view !== "logs") return;
    if (followTail) {
      el.scrollTop = logNewestFirst ? 0 : el.scrollHeight;
    } else if (logNewestFirst) {
      const delta = el.scrollHeight - logScrollHeightRef.current;
      if (delta > 0) {
        el.scrollTop += delta;
      }
    }
    logScrollHeightRef.current = el.scrollHeight;
  }, [displayedLogs, followTail, logNewestFirst, view]);

  const remoteChatUrl = useMemo(() => toRemoteChatUrl(state?.webUiUrl), [state?.webUiUrl]);
  const remoteChatUrlMasked = useMemo(
    () => toRemoteChatUrl(state?.webUiUrlMasked || state?.webUiUrl),
    [state?.webUiUrlMasked, state?.webUiUrl]
  );

  const remoteEndpoints = useMemo(() => {
    const raw = state?.webUiEndpoints;
    const isLocalMode = Boolean(state?.effectiveLocalMode ?? state?.settings?.connectionMode === "local");
    const port = Number(state?.sessionPort) || 0;
    const hashMatch = remoteChatUrl.match(/(#k=.*)$/);
    const secretHash = !isLocalMode && hashMatch ? hashMatch[1] : "";
    const maskedHash = secretHash ? "#k=••••••••" : "";
    const hasPublicFallback = Boolean(
      !isLocalMode &&
        remoteChatUrl &&
        !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(remoteChatUrl)
    );
    const localUrlFallback = port
      ? `http://127.0.0.1:${port}/remote/chat${secretHash}`
      : isLocalMode
      ? remoteChatUrl
      : "";
    const localMaskedFallback = port
      ? `http://127.0.0.1:${port}/remote/chat${maskedHash}`
      : isLocalMode
      ? remoteChatUrlMasked || remoteChatUrl
      : "";

    const pub = raw?.public
      ? {
          available: Boolean(raw.public.available && raw.public.url),
          url: toRemoteChatUrl(raw.public.url),
          maskedUrl: toRemoteChatUrl(raw.public.maskedUrl || raw.public.url),
          reason: String(raw.public.reason || ""),
        }
      : hasPublicFallback
      ? {
          available: true,
          url: remoteChatUrl,
          maskedUrl: remoteChatUrlMasked || remoteChatUrl,
          reason: "",
        }
      : { available: false, url: "", maskedUrl: "", reason: "tunnel_off" };

    const lan = raw?.lan
      ? {
          available: Boolean(raw.lan.available && raw.lan.url),
          url: toRemoteChatUrl(raw.lan.url),
          maskedUrl: toRemoteChatUrl(raw.lan.maskedUrl || raw.lan.url),
          reason: String(raw.lan.reason || "loopback_only"),
        }
      : { available: false, url: "", maskedUrl: "", reason: "loopback_only" };

    const loc = raw?.local
      ? {
          available: Boolean(raw.local.available && raw.local.url),
          url: toRemoteChatUrl(raw.local.url),
          maskedUrl: toRemoteChatUrl(raw.local.maskedUrl || raw.local.url),
          reason: String(raw.local.reason || ""),
        }
      : localUrlFallback
      ? {
          available: true,
          url: localUrlFallback,
          maskedUrl: localMaskedFallback || localUrlFallback,
          reason: "",
        }
      : { available: false, url: "", maskedUrl: "", reason: "disconnected" };

    return [
      {
        key: "public",
        label: UI_COPY.remoteModal.endpointPublic || "公网",
        ...pub,
        disabledText: UI_COPY.remoteModal.tunnelOff || "未开启公网隧道",
      },
      {
        key: "lan",
        label: UI_COPY.remoteModal.endpointLan || "局域网",
        ...lan,
        disabledText:
          lan.reason === "no_lan_ip"
            ? UI_COPY.remoteModal.lanUnavailable || "未检测到局域网"
            : UI_COPY.remoteModal.lanLoopbackOnly || "仅本机监听",
      },
      {
        key: "local",
        label: UI_COPY.remoteModal.endpointLocal || "本机",
        ...loc,
        disabledText: "",
      },
    ];
  }, [
    state?.webUiEndpoints,
    state?.effectiveLocalMode,
    state?.settings?.connectionMode,
    state?.sessionPort,
    remoteChatUrl,
    remoteChatUrlMasked,
    UI_COPY,
  ]);

  const activeRemoteEndpoint = useMemo(() => {
    const picked = remoteEndpoints.find((item) => item.key === remoteEndpointKey && item.available);
    if (picked) return picked;
    return remoteEndpoints.find((item) => item.available) || null;
  }, [remoteEndpoints, remoteEndpointKey]);

  const remoteQrDataUri = useMemo(() => {
    if (!remoteQrOpen || !activeRemoteEndpoint?.url) return "";
    try {
      const svg = renderQrSvg(activeRemoteEndpoint.url, { size: 176 });
      return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    } catch {
      return "";
    }
  }, [remoteQrOpen, activeRemoteEndpoint?.url]);

  const xQrDataUri = useMemo(() => {
    try {
      const svg = renderQrSvg(AUTHOR_X_URL, { size: 152 });
      return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    } catch {
      return "";
    }
  }, []);

  const communityModalOpen = Boolean(manualCommunityOpen || state?.communityPrompt?.shouldShow);
  const useLiveWechatGroupQr =
    communityQrTab === "wechat" && !wechatGroupExpired && wechatQrSourceIdx < WECHAT_GROUP_QR_URLS.length;
  const activeWechatGroupQrUrl = useLiveWechatGroupQr
    ? `${WECHAT_GROUP_QR_URLS[wechatQrSourceIdx]}?v=${encodeURIComponent(wechatGroupVersion)}`
    : wechatQr;

  useEffect(() => {
    if (!manualCommunityOpen && state?.communityPrompt?.shouldShow) {
      setCommunityQrTab(resolvedLang === "zh" || resolvedLang === "zh-Hant" ? "wechat" : "x");
    }
  }, [manualCommunityOpen, state?.communityPrompt?.shouldShow, resolvedLang]);

  useEffect(() => {
    if (!communityModalOpen) return undefined;
    let cancelled = false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    (async () => {
      const hourBucket = Math.floor(Date.now() / 3600000);
      for (const baseUrl of WECHAT_GROUP_META_URLS) {
        try {
          const res = await fetch(`${baseUrl}?t=${hourBucket}`, {
            signal: ctrl.signal,
            cache: "no-store",
          });
          if (!res.ok) continue;
          const meta = await res.json();
          if (cancelled || !meta || typeof meta !== "object") return;
          const expMs = meta.expiresAt ? Date.parse(meta.expiresAt) : NaN;
          if (Number.isFinite(expMs) && Date.now() > expMs) {
            setWechatGroupExpired(true);
          } else {
            setWechatGroupExpired(false);
            if (meta.updatedAt) {
              setWechatGroupVersion(String(meta.updatedAt));
            }
          }
          return;
        } catch {
          // Try next mirror silently; image fallback handles full offline mode.
        }
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [communityModalOpen]);

  if (!api) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[#111110] p-8 text-[#f2efe9]">
        <div className="font-mono text-[13.5px] text-[#dfb053]">[ SYS // RELOAD REQUIRED ]</div>
        <div className="text-[16px] font-semibold">{dCopy.win.reloadTitle}</div>
        <button
          type="button"
          className="mt-1 rounded-[2px] border border-[#dfb053] bg-[#dfb053] px-4 py-1.5 text-[14px] font-semibold text-[#16130d]"
          onClick={() => window.location.reload()}
        >
          {dCopy.win.reloadBtn}
        </button>
      </div>
    );
  }

  if (!state) {
    const isMacBoot = api?.platform === "darwin";
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <header className={`win-dragbar ${isMacBoot ? "is-mac" : ""}`}>
          <div className="flex h-full items-center gap-2.5">
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={ICON_STROKE_BRAND} />
            </span>
            <span className="text-[14px] font-semibold tracking-tight text-foreground">
              {UI_COPY.brand.name}
            </span>
            <span className="font-mono text-[13px] text-muted-foreground">
              // ZENITH
            </span>
          </div>
          {!isMacBoot && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.minimize}
                onClick={() => api.invoke("winMinimize")}
              >
                <Minus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.maximize}
                onClick={() => api.invoke("winToggleMaximize")}
              >
                <Square size={11} strokeWidth={ICON_STROKE} className={ICON_CLS.winSquare} />
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label={dCopy.win.closeToTray}
                onClick={() => api.invoke("winClose")}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
            </div>
          )}
        </header>
        <div className="flex flex-1 items-center justify-center font-mono text-[13px] text-muted-foreground">
          [ BOOT // LOADING RUNTIME ]
        </div>
      </div>
    );
  }

  const local = state.effectiveLocalMode ?? (state.settings.connectionMode === "local");
  const uiKey = state.platform === "darwin" ? "ALLOW_APPLESCRIPT" : "ALLOW_GUI";
  const curProvider =
    state.settings.tunnelProvider === "cloudflare"
      ? "cloudflare_quick"
      : state.settings.tunnelProvider || "auto";
  const activeProviderMeta =
    tunnelProviders.find((p) => p.id === curProvider) || tunnelProviders[0];

  const tsStatus = state.tailscaleFunnel || {};
  const tsModalDownloading = tsDownloadModalOpen || Boolean(tsStatus.downloading);
  const tsGuideActive =
    !tsModalDownloading &&
    Boolean(tsStatus.guidanceActive) &&
    state.phase === "connecting" &&
    [
      "auth_login",
      "enable_https",
      "enable_funnel",
      "dns_provisioning",
      "cert_provisioning",
      "cert_pending",
    ].includes(tsStatus.step);

  const startTailscaleDownload = async ({ autoStart = false } = {}) => {
    tsAutoConnectRef.current = Boolean(autoStart);
    setTsDownloadError("");
    setTsDownloadModalOpen(true);
    try {
      const res = await api.invoke("installTailscaleFunnel");
      if (res?.snapshot) setState(res.snapshot);
      setTsDownloadModalOpen(false);
      if (tsAutoConnectRef.current) {
        tsAutoConnectRef.current = false;
        void api.invoke("startSession");
      } else {
        pushToast(dCopy.settings.tsInstalledToast);
      }
    } catch (err) {
      tsAutoConnectRef.current = false;
      setTsDownloadError(err?.message || String(err));
    }
  };

  const handleCoreClick = async () => {
    if (state.phase === "disconnecting") return;
    if (state.phase === "connected" || state.phase === "connecting") {
      const next = await api.invoke("stopSession");
      setState(next);
      return;
    }
    void api.invoke("startSession");
  };

  const toggleSinglePerm = async (key, enabled) => {
    try {
      const next = await api.invoke("updatePermission", { key, enabled });
      setState(next);
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  const toggleScreenGui = async (enabled) => {
    try {
      const next = await api.invoke("updatePermissionsBatch", {
        permissions: { ALLOW_SCREENSHOT: enabled, [uiKey]: enabled },
      });
      setState(next);
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  const updateSetting = async (patch) => {
    try {
      const next = await api.invoke("updateDesktopSettings", patch);
      setState(next);
      syncFrpDraftFromSettings(next?.settings);
      if (next?.settings?.customSecretKey !== undefined) {
        setSecretDraft(next.settings.customSecretKey);
      }
      return next;
    } catch (err) {
      pushToast(err.message || String(err), true);
      return null;
    }
  };

  const commitSecretDraft = async () => {
    const cleaned = secretDraft.trim();
    if (cleaned === (state.settings.customSecretKey || "")) return;
    if (cleaned.length < 8 || /\s/.test(cleaned)) {
      pushToast(dCopy.connect.keyMinLenToast, true);
      setSecretDraft(state.settings.customSecretKey || "");
      return;
    }
    const ok = await updateSetting({ customSecretKey: cleaned });
    if (ok) pushToast(dCopy.connect.keySavedToast);
  };

  const commitCfPrefix = async (overridePrefix) => {
    const raw = overridePrefix !== undefined ? overridePrefix : cfPrefixDraft;
    const trimmedRaw = String(raw ?? "").trim();
    const cleaned = sanitizeCfPrefixInput(trimmedRaw);
    if (trimmedRaw && !cleaned) {
      setCfPrefixDraft(deriveCfPrefix(state?.settings));
      pushToast(dCopy.settings.cfPrefixInvalidToast, true);
      return;
    }
    setCfPrefixDraft(cleaned);
    const next = await updateSetting({ cfAuthPrefix: cleaned });
    if (next?.settings) {
      setCfPrefixDraft(deriveCfPrefix(next.settings));
      if (next.settings.cfAuthHostname !== undefined) {
        setCfHostDraft(next.settings.cfAuthHostname);
      }
    }
    if (next) {
      pushToast(
        next.settings?.cfAuthHostname
          ? dCopy.settings.cfBoundToast.replace("{host}", next.settings.cfAuthHostname)
          : dCopy.settings.cfPrefixSavedToast
      );
    }
  };

  const randomizeCfPrefix = async () => {
    const next = await updateSetting({ randomizeCfAuthPrefix: true });
    if (next?.settings) {
      setCfPrefixDraft(deriveCfPrefix(next.settings));
      if (next.settings.cfAuthHostname !== undefined) {
        setCfHostDraft(next.settings.cfAuthHostname);
      }
      pushToast(
        next.settings.cfAuthHostname
          ? dCopy.settings.cfBoundToast.replace("{host}", next.settings.cfAuthHostname)
          : dCopy.settings.cfPrefixSavedToast
      );
    }
  };

  const startCfAuth = async (reset = false) => {
    setCfAuthorizing(true);
    try {
      const res = await api.invoke("authorizeCloudflare", { reset });
      const next = await api.invoke("getState");
      setState(next);
      if (next?.settings?.cfAuthHostname) {
        setCfHostDraft(next.settings.cfAuthHostname);
        setCfPrefixDraft(deriveCfPrefix(next.settings));
      }
      if (res?.zoneName) {
        pushToast(
          dCopy.settings.cfAuthorizedZoneToast
            .replace("{zone}", res.zoneName)
            .replace("{host}", res.hostname || next?.settings?.cfAuthHostname || "")
        );
      } else {
        pushToast(dCopy.settings.cfAuthDoneToast);
      }
    } catch (err) {
      pushToast(err.message || String(err), true);
    } finally {
      setCfAuthorizing(false);
    }
  };

  const applyImportedFrp = async (found, label) => {
    if (!found?.found) {
      if (!found?.canceled) {
        pushToast(found?.error || dCopy.settings.frpInvalidConfigToast, true);
      }
      return;
    }
    const nextPatch = {
      frpServerAddr: found.serverAddr || "",
      frpServerPort: Number(found.serverPort) || 7000,
      frpAuthToken: found.authToken || "",
      frpUser: found.user || "",
      frpProtocol: found.protocol || "tcp",
      frpTlsEnable: Boolean(found.tlsEnable),
    };
    const normalizedType = found.proxyType === "tcp" ? "tcp" : "http";
    if (found.proxyType === "tcp" && found.remotePort) {
      nextPatch.frpProxyType = "tcp";
      nextPatch.frpRemotePort = String(found.remotePort);
    } else if (found.customDomain || found.subdomain) {
      nextPatch.frpProxyType = normalizedType;
      nextPatch.frpCustomDomain = found.customDomain || "";
      nextPatch.frpSubdomain = found.subdomain || "";
    }
    if (found.publicUrl) {
      nextPatch.frpPublicUrl = found.publicUrl;
    }
    setFrpDraft((prev) => ({
      ...prev,
      frpServerAddr: nextPatch.frpServerAddr,
      frpServerPort: String(nextPatch.frpServerPort),
      frpAuthToken: nextPatch.frpAuthToken,
      ...(nextPatch.frpProxyType ? { frpProxyType: nextPatch.frpProxyType } : {}),
      ...(nextPatch.frpRemotePort !== undefined ? { frpRemotePort: nextPatch.frpRemotePort } : {}),
      ...(nextPatch.frpCustomDomain !== undefined ? { frpCustomDomain: nextPatch.frpCustomDomain } : {}),
      ...(nextPatch.frpSubdomain !== undefined ? { frpSubdomain: nextPatch.frpSubdomain } : {}),
      ...(nextPatch.frpPublicUrl !== undefined ? { frpPublicUrl: nextPatch.frpPublicUrl } : {}),
    }));
    await updateSetting(nextPatch);
    pushToast(label || dCopy.settings.frpImportedPrefix.replace("{name}", found.sourceName || "FRP"));
  };

  const copyFrpAgentPrompt = async () => {
    const fallbackDir =
      state?.platform === "darwin"
        ? "~/Library/Application Support/local-mcp"
        : "%APPDATA%\\local-mcp";
    const dataDir = state?.dataDir || fallbackDir;
    const prompt = dCopy.settings.frpAgentPrompt.replace("{dataDir}", dataDir);
    try {
      await api.invoke("copyText", { text: prompt });
      pushToast(dCopy.settings.frpAgentPromptCopiedToast);
    } catch (err) {
      pushToast(err.message || String(err), true);
    }
  };

  const watchdogFailures = Number(state.tunnelWatchdog?.consecutiveFailures) || 0;
  const watchdogMaxStrikes = Number(state.tunnelWatchdog?.maxStrikes) || 3;
  const isWatchdogSyncing = state.phase === "connected" && watchdogFailures >= 2;
  const isSyncingState =
    isWatchdogSyncing || state.phase === "connecting" || state.phase === "disconnecting";
  const showOptics = !liteEffective;
  const isConnectView = view === "connect";

  const coreFrameClass =
    isSyncingState
      ? "hg-core-frame is-connecting"
      : state.phase === "connected"
      ? "hg-core-frame is-connected"
      : state.phase === "error"
      ? "hg-core-frame is-error"
      : "hg-core-frame";

  const statusTag =
    isWatchdogSyncing || state.phase === "connecting"
      ? UI_COPY.connection.connecting
      : state.phase === "connected"
      ? UI_COPY.connection.connected
      : state.phase === "disconnecting"
      ? UI_COPY.connection.disconnecting
      : state.phase === "error"
      ? UI_COPY.connection.error
      : UI_COPY.connection.idle;

  const coreTitle =
    state.phase === "connecting"
      ? dCopy.connect.coreConnecting
      : state.phase === "disconnecting"
      ? dCopy.connect.coreDisconnecting
      : state.phase === "error"
      ? dCopy.connect.coreRetry
      : dCopy.connect.coreStart;

  const reconnectInfo = state.reconnectState;
  const coreHint =
    isWatchdogSyncing
      ? dCopy.connect.watchdogRecheck
          .replace("{strike}", String(watchdogFailures))
          .replace("{max}", String(watchdogMaxStrikes))
      : state.phase === "connected"
      ? state.tunnelConflict?.message || dCopy.connect.hintConnected
      : state.phase === "connecting"
      ? reconnectInfo
        ? dCopy.connect.reconnecting
            .replace("{attempt}", String(reconnectInfo.attempt))
            .replace("{max}", String(reconnectInfo.maxAttempts))
            .replace("{sec}", String(reconnectInfo.waitSec))
        : state.phaseDetail || (local ? dCopy.connect.hintStartingLocal : dCopy.connect.hintStartingTunnel)
      : state.phase === "disconnecting"
      ? dCopy.connect.hintStopping
      : state.phase === "error"
      ? state.errorMessage || dCopy.connect.hintError
      : dCopy.connect.hintIdle;

  const primaryNavItems = [
    { id: "connect", code: "01", label: dCopy.nav.connect, icon: Power },
  ];
  const advancedNavItems = [
    { id: "perms", code: "02", label: dCopy.nav.perms, icon: Shield },
    { id: "dirs", code: "03", label: dCopy.nav.dirs, icon: Folder },
    { id: "agents", code: "04", label: dCopy.nav.agents, icon: Workflow },
    { id: "guide", code: "05", label: dCopy.nav.guide, icon: FileText },
    { id: "skills", code: "06", label: dCopy.nav.skills, icon: Package },
    { id: "packs", code: "07", label: dCopy.nav.packs, icon: Layers },
    { id: "logs", code: "08", label: dCopy.nav.logs, icon: Terminal },
  ];
  const isAdvancedViewActive = advancedNavItems.some((it) => it.id === view);
  const showAdvancedNav = advancedNavOpen || isAdvancedViewActive;
  const advancedGroupLabel = dCopy.nav.advancedGroup || "Advanced";

  const localizedNotes = pickLocalizedNotes(state.updateInfo, langPref);
  const localizedUpdateSummary = pickLocalizedSummary(state.updateInfo, langPref);
  const localizedUpdateHighlights = pickLocalizedHighlights(state.updateInfo, langPref, "", 3);
  const updateChecksumValue = String(
    state.updateInfo?.expectedSha256 || state.updateInfo?.downloadError?.expectedSha256 || ""
  ).trim();
  const updateErrorInfo = state.updateInfo?.downloadError || null;
  const updateErrorText = String(state.updateInfo?.error || "").trim();
  const updateErrorInfoMessage = updateErrorInfo ? String(updateErrorInfo.message || "").trim() : "";
  const updateErrorIsDownloadSummary =
    Boolean(updateErrorText) &&
    Boolean(updateErrorInfoMessage) &&
    (updateErrorText === updateErrorInfoMessage ||
      updateErrorText === `下载或预检失败: ${updateErrorInfoMessage}`);
  const showUpdateErrorRow = Boolean(updateErrorText) && !updateErrorIsDownloadSummary;

  const guideRuleCount = guideText
    .split(/\r?\n/)
    .filter((l) => l.trim()).length;

  return (
    <div
      className={cn(
        "relative flex h-full flex-col bg-background text-foreground",
        showOptics && "is-shell-optical"
      )}
    >
      {showOptics && (
        <StageOpticalBackdrop
          dialRef={coreFrameRef}
          panelRef={connectPanelRef}
          isDark={isDark}
          connected={state.phase === "connected"}
          subtle={!isConnectView}
          energy={isSyncingState ? 1 : state.phase === "connected" ? 0.72 : 0.36}
        />
      )}
      <div className="relative z-10 flex min-h-0 flex-1">
        <aside
          className="hg-rail flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-border"
          aria-label={dCopy.nav.ariaLabel}
        >
          <div className="hg-rail-nav flex min-h-0 flex-1 flex-col overflow-y-auto border-b border-border py-1.5">
            {primaryNavItems.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`relative flex h-10 w-full shrink-0 cursor-pointer items-center gap-2 px-3 text-[14px] font-medium transition-colors duration-120 ${
                    active
                      ? "text-background dark:text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  }`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    setView(item.id);
                  }}
                >
                  {active && (
                    <span
                      className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                      aria-hidden="true"
                    >
                      <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                    </span>
                  )}
                  <span
                    className={`relative z-10 w-5 shrink-0 text-left font-mono text-[13px] tabular-nums ${
                      active ? "text-[#e0ac42] dark:text-[#dfb053]" : "opacity-65"
                    }`}
                  >
                    {item.code}
                  </span>
                  <Icon
                    size={ICON_SIZE.md}
                    strokeWidth={ICON_STROKE}
                    className={`relative z-10 ${ICON_CLS.md}`}
                  />
                  <span className="relative z-10 truncate">{item.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              className="relative flex h-9 w-full shrink-0 cursor-pointer items-center justify-between gap-2 px-3 text-[13px] font-medium text-muted-foreground transition-colors duration-120 hover:bg-accent/60 hover:text-foreground"
              aria-expanded={showAdvancedNav ? "true" : "false"}
              data-action="toggle-advanced-nav"
              onClick={() => setAdvancedNavOpen((prev) => !prev)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <SlidersHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                <span className="truncate">{advancedGroupLabel}</span>
              </span>
              {showAdvancedNav ? (
                <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="shrink-0 opacity-75" />
              ) : (
                <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="shrink-0 opacity-75" />
              )}
            </button>
            {showAdvancedNav &&
              advancedNavItems.map((item) => {
                const Icon = item.icon;
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`relative flex h-10 w-full shrink-0 cursor-pointer items-center gap-2 px-3 text-[14px] font-medium transition-colors duration-120 ${
                      active
                        ? "text-background dark:text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                    }`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      if (item.id === "skills") setSkillScopeJump("");
                      setView(item.id);
                    }}
                  >
                    {active && (
                      <span
                        className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                        aria-hidden="true"
                      >
                        <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                      </span>
                    )}
                    <span
                      className={`relative z-10 w-5 shrink-0 text-left font-mono text-[13px] tabular-nums ${
                        active ? "text-[#e0ac42] dark:text-[#dfb053]" : "opacity-65"
                      }`}
                    >
                      {item.code}
                    </span>
                    <Icon
                      size={ICON_SIZE.md}
                      strokeWidth={ICON_STROKE}
                      className={`relative z-10 ${ICON_CLS.md}`}
                    />
                    <span className="relative z-10 truncate">{item.label}</span>
                  </button>
                );
              })}
          </div>

          <div className="mt-auto flex shrink-0 flex-col border-t border-border py-1.5">
            {(() => {
              const themeOrder = ["auto", "light", "dark"];
              const curTheme = themeOrder.includes(state.settings.theme) ? state.settings.theme : "auto";
              const nextTheme = themeOrder[(themeOrder.indexOf(curTheme) + 1) % themeOrder.length];
              const themeLabel =
                curTheme === "auto"
                  ? UI_COPY.theme.auto
                  : curTheme === "light"
                  ? UI_COPY.theme.light
                  : UI_COPY.theme.dark;
              return (
                <button
                  type="button"
                  className="flex h-10 w-full cursor-pointer items-center gap-2.5 px-3 text-[13.5px] font-normal text-muted-foreground transition-colors duration-120 hover:bg-accent/60 hover:text-foreground"
                  onClick={() => updateSetting({ theme: nextTheme })}
                >
                  {curTheme === "auto" ? (
                    <Monitor size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                  ) : curTheme === "light" ? (
                    <Sun size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                  ) : (
                    <Moon size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                  )}
                  <span className="truncate">{themeLabel}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1" aria-hidden="true">
                    {themeOrder.map((mode) => (
                      <span
                        key={mode}
                        className={`size-1.5 rounded-full transition-colors ${
                          curTheme === mode
                            ? "bg-[#e0ac42] dark:bg-[#dfb053]"
                            : "bg-foreground/20"
                        }`}
                      />
                    ))}
                  </span>
                </button>
              );
            })()}
            <button
              type="button"
              className={`relative flex h-10 w-full cursor-pointer items-center gap-2.5 px-3 text-[13.5px] font-medium transition-colors duration-120 ${
                view === "settings"
                  ? "text-background dark:text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
              aria-current={view === "settings" ? "page" : undefined}
              onClick={() => setView("settings")}
            >
              {view === "settings" && (
                <span
                  className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                  aria-hidden="true"
                >
                  <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                </span>
              )}
              <SlidersHorizontal
                size={ICON_SIZE.md}
                strokeWidth={ICON_STROKE}
                className={`relative z-10 ${ICON_CLS.md}`}
              />
              <span className="relative z-10 truncate">{dCopy.nav.settings}</span>
            </button>
            <button
              type="button"
              className={`relative flex h-10 w-full cursor-pointer items-center gap-2.5 px-3 text-[13.5px] font-medium transition-colors duration-120 ${
                view === "about"
                  ? "text-background dark:text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
              aria-current={view === "about" ? "page" : undefined}
              onClick={() => setView("about")}
            >
              {view === "about" && (
                <span
                  className="absolute inset-y-0.5 inset-x-1.5 rounded-[2px] bg-foreground dark:bg-[#dfb053]/14"
                  aria-hidden="true"
                >
                  <span className="absolute inset-y-0 left-0 w-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                </span>
              )}
              <Radar
                size={ICON_SIZE.md}
                strokeWidth={ICON_STROKE}
                className={`relative z-10 ${ICON_CLS.md}`}
              />
              <span className="relative z-10 truncate">{dCopy.nav.about}</span>
              {(state.settings?.updatePolicy || "auto_hot_notify_restart") !== "disabled" &&
                (state.updateInfo?.hasUpdate || state.updateInfo?.needsFullInstaller) ? (
                <span
                  className="relative z-10 ml-auto size-2 shrink-0 rounded-full bg-[var(--hg-accent)]"
                  title={
                    state.updateInfo?.hasUpdate
                      ? dCopy.nav.newVersionTip.replace("{ver}", state.updateInfo.latestVersion)
                      : dCopy.nav.needsFullTip
                  }
                />
              ) : (
                <span
                  className="pointer-events-none relative z-10 ml-auto size-2 shrink-0 rounded-full opacity-0"
                  aria-hidden="true"
                />
              )}
            </button>
          </div>
        </aside>

        <main
          ref={stageRef}
          className={cn(
            "hg-stage relative flex min-w-0 flex-1 flex-col overflow-hidden",
            showOptics && "is-optical-stage",
            showOptics && isConnectView && "is-connect-optical"
          )}
        >
          <span ref={crosshairXRef} className="hg-crosshair-x" aria-hidden="true" />
          <span ref={crosshairYRef} className="hg-crosshair-y" aria-hidden="true" />

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {view === "connect" && (
              <section
                key="connect"
                className="hg-view-enter hg-connect-stage relative z-10 flex h-full min-h-0 items-center justify-center"
              >
                  <div className="flex flex-col items-center">
                    <div
                      ref={coreFrameRef}
                      className={cn(coreFrameClass, recentSignal && "is-signal-live")}
                      data-signal-kind={recentSignal?.kind || undefined}
                    >
                      <span className="hg-ripple-stage" aria-hidden="true">
                        <span className="hg-ripple-ring" />
                        <span className="hg-ripple-ring" />
                        <span ref={signalRingRef} className="hg-signal-ring" />
                      </span>

                      <svg className="hg-comet-arc" viewBox="0 0 268 268" aria-hidden="true">
                        <circle
                          cx="134"
                          cy="134"
                          r="106"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeDasharray="92 574"
                          strokeLinecap="round"
                        />
                      </svg>

                      <svg className="hg-ring-outer" viewBox="0 0 268 268" aria-hidden="true">
                        <circle
                          cx="134"
                          cy="134"
                          r="126"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="0.75"
                          opacity="0.18"
                        />
                        {[0, 90, 180, 270].map((deg) => (
                          <line
                            key={deg}
                            x1="134"
                            y1="3"
                            x2="134"
                            y2="13"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            opacity="0.55"
                            transform={`rotate(${deg} 134 134)`}
                          />
                        ))}
                      </svg>

                      <svg ref={vernierRef} className="hg-ring-vernier" viewBox="0 0 268 268" aria-hidden="true">
                        {VERNIER_TICKS.map((i) => {
                          const major = i % 5 === 0;
                          return (
                            <line
                              key={i}
                              x1="134"
                              y1={major ? "16" : "19"}
                              x2="134"
                              y2="23"
                              stroke="currentColor"
                              strokeWidth={major ? "1.3" : "0.75"}
                              opacity={major ? "0.7" : "0.35"}
                              transform={`rotate(${i * 6} 134 134)`}
                            />
                          );
                        })}
                      </svg>

                      <svg ref={caliperRef} className="hg-ring-caliper" viewBox="0 0 268 268" aria-hidden="true">
                        {[0, 90, 180, 270].map((deg) => (
                          <path
                            key={deg}
                            d="M 114 28 A 106 106 0 0 1 154 28"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            strokeLinecap="butt"
                            transform={`rotate(${deg + 45} 134 134)`}
                          />
                        ))}
                      </svg>

                      <svg
                        ref={gimbalRef}
                        className="hg-ring-gimbal"
                        viewBox="0 0 268 268"
                        aria-hidden="true"
                      >
                        <polygon
                          points="134,5 139,14 129,14"
                          fill="var(--hg-accent)"
                          stroke="var(--foreground)"
                          strokeWidth="1"
                        />
                        <circle
                          cx="134"
                          cy="259"
                          r="2.2"
                          fill="var(--foreground)"
                          opacity="0.55"
                        />
                      </svg>

                      <div ref={discShellRef} className="hg-core-disc-shell">
                        <button
                          type="button"
                          className="hg-core-disc"
                          onClick={handleCoreClick}
                        >
                          <span className="relative z-10">
                            <Power
                              size={ICON_SIZE.hero}
                              strokeWidth={ICON_STROKE}
                              className={`hg-core-icon ${
                                isSyncingState
                                  ? "text-[var(--hg-warn)]"
                                  : state.phase === "connected"
                                  ? "text-[#e0ac42] dark:text-[#dfb053]"
                                  : state.phase === "error"
                                  ? "text-[var(--hg-err)]"
                                  : "text-foreground/85"
                              }`}
                            />
                          </span>
                          {state.phase === "connected" ? (
                            <SessionClock connectedAt={state.connectedAt} />
                          ) : (
                            <span className="hg-core-title relative z-10 font-semibold tracking-[0.06em]">
                              {coreTitle}
                            </span>
                          )}

                          {state.phase === "connected" ? (
                            <span className={`hg-eq relative z-10${recentSignal ? " is-active" : ""}`} aria-hidden="true">
                              <span className="hg-eq-bar" />
                              <span className="hg-eq-bar" />
                              <span className="hg-eq-bar" />
                              <span className="hg-eq-bar" />
                              <span className="hg-eq-bar" />
                            </span>
                          ) : (
                            <span ref={dividerRef} className="hg-core-divider relative z-10" aria-hidden="true" />
                          )}

                          <span className="hg-core-hint relative z-10 max-w-[78%] truncate opacity-75">
                            {coreHint}
                          </span>
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 flex h-7 items-center justify-center">
                      {recentSignal && (() => {
                        const sigMeta = localizeToolMeta(recentSignal.tool, UI_COPY);
                        const sigTip = sigMeta.description
                          ? `${sigMeta.name} (${recentSignal.tool}) — ${sigMeta.description}`
                          : recentSignal.tool;
                        return (
                          <button
                            key={recentSignal.id}
                            type="button"
                            title={sigTip}
                            onClick={() => {
                              setLogSource("audit");
                              setView("logs");
                            }}
                            className="hg-signal-badge hg-view-enter inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border bg-card px-3 py-1 text-[13px] text-foreground shadow-xs transition-colors hover:border-foreground/40"
                          >
                            <span
                              className={`size-2 shrink-0 rounded-full ${
                                recentSignal.kind === "error"
                                  ? "bg-destructive"
                                  : recentSignal.kind === "agent"
                                  ? "bg-[#6d4aff] dark:bg-[#a78bfa]"
                                  : recentSignal.kind === "write"
                                  ? "bg-[#d87012] dark:bg-[#fba648]"
                                  : "bg-[#109488] dark:bg-[#5eead4]"
                              }`}
                            />
                            <span className="max-w-[180px] truncate font-medium">
                              {sigMeta.name || recentSignal.tool}
                            </span>
                          </button>
                        );
                      })()}
                    </div>
                  </div>

                  <div ref={connectPanelRef} className="hg-panel hg-connect-panel relative z-10 flex max-h-full flex-col overflow-hidden rounded-[2px]">
                    <div className="hg-hatch relative z-10 flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-[var(--hg-connect-pad-x)]">
                      <div className="flex shrink-0 items-baseline gap-1.5 whitespace-nowrap">
                        <span className="shrink-0 font-mono text-[13px] text-muted-foreground">01 //</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {state.phase === "connected" ? dCopy.connect.panelReady : dCopy.connect.panelMethod}
                        </span>
                      </div>
                      <div className="flex min-w-0 items-center gap-2">
                        {(() => {
                          const linkedPeers = Array.isArray(peersState?.peers) ? peersState.peers : [];
                          const onlinePeers = linkedPeers.filter((p) => p?.online || p?.status === "online");
                          const peerCopy = dCopy.peers || {};
                          const bestOnlineRtt = onlinePeers.reduce((best, p) => {
                            if (typeof p?.rttMs !== "number" || !Number.isFinite(p.rttMs)) return best;
                            return best === null ? p.rttMs : Math.min(best, p.rttMs);
                          }, null);
                          const label =
                            linkedPeers.length === 0
                              ? `+ ${peerCopy.triggerAdd || "Add Device"}`
                              : onlinePeers.length > 0
                              ? (peerCopy.triggerOnline || "{n} Online").replace("{n}", String(onlinePeers.length))
                              : (peerCopy.triggerReconnecting || "{n} Waiting").replace(
                                  "{n}",
                                  String(linkedPeers.length)
                                );
                          return (
                            <>
                              <Button
                                ref={peerTriggerRef}
                                type="button"
                                variant="outline"
                                size="sm"
                                data-peer-manager-trigger="true"
                                onMouseEnter={linkedPeers.length > 0 && !peerModalOpen ? openPeerTelemetry : undefined}
                                onMouseLeave={linkedPeers.length > 0 ? scheduleClosePeerTelemetry : undefined}
                                onClick={() => {
                                  setPeerTelemetryOpen(false);
                                  setPeerModalOpen(true);
                                }}
                                className="h-8 w-[128px] shrink-0 justify-center gap-1.5 whitespace-nowrap bg-background/85 px-1.5 text-[13px] font-medium"
                              >
                                {linkedPeers.length === 0 ? (
                                  <MonitorSmartphone
                                    size={ICON_SIZE.sm}
                                    strokeWidth={ICON_STROKE}
                                    className={`${ICON_CLS.sm} shrink-0 text-muted-foreground`}
                                  />
                                ) : (
                                  <PeerSignalBars online={onlinePeers.length > 0} rttMs={bestOnlineRtt} />
                                )}
                                <span className="truncate">{label}</span>
                              </Button>
                              <PeerTelemetryPopover
                                open={peerTelemetryOpen && !peerModalOpen && linkedPeers.length > 0}
                                anchorRect={peerTriggerRect}
                                peers={linkedPeers}
                                selfEndpoints={peersState?.self?.endpoints || null}
                                copy={peerCopy}
                                onPingPeer={handlePingPeer}
                                onOpenManager={() => {
                                  setPeerTelemetryOpen(false);
                                  setPeerModalOpen(true);
                                }}
                                onMouseEnter={openPeerTelemetry}
                                onMouseLeave={scheduleClosePeerTelemetry}
                              />
                            </>
                          );
                        })()}
                      </div>
                    </div>

                    <div className="hg-connect-body relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto">
                      <div
                        role="group"
                        aria-label={dCopy.connect.modeAria}
                        className="mb-2 flex h-8 shrink-0 items-center rounded-[2px] border border-border bg-muted/40 p-0.5"
                      >
                        {[
                          ["local", UI_COPY.connection.localMode],
                          ["tunnel", UI_COPY.connection.tunnelMode],
                        ].map(([mode, label]) => (
                          <Button
                            key={mode}
                            size="xs"
                            className="h-full flex-1"
                            variant={state.settings.connectionMode === mode ? "default" : "ghost"}
                            aria-pressed={state.settings.connectionMode === mode}
                            disabled={["connecting", "connected", "disconnecting"].includes(
                              state.phase
                            )}
                            onClick={() => updateSetting({ connectionMode: mode })}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                      <div className="flex flex-col gap-2">
                        {state.phase === "connected" ? (
                          <div
                            data-secret-scope="url"
                            tabIndex={-1}
                            onBlur={(e) => {
                              if (showUrlSecret && !e.currentTarget.contains(e.relatedTarget)) {
                                setShowUrlSecret(false);
                              }
                            }}
                            className="flex h-[40px] items-center gap-1.5 rounded-[3px] border border-border bg-muted/60 px-2.5 outline-none"
                          >
                            <div
                              title={
                                local || showUrlSecret
                                  ? state.connectorUrl || state.publicOrigin || ""
                                  : state.connectorUrlMasked || state.publicOrigin || ""
                              }
                              className={`min-w-0 flex-1 font-mono text-[13px] leading-[1.45] font-medium text-foreground select-text ${
                                !local && showUrlSecret
                                  ? "overflow-x-auto whitespace-nowrap [&::-webkit-scrollbar]:h-1"
                                  : "truncate"
                              }`}
                            >
                              {local || showUrlSecret
                                ? state.connectorUrl || state.publicOrigin
                                : state.connectorUrlMasked || state.publicOrigin || ""}
                            </div>
                            {!local && (
                              <button
                                type="button"
                                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                                aria-label={showUrlSecret ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                                title={showUrlSecret ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                                onClick={() => setShowUrlSecret((v) => !v)}
                              >
                                {showUrlSecret ? (
                                  <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                ) : (
                                  <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                )}
                              </button>
                            )}
                          </div>
                        ) : local ? (
                          <div className="flex h-[40px] items-center rounded-[3px] border border-dashed border-border/80 bg-muted/25 px-2.5">
                            <div className="min-w-0 flex-1 truncate font-mono text-[13px] leading-[1.45] text-muted-foreground">
                              {state.settings.port
                                ? `http://127.0.0.1:${state.settings.port}/mcp`
                                : dCopy.connect.urlPlaceholderLocal}
                            </div>
                          </div>
                        ) : (
                          <Popover
                            open={providerOpen}
                            onOpenChange={(nextOpen) => {
                              setProviderOpen(nextOpen);
                              if (nextOpen) {
                                const tIdx = TEMP_TUNNEL_PROVIDER_IDS.indexOf(curProvider);
                                setTempShelfPage(tIdx >= 0 ? Math.floor(tIdx / TUNNEL_SHELF_VISIBLE) : 0);
                                const fIdx = FIXED_TUNNEL_PROVIDER_IDS.indexOf(curProvider);
                                setFixedShelfPage(fIdx >= 0 ? Math.floor(fIdx / TUNNEL_SHELF_VISIBLE) : 0);
                              }
                            }}
                          >
                            <PopoverTrigger asChild>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                data-tunnel-provider-trigger="true"
                                disabled={
                                  state.phase === "connecting" || state.phase === "disconnecting"
                                }
                                className="h-[40px] w-full justify-between px-3 text-[14px] font-medium"
                              >
                                <span className="flex min-w-0 items-baseline gap-2 truncate">
                                  <span className="truncate font-semibold text-foreground">
                                    {activeProviderMeta.name}
                                  </span>
                                  <span className="truncate text-[13px] font-normal text-muted-foreground">
                                    {activeProviderMeta.short}
                                  </span>
                                </span>
                                <ChevronDown
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={`${ICON_CLS.sm} text-muted-foreground transition-transform duration-120 ${
                                    providerOpen ? "rotate-180" : ""
                                  }`}
                                />
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent
                              align="end"
                              side="bottom"
                              sideOffset={8}
                              className="w-[544px] overflow-hidden p-0"
                            >
                              {(() => {
                                const shelves = [
                                  {
                                    key: "temp",
                                    label: dCopy.connect.tempShelfLabel,
                                    ids: TEMP_TUNNEL_PROVIDER_IDS,
                                    page: tempShelfPage,
                                    setPage: setTempShelfPage,
                                  },
                                  {
                                    key: "fixed",
                                    label: dCopy.connect.fixedShelfLabel,
                                    ids: FIXED_TUNNEL_PROVIDER_IDS,
                                    page: fixedShelfPage,
                                    setPage: setFixedShelfPage,
                                  },
                                ].map((shelf) => {
                                  const shelfItems = shelf.ids
                                    .map((id) => tunnelProviders.find((item) => item.id === id))
                                    .filter(Boolean);
                                  const pageCount = Math.max(1, Math.ceil(shelfItems.length / TUNNEL_SHELF_VISIBLE));
                                  return { ...shelf, shelfItems, pageCount, canPage: pageCount > 1 };
                                });
                                const showPagerRail = shelves.some((s) => s.canPage);
                                return shelves.map((shelf, shelfIdx) => {
                                  const { shelfItems, pageCount, canPage } = shelf;
                                  const safePage = Math.max(0, Math.min(pageCount - 1, shelf.page));
                                  const startIdx = safePage * TUNNEL_SHELF_VISIBLE;
                                  const visibleItems = shelfItems.slice(
                                    startIdx,
                                    startIdx + TUNNEL_SHELF_VISIBLE
                                  );
                                  const emptySlots = Math.max(0, TUNNEL_SHELF_VISIBLE - visibleItems.length);
                                  const isAtEnd = safePage >= pageCount - 1;
                                  const cyclePage = () => {
                                    if (!canPage) return;
                                    shelf.setPage((prev) => (prev >= pageCount - 1 ? 0 : prev + 1));
                                  };
                                  return (
                                    <div
                                      key={shelf.key}
                                      data-tunnel-shelf={shelf.key}
                                      className={shelfIdx > 0 ? "border-t border-border" : ""}
                                    >
                                      <div className="hg-hatch flex items-center justify-between border-b border-border px-3.5 py-1.5 text-[13px]">
                                        <span className="font-mono font-medium text-muted-foreground">
                                          {shelf.label}
                                        </span>
                                        {canPage && (
                                          <span
                                            data-shelf-page-indicator={shelf.key}
                                            className="font-mono text-[13px] tabular-nums text-muted-foreground"
                                          >
                                            {safePage + 1}/{pageCount}
                                          </span>
                                        )}
                                      </div>
                                      <div
                                        className={
                                          showPagerRail
                                            ? "grid grid-cols-[repeat(3,minmax(0,1fr))_32px]"
                                            : "grid grid-cols-3"
                                        }
                                        onWheel={(e) => {
                                          if (!canPage) return;
                                        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
                                        if (Math.abs(delta) < 6) return;
                                        e.preventDefault();
                                        shelf.setPage((prev) =>
                                          delta > 0 ? Math.min(pageCount - 1, prev + 1) : Math.max(0, prev - 1)
                                        );
                                      }}
                                    >
                                      {visibleItems.map((p, idx) => {
                                        const selected = curProvider === p.id;
                                        return (
                                          <button
                                            key={p.id}
                                            type="button"
                                            data-shelf-card={p.id}
                                            onClick={() => {
                                              setProviderOpen(false);
                                              if (p.id === "tailscale_funnel") {
                                                void updateSetting({
                                                  tunnelProvider: "tailscale_funnel",
                                                  ...(tsStatus.installed ? { tailscaleEnabled: true } : {}),
                                                });
                                                if (!tsStatus.installed) {
                                                  void startTailscaleDownload({ autoStart: true });
                                                }
                                                return;
                                              }
                                              void updateSetting({ tunnelProvider: p.id });
                                            }}
                                            className={`relative flex cursor-pointer flex-col gap-1.5 px-3.5 py-3 text-left transition-colors outline-none ${
                                              idx > 0 ? "border-l border-border" : ""
                                            } ${
                                              selected
                                                ? "bg-foreground text-background dark:bg-[#dfb053]/16 dark:text-foreground"
                                                : "bg-transparent hover:bg-muted/60"
                                            }`}
                                          >
                                            {selected && (
                                              <span className="absolute inset-x-0 top-0 h-[3px] bg-[#e0ac42] dark:bg-[#dfb053]" />
                                            )}
                                            <div className="flex items-center justify-between gap-1.5">
                                              <span className="truncate text-[14px] font-semibold">
                                                {p.name}
                                              </span>
                                              {selected && (
                                                <Check
                                                  size={ICON_SIZE.sm}
                                                  strokeWidth={ICON_STROKE_CHECK}
                                                  className={`${ICON_CLS.sm} shrink-0 text-[#e0ac42] dark:text-[#dfb053]`}
                                                />
                                              )}
                                            </div>
                                            <div
                                              className={`flex flex-col gap-0.5 text-[13px] leading-snug ${
                                                selected ? "opacity-85" : "text-muted-foreground"
                                              }`}
                                            >
                                              <span className="truncate">{p.short}</span>
                                              <span className="truncate opacity-80">{p.meta}</span>
                                            </div>
                                          </button>
                                        );
                                      })}
                                      {Array.from({ length: emptySlots }).map((_, emptyIdx) => (
                                        <div
                                          key={`empty-${shelf.key}-${emptyIdx}`}
                                          aria-hidden="true"
                                          data-shelf-empty={shelf.key}
                                          className="hg-hatch border-l border-border bg-muted/10 opacity-45 pointer-events-none select-none"
                                        />
                                      ))}
                                      {showPagerRail && (
                                        <button
                                          type="button"
                                          disabled={!canPage}
                                          aria-disabled={!canPage}
                                          data-shelf-pager={shelf.key}
                                          data-shelf-pager-disabled={canPage ? "false" : "true"}
                                          aria-label={
                                            canPage
                                              ? isAtEnd
                                                ? dCopy.connect.shelfPrevPage
                                                : dCopy.connect.shelfNextPage
                                              : undefined
                                          }
                                          title={
                                            canPage
                                              ? isAtEnd
                                                ? dCopy.connect.shelfPrevPage
                                                : dCopy.connect.shelfNextPage
                                              : undefined
                                          }
                                          onClick={canPage ? cyclePage : undefined}
                                          className={`flex flex-col items-center justify-center gap-1.5 border-l border-border outline-none ${
                                            canPage
                                              ? "cursor-pointer bg-muted/25 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                                              : "cursor-not-allowed bg-muted/15 text-muted-foreground/35"
                                          }`}
                                        >
                                          {canPage && isAtEnd ? (
                                            <ChevronLeft
                                              size={ICON_SIZE.sm}
                                              strokeWidth={ICON_STROKE}
                                              className={ICON_CLS.sm}
                                            />
                                          ) : (
                                            <ChevronRight
                                              size={ICON_SIZE.sm}
                                              strokeWidth={ICON_STROKE}
                                              className={ICON_CLS.sm}
                                            />
                                          )}
                                          <span className="flex flex-col items-center gap-1" aria-hidden="true">
                                            {Array.from({ length: pageCount }).map((_, dotIdx) => (
                                              <span
                                                key={dotIdx}
                                                className={`size-1 rounded-full ${
                                                  !canPage
                                                    ? "bg-muted-foreground/30"
                                                    : dotIdx === safePage
                                                      ? "bg-[#e0ac42] dark:bg-[#dfb053]"
                                                      : "bg-muted-foreground/35"
                                                }`}
                                              />
                                            ))}
                                          </span>
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              });
                            })()}
                            </PopoverContent>
                          </Popover>
                        )}
                        {!local &&
                        !["connecting", "connected", "disconnecting"].includes(state.phase) &&
                        curProvider === "cloudflare_auth" ? (
                          cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl) ? (
                            <div className="flex h-8 items-center gap-1.5">
                              <span
                                className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"
                                title={
                                  state.settings.cfAuthLoginUrl
                                    ? dCopy.connect.cfContinuePickHint
                                    : dCopy.connect.cfBrowserPrompt
                                }
                              >
                                {dCopy.connect.cfBrowserPrompt}
                              </span>
                              {state.settings.cfAuthLoginUrl && (
                                <Button
                                  type="button"
                                  variant="default"
                                  size="xs"
                                  className="h-8 shrink-0 px-2 justify-center"
                                  title={dCopy.connect.cfContinuePickHint}
                                  onClick={() =>
                                    api.invoke("openExternalUrl", {
                                      url: state.settings.cfAuthLoginUrl,
                                    })
                                  }
                                >
                                  <span>{dCopy.connect.openLinkBtn}</span>
                                  <ArrowUpRight
                                    size={ICON_SIZE.xs}
                                    strokeWidth={ICON_STROKE}
                                    className={ICON_CLS.xs}
                                  />
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className={getModShortBtnClass(dCopy.connect.cancelBtn)}
                                onClick={() => void api.invoke("cancelCloudflareAuth")}
                              >
                                {dCopy.connect.cancelBtn}
                              </Button>
                            </div>
                          ) : state.settings.cfAuthAuthorized ? (
                            <div className="flex h-8 items-center gap-1.5" data-cf-prefix-row="true">
                              <div
                                data-cf-domain-box="true"
                                className="flex h-8 min-w-0 flex-1 items-center rounded-[2px] border border-input bg-background px-2 transition-colors focus-within:border-[#e0ac42] dark:focus-within:border-[#dfb053]"
                                title={
                                  state.settings.cfAuthZoneName
                                    ? `${cfPrefixDraft.trim() || state.settings.defaultCfAuthPrefix || "mcp-device"}.${state.settings.cfAuthZoneName}`
                                    : state.settings.cfAuthHostname || dCopy.connect.cfPrefixTitle
                                }
                                onMouseDown={(e) => {
                                  if (e.target instanceof Element && e.target.tagName !== "INPUT") {
                                    e.preventDefault();
                                    e.currentTarget.querySelector("input")?.focus();
                                  }
                                }}
                              >
                                <input
                                  type="text"
                                  aria-label={dCopy.connect.cfPrefixTitle}
                                  className="min-w-0 flex-1 bg-transparent p-0 font-mono text-[13px] text-foreground outline-none placeholder:text-muted-foreground/60"
                                  placeholder={state.settings.defaultCfAuthPrefix || "mcp-device"}
                                  value={cfPrefixDraft}
                                  onChange={(e) => setCfPrefixDraft(e.target.value)}
                                  onBlur={() => {
                                    if (
                                      cfPrefixDraft.trim() !==
                                      deriveCfPrefix(state.settings)
                                    ) {
                                      void commitCfPrefix();
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") e.currentTarget.blur();
                                  }}
                                />
                                <span className="shrink-0 max-w-[116px] truncate font-mono text-[13px] text-muted-foreground select-none">
                                  .{state.settings.cfAuthZoneName || dCopy.connect.cfDomainPending}
                                </span>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                data-cf-random-btn="true"
                                className="h-8 w-8 shrink-0 px-0 justify-center"
                                title={dCopy.connect.randomBtn}
                                aria-label={dCopy.connect.randomBtn}
                                onClick={() => void randomizeCfPrefix()}
                              >
                                <RefreshCw
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={ICON_CLS.sm}
                                />
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                data-cf-switch-btn="true"
                                className="h-8 w-8 shrink-0 px-0 justify-center"
                                title={dCopy.connect.switchDomainBtn}
                                aria-label={dCopy.connect.switchDomainBtn}
                                onClick={() => void startCfAuth(true)}
                              >
                                <ArrowLeftRight
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={ICON_CLS.sm}
                                />
                              </Button>
                            </div>
                          ) : (
                            <div className="flex h-8 items-center gap-2">
                              <span
                                className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"
                                title={dCopy.connect.cfNeedAuth}
                              >
                                {dCopy.connect.cfNeedAuth}
                              </span>
                              <Button
                                type="button"
                                variant="default"
                                size="xs"
                                className={getModShortBtnClass(dCopy.connect.goAuthBtn)}
                                onClick={() => void startCfAuth(false)}
                              >
                                {dCopy.connect.goAuthBtn}
                              </Button>
                            </div>
                          )
                        ) : !local &&
                          !["connecting", "connected", "disconnecting"].includes(state.phase) &&
                          curProvider === "frp_custom" &&
                          !state.settings.frpConfigured ? (
                          <div className="flex h-8 items-center gap-1.5">
                            <span
                              className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"
                              title={dCopy.connect.frpUnconfigured}
                            >
                              {dCopy.connect.frpUnconfigured}
                            </span>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="h-8 shrink-0 px-2 justify-center"
                              onClick={() => void copyFrpAgentPrompt()}
                            >
                              {dCopy.settings.frpCopyAgentPromptBtn}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              className={getModShortBtnClass(dCopy.connect.goConfigBtn)}
                              onClick={() => setView("settings")}
                            >
                              {dCopy.connect.goConfigBtn}
                            </Button>
                          </div>
                        ) : !local &&
                          !["connecting", "connected", "disconnecting"].includes(state.phase) &&
                          curProvider === "tailscale_funnel" ? (
                          <div className="flex h-8 items-center gap-1.5">
                            <span
                              className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"
                              title={
                                !tsStatus.installed
                                  ? dCopy.connect.tsUninstalledHint
                                  : tsStatus.fqdn
                                  ? `${dCopy.connect.tsReadyPrefix}${tsStatus.fqdn}`
                                  : dCopy.connect.tsPendingAuthHint
                              }
                            >
                              {!tsStatus.installed
                                ? dCopy.connect.tsUninstalledHint
                                : tsStatus.fqdn
                                ? `${dCopy.connect.tsReadyPrefix}${tsStatus.fqdn}`
                                : dCopy.connect.tsPendingAuthHint}
                            </span>
                            {!tsStatus.installed ? (
                              <Button
                                type="button"
                                size="xs"
                                className="h-8 shrink-0 px-2 justify-center"
                                onClick={() => void startTailscaleDownload({ autoStart: true })}
                              >
                                {dCopy.connect.tsDownloadEnableBtn}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className={getModShortBtnClass(dCopy.connect.tsConfigBtn)}
                                onClick={() => {
                                  setView("settings");
                                  setTimeout(() => {
                                    document
                                      .querySelector('[data-settings-sec="extensions"]')
                                      ?.scrollIntoView({ behavior: "smooth", block: "start" });
                                  }, 90);
                                }}
                              >
                                {dCopy.connect.tsConfigBtn}
                              </Button>
                            )}
                          </div>
                        ) : (
                          <div className="flex h-8 items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={state.phase !== "connected"}
                              className={`flex-1 font-semibold ${
                                state.phase === "connected"
                                  ? "hg-accent-btn border border-foreground/15"
                                  : "border border-border bg-muted/40 text-muted-foreground"
                              }`}
                              onClick={async () => {
                                if (!local && !state.settings.copySecurityAcked && !sessionCopyAcked) {
                                  setCopySecurityOpen(true);
                                  return;
                                }
                                await api.invoke("copyConnectorUrl");
                                setCopiedFlag(true);
                                pushToast(local ? dCopy.connect.copiedLocalToast : dCopy.connect.copiedTunnelToast);
                                setTimeout(() => setCopiedFlag(false), 1600);
                              }}
                            >
                              {copiedFlag ? dCopy.connect.copiedUrl : dCopy.connect.copyUrl}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              data-remote-workbench-trigger="true"
                              disabled={state.phase !== "connected"}
                              className="h-8 w-[128px] shrink-0 justify-center gap-1.5 px-1.5 font-medium"
                              onClick={() => {
                                const defaultEp = remoteEndpoints.find((item) => item.available);
                                if (defaultEp) setRemoteEndpointKey(defaultEp.key);
                                setRemoteQrOpen(true);
                              }}
                            >
                              {local ? (
                                <ArrowUpRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              ) : (
                                <QrCode size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              )}
                              <span>{UI_COPY.remoteModal.button}</span>
                            </Button>
                          </div>
                        )}
                      </div>

                      <Separator className="mt-2" />

                      <div
                        className="flex h-9 shrink-0 items-center justify-between"
                        title={localizePermDescription("ALLOW_WRITES", UI_COPY)}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permWrites}</span>
                        <Switch
                          checked={Boolean(state.permissions.ALLOW_WRITES)}
                          onCheckedChange={(checked) => toggleSinglePerm("ALLOW_WRITES", checked)}
                        />
                      </div>
                      <Separator />

                      <div
                        className="flex h-9 shrink-0 items-center justify-between"
                        title={localizePermDescription("ALLOW_SHELL", UI_COPY)}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permShell}</span>
                        <Switch
                          checked={Boolean(state.permissions.ALLOW_SHELL)}
                          onCheckedChange={(checked) => toggleSinglePerm("ALLOW_SHELL", checked)}
                        />
                      </div>
                      <Separator />

                      <div
                        className="flex h-9 shrink-0 items-center justify-between"
                        title={localizePermDescription("ALLOW_GUI", UI_COPY)}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.permScreenGui}</span>
                        <Switch
                          checked={Boolean(
                            state.permissions.ALLOW_SCREENSHOT || state.permissions[uiKey]
                          )}
                          onCheckedChange={(checked) => toggleScreenGui(checked)}
                        />
                      </div>
                      <Separator />

                      {!local && (
                        <div className="flex h-9 shrink-0 items-center justify-between">
                          <span className="text-[14px] text-muted-foreground">{dCopy.connect.rotateKey}</span>
                          <Switch
                            checked={Boolean(state.settings.rotateKeyEachSession)}
                            onCheckedChange={(checked) =>
                              updateSetting({ rotateKeyEachSession: checked })
                            }
                          />
                        </div>
                      )}
                      {!local && !state.settings.rotateKeyEachSession && (
                        <div
                          data-secret-scope="key"
                          tabIndex={-1}
                          onBlur={(e) => {
                            if (showKeyInput && !e.currentTarget.contains(e.relatedTarget)) {
                              setShowKeyInput(false);
                            }
                          }}
                          className="flex shrink-0 items-center gap-1.5 pb-2 outline-none"
                        >
                          <div className="relative flex-1">
                            <Input
                              type={showKeyInput ? "text" : "password"}
                              className={`h-8 w-full pr-8 text-[13.5px] ${
                                showKeyInput ? "font-mono" : "font-sans tracking-wider"
                              }`}
                              placeholder={dCopy.connect.customKeyPlaceholder}
                              value={secretDraft}
                              onChange={(e) => setSecretDraft(e.target.value)}
                              onBlur={commitSecretDraft}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="absolute top-1/2 right-2 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                              aria-label={showKeyInput ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                              onClick={() => setShowKeyInput((v) => !v)}
                            >
                              {showKeyInput ? (
                                <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              ) : (
                                <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              )}
                            </button>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className={getModShortBtnClass(dCopy.connect.randomBtn)}
                            onClick={async () => {
                              const ok = await updateSetting({ randomizeSecretKey: true });
                              if (ok) pushToast(dCopy.connect.keyRandomizedToast);
                            }}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      )}
                      <div className="mt-auto" aria-hidden="true" />
                      {!local && <Separator />}

                      <button
                        type="button"
                        className="flex h-9 w-full shrink-0 cursor-pointer items-center justify-between text-left transition-colors hover:text-foreground"
                        onClick={() => setView("dirs")}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.dirsLabel}</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[13.5px] tabular-nums text-foreground">
                          {dCopy.connect.dirsCount.replace("{n}", String(state.allowedRoots.length))}
                          <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        </span>
                      </button>
                      <Separator />

                      <button
                        type="button"
                        className="flex h-9 w-full shrink-0 cursor-pointer items-center justify-between text-left transition-colors hover:text-foreground"
                        onClick={() => setView("guide")}
                      >
                        <span className="text-[14px] text-muted-foreground">{dCopy.connect.guideLabel}</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[13.5px] text-foreground">
                          {guideRuleCount > 0
                            ? dCopy.connect.guideCount.replace("{n}", String(guideRuleCount))
                            : guidePreview?.guideSources?.activeFile?.fileName || dCopy.connect.guideFill}
                          <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        </span>
                      </button>
                    </div>
                  </div>
                </section>
              )}

              {view === "perms" && (
                <section
                  key="perms"
                  className="hg-view-enter hg-page-flow flex h-full flex-col gap-4 overflow-y-auto"
                >
                  <div className="flex shrink-0 items-baseline gap-2.5 border-b border-border pb-2.5">
                    <span className="font-mono text-[13px] text-muted-foreground">
                      [ 02 // PERMISSIONS ]
                    </span>
                    <h2 className="text-[16px] font-semibold">{dCopy.perms.heading}</h2>
                  </div>
                  <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[2px] px-4">
                    {permDefs.map((d) => (
                      <div
                        key={d.key}
                        className="flex min-h-14 items-center justify-between gap-4 py-2"
                        title={d.desc || d.title}
                      >
                        <div className="flex min-w-0 flex-1 items-baseline gap-3">
                          <span className="w-[74px] shrink-0 font-mono text-[13px] text-muted-foreground">
                            {d.code}
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="text-[14px] text-foreground">{d.title}</span>
                            {d.desc && (
                              <span className="truncate text-[13px] text-muted-foreground">
                                {d.desc}
                              </span>
                            )}
                          </div>
                        </div>
                        <Switch
                          checked={Boolean(state.permissions[d.key])}
                          onCheckedChange={(checked) => toggleSinglePerm(d.key, checked)}
                        />
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {view === "dirs" && (
                <section
                  key="dirs"
                  className="hg-view-enter hg-page-flow flex h-full flex-col gap-4 overflow-y-auto"
                >
                  <div className="flex shrink-0 items-center justify-between border-b border-border pb-2.5">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono text-[13px] text-muted-foreground">
                        [ 03 // ROOTS ]
                      </span>
                      <h2 className="text-[16px] font-semibold">{dCopy.dirs.heading}</h2>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        const picked = await api.invoke("pickDirectory");
                        if (picked.canceled || !picked.path) return;
                        const next = await api.invoke("updateAllowedRoots", {
                          roots: [...state.allowedRoots, picked.path],
                        });
                        setState(next);
                      }}
                    >
                      {dCopy.dirs.addBtn}
                    </Button>
                  </div>
                  <div className="hg-panel flex h-12 shrink-0 items-center justify-between rounded-[3px] px-4">
                    <span className="text-[14px] text-foreground">{dCopy.dirs.autoScan}</span>
                    <Switch
                      checked={Boolean(state.settings.autoScanDrives)}
                      onCheckedChange={async (checked) => {
                        const next = await api.invoke("setAutoScanDrives", { enabled: checked });
                        setState(next);
                        pushToast(checked ? dCopy.dirs.autoScanOnToast : dCopy.dirs.autoScanOffToast);
                      }}
                    />
                  </div>
                  <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[3px] px-4">
                    {state.allowedRoots.map((dir) => {
                      const isAutoDrive =
                        Boolean(state.settings.autoScanDrives) &&
                        (state.detectedDrives || []).includes(dir);
                      return (
                        <div key={dir} className="flex h-12 items-center justify-between gap-3">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <span
                              className="min-w-0 truncate font-mono text-[13.5px] text-foreground"
                              title={dir}
                            >
                              {dir}
                            </span>
                            {isAutoDrive && (
                              <span className="shrink-0 rounded-[2px] border border-border bg-muted/50 px-2 py-0.5 font-mono text-[13px] text-muted-foreground">
                                {dCopy.dirs.autoDriveBadge}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => api.invoke("openPath", { path: dir })}
                            >
                              {dCopy.dirs.openBtn}
                            </Button>
                            {!isAutoDrive && state.allowedRoots.length > 1 && (
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                onClick={async () => {
                                  const next = await api.invoke("updateAllowedRoots", {
                                    roots: state.allowedRoots.filter((r) => r !== dir),
                                  });
                                  setState(next);
                                }}
                              >
                                {dCopy.dirs.removeBtn}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {view === "agents" && (
                <LibraryPage
                  key="library-agents"
                  section="agents"
                  libCopy={dCopy.library}
                  sessionCopy={UI_COPY.session}
                  engineNames={UI_COPY.engines}
                  uiLocale={resolvedLang}
                  pushToast={pushToast}
                  onJumpToSkills={(scopeId) => {
                    setSkillScopeJump(scopeId || "");
                    setView("skills");
                  }}
                />
              )}

              {view === "skills" && (
                <LibraryPage
                  key="library-skills"
                  section="skills"
                  initialScope={skillScopeJump}
                  libCopy={dCopy.library}
                  sessionCopy={UI_COPY.session}
                  engineNames={UI_COPY.engines}
                  uiLocale={resolvedLang}
                  pushToast={pushToast}
                  onRefreshGuidePreview={refreshGuidePreview}
                />
              )}

              {view === "packs" && (
                <LibraryPage
                  key="library-packs"
                  section="packs"
                  libCopy={dCopy.library}
                  sessionCopy={UI_COPY.session}
                  engineNames={UI_COPY.engines}
                  uiLocale={resolvedLang}
                  pushToast={pushToast}
                />
              )}

              {view === "guide" && (
                <section
                  key="guide"
                  className="hg-view-enter hg-page-flow flex h-full min-w-0 flex-col gap-3 overflow-x-hidden overflow-y-auto"
                >
                  <div className="flex shrink-0 items-center justify-between border-b border-border pb-2.5">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono text-[13px] text-muted-foreground">
                        [ 05 // GUIDE ]
                      </span>
                      <h2 className="text-[16px] font-semibold">{dCopy.guide.heading}</h2>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="hg-accent-btn border border-foreground/15 font-semibold"
                      onClick={async () => {
                        const nextName = deviceNameDraft.trim();
                        if (nextName !== (state.settings.deviceName || "")) {
                          await updateSetting({ deviceName: nextName });
                        }
                        const saved = await api.invoke("saveGuide", { content: guideText });
                        if (saved?.preview) setGuidePreview(saved.preview);
                        pushToast(dCopy.guide.savedToast);
                      }}
                    >
                      {dCopy.guide.saveBtn}
                    </Button>
                  </div>

                  {(() => {
                    const gSources = guidePreview?.guideSources;
                    const srcMode = state.settings.guideSourceMode || gSources?.mode || "auto";
                    const srcFiles = Array.isArray(gSources?.files) ? gSources.files : [];
                    const missingFiles = Array.isArray(gSources?.missing) ? gSources.missing : [];
                    const activeSrc = gSources?.activeFile || null;
                    const activeLabel = activeSrc
                      ? Array.isArray(activeSrc.sharedLabels) && activeSrc.sharedLabels.length > 1
                        ? activeSrc.sharedLabels.join(" / ")
                        : activeSrc.label
                      : "";
                    const badgeText =
                      srcMode === "none"
                        ? dCopy.guide.sourceBadgeNone
                        : activeSrc
                        ? (srcMode === "auto"
                            ? dCopy.guide.sourceBadgeAuto
                            : dCopy.guide.sourceBadgePinned
                          ).replace("{name}", activeLabel || activeSrc.fileName)
                        : dCopy.guide.sourceBadgeNone;
                    const applySource = async (mode, filePath = "") => {
                      const res = await api.invoke("setGuideSource", { mode, filePath });
                      if (res?.state) setState(res.state);
                      if (res?.preview) setGuidePreview(res.preview);
                      setGuideSourcePickerOpen(false);
                      pushToast(dCopy.guide.sourceUpdatedToast);
                    };
                    return (
                      <div className="hg-panel flex shrink-0 flex-col divide-y divide-border rounded-[3px] px-4">
                        <div className="flex min-h-11 items-center justify-between gap-3 py-2">
                          <span className="shrink-0 text-[14px] font-medium text-foreground">
                            {dCopy.guide.deviceNameLabel}
                          </span>
                          <Input
                            type="text"
                            className="h-8 max-w-[360px] flex-1 font-mono text-[13.5px]"
                            placeholder={dCopy.guide.devicePlaceholder.replace(
                              "{name}",
                              state.settings.defaultDeviceName || "LocalMCP"
                            )}
                            value={deviceNameDraft}
                            onChange={(e) => setDeviceNameDraft(e.target.value)}
                            onBlur={() => {
                              const nextName = deviceNameDraft.trim();
                              if (nextName !== (state.settings.deviceName || "")) {
                                void updateSetting({ deviceName: nextName });
                                pushToast(
                                  nextName ? dCopy.guide.deviceUpdatedToast : dCopy.guide.deviceResetToast
                                );
                              }
                            }}
                          />
                        </div>

                        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 py-2">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <span className="shrink-0 text-[14px] font-medium text-foreground">
                              {dCopy.guide.sourceRowLabel}
                            </span>
                            <span
                              className={`shrink-0 rounded-[2px] border px-1.5 py-0.5 font-mono text-[13px] ${
                                srcMode !== "none" && activeSrc
                                  ? "border-[#e0ac42]/60 bg-[#e0ac42]/10 text-[#b8821e] dark:border-[#dfb053]/50 dark:bg-[#dfb053]/12 dark:text-[#dfb053]"
                                  : "border-border bg-muted/40 text-muted-foreground"
                              }`}
                            >
                              {badgeText}
                            </span>
                            <span
                              className="min-w-0 truncate font-mono text-[13.5px] text-muted-foreground select-text"
                              title={activeSrc?.path || ""}
                            >
                              {srcMode === "none"
                                ? dCopy.guide.sourceNoneBtn
                                : activeSrc?.path
                                ? compactHomePath(activeSrc.path)
                                : dCopy.guide.sourceEmpty}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-8 min-w-8 gap-1.5 px-2.5"
                              disabled={!activeSrc?.path}
                              title={activeSrc?.path || ""}
                              aria-label={dCopy.guide.sourceOpenBtn}
                              onClick={() =>
                                activeSrc?.path && api.invoke("openPath", { path: activeSrc.path })
                              }
                            >
                              <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              <span>{dCopy.guide.sourceOpenBtn}</span>
                            </Button>

                            {(srcFiles.length > 0 || missingFiles.length > 0) && (
                              <Popover
                                open={guideSourcePickerOpen}
                                onOpenChange={setGuideSourcePickerOpen}
                              >
                                <PopoverTrigger asChild>
                                  <Button size="sm" variant="outline" className="gap-1 font-mono">
                                    <span>
                                      {dCopy.guide.sourceFoundBtn.replace(
                                        "{n}",
                                        String(srcFiles.length)
                                      )}
                                    </span>
                                    <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                                  </Button>
                                </PopoverTrigger>
                                <PopoverContent
                                  align="end"
                                  collisionPadding={12}
                                  className="flex max-h-[min(320px,calc(100vh-190px))] w-[430px] flex-col p-1.5"
                                >
                                  <div className="mb-1 flex shrink-0 items-center justify-between gap-2 border-b border-border pb-1.5">
                                    <div className="inline-grid h-8 shrink-0 grid-flow-col auto-cols-[minmax(64px,1fr)] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                                      <Button
                                        type="button"
                                        size="xs"
                                        className="h-full w-full overflow-hidden px-1"
                                        variant={srcMode === "auto" ? "default" : "ghost"}
                                        onClick={() => void applySource("auto")}
                                      >
                                        {dCopy.guide.sourceAutoBtn}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="xs"
                                        className="h-full w-full overflow-hidden px-1"
                                        variant={srcMode === "none" ? "default" : "ghost"}
                                        onClick={() => void applySource("none")}
                                      >
                                        {dCopy.guide.sourceNoneBtn}
                                      </Button>
                                    </div>
                                  </div>

                                  <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
                                    {srcFiles.length === 0 ? (
                                      <div className="px-2.5 py-2.5 text-[13px] text-muted-foreground">
                                        {dCopy.guide.sourceEmpty}
                                      </div>
                                    ) : (
                                      <div className="divide-y divide-border">
                                        {srcFiles.map((file, idx) => {
                                          const isCurrent =
                                            srcMode !== "none" &&
                                            activeSrc &&
                                            (activeSrc.path === file.path ||
                                              activeSrc.canonicalPath === file.canonicalPath);
                                          const labelText =
                                            Array.isArray(file.sharedLabels) && file.sharedLabels.length > 1
                                              ? file.sharedLabels.join(" / ")
                                              : file.label;
                                          return (
                                            <div
                                              key={file.canonicalPath || file.path}
                                              role="button"
                                              tabIndex={0}
                                              onClick={() => void applySource("file", file.path)}
                                              onKeyDown={(e) => {
                                                if (e.key === "Enter" || e.key === " ") {
                                                  e.preventDefault();
                                                  void applySource("file", file.path);
                                                }
                                              }}
                                              className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[2px] px-2.5 py-2 text-left text-[13.5px] transition-colors ${
                                                isCurrent
                                                  ? "bg-[#e0ac42]/10 dark:bg-[#dfb053]/12"
                                                  : "hover:bg-muted/50"
                                              }`}
                                            >
                                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                                <div className="flex items-center gap-1.5">
                                                  {isCurrent && (
                                                    <Check
                                                      size={ICON_SIZE.sm}
                                                      strokeWidth={ICON_STROKE_CHECK}
                                                      className={`${ICON_CLS.sm} text-[#b8821e] dark:text-[#dfb053]`}
                                                    />
                                                  )}
                                                  <span className="truncate font-medium text-foreground">
                                                    {labelText}
                                                  </span>
                                                  <span className="shrink-0 rounded-[2px] border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                                                    {file.fileName}
                                                  </span>
                                                  {idx === 0 && (
                                                    <span className="shrink-0 rounded-[2px] border border-[#e0ac42]/50 bg-[#e0ac42]/10 px-1.5 py-0.5 font-mono text-[13px] text-[#b8821e] dark:border-[#dfb053]/45 dark:bg-[#dfb053]/12 dark:text-[#dfb053]">
                                                      {dCopy.guide.sourceAutoTag}
                                                    </span>
                                                  )}
                                                  <span className="ml-auto shrink-0 font-mono text-[13px] text-muted-foreground tabular-nums">
                                                    {dCopy.guide.charsMeta.replace(
                                                      "{n}",
                                                      String(file.charCount || 0)
                                                    )}
                                                  </span>
                                                </div>
                                                <span
                                                  className="truncate font-mono text-[13px] text-muted-foreground"
                                                  title={file.path}
                                                >
                                                  {compactHomePath(file.path)}
                                                </span>
                                              </div>
                                              <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon-sm"
                                                className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                                                title={file.path}
                                                aria-label={dCopy.guide.sourceOpenBtn}
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  api.invoke("openPath", { path: file.path });
                                                }}
                                              >
                                                <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                              </Button>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}

                                    {missingFiles.length > 0 && (
                                      <div
                                        ref={guideMissingSectionRef}
                                        className="mt-1 border-t border-border pt-1"
                                      >
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setGuideShowMissing((prev) => {
                                              const next = !prev;
                                              if (next) {
                                                requestAnimationFrame(() => {
                                                  guideMissingSectionRef.current?.scrollIntoView({
                                                    behavior: "smooth",
                                                    block: "nearest",
                                                  });
                                                });
                                              }
                                              return next;
                                            })
                                          }
                                          className="flex w-full cursor-pointer items-center justify-between rounded-[2px] px-2.5 py-1.5 text-[13px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                                        >
                                          <span>
                                            {dCopy.guide.sourceMissingToggle.replace(
                                              "{n}",
                                              String(missingFiles.length)
                                            )}
                                          </span>
                                          <ChevronRight
                                            size={ICON_SIZE.sm}
                                            strokeWidth={ICON_STROKE}
                                            className={`${ICON_CLS.sm} transition-transform ${
                                              guideShowMissing ? "rotate-90" : ""
                                            }`}
                                          />
                                        </button>
                                        {guideShowMissing && (
                                          <div className="mt-0.5 divide-y divide-border/60">
                                            {missingFiles.map((item) => (
                                              <div
                                                key={item.path}
                                                className="flex items-center justify-between gap-2 px-2.5 py-1.5 opacity-75"
                                              >
                                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                                  <div className="flex items-center gap-2">
                                                    <span className="text-[13px] font-medium text-muted-foreground">
                                                      {item.label}
                                                    </span>
                                                    <span className="rounded-[2px] border border-border bg-muted/30 px-1.5 py-0.5 font-mono text-[13px] text-muted-foreground">
                                                      {item.fileName}
                                                    </span>
                                                  </div>
                                                  <span
                                                    className="truncate font-mono text-[13px] text-muted-foreground"
                                                    title={item.path}
                                                  >
                                                    {compactHomePath(item.path)}
                                                  </span>
                                                </div>
                                                <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                                                  {dCopy.guide.sourceMissingTag}
                                                </span>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </PopoverContent>
                              </Popover>
                            )}

                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={async () => {
                                const res = await api.invoke("pickGuideSourceFile");
                                if (res?.canceled) return;
                                if (res?.state) setState(res.state);
                                if (res?.preview) setGuidePreview(res.preview);
                                pushToast(dCopy.guide.sourceUpdatedToast);
                              }}
                            >
                              {dCopy.guide.sourcePickBtn}
                            </Button>

                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={srcMode === "auto"}
                              onClick={() => void applySource("auto")}
                            >
                              {dCopy.guide.sourceResetAutoBtn}
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  <div ref={guideManualCardRef} className="hg-panel shrink-0 overflow-hidden rounded-[3px]">
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/30"
                      onClick={() => {
                        setGuideManualOpen((prev) => {
                          const next = !prev;
                          if (next) {
                            requestAnimationFrame(() => {
                              guideManualCardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                            });
                          }
                          return next;
                        });
                      }}
                    >
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">
                          [ APPEND // GUIDE.MD ]
                        </span>
                        <span className="text-[14px] font-medium text-foreground">
                          {dCopy.guide.manualHeading}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[13px] text-muted-foreground tabular-nums">
                        <span>
                          {guideRuleCount > 0
                            ? dCopy.guide.manualCountMeta.replace("{n}", String(guideRuleCount))
                            : dCopy.guide.manualEmptyMeta}
                        </span>
                        <ChevronDown
                          size={ICON_SIZE.sm}
                          strokeWidth={ICON_STROKE}
                          className={`${ICON_CLS.sm} transition-transform ${guideManualOpen ? "rotate-180" : ""}`}
                        />
                      </div>
                    </button>
                    {guideManualOpen && (
                      <div className="flex flex-col gap-2.5 border-t border-border p-3.5">
                        <Textarea
                          className="h-[36vh] min-h-[160px] resize-y rounded-[3px] font-mono text-[13.5px] leading-relaxed"
                          spellCheck={false}
                          value={guideText}
                          onChange={(e) => setGuideText(e.target.value)}
                          placeholder={dCopy.guide.guidePlaceholder}
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          {dCopy.guide.chips.map((chip) => (
                            <Button
                              key={chip.label}
                              type="button"
                              variant="outline"
                              size="xs"
                              className="text-muted-foreground hover:text-foreground"
                              onClick={() => {
                                setGuideText((prev) => {
                                  const trimmed = prev.trim();
                                  if (trimmed.includes(chip.text)) return prev;
                                  return trimmed ? `${trimmed}\n${chip.text}` : chip.text;
                                });
                              }}
                            >
                              {chip.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div ref={guidePreviewCardRef} className="hg-panel shrink-0 overflow-hidden rounded-[3px]">
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-muted/30"
                      onClick={() => {
                        setGuidePreviewOpen((prev) => {
                          const next = !prev;
                          if (next) {
                            requestAnimationFrame(() => {
                              guidePreviewCardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                            });
                          }
                          return next;
                        });
                      }}
                    >
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">
                          [ INJECT // MCP ]
                        </span>
                        <span className="text-[14px] font-medium text-foreground">
                          {dCopy.guide.previewLabel}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[13px] text-muted-foreground tabular-nums">
                        <span>
                          {dCopy.guide.previewMeta.replace(
                            "{n}",
                            String(guidePreview?.length || 0)
                          )}
                        </span>
                        <ChevronDown
                          size={ICON_SIZE.sm}
                          strokeWidth={ICON_STROKE}
                          className={`${ICON_CLS.sm} transition-transform ${guidePreviewOpen ? "rotate-180" : ""}`}
                        />
                      </div>
                    </button>
                    {guidePreviewOpen && (
                      <pre className="h-[46vh] min-h-[200px] overflow-y-auto border-t border-border bg-muted/25 px-3.5 py-2.5 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-foreground select-text">
                        {guidePreview?.instructions || ""}
                      </pre>
                    )}
                  </div>
                </section>
              )}

              {view === "logs" && (
                <section
                  key="logs"
                  className="hg-view-enter hg-page-flow-wide flex h-full flex-col gap-3"
                >
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                      [ 08 // LOGS ]
                    </span>
                    <div className="inline-flex h-8 items-center rounded-[2px] border border-border bg-card p-0.5">
                      {[
                        { id: "audit", label: dCopy.logs.audit },
                        { id: "tunnel", label: dCopy.logs.tunnel },
                        { id: "backend", label: dCopy.logs.backend },
                      ].map((s) => (
                        <Button
                          key={s.id}
                          type="button"
                          variant={logSource === s.id ? "default" : "ghost"}
                          size="xs"
                          className="h-full"
                          onClick={() => setLogSource(s.id)}
                        >
                          {s.label}
                        </Button>
                      ))}
                    </div>
                    <Button
                      size="xs"
                      className={cn("h-8 shrink-0", logSource !== "audit" && "invisible pointer-events-none")}
                      tabIndex={logSource === "audit" ? 0 : -1}
                      aria-hidden={logSource !== "audit" ? true : undefined}
                      variant={agentsOnly ? "default" : "outline"}
                      aria-pressed={agentsOnly}
                      onClick={() => {
                        if (logSource === "audit") setAgentsOnly((active) => !active);
                      }}
                    >
                      {dCopy.logs.agentsFilter}
                    </Button>
                    <Input
                      type="search"
                      className="h-8 max-w-[190px] text-[13.5px]"
                      placeholder={dCopy.logs.searchPlaceholder}
                      value={logKeyword}
                      onChange={(e) => setLogKeyword(e.target.value)}
                    />
                    <div className="ml-auto flex items-center gap-1">
                      {logMeta.truncated && (
                        <span className="mr-1 font-mono text-[13px] tabular-nums text-muted-foreground">
                          {logRecords.length}/{logMeta.totalCount}
                        </span>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-8 gap-1"
                        onClick={() => {
                          const nextNewest = !logNewestFirst;
                          logNewestFirstRef.current = nextNewest;
                          followTailRef.current = true;
                          setLogNewestFirst(nextNewest);
                          setFollowTail(true);
                          requestAnimationFrame(() => {
                            if (logBodyRef.current) {
                              logBodyRef.current.scrollTop = nextNewest
                                ? 0
                                : logBodyRef.current.scrollHeight;
                            }
                          });
                        }}
                      >
                        <ArrowDownUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                        <span>{logNewestFirst ? dCopy.logs.sortNewest : dCopy.logs.sortOldest}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-8"
                        onClick={async () => {
                          try {
                            await api.invoke("copyText", {
                              text: displayedLogs.map((r) => r.raw || r.message).join("\n"),
                            });
                            pushToast(dCopy.logs.copiedToast);
                          } catch (err) {
                            pushToast(err?.message || String(err), true);
                          }
                        }}
                      >
                        {dCopy.logs.copyBtn}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-8"
                        onClick={async () => {
                          try {
                            await api.invoke("clearLogs", { source: logSource });
                            clearLogsCache(logSource);
                            await loadLogs(logSource);
                            pushToast(dCopy.logs.clearedToast);
                          } catch (err) {
                            pushToast(err?.message || String(err), true);
                          }
                        }}
                      >
                        {dCopy.logs.clearBtn}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-8"
                        onClick={() =>
                          api
                            .invoke("openPath", {
                              which: logSource === "audit" ? "audit" : "logs",
                            })
                            .catch((err) => pushToast(err?.message || String(err), true))
                        }
                      >
                        {dCopy.logs.dirBtn}
                      </Button>
                    </div>
                  </div>

                  <div className="hg-panel relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[3px]">
                    {!followTail && (
                      <div className="absolute right-3 bottom-3 z-10 flex items-center gap-2 rounded-[3px] border border-border bg-popover px-3 py-1.5 text-[13px] shadow-sm">
                        <span className="text-muted-foreground">{dCopy.logs.pausedScroll}</span>
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto p-0"
                          onClick={() => {
                            followTailRef.current = true;
                            setFollowTail(true);
                            if (logBodyRef.current) {
                              logBodyRef.current.scrollTop = logNewestFirst
                                ? 0
                                : logBodyRef.current.scrollHeight;
                            }
                          }}
                        >
                          {dCopy.logs.jumpLatest}
                        </Button>
                      </div>
                    )}
                    <div
                      ref={attachLogBodyRef}
                      className="flex-1 overflow-y-auto p-3.5 font-mono text-[13px] leading-relaxed select-text"
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        logScrollHeightRef.current = el.scrollHeight;
                        const atLatest = logNewestFirst
                          ? el.scrollTop <= 24
                          : el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
                        setFollowTail(atLatest);
                      }}
                    >
                      {displayedLogs.length === 0 ? (
                        <div className="text-muted-foreground">
                          {logLoading ? dCopy.library.loadingList || "正在加载..." : dCopy.logs.empty}
                        </div>
                      ) : (
                        displayedLogs.map((r) =>
                          r.auditMeta ? (
                            <div
                              key={r.id}
                              className="grid grid-cols-[64px_38px_104px_156px_64px_minmax(0,1fr)] items-baseline gap-x-2.5 py-0.5 hover:bg-muted/35"
                              title={
                                r.auditMeta.description
                                  ? `${r.auditMeta.label} (${r.auditMeta.tool}) — ${r.auditMeta.description}`
                                  : r.auditMeta.tool
                              }
                            >
                              <span className="font-mono text-muted-foreground tabular-nums">
                                {r.time ? formatShortTime(r.time) : ""}
                              </span>
                              <span
                                className={`font-semibold ${
                                  r.level === "error"
                                    ? "text-destructive"
                                    : "text-[#b8821e] dark:text-[#dfb053]"
                                }`}
                              >
                                {r.level === "error" ? dCopy.logs.levelError : dCopy.logs.levelInfo}
                              </span>
                              <span
                                className="truncate font-sans text-foreground"
                                title={
                                  r.auditMeta.description
                                    ? `${r.auditMeta.label} — ${r.auditMeta.description}`
                                    : r.auditMeta.label
                                }
                              >
                                {r.auditMeta.label}
                              </span>
                              <span
                                className="truncate font-mono text-muted-foreground"
                                title={r.auditMeta.description || r.auditMeta.tool}
                              >
                                [{r.auditMeta.tool}]
                              </span>
                              <span className="text-right font-mono text-foreground/85 tabular-nums">
                                {r.auditMeta.durationText}
                              </span>
                              <span className="truncate font-sans text-muted-foreground">
                                {r.auditMeta.authText}
                              </span>
                            </div>
                          ) : (
                            <div key={r.id} className="break-all py-0.5">
                              {r.time && (
                                <span className="mr-2 text-muted-foreground">
                                  {formatShortTime(r.time)}
                                </span>
                              )}
                              <span
                                className={`mr-2 font-semibold ${
                                  r.level === "error"
                                    ? "text-destructive"
                                    : "text-[#b8821e] dark:text-[#dfb053]"
                                }`}
                              >
                                {r.level === "error" ? dCopy.logs.levelError : dCopy.logs.levelInfo}
                              </span>
                              <span>{r.message}</span>
                            </div>
                          )
                        )
                      )}
                    </div>
                  </div>
                </section>
              )}

              {view === "settings" && (
                <section
                  key="settings"
                  className="hg-view-enter hg-page-flow flex h-full flex-col gap-4 overflow-y-auto"
                >
                  <div className="flex shrink-0 items-baseline gap-2.5 border-b border-border pb-2.5">
                    <span className="font-mono text-[13px] text-muted-foreground">
                      [ SYS // CONFIG ]
                    </span>
                    <h2 className="text-[16px] font-semibold">{dCopy.settings.heading}</h2>
                  </div>

                  {/* Block 01: Display & Language */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 01 // DISPLAY ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secDisplay}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <DeviceIconPicker lang={state.settings.language || "auto"} />
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.languageLabel}</span>
                        <Select
                          value={normalizeUiLocale(state.settings.language, "auto") || "auto"}
                          onValueChange={(value) => updateSetting({ language: value })}
                        >
                          <SelectTrigger
                            size="default"
                            aria-label={dCopy.settings.languageLabel}
                            className="h-8 w-[262px] shrink-0 rounded-[2px] font-sans text-[13.5px]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent align="end" className="rounded-[2px]">
                            <SelectItem value="auto">{UI_COPY.lang.auto}</SelectItem>
                            <SelectItem value="zh">简体中文</SelectItem>
                            <SelectItem value="zh-Hant">繁體中文</SelectItem>
                            <SelectItem value="en">English</SelectItem>
                            <SelectItem value="ja">日本語</SelectItem>
                            <SelectItem value="es">Español</SelectItem>
                            <SelectItem value="ko">한국어</SelectItem>
                            <SelectItem value="fr">Français</SelectItem>
                            <SelectItem value="de">Deutsch</SelectItem>
                            <SelectItem value="pt">Português</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.appearanceLabel}</span>
                        <div className="inline-grid h-8 shrink-0 grid-flow-col auto-cols-[minmax(64px,1fr)] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "auto", label: UI_COPY.theme.auto },
                            { id: "light", label: UI_COPY.theme.light },
                            { id: "dark", label: UI_COPY.theme.dark },
                          ].map((t) => (
                            <Button
                              key={t.id}
                              type="button"
                              variant={state.settings.theme === t.id ? "default" : "ghost"}
                              size="xs"
                              className="h-full w-full px-1.5"
                              onClick={() => updateSetting({ theme: t.id })}
                            >
                              {t.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span className="shrink-0 text-[14px] text-foreground">
                            {dCopy.settings.liteUiModeLabel}
                          </span>
                          {(state.settings.liteUiMode || "auto") === "auto" && (
                            <span className="hidden truncate font-mono text-[13px] text-muted-foreground min-[900px]:inline">
                              {state.performance?.autoLiteRecommended
                                ? dCopy.settings.liteUiAutoActiveTag
                                : state.performance?.hardwareAccelerated
                                ? dCopy.settings.liteUiAutoHardwareTag
                                : ""}
                            </span>
                          )}
                        </div>
                        <div className="inline-grid h-8 shrink-0 grid-flow-col auto-cols-[minmax(64px,1fr)] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "auto", label: dCopy.settings.liteUiAuto },
                            { id: "on", label: dCopy.settings.liteUiOn },
                            { id: "off", label: dCopy.settings.liteUiOff },
                          ].map((m) => (
                            <Button
                              key={m.id}
                              type="button"
                              variant={(state.settings.liteUiMode || "auto") === m.id ? "default" : "ghost"}
                              size="xs"
                              className="h-full w-full px-1.5"
                              onClick={() => updateSetting({ liteUiMode: m.id })}
                            >
                              {m.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Block 02: Startup & Tray Behavior */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 02 // STARTUP ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secStartup}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.autoConnectLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.autoConnect)}
                          onCheckedChange={(checked) => updateSetting({ autoConnect: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.launchAtStartupLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.launchAtStartup)}
                          onCheckedChange={(checked) => updateSetting({ launchAtStartup: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.silentStartupLabel}</span>
                        <Switch
                          checked={Boolean(state.settings.silentStartup)}
                          onCheckedChange={(checked) => updateSetting({ silentStartup: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.lightweightCloseLabel}</span>
                        <Switch
                          checked={state.settings.lightweightModeOnClose !== false}
                          onCheckedChange={(checked) =>
                            updateSetting({ lightweightModeOnClose: checked })
                          }
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.allowLanAccessLabel}</span>
                        <Switch
                          checked={state.settings.allowLanAccess !== false}
                          onCheckedChange={(checked) => updateSetting({ allowLanAccess: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">
                          {dCopy.settings.agyOfficialAcpOnlyLabel}
                        </span>
                        <Switch
                          checked={Boolean(state.settings.antigravityOfficialAcpOnly)}
                          onCheckedChange={async (checked) => {
                            const ok = await updateSetting({ antigravityOfficialAcpOnly: checked });
                            if (ok) {
                              pushToast(
                                checked
                                  ? dCopy.settings.agyOfficialAcpOnlyOnToast
                                  : dCopy.settings.agyOfficialAcpOnlyOffToast
                              );
                            }
                          }}
                        />
                      </div>
                      {state.platform === "win32" && (
                        <div className="flex h-12 items-center justify-between gap-3">
                          <span className="text-[14px] text-foreground">{dCopy.settings.defaultShellLabel}</span>
                          <Select
                            value={state.settings.defaultShell || "auto"}
                            onValueChange={(value) => updateSetting({ defaultShell: value })}
                          >
                            <SelectTrigger
                              size="default"
                              className="h-8 w-[262px] shrink-0 rounded-[2px] font-mono text-[13.5px]"
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent align="end" className="rounded-[2px]">
                              <SelectItem value="auto">{dCopy.settings.defaultShellAuto}</SelectItem>
                              <SelectItem value="pwsh">{dCopy.settings.defaultShellPwsh}</SelectItem>
                              <SelectItem value="powershell">{dCopy.settings.defaultShellPowershell}</SelectItem>
                              <SelectItem value="cmd">{dCopy.settings.defaultShellCmd}</SelectItem>
                              <SelectItem value="gitbash">{dCopy.settings.defaultShellGitbash}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Block 03: Access Key */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[13px] text-muted-foreground">[ 03 // AUTH ]</span>
                        <span className="text-[14px] font-semibold text-foreground">{dCopy.settings.secAuth}</span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.fixedKeyLabel}</span>
                        <div
                          data-secret-scope="key"
                          tabIndex={-1}
                          onBlur={(e) => {
                            if (showKeyInput && !e.currentTarget.contains(e.relatedTarget)) {
                              setShowKeyInput(false);
                            }
                          }}
                          className="flex items-center gap-1.5 outline-none"
                        >
                          <div className="relative">
                            <Input
                              type={showKeyInput ? "text" : "password"}
                              className={`h-8 w-[192px] pr-8 text-[13.5px] ${
                                showKeyInput ? "font-mono" : "font-sans tracking-wider"
                              }`}
                              placeholder={dCopy.settings.fixedKeyPlaceholder}
                              value={secretDraft}
                              onChange={(e) => setSecretDraft(e.target.value)}
                              onBlur={commitSecretDraft}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="absolute top-1/2 right-2 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                              aria-label={showKeyInput ? dCopy.connect.hideSecret : dCopy.connect.showSecret}
                              onClick={() => setShowKeyInput((v) => !v)}
                            >
                              {showKeyInput ? (
                                <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              ) : (
                                <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              )}
                            </button>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className={getModShortBtnClass(dCopy.connect.randomBtn)}
                            onClick={async () => {
                              const ok = await updateSetting({ randomizeSecretKey: true });
                              if (ok) pushToast(dCopy.connect.keyRandomizedToast);
                            }}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.connect.rotateKey}</span>
                        <Switch
                          checked={Boolean(state.settings.rotateKeyEachSession)}
                          onCheckedChange={(checked) => updateSetting({ rotateKeyEachSession: checked })}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.settings.publicShareLabel}</span>
                        <Switch
                          checked={state.settings.allowPublicShare !== false}
                          onCheckedChange={async (checked) => {
                            const ok = await updateSetting({ allowPublicShare: checked });
                            if (ok) {
                              pushToast(
                                checked ? dCopy.settings.publicShareOnToast : dCopy.settings.publicShareOffToast
                              );
                              void loadPublicShareStats();
                            }
                          }}
                        />
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <div className="flex items-baseline gap-2">
                          <span className="text-[14px] text-foreground">{dCopy.settings.publicShareActive}</span>
                          <span className="font-mono text-[13px] tabular-nums text-muted-foreground">
                            {publicShareStats.activeCount}
                          </span>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="w-[128px] justify-center"
                          disabled={revokingAllShares || publicShareStats.activeCount === 0}
                          onClick={async () => {
                            setRevokingAllShares(true);
                            try {
                              const res = await api.invoke("revokeAllPublicShares");
                              if (res?.ok) {
                                pushToast(
                                  String(dCopy.settings.publicShareRevokedToast || "Revoked {n}").replace(
                                    "{n}",
                                    String(res.revokedCount ?? 0)
                                  )
                                );
                                await loadPublicShareStats();
                              }
                            } catch (err) {
                              pushToast(err?.message || String(err), true);
                            } finally {
                              setRevokingAllShares(false);
                            }
                          }}
                        >
                          {dCopy.settings.publicShareRevokeAll}
                        </Button>
                      </div>
                    </div>
                  </div>

                  {/* Block 04: Cloudflare Custom Domain */}
                  <div data-settings-sec="cloudflare" className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex min-w-0 items-baseline gap-2.5">
                        <span className="shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground">[ 04 // CLOUDFLARE ]</span>
                        <span className="truncate whitespace-nowrap text-[14px] font-semibold text-foreground">{dCopy.settings.secCloudflare}</span>
                        <span className="hidden shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground min-[940px]:inline">
                          {state.settings.cfAuthAuthorized
                            ? state.settings.cfAuthZoneName
                              ? `${dCopy.settings.cfAuthorized} · ${state.settings.cfAuthZoneName}`
                              : dCopy.settings.cfAuthorized
                            : dCopy.settings.cfUnauthorized}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                          <Button
                            type="button"
                            variant="default"
                            size="xs"
                            className="w-[128px] px-2"
                            onClick={() =>
                              api.invoke("openExternalUrl", {
                                url: state.settings.cfAuthLoginUrl,
                              })
                            }
                          >
                            <span>{dCopy.settings.cfOpenAuthPage}</span>
                            <ArrowUpRight
                              size={ICON_SIZE.xs}
                              strokeWidth={ICON_STROKE}
                              className={ICON_CLS.xs}
                            />
                          </Button>
                        )}
                        {cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl) ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="w-[128px] px-2"
                            onClick={() => void api.invoke("cancelCloudflareAuth")}
                          >
                            {dCopy.connect.cancelBtn}
                          </Button>
                        ) : (
                          <>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="w-[128px] px-2"
                              onClick={() => pushToast(dCopy.settings.cfGuideSteps, false, 5000)}
                            >
                              {dCopy.settings.cfGuideBtn}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="w-[128px] px-2"
                              onClick={() =>
                                void startCfAuth(Boolean(state.settings.cfAuthAuthorized))
                              }
                            >
                              {state.settings.cfAuthAuthorized ? dCopy.settings.cfReauthBtn : dCopy.settings.cfGoAuthBtn}
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                    {(cfAuthorizing || Boolean(state.settings.cfAuthLoginUrl)) && state.settings.cfAuthLoginUrl && (
                      <div className="border-b border-border bg-muted/40 px-4 py-2 text-[13px] text-muted-foreground">
                        {dCopy.settings.cfContinuePickHint}
                      </div>
                    )}
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span className="shrink-0 text-[14px] text-foreground">
                            {dCopy.settings.cfPrefixLabel}
                          </span>
                          {state.settings.cfAuthZoneName && (
                            <span className="truncate font-mono text-[13px] text-muted-foreground">
                              .{state.settings.cfAuthZoneName}
                            </span>
                          )}
                        </div>
                        <div className="flex w-[262px] shrink-0 items-center gap-1.5">
                          <Input
                            type="text"
                            className="h-8 w-[192px] font-mono text-[13.5px]"
                            placeholder={state.settings.defaultCfAuthPrefix || "mcp-device"}
                            value={cfPrefixDraft}
                            onChange={(e) => setCfPrefixDraft(e.target.value)}
                            onBlur={() => {
                              if (
                                cfPrefixDraft.trim() !== deriveCfPrefix(state.settings)
                              ) {
                                void commitCfPrefix();
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") e.currentTarget.blur();
                            }}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className={getModShortBtnClass(dCopy.connect.randomBtn)}
                            onClick={() => void randomizeCfPrefix()}
                          >
                            {dCopy.connect.randomBtn}
                          </Button>
                        </div>
                      </div>
                      {!state.settings.cfAuthZoneName && (
                        <div className="flex h-12 items-center justify-between gap-3">
                          <span className="text-[14px] text-foreground">
                            {dCopy.settings.cfManualHostLabel}
                          </span>
                          <Input
                            type="text"
                            className="h-8 w-[262px] font-mono text-[13.5px]"
                            placeholder={dCopy.settings.cfManualHostPlaceholder}
                            value={cfHostDraft}
                            onChange={(e) => setCfHostDraft(e.target.value)}
                            onBlur={() => {
                              if (cfHostDraft.trim() !== (state.settings.cfAuthHostname || "")) {
                                void updateSetting({ cfAuthHostname: cfHostDraft.trim() });
                                pushToast(dCopy.settings.cfHostSavedToast);
                              }
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Block 05: Custom FRP Tunnel */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex min-w-0 items-baseline gap-2.5">
                        <span className="shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground">[ 05 // FRP ]</span>
                        <span className="truncate whitespace-nowrap text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secFrp}
                        </span>
                        <span className="hidden shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground min-[940px]:inline">
                          {state.settings.frpConfigured ? dCopy.settings.frpConfigured : dCopy.settings.frpUnconfigured}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="w-[128px] px-2"
                          onClick={() => void copyFrpAgentPrompt()}
                        >
                          {dCopy.settings.frpCopyAgentPromptBtn}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="w-[128px] px-2"
                          disabled={frpTesting}
                          onClick={async () => {
                            setFrpTesting(true);
                            try {
                              const res = await api.invoke("testFrpConnection", {
                                serverAddr: frpDraft.frpServerAddr.trim(),
                                serverPort: parseInt(frpDraft.frpServerPort, 10) || 7000,
                              });
                              if (res?.ok) {
                                pushToast(dCopy.settings.frpReachableToast.replace("{ms}", String(res.latencyMs)));
                              } else {
                                pushToast(res?.error || dCopy.settings.frpUnreachableToast, true);
                              }
                            } catch (err) {
                              pushToast(err.message || String(err), true);
                            } finally {
                              setFrpTesting(false);
                            }
                          }}
                        >
                          {frpTesting ? dCopy.settings.frpTestingBtn : dCopy.settings.frpTestBtn}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="w-[128px] px-2"
                          onClick={async () => {
                            try {
                              const found = await api.invoke("importFrpConfigFile");
                              await applyImportedFrp(found);
                            } catch (err) {
                              pushToast(err.message || String(err), true);
                            }
                          }}
                        >
                          {dCopy.settings.frpImportFileBtn}
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpAddrPortLabel}</span>
                        <div className="flex w-[262px] items-center gap-1.5">
                          <Input
                            type="text"
                            className="h-8 min-w-0 flex-1 font-mono text-[13.5px]"
                            placeholder="frp.example.com"
                            value={frpDraft.frpServerAddr}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpServerAddr: e.target.value }))
                            }
                            onBlur={() => {
                              const v = frpDraft.frpServerAddr.trim();
                              if (v !== (state.settings.frpServerAddr || "")) {
                                void updateSetting({ frpServerAddr: v });
                                pushToast(dCopy.settings.frpAddrSavedToast);
                              }
                            }}
                          />
                          <Input
                            type="text"
                            className="h-8 w-[64px] shrink-0 font-mono text-[13.5px]"
                            placeholder="7000"
                            value={frpDraft.frpServerPort}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpServerPort: e.target.value }))
                            }
                            onBlur={() => {
                              const n = parseInt(frpDraft.frpServerPort, 10) || 7000;
                              if (n !== (state.settings.frpServerPort || 7000)) {
                                void updateSetting({ frpServerPort: n });
                                pushToast(dCopy.settings.frpPortSavedToast);
                              }
                            }}
                          />
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpTokenLabel}</span>
                        <div
                          data-secret-scope="frp"
                          tabIndex={-1}
                          onBlur={(e) => {
                            if (showFrpToken && !e.currentTarget.contains(e.relatedTarget)) {
                              setShowFrpToken(false);
                            }
                          }}
                          className="relative flex w-[262px] items-center outline-none"
                        >
                          <Input
                            type={showFrpToken ? "text" : "password"}
                            className={`h-8 w-full pr-8 text-[13.5px] ${
                              showFrpToken ? "font-mono" : "font-sans tracking-wider"
                            }`}
                            placeholder={dCopy.settings.frpTokenPlaceholder}
                            value={frpDraft.frpAuthToken}
                            onChange={(e) =>
                              setFrpDraft((p) => ({ ...p, frpAuthToken: e.target.value }))
                            }
                            onBlur={() => {
                              const v = frpDraft.frpAuthToken.trim();
                              if (v !== (state.settings.frpAuthToken || "")) {
                                void updateSetting({ frpAuthToken: v });
                                pushToast(dCopy.settings.frpTokenSavedToast);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                            aria-label={showFrpToken ? dCopy.settings.frpHideToken : dCopy.settings.frpShowToken}
                            onClick={() => setShowFrpToken((v) => !v)}
                          >
                            {showFrpToken ? (
                              <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                            ) : (
                              <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                            )}
                          </button>
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpProtoPortLabel}</span>
                        <div className="flex w-[262px] items-center gap-1.5">
                          <div className="inline-grid h-8 shrink-0 grid-flow-col auto-cols-[48px] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                            {[
                              { id: "http", label: "HTTP" },
                              { id: "tcp", label: "TCP" },
                            ].map((m) => (
                              <Button
                                key={m.id}
                                type="button"
                                variant={frpDraft.frpProxyType === m.id ? "default" : "ghost"}
                                size="xs"
                                className="h-full w-full px-1"
                                onClick={() => {
                                  setFrpDraft((p) => ({ ...p, frpProxyType: m.id }));
                                  void updateSetting({ frpProxyType: m.id });
                                }}
                              >
                                {m.label}
                              </Button>
                            ))}
                          </div>
                          {frpDraft.frpProxyType === "tcp" ? (
                            <Input
                              type="text"
                              className="h-8 min-w-0 flex-1 font-mono text-[13.5px]"
                              placeholder={dCopy.settings.frpRemotePortPlaceholder}
                              value={frpDraft.frpRemotePort}
                              onChange={(e) =>
                                setFrpDraft((p) => ({ ...p, frpRemotePort: e.target.value }))
                              }
                              onBlur={() => {
                                const v = frpDraft.frpRemotePort.trim();
                                if (v !== (state.settings.frpRemotePort || "")) {
                                  void updateSetting({ frpRemotePort: v });
                                  pushToast(dCopy.settings.frpRemotePortSavedToast);
                                }
                              }}
                            />
                          ) : (
                            <Input
                              type="text"
                              className="h-8 min-w-0 flex-1 font-mono text-[13.5px]"
                              placeholder={dCopy.settings.frpDomainPlaceholder}
                              value={frpDraft.frpCustomDomain}
                              onChange={(e) =>
                                setFrpDraft((p) => ({ ...p, frpCustomDomain: e.target.value }))
                              }
                              onBlur={() => {
                                const v = frpDraft.frpCustomDomain.trim();
                                if (v !== (state.settings.frpCustomDomain || "")) {
                                  void updateSetting({ frpCustomDomain: v });
                                  pushToast(dCopy.settings.frpDomainSavedToast);
                                }
                              }}
                            />
                          )}
                        </div>
                      </div>
                      <div className="flex h-12 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.frpPublicUrlLabel}</span>
                        <Input
                          type="text"
                          className="h-8 w-[262px] font-mono text-[13.5px]"
                          placeholder="mcp.example.com"
                          value={frpDraft.frpPublicUrl}
                          onChange={(e) =>
                            setFrpDraft((p) => ({ ...p, frpPublicUrl: e.target.value }))
                          }
                          onBlur={() => {
                            const v = frpDraft.frpPublicUrl.trim();
                            if (v !== (state.settings.frpPublicUrl || "")) {
                              void updateSetting({ frpPublicUrl: v });
                              pushToast(dCopy.settings.frpPublicUrlSavedToast);
                            }
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Block 06: Tailscale Funnel */}
                  <div
                    data-settings-sec="extensions"
                    className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]"
                  >
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex min-w-0 items-baseline gap-2.5">
                        <span className="shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground">
                          [ 06 // TAILSCALE ]
                        </span>
                        <span className="truncate whitespace-nowrap text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secExtensions}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex min-h-12 items-center justify-between gap-3 py-2">
                        <div className="flex min-w-0 items-baseline gap-2.5">
                          <span className="text-[14px] font-medium text-foreground">
                            {dCopy.settings.tsExtTitle}
                          </span>
                          <span className="truncate font-mono text-[13px] text-muted-foreground">
                            {tsStatus.downloading
                              ? dCopy.settings.tsStatusDownloading.replace(
                                  "{p}",
                                  String(Math.round(tsStatus.downloadProgress || 0))
                                )
                              : !tsStatus.installed
                              ? dCopy.settings.tsStatusNotInstalled
                              : tsStatus.fqdn
                              ? dCopy.settings.tsStatusActiveAuth.replace("{fqdn}", tsStatus.fqdn)
                              : tsStatus.binarySource === "bundled"
                              ? dCopy.settings.tsStatusBundled
                              : dCopy.settings.tsStatusInstalled}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {!tsStatus.installed ? (
                            <Button
                              type="button"
                              size="xs"
                              className="w-[128px] justify-center"
                              disabled={Boolean(tsStatus.downloading)}
                              onClick={() => void startTailscaleDownload({ autoStart: false })}
                            >
                              {tsStatus.downloading
                                ? dCopy.settings.tsDownloadingBtn
                                : dCopy.settings.tsDownloadBtn}
                            </Button>
                          ) : tsStatus.binarySource === "bundled" ? (
                            <span className="font-mono text-[13px] text-muted-foreground">
                              {dCopy.settings.tsStatusBundled}
                            </span>
                          ) : tsStatus.binarySource === "env" ? (
                            <span className="font-mono text-[13px] text-muted-foreground">
                              {dCopy.settings.tsEnvManagedTip}
                            </span>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="w-[128px] justify-center"
                              onClick={async () => {
                                try {
                                  const res = await api.invoke("removeTailscaleFunnel");
                                  if (res?.snapshot) setState(res.snapshot);
                                  pushToast(dCopy.settings.tsRemovedToast);
                                } catch (err) {
                                  pushToast(err.message || String(err), true);
                                }
                              }}
                            >
                              {dCopy.settings.tsRemoveBtn}
                            </Button>
                          )}
                        </div>
                      </div>

                      {tsStatus.downloading && (
                        <div className="py-2.5">
                          <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-muted">
                            <div
                              className="h-full bg-[#e0ac42] transition-all duration-150 dark:bg-[#dfb053]"
                              style={{
                                width: `${Math.max(4, Math.min(100, tsStatus.downloadProgress || 0))}%`,
                              }}
                            />
                          </div>
                        </div>
                      )}

                      <div className="flex flex-col">
                        <button
                          type="button"
                          className="flex h-10 w-full cursor-pointer items-center justify-between text-left text-[13px] text-muted-foreground transition-colors hover:text-foreground"
                          onClick={() => setTsAdvancedOpen((v) => !v)}
                        >
                          <span>{dCopy.settings.tsAdvancedBtn}</span>
                          <ChevronDown
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className={`${ICON_CLS.sm} transition-transform ${
                              tsAdvancedOpen ? "rotate-180" : ""
                            }`}
                          />
                        </button>
                        {tsAdvancedOpen && (
                          <div className="flex flex-col divide-y divide-border border-t border-border/70 pb-1">
                            <div className="flex h-12 items-center justify-between gap-3">
                              <span className="text-[14px] text-foreground">
                                {dCopy.settings.tsDomainLabel}
                              </span>
                              <span
                                className="max-w-[262px] truncate font-mono text-[13px] text-muted-foreground select-text"
                                title={tsStatus.fqdn || dCopy.settings.tsDomainPending}
                              >
                                {tsStatus.fqdn || dCopy.settings.tsDomainPending}
                              </span>
                            </div>
                            <div className="flex h-12 items-center justify-between gap-3">
                              <span className="text-[14px] text-foreground">
                                {dCopy.settings.tsHostnameLabel}
                              </span>
                              <Input
                                type="text"
                                className="h-8 w-[262px] font-mono text-[13.5px]"
                                placeholder={dCopy.settings.tsHostnamePlaceholder.replace(
                                  "{name}",
                                  state.settings.tailscaleDefaultHostname || "localmcp"
                                )}
                                value={tsHostnameDraft}
                                onChange={(e) => setTsHostnameDraft(e.target.value)}
                                onBlur={() => {
                                  const v = tsHostnameDraft.trim();
                                  if (v !== (state.settings.tailscaleHostname || "")) {
                                    void updateSetting({ tailscaleHostname: v });
                                    pushToast(dCopy.settings.tsHostnameSavedToast);
                                  }
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") e.currentTarget.blur();
                                }}
                              />
                            </div>
                            <div className="flex h-12 items-center justify-between gap-3">
                              <span className="text-[14px] text-foreground">
                                {dCopy.settings.tsAuthKeyLabel}
                              </span>
                              <div
                                data-secret-scope="ts"
                                tabIndex={-1}
                                onBlur={(e) => {
                                  if (showTsAuthKey && !e.currentTarget.contains(e.relatedTarget)) {
                                    setShowTsAuthKey(false);
                                  }
                                }}
                                className="relative flex w-[262px] items-center outline-none"
                              >
                                <Input
                                  type={showTsAuthKey ? "text" : "password"}
                                  className={`h-8 w-full pr-8 text-[13.5px] ${
                                    showTsAuthKey ? "font-mono" : "font-sans tracking-wider"
                                  }`}
                                  placeholder={dCopy.settings.tsAuthKeyPlaceholder}
                                  value={tsAuthKeyDraft}
                                  onChange={(e) => setTsAuthKeyDraft(e.target.value)}
                                  onBlur={() => {
                                    const v = tsAuthKeyDraft.trim();
                                    if (v !== (state.settings.tailscaleAuthKey || "")) {
                                      void updateSetting({ tailscaleAuthKey: v });
                                      pushToast(dCopy.settings.tsAuthKeySavedToast);
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") e.currentTarget.blur();
                                  }}
                                />
                                <button
                                  type="button"
                                  className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                                  aria-label={
                                    showTsAuthKey
                                      ? dCopy.settings.tsHideAuthKey
                                      : dCopy.settings.tsShowAuthKey
                                  }
                                  onClick={() => setShowTsAuthKey((v) => !v)}
                                >
                                  {showTsAuthKey ? (
                                    <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                  ) : (
                                    <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                  )}
                                </button>
                              </div>
                            </div>
                            <div className="flex h-12 items-center justify-between gap-3">
                              <span className="text-[14px] text-foreground">
                                {dCopy.settings.tsDisableExpiryLabel}
                              </span>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className="w-[128px] justify-center gap-1"
                                onClick={() =>
                                  api.invoke("openExternalUrl", {
                                    url:
                                      tsStatus.machinesAdminUrl ||
                                      "https://login.tailscale.com/admin/machines",
                                  })
                                }
                              >
                                <span>{dCopy.settings.tsOpenMachinesBtn}</span>
                                <ArrowUpRight
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className={ICON_CLS.xs}
                                />
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                </section>
              )}

              {view === "about" && (
                <section
                  key="about"
                  className="hg-view-enter hg-page-flow flex h-full flex-col gap-3.5 overflow-y-auto"
                >
                  <div className="flex shrink-0 items-baseline gap-2.5 border-b border-border pb-2.5">
                    <span className="font-mono text-[13px] text-muted-foreground">
                      [ SYS // ABOUT ]
                    </span>
                    <h2 className="text-[16px] font-semibold">{dCopy.about.heading}</h2>
                  </div>

                  {/* Block 1 & 2: Brand Hero + Update Controls & Dynamic Release Notes */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <span className="block h-[2px] w-full bg-[var(--hg-accent)]" />
                    <div className="flex items-start justify-between gap-4 px-4 py-3.5">
                      <div className="flex min-w-0 flex-1 items-center gap-4">
                        <span className="hg-accent-chip inline-flex size-12 shrink-0 items-center justify-center rounded-[3px] border border-foreground/15">
                          <Terminal size={24} strokeWidth={ICON_STROKE_BRAND} />
                        </span>
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex flex-wrap items-baseline gap-2">
                            <span className="font-sans text-[18px] font-bold tracking-tight text-foreground">
                              {UI_COPY.brand.name}
                            </span>
                            {UI_COPY.brand.name !== "LocalMCP" && (
                              <span className="font-mono text-[14px] font-semibold tracking-tight text-muted-foreground">
                                LocalMCP
                              </span>
                            )}
                          </div>
                          <p className="truncate text-[13.5px] text-muted-foreground">
                            {dCopy.about.tagline}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[13px] text-muted-foreground">
                            <span
                              className="select-text"
                              title={
                                state.updateInfo?.baseVersion &&
                                state.updateInfo.baseVersion !== state.updateInfo.currentVersion
                                  ? `v${state.updateInfo.currentVersion}${dCopy.about.baseVersionPrefix}${state.updateInfo.baseVersion}`
                                  : undefined
                              }
                            >
                              v{state.updateInfo?.currentVersion || "0.2.6"} · {state.platform || "win32"} {state.arch || api?.arch || "x64"} · Apache-2.0
                            </span>
                            {(() => {
                              const st = state.updateInfo?.state || state.updateState || "idle";
                              const stLabel = dCopy.about.stateLabels?.[st] || st;
                              if (st === "idle") return null;
                              return (
                                <span
                                  className={cn(
                                    "rounded-[2px] border px-1.5 py-0.5 text-[13px] leading-none font-medium",
                                    st === "error"
                                      ? "border-destructive/50 bg-destructive/10 text-destructive"
                                      : st === "disabled"
                                      ? "border-border bg-muted/40 text-muted-foreground"
                                      : "border-[var(--hg-accent)]/50 bg-[var(--hg-accent)]/12 text-foreground"
                                  )}
                                >
                                  {stLabel}
                                </span>
                              );
                            })()}
                            {state.updateInfo?.hasUpdate && (
                              <span className="hg-accent-chip rounded-[2px] px-1.5 py-0.5 text-[13px] leading-none font-semibold">
                                {dCopy.about.newVersionPrefix}{state.updateInfo.latestVersion}
                              </span>
                            )}
                            {state.updateInfo?.hasUpdate &&
                              (state.updateInfo.updateMode === "hot" ||
                                state.updateInfo.updateMode === "full") && (
                                <span
                                  className={cn(
                                    "rounded-[2px] border px-1.5 py-0.5 text-[13px] leading-none",
                                    state.updateInfo.updateMode === "hot"
                                      ? "border-[#dfb053]/50 bg-[#dfb053]/10 text-foreground"
                                      : "border-border bg-muted/50 text-muted-foreground"
                                  )}
                                >
                                  {(() => {
                                    const sizeText = formatUpdateBadgeMb(state.updateInfo.expectedBytes);
                                    if (state.updateInfo.updateMode === "hot") {
                                      return sizeText
                                        ? dCopy.about.updateModeHotWithSize.replace("{size}", sizeText)
                                        : dCopy.about.updateModeHot;
                                    }
                                    return sizeText
                                      ? dCopy.about.updateModeFullWithSize.replace("{size}", sizeText)
                                      : dCopy.about.updateModeFull;
                                  })()}
                                </span>
                              )}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {(state.settings?.updatePolicy || "auto_hot_notify_restart") !== "disabled" &&
                        (state.updateInfo?.hasUpdate ||
                          state.updateInfo?.needsFullInstaller ||
                          state.updateInfo?.downloading ||
                          state.updateInfo?.retrying ||
                          state.updateInfo?.verifying) ? (
                          state.updateInfo?.verifying ? (
                            <Button
                              type="button"
                              size="sm"
                              disabled
                              className="hg-accent-btn w-[128px] border border-foreground/15 px-2 font-semibold"
                            >
                              <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} animate-spin`} />
                              <span>{dCopy.about.stateLabels?.verifying || "Verifying"}</span>
                            </Button>
                          ) : state.updateInfo?.downloading || state.updateInfo?.retrying ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={cancellingDownload}
                              className="w-[128px] px-2 hover:border-destructive/60 hover:bg-destructive/10 hover:text-destructive"
                              onClick={async () => {
                                if (cancellingDownload) return;
                                setCancellingDownload(true);
                                try {
                                  const res = api?.cancelUpdateDownload
                                    ? await api.cancelUpdateDownload()
                                    : await api.invoke("cancelUpdateDownload");
                                  if (res?.snapshot) {
                                    setState(res.snapshot);
                                  }
                                  if (res?.cancelled !== false) {
                                    pushToast(dCopy.about.cancelledDownloadToast);
                                  }
                                } catch (err) {
                                  pushToast(err?.message || String(err), true);
                                } finally {
                                  setCancellingDownload(false);
                                }
                              }}
                            >
                              <Square size={11} strokeWidth={ICON_STROKE} className={ICON_CLS.winSquare} />
                              <span>
                                {cancellingDownload
                                  ? dCopy.about.cancellingDownloadBtn
                                  : dCopy.about.cancelDownloadBtn}
                              </span>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              className="hg-accent-btn w-[128px] border border-foreground/15 px-2 font-semibold"
                              onClick={async () => {
                                try {
                                  const activeCount = Number(
                                    state.updateInfo?.activeTaskCount ?? state.activeTaskCount ?? 0
                                  );
                                  let confirmedForce = false;
                                  if (activeCount > 0) {
                                    const ok = window.confirm(
                                      dCopy.about.activeTasksConfirm.replace("{n}", String(activeCount))
                                    );
                                    if (!ok) return;
                                    confirmedForce = true;
                                  }
                                  const res = await api.invoke("installUpdate", {
                                    force: confirmedForce,
                                    confirmed: confirmedForce,
                                    forceFull: Boolean(
                                      !state.updateInfo?.hasUpdate &&
                                        state.updateInfo?.needsFullInstaller
                                    ),
                                  });
                                  if (res?.cancelled) {
                                    return;
                                  } else if (res?.deferred) {
                                    pushToast(
                                      dCopy.about.activeTasksWarning.replace(
                                        "{n}",
                                        String(res.activeTaskCount || activeCount)
                                      ),
                                      true
                                    );
                                  } else if (res?.inPlace) {
                                    pushToast(dCopy.about.inPlaceUpdatedToast.replace("{ver}", res.version));
                                  } else if (res?.hotApplied || res?.fastSwap) {
                                    setApplyingCutoverVer(
                                      String(state.updateInfo?.latestVersion || state.appVersion || "")
                                    );
                                    pushToast(dCopy.about.restartingToast);
                                  } else if (res?.launchedInstaller) {
                                    setApplyingCutoverVer(
                                      String(state.updateInfo?.latestVersion || state.appVersion || "")
                                    );
                                    pushToast(
                                      res?.silent
                                        ? dCopy.about.silentInstallingToast
                                        : dCopy.about.autoInstallingToast
                                    );
                                  } else {
                                    pushToast(dCopy.about.openedInstallerToast);
                                  }
                                } catch (err) {
                                  pushToast(err?.message || String(err), true);
                                }
                              }}
                            >
                              <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              <span>
                                {state.updateInfo?.hasUpdate
                                  ? state.updateInfo?.readyToApply
                                    ? dCopy.about.applyReadyBtn
                                    : dCopy.about.updateNowBtn
                                  : dCopy.about.repairInstallerBtn}
                              </span>
                            </Button>
                          )
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="w-[128px] px-2"
                            disabled={
                              Boolean(state.updateInfo?.checking) ||
                              (state.settings?.updatePolicy || "auto_hot_notify_restart") === "disabled"
                            }
                            onClick={async () => {
                              const info = await api.invoke("checkUpdates");
                              if (info?.error) {
                                pushToast(info.error, true);
                              } else if (info?.hasUpdate) {
                                pushToast(dCopy.about.foundUpdateToast.replace("{ver}", info.latestVersion));
                              } else {
                                pushToast(dCopy.about.upToDateToast);
                              }
                            }}
                          >
                            <RefreshCw
                              size={ICON_SIZE.sm}
                              strokeWidth={ICON_STROKE}
                              className={cn(ICON_CLS.sm, state.updateInfo?.checking && "animate-spin")}
                            />
                            <span>
                              {state.updateInfo?.checking ? dCopy.about.checkingBtn : dCopy.about.checkBtn}
                            </span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-[128px] px-2"
                          onClick={async () => {
                            const ver = state.updateInfo?.currentVersion || "0.2.5";
                            const baseVer = state.updateInfo?.baseVersion;
                            const verStr =
                              baseVer && baseVer !== ver ? `v${ver} (base v${baseVer})` : `v${ver}`;
                            const plat = state.platform || "unknown";
                            const arch = state.arch || api?.arch || "unknown";
                            const mode = state.mode || "unknown";
                            const infoText = `LocalMCP ${verStr}\nPlatform: ${plat} ${arch}\nMode: ${mode}`;
                            await api.invoke("copyText", { text: infoText });
                            setCopiedInfoFlag(true);
                            pushToast(dCopy.about.copiedInfoToast);
                            setTimeout(() => setCopiedInfoFlag(false), 1600);
                          }}
                        >
                          {copiedInfoFlag ? (
                            <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE_CHECK} className={ICON_CLS.sm} />
                          ) : (
                            <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                          )}
                          <span>{copiedInfoFlag ? dCopy.about.copiedInfoBtn : dCopy.about.copyInfoBtn}</span>
                        </Button>
                      </div>
                    </div>

                    <div className="flex flex-col divide-y divide-border border-t border-border px-4">
                      <div className="flex h-11 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.about.channelLabel}</span>
                        <div className="inline-grid h-8 w-[262px] shrink-0 grid-cols-[128px_128px] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "stable", label: dCopy.about.channelStable },
                            { id: "preview", label: dCopy.about.channelPreview },
                          ].map((opt) => {
                            const activeChannel =
                              state.settings.updateChannel ||
                              state.updateChannel ||
                              (/-(?:alpha|beta|rc|preview)\./i.test(String(state.version || "")) ? "preview" : "stable");
                            return (
                              <Button
                                key={opt.id}
                                type="button"
                                variant={activeChannel === opt.id ? "default" : "ghost"}
                                size="xs"
                                className="h-full w-full whitespace-nowrap px-1.5"
                                onClick={() => {
                                  if (activeChannel === opt.id) return;
                                  void updateSetting({ updateChannel: opt.id });
                                  pushToast(dCopy.about.channelUpdatedToast.replace("{channel}", opt.label));
                                }}
                              >
                                {opt.label}
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="flex h-11 items-center justify-between gap-3">
                        <span className="text-[14px] text-foreground">{dCopy.about.policyLabel}</span>
                        <div className="inline-grid h-8 w-[262px] shrink-0 grid-cols-[128px_64px_64px] items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                          {[
                            { id: "auto_hot_notify_restart", label: dCopy.about.policyAuto },
                            { id: "notify_only", label: dCopy.about.policyNotifyOnly },
                            { id: "disabled", label: dCopy.about.policyDisabled },
                          ].map((opt) => {
                            const activePolicy =
                              state.settings.updatePolicy ||
                              (state.settings.autoUpdate === false ? "notify_only" : "auto_hot_notify_restart");
                            return (
                              <Button
                                key={opt.id}
                                type="button"
                                variant={activePolicy === opt.id ? "default" : "ghost"}
                                size="xs"
                                className="h-full w-full overflow-hidden whitespace-nowrap px-1"
                                onClick={() => {
                                  void updateSetting({ updatePolicy: opt.id });
                                  pushToast(dCopy.about.policyUpdatedToast.replace("{policy}", opt.label));
                                }}
                              >
                                {opt.label}
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="flex h-11 items-center justify-between">
                        <span className="text-[14px] text-foreground">{dCopy.about.notifyAgentLabel}</span>
                        <Switch
                          disabled={
                            (state.settings.updatePolicy || "auto_hot_notify_restart") === "disabled"
                          }
                          checked={state.settings.notifyAgentOnUpdate !== false}
                          onCheckedChange={(checked) => {
                            void updateSetting({ notifyAgentOnUpdate: checked });
                            pushToast(checked ? dCopy.about.notifyAgentOnToast : dCopy.about.notifyAgentOffToast);
                          }}
                        />
                      </div>
                      {(state.updateInfo?.downloading || state.updateInfo?.retrying || state.updateInfo?.verifying) && (
                        <div className="flex flex-col gap-2 py-3">
                          <div className="flex items-center justify-between gap-3 text-[13px]">
                            <span className="font-mono text-foreground">
                              {state.updateInfo.verifying
                                ? dCopy.about.precheckStatus || dCopy.about.verifyingStatus
                                : state.updateInfo.retrying
                                ? dCopy.about.retryingStatus
                                : dCopy.about.downloadingStatus}
                            </span>
                            <span className="font-mono text-muted-foreground tabular-nums">
                              {state.updateInfo.verifying
                                ? "100%"
                                : Number(state.updateInfo.totalBytes) > 0
                                ? `${state.updateInfo.downloadProgress || 0}% (${formatUpdateMbValue(
                                    state.updateInfo.downloadedBytes
                                  )} / ${formatUpdateMbValue(state.updateInfo.totalBytes)} MB)`
                                : `${state.updateInfo.downloadProgress || 0}%`}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-muted">
                            {state.updateInfo.verifying ? (
                              <div className="hg-progress-indeterminate h-full w-full" />
                            ) : (
                              <div
                                className="hg-progress-flow h-full bg-[var(--hg-accent)] transition-[width] duration-150"
                                style={{
                                  width: `${Math.max(
                                    0,
                                    Math.min(100, Number(state.updateInfo.downloadProgress) || 0)
                                  )}%`,
                                }}
                              />
                            )}
                          </div>
                          {!state.updateInfo.verifying && (
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[13px] text-muted-foreground">
                              <span className="tabular-nums">
                                {dCopy.about.downloadSpeedLabel.replace(
                                  "{speed}",
                                  formatUpdateSpeed(state.updateInfo.downloadSpeedBytesPerSec)
                                )}
                              </span>
                              <span className="tabular-nums">
                                {(() => {
                                  const etaText = formatUpdateEta(state.updateInfo.downloadEtaSeconds);
                                  return etaText
                                    ? dCopy.about.downloadEtaLabel.replace("{eta}", etaText)
                                    : dCopy.about.downloadEtaUnknown;
                                })()}
                              </span>
                              {state.updateInfo.downloadSource && (
                                <span className="max-w-[240px] truncate">
                                  {dCopy.about.downloadSourceLabel.replace(
                                    "{source}",
                                    formatUpdateSourceLabel(state.updateInfo.downloadSource)
                                  )}
                                </span>
                              )}
                              {(Number(state.updateInfo.downloadRetryAttempt) > 0 ||
                                Number(state.updateInfo.downloadAttempt) > 1) && (
                                <span className="tabular-nums">
                                  {dCopy.about.downloadAttemptLabel.replace(
                                    "{n}",
                                    String(
                                      Number(state.updateInfo.downloadRetryAttempt) ||
                                        Number(state.updateInfo.downloadAttempt) ||
                                        0
                                    )
                                  )}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                      {!state.updateInfo?.downloading &&
                        !state.updateInfo?.retrying &&
                        !state.updateInfo?.verifying &&
                        updateErrorInfo && (
                          <div className="flex flex-col gap-2 py-3" data-update-download-error>
                            <div className="border-l-2 border-destructive/70 pl-3 text-[13.5px] leading-relaxed">
                              <div className="mb-1 font-mono text-[13px] font-semibold text-destructive">
                                {dCopy.about.downloadFailedTitle}
                              </div>
                              <div className="break-words text-muted-foreground">
                                {updateErrorInfo.message || state.updateInfo?.error}
                              </div>
                              {Array.isArray(updateErrorInfo.sources) && updateErrorInfo.sources.length > 1 && (
                                <div className="mt-1 flex flex-col gap-0.5 font-mono text-[13px] text-muted-foreground">
                                  {updateErrorInfo.sources.map((src, idx) => (
                                    <div key={idx} className="break-all">
                                      {formatUpdateSourceLabel(src.url)}: {src.message}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                disabled={retryingUpdateDownload}
                                className="hg-accent-btn min-w-[128px] border border-foreground/15 px-2 font-semibold"
                                onClick={async () => {
                                  if (retryingUpdateDownload) return;
                                  setRetryingUpdateDownload(true);
                                  try {
                                    const res = await api.invoke("retryUpdateDownload", { rotateSource: true });
                                    if (res?.snapshot) {
                                      setState(res.snapshot);
                                    }
                                    if (res && res.ok === false && !res.cancelled) {
                                      pushToast(res.downloadError?.message || res.error || dCopy.about.downloadFailedTitle, true);
                                    }
                                  } catch (err) {
                                    pushToast(err?.message || String(err), true);
                                  } finally {
                                    setRetryingUpdateDownload(false);
                                  }
                                }}
                              >
                                <RefreshCw
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={cn(ICON_CLS.sm, retryingUpdateDownload && "animate-spin")}
                                />
                                <span>{dCopy.about.switchSourceRetryBtn}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-w-[128px] px-2"
                                onClick={() => {
                                  const targetUrl =
                                    updateErrorInfo?.url ||
                                    state.updateInfo?.downloadUrl ||
                                    state.updateInfo?.releaseUrl ||
                                    state.updateInfo?.releasePage ||
                                    "";
                                  if (!targetUrl) {
                                    pushToast(dCopy.about.downloadFailedTitle, true);
                                    return;
                                  }
                                  void api.invoke("openExternalUrl", { url: targetUrl }).catch((err) => {
                                    pushToast(err?.message || String(err), true);
                                  });
                                }}
                              >
                                <ArrowUpRight
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={ICON_CLS.sm}
                                />
                                <span>{dCopy.about.browserDownloadBtn}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-w-[128px] px-2"
                                disabled={!updateChecksumValue}
                                onClick={async () => {
                                  if (!updateChecksumValue) return;
                                  await api.invoke("copyText", { text: updateChecksumValue });
                                  pushToast(dCopy.about.copiedChecksumToast);
                                }}
                              >
                                <Copy
                                  size={ICON_SIZE.sm}
                                  strokeWidth={ICON_STROKE}
                                  className={ICON_CLS.sm}
                                />
                                <span>{dCopy.about.copyChecksumBtn}</span>
                              </Button>
                            </div>
                          </div>
                        )}
                      {!state.updateInfo?.downloading &&
                        !state.updateInfo?.retrying &&
                        !state.updateInfo?.verifying &&
                        showUpdateErrorRow && (
                          <div className="py-3" data-update-check-error>
                            <div className="border-l-2 border-destructive/70 pl-3 text-[13.5px] leading-relaxed">
                              <div className="mb-1 font-mono text-[13px] font-semibold text-destructive">
                                {dCopy.about.updateErrorTitle}
                              </div>
                              <div className="break-words text-muted-foreground">
                                {state.updateInfo.error}
                              </div>
                            </div>
                          </div>
                        )}
                      {state.updateInfo?.state === "ready_to_restart" &&
                        Number(state.updateInfo?.activeTaskCount || state.activeTaskCount || 0) > 0 && (
                          <div className="py-3">
                            <div className="border-l-2 border-[#dfb053] pl-3 text-[13.5px] leading-relaxed text-foreground">
                              {dCopy.about.activeTasksWarning.replace(
                                "{n}",
                                String(state.updateInfo?.activeTaskCount || state.activeTaskCount)
                              )}
                            </div>
                          </div>
                        )}
                      {(state.updateInfo?.justUpdated || state.justUpdated) && (
                        <div className="py-3">
                          {(() => {
                            const receipt = state.updateInfo?.justUpdated || state.justUpdated;
                            const receiptSummary = pickLocalizedSummary(receipt, langPref);
                            const receiptHighlights = pickLocalizedHighlights(receipt, langPref, "", 3);
                            return (
                              <div className="border-l-2 border-[var(--hg-accent)] pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                                <div className="mb-1 font-mono text-[13px] font-semibold text-foreground">
                                  {dCopy.about.justUpdatedTitle.replace("{ver}", receipt.version)}
                                </div>
                                {receiptSummary && <div>{receiptSummary}</div>}
                                {receiptHighlights.map((item, idx) => <div key={idx}>- {item}</div>)}
                              </div>
                            );
                          })()}
                        </div>
                      )}
                      {state.updateInfo?.needsFullInstaller && (
                        <div className="py-3">
                          <div className="border-l-2 border-[var(--hg-accent)] pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                            {dCopy.about.needsFullHint}
                          </div>
                        </div>
                      )}
                      {state.updateInfo?.hasUpdate &&
                        state.updateInfo?.hotFallbackRecommended &&
                        !state.updateInfo?.downloading &&
                        !state.updateInfo?.verifying &&
                        !state.updateInfo?.readyToApply && (
                          <div className="flex items-center justify-between gap-3 py-3">
                            <div className="min-w-0 border-l-2 border-destructive/70 pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                              {dCopy.about.hotFallbackHint}
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="w-[128px] shrink-0 whitespace-nowrap px-2"
                              onClick={async () => {
                                try {
                                  const activeCount = Number(
                                    state.updateInfo?.activeTaskCount ?? state.activeTaskCount ?? 0
                                  );
                                  let confirmedForce = false;
                                  if (activeCount > 0) {
                                    const ok = window.confirm(
                                      dCopy.about.activeTasksConfirm.replace("{n}", String(activeCount))
                                    );
                                    if (!ok) return;
                                    confirmedForce = true;
                                  }
                                  const res = await api.invoke("installUpdate", {
                                    force: confirmedForce,
                                    confirmed: confirmedForce,
                                    forceFull: true,
                                  });
                                  if (res?.cancelled) {
                                    return;
                                  } else if (res?.deferred) {
                                    pushToast(
                                      dCopy.about.activeTasksWarning.replace(
                                        "{n}",
                                        String(res.activeTaskCount || activeCount)
                                      ),
                                      true
                                    );
                                  } else if (res?.hotApplied || res?.fastSwap) {
                                    setApplyingCutoverVer(
                                      String(state.updateInfo?.latestVersion || state.appVersion || "")
                                    );
                                    pushToast(dCopy.about.restartingToast);
                                  } else if (res?.launchedInstaller) {
                                    setApplyingCutoverVer(
                                      String(state.updateInfo?.latestVersion || state.appVersion || "")
                                    );
                                    pushToast(
                                      res?.silent
                                        ? dCopy.about.silentInstallingToast
                                        : dCopy.about.autoInstallingToast
                                    );
                                  } else {
                                    pushToast(dCopy.about.openedInstallerToast);
                                  }
                                } catch (err) {
                                  pushToast(err?.message || String(err), true);
                                }
                              }}
                            >
                              <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              <span>{dCopy.about.useFullInstallerBtn}</span>
                            </Button>
                          </div>
                        )}
                      {state.updateInfo?.hasUpdate &&
                        (localizedUpdateHighlights.length > 0 || localizedNotes.length > 0) && (
                          <div className="py-3">
                            <div className="border-l-2 border-[var(--hg-accent)] pl-3 text-[13.5px] leading-relaxed text-muted-foreground">
                              <div className="mb-1 font-mono text-[13px] text-foreground/85">
                                v{state.updateInfo.latestVersion}
                                {localizedUpdateSummary ? ` · ${localizedUpdateSummary}` : ""}
                              </div>
                              {(localizedUpdateHighlights.length > 0
                                ? localizedUpdateHighlights
                                : localizedNotes.slice(0, 3)
                              ).map((line, i) => (
                                <div key={i}>- {line}</div>
                              ))}
                            </div>
                          </div>
                        )}
                    </div>
                  </div>

                  {/* Block 3: Links & Community */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="shrink-0 whitespace-nowrap font-mono text-[13px] text-muted-foreground">
                          [ COMMUNITY ]
                        </span>
                        <span className="min-w-0 truncate whitespace-nowrap font-mono text-[13px] text-foreground/85">
                          Tong Li (QuietPhoenix) · Apache-2.0
                        </span>
                      </div>
                      <div className="inline-grid w-[262px] shrink-0 grid-cols-[repeat(4,64px)] items-center gap-0.5">
                        {[
                          {
                            key: "github",
                            label: "GitHub",
                            url: "https://github.com/ssesweb/local-mcp",
                            title: dCopy.about.githubRepoTitle,
                            star: false,
                          },
                          {
                            key: "star",
                            label: "Star",
                            url: "https://github.com/ssesweb/local-mcp",
                            star: true,
                          },
                          {
                            key: "blog",
                            label: dCopy.about.blogBtn,
                            url: "https://www.quietphoenix.top",
                            star: false,
                          },
                          {
                            key: "x",
                            label: "X",
                            url: AUTHOR_X_URL,
                            star: false,
                          },
                        ].map((link) => (
                          <Button
                            key={link.key}
                            type="button"
                            variant="outline"
                            size="xs"
                            className="w-full gap-0.5 overflow-hidden px-1 text-muted-foreground hover:text-foreground"
                            title={link.title}
                            onClick={() => api.invoke("openExternalUrl", { url: link.url })}
                          >
                            {link.star && (
                              <Star size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                            )}
                            <span>{link.label}</span>
                            <ArrowUpRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      {[
                        {
                          key: "qq",
                          label: dCopy.about.qqGroupLabel,
                          value: AUTHOR_QQ_GROUP,
                          scanLabel: dCopy.about.scanJoinBtn,
                          onScan: () => {
                            setCommunityQrTab("qq");
                            setManualCommunityOpen(true);
                          },
                          copyText: AUTHOR_QQ_GROUP,
                          copyToast: dCopy.about.copiedQqToast.replace("{val}", AUTHOR_QQ_GROUP),
                        },
                        {
                          key: "wechatAuthor",
                          label: dCopy.about.wechatLabel,
                          value: AUTHOR_WECHAT,
                          scanLabel: dCopy.about.scanWechatBtn,
                          onScan: () => {
                            setCommunityQrTab("wechatAuthor");
                            setManualCommunityOpen(true);
                          },
                          copyText: AUTHOR_WECHAT,
                          copyToast: dCopy.about.copiedWechatToast.replace("{val}", AUTHOR_WECHAT),
                        },
                        {
                          key: "wechatGroup",
                          label: dCopy.about.wechatGroupLabel,
                          value: WECHAT_GROUP_NAME,
                          scanLabel: dCopy.about.scanJoinBtn,
                          onScan: () => {
                            setWechatQrSourceIdx((idx) =>
                              idx >= WECHAT_GROUP_QR_URLS.length ? 0 : idx
                            );
                            setCommunityQrTab("wechat");
                            setManualCommunityOpen(true);
                          },
                          copyText: "",
                          copyToast: "",
                        },
                        {
                          key: "email",
                          label: dCopy.about.emailLabel,
                          value: getAuthorEmail(),
                          scanLabel: dCopy.about.sendEmailBtn,
                          onScan: async () => {
                            try {
                              await api.invoke("openExternalUrl", {
                                url: `mailto:${getAuthorEmail()}`,
                              });
                            } catch (err) {
                              pushToast(err?.message || String(err), true);
                            }
                          },
                          copyText: getAuthorEmail(),
                          copyToast: dCopy.about.copiedEmailToast,
                        },
                      ].map((row) => (
                        <div
                          key={row.key}
                          className="grid h-11 grid-cols-[120px_minmax(0,1fr)_auto] items-center gap-3"
                        >
                          <span className="truncate text-[14px] text-foreground">{row.label}</span>
                          <span className="min-w-0 truncate font-mono text-[13.5px] text-muted-foreground select-text">
                            {row.value}
                          </span>
                          <div className="grid shrink-0 grid-flow-col auto-cols-[minmax(64px,auto)] items-center gap-0.5">
                            {row.onScan && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className="w-full min-w-[64px] px-1.5"
                                onClick={row.onScan}
                              >
                                {row.scanLabel}
                              </Button>
                            )}
                            {row.copyText && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                className="w-full min-w-[64px] px-1.5"
                                onClick={async () => {
                                  await api.invoke("copyText", { text: row.copyText });
                                  pushToast(row.copyToast);
                                }}
                              >
                                {dCopy.about.copyBtn}
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Block 4: Maintenance, Reset & Uninstall */}
                  <div className="hg-panel flex shrink-0 flex-col overflow-hidden rounded-[3px]">
                    <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-4 py-2">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[13px] text-muted-foreground">[ MAINTENANCE ]</span>
                        <span className="text-[14px] font-semibold text-foreground">
                          {dCopy.settings.secMaintenance}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col divide-y divide-border px-4">
                      <div className="flex items-center justify-between gap-4 py-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.reloadUiLabel}</span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="w-[128px] px-2"
                            disabled={restartingApp || cleaningCache || resettingFactory || uninstallingApp}
                            onClick={async () => {
                              if (api) {
                                await api.invoke("reloadMainWindow");
                              } else {
                                window.location.reload();
                              }
                            }}
                          >
                            {dCopy.settings.reloadUiBtn}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="w-[128px] px-2"
                            disabled={restartingApp || cleaningCache || resettingFactory || uninstallingApp}
                            onClick={async () => {
                              if (!api) {
                                window.location.reload();
                                return;
                              }
                              setRestartingApp(true);
                              try {
                                await api.invoke("restartApp");
                              } catch (err) {
                                setRestartingApp(false);
                                const msg = err?.message || String(err);
                                pushToast(
                                  (dCopy.settings.restartFailedToast || "{error}").replace("{error}", msg),
                                  true
                                );
                              }
                            }}
                          >
                            {restartingApp
                              ? dCopy.settings.restartingAppBtn || dCopy.settings.restartAppBtn
                              : dCopy.settings.restartAppBtn}
                          </Button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-4 py-3">
                        <span className="text-[14px] text-foreground">{dCopy.settings.cleanCacheLabel}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="w-[128px] px-2"
                          disabled={cleaningCache || resettingFactory || uninstallingApp}
                          onClick={async () => {
                            setCleaningCache(true);
                            try {
                              const res = await api.invoke("cleanCachesAndInjections");
                              clearAllViewCaches();
                              pushToast(
                                dCopy.settings.cleanCacheDoneToast
                                  .replace("{skills}", String(res?.removedSkills ?? 0))
                                  .replace("{size}", formatFreedBytes(res?.freedBytes ?? 0))
                              );
                            } catch (err) {
                              pushToast(err?.message || String(err), true);
                            } finally {
                              setCleaningCache(false);
                            }
                          }}
                        >
                          {cleaningCache ? dCopy.settings.cleanCacheBusyBtn : dCopy.settings.cleanCacheBtn}
                        </Button>
                      </div>

                      <div className="flex flex-col gap-2.5 py-3">
                        <div className="flex items-center justify-between gap-4">
                          <span className="text-[14px] text-foreground">{dCopy.settings.factoryResetLabel}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="w-[128px] px-2"
                            disabled={resettingFactory || uninstallingApp}
                            onClick={() => {
                              setUninstallConfirmOpen(false);
                              setResetConfirmOpen((prev) => !prev);
                            }}
                          >
                            {dCopy.settings.factoryResetBtn}
                          </Button>
                        </div>
                        {resetConfirmOpen && (
                          <div className="flex flex-col gap-2.5 rounded-[2px] border border-border bg-secondary/40 p-3">
                            <p className="text-[13px] leading-relaxed text-muted-foreground">
                              {dCopy.settings.factoryResetScope}
                            </p>
                            <label className="flex cursor-pointer items-center gap-2 text-[13.5px] text-foreground select-none">
                              <input
                                type="checkbox"
                                className="size-3.5 accent-primary"
                                checked={resetClearGuide}
                                disabled={resettingFactory}
                                onChange={(e) => setResetClearGuide(e.target.checked)}
                              />
                              <span>{dCopy.settings.factoryResetClearGuide}</span>
                            </label>
                            <div className="flex items-center justify-end gap-2 pt-0.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={resettingFactory}
                                onClick={() => {
                                  setResetConfirmOpen(false);
                                  setResetClearGuide(false);
                                }}
                              >
                                {dCopy.settings.cancelBtn}
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={resettingFactory}
                                onClick={async () => {
                                  setResettingFactory(true);
                                  try {
                                    const next = await api.invoke("factoryReset", {
                                      clearGuide: resetClearGuide,
                                    });
                                    clearAllViewCaches();
                                    if (next) {
                                      setState(next);
                                      setDeviceNameDraft(next.settings?.deviceName || "");
                                      setCfHostDraft(next.settings?.cfAuthHostname || "");
                                      setCfPrefixDraft(deriveCfPrefix(next.settings));
                                      setSecretDraft(next.settings?.customSecretKey || "");
                                      const resetFrp = frpFromSettings(next.settings);
                                      lastSyncedFrpRef.current = resetFrp;
                                      setFrpDraft(resetFrp);
                                      lastSyncedTsRef.current = { tailscaleHostname: "", tailscaleAuthKey: "" };
                                      syncTsDraftsFromSettings(next.settings);
                                    }
                                    if (resetClearGuide) {
                                      setGuideText("");
                                      api
                                        .invoke("getGuide")
                                        .then((g) => {
                                          if (g) {
                                            setGuideText(g.content || "");
                                            if (g.preview) setGuidePreview(g.preview);
                                          }
                                        })
                                        .catch(() => {});
                                    }
                                    setResetConfirmOpen(false);
                                    setResetClearGuide(false);
                                    pushToast(dCopy.settings.factoryResetDoneToast);
                                  } catch (err) {
                                    pushToast(err?.message || String(err), true);
                                  } finally {
                                    setResettingFactory(false);
                                  }
                                }}
                              >
                                {resettingFactory
                                  ? dCopy.settings.factoryResetBusyBtn
                                  : dCopy.settings.factoryResetConfirmBtn}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col gap-2.5 py-3">
                        <div className="flex items-center justify-between gap-4">
                          <span className="text-[14px] text-foreground">{dCopy.settings.uninstallLabel}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="w-[128px] px-2 hover:border-destructive/60 hover:bg-destructive/10 hover:text-destructive"
                            disabled={resettingFactory || uninstallingApp}
                            onClick={() => {
                              if (state.mode === "dev") {
                                pushToast(dCopy.settings.uninstallDevBlockedToast, true);
                                return;
                              }
                              setResetConfirmOpen(false);
                              setUninstallConfirmOpen((prev) => !prev);
                            }}
                          >
                            {dCopy.settings.uninstallBtn}
                          </Button>
                        </div>
                        {uninstallConfirmOpen && (
                          <div className="flex flex-col gap-2.5 rounded-[2px] border border-destructive/35 bg-destructive/5 p-3">
                            <div className="flex flex-col gap-2">
                              <label
                                className={`flex cursor-pointer items-start gap-2.5 rounded-[2px] border px-2.5 py-2 text-[13.5px] transition-colors select-none ${
                                  !uninstallPurgeAll
                                    ? "border-primary bg-primary/10 text-foreground"
                                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <input
                                  type="radio"
                                  name="localmcp-uninstall-tier"
                                  className="mt-0.5 size-3.5 accent-primary"
                                  checked={!uninstallPurgeAll}
                                  disabled={uninstallingApp}
                                  onChange={() => setUninstallPurgeAll(false)}
                                />
                                <span>{dCopy.settings.uninstallStandardTitle}</span>
                              </label>
                              <label
                                className={`flex cursor-pointer items-start gap-2.5 rounded-[2px] border px-2.5 py-2 text-[13.5px] transition-colors select-none ${
                                  uninstallPurgeAll
                                    ? "border-destructive bg-destructive/10 text-foreground"
                                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <input
                                  type="radio"
                                  name="localmcp-uninstall-tier"
                                  className="mt-0.5 size-3.5 accent-destructive"
                                  checked={uninstallPurgeAll}
                                  disabled={uninstallingApp}
                                  onChange={() => setUninstallPurgeAll(true)}
                                />
                                <span>{dCopy.settings.uninstallPurgeTitle}</span>
                              </label>
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-0.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={uninstallingApp}
                                onClick={() => {
                                  setUninstallConfirmOpen(false);
                                  setUninstallPurgeAll(false);
                                }}
                              >
                                {dCopy.settings.cancelBtn}
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={uninstallingApp}
                                onClick={async () => {
                                  setUninstallingApp(true);
                                  try {
                                    await api.invoke("uninstallApp", {
                                      purgeAllData: uninstallPurgeAll,
                                    });
                                    pushToast(dCopy.settings.uninstallStartedToast);
                                  } catch (err) {
                                    setUninstallingApp(false);
                                    pushToast(err?.message || String(err), true);
                                  }
                                }}
                              >
                                {uninstallingApp
                                  ? dCopy.settings.uninstallBusyBtn
                                  : dCopy.settings.uninstallConfirmBtn}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              )}
          </div>

          <footer className="flex h-7 shrink-0 items-center justify-between gap-3 overflow-hidden border-t border-border bg-card px-3.5 font-mono text-[13px] tabular-nums text-muted-foreground">
            <div className="flex min-w-0 flex-1 items-center overflow-hidden">
              <StageCoord coordRef={coordRef} liteEffective={liteEffective} />
            </div>
            <div className="flex shrink-0 items-center justify-center">
              <PerfHud resetHint={dCopy.about.perfResetHint || "Click to reset 1% Low"} />
            </div>
            <span className="inline-flex min-w-0 shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
              {(() => {
                const badge = view !== "about" ? resolveFooterUpdateBadge(state.updateInfo, state.settings, dCopy.nav) : null;
                if (!badge) return null;
                return (
                  <button
                    type="button"
                    data-footer-update-badge={badge.kind}
                    onClick={() => setView("about")}
                    title={dCopy.nav.about}
                    className="inline-flex h-5 cursor-pointer items-center gap-1.5 rounded-[2px] border border-[#e0ac42]/45 bg-[#e0ac42]/12 px-2 font-sans text-[13px] leading-none font-medium text-[#b8821e] transition-colors hover:bg-[#e0ac42]/20 dark:border-[#dfb053]/40 dark:bg-[#dfb053]/12 dark:text-[#dfb053] dark:hover:bg-[#dfb053]/20"
                  >
                    <span className="size-1.5 shrink-0 rounded-full bg-[#e0ac42] dark:bg-[#dfb053]" />
                    <span className="truncate">{badge.label}</span>
                  </button>
                );
              })()}
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1.5 transition-colors hover:text-foreground"
                title={
                  state.updateInfo?.hasUpdate
                    ? dCopy.nav.newVersionTip.replace("{ver}", state.updateInfo.latestVersion)
                    : state.updateInfo?.needsFullInstaller
                    ? dCopy.nav.needsFullTip
                    : dCopy.nav.about
                }
                onClick={() => setView("about")}
              >
                {(state.updateInfo?.hasUpdate || state.updateInfo?.needsFullInstaller) && (
                  <span className="size-1.5 shrink-0 rounded-full bg-[var(--hg-accent)]" />
                )}
                <span>v{state.updateInfo?.currentVersion || "0.2.8"}</span>
              </button>
              <span aria-hidden="true">·</span>
              <span>{state.allowedRoots.length} ROOTS</span>
            </span>
          </footer>
        </main>
      </div>

      <header className={`win-dragbar${state.platform === "darwin" ? " is-mac" : ""}`}>
        <div className="win-drag-passive flex h-full items-center">
          {state.platform === "darwin" && <span className="mac-divider" aria-hidden="true" />}
          <div className="flex items-center gap-2.5">
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={ICON_STROKE_BRAND} />
            </span>
            <span className="text-[14px] font-semibold tracking-tight text-foreground">
              {UI_COPY.brand.name}
            </span>
            <span className="font-mono text-[13px] text-muted-foreground">
              // {isDark ? UI_COPY.brand.darkCode : UI_COPY.brand.lightCode}
            </span>
          </div>
        </div>

        <div className={`flex h-full items-center ${state.platform === "darwin" ? "pr-1" : ""}`}>
          <div className={`flex h-full items-center gap-2 ${state.platform === "darwin" ? "" : "pr-2.5"}`}>
            {(() => {
              const pendingQ = Number(state?.pendingQuestionCount || 0);
              return (
                <button
                  type="button"
                  data-group-mesh-trigger="true"
                  onClick={() => {
                    setGroupMeshTab(pendingQ > 0 ? "ask" : "templates");
                    setGroupMeshModalOpen(true);
                  }}
                  className={`win-no-drag inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[2px] border px-2 font-mono text-[13px] leading-none tracking-wide transition-colors ${
                    pendingQ > 0
                      ? "border-[#dfb053] bg-[#dfb053]/15 text-foreground hover:bg-[#dfb053]/25"
                      : "border-transparent text-muted-foreground hover:border-border hover:bg-accent/65 hover:text-foreground"
                  }`}
                >
                  <Users
                    size={ICON_SIZE.xs}
                    strokeWidth={ICON_STROKE}
                    className={`${ICON_CLS.xs} text-[#b8821e]/90 dark:text-[#dfb053]/90`}
                  />
                  <span>{UI_COPY.workbench?.rooms?.scopeGroups || "Groups"}</span>
                  {pendingQ > 0 && (
                    <span className="rounded-[2px] bg-[#dfb053] px-1 text-[13px] font-bold leading-[16px] text-[#16130d]">
                      {pendingQ}
                    </span>
                  )}
                </button>
              );
            })()}

            <button
              type="button"
              data-quick-guide-trigger="true"
              aria-label={dCopy.quickGuide.triggerAria}
              title={dCopy.quickGuide.triggerAria}
              onClick={() => setManualGuideOpen(true)}
              className="win-no-drag inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[2px] border border-transparent px-2 font-mono text-[13px] leading-none tracking-wide text-muted-foreground transition-colors hover:border-border hover:bg-accent/65 hover:text-foreground"
            >
              <BookOpen
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className={`${ICON_CLS.xs} text-[#b8821e]/90 dark:text-[#dfb053]/90`}
              />
              <span>{dCopy.quickGuide.triggerLabel}</span>
            </button>

            <span className="win-drag-passive h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />

            <span
              className={`win-drag-passive inline-flex h-6 items-center gap-1.5 font-mono text-[13px] leading-none font-semibold tracking-wide ${
                isSyncingState
                  ? "text-[var(--hg-warn)]"
                  : state.phase === "connected"
                  ? "text-[#b8821e] dark:text-[#dfb053]"
                  : state.phase === "error"
                  ? "text-[var(--hg-err)]"
                  : "text-muted-foreground"
              }`}
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${
                  isSyncingState
                    ? "bg-[var(--hg-warn)]"
                    : state.phase === "connected"
                    ? "bg-[#e0ac42] dark:bg-[#dfb053]"
                    : state.phase === "error"
                    ? "bg-[var(--hg-err)]"
                    : "bg-muted-foreground/60"
                }`}
              />
              <span>[ {statusTag} ]</span>
            </span>
          </div>

          {state.platform !== "darwin" && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label={dCopy.win.minimize}
                onClick={() => api.invoke("winMinimize")}
              >
                <Minus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
              <button
                type="button"
                className="win-btn"
                aria-label={isMaximized ? dCopy.win.restore || dCopy.win.maximize : dCopy.win.maximize}
                onClick={async () => {
                  const res = await api.invoke("winToggleMaximize");
                  if (typeof res?.maximized === "boolean") {
                    setIsMaximized(res.maximized);
                  }
                }}
              >
                {isMaximized ? (
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={ICON_STROKE}
                    strokeLinecap="square"
                    aria-hidden="true"
                  >
                    <path d="M3.5 3.5V1.5H10.5V8.5H8.5" />
                    <rect x="1.5" y="3.5" width="7" height="7" />
                  </svg>
                ) : (
                  <Square size={11} strokeWidth={ICON_STROKE} className={ICON_CLS.winSquare} />
                )}
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label={dCopy.win.hideToTray}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.invoke("winClose");
                }}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Remote Web Cockpit QR Modal */}
      {(manualGuideOpen || (!state.settings.onboardingDismissed && !sessionOnboardingAcked && !autoGuideClosedSession)) && (
        <Suspense fallback={null}>
          <QuickGuideModal
            open={true}
            copy={dCopy.quickGuide}
            resolvedLang={resolvedLang}
            onCloseOnly={() => {
              if (manualGuideOpen) {
                setManualGuideOpen(false);
              } else {
                setAutoGuideClosedSession(true);
              }
            }}
            onAckAndClose={() => {
              setManualGuideOpen(false);
              setAutoGuideClosedSession(true);
              setSessionOnboardingAcked(true);
              if (!state.settings.onboardingDismissed) {
                void updateSetting({ onboardingDismissed: true });
              }
            }}
            onNavigate={(stepId, slot) => {
              setManualGuideOpen(false);
              setAutoGuideClosedSession(true);
              setSessionOnboardingAcked(true);
              if (!state.settings.onboardingDismissed) {
                void updateSetting({ onboardingDismissed: true });
              }
              if (stepId === "connect") {
                setView("connect");
              } else if (stepId === "domain") {
                setView("settings");
                setTimeout(() => {
                  document
                    .querySelector('[data-settings-sec="cloudflare"]')
                    ?.scrollIntoView({ behavior: "smooth", block: "start" });
                }, 90);
              } else if (stepId === "context") {
                if (slot === "secondary") {
                  setSkillScopeJump("");
                  setView("skills");
                } else {
                  setView("guide");
                }
              }
            }}
          />
        </Suspense>
      )}

      {copySecurityOpen && (
        <Suspense fallback={null}>
          <CopySecurityModal
            open={true}
            copy={dCopy.copySecurity}
            isFixedEndpoint={
              state.activeProvider === "cloudflare_auth" ||
              state.activeProvider === "frp_custom" ||
              state.activeProvider === "tailscale_funnel" ||
              curProvider === "cloudflare_auth" ||
              curProvider === "frp_custom" ||
              curProvider === "tailscale_funnel"
            }
            onCloseOnly={() => setCopySecurityOpen(false)}
            onAckAndCopy={async () => {
              setCopySecurityOpen(false);
              setSessionCopyAcked(true);
              await updateSetting({ copySecurityAcked: true });
              await api.invoke("copyConnectorUrl");
              setCopiedFlag(true);
              pushToast(dCopy.connect.copiedTunnelToast);
              setTimeout(() => setCopiedFlag(false), 1600);
            }}
          />
        </Suspense>
      )}

      {(() => {
        const pendingList = Array.isArray(peersState?.discovery?.pendingRequests)
          ? peersState.discovery.pendingRequests
          : [];
        const topReq = !peerModalOpen ? pendingList[0] : null;
        if (!topReq) return null;
        const reqName = topReq.displayName || topReq.hostname || topReq.deviceId || "Device";
        const peerCopy = dCopy.peers || {};
        return (
          <div
            data-peer-lan-confirm-bar="true"
            className="fixed top-[48px] left-1/2 z-[70] flex -translate-x-1/2 items-center gap-3 rounded-[3px] border border-[#e0ac42]/60 bg-popover px-4 py-2 text-popover-foreground shadow-[0_14px_34px_-12px_rgba(0,0,0,0.62)] dark:border-[#dfb053]/55"
          >
            <MonitorSmartphone size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="shrink-0 text-[#e0ac42] dark:text-[#dfb053]" />
            <span className="whitespace-nowrap text-[13px] font-medium text-foreground">
              {(peerCopy.incomingRequestText || "{name}").replace("{name}", reqName)}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-peer-lan-decline={topReq.requestId}
                className="h-8 rounded-[2px] px-2.5 text-[13px]"
                onClick={async () => {
                  const res = await api?.invoke("approveLanPair", {
                    requestId: topReq.requestId,
                    approve: false,
                    reject: true,
                  });
                  if (res?.ok) {
                    pushToast((peerCopy.declinedToast || "Declined {name}").replace("{name}", reqName));
                  }
                  void refreshPeersState();
                }}
              >
                {peerCopy.declineBtn || "Decline"}
              </Button>
              <Button
                type="button"
                size="sm"
                data-peer-lan-allow={topReq.requestId}
                className="hg-accent-btn h-8 rounded-[2px] border border-foreground/15 px-3 text-[13px] font-semibold"
                onClick={async () => {
                  const res = await api?.invoke("approveLanPair", {
                    requestId: topReq.requestId,
                    approve: true,
                  });
                  if (res?.ok) {
                    pushToast((peerCopy.pairedToast || "Paired {name}").replace("{name}", reqName));
                  } else if (res?.error) {
                    pushToast(res.error, true);
                  }
                  void refreshPeersState();
                }}
              >
                {peerCopy.allowBtn || "Allow"}
              </Button>
            </div>
          </div>
        );
      })()}

      {peerModalOpen && (
        <Suspense fallback={null}>
          <PeerManagerModal
            open={true}
            onClose={handleClosePeerModal}
            peersState={peersState}
            dCopy={dCopy}
            pushToast={pushToast}
            onRefresh={refreshPeersState}
            onLeaseDiscovery={async () => {
              if (!api) return null;
              const res = await api.invoke("leasePeerDiscovery", {});
              if (res?.ok) {
                setPeersState((prev) => ({
                  ...prev,
                  discovery: {
                    ...(prev?.discovery || {}),
                    ...res,
                  },
                }));
              }
              return res;
            }}
            onStopDiscovery={async () => {
              if (!api) return null;
              const res = await api.invoke("stopPeerDiscovery", {});
              setPeersState((prev) => ({
                ...prev,
                discovery: {
                  ...(prev?.discovery || {}),
                  active: false,
                  nearby: [],
                },
              }));
              return res;
            }}
            onRequestLanPair={async (deviceId) => await api?.invoke("requestLanPair", { deviceId })}
            onApproveLanPair={async (requestId, approve, reqName = "") => {
              const peerCopy = dCopy.peers || {};
              const res = await api?.invoke("approveLanPair", {
                requestId,
                approve: Boolean(approve),
                ...(approve ? {} : { reject: true }),
              });
              if (res?.ok) {
                pushToast(
                  approve
                    ? (peerCopy.pairedToast || "Paired {name}").replace("{name}", reqName || res?.peer?.alias || "")
                    : (peerCopy.declinedToast || "Declined {name}").replace("{name}", reqName || "")
                );
              } else if (res?.error) {
                pushToast(res.error, true);
              }
              await refreshPeersState();
              return res;
            }}
            onCreateInvite={async (permission) => await api?.invoke("createPeerInvite", { permission })}
            onJoinUri={async (uri) => {
              const res = await api?.invoke("joinPeerUri", { uri });
              await refreshPeersState();
              return res;
            }}
            onUpdatePeer={async (deviceId, patch) => {
              const res = await api?.invoke("updatePeer", { deviceId, ...(patch || {}) });
              await refreshPeersState();
              return res;
            }}
            onRemovePeer={async (deviceId) => {
              const res = await api?.invoke("removePeer", { deviceId });
              await refreshPeersState();
              return res;
            }}
            onPingPeer={handlePingPeer}
          />
        </Suspense>
      )}

      {groupMeshModalOpen && (
        <Suspense fallback={null}>
          <GroupMeshModal
            open={true}
            initialTab={groupMeshTab}
            onClose={() => setGroupMeshModalOpen(false)}
            api={api}
            rCopy={UI_COPY.workbench?.rooms || {}}
            hasConnectorUrl={Boolean(state?.hasConnectorUrl)}
            pushToast={pushToast}
          />
        </Suspense>
      )}

      {protocolJoinState?.parsed && (
        <div
          className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !protocolJoinState.busy) {
              setProtocolJoinState(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={UI_COPY.protocolPair?.title || "设备互联配对"}
            className="hg-modal-card w-full max-w-[440px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
          >
            <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
            <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-mono text-[13px] font-semibold text-muted-foreground">
                  [ {UI_COPY.protocolPair?.tag || "PEER // JOIN"} ]
                </span>
                <span className="truncate text-[15px] font-semibold text-foreground">
                  {UI_COPY.protocolPair?.title || "设备互联配对"}
                </span>
              </div>
              <button
                type="button"
                disabled={protocolJoinState.busy}
                aria-label={UI_COPY.protocolPair?.closeLabel || "关闭"}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                onClick={() => setProtocolJoinState(null)}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              </button>
            </div>
            <div className="flex flex-col gap-3.5 p-5">
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[2px] bg-[#e0ac42]/15 text-[#c78b1b] dark:bg-[#dfb053]/15 dark:text-[#dfb053]">
                  <Link2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                </span>
                <p className="text-[14px] font-medium leading-relaxed text-foreground">
                  {UI_COPY.protocolPair?.prompt || "检测到设备配对口令，是否立即关联该设备？"}
                </p>
              </div>
              <div className="flex flex-col gap-1.5 rounded-[2px] border border-border bg-muted/35 px-3 py-2.5 text-[13px]">
                {(protocolJoinState.parsed.name ||
                  protocolJoinState.parsed.host ||
                  protocolJoinState.parsed.origin) && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">
                      {UI_COPY.protocolPair?.targetLabel || "目标节点"}
                    </span>
                    <span className="truncate font-mono font-medium text-foreground">
                      {protocolJoinState.parsed.name ||
                        protocolJoinState.parsed.host ||
                        protocolJoinState.parsed.origin}
                    </span>
                  </div>
                )}
                {protocolJoinState.parsed.deviceId && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">
                      {UI_COPY.protocolPair?.deviceLabel || "设备 ID"}
                    </span>
                    <span className="truncate font-mono font-medium text-foreground">
                      {protocolJoinState.parsed.deviceId}
                    </span>
                  </div>
                )}
                {protocolJoinState.parsed.code && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">
                      {UI_COPY.protocolPair?.codeLabel || "配对口令"}
                    </span>
                    <span className="truncate font-mono font-medium text-foreground">
                      {protocolJoinState.parsed.code}
                    </span>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-muted-foreground">
                    {UI_COPY.protocolPair?.uriLabel || "协议地址"}
                  </span>
                  <span className="truncate font-mono text-foreground">
                    {protocolJoinState.parsed.protocolUri}
                  </span>
                </div>
              </div>
              {protocolJoinState.error && (
                <p className="rounded-[2px] border-l-2 border-destructive bg-destructive/10 px-2.5 py-2 text-[13px] text-destructive">
                  {protocolJoinState.error}
                </p>
              )}
              <div className="flex items-center justify-end gap-2 pt-0.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={protocolJoinState.busy}
                  onClick={() => setProtocolJoinState(null)}
                >
                  {UI_COPY.protocolPair?.cancelBtn || "取消"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="hg-accent-btn border border-foreground/15 font-semibold"
                  disabled={protocolJoinState.busy}
                  onClick={async () => {
                    const current = protocolJoinState;
                    setProtocolJoinState((prev) =>
                      prev ? { ...prev, busy: true, error: "" } : null
                    );
                    const result = await dispatchProtocolJoinRequest(current.parsed, {
                      trigger: current.trigger,
                      win: window,
                      onConfirmJoin: (parsedItem) =>
                        api.invoke("joinPeerUri", { uri: parsedItem.protocolUri }),
                    });
                    if (result?.ok) {
                      if (current.clearOnConfirm && current.sourceElement) {
                        try {
                          current.sourceElement.value = "";
                          current.sourceElement.dispatchEvent?.(
                            new Event("input", { bubbles: true })
                          );
                        } catch {}
                      }
                      setProtocolJoinState(null);
                      void refreshPeersState();
                      const okMsg =
                        result.pendingBackend && !result.handledByEvent
                          ? UI_COPY.protocolPair?.pendingToast || "已检测到配对口令并派发关联事件"
                          : UI_COPY.protocolPair?.successToast || "已发起设备关联请求";
                      pushToast(okMsg);
                    } else {
                      const errMsg = String(
                        result?.error || UI_COPY.protocolPair?.errorToast || "设备关联失败"
                      );
                      setProtocolJoinState((prev) =>
                        prev ? { ...prev, busy: false, error: errMsg } : null
                      );
                      pushToast(errMsg, true);
                    }
                  }}
                >
                  {protocolJoinState.busy
                    ? UI_COPY.protocolPair?.connectingBtn || "关联中..."
                    : UI_COPY.protocolPair?.confirmBtn || "立即关联"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {tsModalDownloading && (
        <div
          className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={dCopy.tsFunnelModal.downloadTitle}
            className="hg-modal-card w-full max-w-[420px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
          >
            <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
            <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
              <span className="truncate text-[15px] font-semibold text-foreground">
                {tsDownloadError
                  ? dCopy.tsFunnelModal.downloadFailed
                  : dCopy.tsFunnelModal.downloadTitle}
              </span>
              <button
                type="button"
                aria-label={dCopy.tsFunnelModal.closeBtn}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={() => {
                  tsAutoConnectRef.current = false;
                  setTsDownloadError("");
                  setTsDownloadModalOpen(false);
                }}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              </button>
            </div>
            <div className="flex flex-col gap-4 p-5">
              {tsDownloadError ? (
                <p className="font-mono text-[13px] break-all text-destructive">
                  {tsDownloadError}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between font-mono text-[13px] text-muted-foreground">
                    <span>
                      {tsStatus.downloadStage === "verifying"
                        ? dCopy.tsFunnelModal.downloadVerifying
                        : dCopy.tsFunnelModal.downloadTitle}
                    </span>
                    <span className="tabular-nums">
                      {Math.round(tsStatus.downloadProgress || 0)}%
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-[2px] bg-muted">
                    <div
                      className="h-full bg-[#e0ac42] transition-all duration-150 dark:bg-[#dfb053]"
                      style={{
                        width: `${Math.max(4, Math.min(100, tsStatus.downloadProgress || 0))}%`,
                      }}
                    />
                  </div>
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                {tsDownloadError && (
                  <Button
                    type="button"
                    size="sm"
                    className="hg-accent-btn border border-foreground/15 font-semibold"
                    onClick={() => void startTailscaleDownload({ autoStart: curProvider === "tailscale_funnel" })}
                  >
                    {dCopy.tsFunnelModal.retryDownloadBtn}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    tsAutoConnectRef.current = false;
                    setTsDownloadError("");
                    setTsDownloadModalOpen(false);
                    if (state.phase === "connecting") {
                      void api.invoke("cancelTailscaleFunnelSetup");
                    }
                  }}
                >
                  {dCopy.tsFunnelModal.cancelBtn}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {tsGuideActive && (
        <div className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={dCopy.tsFunnelModal.guideTitle}
            className="hg-modal-card w-full max-w-[440px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
          >
            <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
            <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
              <span className="truncate text-[15px] font-semibold text-foreground">
                {dCopy.tsFunnelModal.guideTitle}
              </span>
              <button
                type="button"
                aria-label={dCopy.tsFunnelModal.closeBtn}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={() => void api.invoke("cancelTailscaleFunnelSetup")}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              </button>
            </div>
            <div className="flex flex-col gap-5 p-6">
              <div className="text-[16px] font-semibold text-foreground">
                {tsStatus.step === "auth_login"
                  ? dCopy.tsFunnelModal.step1Title
                  : tsStatus.step === "enable_https"
                  ? dCopy.tsFunnelModal.step2Title
                  : tsStatus.step === "enable_funnel"
                  ? dCopy.tsFunnelModal.step3Title
                  : tsStatus.step === "dns_provisioning"
                  ? dCopy.tsFunnelModal.dnsProvisioningTitle
                  : tsStatus.step === "cert_provisioning"
                  ? dCopy.tsFunnelModal.certProvisioningTitle
                  : dCopy.tsFunnelModal.certPendingTitle}
              </div>

              {tsStatus.step === "auth_login" && tsStatus.authUrl && (
                <Button
                  type="button"
                  size="sm"
                  className="hg-accent-btn h-10 w-full gap-2 border border-foreground/15 font-semibold"
                  onClick={() => api.invoke("openExternalUrl", { url: tsStatus.authUrl })}
                >
                  <span>{dCopy.tsFunnelModal.step1Btn}</span>
                  <ArrowUpRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                </Button>
              )}

              {tsStatus.step === "enable_https" && (
                <Button
                  type="button"
                  size="sm"
                  className="hg-accent-btn h-10 w-full gap-2 border border-foreground/15 font-semibold"
                  onClick={() =>
                    api.invoke("openExternalUrl", {
                      url: tsStatus.httpsAdminUrl || "https://login.tailscale.com/admin/dns",
                    })
                  }
                >
                  <span>{dCopy.tsFunnelModal.step2Btn}</span>
                  <ArrowUpRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                </Button>
              )}

              {tsStatus.step === "enable_funnel" && (
                <Button
                  type="button"
                  size="sm"
                  className="hg-accent-btn h-10 w-full gap-2 border border-foreground/15 font-semibold"
                  onClick={() =>
                    api.invoke("openExternalUrl", {
                      url: tsStatus.funnelAdminUrl || "https://login.tailscale.com/f/funnel",
                    })
                  }
                >
                  <span>{dCopy.tsFunnelModal.step3Btn}</span>
                  <ArrowUpRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                </Button>
              )}

              {(tsStatus.step === "dns_provisioning" || tsStatus.step === "cert_provisioning") && (
                <div className="h-2 w-full overflow-hidden rounded-[2px] bg-muted">
                  <div className="h-full w-2/3 animate-pulse bg-[#e0ac42] dark:bg-[#dfb053]" />
                </div>
              )}

              {tsStatus.step === "cert_pending" && (
                <Button
                  type="button"
                  size="sm"
                  className="hg-accent-btn h-10 w-full border border-foreground/15 font-semibold"
                  onClick={() => void api.invoke("recheckTailscaleFunnel")}
                >
                  {dCopy.tsFunnelModal.recheckBtn}
                </Button>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="font-mono text-[13px] text-muted-foreground">
                  {tsStatus.step === "cert_pending" ? "" : dCopy.tsFunnelModal.pollingHint}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void api.invoke("cancelTailscaleFunnelSetup")}
                >
                  {dCopy.tsFunnelModal.cancelBtn}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
      {remoteQrOpen && activeRemoteEndpoint && (
        <div
          className="hg-modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/65 p-4"
          onClick={() => setRemoteQrOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={UI_COPY.remoteModal.title}
            className="hg-modal-card w-full max-w-[600px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
            onClick={(e) => e.stopPropagation()}
          >
              <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
              <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                    [ {UI_COPY.remoteModal.tag} ]
                  </span>
                  <span className="truncate text-[16px] font-semibold text-foreground">
                    {UI_COPY.remoteModal.title}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={UI_COPY.remoteModal.close}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={() => setRemoteQrOpen(false)}
                >
                  <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                </button>
              </div>

              <div className="flex items-stretch gap-5 p-5">
                <div className="flex shrink-0 items-center justify-center rounded-[3px] border border-border bg-white p-2 shadow-sm">
                  {remoteQrDataUri && (
                    <img
                      src={remoteQrDataUri}
                      alt={UI_COPY.remoteModal.qrAlt}
                      className="block size-[168px] select-none"
                      draggable={false}
                    />
                  )}
                </div>

                <div
                  className="flex min-w-0 flex-1 flex-col justify-between gap-2.5"
                  role="radiogroup"
                  aria-label={UI_COPY.remoteModal.title}
                >
                  {remoteEndpoints.map((ep) => {
                    const isSelected = activeRemoteEndpoint.key === ep.key;
                    const isDisabled = !ep.available;
                    const isCopied = copiedEndpointKey === ep.key;
                    return (
                      <div
                        key={ep.key}
                        role="radio"
                        tabIndex={isDisabled ? -1 : 0}
                        aria-checked={isSelected}
                        aria-disabled={isDisabled}
                        data-workbench-endpoint={ep.key}
                        onClick={() => {
                          if (!isDisabled) {
                            setRemoteEndpointKey(ep.key);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (!isDisabled && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            setRemoteEndpointKey(ep.key);
                          }
                        }}
                        className={`flex min-h-[52px] flex-1 items-center gap-2.5 rounded-[3px] border px-2.5 transition-colors ${
                          isSelected
                            ? "border-[#e0ac42] bg-[#e0ac42]/10 dark:border-[#dfb053] dark:bg-[#dfb053]/12"
                            : isDisabled
                            ? "cursor-not-allowed border-border/60 bg-muted/20 opacity-60"
                            : "cursor-pointer border-border bg-muted/35 hover:border-foreground/30 hover:bg-muted/60"
                        }`}
                      >
                        <span
                          className={`inline-flex h-[24px] min-w-[54px] shrink-0 items-center justify-center rounded-[2px] px-1.5 font-mono text-[13px] ${
                            isSelected
                              ? "bg-[#e0ac42] font-semibold text-[#16130d] dark:bg-[#dfb053] dark:text-[#16130d]"
                              : "border border-border/70 bg-muted text-muted-foreground"
                          }`}
                        >
                          {ep.label}
                        </span>
                        <span
                          className={`min-w-0 flex-1 truncate font-mono text-[13px] ${
                            isDisabled ? "text-muted-foreground" : "text-foreground"
                          }`}
                          title={isDisabled ? ep.disabledText : ep.maskedUrl}
                        >
                          {isDisabled ? ep.disabledText : ep.maskedUrl}
                        </span>
                        {!isDisabled && (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              data-workbench-copy={ep.key}
                              title={isCopied ? UI_COPY.remoteModal.copiedLink : UI_COPY.remoteModal.copyLink}
                              aria-label={isCopied ? UI_COPY.remoteModal.copiedLink : UI_COPY.remoteModal.copyLink}
                              className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-[2px] border transition-colors ${
                                isCopied
                                  ? "border-[#e0ac42] bg-[#e0ac42]/15 text-[#b58118] dark:border-[#dfb053] dark:bg-[#dfb053]/20 dark:text-[#dfb053]"
                                  : "border-border/70 bg-background/80 text-muted-foreground hover:border-foreground/35 hover:bg-accent hover:text-foreground"
                              }`}
                              onClick={async (e) => {
                                e.stopPropagation();
                                await api.invoke("copyText", { text: ep.url });
                                setCopiedEndpointKey(ep.key);
                                pushToast(UI_COPY.remoteModal.copiedLink);
                                setTimeout(() => {
                                  setCopiedEndpointKey((prev) => (prev === ep.key ? "" : prev));
                                }, 1600);
                              }}
                            >
                              {isCopied ? (
                                <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              ) : (
                                <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                              )}
                            </button>
                            <button
                              type="button"
                              data-workbench-open={ep.key}
                              title={UI_COPY.remoteModal.openBrowser}
                              aria-label={UI_COPY.remoteModal.openBrowser}
                              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[2px] border border-border/70 bg-background/80 text-muted-foreground transition-colors hover:border-foreground/35 hover:bg-accent hover:text-foreground"
                              onClick={(e) => {
                                e.stopPropagation();
                                void api.invoke("openExternalUrl", { url: ep.url });
                              }}
                            >
                              <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
          </div>
        </div>
      )}

      {/* Community Group QR Modal */}
      {(manualCommunityOpen || state.communityPrompt?.shouldShow) && (
        <div
          className="hg-modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/65 p-4"
          onClick={async () => {
            if (manualCommunityOpen) {
              setManualCommunityOpen(false);
            } else {
              const next = await api.invoke("respondCommunityPrompt", { action: "snooze" });
              if (next) setState(next);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={dCopy.community.ariaLabel}
            className="hg-modal-card w-full max-w-[584px] overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
            onClick={(e) => e.stopPropagation()}
          >
              <span className="block h-[2px] w-full bg-[#e0ac42] dark:bg-[#dfb053]" />
              <div className="hg-hatch flex items-center justify-between gap-3 border-b border-border px-5 py-3">
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <span className="shrink-0 font-mono text-[13px] text-muted-foreground">
                    [ COMMUNITY ]
                  </span>
                  <span className="truncate text-[15px] font-semibold text-foreground">
                    {dCopy.community.title}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={dCopy.community.close}
                  title={manualCommunityOpen ? dCopy.community.close : dCopy.community.snoozeTitle}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={async () => {
                    if (manualCommunityOpen) {
                      setManualCommunityOpen(false);
                    } else {
                      const next = await api.invoke("respondCommunityPrompt", { action: "snooze" });
                      if (next) setState(next);
                    }
                  }}
                >
                  <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                </button>
              </div>

              <div className="flex items-start gap-5 p-5">
                <div className="flex w-[196px] shrink-0 flex-col items-center gap-2">
                  <div className="flex h-8 w-full items-center rounded-[2px] border border-border bg-muted/40 p-0.5">
                    {(resolvedLang === "zh" || resolvedLang === "zh-Hant"
                      ? [
                          { id: "wechat", label: dCopy.community.tabWechat },
                          { id: "qq", label: dCopy.community.tabQq },
                          { id: "wechatAuthor", label: dCopy.community.tabWechatAuthor },
                          { id: "x", label: dCopy.community.tabX },
                        ]
                      : [
                          { id: "x", label: dCopy.community.tabX },
                          { id: "wechat", label: dCopy.community.tabWechat },
                          { id: "wechatAuthor", label: dCopy.community.tabWechatAuthor },
                          { id: "qq", label: dCopy.community.tabQq },
                        ]
                    ).map((tab) => (
                      <Button
                        key={tab.id}
                        type="button"
                        size="xs"
                        className="h-full flex-1 px-1"
                        variant={communityQrTab === tab.id ? "default" : "ghost"}
                        onClick={() => {
                          if (tab.id === "wechat") {
                            setWechatQrSourceIdx((idx) => (idx >= WECHAT_GROUP_QR_URLS.length ? 0 : idx));
                          }
                          setCommunityQrTab(tab.id);
                        }}
                      >
                        {tab.label}
                      </Button>
                    ))}
                  </div>
                  <div
                    className={`overflow-hidden rounded-[3px] border border-border p-1.5 shadow-sm ${
                      communityQrTab === "qq" ? "bg-[#22211e]" : "bg-white"
                    }`}
                  >
                    <img
                      src={
                        communityQrTab === "wechat"
                          ? activeWechatGroupQrUrl
                          : communityQrTab === "wechatAuthor"
                          ? wechatQr
                          : communityQrTab === "x"
                          ? xQrDataUri
                          : qqGroupQr
                      }
                      alt={
                        communityQrTab === "wechat"
                          ? dCopy.community.tabWechat
                          : communityQrTab === "wechatAuthor"
                          ? dCopy.community.tabWechatAuthor
                          : communityQrTab === "x"
                          ? dCopy.community.tabX
                          : dCopy.community.ariaLabel
                      }
                      onError={() => {
                        if (communityQrTab === "wechat" && wechatQrSourceIdx < WECHAT_GROUP_QR_URLS.length) {
                          setWechatQrSourceIdx((idx) => idx + 1);
                        }
                      }}
                      className="block size-[160px] select-none object-cover"
                      draggable={false}
                    />
                  </div>
                  <span className="flex h-5 w-full items-center justify-center truncate whitespace-nowrap text-center text-[13px] leading-5 text-muted-foreground">
                    {communityQrTab === "wechat"
                      ? useLiveWechatGroupQr
                        ? dCopy.community.scanWechatGroupHint
                        : dCopy.community.scanWechatHint
                      : communityQrTab === "wechatAuthor"
                      ? dCopy.community.scanWechatHint
                      : communityQrTab === "x"
                      ? dCopy.community.scanXHint
                      : dCopy.community.scanHint}
                  </span>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <div>
                    <div className="text-[15px] font-semibold tracking-tight text-foreground">
                      {state.communityPrompt?.totalToolCalls > 0 ? (
                        <>
                          {dCopy.community.callsPrefix}
                          <span className="font-mono text-[#b8821e] dark:text-[#dfb053]">
                            {state.communityPrompt.totalToolCalls.toLocaleString()}
                          </span>
                          {dCopy.community.callsSuffix}
                        </>
                      ) : (
                        dCopy.community.welcomeTitle
                      )}
                    </div>
                    <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted-foreground">
                      {dCopy.community.desc}
                    </p>
                  </div>

                  <div className="divide-y divide-border rounded-[3px] border border-border bg-muted/25 px-3 text-[13.5px]">
                    {(resolvedLang === "zh" || resolvedLang === "zh-Hant"
                      ? ["wechatGroup", "qq", "wechat", "x"]
                      : ["x", "wechatGroup", "wechat", "qq"]
                    ).map((rowKey) => {
                      if (rowKey === "wechatGroup") {
                        return (
                          <div key="wechatGroup" className="flex h-8.5 items-center justify-between gap-2">
                            <span className="text-muted-foreground">{dCopy.community.wechatGroupRowLabel}</span>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-medium text-foreground">
                                {WECHAT_GROUP_NAME}
                              </span>
                              <button
                                type="button"
                                className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  setWechatQrSourceIdx((idx) => (idx >= WECHAT_GROUP_QR_URLS.length ? 0 : idx));
                                  setCommunityQrTab("wechat");
                                }}
                              >
                                {dCopy.community.scanShortBtn}
                              </button>
                            </div>
                          </div>
                        );
                      }
                      if (rowKey === "x") {
                        return (
                          <div key="x" className="flex h-8.5 items-center justify-between gap-2">
                            <span className="text-muted-foreground">{dCopy.community.xLabel}</span>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-medium text-foreground">
                                {AUTHOR_X_HANDLE}
                              </span>
                              <button
                                type="button"
                                className="inline-flex cursor-pointer items-center gap-0.5 text-[13px] text-muted-foreground hover:text-foreground"
                                onClick={() => api.invoke("openExternalUrl", { url: AUTHOR_X_URL })}
                              >
                                <span>{dCopy.community.openLinkBtn}</span>
                                <ArrowUpRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                              </button>
                            </div>
                          </div>
                        );
                      }
                      if (rowKey === "wechat") {
                        return (
                          <div key="wechat" className="flex h-8.5 items-center justify-between gap-2">
                            <span className="text-muted-foreground">{dCopy.community.wechatLabel}</span>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-medium text-foreground">
                                {AUTHOR_WECHAT}
                              </span>
                              <button
                                type="button"
                                className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                                onClick={() => setCommunityQrTab("wechatAuthor")}
                              >
                                {dCopy.community.personalQrBtn}
                              </button>
                              <button
                                type="button"
                                className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                                onClick={async () => {
                                  await api.invoke("copyText", { text: AUTHOR_WECHAT });
                                  pushToast(dCopy.about.copiedWechatToast.replace("{val}", AUTHOR_WECHAT));
                                }}
                              >
                                {dCopy.about.copyBtn}
                              </button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div key="qq" className="flex h-8.5 items-center justify-between gap-2">
                          <span className="text-muted-foreground">{dCopy.community.qqLabel}</span>
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium text-foreground">
                              {state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP}
                            </span>
                            <button
                              type="button"
                              className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                              onClick={async () => {
                                const grp = state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP;
                                await api.invoke("copyText", { text: grp });
                                pushToast(dCopy.about.copiedQqToast.replace("{val}", grp));
                              }}
                            >
                              {dCopy.about.copyBtn}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border bg-muted/25 px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    className={`min-w-[128px] ${communityQrTab === "x" ? "gap-1" : ""}`}
                    onClick={async () => {
                      if (communityQrTab === "x") {
                        await api.invoke("openExternalUrl", { url: AUTHOR_X_URL });
                      } else if (communityQrTab === "wechat" || communityQrTab === "wechatAuthor") {
                        await api.invoke("copyText", { text: AUTHOR_WECHAT });
                        pushToast(dCopy.about.copiedWechatToast.replace("{val}", AUTHOR_WECHAT));
                      } else {
                        const grp = state.communityPrompt?.qqGroup || AUTHOR_QQ_GROUP;
                        await api.invoke("copyText", { text: grp });
                        pushToast(dCopy.about.copiedQqToast.replace("{val}", grp));
                      }
                      if (manualCommunityOpen) {
                        setManualCommunityOpen(false);
                      } else {
                        const next = await api.invoke("respondCommunityPrompt", {
                          action: "snooze",
                        });
                        if (next) setState(next);
                      }
                    }}
                  >
                    <span>
                      {communityQrTab === "x"
                        ? dCopy.community.openXBtn
                        : communityQrTab === "wechat" || communityQrTab === "wechatAuthor"
                        ? dCopy.community.copyWechatBtn
                        : dCopy.community.copyQqBtn}
                    </span>
                    {communityQrTab === "x" && <ArrowUpRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    onClick={() =>
                      api.invoke("openExternalUrl", {
                        url: "https://github.com/ssesweb/local-mcp",
                      })
                    }
                  >
                    <Star
                      size={ICON_SIZE.xs}
                      strokeWidth={ICON_STROKE}
                      className={`${ICON_CLS.xs} text-[#b8821e] dark:text-[#dfb053]`}
                    />
                    <span>{dCopy.community.starBtn}</span>
                  </Button>
                </div>
                {manualCommunityOpen ? (
                  <button
                    type="button"
                    className="hg-community-dismiss-btn"
                    onClick={() => setManualCommunityOpen(false)}
                  >
                    {dCopy.community.close}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="hg-community-dismiss-btn"
                    onClick={async () => {
                      const next = await api.invoke("respondCommunityPrompt", {
                        action: "dismiss",
                      });
                      if (next) setState(next);
                      pushToast(dCopy.community.dismissedToast);
                    }}
                  >
                    {dCopy.community.dismissBtn}
                  </button>
                )}
              </div>
          </div>
        </div>
      )}

      {(state?.updateInfo?.applying || Boolean(applyingCutoverVer)) && (() => {
        const cutoverVer = String(
          state?.updateInfo?.applyingVersion ||
            applyingCutoverVer ||
            state?.updateInfo?.latestVersion ||
            state?.appVersion ||
            ""
        ).trim();
        const isHotOverlay = state?.updateInfo?.updateMode === "hot";
        const tpl = isHotOverlay
          ? dCopy.about.applyingOverlayHotTitle || dCopy.about.applyingOverlayTitle
          : dCopy.about.applyingOverlayTitle;
        return (
          <div
            data-cutover-overlay="true"
            className="hg-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/55"
            role="status"
            aria-live="polite"
          >
            <div className="hg-modal-card flex w-[320px] flex-col gap-3 rounded-[3px] border border-border border-t-2 border-t-[var(--hg-accent)] bg-card px-5 py-4 shadow-md">
              <div className="flex items-center gap-2.5 text-[14px] font-medium text-foreground">
                <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} shrink-0 animate-spin text-[var(--hg-accent)]`} />
                <span className="truncate">{String(tpl || "").replace("{ver}", cutoverVer)}</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-muted">
                <div className="hg-progress-indeterminate h-full w-full" />
              </div>
            </div>
          </div>
        );
      })()}

      <div
        data-toast-stack="true"
        className="hg-toast-stack pointer-events-none fixed top-[44px] left-1/2 z-[95] flex w-[min(440px,calc(100vw-24px))] -translate-x-1/2 flex-col items-center gap-1.5"
        aria-live="polite"
      >
        {toasts.slice(-MAX_TOAST_COUNT).map((t) => (
          <button
            key={t.id}
            type="button"
            data-toast-item="true"
            role={t.isError ? "alert" : "status"}
            aria-live={t.isError ? "assertive" : "polite"}
            onClick={() => dismissToast(t.id)}
            className={`hg-toast-item group pointer-events-auto inline-flex min-h-8 w-fit max-w-full cursor-pointer items-center gap-2 rounded-[3px] border border-l-[2.5px] px-2.5 py-1.5 text-left text-[13px] leading-[1.38] font-medium shadow-md transition-all duration-150 outline-none ${
              t.leaving ? "is-leaving opacity-0 -translate-y-1.5 pointer-events-none" : ""
            } ${
              t.isError
                ? "is-error border-[#d13838]/40 border-l-[#e55353] bg-[#ffffff] text-[#161513] dark:border-[#e55353]/45 dark:border-l-[#e55353] dark:bg-[#1d1b18] dark:text-[#f2efe9]"
                : "border-border/90 border-l-[#e0ac42] bg-[#ffffff] text-[#161513] hover:border-[#e0ac42] dark:border-[rgba(242,239,233,0.16)] dark:border-l-[#dfb053] dark:bg-[#1d1b18] dark:text-[#f2efe9] dark:hover:border-[#dfb053]"
            }`}
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${
                t.isError ? "bg-[#e55353]" : "bg-[#e0ac42] dark:bg-[#dfb053]"
              }`}
              aria-hidden="true"
            />
            <span className="min-w-0 break-words">{t.message}</span>
            <X
              size={ICON_SIZE.xs}
              strokeWidth={ICON_STROKE}
              className={`${ICON_CLS.xs} shrink-0 text-muted-foreground opacity-70 transition-opacity group-hover:opacity-100`}
              aria-hidden="true"
            />
          </button>
        ))}
      </div>
    </div>
  );
}
