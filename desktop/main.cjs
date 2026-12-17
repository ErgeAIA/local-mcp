"use strict";

const electronMod = require("electron");
const IS_ELECTRON_MAIN = Boolean(electronMod && typeof electronMod === "object" && electronMod.app);
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
} = IS_ELECTRON_MAIN ? electronMod : {};
const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const APP_DISPLAY_NAME = "LocalMCP";
const APP_WINDOW_TITLE = "LocalMCP";
const APP_DIR = path.resolve(__dirname, "..");
const EXE_DIR = path.dirname(process.execPath);
const IS_PORTABLE_MODE = fs.existsSync(path.join(EXE_DIR, "portable.flag"));
const IS_DEV_REPO = fs.existsSync(path.join(APP_DIR, ".git")) && !IS_PORTABLE_MODE;
const IS_SILENT_LAUNCH = process.argv.includes("--silent");
const IS_SMOKE_TEST = process.argv.includes("--smoke-test");
const IS_HOT_RELAUNCH = process.argv.includes("--hot-relaunch");
const IS_RECONNECT_ONCE = process.argv.includes("--reconnect-once");
const IS_SHOW_WINDOW = process.argv.includes("--show-window");

const RECOVERY_RELEASE_PAGE = "https://github.com/ssesweb/local-mcp/releases/latest";
const RECOVERY_MIRROR_DOWNLOAD_BASE = "https://dl.localmcp.net/releases/latest/download";
const RECOVERY_DOWNLOAD_BASE = "https://github.com/ssesweb/local-mcp/releases/latest/download";

function isSafeExternalUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]"
      );
    }
    if (parsed.protocol === "mailto:") {
      return (
        !parsed.search &&
        !parsed.hash &&
        /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(parsed.pathname)
      );
    }
    return false;
  } catch {
    return false;
  }
}

function parseUserDataDirArg(argv = process.argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] || "");
    if (arg.startsWith("--user-data-dir=")) {
      return arg.slice("--user-data-dir=".length).trim();
    }
    if (arg === "--user-data-dir" && i + 1 < list.length) {
      return String(list[i + 1] || "").trim();
    }
  }
  return "";
}

function resolveBootHealthyDelayMs(env = process.env) {
  const raw = Number(env?.LOCAL_MCP_BOOT_HEALTHY_MS);
  if (Number.isFinite(raw) && raw >= 200 && raw <= 60_000) {
    return Math.round(raw);
  }
  return 15_000;
}

function resolveSafeAppDataDir({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  appObj = app,
} = {}) {
  try {
    if (appObj && typeof appObj.getPath === "function") {
      const p = appObj.getPath("appData");
      if (p) return p;
    }
  } catch {}
  const pMod = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    return (
      String(env?.APPDATA || "").trim() ||
      pMod.join(String(env?.USERPROFILE || homeDir), "AppData", "Roaming")
    );
  }
  if (platform === "darwin") {
    return pMod.join(String(env?.HOME || homeDir), "Library", "Application Support");
  }
  return String(env?.XDG_CONFIG_HOME || "").trim() || pMod.join(String(env?.HOME || homeDir), ".config");
}

function resolveEarlyRecoveryDataDir() {
  const envDir = String(process.env.LOCAL_MCP_DATA_DIR || "").trim();
  if (envDir) return path.resolve(envDir);
  const cliDir = parseUserDataDirArg(process.argv);
  if (cliDir) return path.resolve(cliDir);
  if (IS_PORTABLE_MODE) return path.join(EXE_DIR, "data");
  return path.join(resolveSafeAppDataDir(), "local-mcp");
}

function readEarlyRecoveryAppVersion() {
  try {
    const raw = fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8").replace(/^\uFEFF/, "");
    const pkg = JSON.parse(raw);
    return String(pkg?.version || "").trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function normalizeRecoveryLocale(raw = "") {
  const s = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (!s || s === "auto") return "";
  if (s.startsWith("zh-hant") || /^zh-(?:tw|hk|mo)(?:-|$)/.test(s)) return "zh-Hant";
  if (/^zh(?:-|$)/.test(s)) return "zh";
  if (/^ja(?:-|$)/.test(s)) return "ja";
  if (/^es(?:-|$)/.test(s)) return "es";
  if (/^ko(?:-|$)/.test(s)) return "ko";
  if (/^fr(?:-|$)/.test(s)) return "fr";
  if (/^de(?:-|$)/.test(s)) return "de";
  if (/^pt(?:-|$)/.test(s)) return "pt";
  if (/^en(?:-|$)/.test(s)) return "en";
  return "";
}

function detectBootRecoveryLocale(dataDir = "") {
  try {
    if (dataDir) {
      const settingsPath = path.join(dataDir, "desktop-settings.json");
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
        const lang = normalizeRecoveryLocale(parsed?.language || parsed?.uiLanguage || "");
        if (lang) return lang;
      }
    }
  } catch {}
  let sysLocale = "";
  try {
    sysLocale = String(app?.getLocale?.() || Intl.DateTimeFormat().resolvedOptions().locale || "");
  } catch {}
  return normalizeRecoveryLocale(sysLocale) || "en";
}

function buildBootCliRepairCommand(platform = process.platform) {
  if (platform === "darwin") {
    return "curl -fsSL https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh | bash";
  }
  if (platform === "win32") {
    return "irm https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.ps1 | iex";
  }
  return "npx -y localmcp-cli@latest --ui";
}

function resolveZeroDepMacAppBundlePath(execPath = process.execPath) {
  const normalized = String(execPath || "").replace(/\\/g, "/");
  const idx = normalized.indexOf(".app/Contents/");
  if (idx < 0) return "";
  return normalized.slice(0, idx + 4);
}

function findZeroDepLkgBackup({
  execPath = process.execPath,
  isPortable = IS_PORTABLE_MODE,
  platform = process.platform,
} = {}) {
  if (platform === "win32") {
    const rawExec = String(execPath || "");
    const pathMod = rawExec.includes("\\") ? path.win32 : rawExec.startsWith("/") ? path.posix : path;
    const installDir = pathMod.dirname(rawExec);
    if (!installDir) return "";
    const candidates = [];
    if (isPortable) {
      candidates.push(pathMod.join(pathMod.dirname(installDir), `${pathMod.basename(installDir)}.lkg`));
    } else {
      candidates.push(pathMod.join(pathMod.dirname(installDir), "LocalMCP.lkg"));
    }
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
    return "";
  }
  if (platform === "darwin") {
    const appBundle = resolveZeroDepMacAppBundlePath(execPath);
    if (!appBundle) return "";
    const parent = path.posix.dirname(appBundle);
    const base = path.posix.basename(appBundle);
    try {
      const entries = fs.readdirSync(parent, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith(`${base}.bak`)) {
          return path.posix.join(parent, entry.name);
        }
      }
    } catch {}
  }
  return "";
}

function parseRecoverySha256Sums(sumsText, artifactName) {
  const target = String(artifactName || "").trim().toLowerCase();
  if (!target || !sumsText) return "";
  const lines = String(sumsText).replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (m && m[2].trim().toLowerCase() === target) {
      return m[1].toLowerCase();
    }
  }
  return "";
}

function verifyRecoveryFileSha256(filePath, expectedHex) {
  return new Promise((resolve, reject) => {
    const expected = String(expectedHex || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      reject(new Error("Invalid expected SHA-256 checksum"));
      return;
    }
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => {
      const actual = hash.digest("hex").toLowerCase();
      if (actual !== expected) {
        reject(new Error(`SHA-256 mismatch: expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...`));
        return;
      }
      resolve(actual);
    });
  });
}

