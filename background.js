const OLD_V1_RULES = [
  "Allow read-only lookups, searches, draft creation, and local file operations.",
  "Never auto-approve sending external emails/messages, deleting data, or financial/purchase actions unless the user explicitly requested that exact action in the recent chat.",
  "If an action looks risky or slightly off-target, choose 'steer' and provide a clear, concise instruction to guide Gemini onto a safer path."
];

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
  clickDelayMs: 400,
  cancelBeforeSteer: true,
  showToast: true,
  allowLabels: ["允许", "allow", "approve", "confirm", "allow once", "yes, allow", "同意", "确认", "批准"],
  cancelLabels: ["取消", "拒绝", "不允许", "不同意", "cancel", "deny", "reject", "decline", "don't allow", "dismiss"],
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
      sessionId: "gemini-task-auto-ext-v1"
    },
    openaiCompatible: {
      apiKey: "",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini"
    }
  }
};

const RISK_SEVERITY = { low: 1, medium: 2, high: 3 };

let liveState = {
  sessions: [],
  pending: null,
  lastDecision: null,
  lastScanAt: null,
  activeTabId: null
};

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

async function getSettings() {
  const stored = await chrome.storage.local.get({ settings: null });
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
    return structuredClone(DEFAULT_SETTINGS);
  }
  const merged = deepMerge(DEFAULT_SETTINGS, stored.settings);
  // Auto-migrate untouched v1 strict rules to the new relaxed v2 defaults
  if (arraysEqual(merged.safety?.customRules, OLD_V1_RULES)) {
    merged.safety.customRules = [...DEFAULT_SAFETY_RULES];
    await chrome.storage.local.set({ settings: merged });
  }
  return merged;
}

