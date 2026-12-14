import "./core/require-node24.js";
import { createServer } from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createAgentHub } from "./agents/hub.js";
import { createAuditLogger } from "./core/audit.js";
import { createAuthService, isTrustedMobileOrigin } from "./core/auth.js";
import { detectAuthPageLanguage } from "./core/auth-page.js";
import { createRuntimeConfig } from "./core/config.js";
import { invalidateDiscoveryCache } from "./core/context-discovery.js";
import { warmFastSearchIndex } from "./core/fast-search.js";
import { ASSET_LINKS_PATH, handleAssetLinksRequest } from "./core/assetlinks.js";
import { FAVICON_ROUTE_PATHS, handleFaviconRequest } from "./core/favicon.js";
import { renderNotFoundPageHtml } from "./core/not-found-page.js";
import { createPortProxy } from "./core/port-proxy.js";
import { corsHeaders, handleClassicStatelessRpc, handleModernRpc, readRpcBody, sendJson } from "./core/protocol.js";
import { consumePendingReloadNotification, flushUiEngagementForMcp } from "./core/updater-client.js";
import { createToolRegistry } from "./tools/registry.js";
import { createUiRouter } from "./ui/api.js";

const config = createRuntimeConfig();
const audit = createAuditLogger({ auditDir: config.state.auditDir });
const auth = createAuthService({ config });

const agentHub = createAgentHub({
  baseDir: config.state.artifactDir,
  defaultCwd: config.state.allowedRoots[0] || config.state.cwd,
  getAllowedRoots: () => config.state.allowedRoots,
  resolveAllowedCwd: async (candidate, opts = {}) =>
    config.resolveAllowedPath(candidate || config.state.allowedRoots[0] || ".", { mustExist: opts.mustExist !== false }),
  config,
});

const portProxy = createPortProxy({ config });
const mcpSseClients = new Set();

function writeSseNotification(res, method, params = undefined) {
  const msg = {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
  };
  res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
}

function broadcastToolsListChanged() {
  let sent = 0;
  for (const client of mcpSseClients) {
    try {
      if (!client.res.writableEnded) {
        writeSseNotification(client.res, "notifications/tools/list_changed");
        sent += 1;
      }
    } catch {
      mcpSseClients.delete(client);
    }
  }
  return sent;
}

let mcpSseKeepAliveTimer = null;
function stopMcpSseKeepAlive() {
  if (mcpSseKeepAliveTimer) {
    clearInterval(mcpSseKeepAliveTimer);
    mcpSseKeepAliveTimer = null;
  }
}
function ensureMcpSseKeepAlive() {
  if (mcpSseKeepAliveTimer || mcpSseClients.size === 0) return;
  mcpSseKeepAliveTimer = setInterval(() => {
    if (mcpSseClients.size === 0) {
      stopMcpSseKeepAlive();
      return;
    }
    for (const client of mcpSseClients) {
      try {
        if (!client.res.writableEnded) {
          client.res.write(": ping\n\n");
        }
      } catch {
        mcpSseClients.delete(client);
      }
    }
    if (mcpSseClients.size === 0) {
      stopMcpSseKeepAlive();
    }
  }, 25000);
  mcpSseKeepAliveTimer.unref?.();
}

const registry = createToolRegistry({
  config,
  auth,
  audit,
  agentHub,
  portProxy,
  onToolsChanged: () => broadcastToolsListChanged(),
});
const uiRouter = createUiRouter({ config, auth, audit, agentHub });

const SERVER_SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function isBrowserHtmlRequest(req) {
  return (
    (req.method === "GET" || req.method === "HEAD") &&
    /(?:text\/html|application\/xhtml\+xml)/i.test(String(req.headers.accept || ""))
  );
}