function downloadRecoveryFile(rawUrl, destPath, { onProgress = null, maxRedirects = 6, timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      try {
        if (destPath && fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {}
      reject(err);
    };
    const requestOnce = (urlStr, redirectsLeft) => {
      let parsed;
      try {
        parsed = new URL(urlStr);
      } catch (err) {
        finishErr(err);
        return;
      }
      if (!isSafeExternalUrl(urlStr)) {
        finishErr(new Error(`Blocked unsafe recovery download URL: ${urlStr}`));
        return;
      }
      const client = parsed.protocol === "http:" ? http : https;
      const req = client.get(
        urlStr,
        {
          headers: { "User-Agent": "LocalMCP-BootRecovery/1.0" },
          timeout: timeoutMs,
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              finishErr(new Error("Too many redirects while downloading recovery package"));
              return;
            }
            const nextUrl = new URL(res.headers.location, urlStr).toString();
            requestOnce(nextUrl, redirectsLeft - 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            finishErr(new Error(`Download failed with HTTP ${status} for ${urlStr}`));
            return;
          }
          const totalBytes = Number(res.headers["content-length"] || 0);
          let receivedBytes = 0;
          if (!destPath) {
            const chunks = [];
            res.on("data", (chunk) => {
              chunks.push(chunk);
              receivedBytes += chunk.length;
            });
            res.on("error", finishErr);
            res.on("end", () => {
              if (settled) return;
              settled = true;
              resolve(Buffer.concat(chunks).toString("utf8"));
            });
            return;
          }
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const out = fs.createWriteStream(destPath);
          let lastEmitAt = 0;
          res.on("data", (chunk) => {
            receivedBytes += chunk.length;
            if (typeof onProgress === "function") {
              const now = Date.now();
              if (now - lastEmitAt >= 120 || (totalBytes > 0 && receivedBytes >= totalBytes)) {
                lastEmitAt = now;
                const percent = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : -1;
                try {
                  onProgress({ receivedBytes, totalBytes, percent });
                } catch {}
              }
            }
          });
          res.on("error", (err) => {
            out.destroy();
            finishErr(err);
          });
          out.on("error", finishErr);
          out.on("finish", () => {
            out.close(() => {
              if (settled) return;
              settled = true;
              resolve({ destPath, receivedBytes, totalBytes });
            });
          });
          res.pipe(out);
        }
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Download timed out after ${timeoutMs}ms`));
      });
      req.on("error", finishErr);
    };
    requestOnce(rawUrl, maxRedirects);
  });
}

function escapePsSingleQuoted(value) {
  return String(value || "").replace(/'/g, "''");
}

function escapeShSingleQuoted(value) {
  return String(value || "").replace(/'/g, "'\\''");
}

function buildZeroDepWindowsMsiReinstallPs({ msiPath, targetExePath, currentPid }) {
  const msi = escapePsSingleQuoted(msiPath);
  const exe = escapePsSingleQuoted(targetExePath);
  const pid = Math.max(0, Number(currentPid) || 0);
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$parentPid = ${pid}`,
    "for ($i = 0; $i -lt 60; $i++) {",
    "  if ($parentPid -le 0 -or -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 300",
    "}",
    "Start-Sleep -Milliseconds 600",
    `$msiPath = '${msi}'`,
    `$targetExe = '${exe}'`,
    "$msiArgs = '/i \"' + $msiPath + '\" /qn /norestart'",
    "$proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgs -PassThru -Wait -WindowStyle Hidden",
    "if ($proc -and $proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $targetExe)) {",
    "  Start-Process -FilePath $targetExe -ArgumentList '--show-window --reconnect-once'",
    "}",
    "Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue",
    "",
  ].join("\r\n");
}

function buildZeroDepWindowsPortableReinstallPs({ zipPath, installDir, targetExePath, currentPid }) {
  const zip = escapePsSingleQuoted(zipPath);
  const dir = escapePsSingleQuoted(installDir);
  const exe = escapePsSingleQuoted(targetExePath);
  const pid = Math.max(0, Number(currentPid) || 0);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$parentPid = ${pid}`,
    "for ($i = 0; $i -lt 60; $i++) {",
    "  if ($parentPid -le 0 -or -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 300",
    "}",
    "Start-Sleep -Milliseconds 600",
    `$zipPath = '${zip}'`,
    `$installDir = '${dir}'`,
    `$targetExe = '${exe}'`,
    "$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('localmcp-rec-stage-' + [Guid]::NewGuid().ToString('N'))",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "[System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $stageDir)",
    "$srcRoot = $stageDir",
    "$topItems = @(Get-ChildItem -LiteralPath $stageDir)",
    "if ($topItems.Count -eq 1 -and $topItems[0].PSIsContainer -and (Test-Path -LiteralPath (Join-Path $topItems[0].FullName 'LocalMCP.exe'))) {",
    "  $srcRoot = $topItems[0].FullName",
    "}",
    "Get-ChildItem -LiteralPath $installDir -Force | Where-Object { $_.Name -ne 'data' -and $_.Name -ne 'portable.flag' } | ForEach-Object {",
    "  Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "Get-ChildItem -LiteralPath $srcRoot -Force | Where-Object { $_.Name -ne 'data' -and $_.Name -ne 'portable.flag' } | ForEach-Object {",
    "  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $installDir $_.Name) -Recurse -Force",
    "}",
    "Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue",
    "Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue",
    "if (Test-Path -LiteralPath $targetExe) {",
    "  Start-Process -FilePath $targetExe -ArgumentList '--show-window --reconnect-once'",
    "}",
    "",
  ].join("\r\n");
}

function buildZeroDepWindowsLkgRollbackPs({ lkgDir, installDir, targetExePath, currentPid, isPortable }) {
  const lkg = escapePsSingleQuoted(lkgDir);
  const dir = escapePsSingleQuoted(installDir);
  const exe = escapePsSingleQuoted(targetExePath);
  const pid = Math.max(0, Number(currentPid) || 0);
  const portableFlag = isPortable ? "$true" : "$false";
  return [
    "$ErrorActionPreference = 'Stop'",
    `$parentPid = ${pid}`,
    "for ($i = 0; $i -lt 60; $i++) {",
    "  if ($parentPid -le 0 -or -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 300",
    "}",
    "Start-Sleep -Milliseconds 600",
    `$lkgDir = '${lkg}'`,
    `$installDir = '${dir}'`,
    `$targetExe = '${exe}'`,
    `$isPortable = ${portableFlag}`,
    "if ($isPortable) {",
    "  Get-ChildItem -LiteralPath $installDir -Force | Where-Object { $_.Name -ne 'data' -and $_.Name -ne 'portable.flag' } | ForEach-Object {",
    "    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "  Get-ChildItem -LiteralPath $lkgDir -Force | Where-Object { $_.Name -ne 'data' -and $_.Name -ne 'portable.flag' } | ForEach-Object {",
    "    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $installDir $_.Name) -Recurse -Force",
    "  }",
    "} else {",
    "  $brokenDir = $installDir + '.broken-' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()",
    "  if (Test-Path -LiteralPath $installDir) { Move-Item -LiteralPath $installDir -Destination $brokenDir -Force }",
    "  Move-Item -LiteralPath $lkgDir -Destination $installDir -Force",
    "  Remove-Item -LiteralPath $brokenDir -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "if (Test-Path -LiteralPath $targetExe) {",
    "  Start-Process -FilePath $targetExe -ArgumentList '--show-window --reconnect-once'",
    "}",
    "",
  ].join("\r\n");
}

function buildZeroDepMacZipReinstallScript({ zipPath, targetAppPath, currentPid }) {
  const zip = escapeShSingleQuoted(zipPath);
  const appPath = escapeShSingleQuoted(targetAppPath);
  const pid = Math.max(0, Number(currentPid) || 0);
  return [
    "#!/bin/sh",
    "set -e",
    `PARENT_PID=${pid}`,
    "i=0",
    'while [ "$i" -lt 60 ]; do',
    '  if [ "$PARENT_PID" -le 0 ] || ! kill -0 "$PARENT_PID" 2>/dev/null; then',
    "    break",
    "  fi",
    "  sleep 0.3",
    "  i=$((i + 1))",
    "done",
    "sleep 0.5",
    `ZIP_PATH='${zip}'`,
    `TARGET_APP='${appPath}'`,
    'STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/localmcp-rec-XXXXXX")"',
    'cleanup() { rm -rf "$STAGE_DIR" "$ZIP_PATH"; }',
    "trap cleanup EXIT",
    'ditto -x -k "$ZIP_PATH" "$STAGE_DIR"',
    'NEW_APP="$(find "$STAGE_DIR" -maxdepth 2 -name "*.app" -type d | head -n 1)"',
    'if [ -z "$NEW_APP" ]; then exit 1; fi',
    'xattr -cr "$NEW_APP" 2>/dev/null || true',
    'BACKUP_APP="${TARGET_APP}.bak.$(date +%s)"',
    'if [ -d "$TARGET_APP" ]; then mv "$TARGET_APP" "$BACKUP_APP"; fi',
    'if ! mv "$NEW_APP" "$TARGET_APP"; then',
    '  if [ -d "$BACKUP_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi',
    "  exit 1",
    "fi",
    'rm -rf "$BACKUP_APP" 2>/dev/null || true',
    'open -a "$TARGET_APP" --args --show-window --reconnect-once',
    "",
  ].join("\n");
}

function buildZeroDepMacLkgRollbackScript({ lkgAppPath, targetAppPath, currentPid }) {
  const lkg = escapeShSingleQuoted(lkgAppPath);
  const appPath = escapeShSingleQuoted(targetAppPath);
  const pid = Math.max(0, Number(currentPid) || 0);
  return [
    "#!/bin/sh",
    "set -e",
    `PARENT_PID=${pid}`,
    "i=0",
    'while [ "$i" -lt 60 ]; do',
    '  if [ "$PARENT_PID" -le 0 ] || ! kill -0 "$PARENT_PID" 2>/dev/null; then',
    "    break",
    "  fi",
    "  sleep 0.3",
    "  i=$((i + 1))",
    "done",
    "sleep 0.5",
    `LKG_APP='${lkg}'`,
    `TARGET_APP='${appPath}'`,
    'BROKEN_APP="${TARGET_APP}.broken.$(date +%s)"',
    'if [ -d "$TARGET_APP" ]; then mv "$TARGET_APP" "$BROKEN_APP"; fi',
    'mv "$LKG_APP" "$TARGET_APP"',
    'rm -rf "$BROKEN_APP" 2>/dev/null || true',
    'open -a "$TARGET_APP" --args --show-window --reconnect-once',
    "",
  ].join("\n");
}

function spawnDetachedWindowsPs(psContent, tag) {
  const workDir = path.join(os.tmpdir(), "localmcp-recovery");
  fs.mkdirSync(workDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;
  const psPath = path.join(workDir, `${tag}-${stamp}.ps1`);
  const vbsPath = path.join(workDir, `${tag}-${stamp}.vbs`);
  fs.writeFileSync(psPath, `\uFEFF${psContent}`, "utf8");
  const psCmd = `powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${psPath}"`;
  const vbsContent = `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${psCmd.replace(/"/g, '""')}", 0, False\r\n`;
  fs.writeFileSync(vbsPath, vbsContent, "utf8");
  const child = spawn("wscript.exe", ["//B", "//NoLogo", vbsPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return { psPath, vbsPath };
}

function spawnDetachedPosixSh(shContent, tag) {
  const workDir = path.join(os.tmpdir(), "localmcp-recovery");
  fs.mkdirSync(workDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;
  const shPath = path.join(workDir, `${tag}-${stamp}.sh`);
  fs.writeFileSync(shPath, shContent, { encoding: "utf8", mode: 0o700 });
  const child = spawn("/bin/sh", [shPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return { shPath };
}

async function performZeroDepForceReinstall({
  dataDir = resolveEarlyRecoveryDataDir(),
  onProgress = null,
  platform = process.platform,
  isPortable = IS_PORTABLE_MODE,
  isDevRepo = IS_DEV_REPO,
  execPath = process.execPath,
  baseUrl = "",
  dryRun = false,
} = {}) {
  const allowDev = process.env.LOCAL_MCP_RECOVERY_ALLOW_DEV === "1" || dryRun;
  if (isDevRepo && !allowDev) {
    return {
      ok: false,
      devRepo: true,
      message: "当前为源码仓库开发运行模式，已阻止覆盖安装。请运行 npm ci && npm run desktop:ui，或点击打开官方下载页。",
    };
  }

  let artifactName = "";
  if (platform === "win32") {
    artifactName = isPortable ? "LocalMCP-win-x64-portable.zip" : "LocalMCP-win-x64.msi";
  } else if (platform === "darwin") {
    artifactName = "LocalMCP-mac-arm64.zip";
  } else {
    return {
      ok: false,
      unsupportedPlatform: true,
      message: "当前平台请使用终端修复命令或前往官方 Releases 页面重新安装。",
    };
  }

  const explicitBase = String(baseUrl || process.env.LOCAL_MCP_RECOVERY_BASE_URL || "").trim().replace(/\/+$/, "");
  const baseCandidates = explicitBase
    ? [explicitBase]
    : [RECOVERY_MIRROR_DOWNLOAD_BASE, RECOVERY_DOWNLOAD_BASE];
  for (const candBase of baseCandidates) {
    if (!isSafeExternalUrl(candBase)) {
      throw new Error(`Unsafe recovery base URL: ${candBase}`);
    }
  }

  const emit = (phase, percent, detail = "") => {
    if (typeof onProgress === "function") {
      try {
        onProgress({ phase, percent, detail, artifactName });
      } catch {}
    }
  };

  emit("checksums", 5, "SHA256SUMS.txt");
  let sumsText = "";
  let activeBase = baseCandidates[0];
  let lastSumsErr = null;
  for (const candBase of baseCandidates) {
    try {
      const txt = await downloadRecoveryFile(`${candBase}/SHA256SUMS.txt`, "");
      if (parseRecoverySha256Sums(txt, artifactName)) {
        sumsText = txt;
        activeBase = candBase;
        break;
      }
      lastSumsErr = new Error(`SHA256SUMS.txt from ${candBase} does not contain checksum for ${artifactName}`);
    } catch (err) {
      lastSumsErr = err;
    }
  }
  const expectedSha = parseRecoverySha256Sums(sumsText, artifactName);
  if (!expectedSha) {
    throw lastSumsErr || new Error(`SHA256SUMS.txt does not contain checksum for ${artifactName}`);
  }

  const workDir = path.join(os.tmpdir(), "localmcp-recovery");
  fs.mkdirSync(workDir, { recursive: true });
  const downloadPath = path.join(workDir, `${Date.now()}-${artifactName}`);
  emit("downloading", 10, artifactName);
  const downloadOrder = [activeBase, ...baseCandidates.filter((b) => b !== activeBase)];
  let lastDlErr = null;
  let downloadedOk = false;
  for (const candBase of downloadOrder) {
    try {
      await downloadRecoveryFile(`${candBase}/${artifactName}`, downloadPath, {
        onProgress: ({ percent, receivedBytes, totalBytes }) => {
          const scaled = percent >= 0 ? Math.min(90, 10 + Math.round(percent * 0.8)) : -1;
          emit(
            "downloading",
            scaled,
            `${Math.round(receivedBytes / 1048576)} MB${totalBytes > 0 ? ` / ${Math.round(totalBytes / 1048576)} MB` : ""}`
          );
        },
      });
      downloadedOk = true;
      break;
    } catch (err) {
      lastDlErr = err;
      try {
        fs.rmSync(downloadPath, { force: true });
      } catch {}
    }
  }
  if (!downloadedOk) {
    throw lastDlErr || new Error(`Failed to download ${artifactName}`);
  }

  emit("verifying", 92, artifactName);
  const actualSha = await verifyRecoveryFileSha256(downloadPath, expectedSha);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      artifactName,
      downloadPath,
      sha256: actualSha,
    };
  }

  try {
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, "reconnect-after-update.json"),
        JSON.stringify({ requestedAt: Date.now(), source: "boot-recovery-reinstall" }, null, 2),
        "utf8"
      );
    }
  } catch {}

  emit("installing", 96, artifactName);
  if (platform === "win32") {
    const installDir = path.win32.dirname(execPath);
    if (isPortable) {
      const ps = buildZeroDepWindowsPortableReinstallPs({
        zipPath: downloadPath,
        installDir,
        targetExePath: execPath,
        currentPid: process.pid,
      });
      spawnDetachedWindowsPs(ps, "reinstall-portable");
    } else {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
      const targetExe = path.win32.join(localAppData, "Programs", "LocalMCP", "LocalMCP.exe");
      const ps = buildZeroDepWindowsMsiReinstallPs({
        msiPath: downloadPath,
        targetExePath: targetExe,
        currentPid: process.pid,
      });
      spawnDetachedWindowsPs(ps, "reinstall-msi");
    }
  } else if (platform === "darwin") {
    const targetAppPath = resolveZeroDepMacAppBundlePath(execPath) || "/Applications/LocalMCP.app";
    const sh = buildZeroDepMacZipReinstallScript({
      zipPath: downloadPath,
      targetAppPath,
      currentPid: process.pid,
    });
    spawnDetachedPosixSh(sh, "reinstall-mac");
  }

  emit("relaunching", 100, artifactName);
  return {
    ok: true,
    launched: true,
    artifactName,
    sha256: actualSha,
  };
}

function performZeroDepLkgRollback({
  lkgPath,
  platform = process.platform,
  isPortable = IS_PORTABLE_MODE,
  execPath = process.execPath,
} = {}) {
  const candidate = String(lkgPath || "").trim();
  if (!candidate || !fs.existsSync(candidate)) {
    return { ok: false, message: "未找到可用的历史正常版本备份。" };
  }
  if (platform === "win32") {
    const installDir = path.win32.dirname(execPath);
    const ps = buildZeroDepWindowsLkgRollbackPs({
      lkgDir: candidate,
      installDir,
      targetExePath: execPath,
      currentPid: process.pid,
      isPortable,
    });
    spawnDetachedWindowsPs(ps, "rollback-lkg");
    return { ok: true, launched: true, lkgPath: candidate };
  }
  if (platform === "darwin") {
    const targetAppPath = resolveZeroDepMacAppBundlePath(execPath) || "/Applications/LocalMCP.app";
    const sh = buildZeroDepMacLkgRollbackScript({
      lkgAppPath: candidate,
      targetAppPath,
      currentPid: process.pid,
    });
    spawnDetachedPosixSh(sh, "rollback-lkg-mac");
    return { ok: true, launched: true, lkgPath: candidate };
  }
  return { ok: false, message: "当前平台不支持自动回退。" };
}

function buildZeroDepRecoveryCopy(locale) {
  const loc = normalizeRecoveryLocale(locale) || "zh";
  const TABLE = {
    "zh-Hant": {
      windowTitle: "LocalMCP · 啟動恢復",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP 啟動異常",
      dataSafe: "本機設定、存取金鑰與目錄白名單均儲存在獨立資料目錄，修復不會遺失",
      btnReinstall: "下載並覆蓋重裝",
      btnRollback: "回退上一版本",
      btnRelease: "官方下載頁",
      btnRetry: "重試啟動",
      btnCopyCli: "複製重裝指令",
      btnCopyAgent: "複製診斷給 AI",
      btnOpenDir: "開啟設定目錄",
      btnQuit: "退出",
      detailsSummary: "查看錯誤詳情與終端機重裝指令",
      statusChecking: "正在取得 SHA256SUMS.txt 校驗清單...",
      statusDownloading: "正在下載官方安裝包...",
      statusVerifying: "正在校驗 SHA-256 完整性...",
      statusInstalling: "已啟動覆蓋安裝程式，完成後將自動重啟...",
      statusRollback: "正在恢復上一正常版本，完成後將自動重啟...",
      copiedCli: "已複製終端機重裝指令，貼上 Enter 即可覆蓋重裝。",
      copiedAgent: "已複製 AI 診斷包，可直接貼上給 AI 排查。",
    },
    ja: {
      windowTitle: "LocalMCP · 起動リカバリ",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP の起動に失敗しました",
      dataSafe: "設定・キー・許可ディレクトリは安全に保護されています",
      btnReinstall: "ダウンロード修復",
      btnRollback: "前バージョンへ",
      btnRelease: "公式リリース",
      btnRetry: "再起動試行",
      btnCopyCli: "修復コマンド",
      btnCopyAgent: "AI 診断情報",
      btnOpenDir: "設定フォルダ",
      btnQuit: "終了",
      detailsSummary: "エラー詳細・修復コマンド",
      statusChecking: "SHA256SUMS.txt を取得中...",
      statusDownloading: "公式パッケージをダウンロード中...",
      statusVerifying: "SHA-256 整合性を検証中...",
      statusInstalling: "上書き修復を開始しました。完了後に再起動します...",
      statusRollback: "正常バージョンへ復元中。完了後に再起動します...",
      copiedCli: "修復コマンドをコピーしました。",
      copiedAgent: "AI 診断情報をコピーしました。",
    },
    en: {
      windowTitle: "LocalMCP · Startup Recovery",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP failed to start",
      dataSafe: "Settings, keys, and allowed roots remain preserved in data dir",
      btnReinstall: "Download & Repair",
      btnRollback: "Rollback LKG",
      btnRelease: "Official Releases",
      btnRetry: "Retry Launch",
      btnCopyCli: "Repair Command",
      btnCopyAgent: "AI Diagnostics",
      btnOpenDir: "Data Folder",
      btnQuit: "Quit",
      detailsSummary: "Error Details & Terminal Command",
      statusChecking: "Fetching SHA256SUMS.txt...",
      statusDownloading: "Downloading official package...",
      statusVerifying: "Verifying SHA-256 integrity...",
      statusInstalling: "Reinstall started. Reopening automatically...",
      statusRollback: "Restoring previous build. Reopening automatically...",
      copiedCli: "Copied terminal reinstall command.",
      copiedAgent: "Copied diagnostics for AI assistant.",
    },
    es: {
      windowTitle: "LocalMCP · Recuperación",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "Error al iniciar LocalMCP",
      dataSafe: "Ajustes, claves y carpetas siguen a salvo en el directorio de datos",
      btnReinstall: "Descargar y reparar",
      btnRollback: "Restaurar LKG",
      btnRelease: "Descargas oficiales",
      btnRetry: "Reintentar",
      btnCopyCli: "Copiar comando",
      btnCopyAgent: "Diagnóstico IA",
      btnOpenDir: "Carpeta datos",
      btnQuit: "Salir",
      detailsSummary: "Detalles del error y comando",
      statusChecking: "Obteniendo SHA256SUMS.txt...",
      statusDownloading: "Descargando paquete oficial...",
      statusVerifying: "Verificando SHA-256...",
      statusInstalling: "Instalación iniciada. Se reabrirá...",
      statusRollback: "Restaurando versión anterior...",
      copiedCli: "Comando copiado.",
      copiedAgent: "Diagnóstico para IA copiado.",
    },
    ko: {
      windowTitle: "LocalMCP · 시작 복구",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP 시작에 실패했습니다",
      dataSafe: "설정, 액세스 키 및 허용 폴더는 데이터 폴더에 안전하게 보관됩니다",
      btnReinstall: "다운로드 및 복구",
      btnRollback: "이전 버전 복원",
      btnRelease: "공식 릴리스",
      btnRetry: "다시 시작",
      btnCopyCli: "복구 명령어",
      btnCopyAgent: "AI 진단 정보",
      btnOpenDir: "데이터 폴더",
      btnQuit: "종료",
      detailsSummary: "오류 상세 및 터미널 명령어",
      statusChecking: "SHA256SUMS.txt 확인 중...",
      statusDownloading: "공식 패키지 다운로드 중...",
      statusVerifying: "SHA-256 무결성 검증 중...",
      statusInstalling: "재설치를 시작했습니다. 완료 후 자동으로 다시 열립니다...",
      statusRollback: "이전 빌드로 복원 중...",
      copiedCli: "터미널 재설치 명령어를 복사했습니다.",
      copiedAgent: "AI 진단 정보를 복사했습니다.",
    },
    fr: {
      windowTitle: "LocalMCP · Récupération",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "Échec du lancement de LocalMCP",
      dataSafe: "Réglages, clés et dossiers sont préservés dans le dossier de données",
      btnReinstall: "Télécharger et réparer",
      btnRollback: "Revenir (LKG)",
      btnRelease: "Téléchargements",
      btnRetry: "Relancer",
      btnCopyCli: "Commande terminal",
      btnCopyAgent: "Diagnostic IA",
      btnOpenDir: "Dossier données",
      btnQuit: "Quitter",
      detailsSummary: "Détails de l'erreur et commande",
      statusChecking: "Récupération de SHA256SUMS.txt...",
      statusDownloading: "Téléchargement du paquet officiel...",
      statusVerifying: "Vérification SHA-256...",
      statusInstalling: "Réinstallation lancée. Réouverture...",
      statusRollback: "Restauration précédente...",
      copiedCli: "Commande copiée.",
      copiedAgent: "Diagnostics IA copiés.",
    },
    de: {
      windowTitle: "LocalMCP · Start-Wiederherstellung",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP konnte nicht starten",
      dataSafe: "Einstellungen, Schlüssel und Ordner bleiben im Datenordner erhalten",
      btnReinstall: "Laden & Reparieren",
      btnRollback: "LKG zurücksetzen",
      btnRelease: "Offizielle Releases",
      btnRetry: "Neu starten",
      btnCopyCli: "Reparaturbefehl",
      btnCopyAgent: "KI-Diagnose",
      btnOpenDir: "Datenordner",
      btnQuit: "Beenden",
      detailsSummary: "Fehlerdetails & Terminalbefehl",
      statusChecking: "SHA256SUMS.txt wird geladen...",
      statusDownloading: "Offizielles Paket wird geladen...",
      statusVerifying: "SHA-256 wird geprüft...",
      statusInstalling: "Neuinstallation gestartet. Neustart folgt...",
      statusRollback: "Vorherige Version wird hergestellt...",
      copiedCli: "Terminalbefehl kopiert.",
      copiedAgent: "Diagnose für KI kopiert.",
    },
    pt: {
      windowTitle: "LocalMCP · Recuperação",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "Falha ao iniciar o LocalMCP",
      dataSafe: "Ajustes, chaves e pastas permanecem salvos na pasta de dados",
      btnReinstall: "Baixar e reparar",
      btnRollback: "Restaurar LKG",
      btnRelease: "Releases oficiais",
      btnRetry: "Tentar novamente",
      btnCopyCli: "Comando terminal",
      btnCopyAgent: "Diagnóstico IA",
      btnOpenDir: "Pasta de dados",
      btnQuit: "Sair",
      detailsSummary: "Detalhes do erro e comando",
      statusChecking: "Obtendo SHA256SUMS.txt...",
      statusDownloading: "Baixando pacote oficial...",
      statusVerifying: "Verificando SHA-256...",
      statusInstalling: "Reinstalação iniciada. Reabrindo...",
      statusRollback: "Restaurando versão anterior...",
      copiedCli: "Comando copiado.",
      copiedAgent: "Diagnóstico para IA copiado.",
    },
    zh: {
      windowTitle: "LocalMCP · 启动恢复",
      badge: "[ SYS // RECOVERY ]",
      statusTag: "[ FAULT ]",
      heading: "LocalMCP 启动异常",
      dataSafe: "本地配置、访问密钥与目录白名单保存在独立数据目录，修复不会丢失",
      btnReinstall: "下载并覆盖重装",
      btnRollback: "回退上一版本",
      btnRelease: "官方下载页",
      btnRetry: "重试启动",
      btnCopyCli: "复制重装命令",
      btnCopyAgent: "复制诊断给 AI",
      btnOpenDir: "打开配置目录",
      btnQuit: "退出",
      detailsSummary: "查看错误详情与终端重装命令",
      statusChecking: "正在获取 SHA256SUMS.txt 校验清单...",
      statusDownloading: "正在下载官方安装包...",
      statusVerifying: "正在校验 SHA-256 完整性...",
      statusInstalling: "已拉起覆盖安装程序，完成后将自动重启...",
      statusRollback: "正在恢复上一正常版本，完成后将自动重启...",
      copiedCli: "已复制终端重装命令，粘贴回车即可覆盖重装。",
      copiedAgent: "已复制 AI 诊断包，可直接粘贴给 AI 排查。",
    },
  };
  return TABLE[loc] || TABLE.zh;
}

function classifyBootFatalError(error, locale = "zh") {
  const loc = normalizeRecoveryLocale(locale) || "zh";
  const rawMsg = String(error && error.message ? error.message : error || "Unknown startup error");
  const code = String(error && error.code ? error.code : "");
  const modMatch = /Cannot find module\s+['"]([^'"]+)['"]/i.exec(rawMsg);
  if (code === "MODULE_NOT_FOUND" || modMatch) {
    const missing = modMatch ? modMatch[1] : "unknown";
    const msgs = {
      "zh-Hant": `程式檔案缺失或損壞（缺失模組：${missing}），點擊「下載並覆蓋重裝」即可修復。`,
      ja: `プログラムファイルが不足または破損（${missing}）。クリック一つで最新版を上書き修復できます。`,
      en: `Missing or incomplete module (${missing}). Download and repair the installation below.`,
      es: `Módulo faltante o incompleto (${missing}). Descarga y repara la instalación abajo.`,
      ko: `누락되거나 손상된 모듈(${missing})입니다. 아래에서 설치를 다운로드해 복구하세요.`,
      fr: `Module manquant ou corrompu (${missing}). Téléchargez et réparez l'installation ci-dessous.`,
      de: `Fehlendes oder beschädigtes Modul (${missing}). Laden Sie unten die Reparatur herunter.`,
      pt: `Módulo ausente ou corrompido (${missing}). Baixe e repare a instalação abaixo.`,
      zh: `程序文件缺失或损坏（缺失模块：${missing}），点击「下载并覆盖重装」即可修复。`,
    };
    return {
      category: "missing_module",
      missingModule: missing,
      summary: msgs[loc] || msgs.zh,
    };
  }
  if (/SyntaxError/i.test(rawMsg) || (error && error.name === "SyntaxError")) {
    const msgs = {
      "zh-Hant": "偵測到程式腳本檔案損壞，點擊「下載並覆蓋重裝」即可修復。",
      ja: "スクリプトファイルの破損を検出しました。最新版の上書き修復をお試しください。",
      en: "Detected a corrupted script file. Repair using the latest official release below.",
      es: "Se detectó un archivo de script dañado. Repáralo con la versión oficial abajo.",
      ko: "손상된 스크립트 파일이 감지되었습니다. 아래의 최신 공식 릴리스로 복구하세요.",
      fr: "Fichier script corrompu détecté. Réparez avec la dernière version officielle ci-dessous.",
      de: "Beschädigte Skriptdatei erkannt. Über die offizielle Version unten reparieren.",
      pt: "Arquivo de script corrompido detectado. Repare usando a versão oficial abaixo.",
      zh: "检测到程序脚本文件损坏，点击「下载并覆盖重装」即可修复。",
    };
    return {
      category: "corrupted_file",
      missingModule: "",
      summary: msgs[loc] || msgs.zh,
    };
  }
  const msgs = {
    "zh-Hant": "主程序啟動發生異常，可重試啟動、一鍵覆蓋重裝或回退上一可用版本。",
    ja: "メインプロセスの起動中に異常が発生しました。再試行または上書き修復をお試しください。",
    en: "A fatal error prevented startup. Retry launch or download & repair below.",
    es: "Un error fatal impidió el inicio. Reintenta abrir o descarga y repara abajo.",
    ko: "치명적 오류로 시작하지 못했습니다. 재시도하거나 아래에서 다운로드 및 복구를 실행하세요.",
    fr: "Une erreur fatale a empêché le démarrage. Relancez ou réparez ci-dessous.",
    de: "Schwerer Startfehler. Erneut starten oder unten herunterladen und reparieren.",
    pt: "Um erro fatal impediu a inicialização. Tente novamente ou repare abaixo.",
    zh: "主进程启动发生异常，可重试启动、一键覆盖重装或回退上一可用版本。",
  };
  return {
    category: "startup_crash",
    missingModule: "",
    summary: msgs[loc] || msgs.zh,
  };
}

function buildZeroDepBootRecoveryHtml({
  locale = "zh",
  dark = true,
  stage = "bootError",
  summary = "",
  detail = "",
  version = "unknown",
  dataDir = "",
  appDir = "",
  logPath = "",
  lkgPath = "",
  isDevRepo = false,
  cliRepairCmd = "",
  releaseUrl = RECOVERY_RELEASE_PAGE,
  agentPrompt = "",
}) {
  const c = buildZeroDepRecoveryCopy(locale);
  const esc = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const sysCode = dark ? "// ECLIPSE" : "// ZENITH";
  const stageBg = dark ? "#111110" : "#f5f4f1";
  const gridLine = dark ? "rgba(242,239,233,0.04)" : "rgba(22,21,19,0.05)";
  const panelBg = dark ? "#191815" : "#ffffff";
  const subBg = dark ? "#151412" : "#eeece6";
  const fg = dark ? "#f2efe9" : "#161513";
  const muted = dark ? "#9e988e" : "#666159";
  const border = dark ? "rgba(242,239,233,0.11)" : "rgba(22,21,19,0.13)";
  const hatchStripe = dark ? "rgba(242,239,233,0.03)" : "rgba(22,21,19,0.03)";
  const accent = dark ? "#dfb053" : "#e0ac42";
  const accentText = dark ? "#dfb053" : "#b8821e";
  const accentSoft = dark ? "rgba(223,176,83,0.12)" : "rgba(224,172,66,0.14)";
  const safeFg = dark ? "#3fb984" : "#1d6e4c";
  const faultFg = "#e55353";

  const iconSvg = (paths, size = 14, stroke = "currentColor", sw = 1.75) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

  const clientData = JSON.stringify({
    copy: c,
    cliRepairCmd,
    releaseUrl,
    agentPrompt,
    hasLkg: Boolean(lkgPath),
    isDevRepo: Boolean(isDevRepo),
  }).replace(/</g, "\\u003c");

  const diagText = [
    `LocalMCP Boot Recovery Diagnostics`,
    `Stage: ${stage}`,
    `Version: ${version}`,
    `Platform: ${process.platform} ${process.arch} (Electron ${process.versions.electron || "?"}, Node ${process.versions.node || "?"})`,
    `App Dir: ${appDir}`,
    `Data Dir: ${dataDir}`,
    logPath ? `Recovery Log: ${logPath}` : "",
    lkgPath ? `LKG Backup: ${lkgPath}` : "",
    "",
    "--- Error ---",
    detail,
  ]
    .filter(Boolean)
    .join("\n");

  const hasLkg = Boolean(lkgPath);
  const topRowHtml = hasLkg
    ? `
      <button id="btnReinstall" class="btn primary" onclick="doReinstall()">${iconSvg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>')}<span>${esc(c.btnReinstall)}</span></button>
      <button id="btnRollback" class="btn" onclick="doRollback()">${iconSvg('<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>')}<span>${esc(c.btnRollback)}</span></button>
      <button id="btnRelease" class="btn" onclick="doOpenRelease()">${iconSvg('<path d="M7 7h10v10"/><path d="M7 17 17 7"/>')}<span>${esc(c.btnRelease)}</span></button>
      <button id="btnRetry" class="btn" onclick="doRetry()">${iconSvg('<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>')}<span>${esc(c.btnRetry)}</span></button>
    `
    : `
      <button id="btnReinstall" class="btn primary span-2" onclick="doReinstall()">${iconSvg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>')}<span>${esc(c.btnReinstall)}</span></button>
      <button id="btnRelease" class="btn" onclick="doOpenRelease()">${iconSvg('<path d="M7 7h10v10"/><path d="M7 17 17 7"/>')}<span>${esc(c.btnRelease)}</span></button>
      <button id="btnRetry" class="btn" onclick="doRetry()">${iconSvg('<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>')}<span>${esc(c.btnRetry)}</span></button>
    `;

  return `<!doctype html>
<html lang="${(normalizeRecoveryLocale(locale) || "zh") === "zh" ? "zh-CN" : normalizeRecoveryLocale(locale)}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>${esc(c.windowTitle)}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background-color: ${stageBg};
    background-image:
      linear-gradient(to right, ${gridLine} 1px, transparent 1px),
      linear-gradient(to bottom, ${gridLine} 1px, transparent 1px);
    background-size: 28px 28px;
    color: ${fg};
    font-family: "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", -apple-system, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  .topbar {
    height: 40px;
    padding: 0 16px;
    background: ${panelBg};
    border-bottom: 1px solid ${border};
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    letter-spacing: 0.03em;
  }
  .brand-tile {
    width: 20px;
    height: 20px;
    border-radius: 2px;
    background: ${accent};
    color: #16130d;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .sys-code { color: ${muted}; font-weight: 600; }
  .fault-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: ${faultFg};
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .fault-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: ${faultFg};
  }
  .stage {
    flex: 1;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .panel {
    background: ${panelBg};
    border: 1px solid ${border};
    border-radius: 2px;
    overflow: hidden;
  }
  .hatch {
    height: 36px;
    padding: 0 16px;
    border-bottom: 1px solid ${border};
    background: repeating-linear-gradient(-45deg, transparent, transparent 6px, ${hatchStripe} 6px, ${hatchStripe} 12px);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  .badge { color: ${accentText}; font-weight: 700; letter-spacing: 0.04em; }
  .meta { color: ${muted}; }
  .hero {
    padding: 16px;
    display: flex;
    align-items: flex-start;
    gap: 14px;
    border-bottom: 1px solid ${border};
  }
  .hero-icon {
    width: 44px;
    height: 44px;
    border-radius: 2px;
    background: ${accentSoft};
    border: 1px solid ${accent};
    color: ${accentText};
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .hero-copy { flex: 1; min-width: 0; }
  h1 {
    margin: 0 0 4px;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.3;
    color: ${fg};
  }
  .summary {
    margin: 0;
    font-size: 13.5px;
    color: ${muted};
    line-height: 1.45;
  }
  .row {
    padding: 10px 16px;
    border-bottom: 1px solid ${border};
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 13.5px;
  }
  .safe-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: ${fg};
    min-width: 0;
  }
  .safe-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: ${safeFg};
    flex-shrink: 0;
  }
  .path-chip {
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    color: ${muted};
  }
  .actions-wrap {
    padding: 14px 16px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .action-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
  }
  .btn {
    appearance: none;
    height: 32px;
    padding: 0 10px;
    border-radius: 2px;
    border: 1px solid ${border};
    background: ${subBg};
    color: ${fg};
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: border-color 120ms ease, filter 120ms ease;
  }
  .btn.span-2 { grid-column: span 2; }
  .btn:hover:not(:disabled) { border-color: ${accent}; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn.primary {
    background: ${accent};
    color: #16130d;
    border-color: ${accent};
    font-weight: 600;
  }
  .btn.primary:hover:not(:disabled) { filter: brightness(1.06); }
  .progress-wrap {
    display: none;
    margin: 0 16px 12px;
    padding: 10px 12px;
    background: ${subBg};
    border: 1px solid ${border};
    border-radius: 2px;
  }
  .progress-wrap.active { display: block; }
  .progress-head {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    margin-bottom: 6px;
    font-variant-numeric: tabular-nums;
  }
  .progress-track { height: 5px; background: ${border}; border-radius: 2px; overflow: hidden; }
  .progress-bar { height: 100%; width: 0%; background: ${accent}; transition: width 160ms linear; }
  #statusMsg {
    min-height: 20px;
    padding: 0 16px 12px;
    font-size: 13px;
    color: ${accent};
    display: none;
  }
  #statusMsg.visible { display: block; }
  details.diag {
    background: ${panelBg};
    border: 1px solid ${border};
    border-radius: 2px;
    overflow: hidden;
  }
  summary {
    height: 36px;
    padding: 0 16px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    color: ${muted};
    font-weight: 600;
    list-style: none;
    user-select: none;
  }
  summary::-webkit-details-marker { display: none; }
  summary:hover { color: ${fg}; }
  .diag-body {
    padding: 12px 16px 14px;
    border-top: 1px solid ${border};
    background: ${subBg};
  }
  .cli-box {
    margin: 0 0 10px;
    padding: 8px 10px;
    background: ${panelBg};
    border: 1px solid ${border};
    border-radius: 2px;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    color: ${accent};
    word-break: break-all;
    user-select: all;
  }
  textarea {
    width: 100%;
    height: 128px;
    margin: 0;
    padding: 10px;
    background: ${panelBg};
    color: ${muted};
    border: 1px solid ${border};
    border-radius: 2px;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    line-height: 1.45;
    resize: vertical;
  }
  .footer {
    height: 28px;
    padding: 0 16px;
    background: ${panelBg};
    border-top: 1px solid ${border};
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 13px;
    color: ${muted};
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <span class="brand-tile">${iconSvg('<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>', 13, "#16130d", 2.25)}</span>
      <span>LocalMCP</span>
      <span class="sys-code">${sysCode}</span>
    </div>
    <div class="fault-pill"><span class="fault-dot"></span><span>${esc(c.statusTag)}</span></div>
  </header>

  <main class="stage">
    <section class="panel">
      <div class="hatch">
        <span class="badge">${esc(c.badge)}</span>
        <span class="meta">v${esc(version)} · ${esc(process.platform)} ${esc(process.arch)}</span>
      </div>

      <div class="hero">
        <div class="hero-icon">${iconSvg('<path d="M12 9v4"/><path d="M12 17h.01"/><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/>', 20, accentText, 1.75)}</div>
        <div class="hero-copy">
          <h1>${esc(c.heading)}</h1>
          <p class="summary" id="errorSummary">${esc(summary)}</p>
        </div>
      </div>

      <div class="row">
        <div class="safe-label">
          <span class="safe-dot"></span>
          <span>${esc(c.dataSafe)}</span>
        </div>
        <span class="path-chip" title="${esc(dataDir)}">${esc(dataDir)}</span>
      </div>

      <div class="actions-wrap">
        <div class="action-grid">${topRowHtml}</div>
        <div class="action-grid">
          <button id="btnCopyCli" class="btn" onclick="doCopyCli()">${iconSvg('<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>')}<span>${esc(c.btnCopyCli)}</span></button>
          <button id="btnCopyAgent" class="btn" onclick="doCopyAgent()">${iconSvg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>')}<span>${esc(c.btnCopyAgent)}</span></button>
          <button id="btnOpenDir" class="btn" onclick="doOpenDir()">${iconSvg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>')}<span>${esc(c.btnOpenDir)}</span></button>
          <button id="btnQuit" class="btn" onclick="doQuit()">${iconSvg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>')}<span>${esc(c.btnQuit)}</span></button>
        </div>
      </div>

      <div class="progress-wrap" id="progressWrap">
        <div class="progress-head">
          <span id="progressLabel"></span>
          <span id="progressPct"></span>
        </div>
        <div class="progress-track"><div class="progress-bar" id="progressBar"></div></div>
      </div>
      <div id="statusMsg"></div>
    </section>

    <details class="diag">
      <summary>
        <span>[ SYS // LOGS ] ${esc(c.detailsSummary)}</span>
        ${iconSvg('<path d="m6 9 6 6 6-6"/>', 14, muted, 1.75)}
      </summary>
      <div class="diag-body">
        <div class="cli-box">${esc(cliRepairCmd)}</div>
        <textarea id="diagLog" readonly>${esc(diagText)}</textarea>
      </div>
    </details>
  </main>

  <footer class="footer">
    <span>STAGE // ${esc(stage)}</span>
    <span>v${esc(version)} · ZERO-DEP RECOVERY</span>
  </footer>
</div>
<script>
const api = window.localmcpRecovery;
const DATA = ${clientData};
const statusEl = document.getElementById("statusMsg");
const progWrap = document.getElementById("progressWrap");
const progLabel = document.getElementById("progressLabel");
const progPct = document.getElementById("progressPct");
const progBar = document.getElementById("progressBar");

function setTip(text) {
  const clean = String(text || "");
  statusEl.textContent = clean;
  statusEl.classList.toggle("visible", Boolean(clean));
}
function setBusy(busy) {
  ["btnReinstall", "btnRollback", "btnRetry"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = Boolean(busy);
  });
}
if (api && typeof api.onProgress === "function") {
  api.onProgress((info) => {
    if (!info) return;
    progWrap.classList.add("active");
    const phaseMap = {
      checksums: DATA.copy.statusChecking,
      downloading: DATA.copy.statusDownloading,
      verifying: DATA.copy.statusVerifying,
      installing: DATA.copy.statusInstalling,
      relaunching: DATA.copy.statusInstalling,
    };
    const baseText = phaseMap[info.phase] || DATA.copy.statusDownloading;
    progLabel.textContent = info.detail ? baseText + " (" + info.detail + ")" : baseText;
    if (typeof info.percent === "number" && info.percent >= 0) {
      progPct.textContent = info.percent + "%";
      progBar.style.width = Math.max(4, Math.min(100, info.percent)) + "%";
    } else {
      progPct.textContent = "...";
      progBar.style.width = "35%";
    }
  });
}

async function doReinstall() {
  setBusy(true);
  progWrap.classList.add("active");
  progLabel.textContent = DATA.copy.statusChecking;
  progPct.textContent = "5%";
  progBar.style.width = "5%";
  setTip(DATA.copy.statusChecking);
  try {
    const res = await api.invoke("forceReinstall");
    if (res && res.ok) {
      progPct.textContent = "100%";
      progBar.style.width = "100%";
      setTip(DATA.copy.statusInstalling);
    } else {
      setBusy(false);
      setTip((res && res.message) || "Failed");
    }
  } catch (err) {
    setBusy(false);
    setTip(String(err && err.message ? err.message : err));
  }
}

async function doRollback() {
  setBusy(true);
  setTip(DATA.copy.statusRollback);
  try {
    const res = await api.invoke("rollbackLkg");
    if (!res || !res.ok) {
      setBusy(false);
      setTip((res && res.message) || "Rollback failed");
    }
  } catch (err) {
    setBusy(false);
    setTip(String(err && err.message ? err.message : err));
  }
}

async function doOpenRelease() {
  try { await api.invoke("openRelease"); } catch (err) { setTip(String(err)); }
}
async function doRetry() {
  try { await api.invoke("retryLaunch"); } catch (err) { setTip(String(err)); }
}
async function doCopyCli() {
  try { await api.invoke("copyText", { text: DATA.cliRepairCmd }); setTip(DATA.copy.copiedCli); } catch (err) { setTip(String(err)); }
}
async function doCopyAgent() {
  try { await api.invoke("copyText", { text: DATA.agentPrompt }); setTip(DATA.copy.copiedAgent); } catch (err) { setTip(String(err)); }
}
async function doOpenDir() {
  try { await api.invoke("openDataDir"); } catch (err) { setTip(String(err)); }
}
async function doQuit() {
  try { await api.invoke("quit"); } catch {}
}
</script>
</body>
</html>`;
}

let bootRecoveryWindowActive = false;
let activeBootRecoveryWindow = null;
let bootRecoveryPreloadFile = "";
let bootRecoveryHtmlFile = "";

function cleanupBootRecoveryTempFiles() {
  for (const fp of [bootRecoveryPreloadFile, bootRecoveryHtmlFile]) {
    if (!fp) continue;
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
  }
  bootRecoveryPreloadFile = "";
  bootRecoveryHtmlFile = "";
}

async function showBootRecoveryWindow({ stage = "bootError", error = null } = {}) {
  if (!IS_ELECTRON_MAIN || bootRecoveryWindowActive) return;
  bootRecoveryWindowActive = true;

  const dataDir = resolveEarlyRecoveryDataDir();
  try {
    if (dataDir && app && typeof app.setPath === "function" && !app.isReady?.()) {
      fs.mkdirSync(dataDir, { recursive: true });
      app.setPath("userData", dataDir);
    }
  } catch {}
  const version = readEarlyRecoveryAppVersion();
  const locale = detectBootRecoveryLocale(dataDir);
  const classified = classifyBootFatalError(error, locale);
  const detail = String(error && error.stack ? error.stack : error && error.message ? error.message : error || stage);
  const lkgPath = findZeroDepLkgBackup({
    execPath: process.execPath,
    isPortable: IS_PORTABLE_MODE,
    platform: process.platform,
  });
  const cliRepairCmd = buildBootCliRepairCommand(process.platform);

  let logPath = "";
  try {
    const logDir = path.join(dataDir, ".mcp-logs");
    fs.mkdirSync(logDir, { recursive: true });
    logPath = path.join(logDir, "boot-recovery.log");
    fs.appendFileSync(
      logPath,
      `\n[${new Date().toISOString()}] stage=${stage} category=${classified.category} version=${version}\n${detail}\n`,
      "utf8"
    );
  } catch {}

  try {
    app.releaseSingleInstanceLock();
  } catch {}

  const agentPrompt = [
    "LocalMCP 桌面客户端在启动阶段触发了零依赖恢复救生艇，请帮我排查并修复（优先覆盖重装最新版，保留原配置与密钥）：",
    "",
    `- Stage: ${stage} (${classified.category})`,
    classified.missingModule ? `- Missing Module: ${classified.missingModule}` : "",
    `- Platform: ${process.platform} ${process.arch}`,
    `- Version: ${version}`,
    `- App Dir: ${APP_DIR}`,
    `- Data Dir: ${dataDir}`,
    `- Latest Release: ${RECOVERY_RELEASE_PAGE}`,
    `- One-Line Reinstall: ${cliRepairCmd}`,
    "",
    detail,
  ]
    .filter(Boolean)
    .join("\n");

  const openUi = () => {
    const probeFile = String(process.env.LOCAL_MCP_RECOVERY_PROBE_FILE || "").trim();
    try {
      const dark = Boolean(nativeTheme?.shouldUseDarkColors);
      const html = buildZeroDepBootRecoveryHtml({
        locale,
        dark,
        stage,
        summary: classified.summary,
        detail,
        version,
        dataDir,
        appDir: APP_DIR,
        logPath,
        lkgPath,
        isDevRepo: IS_DEV_REPO,
        cliRepairCmd,
        releaseUrl: RECOVERY_RELEASE_PAGE,
        agentPrompt,
      });

      const preloadDir = path.join(os.tmpdir(), "localmcp-recovery");
      fs.mkdirSync(preloadDir, { recursive: true });
      const stamp = `${process.pid}-${Date.now()}`;
      bootRecoveryPreloadFile = path.join(preloadDir, `recovery-preload-${stamp}.cjs`);
      bootRecoveryHtmlFile = path.join(preloadDir, `recovery-ui-${stamp}.html`);
      fs.writeFileSync(
        bootRecoveryPreloadFile,
        [
          '"use strict";',
          'const { contextBridge, ipcRenderer } = require("electron");',
          'contextBridge.exposeInMainWorld("localmcpRecovery", {',
          '  invoke: (action, payload) => ipcRenderer.invoke("localmcp-recovery:action", { action, payload }),',
          '  onProgress: (cb) => {',
          '    if (typeof cb !== "function") return () => {};',
          '    const fn = (_e, data) => cb(data);',
          '    ipcRenderer.on("localmcp-recovery:progress", fn);',
          '    return () => ipcRenderer.removeListener("localmcp-recovery:progress", fn);',
          "  },",
          "});",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(bootRecoveryHtmlFile, html, "utf8");

      let recoveryWin = null;
      let recoveryIntentionalExit = false;
      try {
        ipcMain.removeHandler("localmcp-recovery:action");
      } catch {}
      ipcMain.handle("localmcp-recovery:action", async (_event, req) => {
        const action = String(req?.action || "");
        const payload = req?.payload || {};
        switch (action) {
          case "forceReinstall": {
            const res = await performZeroDepForceReinstall({
              dataDir,
              onProgress: (info) => {
                if (recoveryWin && !recoveryWin.isDestroyed()) {
                  recoveryWin.webContents.send("localmcp-recovery:progress", info);
                }
              },
            });
            if (res?.ok && res?.launched) {
              setTimeout(() => {
                recoveryIntentionalExit = true;
                cleanupBootRecoveryTempFiles();
                app.exit(0);
              }, 300);
            }
            return res;
          }
          case "rollbackLkg": {
            const res = performZeroDepLkgRollback({ lkgPath });
            if (res?.ok && res?.launched) {
              setTimeout(() => {
                recoveryIntentionalExit = true;
                cleanupBootRecoveryTempFiles();
                app.exit(0);
              }, 300);
            }
            return res;
          }
          case "openRelease":
            await shell.openExternal(RECOVERY_RELEASE_PAGE);
            return { ok: true };
          case "copyText":
            clipboard.writeText(String(payload?.text || ""));
            return { ok: true };
          case "openDataDir":
            fs.mkdirSync(dataDir, { recursive: true });
            await shell.openPath(dataDir);
            return { ok: true };
          case "retryLaunch": {
            recoveryIntentionalExit = true;
            cleanupBootRecoveryTempFiles();
            const cleanArgs = process.argv.slice(1).filter((a) => a !== "--silent");
            delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
            delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
            app.relaunch({ args: [...cleanArgs, "--show-window"] });
            app.exit(0);
            return { ok: true };
          }
          case "quit":
            recoveryIntentionalExit = true;
            cleanupBootRecoveryTempFiles();
            app.exit(0);
            return { ok: true };
          default:
            return { ok: false, message: `Unknown recovery action: ${action}` };
        }
      });

      const copy = buildZeroDepRecoveryCopy(locale);
      recoveryWin = new BrowserWindow({
        title: copy.windowTitle,
        width: 780,
        height: 620,
        minWidth: 640,
        minHeight: 500,
        show: !probeFile,
        autoHideMenuBar: true,
        backgroundColor: dark ? "#111110" : "#f5f4f1",
        webPreferences: {
          preload: bootRecoveryPreloadFile,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
          spellcheck: false,
        },
      });
      activeBootRecoveryWindow = recoveryWin;

      recoveryWin.webContents.setWindowOpenHandler(({ url }) => {
        if (isSafeExternalUrl(url)) void shell.openExternal(url);
        return { action: "deny" };
      });

      recoveryWin.on("closed", () => {
        activeBootRecoveryWindow = null;
        cleanupBootRecoveryTempFiles();
        if (!recoveryIntentionalExit) {
          app.exit(1);
        }
      });

      if (probeFile) {
        recoveryWin.webContents.once("did-finish-load", async () => {
          try {
            const dom = await recoveryWin.webContents.executeJavaScript(
              `({
                title: document.title,
                summary: document.getElementById("errorSummary")?.textContent || "",
                hasReinstallBtn: Boolean(document.getElementById("btnReinstall")),
                hasRollbackBtn: Boolean(document.getElementById("btnRollback")),
                hasReleaseBtn: Boolean(document.getElementById("btnRelease")),
                hasCopyCliBtn: Boolean(document.getElementById("btnCopyCli")),
                hasBridge: Boolean(window.localmcpRecovery && typeof window.localmcpRecovery.invoke === "function"),
              })`
            );
            fs.mkdirSync(path.dirname(probeFile), { recursive: true });
            fs.writeFileSync(
              probeFile,
              JSON.stringify({ ok: true, stage, category: classified.category, missingModule: classified.missingModule, logPath, lkgPath, dom }, null, 2),
              "utf8"
            );
          } catch (probeErr) {
            try {
              fs.writeFileSync(probeFile, JSON.stringify({ ok: false, error: String(probeErr) }, null, 2), "utf8");
            } catch {}
          } finally {
            recoveryIntentionalExit = true;
            cleanupBootRecoveryTempFiles();
            app.exit(0);
          }
        });
      }

      void recoveryWin.loadFile(bootRecoveryHtmlFile).catch((loadErr) => {
        try {
          process.stderr.write(`[boot-recovery] loadFile error: ${loadErr?.stack || loadErr}\n`);
        } catch {}
        if (probeFile) {
          try {
            fs.writeFileSync(probeFile, JSON.stringify({ ok: false, error: String(loadErr) }, null, 2), "utf8");
          } catch {}
          cleanupBootRecoveryTempFiles();
          app.exit(1);
        }
      });
      if (!probeFile) {
        recoveryWin.show();
        recoveryWin.focus();
      }
      return;
    } catch (openUiErr) {
      cleanupBootRecoveryTempFiles();
      try {
        process.stderr.write(`[boot-recovery] openUi error: ${openUiErr?.stack || openUiErr}\n`);
      } catch {}
      if (probeFile) {
        try {
          fs.writeFileSync(probeFile, JSON.stringify({ ok: false, error: String(openUiErr?.stack || openUiErr) }, null, 2), "utf8");
        } catch {}
        app.exit(1);
        return;
      }
    }

    try {
      const copy = buildZeroDepRecoveryCopy(locale);
      const buttons = [copy.btnRelease, copy.btnCopyCli, copy.btnQuit];
      const idx = dialog.showMessageBoxSync({
        type: "error",
        title: copy.windowTitle,
        message: copy.heading,
        detail: `${classified.summary}\n\n${copy.dataSafe}\n\n${detail.slice(0, 600)}`,
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        noLink: true,
      });
      if (idx === 0) {
        void shell.openExternal(RECOVERY_RELEASE_PAGE);
      } else if (idx === 1) {
        clipboard.writeText(cliRepairCmd);
      }
    } catch {}
    app.exit(1);
  };

  if (app.isReady()) {
    openUi();
  } else {
    app.once("ready", () => {
      try {
        openUi();
      } catch (readyErr) {
        try {
          process.stderr.write(`[boot-recovery] ready error: ${readyErr?.stack || readyErr}\n`);
        } catch {}
        app.exit(1);
      }
    });
  }
}

let activeRuntimeForErrors = null;
let bootCompleted = false;
let recordUpdateApplyFailureHook = null;

function handleStartupFatalError(kind, detail, rawErr = null) {
  try {
    activeRuntimeForErrors?.writeAppLog("error", `${kind}: ${detail}`);
  } catch {}
  if (!bootCompleted) {
    try {
      const dataDir = activeRuntimeForErrors?.dataDir || resolveEarlyRecoveryDataDir();
      const ver = activeRuntimeForErrors?.appVersion || readEarlyRecoveryAppVersion();
      if (typeof recordUpdateApplyFailureHook === "function") {
        recordUpdateApplyFailureHook(dataDir, ver, `${kind}: ${String(detail).slice(0, 120)}`);
      }
    } catch {}
    if (IS_SMOKE_TEST) {
      try {
        process.stderr.write(`MCP_DESKTOP_BOOT_FATAL:${JSON.stringify({ kind, detail: String(detail).slice(0, 600) })}\n`);
      } catch {}
      try {
        app?.releaseSingleInstanceLock?.();
      } catch {}
      app?.exit?.(1);
      return;
    }
    void showBootRecoveryWindow({
      stage: kind,
      error: rawErr instanceof Error ? rawErr : new Error(String(detail || kind)),
    });
  }
}

if (IS_ELECTRON_MAIN) {
  process.on("uncaughtException", (err) => {
    const code = err && err.code ? String(err.code) : "";
    const msg = err && err.message ? String(err.message) : String(err);
    if (msg === "aborted" || code === "ECONNRESET" || code === "EPIPE") {
      return;
    }
    handleStartupFatalError("uncaughtException", err?.stack || msg, err);
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    if (msg === "aborted" || msg.includes("AbortError")) {
      return;
    }
    handleStartupFatalError("unhandledRejection", msg, reason instanceof Error ? reason : new Error(msg));
  });
}

// BOOT_RECOVERY_GUARD_INSTALLED
let getDeviceIconState;
let setDeviceIconPreset;
let importCustomDeviceIcon;
let buildMacAppMenuKey;
let buildMacAppMenuTemplate;
let applyPreparedFullUpdateLocked;
let cleanupLegacyHotUpdateArtifacts;
let cleanupLegacyElectronUpdaterCache;
let cleanupLegacyNsisUserInstall;
let cleanupLegacyProgramFilesInstall;
let cleanupStaleLkgArtifacts;
let compareSemver;
let consumePostUpdateMarker;
let consumeReconnectMarker;
let ejectMountedLocalMcpDmgs;
let healWindowsInstalledShortcuts;
let isRunningFromMacDmgVolume;
let isSafeIdleWindow;
let isUpdateBlockedByCircuit;
let launchMacAppRelaunch;
let launchMacDmgMoveToApplications;
let launchMacSilentInstaller;
let launchMacUninstallScript;
let launchWindowsFastUpdater;
let launchWindowsPortableUpdater;
let launchWindowsSilentInstaller;
let launchWindowsUninstallScript;
let markBootHealthy;
let recordBootAttempt;
let evaluateBootCrashCircuit;
let recordUpdateApplyFailure;
let recordUpdateApplySuccess;
let resolveMacAppBundlePath;
let resolveMacDmgVolumePath;
let writePostUpdateMarker;
let writeReconnectMarker;
let createAppIconPng;
let createMacTrayIconPng;
let migrateLegacyUserData;
let applyChromiumStartupSwitches;
let clearGpuCrashState;
let computeAdaptiveZoomFactor;
let detectHardwareProfile;
let normalizeWindowBounds;
let reclaimMemoryAfterWindowClosed;
let recordGpuCrash;
let createProtocolRouter;
let forwardProtocolJoinToBackend;
let registerProtocolClient;
let RuntimeManager;
let countActiveAgentTasks;
let normalizeUpdatePolicy;
let allocateAutoInstanceSlot;
let detectCtrlLaunchModifier;
let parseDesktopMultiInstanceArgs;
let releaseInstanceLockFile;
let writeInstanceLockFile;

let localModulesLoaded = false;
if (IS_ELECTRON_MAIN) {
  try {
    ({
      getDeviceIconState,
      setDeviceIconPreset,
      importCustomDeviceIcon,
    } = require("./device-icon.cjs"));
    ({ buildMacAppMenuKey, buildMacAppMenuTemplate } = require("./mac-menu.cjs"));
    ({
      applyPreparedFullUpdateLocked,
      cleanupLegacyHotUpdateArtifacts,
      cleanupLegacyElectronUpdaterCache,
      cleanupLegacyNsisUserInstall,
      cleanupLegacyProgramFilesInstall,
      cleanupStaleLkgArtifacts,
      compareSemver,
      consumePostUpdateMarker,
      consumeReconnectMarker,
      ejectMountedLocalMcpDmgs,
      healWindowsInstalledShortcuts,
      isRunningFromMacDmgVolume,
      isSafeIdleWindow,
      isUpdateBlockedByCircuit,
      launchMacAppRelaunch,
      launchMacDmgMoveToApplications,
      launchMacSilentInstaller,
      launchMacUninstallScript,
      launchWindowsFastUpdater,
      launchWindowsPortableUpdater,
      launchWindowsSilentInstaller,
      launchWindowsUninstallScript,
      markBootHealthy,
      recordBootAttempt,
      evaluateBootCrashCircuit,
      recordUpdateApplyFailure,
      recordUpdateApplySuccess,
      resolveMacAppBundlePath,
      resolveMacDmgVolumePath,
      writePostUpdateMarker,
      writeReconnectMarker,
    } = require("./hot-updater.cjs"));
    recordUpdateApplyFailureHook = recordUpdateApplyFailure;
    ({ createAppIconPng, createMacTrayIconPng } = require("./icon-gen.cjs"));
    ({ migrateLegacyUserData } = require("./migration.cjs"));
    ({
      applyChromiumStartupSwitches,
      clearGpuCrashState,
      computeAdaptiveZoomFactor,
      detectHardwareProfile,
      normalizeWindowBounds,
      reclaimMemoryAfterWindowClosed,
      recordGpuCrash,
    } = require("./perf-profile.cjs"));
    ({
      createProtocolRouter,
      forwardProtocolJoinToBackend,
      registerProtocolClient,
    } = require("./protocol-handler.cjs"));
    ({ RuntimeManager } = require("./runtime-manager.cjs"));
    ({
      countActiveAgentTasks,
      normalizeUpdatePolicy,
    } = require("../src/core/update-state.cjs"));
    ({
      allocateAutoInstanceSlot,
      detectCtrlLaunchModifier,
      parseDesktopMultiInstanceArgs,
      releaseInstanceLockFile,
      writeInstanceLockFile,
    } = require("../src/core/instance-coordination.cjs"));
    localModulesLoaded = true;
  } catch (bootLoadErr) {
    handleStartupFatalError(
      "moduleLoadError",
      bootLoadErr?.stack || bootLoadErr?.message || String(bootLoadErr),
      bootLoadErr
    );
  }
}

let DEFAULT_USER_DATA_DIR = "";
let MULTI_INSTANCE_ARGS = { explicitMulti: false, profileSlug: "", wantsNewInstance: false };
let CLI_USER_DATA_DIR = "";
let SMOKE_EPHEMERAL_DIR = "";
let FIXED_USER_DATA_DIR = "";
let FIXED_DATA_DIR_OVERRIDE = "";
let FIXED_INSTANCE_ID = "";
let FIXED_INSTANCE_LABEL = "";
let HAS_INSTANCE_SLOT_LOCK = false;
let STARTUP_PERF = { gpuFallbackActive: false, gpuStatePath: "" };
let gotSingleInstanceLock = false;

if (IS_ELECTRON_MAIN && localModulesLoaded) {
  try {
    // Fix userData to a pure-ASCII, space-free directory (%APPDATA%\local-mcp / ~/Library/Application Support/local-mcp),
    // and isolate --smoke-test into a disposable temp folder so smoke runs never collide with a live desktop instance.
    app.setName(APP_DISPLAY_NAME);
    MULTI_INSTANCE_ARGS = parseDesktopMultiInstanceArgs(process.argv, process.env);
    CLI_USER_DATA_DIR = parseUserDataDirArg(process.argv);

    if (IS_SMOKE_TEST) {
      const customSmokeDir = String(process.env.LOCAL_MCP_SMOKE_DATA_DIR || "").trim();
      if (customSmokeDir) {
        FIXED_USER_DATA_DIR = path.resolve(customSmokeDir);
        fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
      } else {
        SMOKE_EPHEMERAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-smoke-"));
        FIXED_USER_DATA_DIR = SMOKE_EPHEMERAL_DIR;
      }
      DEFAULT_USER_DATA_DIR = FIXED_USER_DATA_DIR;
    } else {
      DEFAULT_USER_DATA_DIR = path.join(resolveSafeAppDataDir(), "local-mcp");
      FIXED_USER_DATA_DIR = DEFAULT_USER_DATA_DIR;
      if (MULTI_INSTANCE_ARGS.explicitMulti) {
        const profilesRoot = IS_PORTABLE_MODE
          ? path.join(EXE_DIR, "data-profiles")
          : path.join(resolveSafeAppDataDir(), "local-mcp-profiles");
        if (MULTI_INSTANCE_ARGS.profileSlug) {
          const slug = IS_DEV_REPO ? `dev-${MULTI_INSTANCE_ARGS.profileSlug}` : MULTI_INSTANCE_ARGS.profileSlug;
          FIXED_USER_DATA_DIR = path.join(profilesRoot, slug);
          FIXED_DATA_DIR_OVERRIDE = FIXED_USER_DATA_DIR;
          FIXED_INSTANCE_ID = `desktop:${slug}`;
          FIXED_INSTANCE_LABEL = slug;
          fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
          writeInstanceLockFile({ dataDir: FIXED_USER_DATA_DIR, instanceId: FIXED_INSTANCE_ID, mode: "desktop" });
          HAS_INSTANCE_SLOT_LOCK = true;
        } else if (MULTI_INSTANCE_ARGS.wantsNewInstance) {
          const slot = allocateAutoInstanceSlot({
            baseProfilesDir: profilesRoot,
            prefix: IS_DEV_REPO ? "dev-instance-" : "instance-",
            scopePrefix: "desktop",
          });
          FIXED_USER_DATA_DIR = slot.dataDir;
          FIXED_DATA_DIR_OVERRIDE = slot.dataDir;
          FIXED_INSTANCE_ID = slot.instanceId;
          FIXED_INSTANCE_LABEL = slot.slotName;
          HAS_INSTANCE_SLOT_LOCK = true;
        }
      } else if (String(process.env.LOCAL_MCP_DATA_DIR || "").trim()) {
        const customDataDir = path.resolve(String(process.env.LOCAL_MCP_DATA_DIR).trim());
        FIXED_USER_DATA_DIR = customDataDir;
        FIXED_DATA_DIR_OVERRIDE = customDataDir;
        fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
      } else if (CLI_USER_DATA_DIR) {
        const customCliDataDir = path.resolve(CLI_USER_DATA_DIR);
        FIXED_USER_DATA_DIR = customCliDataDir;
        FIXED_DATA_DIR_OVERRIDE = customCliDataDir;
        fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
      } else if (IS_PORTABLE_MODE) {
        FIXED_USER_DATA_DIR = path.join(EXE_DIR, "data");
        fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
      }
    }
    if (!FIXED_USER_DATA_DIR || !path.isAbsolute(FIXED_USER_DATA_DIR)) {
      FIXED_USER_DATA_DIR = resolveEarlyRecoveryDataDir();
    }
    fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
    app.setPath("userData", FIXED_USER_DATA_DIR);
    STARTUP_PERF = applyChromiumStartupSwitches(app, {
      userDataDir: FIXED_USER_DATA_DIR,
      env: process.env,
      platform: process.platform,
    });
    if (process.platform === "win32") {
      app.setAppUserModelId("dev.localmcp.desktop");
    }

    gotSingleInstanceLock = IS_SMOKE_TEST
      ? true
      : app.requestSingleInstanceLock({
          multiInstanceIntent: Boolean(MULTI_INSTANCE_ARGS.explicitMulti),
        });
    if (!gotSingleInstanceLock && IS_HOT_RELAUNCH) {
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 60 && !gotSingleInstanceLock; i += 1) {
        Atomics.wait(waitBuf, 0, 0, 200);
        gotSingleInstanceLock = app.requestSingleInstanceLock({
          multiInstanceIntent: Boolean(MULTI_INSTANCE_ARGS.explicitMulti),
        });
      }
    }
    if (!gotSingleInstanceLock) {
      if (
        !IS_SMOKE_TEST &&
        !IS_HOT_RELAUNCH &&
        !MULTI_INSTANCE_ARGS.explicitMulti &&
        detectCtrlLaunchModifier({ platform: process.platform, argv: process.argv, env: process.env })
      ) {
        const cleanArgs = process.argv
          .slice(1)
          .filter((a) => a !== "--silent" && a !== "--hot-relaunch");
        delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
        delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
        app.relaunch({ args: [...cleanArgs, "--new-instance", "--show-window"] });
        app.exit(0);
      }
      app.quit();
    }
  } catch (startupInitErr) {
    localModulesLoaded = false;
    handleStartupFatalError(
      "startupInitError",
      startupInitErr?.stack || startupInitErr?.message || String(startupInitErr),
      startupInitErr
    );
  }
}

function resolveRuntimePaths() {
  let migrationResult = null;
  if (!IS_PORTABLE_MODE && !IS_DEV_REPO && !IS_SMOKE_TEST && !FIXED_DATA_DIR_OVERRIDE) {
    DEFAULT_USER_DATA_DIR = DEFAULT_USER_DATA_DIR || path.join(resolveSafeAppDataDir(), "local-mcp");
    FIXED_USER_DATA_DIR = FIXED_USER_DATA_DIR || DEFAULT_USER_DATA_DIR;
    try {
      migrationResult = migrateLegacyUserData({
        appDataDir: resolveSafeAppDataDir(),
        targetDataDir: FIXED_USER_DATA_DIR,
      });
    } catch {
      migrationResult = null;
    }
  }

  const dataDir = IS_SMOKE_TEST
    ? FIXED_USER_DATA_DIR
    : FIXED_DATA_DIR_OVERRIDE
    ? FIXED_DATA_DIR_OVERRIDE
    : IS_PORTABLE_MODE
    ? path.join(EXE_DIR, "data")
    : IS_DEV_REPO
    ? APP_DIR
    : FIXED_USER_DATA_DIR;
  const binCandidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "bin") : "",
    path.join(EXE_DIR, "resources", "bin"),
    path.join(APP_DIR, "bin"),
  ];
  const binDir = binCandidates.find((d) => d && fs.existsSync(d)) || "";
  return {
    appDir: APP_DIR,
    dataDir,
    binDir,
    isBundled: !IS_DEV_REPO,
    mode: IS_PORTABLE_MODE ? "portable" : IS_DEV_REPO ? "dev" : "installed",
    migrationResult,
  };
}

class McpDesktopApplication {
  constructor({ protocolRouter = null } = {}) {
    this.protocolRouter = protocolRouter;
    this.win = null;
    this.tray = null;
    this.quitting = false;
    this.quittingFromFatal = false;
    this.bootHealthyEligible = false;
    this.bootHealthyMarked = false;
    this.disposedDone = false;
    this.startedAtMs = Date.now();
    this.lastWindowActiveAtMs = 0;
    this.initialUpdatePollTimer = null;
    this.updatePollTimer = null;
    this.idleUpdateTimer = null;
    this.overrideRendererIndex = "";
    this.lastTrayLevel = "";
    this.lastMacAppMenuKey = "";
    this._applyingUpdate = false;
    this.rendererWatcher = null;
    this.uiCopyMod = null;
    this.cfAuthOverlayWin = null;
    this.cfAuthOverlayKey = "";
    this.macDmgPromptShown = false;
    this.trayReclaimTimer = null;
    this.gpuHealthyTimer = null;
    this.winDragEndTimer = null;
    this.winTopPulseTimer = null;
    this.powerResumeTimer = null;
    this.lastPowerCheckAtMs = 0;
    this._onPowerResume = null;
    this._onUnlockScreen = null;
    this.lastNormalBounds = null;
    this.winActivity = { focused: false, visible: false, maximized: false, dragging: false };
    this.gpuFallbackActive = Boolean(STARTUP_PERF.gpuFallbackActive);
    this.gpuFallbackReason = STARTUP_PERF.gpuFallbackReason || "";
    this.directCompositionDisabled = Boolean(STARTUP_PERF.directCompositionDisabled);
    const paths = resolveRuntimePaths();
    this.runtimePaths = paths;
    this.runtime = new RuntimeManager(paths.appDir, {
      bundledAppDir: process.env.LOCAL_MCP_BUNDLED_APP_DIR || paths.appDir,
      dataDir: paths.dataDir,
      binDir: paths.binDir,
      isBundled: paths.isBundled,
      mode: paths.mode,
      instanceId: FIXED_INSTANCE_ID,
      isIsolatedInstance: Boolean(FIXED_INSTANCE_ID || FIXED_DATA_DIR_OVERRIDE),
      resolveElectronProxy:
        session?.defaultSession && typeof session.defaultSession.resolveProxy === "function"
          ? (targetUrl) => session.defaultSession.resolveProxy(targetUrl)
          : null,
      electronNetFetch:
        net && typeof net.fetch === "function"
          ? (input, init) => (app?.isReady?.() ? net.fetch(input, init) : fetch(input, init))
          : null,
    });
    this.runtime.setPerformanceContext(STARTUP_PERF.hardwareProfile);
    activeRuntimeForErrors = this.runtime;
    if (paths.migrationResult?.migrated) {
      this.runtime.writeAppLog(
        "info",
        `已从旧版目录安全复制迁移配置 (${paths.migrationResult.copiedItems.length} 项): ${paths.migrationResult.sourceDir}`
      );
    }

    this.appIcon = nativeImage.createFromBuffer(createAppIconPng(64, null));
    const makeTrayIcon = (level) => {
      if (process.platform === "darwin") {
        const img = nativeImage.createFromBuffer(createMacTrayIconPng(36, level), {
          width: 18,
          height: 18,
          scaleFactor: 2,
        });
        img.setTemplateImage(true);
        return img;
      }
      return nativeImage.createFromBuffer(createAppIconPng(32, level));
    };
    this.trayIcons = {
      healthy: makeTrayIcon("healthy"),
      partial: makeTrayIcon("partial"),
      error: makeTrayIcon("error"),
      stopped: makeTrayIcon("stopped"),
    };
  }

  isEffectiveDark() {
    const mode = this.runtime.settings?.theme || "auto";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    return nativeTheme.shouldUseDarkColors;
  }

  getOverlayColors() {
    const dark = this.isEffectiveDark();
    return dark
      ? { color: "#151412", symbolColor: "#9e988e", height: 40 }
      : { color: "#ffffff", symbolColor: "#666159", height: 40 };
  }

  syncWindowOverlayTheme() {
    if (this.win && !this.win.isDestroyed()) {
      const dark = this.isEffectiveDark();
      try {
        this.win.setBackgroundColor(dark ? "#111110" : "#f5f4f1");
      } catch {}
    }
  }

  refreshHardwareProfile() {
    let gpuFeatureStatus = null;
    try {
      gpuFeatureStatus = app.getGPUFeatureStatus?.() || null;
    } catch {}
    const profile = detectHardwareProfile({
      gpuFallbackActive: this.gpuFallbackActive,
      gpuFeatureStatus,
    });
    this.runtime?.setPerformanceContext?.(profile);
    return profile;
  }

  isMainWindowVisibleForeground() {
    const win = this.win;
    return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  }

  sendInAppToast(message, { isError = false, durationMs = 0 } = {}) {
    const msg = String(message || "").trim();
    if (!msg || !this.isMainWindowVisibleForeground()) return false;
    try {
      this.win.webContents.send("mcp-desktop:toast", {
        message: msg,
        isError: Boolean(isError),
        ...(Number(durationMs) > 0 ? { durationMs: Number(durationMs) } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  emitWindowActivity(patch = {}) {
    const next = { ...this.winActivity, ...patch };
    if (
      next.focused === this.winActivity.focused &&
      next.visible === this.winActivity.visible &&
      next.maximized === this.winActivity.maximized &&
      next.dragging === this.winActivity.dragging
    ) {
      return;
    }
    this.winActivity = next;
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.webContents.send("mcp-desktop:window-activity", next);
      } catch {}
    }
  }

  resolveInitialWindowState() {
    const savedMaximized = Boolean(this.runtime.settings?.windowMaximized);
    const savedBounds = normalizeWindowBounds(this.runtime.settings?.windowBounds);
    let validBounds = null;
    let targetDisplay = null;
    try {
      const displays = screen.getAllDisplays() || [];
      if (savedBounds && Number.isFinite(savedBounds.x) && Number.isFinite(savedBounds.y)) {
        for (const d of displays) {
          const wa = d?.workArea;
          if (!wa) continue;
          const overlapW = Math.min(savedBounds.x + savedBounds.width, wa.x + wa.width) - Math.max(savedBounds.x, wa.x);
          const overlapH = Math.min(savedBounds.y + savedBounds.height, wa.y + wa.height) - Math.max(savedBounds.y, wa.y);
          if (overlapW >= 120 && overlapH >= 80) {
            validBounds = savedBounds;
            targetDisplay = d;
            break;
          }
        }
      } else if (savedBounds) {
        validBounds = { width: savedBounds.width, height: savedBounds.height };
      }
      if (!targetDisplay) {
        targetDisplay = screen.getPrimaryDisplay?.() || displays[0] || null;
      }
    } catch {
      if (savedBounds) {
        validBounds = { width: savedBounds.width, height: savedBounds.height };
      }
    }
    return {
      maximized: savedMaximized,
      bounds: validBounds,
      targetDisplay,
    };
  }

  persistWindowState(win = this.win) {
    if (!win || win.isDestroyed() || IS_SMOKE_TEST) return;
    try {
      const maximized = Boolean(win.isMaximized());
      const minimized = Boolean(win.isMinimized());
      const rawNormal =
        typeof win.getNormalBounds === "function"
          ? win.getNormalBounds()
          : !maximized && !minimized
          ? win.getBounds()
          : null;
      const nextBounds = normalizeWindowBounds(rawNormal) || this.lastNormalBounds || null;
      if (nextBounds) {
        this.lastNormalBounds = nextBounds;
      }
      const curBounds = normalizeWindowBounds(this.runtime.settings?.windowBounds);
      const curMax = Boolean(this.runtime.settings?.windowMaximized);
      const boundsSame =
        (curBounds === null && nextBounds === null) ||
        (curBounds &&
          nextBounds &&
          curBounds.x === nextBounds.x &&
          curBounds.y === nextBounds.y &&
          curBounds.width === nextBounds.width &&
          curBounds.height === nextBounds.height);
      if (boundsSame && curMax === maximized) return;
      this.runtime.saveSettings({
        windowBounds: nextBounds,
        windowMaximized: maximized,
      });
    } catch {}
  }

  syncAdaptiveZoom(win = this.win, overrideSize = null) {
    if (!win || win.isDestroyed() || IS_SMOKE_TEST) return;
    try {
      let w = Number(overrideSize?.width) || 0;
      let h = Number(overrideSize?.height) || 0;
      if (w <= 0 || h <= 0) {
        const cb = win.getContentBounds();
        w = cb?.width || 0;
        h = cb?.height || 0;
      }
      const target = computeAdaptiveZoomFactor(w, h);
      const current = Number(win.webContents.getZoomFactor?.() || 1);
      if (Math.abs(current - target) >= 0.005) {
        win.webContents.setZoomFactor(target);
      }
    } catch {}
  }

  cancelTrayMemoryReclaim() {
    if (this.trayReclaimTimer) {
      clearTimeout(this.trayReclaimTimer);
      this.trayReclaimTimer = null;
    }
  }

  scheduleTrayMemoryReclaim() {
    this.cancelTrayMemoryReclaim();
    if (this.quitting || IS_SMOKE_TEST) return;
    this.trayReclaimTimer = setTimeout(() => {
      this.trayReclaimTimer = null;
      if (this.quitting) return;
      if (this.win && !this.win.isDestroyed()) return;
      if (BrowserWindow.getAllWindows().length > 0) return;
      void reclaimMemoryAfterWindowClosed({
        app,
        session,
        backendPid: this.runtime?.backendChild?.pid || 0,
        trimWorkingSet: process.platform === "win32",
      });
    }, 1500);
    this.trayReclaimTimer.unref?.();
  }

  async bootstrap() {
    if (!process.env.LOCAL_MCP_SYSTEM_LOCALE) {
      try {
        const preferred = app.getLocale?.() || app.getPreferredSystemLanguages?.()?.[0] || "";
        if (preferred) process.env.LOCAL_MCP_SYSTEM_LOCALE = String(preferred).trim();
      } catch {}
    }
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    this.refreshHardwareProfile();
    app.on("child-process-gone", (_event, details) => {
      if (this.quitting || !details || details.type !== "GPU") return;
      if (details.reason === "clean-exit") return;
      const crashState = recordGpuCrash(STARTUP_PERF.gpuStatePath, details);
      this.runtime?.writeAppLog?.(
        "warn",
        `GPU process exited unexpectedly (${details.reason || "unknown"}, exitCode=${details.exitCode ?? "?"}); recentCrashes=${crashState.crashes.length}, fallbackActive=${crashState.fallbackActive}`
      );
      if (crashState.fallbackActive) {
        this.gpuFallbackActive = true;
        this.gpuFallbackReason = crashState.reason || "gpu_crash_loop";
      }
      this.refreshHardwareProfile();
      this.runtime?.emitState?.();
    });
    try {
      this.uiCopyMod = await import("../src/ui/copy.js");
    } catch {}
    this.rebuildMacAppMenu(this.runtime.getSnapshot());
    this.registerIpcHandlers();
    this.bindRuntimeEvents();
    if (!IS_SMOKE_TEST) {
      const bootAttempt = recordBootAttempt(this.runtimePaths.dataDir, this.runtime.appVersion, {
        isHotRelaunch: IS_HOT_RELAUNCH,
      });
      if (bootAttempt.circuitTripped) {
        const circuitRes = evaluateBootCrashCircuit({
          dataDir: this.runtimePaths.dataDir,
          version: this.runtime.appVersion,
          consecutiveCrashes: bootAttempt.consecutiveCrashes,
          execPath: process.execPath,
          mode: this.runtimePaths.mode,
        });
        this.runtime.writeAppLog(
          "warn",
          `Boot crash circuit tripped after ${bootAttempt.consecutiveCrashes} consecutive crashes (lkg=${circuitRes.lkgCandidate || "none"})`
        );
      }
    }
    const postUpdate = consumePostUpdateMarker(this.runtimePaths.dataDir);
    const hasPendingProtocol = Boolean(this.protocolRouter?.hasPending?.());
    const forceVisible =
      IS_SHOW_WINDOW ||
      hasPendingProtocol ||
      (IS_HOT_RELAUNCH && !IS_SILENT_LAUNCH) ||
      Boolean(postUpdate?.showWindow);
    const silent = !forceVisible && (IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup));
    const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
    if (forceVisible || !silent || IS_SMOKE_TEST || !lightweight) {
      this.createMainWindow({ forceShow: forceVisible });
    } else if (process.platform === "darwin") {
      app.dock?.hide();
    }
    this.createTray();
    bootCompleted = true;
    registerProtocolClient({
      app,
      processObj: process,
      env: process.env,
      isSmokeTest: IS_SMOKE_TEST,
      isMultiInstance: Boolean(MULTI_INSTANCE_ARGS.explicitMulti),
    });
    if (!IS_SMOKE_TEST) {
      this.watchRendererFiles();
    }
    try {
      const legacyClean = cleanupLegacyHotUpdateArtifacts(this.runtimePaths.dataDir);
      if (legacyClean?.cleaned) {
        this.runtime.writeAppLog(
          "info",
          `Cleaned legacy hot-update artifacts safely (${legacyClean.removedPath})`
        );
      }
    } catch {}
    await this.runtime.initialize();
    this.updateTray(this.runtime.getSnapshot());
    if (!IS_SMOKE_TEST) {
      this.bootHealthyEligible = true;
      const healthyDelayMs = resolveBootHealthyDelayMs(process.env);
      const healthyTimer = setTimeout(() => {
        if (!this.quitting) {
          this.bootHealthyMarked = true;
          markBootHealthy(this.runtimePaths.dataDir, this.runtime.appVersion);
          recordUpdateApplySuccess(this.runtimePaths.dataDir, this.runtime.appVersion);
          try {
            const updateInfo = this.runtime.updateInfo || {};
            const skipStageDirs = Boolean(
              this._applyingUpdate ||
                this.runtime.isDownloadActive?.() ||
                updateInfo.downloading ||
                updateInfo.verifying ||
                updateInfo.applying
            );
            const preservePaths = [];
            if (updateInfo.stagedAppDirPath) preservePaths.push(updateInfo.stagedAppDirPath);
            if (updateInfo.stagedWinDirPath) preservePaths.push(updateInfo.stagedWinDirPath);
            if (updateInfo.latestVersion && (skipStageDirs || updateInfo.readyToApply)) {
              const deltaDir = this.runtime.resolveAppDeltaStageDir?.(updateInfo.latestVersion);
              const fullDir = this.runtime.resolveWinFullStageDir?.(updateInfo.latestVersion);
              if (deltaDir) preservePaths.push(deltaDir);
              if (fullDir) preservePaths.push(fullDir);
            }
            cleanupStaleLkgArtifacts({
              execPath: process.execPath,
              mode: this.runtimePaths.mode,
              skipStageDirs,
              preservePaths,
            });
          } catch {}
        }
      }, healthyDelayMs);
      healthyTimer.unref?.();
      if (this.runtimePaths.mode === "installed" && !FIXED_DATA_DIR_OVERRIDE) {
        if (this.runtime.settings.launchAtStartup) {
          this.applyAutoLaunchSetting(true, this.runtime.settings.silentStartup);
        }
        try {
          let userDesktopDir = "";
          try {
            userDesktopDir = app.getPath("desktop");
          } catch {}
          healWindowsInstalledShortcuts({
            execPath: process.execPath,
            shellApi: shell,
            dirs: userDesktopDir ? { userDesktopDir } : {},
          });
          cleanupLegacyProgramFilesInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
          cleanupLegacyNsisUserInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
          cleanupLegacyElectronUpdaterCache?.();
        } catch {}
      }
      if (process.platform === "darwin") {
        const ejectTimer = setTimeout(() => {
          try {
            ejectMountedLocalMcpDmgs();
          } catch {}
        }, 1500);
        ejectTimer.unref?.();
        if (isRunningFromMacDmgVolume()) {
          const dmgPromptTimer = setTimeout(() => {
            void this.promptMoveFromMacDmg();
          }, 600);
          dmgPromptTimer.unref?.();
        }
      }
      const shouldReconnect = IS_RECONNECT_ONCE || consumeReconnectMarker(this.runtimePaths.dataDir);
      if (this.runtime.settings.autoConnect || shouldReconnect) {
        void this.runtime.startSession();
      }
      if (postUpdate) {
        const expectedVer = String(postUpdate.targetVersion || "").trim();
        const curVer = String(this.runtime.appVersion || "").trim();
        const versionApplied = !expectedVer || (curVer && compareSemver(curVer, expectedVer) >= 0);
        if (versionApplied) {
          const ver = curVer || expectedVer;
          recordUpdateApplySuccess(this.runtimePaths.dataDir, ver);
          this.runtime.recordPostUpdateSuccess(postUpdate);
          const copy = this.getTrayCopy(this.runtime.getSnapshot());
          const notice = copy?.desktop?.updateSystemNotice || {
            completedTitle: "已更新至 v{ver}",
            completedBody: "应用已自动重启，点击通知打开主窗口。",
          };
          this.showSystemNotice({
            title: String(notice.completedTitle || "").replace(/\{ver\}/g, ver),
            body: String(notice.completedBody || "").replace(/\{ver\}/g, ver),
            skipInAppWhenAlreadyStateNotified: true,
            onClick: () => this.showMainWindow(),
          });
        } else {
          this.runtime.writeAppLog(
            "warn",
            `Update to v${expectedVer} did not take effect (still running v${curVer}); recording circuit backoff`
          );
          recordUpdateApplyFailure(this.runtimePaths.dataDir, expectedVer, "post_update_version_mismatch");
        }
      }
      this.syncAutoUpdateTimers({ runInitial: true });
    }

    nativeTheme.on("updated", () => {
      this.syncWindowOverlayTheme();
    });
    this.bindPowerMonitorEvents();

    if (IS_SMOKE_TEST) {
      setTimeout(async () => {
        const snap = this.runtime.getSnapshot();
        process.stdout.write(
            `MCP_DESKTOP_SMOKE_OK:${JSON.stringify({
              phase: snap.phase,
              hasTray: Boolean(this.tray),
              hasWindow: Boolean(this.win && !this.win.isDestroyed()),
              mode: this.runtimePaths.mode,
              dataDir: this.runtimePaths.dataDir,
              hasBundledSsh: fs.existsSync(this.runtime.resolveSshBinary()),
              hasBundledCloudflared: fs.existsSync(this.runtime.resolveCloudflaredBinary()),
            })}\n`
        );
        this.quitting = true;
        this.disposedDone = true;
        this.closeCfAuthOverlay();
        this.rendererWatcher?.close?.();
        await this.runtime.dispose();
        if (SMOKE_EPHEMERAL_DIR) {
          try {
            fs.rmSync(SMOKE_EPHEMERAL_DIR, { recursive: true, force: true });
          } catch {}
        }
        app.exit(0);
      }, 900);
    }
  }

  async promptMoveFromMacDmg() {
    if (this.macDmgPromptShown || this.quitting || IS_SMOKE_TEST) return;
    if (!isRunningFromMacDmgVolume()) return;
    this.macDmgPromptShown = true;
    const copy = this.getTrayCopy(this.runtime.getSnapshot());
    const p = copy?.desktop?.dmgPrompt || {
      title: "LocalMCP · 磁盘映像运行提示",
      message: "当前正在只读 DMG 磁盘映像内运行",
      detail:
        "直接从 DMG 磁盘运行会导致桌面残留挂载磁盘，且无法保存自动更新。是否一键移入「应用程序」文件夹、清除隔离标记并推出磁盘？",
      confirmBtn: "一键移入应用程序并推出磁盘",
      cancelBtn: "暂不",
    };
    const parentWin = this.win && !this.win.isDestroyed() ? this.win : undefined;
    try {
      const result = await dialog.showMessageBox(parentWin, {
        type: "info",
        title: p.title,
        message: p.message,
        detail: p.detail,
        buttons: [p.confirmBtn, p.cancelBtn],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (result.response !== 0) return;
      const currentAppPath = resolveMacAppBundlePath(process.execPath);
      const volumePath = resolveMacDmgVolumePath(process.execPath);
      if (!currentAppPath) return;
      launchMacDmgMoveToApplications({
        currentAppPath,
        volumePath,
        targetAppPath: "/Applications/LocalMCP.app",
        currentPid: process.pid,
      });
      setTimeout(() => {
        this.quitting = true;
        app.quit();
      }, 250);
    } catch (err) {
      this.runtime.writeAppLog("error", `DMG move prompt failed: ${err?.message || err}`);
    }
  }

  buildCfAuthOverlayHtml({ dark, copy }) {
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const bg = dark ? "#191815" : "#ffffff";
    const fg = dark ? "#f2efe9" : "#161513";
    const muted = dark ? "#9e988e" : "#5e5a52";
    const border = dark ? "rgba(223, 176, 83, 0.45)" : "rgba(22, 21, 19, 0.2)";
    const cancelBg = dark ? "#24221d" : "#efede7";
    const cancelFg = dark ? "#dcd6cb" : "#2f2d29";
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; user-select: none; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif;
  }
  .shell {
    width: 100%;
    height: 100%;
    border: 1px solid ${border};
    border-top: 3px solid #dfb053;
    padding: 9px 12px 10px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    -webkit-app-region: drag;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 700;
    line-height: 1.25;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #dfb053;
    flex: 0 0 auto;
  }
  .desc {
    font-size: 13px;
    line-height: 1.32;
    color: ${muted};
    margin: 2px 0 4px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    -webkit-app-region: no-drag;
  }
  button {
    border: 0;
    border-radius: 2px;
    height: 30px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    padding: 0 12px;
    font-family: inherit;
  }
  .primary {
    flex: 1 1 auto;
    background: #dfb053;
    color: #16130d;
  }
  .primary:hover { filter: brightness(1.04); }
  .cancel {
    flex: 0 0 auto;
    background: ${cancelBg};
    color: ${cancelFg};
  }
  .cancel:hover { filter: brightness(0.95); }
</style>
</head>
<body>
  <div class="shell">
    <div>
      <div class="head"><span class="dot"></span><span>${esc(copy.title)}</span></div>
      <div class="desc">${esc(copy.desc)}</div>
    </div>
    <div class="actions">
      <button type="button" class="primary" id="btn-go">${esc(copy.primaryBtn)}</button>
      <button type="button" class="cancel" id="btn-cancel">${esc(copy.cancelBtn)}</button>
    </div>
  </div>
  <script>
    document.getElementById("btn-go").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("continueCloudflareAuth");
    });
    document.getElementById("btn-cancel").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("cancelCloudflareAuth");
    });
  </script>
</body>
</html>`;
  }

  closeCfAuthOverlay() {
    this.cfAuthOverlayKey = "";
    const overlay = this.cfAuthOverlayWin;
    this.cfAuthOverlayWin = null;
    if (overlay && !overlay.isDestroyed()) {
      try {
        overlay.destroy();
      } catch {
        try {
          overlay.close();
        } catch {}
      }
    }
  }

  showCfAuthOverlay(authUrl, snapshot) {
    if (IS_SMOKE_TEST || this.quitting || !authUrl) return;
    const dark = this.isEffectiveDark();
    const copyRoot = this.getTrayCopy(snapshot);
    const copy = copyRoot?.desktop?.cfOverlay || {
      title: "等待 Cloudflare 域名授权…",
      desc: "若首次登录完停在了 Cloudflare 首页，点下方按钮直接进入选域名页（无需重新发起）：",
      primaryBtn: "已登录 → 继续选域名 ↗",
      cancelBtn: "取消",
    };
    const renderKey = `${dark ? "dark" : "light"}|${copy.title}|${copy.primaryBtn}`;
    const html = this.buildCfAuthOverlayHtml({ dark, copy });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    if (this.cfAuthOverlayWin && !this.cfAuthOverlayWin.isDestroyed()) {
      if (this.cfAuthOverlayKey !== renderKey) {
        this.cfAuthOverlayKey = renderKey;
        void this.cfAuthOverlayWin.loadURL(dataUrl);
      }
      return;
    }

    const width = 390;
    const height = 124;
    let x = 40;
    let y = 40;
    try {
      const workArea = screen.getPrimaryDisplay().workArea;
      x = Math.max(workArea.x + 8, workArea.x + workArea.width - width - 16);
      y = Math.max(workArea.y + 8, workArea.y + workArea.height - height - 16);
    } catch {}

    const overlay = new BrowserWindow({
      width,
      height,
      x,
      y,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      backgroundColor: dark ? "#191815" : "#ffffff",
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try {
      overlay.setAlwaysOnTop(true, "floating");
    } catch {}
    this.cfAuthOverlayWin = overlay;
    this.cfAuthOverlayKey = renderKey;
    overlay.once("ready-to-show", () => {
      if (!overlay.isDestroyed() && this.cfAuthOverlayWin === overlay) {
        try {
          overlay.showInactive();
        } catch {
          overlay.show();
        }
      }
    });
    overlay.on("closed", () => {
      if (this.cfAuthOverlayWin === overlay) {
        this.cfAuthOverlayWin = null;
        this.cfAuthOverlayKey = "";
      }
    });
    void overlay.loadURL(dataUrl);
  }

  resolveRendererIndex() {
    if (this.overrideRendererIndex && fs.existsSync(this.overrideRendererIndex)) {
      return this.overrideRendererIndex;
    }
    return path.join(__dirname, "renderer-dist", "index.html");
  }

  watchRendererFiles() {
    const watchDir = path.join(__dirname, "renderer-dist");
    if (!fs.existsSync(watchDir)) return;
    let reloadDebounce = null;
    try {
      this.rendererWatcher = fs.watch(watchDir, () => {
        clearTimeout(reloadDebounce);
        reloadDebounce = setTimeout(() => {
          if (this.win && !this.win.isDestroyed() && !this.quitting) {
            this.win.webContents.reloadIgnoringCache();
          }
        }, 180);
      });
    } catch {}
  }

  createMainWindow({ forceShow = false } = {}) {
    this.cancelTrayMemoryReclaim();
    clearTimeout(this.winDragEndTimer);
    this.winDragEndTimer = null;
    const silent = !forceShow && (IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup));
    const dark = this.isEffectiveDark();
    const isMac = process.platform === "darwin";
    const initialWinState = this.resolveInitialWindowState();
    const initBounds = initialWinState.bounds;
    const shouldStartMaximized = Boolean(initialWinState.maximized);
    if (initBounds) {
      this.lastNormalBounds = initBounds;
    }

    const win = new BrowserWindow({
      title: FIXED_INSTANCE_LABEL ? `${APP_WINDOW_TITLE} [${FIXED_INSTANCE_LABEL}]` : APP_WINDOW_TITLE,
      icon: this.appIcon,
      width: initBounds?.width || 880,
      height: initBounds?.height || 560,
      ...(Number.isFinite(initBounds?.x) && Number.isFinite(initBounds?.y)
        ? { x: initBounds.x, y: initBounds.y }
        : {}),
      minWidth: 800,
      minHeight: 500,
      show: false,
      transparent: false,
      frame: true,
      titleBarStyle: isMac ? "hiddenInset" : "hidden",
      roundedCorners: true,
      ...(isMac ? { trafficLightPosition: { x: 14, y: 11 } } : {}),
      backgroundColor: dark ? "#111110" : "#f5f4f1",
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.overridePreloadPath && fs.existsSync(this.overridePreloadPath)
          ? this.overridePreloadPath
          : path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        webgl: true,
        enableWebSQL: false,
        backgroundThrottling: true,
        v8CacheOptions: "bypassHeatCheck",
      },
    });
    this.win = win;
    this.winActivity = {
      focused: false,
      visible: false,
      maximized: shouldStartMaximized,
      dragging: false,
    };

    const markDragActive = () => {
      if (this.win !== win || win.isDestroyed()) return;
      if (!this.winActivity.dragging) {
        this.emitWindowActivity({ dragging: true });
      }
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = setTimeout(() => {
        this.winDragEndTimer = null;
        if (this.win === win && !win.isDestroyed()) {
          this.emitWindowActivity({ dragging: false });
        }
      }, 180);
      this.winDragEndTimer.unref?.();
    };

    win.on("move", markDragActive);
    win.on("resize", markDragActive);

    win.on("moved", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ dragging: false });
      this.persistWindowState(win);
    });

    win.on("resized", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("maximize", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ maximized: true, dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("unmaximize", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ maximized: false, dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("enter-full-screen", () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.syncAdaptiveZoom(win);
    });

    win.on("leave-full-screen", () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.syncAdaptiveZoom(win);
    });

    win.once("ready-to-show", () => {
      if (this.win !== win || win.isDestroyed()) return;
      const profile = this.refreshHardwareProfile();
      if (profile.hardwareAccelerated && !this.gpuHealthyTimer && !IS_SMOKE_TEST) {
        this.gpuHealthyTimer = setTimeout(() => {
          this.gpuHealthyTimer = null;
          if (!this.quitting && !this.gpuFallbackActive) {
            clearGpuCrashState(STARTUP_PERF.gpuStatePath);
          }
        }, 60000);
        this.gpuHealthyTimer.unref?.();
      }
      if ((forceShow || !silent) && !IS_SMOKE_TEST && !this.quitting) {
        if (process.platform === "darwin") {
          app.dock?.show();
          if (forceShow) {
            try { app.focus({ steal: true }); } catch {}
          }
        }
        if (process.platform === "win32" && forceShow) {
          this._startWinTopPulse(win);
        }
        if (shouldStartMaximized) {
          win.maximize();
          if (!win.isVisible()) win.show();
        } else {
          win.show();
        }
        if (process.platform === "win32" && forceShow) {
          try {
            win.moveTop?.();
          } catch {}
        }
        win.focus();
        this.syncAdaptiveZoom(win);
        this.emitWindowActivity({
          focused: win.isFocused(),
          visible: win.isVisible(),
          maximized: win.isMaximized(),
          dragging: false,
        });
        if (!IS_SMOKE_TEST && win.isVisible()) {
          this.runtime?.recordUiOpened?.();
        }
      } else if (process.platform === "darwin" && silent) {
        app.dock?.hide();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    win.on("close", (event) => {
      this.persistWindowState(win);
      if (this.quitting) return;
      const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
      if (lightweight) {
        if (!IS_SMOKE_TEST && !this.runtime.settings.trayLightweightNotified) {
          try {
            this.runtime.saveSettings({ trayLightweightNotified: true });
            const copy = this.getTrayCopy(this.runtime.getSnapshot());
            const notice = copy?.desktop?.trayLightweightNotice || {
              title: "已转入托盘轻量运行",
              body: "界面内存已自动释放，连接保持在线；点击托盘图标可随时打开。",
            };
            if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
              this.tray.displayBalloon({
                iconType: "info",
                title: notice.title,
                content: notice.body,
              });
            } else if (Notification?.isSupported?.()) {
              new Notification({
                title: notice.title,
                body: notice.body,
                silent: true,
              }).show();
            }
          } catch {}
        }
        if (process.platform === "darwin") {
          app.dock?.hide();
        }
        return;
      }
      event.preventDefault();
      win.hide();
      if (process.platform === "darwin") {
        app.dock?.hide();
      }
    });

    win.on("focus", () => {
      this.lastWindowActiveAtMs = Date.now();
      this.emitWindowActivity({ focused: true, visible: true });
      this.runtime?.syncSettingsFromDiskIfChanged?.({ emit: true });
      if (!IS_SMOKE_TEST && win.isVisible()) {
        this.runtime?.recordUiOpened?.();
      }
    });

    win.on("blur", () => {
      this.lastWindowActiveAtMs = Date.now();
      this.emitWindowActivity({ focused: false, dragging: false });
    });

    win.on("show", () => {
      this.lastWindowActiveAtMs = Date.now();
      this.emitWindowActivity({ visible: true, maximized: win.isMaximized() });
      this.syncAdaptiveZoom(win);
      if (this._dirtyRendererStateWhileHidden && this.runtime && !win.isDestroyed()) {
        this._dirtyRendererStateWhileHidden = false;
        try {
          win.webContents.send("mcp-desktop:state", this.runtime.getSnapshot());
        } catch {}
      }
      this.runtime?.syncSettingsFromDiskIfChanged?.({ emit: true });
      if (!IS_SMOKE_TEST && win.isVisible()) {
        this.runtime?.recordUiOpened?.();
      }
    });

    win.on("hide", () => {
      this.emitWindowActivity({ visible: false, focused: false, dragging: false });
    });

    win.on("minimize", () => {
      this.emitWindowActivity({ visible: false, focused: false, dragging: false });
    });

    win.on("restore", () => {
      this.lastWindowActiveAtMs = Date.now();
      this.emitWindowActivity({ visible: true, maximized: win.isMaximized(), dragging: false });
      this.syncAdaptiveZoom(win);
      if (this._dirtyRendererStateWhileHidden && this.runtime && !win.isDestroyed()) {
        this._dirtyRendererStateWhileHidden = false;
        try {
          win.webContents.send("mcp-desktop:state", this.runtime.getSnapshot());
        } catch {}
      }
    });

    win.on("closed", () => {
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      if (this.win === win) {
        this.win = null;
      }
      this.winActivity = { focused: false, visible: false, maximized: false, dragging: false };
      this.protocolRouter?.markRendererNotReady?.();
      this.scheduleTrayMemoryReclaim();
    });

    win.webContents.on("did-finish-load", () => {
      if (this.win !== win || win.isDestroyed()) return;
      const preZoomSize =
        shouldStartMaximized && !win.isMaximized() && initialWinState.targetDisplay?.workArea
          ? initialWinState.targetDisplay.workArea
          : null;
      this.syncAdaptiveZoom(win, preZoomSize);
      this.emitWindowActivity({
        focused: win.isFocused(),
        visible: win.isVisible(),
        maximized: shouldStartMaximized || win.isMaximized(),
        dragging: false,
      });
    });

    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -3 || this.quitting || win.isDestroyed()) return;
      if (String(validatedURL || "").startsWith("data:")) return;
      this.loadRecoveryPage(win, `did-fail-load (${errorCode}): ${errorDescription || "Renderer failed to load"}`);
    });

    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.quitting || win.isDestroyed()) return;
      this.loadRecoveryPage(win, `render-process-gone: ${details?.reason || "crashed"} (exitCode=${details?.exitCode ?? "?"})`);
    });

    void win.loadFile(this.resolveRendererIndex()).catch((err) => {
      if (this.quitting || win.isDestroyed()) return;
      this.loadRecoveryPage(win, `loadFile failed: ${err?.message || err}`);
    });
  }

  buildDiagnosticReport(extraError = "") {
    const lines = [
      `LocalMCP Diagnostic Report`,
      `Time: ${new Date().toISOString()}`,
      `App Version: ${this.runtime?.appVersion || "unknown"}`,
      `Platform: ${process.platform} ${process.arch} (Electron ${process.versions.electron || "?"}, Node ${process.versions.node || "?"})`,
      `Data Dir: ${this.runtimePaths?.dataDir || ""}`,
      `Settings Path: ${this.runtime?.settingsPath || ""}`,
    ];
    if (extraError) {
      lines.push("", "--- Error ---", String(extraError));
    }
    try {
      const backendLogs = this.runtime.readLogs("backend", 40);
      if (backendLogs.length > 0) {
        lines.push("", "--- Recent Backend Logs ---");
        for (const item of backendLogs.slice(-25)) {
          const msg = item.message || item.raw || [item.title, item.detail].filter(Boolean).join(" ");
          lines.push(`[${item.time || ""}] ${msg}`.trim());
        }
      }
    } catch (err) {
      lines.push("", `--- Backend Logs Error: ${err instanceof Error ? err.message : String(err)} ---`);
    }
    return lines.join("\n");
  }

  buildCliRepairCommand() {
    return buildBootCliRepairCommand(process.platform);
  }

  buildRecoveryContext(reason = "") {
    const report = this.buildDiagnosticReport(reason);
    const releaseUrl = RECOVERY_RELEASE_PAGE;
    const cliRepairCmd = this.buildCliRepairCommand();
    const lkgPath = findZeroDepLkgBackup({
      execPath: process.execPath,
      isPortable: IS_PORTABLE_MODE,
      platform: process.platform,
    });
    const agentPrompt = [
      "LocalMCP 桌面客户端进入了崩溃恢复页，请帮我排查并修复（优先尝试在线覆盖重装最新版，保留原有配置与密钥）：",
      "",
      `- Platform: ${process.platform} ${process.arch}`,
      `- Current Version: ${this.runtime.appVersion || "unknown"}`,
      `- Data Dir: ${this.runtimePaths.dataDir}`,
      `- Latest Release: ${releaseUrl}`,
      `- CLI One-Line Repair Command:`,
      `  ${cliRepairCmd}`,
      "",
      "建议动作：如果 LocalMCP MCP 工具仍在线可先调用 localmcp_info；否则在终端执行上述单行修复命令覆盖安装最新版，或根据下方堆栈定位源码问题。",
      "",
      report,
    ].join("\n");
    return {
      report,
      agentPrompt,
      cliRepairCmd,
      releaseUrl,
      lkgPath,
      platform: process.platform,
      version: this.runtime.appVersion || "",
      dataDir: this.runtimePaths.dataDir,
    };
  }

  loadRecoveryPage(win, reason = "") {
    if (!win || win.isDestroyed()) return;
    const ctx = this.buildRecoveryContext(reason);
    const escapedReport = ctx.report
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const escapedCli = ctx.cliRepairCmd
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const payloadJson = JSON.stringify({
      releaseUrl: ctx.releaseUrl,
      cliRepairCmd: ctx.cliRepairCmd,
      agentPrompt: ctx.agentPrompt,
      hasLkg: Boolean(ctx.lkgPath),
    }).replace(/</g, "\\u003c");
    const isMac = process.platform === "darwin";
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>LocalMCP 恢复模式</title>
<style>
  body{margin:0;background:#111110;color:#ecebe6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:${isMac ? "44px 28px 28px" : "28px"};line-height:1.55;font-size:14px}
  .box{max-width:740px;margin:0 auto;border:1px solid #2c2a24;border-top:2px solid #dfb053;background:#181714;border-radius:3px;padding:22px}
  h1{margin:0 0 8px;font-size:18px;color:#dfb053}
  p{margin:0 0 12px;font-size:14px;color:#a8a498}
  .safe{margin:0 0 14px;padding:9px 12px;background:rgba(63,185,132,0.12);border:1px solid rgba(63,185,132,0.36);border-radius:3px;font-size:13.5px;color:#68d3a5}
  .btns{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
  button{cursor:pointer;border-radius:3px;padding:7px 13px;font-size:13.5px;font-weight:600;border:1px solid #3a372e;background:#24221c;color:#ecebe6}
  button:hover:not(:disabled){border-color:#dfb053}
  button:disabled{opacity:0.55;cursor:not-allowed}
  button.primary{background:#dfb053;color:#16130d;border-color:#dfb053}
  .cli{margin:10px 0;padding:8px 10px;background:#0e0e0c;border:1px solid #2c2a24;border-radius:2px;font-family:Consolas,monospace;font-size:13px;color:#dfb053;word-break:break-all;user-select:all}
  textarea{width:100%;height:190px;box-sizing:border-box;background:#0e0e0c;color:#c9c5b8;border:1px solid #2c2a24;border-radius:2px;padding:10px;font-family:Consolas,monospace;font-size:13px;resize:vertical}
  #msg{font-size:13.5px;color:#dfb053;min-height:22px;margin-top:8px}
</style></head><body><div class="box">
<h1>界面加载异常 · 恢复救生艇</h1>
<p>若因程序文件缺失或版本异常导致白屏，优先点击「一键下载并覆盖重装」（即使当前已是最新版本号也可强制修复）；也可打开官方下载页或复制终端命令。</p>
<div class="safe">您的本地配置、访问密钥与目录权限均保存在独立数据目录中，覆盖重装不会丢失配置。</div>
<div class="btns">
  <button id="btnForceReinstall" class="primary" onclick="doForceReinstall()">一键下载并覆盖重装</button>
  ${ctx.lkgPath ? `<button id="btnRollbackLkg" onclick="doRollbackLkg()">一键回退上一正常版本</button>` : ""}
  <button onclick="doRepairUpdate()">检查增量更新</button>
  <button onclick="doOpenRelease()">打开官方下载页</button>
  <button onclick="doReload()">重新加载界面</button>
</div>
<div class="btns">
  <button onclick="doCopyAgent()">复制给 AI 助手排查</button>
  <button onclick="doCopyCli()">复制终端一键重装命令</button>
  <button onclick="doReset()">重置默认配置</button>
  <button onclick="doOpenDir()">打开配置目录</button>
</div>
<details style="margin:10px 0;"><summary style="cursor:pointer;font-size:13.5px;color:#a8a498;">查看终端一键重装命令</summary><div class="cli" title="终端单行覆盖安装最新修复版">${escapedCli}</div></details>
<textarea id="log" readonly>${escapedReport}</textarea>
<div id="msg"></div>
<script>
const api = window.mcpDesktop;
const RECOVERY = ${payloadJson};
function tip(t){ document.getElementById('msg').textContent = t; }
async function copyStr(txt, okTip){
  try { if (api) await api.invoke('copyText', { text: txt }); else await navigator.clipboard.writeText(txt); tip(okTip); } catch(e){ tip('复制失败：' + e); }
}
function doCopyCli(){ return copyStr(RECOVERY.cliRepairCmd, '已复制终端一键重装命令，粘贴到终端回车即可覆盖升级'); }
function doCopyAgent(){ return copyStr(RECOVERY.agentPrompt, '已复制 AI 诊断修复包，直接发给 Codex / Claude / Antigravity 即可'); }
async function doOpenRelease(){
  try { if (api) await api.invoke('openExternalUrl', { url: RECOVERY.releaseUrl }); else window.open(RECOVERY.releaseUrl, '_blank'); } catch(e){ tip('打开失败：' + e); }
}
async function doForceReinstall(){
  const btn = document.getElementById('btnForceReinstall');
  if (btn) btn.disabled = true;
  tip('正在下载官方最新安装包并校验 SHA-256，请稍候...');
  try {
    const res = await api.invoke('forceReinstallLatest');
    if (res && res.ok) tip('已校验并拉起覆盖重装，完成后将自动重启...');
    else { if (btn) btn.disabled = false; tip((res && res.message) || '覆盖重装未执行，请尝试打开官方下载页。'); }
  } catch(e){
    if (btn) btn.disabled = false;
    tip('下载重装失败：' + (e && e.message ? e.message : e) + '，请尝试打开官方下载页或执行终端命令。');
  }
}
async function doRollbackLkg(){
  const btn = document.getElementById('btnRollbackLkg');
  if (btn) btn.disabled = true;
  tip('正在恢复上一正常版本并自动重启...');
  try {
    const res = await api.invoke('rollbackLkg');
    if (!res || !res.ok) { if (btn) btn.disabled = false; tip((res && res.message) || '未找到可回退备份'); }
  } catch(e){ if (btn) btn.disabled = false; tip('回退失败：' + (e && e.message ? e.message : e)); }
}
async function doRepairUpdate(){
  tip('正在检查并拉取最新修复版...');
  try {
    const res = await api.invoke('repairViaUpdate');
    if (res && res.upToDate) tip('当前已是最新版本号，请点击「一键下载并覆盖重装」强制修复损坏文件。');
    else tip('已拉取修复版，正在自动应用并重启...');
  } catch(e){ tip('在线修复失败：' + (e && e.message ? e.message : e) + '，请点击「一键下载并覆盖重装」或打开下载页'); }
}
async function doReload(){
  try { if (api) await api.invoke('reloadMainWindow'); else location.reload(); } catch(e){ tip('重载失败：' + e); }
}
async function doReset(){
  try { if (api) { await api.invoke('resetSettingsToDefaults', { reload: true }); tip('已重置默认配置，正在重新加载...'); } } catch(e){ tip('重置失败：' + e); }
}
async function doOpenDir(){
  try { if (api) await api.invoke('openDataDir'); } catch(e){ tip('打开失败：' + e); }
}
</script></div></body></html>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!win.isVisible() && !IS_SMOKE_TEST) {
      win.show();
    }
  }

  _startWinTopPulse(win) {
    if (process.platform !== "win32" || !win || win.isDestroyed()) return;
    clearTimeout(this.winTopPulseTimer);
    this.winTopPulseTimer = null;
    try {
      win.setAlwaysOnTop(true);
    } catch {}
    this.winTopPulseTimer = setTimeout(() => {
      this.winTopPulseTimer = null;
      if (!win.isDestroyed()) {
        try {
          win.setAlwaysOnTop(false);
        } catch {}
      }
    }, 180);
    this.winTopPulseTimer.unref?.();
  }

  showMainWindow() {
    if (this.quitting) return;
    if (!this.win || this.win.isDestroyed()) {
      this.createMainWindow({ forceShow: true });
      return;
    }
    const win = this.win;
    if (process.platform === "darwin") {
      app.dock?.show();
      try {
        app.focus({ steal: true });
      } catch {}
    }
    if (process.platform === "win32") {
      this._startWinTopPulse(win);
    }
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    if (process.platform === "win32") {
      try {
        win.moveTop?.();
      } catch {}
    }
    win.focus();
  }

  createTray() {
    const snap = this.runtime.getSnapshot();
    const icon = this.trayIcons[snap.trayLevel] || this.trayIcons.stopped;
    this.tray = new Tray(icon);
    this.tray.setToolTip(APP_WINDOW_TITLE);
    this.tray.on("click", () => this.showMainWindow());
    this.tray.on("double-click", () => this.showMainWindow());
    this.rebuildTrayMenu(snap);
  }

  showSystemNotice({ title, body, silent = false, onClick = null, isError = false, durationMs = 0, skipInAppWhenAlreadyStateNotified = false } = {}) {
    if (IS_SMOKE_TEST || !title) return;
    if (this.isMainWindowVisibleForeground()) {
      if (skipInAppWhenAlreadyStateNotified) {
        return;
      }
      const combined = body ? `${String(title).trim()} · ${String(body).trim()}` : String(title).trim();
      if (this.sendInAppToast(combined, { isError, durationMs })) {
        return;
      }
    }
    try {
      if (Notification?.isSupported?.()) {
        const n = new Notification({
          title: String(title),
          body: String(body || ""),
          silent: Boolean(silent),
        });
        if (typeof onClick === "function") {
          n.on("click", () => {
            try {
              onClick();
            } catch {}
          });
        }
        n.show();
        return;
      }
      if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
        this.tray.displayBalloon({
          iconType: "info",
          title: String(title),
          content: String(body || ""),
        });
      }
    } catch {}
  }

  getTrayCopy(snapshot) {
    const pref = snapshot?.settings?.language || this.runtime.settings?.language || "auto";
    const sysLocale = (() => {
      try {
        return app.getLocale();
      } catch {
        return "zh";
      }
    })();
    if (this.uiCopyMod?.getUiCopy) {
      return this.uiCopyMod.getUiCopy(pref, sysLocale);
    }
    return null;
  }

  rebuildMacAppMenu(snapshot = this.runtime.getSnapshot(), copy = this.getTrayCopy(snapshot)) {
    if (process.platform !== "darwin") return;
    const key = buildMacAppMenuKey(snapshot, copy, process.platform);
    if (!key || key === this.lastMacAppMenuKey) return;
    const template = buildMacAppMenuTemplate({
      platform: process.platform,
      snapshot,
      copy,
      defaultAppName: APP_DISPLAY_NAME,
      handlers: {
        onShowWindow: () => this.showMainWindow(),
        onToggleConnection: () => {
          const curPhase = this.runtime.getSnapshot()?.phase;
          if (curPhase === "connected") {
            void this.runtime.stopSession();
          } else {
            this.showMainWindow();
            void this.runtime.startSession();
          }
        },
        onCopyUrl: async () => {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) return;
          if (!(await this.confirmSecretCopyIfNeeded())) return;
          clipboard.writeText(full);
        },
        onOpenCockpit: () => {
          const uiUrl = this.runtime.getWebUiUrl({ masked: false });
          if (uiUrl) shell.openExternal(uiUrl);
        },
        onResetZoom: () => {
          if (this.win && !this.win.isDestroyed()) {
            this.syncAdaptiveZoom(this.win);
          }
        },
        onReloadWindow: () => {
          if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.reloadIgnoringCache();
          } else {
            this.showMainWindow();
          }
        },
        onQuit: () => {
          this.quitting = true;
          app.quit();
        },
      },
    });
    if (!template) return;
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    this.lastMacAppMenuKey = key;
  }

  updateTray(snapshot) {
    const copy = this.getTrayCopy(snapshot);
    this.rebuildMacAppMenu(snapshot, copy);
    if (!this.tray) return;
    const level = snapshot.trayLevel || "stopped";
    if (level !== this.lastTrayLevel) {
      this.tray.setImage(this.trayIcons[level] || this.trayIcons.stopped);
      this.lastTrayLevel = level;
    }
    const t = copy?.desktop?.tray || {
      idle: "未连接",
      connecting: "正在建立隧道",
      connected: "已连接",
      disconnecting: "正在断开",
      error: "连接未成功",
    };
    const appTitle = copy?.brand?.name || APP_DISPLAY_NAME;
    const trayPrefix = FIXED_INSTANCE_LABEL ? `${appTitle} [${FIXED_INSTANCE_LABEL}]` : appTitle;
    const trayPhase =
      snapshot.phase === "connected" && (snapshot.tunnelWatchdog?.consecutiveFailures || 0) >= 2
        ? "connecting"
        : snapshot.phase;
    const nextTooltip = `${trayPrefix} - ${t[trayPhase] || t.idle}`;
    if (nextTooltip !== this.lastTrayTooltip) {
      this.tray.setToolTip(nextTooltip);
      this.lastTrayTooltip = nextTooltip;
    }
    const menuKey = [
      snapshot.phase,
      snapshot.hasConnectorUrl ? 1 : 0,
      Number(snapshot.pendingQuestionCount || 0),
      String(snapshot.settings?.language || "auto"),
      String(t.showWindow || ""),
      String(t.disconnect || ""),
    ].join("|");
    if (menuKey !== this.lastTrayMenuKey) {
      this.lastTrayMenuKey = menuKey;
      this.rebuildTrayMenu(snapshot, copy);
    }
  }

  async confirmSecretCopyIfNeeded() {
    if (
      IS_SMOKE_TEST ||
      this.runtime.settings.connectionMode === "local" ||
      this.runtime.settings.copySecurityAcked
    ) {
      return true;
    }
    const snap = this.runtime.getSnapshot();
    const copy = this.getTrayCopy(snap);
    const cs = copy?.desktop?.copySecurity || {
      title: "连接地址等同本机钥匙",
      descTemp:
        "当前为随机临时加密地址（断开即失效），仅可粘贴到你本人的 AI 客户端，请勿发给他人或群聊。若不慎外泄，点击「随机」换新密钥即可使旧地址作废。",
      descFixed:
        "当前为专属固定地址，仅可粘贴到你本人的 AI 客户端，请勿发给他人或群聊。若不慎外泄，点击「随机」换新密钥即可使旧地址作废。",
      confirmBtn: "知晓并复制",
      close: "关闭",
    };
    const curProv = snap.activeProvider || snap.settings?.tunnelProvider || "";
    const isFixed =
      curProv === "cloudflare_auth" ||
      curProv === "frp_custom" ||
      curProv === "tailscale_funnel";
    const opts = {
      type: "warning",
      buttons: [cs.confirmBtn, cs.close],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: cs.title,
      message: cs.title,
      detail: isFixed ? cs.descFixed : cs.descTemp,
    };
    const res =
      this.win && !this.win.isDestroyed()
        ? await dialog.showMessageBox(this.win, opts)
        : await dialog.showMessageBox(opts);
    if (res.response !== 0) {
      return false;
    }
    this.runtime.saveSettings({ copySecurityAcked: true });
    this.runtime.emitState();
    return true;
  }

  buildWorkbenchTabUrl(tab = "messages", questionId = "") {
    const raw = this.runtime.getWebUiUrl({ masked: false });
    if (!raw) return "";
    try {
      const u = new URL(raw);
      if (!u.pathname.startsWith("/remote/chat")) {
        u.pathname = "/remote/chat";
      }
      if (tab) u.searchParams.set("tab", String(tab));
      if (questionId) u.searchParams.set("questionId", String(questionId));
      return u.toString();
    } catch {
      return raw;
    }
  }

  rebuildTrayMenu(snapshot, copy = this.getTrayCopy(snapshot)) {
    if (!this.tray) return;
    const isConnected = snapshot.phase === "connected";
    const isBusy = snapshot.phase === "connecting" || snapshot.phase === "disconnecting";
    const t = copy?.desktop?.tray || {
      showWindow: "显示主窗口",
      copyUrl: "复制连接地址",
      openCockpit: "打开远程工作台",
      disconnect: "断开连接",
      connectLast: "开启连接 (沿用上次权限)",
      quit: "退出",
    };

    const menu = Menu.buildFromTemplate([
      {
        label: t.showWindow,
        click: () => this.showMainWindow(),
      },
      {
        label: t.copyUrl,
        enabled: snapshot.hasConnectorUrl,
        click: async () => {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) return;
          if (!(await this.confirmSecretCopyIfNeeded())) return;
          clipboard.writeText(full);
        },
      },
      {
        label: t.openCockpit,
        enabled: snapshot.hasConnectorUrl,
        click: () => {
          const uiUrl = this.runtime.getWebUiUrl({ masked: false });
          if (uiUrl) shell.openExternal(uiUrl);
        },
      },
      ...(Number(snapshot.pendingQuestionCount || 0) > 0
        ? [
            {
              label: `${copy?.workbench?.rooms?.askInboxTag || "Pending Questions"} (${snapshot.pendingQuestionCount})`,
              enabled: snapshot.hasConnectorUrl,
              click: () => {
                const target = this.buildWorkbenchTabUrl("automation");
                if (target) shell.openExternal(target);
              },
            },
          ]
        : []),
      { type: "separator" },
      {
        label: isConnected ? t.disconnect : t.connectLast,
        enabled: !isBusy,
        click: () => {
          if (isConnected) {
            void this.runtime.stopSession();
          } else {
            this.showMainWindow();
            void this.runtime.startSession();
          }
        },
      },
      { type: "separator" },
      {
        label: t.quit,
        click: () => {
          this.quitting = true;
          app.quit();
        },
      },
    ]);
    this.tray.setContextMenu(menu);
  }

  bindRuntimeEvents() {
    this.runtime.on("state", (state) => {
      this.updateTray(state);
      this.syncWindowOverlayTheme();
      if (!IS_SMOKE_TEST && !this.quitting) {
        const cfAuthUrl = String(state?.settings?.cfAuthLoginUrl || "").trim();
        if (cfAuthUrl) {
          this.showCfAuthOverlay(cfAuthUrl, state);
        } else {
          this.closeCfAuthOverlay();
        }
      }
      const canSendToWin = Boolean(
        this.win &&
          !this.win.isDestroyed() &&
          (IS_SMOKE_TEST || (this.win.isVisible() && !this.win.isMinimized()))
      );
      if (canSendToWin) {
        this._dirtyRendererStateWhileHidden = false;
        this.win.webContents.send("mcp-desktop:state", state);
      } else if (this.win && !this.win.isDestroyed()) {
        this._dirtyRendererStateWhileHidden = true;
      }
    });
    this.runtime.on("cf-auth-succeeded", () => {
      this.closeCfAuthOverlay();
      if (!IS_SMOKE_TEST && !this.quitting) {
        this.showMainWindow();
      }
    });
    this.runtime.on("audit-event", (entry) => {
      if (
        this.win &&
        !this.win.isDestroyed() &&
        (IS_SMOKE_TEST || (this.win.isVisible() && !this.win.isMinimized()))
      ) {
        this.win.webContents.send("mcp-desktop:audit-event", entry);
      }
    });
    this.runtime.on("peer-event", (entry) => {
      if (
        this.win &&
        !this.win.isDestroyed() &&
        (IS_SMOKE_TEST || (this.win.isVisible() && !this.win.isMinimized()))
      ) {
        this.win.webContents.send("mcp-desktop:peer-event", entry);
      }
    });
    this.runtime.on("question-event", (entry) => {
      if (
        this.win &&
        !this.win.isDestroyed() &&
        (IS_SMOKE_TEST || (this.win.isVisible() && !this.win.isMinimized()))
      ) {
        this.win.webContents.send("mcp-desktop:question-event", entry);
      }
      this.lastTrayMenuKey = "";
      this.rebuildTrayMenu(this.runtime.getSnapshot());
      if (entry?.type === "question_created" && entry.question && !IS_SMOKE_TEST && !this.quitting) {
        const q = entry.question;
        const copy = this.getTrayCopy(this.runtime.getSnapshot());
        const prefix = copy?.workbench?.rooms?.askInboxTag || "Pending Question";
        const title = `${prefix} · @${q.callerAgent || q.engine || "agent"}`;
        const body = String(q.title || q.contextSummary || "").slice(0, 140);
        this.showSystemNotice({
          title,
          body,
          silent: false,
          onClick: () => {
            const target = this.buildWorkbenchTabUrl("automation", q.id);
            if (target) shell.openExternal(target);
          },
        });
      }
    });
    this.runtime.on("log-line", (entry) => {
      if (this.win && !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized()) {
        this.win.webContents.send("mcp-desktop:log-line", entry);
      }
    });
    this.runtime.on("auto-update-changed", () => {
      this.syncAutoUpdateTimers({ runInitial: false });
    });
    this.runtime.on("request-full-apply", (prep) => {
      const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
      void this.launchPreparedFullUpdate({ prep, forceSilent: !wasVisible }).catch((err) => {
        this.runtime.writeAppLog("error", `MCP localmcp_info full-apply failed: ${err?.message || err}`);
      });
    });
    this.runtime.on("local-port-changed", ({ previousPort, nextPort, ownerKind } = {}) => {
      if (IS_SMOKE_TEST || this.quitting || !previousPort || !nextPort) return;
      try {
        const copy = this.getTrayCopy(this.runtime.getSnapshot());
        const tpl =
          ownerKind === "localmcp-instance"
            ? copy?.desktop?.localPortChangedInstanceNotice ||
              copy?.desktop?.localPortChangedNotice || {
                title: "本地端口已为当前实例重新分配",
                body: "端口 {previousPort} 正被另一活跃 LocalMCP 实例占用，已自动分配空闲端口 {nextPort}，互不干扰。",
              }
            : copy?.desktop?.localPortChangedNotice || {
                title: "本地端口已自动切换",
                body: "原本地端口 {previousPort} 已被其他程序占用，已自动切换至 {nextPort}；若在本地 AI 客户端配置过固定本地地址，请同步更新。",
              };
        const title = String(tpl.title || "");
        const body = String(tpl.body || "")
          .replace(/\{previousPort\}/g, String(previousPort))
          .replace(/\{nextPort\}/g, String(nextPort));
        if (this.sendInAppToast(body ? `${title} · ${body}` : title, { isError: false, durationMs: 4200 })) {
          return;
        }
        if (Notification?.isSupported?.()) {
          new Notification({ title, body }).show();
        } else if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
          this.tray.displayBalloon({
            iconType: "warning",
            title,
            content: body,
          });
        }
      } catch {}
    });
    this.runtime.on("tunnel-conflict-downgrade", (notice = {}) => {
      if (IS_SMOKE_TEST || this.quitting || !notice?.message) return;
      try {
        const copy = this.getTrayCopy(this.runtime.getSnapshot());
        const title = String(copy?.desktop?.tunnelConflictNotice?.title || "固定隧道冲突，已安全降级");
        const body = String(notice.message || "");
        if (this.sendInAppToast(body ? `${title} · ${body}` : title, { isError: true, durationMs: 4500 })) {
          return;
        }
        if (Notification?.isSupported?.()) {
          new Notification({ title, body }).show();
        } else if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
          this.tray.displayBalloon({
            iconType: "warning",
            title,
            content: body,
          });
        }
      } catch {}
    });
  }

  scheduleTunnelWakeHealthCheck(trigger = "power_resume", delayMs = 1500) {
    if (this.quitting || this.disposedDone || IS_SMOKE_TEST) return;
    if (this.runtime?.settings?.connectionMode === "local") return;
    const isConnected = this.runtime?.phase === "connected";
    const isWaitingReconnect =
      trigger === "power_resume" && this.runtime?.phase === "connecting" && Boolean(this.runtime?.reconnectTimer);
    const isRecoverableError =
      this.runtime?.phase === "error" && Boolean(this.runtime?.autoRecoverableError);
    if (!isConnected && !isWaitingReconnect && !isRecoverableError) return;
    const now = Date.now();
    if (trigger === "unlock_screen") {
      if (this.powerResumeTimer || now - this.lastPowerCheckAtMs < 60000) {
        return;
      }
    }
    clearTimeout(this.powerResumeTimer);
    this.runtime?.writeAppLog?.(
      "info",
      `[Watchdog] System ${trigger} detected; scheduling tunnel health check in ${delayMs}ms`
    );
    this.powerResumeTimer = setTimeout(() => {
      this.powerResumeTimer = null;
      if (this.quitting || this.disposedDone) return;
      this.lastPowerCheckAtMs = Date.now();
      const wakeFn =
        typeof this.runtime?.handlePowerResume === "function"
          ? () => this.runtime.handlePowerResume(trigger)
          : () => this.runtime?.triggerTunnelHealthCheck?.(trigger);
      void wakeFn()?.catch?.((err) => {
        this.runtime?.writeAppLog?.("warn", `[Watchdog] ${trigger} check error: ${err?.message || err}`);
      });
    }, delayMs);
    this.powerResumeTimer.unref?.();
  }

  bindPowerMonitorEvents() {
    if (IS_SMOKE_TEST || !powerMonitor || typeof powerMonitor.on !== "function") return;
    this.cleanupPowerMonitorEvents();
    this._onPowerResume = () => {
      this.scheduleTunnelWakeHealthCheck("power_resume", 1500);
    };
    this._onUnlockScreen = () => {
      this.scheduleTunnelWakeHealthCheck("unlock_screen", 1500);
    };
    powerMonitor.on("resume", this._onPowerResume);
    powerMonitor.on("unlock-screen", this._onUnlockScreen);
  }

  cleanupPowerMonitorEvents() {
    clearTimeout(this.powerResumeTimer);
    this.powerResumeTimer = null;
    if (powerMonitor && typeof powerMonitor.removeListener === "function") {
      if (this._onPowerResume) {
        powerMonitor.removeListener("resume", this._onPowerResume);
      }
      if (this._onUnlockScreen) {
        powerMonitor.removeListener("unlock-screen", this._onUnlockScreen);
      }
    }
    this._onPowerResume = null;
    this._onUnlockScreen = null;
  }

  applyAutoLaunchSetting(launchAtStartup, silentStartup) {
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(launchAtStartup),
        openAsHidden: Boolean(silentStartup),
        args: silentStartup ? ["--silent"] : [],
      });
    } catch {}
    if (process.platform === "win32" && this.runtimePaths?.mode === "installed" && !IS_SMOKE_TEST) {
      const regExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
      const normCurrent = path.win32.normalize(process.execPath).toLowerCase();
      execFile(regExe, ["query", runKey], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return;
        for (const rawLine of String(stdout).split(/\r?\n/)) {
          const m = rawLine.match(/^\s{2,}(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
          if (!m) continue;
          const valName = m[1].trim();
          const valData = m[2].trim();
          if (!/localmcp\.exe/i.test(valData)) continue;
          const exeMatch = valData.match(/"([^"]*localmcp\.exe)"|(\S*localmcp\.exe)/i);
          const exeCandidate = exeMatch ? (exeMatch[1] || exeMatch[2] || "") : "";
          if (!exeCandidate) continue;
          const normCand = path.win32.normalize(exeCandidate).toLowerCase();
          if (normCand !== normCurrent) {
            execFile(regExe, ["delete", runKey, "/v", valName, "/f"], { windowsHide: true, timeout: 4000 }, () => {});
          }
        }
      });
    }
  }

  isMainWindowFocused() {
    return Boolean(
      this.win &&
        !this.win.isDestroyed() &&
        this.win.isVisible() &&
        (this.win.isFocused() ||
          Boolean(
            this.win.webContents &&
              !this.win.webContents.isDestroyed() &&
              this.win.webContents.isFocused()
          ))
    );
  }

  async launchPreparedFullUpdate({ prep = null, forceSilent = false, deferIfWindowActive = false } = {}) {
    return await applyPreparedFullUpdateLocked(this, async (markUpdaterLaunched) => {
      const checkActiveWindowDefer = (versionLabel = "") => {
        if (!deferIfWindowActive || !this.isMainWindowFocused()) return null;
        this.runtime.writeAppLog(
          "info",
          `Deferred auto-update restart${versionLabel ? ` for v${versionLabel}` : ""} while desktop window is actively focused`
        );
        return { ok: false, deferred: true, reason: "window_active" };
      };
      const earlyDefer = checkActiveWindowDefer(prep?.version || this.runtime.updateInfo?.latestVersion || "");
      if (earlyDefer) return earlyDefer;
      const prepared = prep || (await this.runtime.downloadAndPrepareUpdate());
      if (prepared?.cancelled) {
        return { ok: false, cancelled: true };
      }
      const targetVersion = String(
        prepared?.version || this.runtime.updateInfo?.latestVersion || ""
      ).trim();
      if (!prepared?.installerPath || !fs.existsSync(prepared.installerPath)) {
        throw new Error("未找到已校验的安装包文件");
      }
      const baseName = path.basename(prepared.installerPath);
      const expectedSha = await this.runtime.resolveExpectedSha256(baseName, this.runtime.updateInfo);
      const actualSha = await this.runtime.computeFileSha256(prepared.installerPath);
      if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha) || actualSha !== expectedSha) {
        throw new Error("安装包二次 SHA-256 校验未通过，已中止应用更新");
      }

      const isHotDelta = prepared?.updateMode
        ? prepared.updateMode === "hot"
        : this.runtime.updateInfo?.updateMode === "hot" || baseName.toLowerCase().endsWith("-app.zip");
      const relaunchArgs = ["--hot-relaunch", forceSilent ? "--silent" : "--show-window"];
      const markConnected = this.runtime.phase === "connected";
      if (markConnected) {
        relaunchArgs.push("--reconnect-once");
      }
      if (MULTI_INSTANCE_ARGS.profileSlug) {
        relaunchArgs.push(`--profile=${MULTI_INSTANCE_ARGS.profileSlug}`);
      } else if (HAS_INSTANCE_SLOT_LOCK && FIXED_INSTANCE_LABEL) {
        relaunchArgs.push(`--profile=${FIXED_INSTANCE_LABEL}`);
      }
      const snap = this.runtime.getSnapshot();
      const copy = this.getTrayCopy(snap);
      const cutoverTemplate = copy?.desktop?.about?.cutoverMiniWindowTitle || "LocalMCP · Launching v{ver}...";
      const overlayText = String(cutoverTemplate).replace(/\{ver\}/g, targetVersion || this.runtime.appVersion || "");
      const themeMode = this.isEffectiveDark() ? "dark" : "light";
      const quitDelayMs = forceSilent ? 350 : 500;

      const preApplyDefer = checkActiveWindowDefer(targetVersion);
      if (preApplyDefer) return preApplyDefer;

      const prepareMarkers = () => {
        if (!forceSilent) {
          this.runtime.updateInfo = {
            ...this.runtime.updateInfo,
            applying: true,
            applyingVersion: targetVersion || this.runtime.updateInfo.latestVersion || "",
          };
          this.runtime.emitState();
        }
        if (markConnected) {
          writeReconnectMarker(this.runtimePaths.dataDir);
        }
        writePostUpdateMarker(this.runtimePaths.dataDir, {
          targetVersion,
          previousVersion: this.runtime.appVersion || "",
          summary: this.runtime.updateInfo?.summary || "",
          highlights: Array.isArray(this.runtime.updateInfo?.highlights) ? this.runtime.updateInfo.highlights : [],
          releaseUrl: this.runtime.updateInfo?.releaseUrl || this.runtime.updateInfo?.releasePage || "",
          showWindow: !forceSilent,
        });
      };
      const notifyUpdateStart = () => {
        if (!targetVersion) return;
        const notice = copy?.desktop?.updateSystemNotice || {
          startingTitle: "正在后台静默更新至 v{ver}",
          startingBody: "正在进行快速原子切换并自动重启（约 2 秒）。",
        };
        this.showSystemNotice({
          title: String(notice.startingTitle || "").replace(/\{ver\}/g, targetVersion),
          body: String(notice.startingBody || "").replace(/\{ver\}/g, targetVersion),
          silent: true,
        });
      };

      if (process.platform === "win32" && prepared.ext === ".zip") {
        const swapMode = isHotDelta
          ? "app_delta"
          : this.runtimePaths.mode === "portable"
          ? "portable_zip"
          : "installed_zip";
        let stagedRoot = "";
        if (isHotDelta) {
          stagedRoot = String(
            prepared.stagedAppDirPath || this.runtime.updateInfo?.stagedAppDirPath || ""
          ).trim();
          if (!this.runtime.isValidStagedAppDir?.(stagedRoot)) {
            stagedRoot = await this.runtime
              .ensureAppDeltaPrestaged?.({
                zipPath: prepared.installerPath,
                version: targetVersion,
                sha256: actualSha,
              })
              .catch(() => "");
          }
        } else {
          stagedRoot = String(
            prepared.stagedWinDirPath || this.runtime.updateInfo?.stagedWinDirPath || ""
          ).trim();
          if (!this.runtime.isValidWinStagedDir?.(stagedRoot) && this.runtime.enableWinPrestage) {
            const winStaged = await this.runtime
              .ensureWinPrestagedDir?.({
                zipPath: prepared.installerPath,
                version: targetVersion,
                sha256: actualSha,
              })
              .catch(() => null);
            stagedRoot = winStaged?.stagedRoot || "";
          }
        }
        const postStageDefer = checkActiveWindowDefer(targetVersion);
        if (postStageDefer) return postStageDefer;
        prepareMarkers();
        if (forceSilent) notifyUpdateStart();
        markUpdaterLaunched();
        launchWindowsFastUpdater({
          swapMode,
          zipPath: prepared.installerPath,
          stagedRoot,
          installDir: EXE_DIR,
          currentPid: process.pid,
          relaunchArgs,
          targetVersion,
          dataDir: this.runtimePaths.dataDir,
          forceSilent,
          overlayText,
          theme: themeMode,
        });
        setTimeout(() => {
          this.quitting = true;
          app.quit();
        }, quitDelayMs);
        return {
          ok: true,
          launchedInstaller: true,
          silent: Boolean(forceSilent),
          fastSwap: true,
          swapMode,
          ...(isHotDelta ? { hotApplied: true } : {}),
          ...(this.runtimePaths.mode === "portable" ? { portable: true } : {}),
          installerPath: prepared.installerPath,
        };
      }

      if (
        process.platform === "win32" &&
        (prepared.ext === ".exe" || prepared.ext === ".msi") &&
        this.runtimePaths.mode === "installed"
      ) {
        prepareMarkers();
        if (forceSilent) notifyUpdateStart();
        markUpdaterLaunched();
        launchWindowsSilentInstaller({
          installerPath: prepared.installerPath,
          currentPid: process.pid,
          relaunchArgs,
          targetVersion,
          dataDir: this.runtimePaths.dataDir,
          forceSilent,
        });
        setTimeout(() => {
          this.quitting = true;
          app.quit();
        }, quitDelayMs);
        return {
          ok: true,
          launchedInstaller: true,
          silent: Boolean(forceSilent),
          installerPath: prepared.installerPath,
        };
      }

      if (process.platform === "darwin" && prepared.ext === ".zip") {
        const appBundlePath = resolveMacAppBundlePath(process.execPath);
        if (appBundlePath) {
          let stagedAppPath = "";
          let stagedAppDir = "";
          if (isHotDelta) {
            stagedAppDir = String(
              prepared.stagedAppDirPath || this.runtime.updateInfo?.stagedAppDirPath || ""
            ).trim();
            if (!this.runtime.isValidStagedAppDir?.(stagedAppDir)) {
              stagedAppDir = await this.runtime
                .ensureAppDeltaPrestaged?.({
                  zipPath: prepared.installerPath,
                  version: targetVersion,
                  sha256: actualSha,
                })
                .catch(() => "");
            }
          } else {
            stagedAppPath = String(
              prepared.stagedAppBundlePath ||
                this.runtime.updateInfo?.stagedAppBundlePath ||
                this.runtime.getVerifiedStagedAppBundlePath?.(prepared.installerPath) ||
                ""
            ).trim();
            if (!this.runtime.isValidMacStagedBundle?.(stagedAppPath)) {
              stagedAppPath = await this.runtime
                .ensureMacPrestagedApp?.({
                  zipPath: prepared.installerPath,
                  version: targetVersion,
                  sha256: actualSha,
                })
                .catch((err) => {
                  const msg = err?.message || String(err);
                  this.runtime.writeAppLog?.("warn", `On-demand macOS pre-staging fallback triggered: ${msg}`);
                  if (/mac_invalid_bundle_or_symlink|mac_pre_swap_smoke_failed|mac_zip_slip/.test(msg)) {
                    throw err;
                  }
                  return "";
                });
            }
          }
          prepareMarkers();
          if (forceSilent) notifyUpdateStart();
          markUpdaterLaunched();
          launchMacSilentInstaller({
            zipPath: prepared.installerPath,
            stagedAppPath,
            stagedAppDir,
            updateMode: isHotDelta ? "app_delta" : "full",
            currentPid: process.pid,
            appBundlePath,
            relaunchArgs,
            targetVersion,
            dataDir: this.runtimePaths.dataDir,
            overlayText,
            theme: themeMode,
          });
          setTimeout(() => {
            this.quitting = true;
            app.quit();
          }, quitDelayMs);
          return {
            ok: true,
            launchedInstaller: true,
            silent: Boolean(forceSilent),
            ...(isHotDelta ? { hotApplied: true } : {}),
            installerPath: prepared.installerPath,
            stagedAppPath,
            stagedAppDir,
          };
        }
      }

      await shell.openPath(prepared.installerPath);
      return { ok: true, launchedInstaller: false, installerPath: prepared.installerPath };
    });
  }

  clearAutoUpdateTimers() {
    if (this.initialUpdatePollTimer) {
      clearTimeout(this.initialUpdatePollTimer);
      this.initialUpdatePollTimer = null;
    }
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    if (this.idleUpdateTimer) {
      clearInterval(this.idleUpdateTimer);
      this.idleUpdateTimer = null;
    }
  }

  syncAutoUpdateTimers({ runInitial = false } = {}) {
    if (IS_SMOKE_TEST || this.quitting) {
      this.clearAutoUpdateTimers();
      return;
    }
    this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
    if (policy === "disabled") {
      this.clearAutoUpdateTimers();
      return;
    }

    const pollAndStage = async () => {
      this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
      const activePolicy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
      if (
        this.quitting ||
        activePolicy === "disabled" ||
        !this.runtime.isBundled ||
        this.runtime.mode === "dev" ||
        this.runtime.hasLocalCodeChanges() ||
        this.runtime.isDownloadActive()
      ) {
        return;
      }
      try {
        const info = await this.runtime.checkForUpdates({ silent: true });
        if (
          activePolicy === "auto_hot_notify_restart" &&
          info?.hasUpdate &&
          !info.killSwitch &&
          info.rolloutAllowed !== false &&
          !info.circuitBlocked &&
          this.runtime.settings.autoUpdate !== false &&
          !this.runtime.hasLocalCodeChanges() &&
          !info.readyToApply &&
          !this.runtime.isDownloadActive()
        ) {
          await this.runtime.prepareFullUpdateIfCompatible({ silent: true });
        }
      } catch {}
    };

    if (runInitial && !this.initialUpdatePollTimer) {
      this.initialUpdatePollTimer = setTimeout(() => {
        this.initialUpdatePollTimer = null;
        void pollAndStage();
      }, 4000);
      this.initialUpdatePollTimer.unref?.();
    }

    if (!this.updatePollTimer) {
      this.updatePollTimer = setInterval(() => {
        void pollAndStage();
      }, 90 * 60 * 1000);
      this.updatePollTimer.unref?.();
    }

    if (!this.idleUpdateTimer) {
      this.idleUpdateTimer = setInterval(() => {
        const upd = this.runtime.updateInfo;
        if (!upd?.readyToApply || upd.downloading || upd.verifying || upd.killSwitch || upd.rolloutAllowed === false) return;
        this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
        const activePolicy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
        if (
          this.quitting ||
          activePolicy !== "auto_hot_notify_restart" ||
          this.runtime.settings.autoUpdate === false ||
          !this.runtime.isBundled ||
          this.runtime.mode === "dev" ||
          this.runtime.hasLocalCodeChanges()
        ) {
          return;
        }
        const circuit = isUpdateBlockedByCircuit(this.runtimePaths.dataDir, upd.latestVersion);
        if (circuit.blocked) return;
        const isWindowActive = this.isMainWindowFocused();
        const check = isSafeIdleWindow({
          dataDir: this.runtimePaths.dataDir,
          startedAtMs: this.startedAtMs,
          isWindowActive,
          lastWindowActiveAtMs: this.lastWindowActiveAtMs,
        });
        if (check.safe) {
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          this.runtime.writeAppLog(
            "info",
            `Auto-applying verified full update v${upd.latestVersion} during idle window`
          );
          void this.launchPreparedFullUpdate({
            forceSilent: !wasVisible,
            deferIfWindowActive: true,
          }).catch((err) => {
            const msg = err?.message || String(err);
            recordUpdateApplyFailure(this.runtimePaths.dataDir, upd.latestVersion, msg);
            this.runtime.writeAppLog("error", `Auto full-update failed: ${msg}`);
          });
        }
      }, 3 * 60 * 1000);
      this.idleUpdateTimer.unref?.();
    }
  }

  async performAppRelaunch({ relaunchArgs = [] } = {}) {
    this.quitting = true;
    this.disposedDone = true;
    if (!IS_SMOKE_TEST && this.bootHealthyEligible && !this.bootHealthyMarked && !this.quittingFromFatal) {
      this.bootHealthyMarked = true;
      markBootHealthy(this.runtimePaths.dataDir, this.runtime.appVersion);
    }
    this.clearAutoUpdateTimers();
    this.rendererWatcher?.close?.();
    await this.runtime.dispose().catch(() => {});
    try { app.releaseSingleInstanceLock(); } catch {}
    if (process.platform === "darwin" && this.runtimePaths.mode === "installed") {
      const appBundlePath = resolveMacAppBundlePath(process.execPath);
      if (appBundlePath) {
        const snap = this.runtime.getSnapshot();
        const copy = this.getTrayCopy(snap);
        const overlayText = String(copy?.desktop?.about?.cutoverMiniWindowTitle || "LocalMCP · Launching v{ver}...")
          .replace(/\{ver\}/g, this.runtime.appVersion || "");
        delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
        delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
        launchMacAppRelaunch({
          currentPid: process.pid,
          appBundlePath,
          relaunchArgs,
          overlayText,
          theme: this.isEffectiveDark() ? "dark" : "light",
        });
        app.exit(0);
        return;
      }
    }
    delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
    app.relaunch({ args: relaunchArgs });
    app.exit(0);
  }

  registerIpcHandlers() {
    ipcMain.handle("mcp-desktop:invoke", async (_event, action, payload = {}) => {
      switch (action) {
        case "getState":
          this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
          this.syncAutoUpdateTimers({ runInitial: false });
          return this.runtime.getSnapshot();
        case "winMinimize":
          this.win?.minimize();
          return { ok: true };
        case "winToggleMaximize": {
          if (this.win?.isMaximized()) this.win.unmaximize();
          else this.win?.maximize();
          const maximized = Boolean(this.win?.isMaximized());
          this.emitWindowActivity({ maximized });
          return { ok: true, maximized };
        }
        case "winClose":
          this.win?.close();
          return { ok: true };
        case "startSession":
          return await this.runtime.startSession(payload);
        case "stopSession":
          return await this.runtime.stopSession();
        case "authorizeCloudflare":
          return await this.runtime.authorizeCloudflareLogin({ reset: Boolean(payload?.reset) });
        case "suggestCfPrefix":
          return { prefix: this.runtime.suggestCloudflarePrefix() };
        case "cancelCloudflareAuth":
          this.closeCfAuthOverlay();
          return this.runtime.cancelCloudflareAuth();
        case "continueCloudflareAuth": {
          const cfUrl = String(this.runtime.cfAuthLoginUrl || "").trim();
          if (isSafeExternalUrl(cfUrl)) {
            await shell.openExternal(cfUrl);
            return { ok: true };
          }
          return { ok: false };
        }
        case "getTailscaleFunnelStatus":
          return this.runtime.getTailscaleFunnelStatus();
        case "installTailscaleFunnel":
          return await this.runtime.installTailscaleFunnelExtension(payload || {});
        case "removeTailscaleFunnel":
          return await this.runtime.removeTailscaleFunnelExtension(payload || {});
        case "recheckTailscaleFunnel":
          return this.runtime.recheckTailscaleFunnel();
        case "cancelTailscaleFunnelSetup":
          return await this.runtime.stopSession();
        case "copyConnectorUrl": {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) throw new Error("当前尚未建立连接");
          if (!(await this.confirmSecretCopyIfNeeded())) {
            return { ok: false, canceled: true };
          }
          clipboard.writeText(full);
          return { ok: true };
        }
        case "copyText": {
          const text = String(payload?.text ?? "");
          const activeSecret = String(this.runtime.sessionSecret || "");
          if (
            activeSecret &&
            this.runtime.phase === "connected" &&
            this.runtime.settings.connectionMode !== "local" &&
            (text.includes(activeSecret) || text.includes(encodeURIComponent(activeSecret)))
          ) {
            if (!(await this.confirmSecretCopyIfNeeded())) {
              return { ok: false, canceled: true };
            }
          }
          clipboard.writeText(text);
          return { ok: true };
        }
        case "updatePermission":
          return await this.runtime.updatePermission(payload.key, Boolean(payload.enabled));
        case "updatePermissionsBatch":
          return await this.runtime.updatePermissionsBatch(payload.permissions || {});
        case "pickDirectory": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择授权访问的目录",
            properties: ["openDirectory"],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, path: null };
          return { canceled: false, path: res.filePaths[0] };
        }
        case "setWorkspaceRoots":
          return await this.runtime.setWorkspaceRoots(payload.roots);
        case "updateAllowedRoots":
          return await this.runtime.updateAllowedRoots(payload.roots);
        case "setAutoScanDrives":
          return await this.runtime.setAutoScanDrives(Boolean(payload.enabled));
        case "rescanDrives":
          return await this.runtime.rescanDrives();
        case "getDeviceIcon":
          return getDeviceIconState();
        case "setDeviceIconPreset":
          return setDeviceIconPreset(payload?.presetId, { nativeImage });
        case "pickCustomDeviceIcon": {
          const picked = await dialog.showOpenDialog(this.win, {
            title: "选择设备图标（自动居中裁切并压缩）",
            properties: ["openFile"],
            filters: [
              { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "ico"] },
            ],
          });
          if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true };
          return {
            canceled: false,
            icon: importCustomDeviceIcon(picked.filePaths[0], { nativeImage }),
          };
        }
        case "updateDesktopSettings": {
          const updated = this.runtime.saveSettings(payload);
          await this.runtime.waitForPendingReload();
          if (
            payload.autoUpdate !== undefined ||
            payload.updatePolicy !== undefined ||
            payload.policy !== undefined
          ) {
            this.syncAutoUpdateTimers({ runInitial: false });
          }
          if (payload.launchAtStartup !== undefined || payload.silentStartup !== undefined) {
            this.applyAutoLaunchSetting(updated.launchAtStartup, updated.silentStartup);
          }
          this.syncWindowOverlayTheme();
          this.runtime.emitState();
          return this.runtime.getSnapshot();
        }
        case "getPublicShareStats":
          return await this.runtime.getPublicShareStats();
        case "revokeAllPublicShares":
          return await this.runtime.revokeAllPublicShares();
        case "getGuide":
          return {
            content: this.runtime.readGuideContent(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        case "saveGuide": {
          const saved = this.runtime.saveGuideContent(payload.content);
          return {
            ...saved,
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "setGuideSource": {
          const mode = ["auto", "file", "none"].includes(String(payload?.mode || "").trim().toLowerCase())
            ? String(payload.mode).trim().toLowerCase()
            : "auto";
          const filePath = mode === "file" ? String(payload?.filePath || "").trim() : "";
          this.runtime.saveSettings({ guideSourceMode: mode, guideSourceFile: filePath });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return {
            ok: true,
            state: this.runtime.getSnapshot(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "pickGuideSourceFile": {
          const picked = await dialog.showOpenDialog(this.win, {
            title: "Select Instruction File (.md)",
            properties: ["openFile"],
            filters: [
              { name: "Markdown", extensions: ["md", "txt"] },
              { name: "All Files", extensions: ["*"] },
            ],
          });
          if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true };
          const filePath = picked.filePaths[0];
          this.runtime.saveSettings({ guideSourceMode: "file", guideSourceFile: filePath });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return {
            canceled: false,
            filePath,
            state: this.runtime.getSnapshot(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "previewGuide":
          return await this.runtime.buildInstructionPreview(payload?.content);
        case "setAutoInjectMesh":
          return await this.runtime.setAutoInjectMesh(Boolean(payload?.enabled));
        case "toggleSkillPack":
          return await this.runtime.setSkillPackEnabled(payload?.id, Boolean(payload?.enabled));
        case "setSessionEngineEnabled":
          return await this.runtime.setSessionEngineEnabled(payload?.engine, Boolean(payload?.enabled));
        case "launchAgentEngine":
          return await this.runtime.launchAgentEngine(payload?.engine);
        case "setSkillExposed":
          return await this.runtime.setSkillExposed(payload?.name, Boolean(payload?.exposed));
        case "setSkillsExposedBatch":
          return await this.runtime.setSkillsExposedBatch(payload?.names, Boolean(payload?.exposed));
        case "setSkillPinned":
          return await this.runtime.setSkillPinned(payload?.name, Boolean(payload?.pinned));
        case "getDiagnosticReport":
          return this.buildRecoveryContext(payload?.error || "");
        case "repairViaUpdate": {
          const info = await this.runtime.checkForUpdates({ silent: false });
          if (!info?.hasUpdate && !payload?.force) {
            return { ok: true, upToDate: true, currentVersion: info?.currentVersion || this.runtime.appVersion };
          }
          const prep = await this.runtime.downloadAndPrepareUpdate();
          if (prep?.cancelled) {
            return { ok: false, cancelled: true };
          }
          return await this.launchPreparedFullUpdate({ prep, forceSilent: false });
        }
        case "forceReinstallLatest": {
          const res = await performZeroDepForceReinstall({
            dataDir: this.runtimePaths.dataDir,
          });
          if (res?.ok && res?.launched) {
            setTimeout(() => {
              this.quitting = true;
              this.disposedDone = true;
              void this.runtime.dispose().finally(() => app.exit(0));
            }, 250);
          }
          return res;
        }
        case "rollbackLkg": {
          const lkgPath = findZeroDepLkgBackup({
            execPath: process.execPath,
            isPortable: IS_PORTABLE_MODE,
            platform: process.platform,
          });
          const res = performZeroDepLkgRollback({ lkgPath });
          if (res?.ok && res?.launched) {
            setTimeout(() => {
              this.quitting = true;
              this.disposedDone = true;
              void this.runtime.dispose().finally(() => app.exit(0));
            }, 250);
          }
          return res;
        }
        case "openDataDir":
          await shell.openPath(this.runtimePaths.dataDir);
          return { ok: true };
        case "reloadMainWindow":
          if (this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return { ok: true };
        case "restartApp": {
          const wasConnected = this.runtime.phase === "connected";
          const baseArgs = process.argv
            .slice(1)
            .filter(
              (a) =>
                a !== "--silent" &&
                a !== "--reconnect-once" &&
                a !== "--hot-relaunch" &&
                a !== "--show-window" &&
                !String(a).startsWith("-psn_")
            );
          const relaunchArgs = [...baseArgs, "--hot-relaunch", "--show-window"];
          if (wasConnected) {
            relaunchArgs.push("--reconnect-once");
            writeReconnectMarker(this.runtimePaths.dataDir);
          }
          setTimeout(() => {
            void this.performAppRelaunch({ relaunchArgs });
          }, 80);
          return { ok: true, restarting: true };
        }
        case "resetSettingsToDefaults": {
          const snap = this.runtime.resetSettingsToDefaults();
          if (payload?.reload && this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return snap;
        }
        case "cleanCachesAndInjections": {
          const res = await this.runtime.cleanCachesAndInjections();
          try {
            await session?.defaultSession?.clearCache?.();
          } catch {}
          return res;
        }
        case "factoryReset": {
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const snap = await this.runtime.factoryReset({
            clearGuide: Boolean(payload?.clearGuide),
          });
          this.syncWindowOverlayTheme();
          return snap;
        }
        case "uninstallApp": {
          const purgeAllData = Boolean(payload?.purgeAllData);
          if (this.runtimePaths.mode === "dev") {
            throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
          }
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const prep = await this.runtime.prepareUninstall({ purgeAllData });
          if (process.platform === "win32") {
            launchWindowsUninstallScript({
              currentPid: process.pid,
              installDir: EXE_DIR,
              dataDir: this.runtimePaths.dataDir,
              mode: this.runtimePaths.mode,
              purgeAllData,
            });
          } else if (process.platform === "darwin") {
            const appBundlePath = resolveMacAppBundlePath(process.execPath);
            if (!appBundlePath) {
              throw new Error("未能定位当前 macOS 应用包路径，请手动将应用移入废纸篓。");
            }
            launchMacUninstallScript({
              currentPid: process.pid,
              appBundlePath,
              dataDir: this.runtimePaths.dataDir,
              purgeAllData,
            });
          } else {
            throw new Error("当前平台暂不支持应用内自动卸载，请手动移除程序目录。");
          }
          setTimeout(() => {
            this.quitting = true;
            app.quit();
          }, 300);
          return { ok: true, launched: true, ...prep };
        }
        case "setPrimarySkillDir": {
          const { invalidateDiscoveryCache } = await this.runtime.importAppModule("src", "core", "context-discovery.js");
          const { cleanupOwnedMeshEverywhere, meshInstalled } = await this.runtime.importAppModule("src", "core", "mesh.js");
          const { uninstallSkillPack } = await this.runtime.importAppModule("src", "core", "skill-packs.js");
          const oldPrimary = this.runtime.settings.primarySkillDir;
          let dir = "";
          if (payload?.dir) {
            dir = String(payload.dir).trim();
          } else if (!payload.reset) {
            const result = await dialog.showOpenDialog(this.win, { properties: ["openDirectory"] });
            if (result.canceled) return { canceled: true };
            dir = result.filePaths[0];
          }
          const homedir = require("node:os").homedir();
          const prevResolved = path.resolve(oldPrimary || path.join(homedir, ".agents", "skills"));
          const nextResolved = path.resolve(dir || path.join(homedir, ".agents", "skills"));
          if (prevResolved !== nextResolved) {
            if (this.runtime.settings.autoInjectMesh !== false) {
              cleanupOwnedMeshEverywhere(this.runtime.settings.meshDir || oldPrimary, homedir);
            }
            for (const packId of this.runtime.settings.enabledSkillPacks || []) {
              try {
                uninstallSkillPack(packId, { primarySkillDir: oldPrimary, homedir });
              } catch {}
            }
          }
          const meshDir =
            this.runtime.settings.autoInjectMesh !== false
              ? nextResolved
              : this.runtime.settings.meshDir || (meshInstalled(oldPrimary) ? prevResolved : "");
          this.runtime.saveSettings({ primarySkillDir: dir, meshDir });
          invalidateDiscoveryCache();
          this.runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
          await this.runtime.discoverLocalTools({ autoSync: true, force: true });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return { canceled: false };
        }
        case "openAuditFile": {
          const file = path.join(this.runtime.auditDir, "actions.jsonl");
          fs.mkdirSync(this.runtime.auditDir, { recursive: true });
          fs.closeSync(fs.openSync(file, "a"));
          const error = await shell.openPath(file);
          if (error) throw Error(error);
          return;
        }
        case "openWorkbenchTab": {
          const url = this.buildWorkbenchTabUrl(payload?.tab || "messages", payload?.questionId || "");
          if (url) {
            await shell.openExternal(url);
            return { ok: true, url };
          }
          return { ok: false, error: "Remote workbench URL is unavailable." };
        }
        case "listPendingQuestions":
          return await this.runtime.listPendingQuestions();
        case "answerPendingQuestion":
          return await this.runtime.answerPendingQuestion(payload?.questionId, payload || {});
        case "dismissPendingQuestion":
          return await this.runtime.dismissPendingQuestion(payload?.questionId);
        case "listBotTemplates":
          return await this.runtime.listBotTemplates();
        case "upsertBotTemplate":
          return await this.runtime.upsertBotTemplate(payload || {});
        case "deleteBotTemplate":
          return await this.runtime.deleteBotTemplate(payload?.id);
        case "getGlobalPolicy":
          return await this.runtime.getGlobalPolicy();
        case "saveGlobalPolicy":
          return await this.runtime.saveGlobalPolicy(payload || {});
        case "discoverLocalTools":
          return this.runtime.discoverLocalTools({
            force: Boolean(payload?.force),
            autoSync: payload?.autoSync !== undefined ? Boolean(payload.autoSync) : true,
          });
        case "getAgentQuotas":
          return await this.runtime.getAgentQuotas({
            forceRefresh: Boolean(payload?.forceRefresh || payload?.refresh),
          });
        case "importFrpConfigFile": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择 frpc 配置文件",
            properties: ["openFile"],
            filters: [
              { name: "FRP 配置文件", extensions: ["toml", "ini", "conf", "txt"] },
              { name: "所有文件", extensions: ["*"] },
            ],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, found: false };
          return this.runtime.importFrpConfigFromFile(res.filePaths[0]);
        }
        case "testFrpConnection":
          return await this.runtime.testFrpConnection(payload || {});
        case "respondCommunityPrompt":
          return this.runtime.respondCommunityPrompt(payload?.action);
        case "checkUpdates":
          return await this.runtime.checkForUpdates({
            silent: Boolean(payload?.silent),
            force: Boolean(payload?.force),
          });
        case "cancelUpdateDownload": {
          const res = this.runtime.cancelUpdateDownload();
          return { ...res, snapshot: this.runtime.getSnapshot() };
        }
        case "retryUpdateDownload": {
          try {
            const prep = await this.runtime.retryUpdateDownload({
              forceFull: Boolean(payload?.forceFull),
              rotateSource: payload?.rotateSource !== false,
            });
            return {
              ok: Boolean(prep?.ok),
              cancelled: Boolean(prep?.cancelled),
              prep,
              snapshot: this.runtime.getSnapshot(),
            };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              downloadError: err?.downloadError || null,
              snapshot: this.runtime.getSnapshot(),
            };
          }
        }
        case "installUpdate": {
          const prep = await this.runtime.downloadAndPrepareUpdate({
            force: Boolean(payload?.force),
            forceFull: Boolean(payload?.forceFull),
          });
          if (prep?.cancelled) {
            return { ok: false, cancelled: true };
          }
          const { activeTaskCount } = countActiveAgentTasks({ dataDir: this.runtimePaths.dataDir });
          if (activeTaskCount > 0 && !payload?.force && !payload?.confirmed) {
            return {
              ok: false,
              deferred: true,
              reason: "active_agent_tasks_running",
              activeTaskCount,
              state: "ready_to_restart",
            };
          }
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          return await this.launchPreparedFullUpdate({ prep, forceSilent: !wasVisible });
        }
        case "openExternalUrl": {
          const rawUrl = String(payload?.url || "").trim();
          if (!isSafeExternalUrl(rawUrl)) {
            throw new Error("仅允许打开无内嵌凭据的 HTTPS 或本机回环链接");
          }
          await shell.openExternal(rawUrl);
          return { ok: true };
        }
        case "getLogs": {
          const src = payload.source || "audit";
          const lim = payload.limit || 300;
          if (typeof this.runtime.readLogsPage === "function") {
            return this.runtime.readLogsPage(src, lim);
          }
          const records = typeof this.runtime.readLogs === "function" ? this.runtime.readLogs(src, lim) : [];
          const list = Array.isArray(records) ? records : [];
          return { records: list, totalCount: list.length, truncated: false, omittedCount: 0 };
        }
        case "clearLogs":
          return await this.runtime.clearLog(payload.source || "audit");
        case "openPath": {
          const rawTarget =
            payload.which === "logs"
              ? this.runtime.logDir
              : payload.which === "audit"
              ? this.runtime.auditDir
              : payload.path || this.runtimePaths.dataDir;
          const targetStr = String(rawTarget || "").trim();
          if (!targetStr) return { ok: false };
          const expanded =
            targetStr === "~"
              ? os.homedir()
              : /^~[\\/]/.test(targetStr)
              ? path.join(os.homedir(), targetStr.slice(2))
              : targetStr;
          const resolved = path.resolve(expanded);
          if (payload?.reveal) {
            shell.showItemInFolder(resolved);
            return { ok: true };
          }
          let st = null;
          try {
            st = fs.statSync(resolved);
          } catch {
            return { ok: false };
          }
          if (st.isDirectory()) {
            await shell.openPath(resolved);
          } else if (st.isFile() && /\.(md|txt|json|log|jsonl)$/i.test(resolved)) {
            await shell.openPath(resolved);
          } else {
            shell.showItemInFolder(resolved);
          }
          return { ok: true };
        }
        case "getPeersState":
          return await this.runtime.getPeersState();
        case "createPeerInvite":
          return await this.runtime.createPeerInvite(payload || {});
        case "leasePeerDiscovery":
          return await this.runtime.leasePeerDiscovery(payload || {});
        case "stopPeerDiscovery":
          return await this.runtime.stopPeerDiscovery();
        case "requestLanPair":
          return await this.runtime.requestLanPair(payload || {});
        case "approveLanPair":
          return await this.runtime.approveLanPair(payload || {});
        case "updatePeer":
          return await this.runtime.updatePeer(payload || {});
        case "removePeer":
          return await this.runtime.removePeer(payload || {});
        case "pingPeer":
          return await this.runtime.pingPeer(payload || {});
        case "consumePendingProtocolUris":
          return this.protocolRouter ? this.protocolRouter.consumePending() : [];
        case "joinPeerUri": {
          const rawUri = String(payload?.uri || payload?.code || payload?.input || "").trim();
          const res = await this.runtime.joinPeerUri({ ...(payload || {}), uri: rawUri });
          if (res?.ok) return res;
          if (!this.runtime?.sessionPort && /^localmcp:\/\//i.test(rawUri)) {
            return await forwardProtocolJoinToBackend({
              port: null,
              secret: "",
              parsedOrUri: rawUri,
            });
          }
          return res;
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    });
  }
}

if (IS_ELECTRON_MAIN && localModulesLoaded && gotSingleInstanceLock) {
  let desktopApp = null;
  const protocolRouter = createProtocolRouter({
    onShowWindow: () => {
      desktopApp?.showMainWindow();
    },
    onDeliverToRenderer: (item) => {
      if (desktopApp?.win && !desktopApp.win.isDestroyed()) {
        desktopApp.win.webContents.send("mcp-desktop:protocol-uri", item);
        return true;
      }
      return false;
    },
  });
  protocolRouter.handleArgv(process.argv, { source: "cold-start" });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    protocolRouter.handleProtocolUrl(url, { source: "open-url" });
  });

  app.on("window-all-closed", (event) => {
    event.preventDefault();
  });

  app.on("second-instance", (_event, argv, _cwd, additionalData) => {
    if (additionalData?.multiInstanceIntent) return;
    if (Array.isArray(argv) && (argv.includes("--new-instance") || argv.includes("--multi-instance") || argv.includes("--ctrl-multi"))) {
      return;
    }
    desktopApp?.showMainWindow();
    protocolRouter.handleArgv(argv, { source: "second-instance" });
  });

  app.on("activate", () => {
    desktopApp?.showMainWindow();
  });

  app.whenReady().then(async () => {
    desktopApp = new McpDesktopApplication({ protocolRouter });
    await desktopApp.bootstrap();
  }).catch((bootErr) => {
    handleStartupFatalError("appBootstrapError", bootErr?.stack || bootErr?.message || String(bootErr), bootErr);
  });

  app.on("before-quit", (event) => {
    if (desktopApp && !desktopApp.disposedDone) {
      event.preventDefault();
      desktopApp.quitting = true;
      desktopApp.disposedDone = true;
      if (!IS_SMOKE_TEST && desktopApp.bootHealthyEligible && !desktopApp.bootHealthyMarked && !desktopApp.quittingFromFatal) {
        desktopApp.bootHealthyMarked = true;
        markBootHealthy(desktopApp.runtimePaths.dataDir, desktopApp.runtime.appVersion);
      }
      desktopApp.cancelTrayMemoryReclaim?.();
      desktopApp.cleanupPowerMonitorEvents?.();
      clearTimeout(desktopApp.gpuHealthyTimer);
      clearTimeout(desktopApp.winDragEndTimer);
      clearTimeout(desktopApp.winTopPulseTimer);
      desktopApp.closeCfAuthOverlay?.();
      desktopApp.rendererWatcher?.close?.();
      void desktopApp.runtime.dispose().finally(() => {
        if (HAS_INSTANCE_SLOT_LOCK && FIXED_DATA_DIR_OVERRIDE) {
          releaseInstanceLockFile({ dataDir: FIXED_DATA_DIR_OVERRIDE });
        }
        app.exit(0);
      });
    }
  });
}

if (!IS_ELECTRON_MAIN) {
  module.exports = {
    BOOT_RECOVERY_GUARD_MARKER: "BOOT_RECOVERY_GUARD_INSTALLED",
    classifyBootFatalError,
    detectBootRecoveryLocale,
    findZeroDepLkgBackup,
    parseRecoverySha256Sums,
    verifyRecoveryFileSha256,
    downloadRecoveryFile,
    buildZeroDepWindowsMsiReinstallPs,
    buildZeroDepWindowsPortableReinstallPs,
    buildZeroDepWindowsLkgRollbackPs,
    buildZeroDepMacZipReinstallScript,
    buildZeroDepMacLkgRollbackScript,
    buildZeroDepBootRecoveryHtml,
    performZeroDepForceReinstall,
    resolveSafeAppDataDir,
  };
}
