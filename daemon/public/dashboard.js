let currentSettings = null;

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.style.display = "none";
  }, 3000);
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  return await resp.json();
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
  document.getElementById("cfgRefreshMs").value = s.refreshIntervalMs ?? 60000;
  document.getElementById("cfgDelayMs").value = s.clickDelayMs;
  document.getElementById("cfgMaxRisk").value = s.safety.maxAutoApproveRisk;
  document.getElementById("cfgDryRun").checked = Boolean(s.dryRun);
  document.getElementById("cfgCancelSteer").checked = Boolean(s.cancelBeforeSteer);
  document.getElementById("cfgFailOpen").checked = Boolean(s.safety.failOpen);
  document.getElementById("cfgRules").value = (s.safety.customRules || []).join("\n");
  document.getElementById("cfgAllowLabels").value = (s.allowLabels || []).join(", ");

  document.getElementById("cfgChannel").value = s.browser?.channel || "auto";
  document.getElementById("cfgExecPath").value = s.browser?.executablePath || "";
  document.getElementById("cfgGeminiUrl").value = s.browser?.geminiUrl || "https://gemini.google.com/app";
  document.getElementById("cfgAutoResume").checked = Boolean(s.browser?.autoResumeBackgroundAfterLogin ?? true);

  document.getElementById("cfgProvider").value = s.llm.provider;
  document.getElementById("ocKey").value = s.llm.opencodeGo.apiKey || "";
  document.getElementById("ocUrl").value = s.llm.opencodeGo.baseUrl || "https://opencode.ai/zen/go/v1";
  document.getElementById("ocModel").value = s.llm.opencodeGo.model || "kimi-k2.7-code";
  document.getElementById("ocSession").value = s.llm.opencodeGo.sessionId || "gemini-task-auto-daemon-v2";

  document.getElementById("oaiKey").value = s.llm.openaiCompatible.apiKey || "";
  document.getElementById("oaiUrl").value = s.llm.openaiCompatible.baseUrl || "https://api.openai.com/v1";
  document.getElementById("oaiModel").value = s.llm.openaiCompatible.model || "gpt-4o-mini";
}

