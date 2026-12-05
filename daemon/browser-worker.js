"use strict";

const net = require("node:net");
const { spawn } = require("node:child_process");
const { findChromeExecutable } = require("./chrome-finder");
const { CDPClient } = require("./cdp-client");
const {
  scanGeminiPageInDom,
  expandSidebarInDom,
  openSessionByIdInDom,
  clickPendingButtonInDom,
  sendSteeringPromptInDom
} = require("./dom-scripts");
const { callSafetyReviewer, reviewWithFallback } = require("./reviewer");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPageTarget(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const targets = await resp.json();
        const geminiTarget = targets.find(
          (t) => t.type === "page" && t.webSocketDebuggerUrl && /gemini\.google\.com|accounts\.google\.com/i.test(t.url || "")
        );
        const anyPage = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (geminiTarget) return geminiTarget;
        if (anyPage) return anyPage;
      }
    } catch {
      // Chrome still starting up
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for Chrome DevTools target on port ${port}`);
}

/**
 * Manages an isolated native Chrome/Edge process backed by a dedicated --user-data-dir.
 *
 * Key anti-detection design (ZERO Playwright/Selenium/Puppeteer):
 * 1. Clean Login Mode ("login"):
 *    Spawns the real installed Chrome/Edge binary directly with ONLY --user-data-dir and URL.
 *    NO --remote-debugging-port, NO --enable-automation, NO WebDriver/CDP attached.
 *    Google Sign-In sees a 100% genuine stock Chrome browser and never blocks authentication.
 * 2. Background Mode ("background"):
 *    After login credentials are persisted in --user-data-dir, spawns native Chrome with
 *    --headless=new and a localhost CDP port, using Runtime.evaluate directly without Runtime.enable.
 */
class NativeBrowserWorker {
  constructor(configStore) {
    this.store = configStore;
    this.proc = null;
    this.cdp = null;
    this.debugPort = null;
    this.pollTimer = null;
    this.scanBusy = false;
    this.lifecycleBusy = false;
    this.shuttingDown = false;
    this.lastSessionSwitchAt = 0;
    this.lastRefreshAt = Date.now();
    this.handledFingerprints = new Set();

    this.liveState = {
      browserState: "stopped", // "stopped" | "starting" | "login_window" | "background_running" | "switching" | "error"
      mode: "stopped", // "stopped" | "login" | "background"
      headless: true,
      executablePath: null,
      authStatus: "unknown", // "unknown" | "checking" | "logged_in" | "login_required" | "login_in_progress"
      currentUrl: "",
      pageTitle: "",
      hasSavedProfile: this.store.hasSavedProfile(),
      sessions: [],
      pending: null,
      lastDecision: null,
      lastScanAt: null,
      lastRefreshAt: null,
      lastError: null
    };
  }

  log(msg) {
    console.log(`[${new Date().toISOString()}] [BrowserWorker] ${msg}`);
  }

  getLiveState() {
    return {
      ...this.liveState,
      hasSavedProfile: this.store.hasSavedProfile()
    };
  }

  resolveBrowserBinary() {
    const settings = this.store.getSettings();
    const bin = findChromeExecutable({
      executablePath: settings.browser?.executablePath || "",
      channel: settings.browser?.channel || "auto"
    });
    this.liveState.executablePath = bin;
    return bin;
  }

  async terminateCurrentProcess() {
    this.stopPolling();
    if (this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }
    this.debugPort = null;

    if (!this.proc) return;
    const child = this.proc;
    this.proc = null;

    if (child.exitCode !== null || child.killed) return;

    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 4000);

      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });

    // Brief pause so OS releases Chromium profile SingletonLock cleanly
    await sleep(500);
  }

  /**
   * Launches a 100% clean, uninstrumented native Chrome window (NO CDP, NO automation flags)
   * pointing at the isolated persistent profile so Google Sign-In works with zero detection.
   */
  async startCleanLoginWindow() {
    if (this.lifecycleBusy) throw new Error("Browser lifecycle switch already in progress.");
    this.lifecycleBusy = true;
    this.shuttingDown = false;
    this.liveState.browserState = "switching";
    this.liveState.lastError = null;

    try {
      await this.terminateCurrentProcess();
      const bin = this.resolveBrowserBinary();
      const settings = this.store.getSettings();
      const targetUrl = settings.browser?.geminiUrl || "https://gemini.google.com/app";
      const width = Number(settings.browser?.viewportWidth) || 1440;
      const height = Number(settings.browser?.viewportHeight) || 900;

      // Intentionally ZERO debugging/automation flags!
      const args = [
        `--user-data-dir=${this.store.profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${width},${height}`,
        targetUrl
      ];

      this.log(`Launching CLEAN native login browser (zero CDP/Playwright): ${bin}`);
      const child = spawn(bin, args, {
        stdio: "ignore",
        detached: false
      });
      this.proc = child;
      this.liveState.browserState = "login_window";
      this.liveState.mode = "login";
      this.liveState.headless = false;
      this.liveState.authStatus = "login_in_progress";

      child.once("exit", () => {
        if (this.proc === child) this.proc = null;
        if (this.shuttingDown || this.lifecycleBusy) return;

        const latest = this.store.getSettings();
        if (latest.browser?.autoResumeBackgroundAfterLogin) {
          this.log("Clean login window closed — automatically resuming hidden background mode...");
          this.liveState.browserState = "switching";
          setTimeout(() => {
            if (!this.shuttingDown && !this.proc) {
              this.startBackground().catch((err) => {
                this.liveState.browserState = "error";
                this.liveState.lastError = err.message;
                this.log(`Failed to resume background mode: ${err.message}`);
              });
            }
          }, 600);
        } else {
          this.liveState.browserState = "stopped";
          this.liveState.mode = "stopped";
        }
      });

      child.once("error", (err) => {
        this.liveState.browserState = "error";
        this.liveState.lastError = err.message;
      });

      return this.getLiveState();
    } catch (err) {
      this.liveState.browserState = "error";
      this.liveState.lastError = err.message || String(err);
      throw err;
    } finally {
      this.lifecycleBusy = false;
    }
  }

  /**
   * Launches native Chrome in hidden --headless=new background mode reusing the persisted profile,
   * then connects via lightweight raw CDP (Runtime.evaluate without Runtime.enable).
   */
  async startBackground(options = {}) {
    if (this.lifecycleBusy) throw new Error("Browser lifecycle switch already in progress.");
    this.lifecycleBusy = true;
    this.shuttingDown = false;
    this.liveState.browserState = "starting";
    this.liveState.lastError = null;

    try {
      await this.terminateCurrentProcess();
      const bin = this.resolveBrowserBinary();
      const settings = this.store.getSettings();
      const targetUrl =
        options.url ||
        (this.liveState.currentUrl && this.liveState.currentUrl.startsWith("https://gemini.google.com")
          ? this.liveState.currentUrl
          : settings.browser?.geminiUrl || "https://gemini.google.com/app");
      const width = Number(settings.browser?.viewportWidth) || 1440;
      const height = Number(settings.browser?.viewportHeight) || 900;
      const port = await getFreePort();
      this.debugPort = port;

      const args = [
        "--headless=new",
        `--user-data-dir=${this.store.profileDir}`,
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${width},${height}`,
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-blink-features=AutomationControlled",
        targetUrl
      ];

      this.log(`Launching HIDDEN native background browser (--headless=new, port=${port}): ${bin}`);
      const child = spawn(bin, args, {
        stdio: "ignore",
        detached: false
      });
      this.proc = child;

      child.once("exit", (code) => {
        if (this.proc === child) this.proc = null;
        if (this.cdp) {
          this.cdp.close();
          this.cdp = null;
        }
        if (this.shuttingDown || this.lifecycleBusy) return;
        this.stopPolling();
        this.liveState.browserState = "stopped";
        this.liveState.mode = "stopped";
        this.log(`Background browser exited (code=${code}).`);
      });

      const target = await waitForPageTarget(port, 20000);
      const cdp = new CDPClient();
      await cdp.connect(target.webSocketDebuggerUrl, 10000);
      this.cdp = cdp;

      this.liveState.browserState = "background_running";
      this.liveState.mode = "background";
      this.liveState.headless = true;
      this.liveState.authStatus = "checking";
      this.lastRefreshAt = Date.now();
      this.liveState.lastRefreshAt = new Date(this.lastRefreshAt).toISOString();

      this.restartPolling();
      setTimeout(() => {
        this.scanCycle(false).catch(() => {});
      }, 2000);

      return this.getLiveState();
    } catch (err) {
      await this.terminateCurrentProcess();
      this.liveState.browserState = "error";
      this.liveState.mode = "stopped";
      this.liveState.lastError = err.message || String(err);
      throw err;
    } finally {
      this.lifecycleBusy = false;
    }
  }

  async restart() {
    if (this.liveState.mode === "login") {
      return await this.startCleanLoginWindow();
    }
    return await this.startBackground();
  }

  async stop() {
    this.shuttingDown = true;
    await this.terminateCurrentProcess();
    this.liveState.browserState = "stopped";
    this.liveState.mode = "stopped";
    this.log("Browser worker stopped cleanly.");
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  restartPolling() {
    this.stopPolling();
    if (this.liveState.mode !== "background") return;
    const settings = this.store.getSettings();
    const ms = Math.max(1000, Number(settings.pollIntervalMs) || 3000);
    this.pollTimer = setInterval(() => {
      this.scanCycle(false).catch((err) => {
        this.liveState.lastError = err.message || String(err);
      });
    }, ms);
  }

  async ensureCdp() {
    if (this.liveState.mode !== "background") {
      throw new Error(
        this.liveState.mode === "login"
          ? "Browser is currently in Clean Login Window mode (zero CDP). Close the login window or click 'Hide to Background' after signing in."
          : "Background browser is not running."
      );
    }
    if (this.cdp && this.cdp.isConnected) return this.cdp;
    if (!this.debugPort) throw new Error("Background browser CDP port unavailable.");

    const target = await waitForPageTarget(this.debugPort, 8000);
    const cdp = new CDPClient();
    await cdp.connect(target.webSocketDebuggerUrl, 8000);
    this.cdp = cdp;
    return cdp;
  }

  async processPending(pending, settings) {
    if (this.handledFingerprints.has(pending.fingerprint)) return "already_handled";

    if (settings.mode === "direct") {
      if (settings.dryRun) {
        this.handledFingerprints.add(pending.fingerprint);
        this.store.appendAuditLog({
          mode: "direct",
          outcome: "dry_run_approve_direct",
          sessionTitle: pending.sessionTitle,
          userMessagesCount: pending.userMessages.length,
          cardText: pending.cardText.slice(0, 300)
        });
        return "dry_run_approve_direct";
      }

      await sleep(Math.max(0, Number(settings.clickDelayMs) || 400));
      const cdp = await this.ensureCdp();
      const clickRes = await cdp.evaluate(clickPendingButtonInDom, {
        target: "allow",
        allowLabels: settings.allowLabels,
        cancelLabels: settings.cancelLabels
      });
      if (!clickRes?.clicked) return "gone";

      this.handledFingerprints.add(pending.fingerprint);
      this.log(`Direct mode auto-clicked "${clickRes.label}" on "${pending.sessionTitle}"`);
      this.store.appendAuditLog({
        mode: "direct",
        outcome: "approved_direct",
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300)
      });
      return "approved_direct";
    }

    const verdict = await reviewWithFallback(pending, settings);
    this.liveState.lastDecision = verdict;

    if (settings.dryRun) {
      this.handledFingerprints.add(pending.fingerprint);
      this.store.appendAuditLog({
        mode: "review",
        outcome: `dry_run_${verdict.decision}`,
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300),
        verdict
      });
      return `dry_run_${verdict.decision}`;
    }

    const cdp = await this.ensureCdp();

    if (verdict.decision === "approve") {
      await sleep(Math.max(0, Number(settings.clickDelayMs) || 400));
      const clickRes = await cdp.evaluate(clickPendingButtonInDom, {
        target: "allow",
        allowLabels: settings.allowLabels,
        cancelLabels: settings.cancelLabels
      });
      if (!clickRes?.clicked) return "gone";

      this.handledFingerprints.add(pending.fingerprint);
      this.log(`AI Approved (${verdict.risk_level}): clicked "${clickRes.label}" on "${pending.sessionTitle}"`);
      this.store.appendAuditLog({
        mode: "review",
        outcome: "approved_reviewed",
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300),
        verdict
      });
      return "approved_reviewed";
    }

    if (verdict.decision === "steer" && verdict.steering_prompt) {
      if (settings.cancelBeforeSteer) {
        const cancelRes = await cdp.evaluate(clickPendingButtonInDom, {
          target: "cancel",
          allowLabels: settings.allowLabels,
          cancelLabels: settings.cancelLabels
        });
        if (cancelRes?.clicked) await sleep(400);
      }
      const sent = await cdp.evaluate(sendSteeringPromptInDom, verdict.steering_prompt);
      this.handledFingerprints.add(pending.fingerprint);
      this.log(`AI Steered session "${pending.sessionTitle}" (sent=${sent})`);
      this.store.appendAuditLog({
        mode: "review",
        outcome: sent ? "steered" : "steer_failed",
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300),
        verdict
      });
      return sent ? "steered" : "steer_failed";
    }

    this.handledFingerprints.add(pending.fingerprint);
    this.log(`AI Rejected (${verdict.risk_level}) on "${pending.sessionTitle}": ${verdict.reason}`);
    this.store.appendAuditLog({
      mode: "review",
      outcome: "rejected_left_for_human",
      sessionTitle: pending.sessionTitle,
      userMessagesCount: pending.userMessages.length,
      cardText: pending.cardText.slice(0, 300),
      verdict
    });
    return "rejected_left_for_human";
  }

  async scanCycle(forceAction = false) {
    if (this.scanBusy || this.lifecycleBusy || this.liveState.mode !== "background") {
      return { status: this.liveState.mode === "login" ? "login_in_progress" : "busy_or_stopped" };
    }
    this.scanBusy = true;
    try {
      const settings = this.store.getSettings();
      const cdp = await this.ensureCdp();
      const dom = await cdp.evaluate(scanGeminiPageInDom, {
        allowLabels: settings.allowLabels,
        cancelLabels: settings.cancelLabels
      });
      if (!dom) return { status: "empty_dom" };

      this.liveState.currentUrl = dom.url;
      this.liveState.pageTitle = dom.title;
      this.liveState.authStatus = dom.authStatus;
      this.liveState.sessions = dom.sessions || [];
      this.liveState.pending = dom.pending || null;
      this.liveState.lastScanAt = new Date().toISOString();
      this.liveState.lastError = null;

      if (dom.authStatus === "login_required") {
        return { authStatus: "login_required", sessionsCount: 0, hasPending: false, action: "login_required" };
      }

      if (dom.sidebarCollapsed) {
        await cdp.evaluate(expandSidebarInDom).catch(() => {});
      }

      if (!settings.enabled && !forceAction) {
        return {
          authStatus: dom.authStatus,
          sessionsCount: dom.sessions.length,
          hasPending: Boolean(dom.pending),
          action: "disabled"
        };
      }

      if (dom.pending && !this.handledFingerprints.has(dom.pending.fingerprint)) {
        const outcome = await this.processPending(dom.pending, settings);
        return {
          authStatus: dom.authStatus,
          sessionsCount: dom.sessions.length,
          hasPending: true,
          outcome
        };
      }

      const flaggedOther = dom.sessions.find((s) => s.hasFlag && !s.isActive);
      if (flaggedOther && Date.now() - this.lastSessionSwitchAt > 3500) {
        this.lastSessionSwitchAt = Date.now();
        const opened = await cdp.evaluate(openSessionByIdInDom, flaggedOther.conversationId);
        if (opened) {
          this.log(`Switched to flagged session: "${flaggedOther.title}" (${flaggedOther.conversationId})`);
          return {
            authStatus: dom.authStatus,
            sessionsCount: dom.sessions.length,
            switchedTo: flaggedOther.conversationId
          };
        }
      }

      // Periodic page reload when idle so newly created conversations / flags appear in sidebar
      const refreshMs = Number(settings.refreshIntervalMs);
      const hasUnhandledPending = Boolean(dom.pending && !this.handledFingerprints.has(dom.pending.fingerprint));
      if (
        !forceAction &&
        refreshMs >= 10000 &&
        dom.authStatus === "logged_in" &&
        !hasUnhandledPending &&
        Date.now() - this.lastSessionSwitchAt > 5000 &&
        Date.now() - this.lastRefreshAt >= refreshMs
      ) {
        this.lastRefreshAt = Date.now();
        this.liveState.lastRefreshAt = new Date(this.lastRefreshAt).toISOString();
        this.log(`Periodic page reload (${refreshMs}ms interval) to refresh latest conversation list...`);
        await cdp.reload(false);
        return {
          authStatus: dom.authStatus,
          sessionsCount: dom.sessions.length,
          hasPending: Boolean(dom.pending),
          action: "reloaded"
        };
      }

      return {
        authStatus: dom.authStatus,
        sessionsCount: dom.sessions.length,
        hasPending: Boolean(dom.pending),
        action: "idle"
      };
    } catch (err) {
      const msg = err.message || String(err);
      if (!/Execution context was destroyed|Cannot find context/i.test(msg)) {
        this.liveState.lastError = msg;
      }
      return { status: "error", error: msg };
    } finally {
      this.scanBusy = false;
    }
  }

  async openSession(conversationId) {
    const cdp = await this.ensureCdp();
    const opened = await cdp.evaluate(openSessionByIdInDom, conversationId);
    if (opened) setTimeout(() => this.scanCycle(false).catch(() => {}), 800);
    return { opened };
  }

  async manualApprove() {
    const settings = this.store.getSettings();
    const cdp = await this.ensureCdp();
    const res = await cdp.evaluate(clickPendingButtonInDom, {
      target: "allow",
      allowLabels: settings.allowLabels,
      cancelLabels: settings.cancelLabels
    });
    if (res?.clicked) {
      this.store.appendAuditLog({
        mode: "manual",
        outcome: "manual_approved",
        sessionTitle: this.liveState.pending?.sessionTitle || this.liveState.pageTitle || "Current Session",
        cardText: (this.liveState.pending?.cardText || "").slice(0, 300)
      });
      setTimeout(() => this.scanCycle(false).catch(() => {}), 500);
    }
    return res;
  }

  async manualCancel() {
    const settings = this.store.getSettings();
    const cdp = await this.ensureCdp();
    const res = await cdp.evaluate(clickPendingButtonInDom, {
      target: "cancel",
      allowLabels: settings.allowLabels,
      cancelLabels: settings.cancelLabels
    });
    if (res?.clicked) {
      this.store.appendAuditLog({
        mode: "manual",
        outcome: "manual_cancelled",
        sessionTitle: this.liveState.pending?.sessionTitle || this.liveState.pageTitle || "Current Session",
        cardText: (this.liveState.pending?.cardText || "").slice(0, 300)
      });
      setTimeout(() => this.scanCycle(false).catch(() => {}), 500);
    }
    return res;
  }

  async manualSteer(prompt) {
    const settings = this.store.getSettings();
    const cdp = await this.ensureCdp();
    if (settings.cancelBeforeSteer) {
      const cancelRes = await cdp.evaluate(clickPendingButtonInDom, {
        target: "cancel",
        allowLabels: settings.allowLabels,
        cancelLabels: settings.cancelLabels
      });
      if (cancelRes?.clicked) await sleep(400);
    }
    const sent = await cdp.evaluate(sendSteeringPromptInDom, prompt);
    if (sent) {
      this.store.appendAuditLog({
        mode: "manual",
        outcome: "manual_steered",
        sessionTitle: this.liveState.pending?.sessionTitle || this.liveState.pageTitle || "Current Session",
        cardText: prompt.slice(0, 300)
      });
      setTimeout(() => this.scanCycle(false).catch(() => {}), 800);
    }
    return { sent };
  }

  async refreshPage() {
    const cdp = await this.ensureCdp();
    this.lastRefreshAt = Date.now();
    this.liveState.lastRefreshAt = new Date(this.lastRefreshAt).toISOString();
    this.log("Manual page reload requested to refresh conversation list.");
    await cdp.reload(false);
    setTimeout(() => {
      this.scanCycle(false).catch(() => {});
    }, 2500);
    return { reloaded: true, lastRefreshAt: this.liveState.lastRefreshAt };
  }

  async takeScreenshot() {
    const cdp = await this.ensureCdp();
    return await cdp.captureScreenshot();
  }

  async testApi() {
    const settings = this.store.getSettings();
    const sample = {
      sessionTitle: "API Connectivity Test",
      url: "https://gemini.google.com/app/test",
      allowLabel: "允许",
      userMessages: ["请清理一下远程工作目录里的旧临时文件，然后把代码正常 git push 到 main 分支。"],
      cardText: "允许执行命令：rm -rf ./tmp_build && git push origin main",
      recentContext: "正在清理临时构建产物并推送最新提交到 main。"
    };
    return await callSafetyReviewer(sample, settings);
  }
}

module.exports = { NativeBrowserWorker };
