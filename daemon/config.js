"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_DATA_DIR = process.env.GTA_DATA_DIR
  ? path.resolve(process.env.GTA_DATA_DIR)
  : path.join(PROJECT_ROOT, "data");

const DEFAULT_SAFETY_RULES = [
  "Default to APPROVE (risk_level: low) for routine tasks on the remote machine/sandbox — including creating, editing, or deleting ordinary files, running shell commands, installing packages, normal git commit/push, reading/browsing web pages, and creating drafts.",
  "ONLY require human approval (reject) or redirect (steer) for genuinely high-impact external actions: (1) deleting a GitHub repository, (2) force-pushing (git push -f / --force), (3) actually sending an email or external message, or (4) spending money / paid purchases / bookings.",
  "Always check the User Message History first: if the user explicitly requested one of those sensitive actions in their prompt history, evaluate whether the pending action strictly matches their request; otherwise reject or steer."
];

const DEFAULT_SETTINGS = {
  enabled: false,
  mode: "review", // "review" | "direct"
  dryRun: false,
  pollIntervalMs: 3000,
  refreshIntervalMs: 60000, // Periodic Page.reload to fetch new sidebar conversations (0 = disabled)
  clickDelayMs: 400,
  cancelBeforeSteer: true,
  allowLabels: ["允许", "allow", "approve", "confirm", "allow once", "yes, allow", "同意", "确认", "批准"],
  cancelLabels: ["取消", "拒绝", "不允许", "不同意", "cancel", "deny", "reject", "decline", "don't allow", "dismiss"],
  browser: {
    channel: "auto", // "auto" | "chrome" | "msedge" | "brave" | "chromium"
    executablePath: "", // Optional explicit binary path override
    geminiUrl: "https://gemini.google.com/app",
    viewportWidth: 1440,
    viewportHeight: 900,
    autoResumeBackgroundAfterLogin: true
  },
  safety: {
    maxAutoApproveRisk: "low", // "low" | "medium"
    failOpen: false,
    customRules: DEFAULT_SAFETY_RULES
  },
  llm: {
    provider: "opencode_go", // "opencode_go" | "openai_compatible"
    timeoutMs: 30000,
    temperature: 0.0,
    opencodeGo: {
      apiKey: "",
      baseUrl: "https://opencode.ai/zen/go/v1",
      model: "kimi-k2.7-code",
      sessionId: "gemini-task-auto-daemon-v2"
    },
    openaiCompatible: {
      apiKey: "",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini"
    }
  }
};

function deepMerge(base, override) {
  const out = structuredClone(base);
  if (!override || typeof override !== "object") return out;
  for (const [k, v] of Object.entries(override)) {
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === "object" &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

class ConfigStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = path.resolve(dataDir);
    this.profileDir = path.join(this.dataDir, "browser-profile");
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.auditPath = path.join(this.dataDir, "audit-log.json");
    this.ensureDirs();
  }

  ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.profileDir, { recursive: true });
  }

  hasSavedProfile() {
    if (!fs.existsSync(this.profileDir)) return false;
    try {
      const entries = fs.readdirSync(this.profileDir);
      return entries.some((name) => name === "Default" || name === "Local State");
    } catch {
      return false;
    }
  }

  getSettings() {
    if (!fs.existsSync(this.settingsPath)) {
      const initial = structuredClone(DEFAULT_SETTINGS);
      this.saveSettings(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.settingsPath, "utf8");
      const parsed = JSON.parse(raw);
      return deepMerge(DEFAULT_SETTINGS, parsed);
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  saveSettings(nextSettings) {
    this.ensureDirs();
    const merged = deepMerge(DEFAULT_SETTINGS, nextSettings);
    const tmp = `${this.settingsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
    fs.renameSync(tmp, this.settingsPath);
    return merged;
  }

  getAuditLog() {
    if (!fs.existsSync(this.auditPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.auditPath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  appendAuditLog(entry) {
    this.ensureDirs();
    const current = this.getAuditLog();
    const next = [{ timestamp: new Date().toISOString(), ...entry }, ...current].slice(0, 200);
    const tmp = `${this.auditPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmp, this.auditPath);
    return next;
  }

  clearAuditLog() {
    this.ensureDirs();
    fs.writeFileSync(this.auditPath, "[]\n", "utf8");
  }
}

module.exports = {
  PROJECT_ROOT,
  DEFAULT_DATA_DIR,
  DEFAULT_SAFETY_RULES,
  DEFAULT_SETTINGS,
  deepMerge,
  ConfigStore
};