function renderLive(state) {
  const s = state.settings;
  const live = state.liveState || {};
  const audit = state.auditLog || [];

  const pill = document.getElementById("statusPill");
  pill.textContent = s.enabled ? "Auto: ON" : "Auto: OFF";
  pill.className = "pill " + (s.enabled ? "on" : "");

  const bPill = document.getElementById("browserPill");
  if (live.browserState === "background_running") {
    bPill.textContent = "Browser: Hidden (后台运行)";
    bPill.className = "pill info";
  } else if (live.browserState === "login_window") {
    bPill.textContent = "Browser: Clean Login (纯净登录窗)";
    bPill.className = "pill warn";
  } else if (live.browserState === "switching" || live.browserState === "starting") {
    bPill.textContent = `Browser: ${live.browserState}...`;
    bPill.className = "pill warn";
  } else if (live.browserState === "error") {
    bPill.textContent = "Browser: Error";
    bPill.className = "pill err";
  } else {
    bPill.textContent = "Browser: Stopped";
    bPill.className = "pill";
  }

  const aPill = document.getElementById("authPill");
  const banner = document.getElementById("loginBanner");
  if (live.authStatus === "logged_in") {
    aPill.textContent = "Auth: Logged In";
    aPill.className = "pill on";
    banner.classList.add("hidden");
  } else if (live.authStatus === "login_required") {
    aPill.textContent = "Auth: Login Required";
    aPill.className = "pill err";
    banner.classList.remove("hidden");
  } else if (live.authStatus === "login_in_progress") {
    aPill.textContent = "Auth: Waiting Login...";
    aPill.className = "pill warn";
    banner.classList.add("hidden");
  } else {
    aPill.textContent = `Auth: ${live.authStatus || "checking"}`;
    aPill.className = "pill";
    banner.classList.add("hidden");
  }

  const toggleBtn = document.getElementById("toggleBtn");
  toggleBtn.textContent = s.enabled ? "Pause Monitor" : "Enable Auto-Monitor";
  toggleBtn.className = s.enabled ? "danger" : "success";

  document.getElementById("modePill").textContent =
    `${s.mode}${s.dryRun ? " (dry-run)" : ""} · ${s.llm.provider}`;

  document.getElementById("browserMeta").textContent =
    `State: ${live.browserState || "stopped"} · Credentials: ${live.hasSavedProfile ? "persisted" : "not saved yet"} · ` +
    `URL: ${live.currentUrl || "-"}`;

  const errBox = document.getElementById("errorBox");
  if (live.lastError) {
    errBox.textContent = `Error: ${live.lastError}`;
    errBox.classList.remove("hidden");
  } else {
    errBox.classList.add("hidden");
  }

  const lastScanStr = live.lastScanAt ? new Date(live.lastScanAt).toLocaleTimeString() : "never";
  const lastRefreshStr = live.lastRefreshAt ? new Date(live.lastRefreshAt).toLocaleTimeString() : "never";
  document.getElementById("scanMeta").textContent =
    `Last scan: ${lastScanStr} · Last page reload: ${lastRefreshStr}`;

  const list = document.getElementById("sessionsList");
  list.innerHTML = "";
  const sessions = live.sessions || [];
  if (!sessions.length) {
    let emptyMsg = "No sessions synced yet. Background browser is loading Gemini...";
    if (live.browserState === "login_window") {
      emptyMsg = "纯净原生登录窗口已打开（无任何调试/自动化标记）。完成 Google 登录后关闭窗口，或点击“隐藏到后台运行”即可开始后台工作。";
    } else if (live.authStatus === "login_required") {
      emptyMsg = "检测到需要登录，请点击上方“打开纯净登录窗口 (无检测)”完成一次登录。";
    }
    list.innerHTML = `<span class="muted">${escapeHtml(emptyMsg)}</span>`;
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
        const res = await api("/api/session/open", {
          method: "POST",
          body: JSON.stringify({ conversationId: item.conversationId })
        });
        toast(res?.ok && res.result?.opened ? `Opened ${item.title}` : `Error: ${res?.error || "failed"}`);
      };
      div.appendChild(info);
      div.appendChild(btn);
      list.appendChild(div);
    }
  }

  const pb = document.getElementById("pendingBox");
  if (!live.pending) {
    pb.innerHTML = '<span class="muted">No pending Allow confirmation detected in the background browser.</span>';
  } else {
    const histCount = Array.isArray(live.pending.userMessages) ? live.pending.userMessages.length : 0;
    const v = live.lastDecision
      ? `<div style="margin-top:8px;"><strong>AI Verdict:</strong> ${escapeHtml(live.lastDecision.decision)} (${escapeHtml(live.lastDecision.risk_level)}) — ${escapeHtml(live.lastDecision.reason)}</div>`
      : "";
    pb.innerHTML =
      `<div><strong>${escapeHtml(live.pending.sessionTitle)}</strong> [${escapeHtml(live.pending.allowLabel)}] ` +
      `<span class="muted">(Captured ${histCount} user messages)</span></div>` +
      `<div style="margin-top:6px;">${escapeHtml(live.pending.cardText)}</div>${v}`;
  }

  const body = document.getElementById("auditBody");
  body.innerHTML = "";
  if (!audit.length) {
    body.innerHTML = '<tr><td colspan="5" class="muted">No audit entries yet.</td></tr>';
  } else {
    for (const e of audit) {
      const tr = document.createElement("tr");
      const time = e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : "";
      const verdictStr = e.verdict ? `${e.verdict.decision} (${e.verdict.risk_level})` : (e.mode || "direct");
      const detail = e.verdict ? e.verdict.reason : (e.cardText || "");
      tr.innerHTML =
        `<td>${escapeHtml(time)}</td>` +
        `<td>${escapeHtml(e.sessionTitle || "")}</td>` +
        `<td><strong>${escapeHtml(e.outcome || "")}</strong></td>` +
        `<td>${escapeHtml(verdictStr)}</td>` +
        `<td>${escapeHtml(detail)}</td>`;
      body.appendChild(tr);
    }
  }
}

async function refresh(loadForm = false) {
  try {
    const res = await api("/api/state");
    if (!res?.ok) return;
    currentSettings = res.settings;
    if (loadForm) populateSettingsForm(currentSettings);
    renderLive(res);
  } catch {}
}

async function openCleanLogin() {
  toast("正在启动 100% 纯净的原生登录窗口（无 Playwright / 无 CDP）...");
  const res = await api("/api/browser/login", { method: "POST" });
  toast(res?.ok ? "纯净登录窗口已打开，登录完成后关闭窗口即可自动转入后台运行" : `启动失败: ${res?.error}`);
  refresh(false);
}

async function switchToBackground() {
  toast("正在持久化凭证并切入后台无头运行...");
  const res = await api("/api/browser/background", { method: "POST" });
  toast(res?.ok ? "已切入后台隐藏运行" : `切换失败: ${res?.error}`);
  refresh(false);
}

document.getElementById("loginBrowserBtn").onclick = openCleanLogin;
document.getElementById("bannerLoginBtn").onclick = openCleanLogin;
document.getElementById("bgBrowserBtn").onclick = switchToBackground;

document.getElementById("refreshBrowserBtn").onclick = async () => {
  toast("正在刷新后台 Gemini 页面以同步最新对话列表...");
  const res = await api("/api/browser/refresh", { method: "POST" });
  toast(res?.ok ? "已触发页面刷新，稍后自动同步对话列表" : `刷新失败: ${res?.error}`);
  setTimeout(() => refresh(false), 2600);
};