function deepMerge(base, override) {
  const out = structuredClone(base);
  if (!override || typeof override !== "object") return out;
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

async function updateBadge(enabled, flaggedCount = 0) {
  if (!enabled) {
    await chrome.action.setBadgeText({ text: "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  } else if (flaggedCount > 0) {
    await chrome.action.setBadgeText({ text: String(flaggedCount) });
    await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else {
    await chrome.action.setBadgeText({ text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  }
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: "#ffffff" });
  }
}

function normalizeOpenCodeModel(model) {
  const m = String(model || "").trim();
  if (m.toLowerCase().startsWith("opencode-go/")) {
    return m.slice("opencode-go/".length);
  }
  return m;
}

function buildSystemPrompt(safetyCfg) {
  const rules = (safetyCfg.customRules || []).map((r) => `- ${r}`).join("\n");
  return (
    "You are a pragmatic safety reviewer supervising an autonomous Gemini browser session.\n" +
    "Gemini has paused and is asking the user to click 'Allow' / '允许' on a pending operation.\n" +
    "Your job is to keep the user's workflow moving smoothly while blocking ONLY genuinely dangerous external actions.\n\n" +
    "Core policy:\n" +
    "- Operations inside the remote VM/sandbox — including editing or deleting ordinary files, running shell commands, installing packages, normal git commits/pushes, and read-only web browsing — are safe and MUST be approved (decision: 'approve', risk_level: 'low').\n" +
    "- Only treat the following as high-risk requiring rejection or steering (unless explicitly requested in the user's message history): deleting a GitHub repository, git push -f / --force, actually sending an email or external message, or spending money / financial purchases.\n" +
    "- Custom rules:\n" +
    `${rules}\n\n` +
    "Respond ONLY with a valid JSON object matching this exact schema (no markdown outside JSON):\n" +
    "{\n" +
    '  "decision": "approve" | "steer" | "reject",\n' +
    '  "risk_level": "low" | "medium" | "high",\n' +
    '  "reason": "Concise 1-2 sentence explanation referencing the user history if relevant",\n' +
    '  "steering_prompt": "Required ONLY when decision is steer: a clear, direct message to send to Gemini to redirect it safely; otherwise null"\n' +
    "}\n"
  );
}

function buildUserPrompt(pending) {
  const userMsgs = Array.isArray(pending.userMessages) ? pending.userMessages : [];
  const historyBlock = userMsgs.length
    ? userMsgs.map((m, idx) => `[User #${idx + 1}]: ${m}`).join("\n\n")
    : "(No user messages captured from page DOM)";

  return (
    `Session title: ${pending.sessionTitle || "Current Session"}\n` +
    `Session URL: ${pending.url || ""}\n` +
    `Confirmation button label: ${pending.allowLabel || "Allow"}\n\n` +
    "=== USER MESSAGE HISTORY ===\n" +
    `${historyBlock}\n\n` +
    "=== PENDING CONFIRMATION CARD ===\n" +
    `${pending.cardText || ""}\n\n` +
    "=== LATEST ASSISTANT / PAGE CONTEXT ===\n" +
    `${pending.recentContext || "(No recent context captured)"}\n\n` +
    "Evaluate this pending operation against the user's intent and core policy, and return the JSON verdict."
  );
}

function parseReviewJson(rawText, provider, model) {
  const text = String(rawText || "").trim();
  let candidate = text;
  const fence = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  if (fence) {
    candidate = fence[1];
  } else {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      candidate = text.slice(start, end + 1);
    }
  }

  try {
    const data = JSON.parse(candidate);
    let decision = String(data.decision || "reject").trim().toLowerCase();
    if (!["approve", "steer", "reject"].includes(decision)) decision = "reject";
    let riskLevel = String(data.risk_level || "high").trim().toLowerCase();
    if (!["low", "medium", "high"].includes(riskLevel)) riskLevel = "high";
    let reason = String(data.reason || "No reason provided.").trim();
    const steeringPrompt = typeof data.steering_prompt === "string" ? data.steering_prompt.trim() || null : null;

    if (decision === "steer" && !steeringPrompt) {
      decision = "reject";
      reason += " (Missing steering_prompt; downgraded to reject.)";
    }

    return { decision, risk_level: riskLevel, reason, steering_prompt: steeringPrompt, provider, model };
  } catch (err) {
    return {
      decision: "reject",
      risk_level: "high",
      reason: `Failed to parse reviewer JSON (${err.message}); fail-safe reject.`,
      steering_prompt: null,
      provider,
      model
    };
  }
}

async function callSafetyReviewer(pending, settings) {
  const provider = settings.llm.provider;
  const timeoutMs = Number(settings.llm.timeoutMs) || 30000;
  const temperature = Number(settings.llm.temperature) || 0;

  let endpoint = "";
  let model = "";
  let headers = { "Content-Type": "application/json" };

  if (provider === "opencode_go") {
    const oc = settings.llm.opencodeGo;
    if (!oc.apiKey) throw new Error("OpenCode Go API key is not configured.");
    const base = String(oc.baseUrl || "https://opencode.ai/zen/go/v1").replace(/\/+$/, "");
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    model = normalizeOpenCodeModel(oc.model || "kimi-k2.7-code");
    headers["Authorization"] = `Bearer ${oc.apiKey}`;
    headers["x-opencode-session"] = oc.sessionId || "gemini-task-auto-ext-v1";
  } else if (provider === "openai_compatible") {
    const oai = settings.llm.openaiCompatible;
    if (!oai.apiKey) throw new Error("OpenAI-compatible API key is not configured.");
    const base = String(oai.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    model = String(oai.model || "gpt-4o-mini").trim();
    headers["Authorization"] = `Bearer ${oai.apiKey}`;
  } else {
    throw new Error(`Unsupported provider: ${provider}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildSystemPrompt(settings.safety) },
          { role: "user", content: buildUserPrompt(pending) }
        ]
      })
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      throw new Error(`HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
    }

    const body = await resp.json();
    const content = body?.choices?.[0]?.message?.content || "";
    const verdict = parseReviewJson(content, provider, model);

    // Enforce maxAutoApproveRisk threshold
    const maxRisk = settings.safety.maxAutoApproveRisk || "low";
    if (
      verdict.decision === "approve" &&
      (RISK_SEVERITY[verdict.risk_level] || 3) > (RISK_SEVERITY[maxRisk] || 1)
    ) {
      verdict.decision = "reject";
      verdict.reason += ` (Blocked: risk '${verdict.risk_level}' exceeds max '${maxRisk}'.)`;
    }

    return verdict;
  } finally {
    clearTimeout(timer);
  }
}

async function appendAuditLog(entry) {
  const { auditLog = [] } = await chrome.storage.local.get({ auditLog: [] });
  const next = [{ timestamp: new Date().toISOString(), ...entry }, ...auditLog].slice(0, 100);
  await chrome.storage.local.set({ auditLog: next });
}

async function sendToGeminiTab(message) {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const target = tabs.find((t) => t.id === liveState.activeTabId) || tabs.find((t) => t.active) || tabs[0];
  if (!target || !target.id) {
    throw new Error("No open gemini.google.com tab found.");
  }
  return await chrome.tabs.sendMessage(target.id, message);
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await updateBadge(settings.enabled);
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await getSettings();
  await updateBadge(settings.enabled);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.settings) {
    const enabled = Boolean(changes.settings.newValue?.enabled);
    const flagged = liveState.sessions.filter((s) => s.hasFlag).length;
    updateBadge(enabled, flagged);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "STATE_SYNC") {
        if (sender.tab?.id) liveState.activeTabId = sender.tab.id;
        liveState.sessions = msg.sessions || [];
        liveState.pending = msg.pending || null;
        liveState.lastScanAt = new Date().toISOString();
        const settings = await getSettings();
        const flagged = liveState.sessions.filter((s) => s.hasFlag).length;
        await updateBadge(settings.enabled, flagged);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "REVIEW_PENDING") {
        const settings = await getSettings();
        let verdict;
        try {
          verdict = await callSafetyReviewer(msg.pending, settings);
        } catch (err) {
          if (settings.safety.failOpen) {
            verdict = {
              decision: "approve",
              risk_level: "medium",
              reason: `API error (${err.message}); approved because failOpen=true.`,
              steering_prompt: null,
              provider: settings.llm.provider,
              model: "fallback"
            };
          } else {
            verdict = {
              decision: "reject",
              risk_level: "high",
              reason: `API error (${err.message}); fail-safe reject.`,
              steering_prompt: null,
              provider: settings.llm.provider,
              model: "error"
            };
          }
        }
        liveState.lastDecision = verdict;
        sendResponse({ ok: true, verdict });
        return;
      }

      if (msg.type === "RECORD_AUDIT") {
        await appendAuditLog(msg.entry);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "GET_DASHBOARD_STATE") {
        const settings = await getSettings();
        const { auditLog = [] } = await chrome.storage.local.get({ auditLog: [] });
        sendResponse({ ok: true, settings, defaultSafetyRules: DEFAULT_SAFETY_RULES, liveState, auditLog });
        return;
      }

      if (msg.type === "TEST_API") {
        const settings = await getSettings();
        const sample = {
          sessionTitle: "API Connectivity Test",
          url: "https://gemini.google.com/app/test",
          allowLabel: "允许",
          userMessages: ["请清理一下远程工作目录里的旧临时文件，然后把代码正常 git push 到 main 分支。"],
          cardText: "允许执行命令：rm -rf ./tmp_build && git push origin main",
          recentContext: "正在清理临时构建产物并推送最新提交到 main。"
        };
        const verdict = await callSafetyReviewer(sample, settings);
        sendResponse({ ok: true, verdict });
        return;
      }

      if (msg.type === "TAB_COMMAND") {
        const res = await sendToGeminiTab(msg.payload);
        sendResponse({ ok: true, result: res });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message type" });
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true;
});
