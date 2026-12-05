"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_SAFETY_RULES } = require("./config");

const PUBLIC_DIR = path.join(__dirname, "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(reqPath, res) {
  const cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(resolved).pipe(res);
}

function createDashboardServer({ store, worker }) {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    try {
      if (pathname === "/api/state" && method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          settings: store.getSettings(),
          defaultSafetyRules: DEFAULT_SAFETY_RULES,
          liveState: worker.getLiveState(),
          auditLog: store.getAuditLog()
        });
      }

      if (pathname === "/api/settings" && method === "POST") {
        const body = await readJsonBody(req);
        const saved = store.saveSettings(body);
        worker.restartPolling();
        return sendJson(res, 200, { ok: true, settings: saved });
      }

      if (pathname === "/api/toggle" && method === "POST") {
        const body = await readJsonBody(req);
        const settings = store.getSettings();
        settings.enabled = typeof body.enabled === "boolean" ? body.enabled : !settings.enabled;
        const saved = store.saveSettings(settings);
        if (saved.enabled) {
          worker.scanCycle(false).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, enabled: saved.enabled, settings: saved });
      }

      if (pathname === "/api/scan" && method === "POST") {
        const result = await worker.scanCycle(true);
        return sendJson(res, 200, { ok: true, result, liveState: worker.getLiveState() });
      }

      if (pathname === "/api/test-api" && method === "POST") {
        const verdict = await worker.testApi();
        return sendJson(res, 200, { ok: true, verdict });
      }

      if (pathname === "/api/browser/login" && method === "POST") {
        const liveState = await worker.startCleanLoginWindow();
        return sendJson(res, 200, { ok: true, liveState });
      }

      if (pathname === "/api/browser/background" && method === "POST") {
        const liveState = await worker.startBackground();
        return sendJson(res, 200, { ok: true, liveState });
      }

      if (pathname === "/api/browser/restart" && method === "POST") {
        const liveState = await worker.restart();
        return sendJson(res, 200, { ok: true, liveState });
      }

      if (pathname === "/api/browser/refresh" && method === "POST") {
        const result = await worker.refreshPage();
        return sendJson(res, 200, { ok: true, result, liveState: worker.getLiveState() });
      }

      if (pathname === "/api/browser/screenshot" && method === "GET") {
        const png = await worker.takeScreenshot();
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store"
        });
        res.end(png);
        return;
      }

      if (pathname === "/api/session/open" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.conversationId) return sendJson(res, 400, { ok: false, error: "conversationId is required" });
        const result = await worker.openSession(body.conversationId);
        return sendJson(res, 200, { ok: true, result });
      }

      if (pathname === "/api/manual/approve" && method === "POST") {
        const result = await worker.manualApprove();
        return sendJson(res, 200, { ok: true, result });
      }

      if (pathname === "/api/manual/cancel" && method === "POST") {
        const result = await worker.manualCancel();
        return sendJson(res, 200, { ok: true, result });
      }

      if (pathname === "/api/manual/steer" && method === "POST") {
        const body = await readJsonBody(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) return sendJson(res, 400, { ok: false, error: "prompt is required" });
        const result = await worker.manualSteer(prompt);
        return sendJson(res, 200, { ok: true, result });
      }

      if (pathname === "/api/audit/clear" && method === "POST") {
        store.clearAuditLog();
        return sendJson(res, 200, { ok: true });
      }

      if (method === "GET" && !pathname.startsWith("/api/")) {
        return serveStaticFile(pathname, res);
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || String(err) });
    }
  });
}

module.exports = { createDashboardServer };