document.getElementById("restartBrowserBtn").onclick = async () => {
  toast("正在重启后台浏览器...");
  const res = await api("/api/browser/restart", { method: "POST" });
  toast(res?.ok ? "浏览器已重启" : `重启失败: ${res?.error}`);
  refresh(false);
};

document.getElementById("snapshotBtn").onclick = () => {
  const wrap = document.getElementById("snapshotWrap");
  const img = document.getElementById("snapshotImg");
  img.src = `/api/browser/screenshot?t=${Date.now()}`;
  wrap.classList.remove("hidden");
  toast("已刷新后台浏览器画面快照");
};

document.getElementById("closeSnapshotBtn").onclick = () => {
  document.getElementById("snapshotWrap").classList.add("hidden");
};

document.getElementById("toggleBtn").onclick = async () => {
  const res = await api("/api/toggle", { method: "POST", body: "{}" });
  if (res?.ok) {
    toast(res.enabled ? "Auto-monitor enabled" : "Auto-monitor paused");
    refresh(false);
  }
};

document.getElementById("scanBtn").onclick = async () => {
  const res = await api("/api/scan", { method: "POST" });
  toast(res?.ok ? `Scan complete: ${JSON.stringify(res.result)}` : `Error: ${res?.error}`);
  refresh(false);
};

document.getElementById("testApiBtn").onclick = async () => {
  toast("Testing LLM API...");
  const res = await api("/api/test-api", { method: "POST" });
  if (res?.ok) {
    const v = res.verdict;
    toast(`API OK (${v.provider}/${v.model}): ${v.decision} [${v.risk_level}]`);
  } else {
    toast(`API test failed: ${res?.error}`);
  }
};

document.getElementById("approveBtn").onclick = async () => {
  const res = await api("/api/manual/approve", { method: "POST" });
  toast(res?.ok && res.result?.clicked ? "Clicked Allow" : "No Allow button found");
  refresh(false);
};

document.getElementById("cancelBtn").onclick = async () => {
  const res = await api("/api/manual/cancel", { method: "POST" });
  toast(res?.ok && res.result?.clicked ? "Clicked Cancel" : "No Cancel button found");
  refresh(false);
};

document.getElementById("steerBtn").onclick = async () => {
  const input = document.getElementById("steerInput");
  const prompt = input.value.trim();
  if (!prompt) return;
  const res = await api("/api/manual/steer", {
    method: "POST",
    body: JSON.stringify({ prompt })
  });
  if (res?.ok && res.result?.sent) {
    input.value = "";
    toast("Steering prompt sent");
  } else {
    toast(`Steer failed: ${res?.error || "composer not found"}`);
  }
  refresh(false);
};

document.getElementById("saveBtn").onclick = async () => {
  if (!currentSettings) return;
  const updated = structuredClone(currentSettings);
  updated.mode = document.getElementById("cfgMode").value;
  updated.pollIntervalMs = Math.max(1000, Number(document.getElementById("cfgPollMs").value) || 3000);
  const rawRefresh = Number(document.getElementById("cfgRefreshMs").value);
  updated.refreshIntervalMs = Number.isFinite(rawRefresh) && rawRefresh > 0 ? Math.max(10000, rawRefresh) : 0;
  updated.clickDelayMs = Math.max(0, Number(document.getElementById("cfgDelayMs").value) || 400);
  updated.dryRun = document.getElementById("cfgDryRun").checked;
  updated.cancelBeforeSteer = document.getElementById("cfgCancelSteer").checked;
  updated.allowLabels = document.getElementById("cfgAllowLabels").value
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  updated.browser = {
    ...(updated.browser || {}),
    channel: document.getElementById("cfgChannel").value,
    executablePath: document.getElementById("cfgExecPath").value.trim(),
    geminiUrl: document.getElementById("cfgGeminiUrl").value.trim() || "https://gemini.google.com/app",
    autoResumeBackgroundAfterLogin: document.getElementById("cfgAutoResume").checked
  };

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
  updated.llm.opencodeGo.sessionId = document.getElementById("ocSession").value.trim() || "gemini-task-auto-daemon-v2";

  updated.llm.openaiCompatible.apiKey = document.getElementById("oaiKey").value.trim();
  updated.llm.openaiCompatible.baseUrl = document.getElementById("oaiUrl").value.trim() || "https://api.openai.com/v1";
  updated.llm.openaiCompatible.model = document.getElementById("oaiModel").value.trim() || "gpt-4o-mini";

  const res = await api("/api/settings", {
    method: "POST",
    body: JSON.stringify(updated)
  });
  if (res?.ok) {
    currentSettings = res.settings;
    toast("Settings saved");
    refresh(false);
  } else {
    toast(`Save failed: ${res?.error}`);
  }
};

document.getElementById("clearAuditBtn").onclick = async () => {
  await api("/api/audit/clear", { method: "POST" });
  toast("Audit log cleared");
  refresh(false);
};

refresh(true);
setInterval(() => refresh(false), 3000);
