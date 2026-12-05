"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { ConfigStore, DEFAULT_SETTINGS } = require("../config");
const {
  normalizeOpenCodeModel,
  parseReviewJson,
  enforceRiskThreshold,
  buildSystemPrompt,
  buildUserPrompt
} = require("../reviewer");
const domScripts = require("../dom-scripts");
const { CDPClient } = require("../cdp-client");
const { NativeBrowserWorker } = require("../browser-worker");
const { createDashboardServer } = require("../server");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function buildServerWsFrame(opcode, payloadBuf, fin = true) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payloadBuf]);
}

function createMockCdpServer() {
  const server = http.createServer();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n"
      ].join("\r\n")
    );

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6);
          offset = 10;
        }
        if (buf.length < offset + 4 + len) return;
        const mask = buf.slice(offset, offset + 4);
        const payload = Buffer.from(buf.slice(offset + 4, offset + 4 + len));
        buf = buf.slice(offset + 4 + len);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode !== 0x1) continue;

        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.method === "Runtime.evaluate") {
          // Test fragmented frame response
          const reply = Buffer.from(
            JSON.stringify({ id: msg.id, result: { result: { value: { ok: true, echo: msg.params.expression.length } } } }),
            "utf8"
          );
          const mid = Math.floor(reply.length / 2);
          socket.write(buildServerWsFrame(0x1, reply.slice(0, mid), false));
          socket.write(buildServerWsFrame(0x0, reply.slice(mid), true));
        } else if (msg.method === "Page.reload") {
          const reply = Buffer.from(JSON.stringify({ id: msg.id, result: {} }), "utf8");
          socket.write(buildServerWsFrame(0x1, reply, true));
        } else if (msg.method === "Page.captureScreenshot") {
          // Test >65KB 64-bit extended frame length
          const fakePng = Buffer.alloc(70000, 0x41).toString("base64");
          const reply = Buffer.from(JSON.stringify({ id: msg.id, result: { data: fakePng } }), "utf8");
          socket.write(buildServerWsFrame(0x1, reply, true));
        }
      }
    });
  });
  return server;
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gta-native-test-"));
  try {
    // 1. ConfigStore
    const store = new ConfigStore(tmpDir);
    assert.equal(store.hasSavedProfile(), false);
    const s1 = store.getSettings();
    assert.equal(s1.mode, DEFAULT_SETTINGS.mode);
    store.saveSettings({ ...s1, enabled: true, mode: "direct" });
    assert.equal(store.getSettings().enabled, true);
    store.appendAuditLog({ mode: "direct", outcome: "approved_direct", sessionTitle: "Test" });
    assert.equal(store.getAuditLog().length, 1);
    store.clearAuditLog();
    assert.equal(store.getAuditLog().length, 0);

    // 2. Reviewer logic
    assert.equal(normalizeOpenCodeModel("opencode-go/kimi-k2.7-code"), "kimi-k2.7-code");
    const v1 = parseReviewJson(
      '```json\n{"decision":"approve","risk_level":"low","reason":"Safe","steering_prompt":null}\n```',
      "opencode_go",
      "kimi-k2.7-code"
    );
    assert.equal(v1.decision, "approve");
    const v2 = enforceRiskThreshold({ ...v1, risk_level: "medium" }, "low");
    assert.equal(v2.decision, "reject");
    assert.ok(buildSystemPrompt(s1.safety).includes("Core policy:"));
    assert.ok(buildUserPrompt({ sessionTitle: "Demo", cardText: "Allow?" }).includes("Demo"));

    // 3. DOM scripts
    assert.equal(typeof domScripts.scanGeminiPageInDom, "function");
    assert.equal(typeof domScripts.clickPendingButtonInDom, "function");
    assert.equal(typeof domScripts.sendSteeringPromptInDom, "function");

    // 4. Zero-dependency RFC 6455 WebSocket + CDPClient (fragmented + >65KB frames)
    const mockCdp = createMockCdpServer();
    await new Promise((resolve) => mockCdp.listen(0, "127.0.0.1", resolve));
    const cdpPort = mockCdp.address().port;
    try {
      const client = new CDPClient();
      await client.connect(`ws://127.0.0.1:${cdpPort}/devtools/page/test`);
      const evalRes = await client.evaluate(() => 42);
      assert.equal(evalRes.ok, true);
      const reloadRes = await client.reload(false);
      assert.deepEqual(reloadRes, {});
      const shot = await client.captureScreenshot();
      assert.equal(shot.length, 70000);
      client.close();
    } finally {
      await new Promise((resolve) => mockCdp.close(resolve));
    }

    // 5. Dashboard HTTP server
    const worker = new NativeBrowserWorker(store);
    const server = createDashboardServer({ store, worker });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const stateResp = await fetch(`${base}/api/state`);
      assert.equal(stateResp.status, 200);
      const stateJson = await stateResp.json();
      assert.equal(stateJson.ok, true);
      assert.equal(stateJson.liveState.browserState, "stopped");

      const htmlResp = await fetch(`${base}/`);
      assert.equal(htmlResp.status, 200);
      assert.ok((await htmlResp.text()).includes("零 Playwright 原生隔离浏览器"));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    console.log("ALL NATIVE DAEMON & CDP SMOKE TESTS PASSED.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
