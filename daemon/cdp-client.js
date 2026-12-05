"use strict";

const net = require("node:net");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Minimal zero-dependency RFC 6455 WebSocket client over localhost TCP for Chrome DevTools Protocol.
 */
class SimpleWebSocket extends EventEmitter {
  constructor(wsUrl) {
    super();
    this.url = new URL(wsUrl);
    if (this.url.protocol !== "ws:") {
      throw new Error(`Unsupported WebSocket protocol: ${this.url.protocol}`);
    }
    this.socket = null;
    this.handshakeDone = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const host = this.url.hostname;
      const port = Number(this.url.port) || 80;
      const key = crypto.randomBytes(16).toString("base64");
      const expectedAccept = crypto
        .createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");

      const timer = setTimeout(() => {
        cleanup();
        this.socket?.destroy();
        reject(new Error(`WebSocket connect timeout (${timeoutMs}ms)`));
      }, timeoutMs);

      const cleanup = () => clearTimeout(timer);

      const sock = net.createConnection({ host, port });
      this.socket = sock;

      sock.once("error", (err) => {
        cleanup();
        if (!this.handshakeDone) {
          reject(err);
        } else {
          this.emit("error", err);
        }
      });

      sock.on("close", () => {
        cleanup();
        if (!this.closed) {
          this.closed = true;
          this.emit("close");
        }
      });

      sock.on("connect", () => {
        const reqPath = `${this.url.pathname}${this.url.search}`;
        const headers = [
          `GET ${reqPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "\r\n"
        ].join("\r\n");
        sock.write(headers);
      });

      sock.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.handshakeDone) {
          const idx = this.buffer.indexOf("\r\n\r\n");
          if (idx === -1) return;
          const headerText = this.buffer.slice(0, idx).toString("utf8");
          this.buffer = this.buffer.slice(idx + 4);

          const lines = headerText.split("\r\n");
          if (!/^HTTP\/1\.1 101\b/i.test(lines[0] || "")) {
            cleanup();
            sock.destroy();
            reject(new Error(`WebSocket handshake rejected: ${lines[0] || "invalid response"}`));
            return;
          }
          const acceptHeader = lines
            .slice(1)
            .find((l) => l.toLowerCase().startsWith("sec-websocket-accept:"))
            ?.split(":")
            .slice(1)
            .join(":")
            .trim();
          if (acceptHeader !== expectedAccept) {
            cleanup();
            sock.destroy();
            reject(new Error("WebSocket Sec-WebSocket-Accept mismatch"));
            return;
          }

          this.handshakeDone = true;
          cleanup();
          resolve();
        }
        this._drainFrames();
      });
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const hi = this.buffer.readUInt32BE(offset);
        const lo = this.buffer.readUInt32BE(offset + 4);
        payloadLen = hi * 0x100000000 + lo;
        offset += 8;
      }

      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.slice(offset, offset + 4);
        offset += 4;
      }

      if (this.buffer.length < offset + payloadLen) return;
      const payload = Buffer.from(this.buffer.slice(offset, offset + payloadLen));
      this.buffer = this.buffer.slice(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        // Close frame
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this._sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }

      if (opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          if (op === 0x1) this.emit("message", full.toString("utf8"));
          else if (op === 0x2) this.emit("message", full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.emit("message", payload.toString("utf8"));
          else this.emit("message", payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (!this.socket || this.closed || this.socket.destroyed) return;
    const len = payloadBuf.length;
    const maskKey = crypto.randomBytes(4);
    let header;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }

    const maskedPayload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      maskedPayload[i] = payloadBuf[i] ^ maskKey[i & 3];
    }

    this.socket.write(Buffer.concat([header, maskKey, maskedPayload]));
  }

  sendText(text) {
    this._sendFrame(0x1, Buffer.from(String(text), "utf8"));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this._sendFrame(0x8, Buffer.alloc(0));
    } catch {}
    try {
      this.socket?.end();
      this.socket?.destroy();
    } catch {}
    this.emit("close");
  }
}

/**
 * Lightweight Chrome DevTools Protocol client.
 * Intentionally avoids calling Runtime.enable so anti-bot CDP leak detectors are not triggered.
 */
class CDPClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  get isConnected() {
    return Boolean(this.ws && !this.ws.closed);
  }

  async connect(wsUrl, timeoutMs = 10000) {
    const ws = new SimpleWebSocket(wsUrl);
    await ws.connect(timeoutMs);
    this.ws = ws;

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      } catch {
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result || {});
        }
      } else if (msg.method) {
        this.emit(msg.method, msg.params);
      }
    });

    ws.on("close", () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
      this.emit("close");
    });

    ws.on("error", (err) => {
      this.emit("error", err);
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (!this.isConnected) {
      return Promise.reject(new Error("CDP client is not connected"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.sendText(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluates a function or expression directly via Runtime.evaluate (no Runtime.enable required).
   */
  async evaluate(fn, arg, timeoutMs = 30000) {
    const expression =
      typeof fn === "function"
        ? `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`
        : String(fn);

    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      },
      timeoutMs
    );

    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime evaluation exception";
      throw new Error(desc);
    }
    return res.result ? res.result.value : undefined;
  }

  async navigate(url, timeoutMs = 30000) {
    return await this.send("Page.navigate", { url }, timeoutMs);
  }

  async reload(ignoreCache = false, timeoutMs = 30000) {
    return await this.send("Page.reload", { ignoreCache: Boolean(ignoreCache) }, timeoutMs);
  }

  async captureScreenshot(timeoutMs = 20000) {
    const res = await this.send("Page.captureScreenshot", { format: "png" }, timeoutMs);
    if (!res?.data) throw new Error("Empty screenshot data from CDP");
    return Buffer.from(res.data, "base64");
  }

  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

module.exports = { SimpleWebSocket, CDPClient };
