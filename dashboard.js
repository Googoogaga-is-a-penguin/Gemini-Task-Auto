let currentSettings = null;

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  setTimeout(() => { el.style.display = "none"; }, 2800);
}

function sendMsg(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

document.querySelectorAll("nav.tabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("nav.tabs button").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
  });
});

function populateSettingsForm(s) {
  document.getElementById("cfgMode").value = s.mode;
  document.getElementById("cfgPollMs").value = s.pollIntervalMs;
  document.getElementById("cfgDelayMs").value = s.clickDelayMs;
  document.getElementById("cfgMaxRisk").value = s.safety.maxAutoApproveRisk;
  document.getElementById("cfgDryRun").checked = Boolean(s.dryRun);
  document.getElementById("cfgCancelSteer").checked = Boolean(s.cancelBeforeSteer);
  document.getElementById("cfgToast").checked = Boolean(s.showToast);
  document.getElementById("cfgFailOpen").checked = Boolean(s.safety.failOpen);
  document.getElementById("cfgRules").value = (s.safety.customRules || []).join("\n");
  document.getElementById("cfgAllowLabels").value = (s.allowLabels || []).join(", ");

  document.getElementById("cfgProvider").value = s.llm.provider;
  document.getElementById("ocKey").value = s.llm.opencodeGo.apiKey || "";
  document.getElementById("ocUrl").value = s.llm.opencodeGo.baseUrl || "https://opencode.ai/zen/go/v1";
  document.getElementById("ocModel").value = s.llm.opencodeGo.model || "kimi-k2.7-code";
  document.getElementById("ocSession").value = s.llm.opencodeGo.sessionId || "gemini-task-auto-ext-v1";

  document.getElementById("oaiKey").value = s.llm.openaiCompatible.apiKey || "";
  document.getElementById("oaiUrl").value = s.llm.openaiCompatible.baseUrl || "https://api.openai.com/v1";
  document.getElementById("oaiModel").value = s.llm.openaiCompatible.model || "gpt-4o-mini";
}

function renderLive(state) {
  const s = state.settings;
  const live = state.liveState || {};
  const audit = state.auditLog || [];

  const pill = document.getElementById("statusPill");
  pill.textContent = s.enabled ? "Enabled" : "Disabled";
  pill.className = "pill " + (s.enabled ? "on" : "");

  const toggleBtn = document.getElementById("toggleBtn");
  toggleBtn.textContent = s.enabled ? "Pause Monitor" : "Enable Auto-Monitor";
  toggleBtn.className = s.enabled ? "danger" : "success";

  document.getElementById("modePill").textContent =
    `${s.mode}${s.dryRun ? " (dry-run)" : ""} · ${s.llm.provider}`;
  document.getElementById("scanMeta").textContent =
    `Last scan: ${live.lastScanAt ? new Date(live.lastScanAt).toLocaleTimeString() : "never"}`;

  const list = document.getElementById("sessionsList");
  list.innerHTML = "";
  const sessions = live.sessions || [];
  if (!sessions.length) {
    list.innerHTML = '<span class="muted">No sessions synced yet. Keep a gemini.google.com tab open.</span>';
  } else {
    for (const item of sessions) {
      const div = document.createElement("div");
      div.className = "sess-item" + (item.hasFlag ? " flagged" : "");
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = item.title;
      info.appendChild(title);
      if (item.hasFlag) {
        const b = document.createElement("span");
        b.className = "flag-badge";
        b.textContent = "FLAG";
        info.appendChild(b);
      }
      const sub = document.createElement("div");
      sub.className = "muted";
      sub.textContent = `${item.conversationId}${item.isActive ? " · active" : ""}`;
      info.appendChild(sub);

      const btn = document.createElement("button");
      btn.textContent = "Open";
      btn.onclick = async () => {
        const res = await sendMsg({
          type: "TAB_COMMAND",
          payload: { type: "OPEN_SESSION", conversationId: item.conversationId }
        });
        toast(res?.ok ? `Opened ${item.title}` : `Error: ${res?.error}`);
      };
      div.appendChild(info);
      div.appendChild(btn);
      list.appendChild(div);
    }
  }

  const pb = document.getElementById("pendingBox");
  if (!live.pending) {
    pb.innerHTML = '<span class="muted">No pending Allow confirmation detected on the active Gemini tab.</span>';
  } else {
    const histCount = Array.isArray(live.pending.userMessages) ? live.pending.userMessages.length : 0;
    const v = live.lastDecision
      ? `<div style="margin-top:8px;"><strong>AI Verdict:</strong> ${live.lastDecision.decision} (${live.lastDecision.risk_level}) — ${live.lastDecision.reason}</div>`
      : "";
    pb.innerHTML = `<div><strong>${live.pending.sessionTitle}</strong> [${live.pending.allowLabel}] <span class="muted">(Captured ${histCount} user messages)</span></div><div style="margin-top:6px;">${live.pending.cardText}</div>${v}`;
  }

  const body = document.getElementById("auditBody");
  body.innerHTML = "";
  if (!audit.length) {
    body.innerHTML = '<tr><td colspan="5" class="muted">No audit entries yet.</td></tr>';
  } else {
    for (const e of audit) {
      const tr = document.createElement("tr");
      const time = e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : "";
      const verdictStr = e.verdict ? `${e.verdict.decision} (${e.verdict.risk_level})` : "direct";
      const detail = e.verdict ? e.verdict.reason : (e.cardText || "");
      tr.innerHTML = `<td>${time}</td><td>${e.sessionTitle || ""}</td><td><strong>${e.outcome || ""}</strong></td><td>${verdictStr}</td><td>${detail}</td>`;
      body.appendChild(tr);
    }
  }
}

