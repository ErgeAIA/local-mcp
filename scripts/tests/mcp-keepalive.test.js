import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { execFileAsync, root, temporary } from "./backend-test-helpers.mjs";

const TEST_SECRET_KEY = "self-update-policy-test-key";

async function findFreePort() {
  const srv = createHttpServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function serverEnv(dir, port) {
  return {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    CONNECTION_MODE: "local",
    LOCALMCP_RUNTIME_DIR: dir,
    LOCAL_CONTROL_ROOTS: dir,
    SECRET_KEY: TEST_SECRET_KEY,
    ALLOW_AGENTS: "0",
  };
}

async function startRealServer(dir, port) {
  const child = spawn(process.execPath, [path.join(root, "src", "server.js")], {
    cwd: dir,
    env: serverEnv(dir, port),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${origin}/health`);
      if (res.status === 200) return { child, origin };
    } catch {}
    await delay(80);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error("Server failed to boot in time");
}

// 读取一个完整 HTTP/1.1 响应（依赖 Content-Length），同一 socket 可连续调用多次
function readHttpResponse(socket) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("ECONNRESET: socket closed before response completed"));
    };
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const head = buf.slice(0, headerEnd);
      const status = Number((/^HTTP\/1\.[01] (\d+)/.exec(head) || [])[1]);
      const lengthMatch = /content-length:\s*(\d+)/i.exec(head);
      const body = buf.slice(headerEnd + 4);
      if (!lengthMatch || Buffer.byteLength(body, "utf8") >= Number(lengthMatch[1])) {
        cleanup();
        resolve({ status, head, body });
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function writeHealthRequest(socket, port) {
  socket.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`);
}

test("MCP HTTP keep-alive survives idle gaps and stateless RPC echoes Mcp-Session-Id", async (t) => {
  const dir = await temporary(t);
  const port = await findFreePort();
  const { child, origin } = await startRealServer(dir, port);
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  // 1) 服务端必须覆盖 Node 默认 keepAliveTimeout=5000ms（否则空闲隧道连接每 5s 被掐断）
  const serverFileUrl = pathToFileURL(path.join(root, "src", "server.js")).href;
  const timeoutProbe = `
const m = await import(${JSON.stringify(serverFileUrl)});
const s = m.httpServer;
process.stdout.write("TIMEOUTS=" + JSON.stringify({ keepAliveTimeout: s.keepAliveTimeout, headersTimeout: s.headersTimeout }) + "\\n");
process.exit(0);
`;
  const probePort = await findFreePort();
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", timeoutProbe], {
    cwd: dir,
    env: serverEnv(dir, probePort),
  });
  const timeoutsLine = stdout.split(/\r?\n/).find((line) => line.startsWith("TIMEOUTS="));
  assert.ok(timeoutsLine, `timeout probe produced no TIMEOUTS line: ${stdout}`);
  const timeouts = JSON.parse(timeoutsLine.slice("TIMEOUTS=".length));
  assert.ok(timeouts.keepAliveTimeout >= 60000, `keepAliveTimeout=${timeouts.keepAliveTimeout} must be >= 60000`);
  assert.ok(
    timeouts.headersTimeout > timeouts.keepAliveTimeout,
    `headersTimeout=${timeouts.headersTimeout} must exceed keepAliveTimeout=${timeouts.keepAliveTimeout}`
  );

  // 2) 裸 TCP 空闲 7s 后同一 socket 上的第二个请求仍应成功（修复前约 5s 被服务端关闭 → ECONNRESET）
  const socket = net.connect(port, "127.0.0.1");
  t.after(() => {
    try { socket.destroy(); } catch {}
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  writeHealthRequest(socket, port);
  const first = await readHttpResponse(socket);
  assert.equal(first.status, 200, "first keep-alive request should succeed");
  await delay(7000);
  writeHealthRequest(socket, port);
  const second = await readHttpResponse(socket);
  assert.equal(second.status, 200, "second request after 7s idle should reuse the same socket");
  socket.destroy();

  // 3) tools/list / tools/call 在请求携带 Mcp-Session-Id 时回显同名响应头，便于重连后复用同一会话
  const toolsListRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-secret-key": "self-update-policy-test-key",
      "mcp-session-id": "keepalive-probe-session",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(toolsListRes.status, 200);
  assert.equal(toolsListRes.headers.get("mcp-session-id"), "keepalive-probe-session");
  const toolsListBody = await toolsListRes.json();
  assert.ok(Array.isArray(toolsListBody.result.tools) && toolsListBody.result.tools.length > 0);

  const callRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-secret-key": TEST_SECRET_KEY,
      "mcp-session-id": "keepalive-probe-session",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "computer_status", arguments: {} } }),
  });
  assert.equal(callRes.status, 200);
  assert.equal(callRes.headers.get("mcp-session-id"), "keepalive-probe-session");
  const callBody = await callRes.json();
  assert.equal(callBody.error, undefined);
});
