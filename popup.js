const enabledToggle = document.getElementById("enabledToggle");
const statusBar = document.getElementById("statusBar");
const subInfo = document.getElementById("subInfo");
const modeSelect = document.getElementById("modeSelect");
const sessCount = document.getElementById("sessCount");
const flagCount = document.getElementById("flagCount");
const auditCount = document.getElementById("auditCount");
const scanNowBtn = document.getElementById("scanNowBtn");
const openDashBtn = document.getElementById("openDashBtn");

let currentSettings = null;

function render(state) {
  currentSettings = state.settings;
  const enabled = Boolean(currentSettings.enabled);
  enabledToggle.checked = enabled;
  modeSelect.value = currentSettings.mode || "review";
  subInfo.textContent = `${currentSettings.mode} · ${currentSettings.llm.provider}`;
  statusBar.className = "status " + (enabled ? "on" : "off");
  statusBar.textContent = enabled
    ? `Active — monitoring flagged Gemini tasks`
    : "Disabled — manual approval active";

  const sessions = state.liveState?.sessions || [];
  sessCount.textContent = String(sessions.length);
  flagCount.textContent = String(sessions.filter((s) => s.hasFlag).length);
  auditCount.textContent = String((state.auditLog || []).length);
}

function refresh() {
  chrome.runtime.sendMessage({ type: "GET_DASHBOARD_STATE" }, (res) => {
    if (res?.ok) render(res);
  });
}

enabledToggle.addEventListener("change", async () => {
  if (!currentSettings) return;
  currentSettings.enabled = enabledToggle.checked;
  await chrome.storage.local.set({ settings: currentSettings });
  refresh();
});

modeSelect.addEventListener("change", async () => {
  if (!currentSettings) return;
  currentSettings.mode = modeSelect.value;
  await chrome.storage.local.set({ settings: currentSettings });
  refresh();
});

scanNowBtn.addEventListener("click", () => {
  scanNowBtn.textContent = "Scanning...";
  chrome.runtime.sendMessage({ type: "TAB_COMMAND", payload: { type: "SCAN_NOW" } }, () => {
    scanNowBtn.textContent = "Scan Now";
    setTimeout(refresh, 400);
  });
});

openDashBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

refresh();