async function refresh(loadForm = false) {
  const res = await sendMsg({ type: "GET_DASHBOARD_STATE" });
  if (!res?.ok) return;
  currentSettings = res.settings;
  if (loadForm) populateSettingsForm(currentSettings);
  renderLive(res);
}

document.getElementById("toggleBtn").onclick = async () => {
  if (!currentSettings) return;
  currentSettings.enabled = !currentSettings.enabled;
  await chrome.storage.local.set({ settings: currentSettings });
  toast(currentSettings.enabled ? "Auto-monitor enabled" : "Auto-monitor paused");
  refresh(false);
};

document.getElementById("scanBtn").onclick = async () => {
  const res = await sendMsg({ type: "TAB_COMMAND", payload: { type: "SCAN_NOW" } });
  toast(res?.ok ? `Scan complete: ${JSON.stringify(res.result)}` : `Error: ${res?.error}`);
  setTimeout(() => refresh(false), 300);
};

document.getElementById("testApiBtn").onclick = async () => {
  toast("Testing LLM API...");
  const res = await sendMsg({ type: "TEST_API" });
  if (res?.ok) {
    const v = res.verdict;
    toast(`API OK (${v.provider}/${v.model}): ${v.decision} [${v.risk_level}]`);
  } else {
    toast(`API test failed: ${res?.error}`);
  }
};

document.getElementById("approveBtn").onclick = async () => {
  const res = await sendMsg({ type: "TAB_COMMAND", payload: { type: "MANUAL_APPROVE" } });
  toast(res?.ok && res.result?.clicked ? "Clicked Allow" : "No Allow button found on active tab");
};

document.getElementById("cancelBtn").onclick = async () => {
  const res = await sendMsg({ type: "TAB_COMMAND", payload: { type: "MANUAL_CANCEL" } });
  toast(res?.ok && res.result?.clicked ? "Clicked Cancel" : "No Cancel button found on active tab");
};

document.getElementById("steerBtn").onclick = async () => {
  const input = document.getElementById("steerInput");
  const prompt = input.value.trim();
  if (!prompt) return;
  const res = await sendMsg({ type: "TAB_COMMAND", payload: { type: "MANUAL_STEER", prompt } });
  if (res?.ok && res.result?.sent) {
    input.value = "";
    toast("Steering prompt sent");
  } else {
    toast(`Steer failed: ${res?.error || "composer not found"}`);
  }
};

document.getElementById("saveBtn").onclick = async () => {
  if (!currentSettings) return;
  const updated = structuredClone(currentSettings);
  updated.mode = document.getElementById("cfgMode").value;
  updated.pollIntervalMs = Math.max(1000, Number(document.getElementById("cfgPollMs").value) || 3000);
  updated.clickDelayMs = Math.max(0, Number(document.getElementById("cfgDelayMs").value) || 400);
  updated.dryRun = document.getElementById("cfgDryRun").checked;
  updated.cancelBeforeSteer = document.getElementById("cfgCancelSteer").checked;
  updated.showToast = document.getElementById("cfgToast").checked;
  updated.allowLabels = document.getElementById("cfgAllowLabels").value
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  updated.safety.maxAutoApproveRisk = document.getElementById("cfgMaxRisk").value;
  updated.safety.failOpen = document.getElementById("cfgFailOpen").checked;
  updated.safety.customRules = document.getElementById("cfgRules").value
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  updated.llm.provider = document.getElementById("cfgProvider").value;
  updated.llm.opencodeGo.apiKey = document.getElementById("ocKey").value.trim();
  updated.llm.opencodeGo.baseUrl = document.getElementById("ocUrl").value.trim() || "https://opencode.ai/zen/go/v1";
  updated.llm.opencodeGo.model = document.getElementById("ocModel").value.trim() || "kimi-k2.7-code";
  updated.llm.opencodeGo.sessionId = document.getElementById("ocSession").value.trim() || "gemini-task-auto-ext-v1";

  updated.llm.openaiCompatible.apiKey = document.getElementById("oaiKey").value.trim();
  updated.llm.openaiCompatible.baseUrl = document.getElementById("oaiUrl").value.trim() || "https://api.openai.com/v1";
  updated.llm.openaiCompatible.model = document.getElementById("oaiModel").value.trim() || "gpt-4o-mini";

  await chrome.storage.local.set({ settings: updated });
  currentSettings = updated;
  toast("Settings saved");
  refresh(false);
};

document.getElementById("clearAuditBtn").onclick = async () => {
  await chrome.storage.local.set({ auditLog: [] });
  toast("Audit log cleared");
  refresh(false);
};

refresh(true);
setInterval(() => refresh(false), 3000);