function isExcludedProtocolOrApiPath(pathname, mcpPath) {
  if (
    pathname === "/" ||
    pathname === "/health" ||
    FAVICON_ROUTE_PATHS.has(pathname) ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/assets/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    pathname === "/.well-known" ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/__local_admin" ||
    pathname.startsWith("/__local_admin/") ||
    pathname === "/p" ||
    pathname.startsWith("/p/") ||
    pathname === "/r" ||
    pathname.startsWith("/r/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    (mcpPath && (pathname === mcpPath || pathname.startsWith(`${mcpPath}/`)))
  ) {
    return true;
  }
  if (pathname.startsWith("/remote/chat/") && /\.(?:js|css|map|svg|png|ico|json|woff2)$/i.test(pathname)) {
    return true;
  }
  return false;
}

function sendNotFoundJson(res) {
  sendJson(res, 404, { ok: false, error: "Not Found" }, SERVER_SECURITY_HEADERS);
}

function sendNotFoundHtml(req, res, url) {
  const explicitLang = url?.searchParams?.get("lang") || "";
  const { lang, hasExplicit } = detectAuthPageLanguage(
    req,
    explicitLang,
    config.state.uiLanguage || "auto"
  );
  const html = renderNotFoundPageHtml({
    lang,
    langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
    hasExplicitLang: hasExplicit,
    serverName: config.state.serverName || "LocalMCP",
    requestPath: url?.pathname || "/",
    assetVersion: uiRouter.getAssetVersion?.() || "",
  });
  const buf = Buffer.from(html, "utf8");
  res.writeHead(404, {
    ...SERVER_SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "CDN-Cache-Control": "no-store",
    "Cloudflare-CDN-Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(buf);
}

function handleLocalAdmin(req, res, url) {
  if (!auth.isDirectLoopback(req)) {
    sendNotFoundJson(res);
    return true;
  }
  if (!auth.hasValidSecretKey(req, url)) {
    config.reload({ force: true });
  }
  if (!auth.hasValidSecretKey(req, url)) {
    sendJson(res, 401, { error: "Local admin requires a valid secret key." });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/__local_admin/reload") {
    const prevToolsHash = registry.computeToolsHash({ kind: "secret-key" });
    const prevInstructions = registry.getInstructions();
    const reloaded = config.reload({ force: true });
    invalidateDiscoveryCache();
    const nextToolsHash = registry.computeToolsHash({ kind: "secret-key" });
    const nextInstructions = registry.getInstructions();
    let notifiedToolsChanged = 0;
    if (
      nextToolsHash !== prevToolsHash ||
      nextInstructions !== prevInstructions ||
      url.searchParams.get("notify") === "1"
    ) {
      notifiedToolsChanged = broadcastToolsListChanged();
    }
    sendJson(res, 200, {
      ok: true,
      reloaded,
      notifiedToolsChanged,
      name: config.state.serverName,
      port: config.state.port,
      allowedRoots: config.state.allowedRoots,
      publicMcpUrl: config.state.publicMcpUrl,
      quickTunnel: config.state.quickTunnel,
      capabilities: config.getCapabilities(),
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/__local_admin/notify-tools-changed") {
    const notifiedToolsChanged = broadcastToolsListChanged();
    sendJson(res, 200, { ok: true, notifiedToolsChanged });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/state") {
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      port: config.state.port,
      host: config.state.host,
      mcpPath: config.state.mcpPath,
      startedAt: config.state.startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      allowedRoots: config.state.allowedRoots,
      publicMcpUrl: config.state.publicMcpUrl,
      quickTunnel: config.state.quickTunnel,
      capabilities: config.getCapabilities(),
      recentEvents: audit.recent(100),
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/quota") {
    const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    agentHub.quotaService
      .getOverview({ forceRefresh })
      .then((quota) => {
        if (!res.headersSent) {
          sendJson(res, 200, { ok: true, ...quota });
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: err?.message || "Failed to load quota" });
        }
      });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", time: new Date().toISOString() })}\n\n`);
    audit.addSseClient(res);
    req.on("close", () => audit.removeSseClient(res));
    return true;
  }

  sendNotFoundJson(res);
  return true;
}

async function route(req, res) {
  if (!req.url) {
    res.writeHead(400).end("Missing URL");
    return;
  }

  config.reload();
  const { mcpPath, port, quickTunnel } = config.state;
  const url = new URL(req.url, "http://localhost");
  if (config.state.connectionMode === "local") {
    if (!auth.isDirectLoopback(req) || !auth.isLoopbackHostHeader(req) || auth.hasCrossSiteWebOrigin(req)) {
      return res.writeHead(403).end();
    }
    if (
      url.pathname.startsWith("/oauth/") ||
      (url.pathname.startsWith("/.well-known/") && url.pathname !== ASSET_LINKS_PATH)
    ) {
      return sendNotFoundJson(res);
    }
  } else {
    const isMobileUiCrossOriginRequest =
      url.pathname.startsWith("/api/ui/") &&
      (req.method === "OPTIONS" ||
        isTrustedMobileOrigin(req.headers.origin) ||
        Boolean(auth.extractBearerToken?.(req)));
    if (
      auth.isDirectLoopback(req) &&
      String(req.headers["sec-fetch-site"] || "").trim().toLowerCase() === "cross-site" &&
      !isMobileUiCrossOriginRequest
    ) {
      return sendJson(res, 403, { error: "Invalid origin" });
    }
    if (req.headers.origin !== undefined) {
      const isUiRoute =
        url.pathname === "/" ||
        url.pathname === ASSET_LINKS_PATH ||
        FAVICON_ROUTE_PATHS.has(url.pathname) ||
        url.pathname === "/remote/chat" ||
        url.pathname.startsWith("/remote/chat/") ||
        url.pathname === "/assets" ||
        url.pathname.startsWith("/assets/") ||
        url.pathname.startsWith("/api/ui/");
      const isPreviewRoute = url.pathname.startsWith("/p/") || url.pathname.startsWith("/r/");
      const originVal = String(req.headers.origin).trim().toLowerCase();
      const allowed = ["127.0.0.1", "localhost", "[::1]"].map(
        (h) => `http://${port === 80 ? h : `${h}:${port}`}`
      );
      if (config.state.publicMcpUrl) allowed.push(new URL(config.state.publicMcpUrl).origin.toLowerCase());
      if (!isUiRoute && !isPreviewRoute && /^https?:\/\//i.test(originVal) && !allowed.includes(originVal)) {
        return sendJson(res, 403, { error: "Invalid origin" });
      }
    }
  }

  if (url.pathname.startsWith("/__local_admin/")) {
    handleLocalAdmin(req, res, url);
    return;
  }

  if (url.pathname.startsWith("/p/") || url.pathname.startsWith("/r/")) {
    if (portProxy.handleHttp(req, res, url)) return;
  }

  if (handleFaviconRequest(req, res, url, config.state)) return;

  if (handleAssetLinksRequest(req, res, url)) return;

  const isRootPortalBrowserRequest =
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname === "/" &&
    /(?:text\/html|application\/xhtml\+xml)/i.test(String(req.headers.accept || ""));
  if (
    isRootPortalBrowserRequest ||
    url.pathname === "/remote/chat" ||
    url.pathname.startsWith("/remote/chat/") ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/api/ui/")
  ) {
    if (await uiRouter.handle(req, res, url)) return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/assets/")) {
    sendNotFoundJson(res);
    return;
  }

  if (
    req.method === "OPTIONS" &&
    (url.pathname.startsWith(mcpPath) || url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/"))
  ) {
    res.writeHead(204, corsHeaders()).end();
    return;
  }

  if (isBrowserHtmlRequest(req) && !isExcludedProtocolOrApiPath(url.pathname, mcpPath)) {
    sendNotFoundHtml(req, res, url);
    return;
  }

  if (
    quickTunnel &&
    url.pathname !== "/health" &&
    !auth.hasValidSecretKey(req, url) &&
    !auth.isTrustedDirectLoopback(req)
  ) {
    sendJson(res, 401, { error: "A valid secret key is required in quick tunnel mode." });
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    if (auth.authenticateRequest(req, url).kind === "anonymous") return sendJson(res, 401, { error: "Authorization required" });
    sendJson(res, 200, {
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      ok: true,
      mcp: mcpPath,
      allowedRoots: config.state.allowedRoots,
      capabilities: config.getCapabilities(),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      mcpPath,

      quickTunnelProtected: quickTunnel,
      oauth: config.state.connectionMode !== "local" && !quickTunnel,
    });
    return;
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === `/.well-known/oauth-protected-resource${mcpPath}`)
  ) {
    sendJson(res, 200, auth.protectedResourceMetadata(req));
    return;
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration")
  ) {
    sendJson(res, 200, auth.oauthMetadata(req));
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/register") {
    await auth.handleRegister(req, res);
    return;
  }
  if (["GET", "POST"].includes(req.method) && url.pathname === "/oauth/authorize") {
    await auth.handleAuthorize(req, res, url);
    return;
  }
  if (req.method === "POST" && url.pathname === "/oauth/token") {
    await auth.handleToken(req, res);
    return;
  }

  if (url.pathname === mcpPath && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
    const authContext = auth.authenticateRequest(req, url);
    if (authContext.kind === "anonymous") {
      const extraHeaders =
        config.state.connectionMode !== "local" && !quickTunnel
          ? {
              "WWW-Authenticate": `Bearer resource_metadata="${auth.publicOrigin(req)}/.well-known/oauth-protected-resource${mcpPath}"`,
            }
          : {};
      sendJson(
        res,
        401,
        { error: "Authorization required (valid secret-key or OAuth Bearer token)." },
        extraHeaders
      );
      return;
    }

    if (req.method === "GET") {
      const mcpSessionId = String(req.headers["mcp-session-id"] || "").trim();
      const acceptHeader = String(req.headers.accept || "").toLowerCase();
      const sessionEntry = mcpSessionId ? auth.lookupMcpSession(mcpSessionId) : null;
      if (sessionEntry && acceptHeader.includes("text/event-stream")) {
        res.writeHead(200, {
          ...corsHeaders(),
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "Mcp-Session-Id": mcpSessionId,
        });
        res.write(": connected\n\n");
        const clientEntry = { res, sessionId: mcpSessionId, authContext };
        mcpSseClients.add(clientEntry);
        ensureMcpSseKeepAlive();
        if (consumePendingReloadNotification(config.state.artifactDir, mcpSessionId, sessionEntry.createdAt)) {
          try {
            writeSseNotification(res, "notifications/tools/list_changed");
          } catch {}
        }
        const cleanup = () => {
          mcpSseClients.delete(clientEntry);
          if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      sendJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "Method Not Allowed: provide a valid Mcp-Session-Id with Accept: text/event-stream for SSE notifications, or use stateless POST.",
          },
          id: null,
        },
        { Allow: "POST, DELETE, OPTIONS" }
      );
      return;
    }

    if (req.method === "DELETE") {
      const mcpSessionId = String(req.headers["mcp-session-id"] || "").trim();
      if (mcpSessionId) {
        for (const client of mcpSseClients) {
          if (client.sessionId === mcpSessionId) {
            mcpSseClients.delete(client);
            try { client.res.end(); } catch {}
          }
        }
        if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    let body;
    if (req.method === "POST") {
      if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return sendJson(res, 415, { error: "Expected JSON" });
      try { body = await readRpcBody(req); } catch (error) {
        return sendJson(res, error instanceof RangeError ? 413 : 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request body" } });
      }
      if (await handleModernRpc(req, res, body, registry, authContext, config.state)) return;
      if (await handleClassicStatelessRpc(req, res, body, registry, authContext, config.state, auth)) return;
    }
    const needInstructions = Array.isArray(body)
      ? body.some((item) => item?.method === "initialize")
      : body?.method === "initialize";
    const server = registry.createStatelessMcpServer(authContext, { includeInstructions: needInstructions });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {

      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    }
    return;
  }

  if (isBrowserHtmlRequest(req) && !isExcludedProtocolOrApiPath(url.pathname, mcpPath)) {
    sendNotFoundHtml(req, res, url);
    return;
  }

  sendNotFoundJson(res);
}

const httpServer = createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error("[local-mcp] Unhandled HTTP route error:", err);
    if (res.headersSent) res.end();
    else sendJson(res, 500, { error: "Internal server error" });
  });
});

// MCP TypeScript SDK 针对 Streamable HTTP 长连接的建议：放宽空闲 keep-alive 超时，避免 Node 默认 5s 在隧道
// (cloudflared/localhost.run 等) 空闲阶段主动关闭连接，导致客户端反复重连并重新 initialize（每次新会话都会
// 丢失工具「始终允许」记忆而重复弹授权）。headersTimeout 必须大于 keepAliveTimeout（Node 要求）。
httpServer.keepAliveTimeout = 120000;
httpServer.headersTimeout = 125000;

httpServer.on("upgrade", (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    try {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
    return;
  }
  if (url.pathname === "/api/ui/ws") {
    config.reload();
    if (config.state.connectionMode === "local") {
      if (!auth.isDirectLoopback(req) || !auth.isLoopbackHostHeader(req) || auth.hasCrossSiteWebOrigin(req)) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return;
      }
    } else {
      const wsProtoHdr = String(req.headers["sec-websocket-protocol"] || "").toLowerCase();
      const isMobileWsCrossOrigin =
        isTrustedMobileOrigin(req.headers.origin) ||
        Boolean(auth.extractBearerToken?.(req)) ||
        wsProtoHdr.includes("lmcp-bearer.") ||
        Boolean(url.searchParams.get("ticket"));
      if (
        auth.isDirectLoopback(req) &&
        String(req.headers["sec-fetch-site"] || "").trim().toLowerCase() === "cross-site" &&
        !isMobileWsCrossOrigin
      ) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return;
      }
    }
    uiRouter.handleUpgrade(req, socket, head, url);
    return;
  }
  portProxy.handleUpgrade(req, socket, head);
});

httpServer.on("error", (err) => {
  const code = err?.code || "";
  console.error(`[local-mcp] HTTP listen error (${code || "ERR"}): ${err?.message || err}`);
  if (process.env.LOCAL_MCP_CLI_MANAGED === "1") {
    return;
  }
  setImmediate(() => {
    process.exit(code === "EADDRINUSE" ? 98 : 1);
  }).unref?.();
});

httpServer.listen(config.state.port, config.state.host, () => {
  console.log("LocalMCP ready.");
  const warmTimer = setTimeout(() => {
    warmFastSearchIndex({
      artifactDir: config.state.artifactDir,
      allowedRoots: config.state.allowedRoots,
    });
  }, 50);
  warmTimer.unref?.();
});

const shutdown = () => {
  stopMcpSseKeepAlive();
  for (const client of mcpSseClients) {
    try { client.res.end(); } catch {}
  }
  mcpSseClients.clear();
  flushUiEngagementForMcp({ config });
  portProxy.dispose();
  uiRouter.close();
  void agentHub.close?.().catch(() => {});
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export { httpServer, config, agentHub };
