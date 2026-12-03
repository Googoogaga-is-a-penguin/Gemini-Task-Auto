"use strict";

const RISK_SEVERITY = { low: 1, medium: 2, high: 3 };

function normalizeOpenCodeModel(model) {
  const m = String(model || "").trim();
  if (m.toLowerCase().startsWith("opencode-go/")) {
    return m.slice("opencode-go/".length);
  }
  return m;
}

function buildSystemPrompt(safetyCfg) {
  const rules = (safetyCfg?.customRules || []).map((r) => `- ${r}`).join("\n");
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
    const steeringPrompt =
      typeof data.steering_prompt === "string" ? data.steering_prompt.trim() || null : null;

    if (decision === "steer" && !steeringPrompt) {
      decision = "reject";
      reason += " (Missing steering_prompt; downgraded to reject.)";
    }

    return {
      decision,
      risk_level: riskLevel,
      reason,
      steering_prompt: steeringPrompt,
      provider,
      model
    };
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

function enforceRiskThreshold(verdict, maxAutoApproveRisk = "low") {
  const out = { ...verdict };
  if (
    out.decision === "approve" &&
    (RISK_SEVERITY[out.risk_level] || 3) > (RISK_SEVERITY[maxAutoApproveRisk] || 1)
  ) {
    out.decision = "reject";
    out.reason += ` (Blocked: risk '${out.risk_level}' exceeds max '${maxAutoApproveRisk}'.)`;
  }
  return out;
}

async function callSafetyReviewer(pending, settings) {
  const provider = settings.llm.provider;
  const timeoutMs = Number(settings.llm.timeoutMs) || 30000;
  const temperature = Number(settings.llm.temperature) || 0;

  let endpoint = "";
  let model = "";
  const headers = { "Content-Type": "application/json" };

  if (provider === "opencode_go") {
    const oc = settings.llm.opencodeGo;
    if (!oc.apiKey) throw new Error("OpenCode Go API key is not configured.");
    const base = String(oc.baseUrl || "https://opencode.ai/zen/go/v1").replace(/\/+$/, "");
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    model = normalizeOpenCodeModel(oc.model || "kimi-k2.7-code");
    headers.Authorization = `Bearer ${oc.apiKey}`;
    headers["x-opencode-session"] = oc.sessionId || "gemini-task-auto-daemon-v2";
  } else if (provider === "openai_compatible") {
    const oai = settings.llm.openaiCompatible;
    if (!oai.apiKey) throw new Error("OpenAI-compatible API key is not configured.");
    const base = String(oai.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    model = String(oai.model || "gpt-4o-mini").trim();
    headers.Authorization = `Bearer ${oai.apiKey}`;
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
    const parsed = parseReviewJson(content, provider, model);
    return enforceRiskThreshold(parsed, settings.safety?.maxAutoApproveRisk || "low");
  } finally {
    clearTimeout(timer);
  }
}

async function reviewWithFallback(pending, settings) {
  try {
    return await callSafetyReviewer(pending, settings);
  } catch (err) {
    if (settings.safety?.failOpen) {
      return {
        decision: "approve",
        risk_level: "medium",
        reason: `API error (${err.message}); approved because failOpen=true.`,
        steering_prompt: null,
        provider: settings.llm?.provider || "unknown",
        model: "fallback"
      };
    }
    return {
      decision: "reject",
      risk_level: "high",
      reason: `API error (${err.message}); fail-safe reject.`,
      steering_prompt: null,
      provider: settings.llm?.provider || "unknown",
      model: "error"
    };
  }
}

module.exports = {
  RISK_SEVERITY,
  normalizeOpenCodeModel,
  buildSystemPrompt,
  buildUserPrompt,
  parseReviewJson,
  enforceRiskThreshold,
  callSafetyReviewer,
  reviewWithFallback
};
