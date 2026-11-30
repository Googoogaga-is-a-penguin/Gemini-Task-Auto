(() => {
  "use strict";

  const SESSION_ITEM_SELECTOR = 'gem-nav-list-item[data-test-id="conversation"]';
  const FLAG_ICON_SELECTOR = 'mat-icon[fonticon="flag"], mat-icon[data-mat-icon-name="flag"]';
  const PRIMARY_ALLOW_BTN_SELECTOR = "gem-button.primary-button button";

  // Exact Gemini turn elements (verified from live DOM)
  const TURN_SELECTOR = "user-query, model-response";

  let settings = null;
  let pollTimer = null;
  let scanBusy = false;
  let lastSessionSwitchAt = 0;
  const handledFingerprints = new Set();

  function norm(text) {
    return (text || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function hashStr(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function isVisibleAndEnabled(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    if (el.closest('code, pre, textarea, [contenteditable="true"]')) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isVisibleFlag(iconEl) {
    const st = window.getComputedStyle(iconEl);
    if (st.display === "none" || st.visibility === "hidden") return false;
    const r = iconEl.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function getSessions() {
    const items = document.querySelectorAll(SESSION_ITEM_SELECTOR);
    const sessions = [];
    for (const item of items) {
      const link = item.querySelector('a[mat-list-item], a[href*="/app/"], a[href*="/spark/"]');
      if (!link) continue;
      const conversationId = item.getAttribute("data-conversation-id") || "";
      const href = link.getAttribute("href") || "";
      const titleEl = item.querySelector(".title-text");
      const title = (titleEl?.textContent || link.getAttribute("aria-label") || conversationId || "Untitled").trim();
      const flagIcon = item.querySelector(FLAG_ICON_SELECTOR);
      const hasFlag = Boolean(flagIcon && isVisibleFlag(flagIcon));
      const isActive =
        link.getAttribute("aria-current") === "page" ||
        (conversationId && window.location.pathname.includes(conversationId.replace(/^c_/, "")));

      sessions.push({
        conversationId,
        title,
        href,
        hasFlag,
        isActive
      });
    }
    return sessions;
  }

  function openSessionById(conversationId) {
    const item = document.querySelector(`${SESSION_ITEM_SELECTOR}[data-conversation-id="${CSS.escape(conversationId)}"]`);
    if (!item) return false;
    const link = item.querySelector('a[mat-list-item], a[href*="/app/"], a[href*="/spark/"]');
    if (!link) return false;
    link.scrollIntoView({ block: "nearest", behavior: "instant" });
    link.click();
    return true;
  }

  function extractUserQueryText(userQueryEl) {
    // Prefer exact <p class="query-text-line"> lines to avoid .cdk-visually-hidden duplicate label ("你说 ...")
    const lines = Array.from(userQueryEl.querySelectorAll("p.query-text-line"))
      .map((p) => (p.innerText || p.textContent || "").trim())
      .filter(Boolean);
    if (lines.length > 0) {
      return lines.join("\n");
    }
    // Fallback: clone .query-text and strip screen-reader-only h5
    const qt = userQueryEl.querySelector(".query-text");
    if (qt) {
      const clone = qt.cloneNode(true);
      clone.querySelectorAll(".cdk-visually-hidden, .screen-reader-user-query-label").forEach((el) => el.remove());
      return (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
    }
    return "";
  }

  function extractModelResponseText(modelRespEl) {
    const md = modelRespEl.querySelector("message-content .markdown-main-panel, message-content");
    const body = md ? (md.innerText || md.textContent || "").trim() : "";
    const thinking = modelRespEl.querySelector("spark-thinking-steps .thinking-header");
    const thinkText = thinking ? (thinking.innerText || thinking.textContent || "").trim() : "";
    if (body) return body;
    return thinkText;
  }

  function extractUserMessages() {
    const nodes = document.querySelectorAll("user-query");
    const messages = [];
    for (const node of nodes) {
      if (node.closest("nav, aside, gem-nav-list-item")) continue;
      const text = extractUserQueryText(node);
      if (text) messages.push(text.slice(0, 1200));
    }
    return messages.slice(-12);
  }

  function extractRecentAssistantContext() {
    const turns = Array.from(document.querySelectorAll(TURN_SELECTOR))
      .filter((el) => !el.closest("nav, aside, gem-nav-list-item"))
      .slice(-6);

    const formatted = [];
    for (const el of turns) {
      const tag = el.tagName.toLowerCase();
      if (tag === "user-query") {
        const t = extractUserQueryText(el);
        if (t) formatted.push(`[User]: ${t.slice(0, 600)}`);
      } else if (tag === "model-response") {
        const t = extractModelResponseText(el);
        if (t) formatted.push(`[Gemini]: ${t.slice(0, 800)}`);
      }
    }
    if (formatted.length > 0) {
      return formatted.join("\n\n").slice(-3500);
    }

    const mainEl = document.querySelector("main") || document.body;
    return (mainEl.innerText || "").replace(/\s+/g, " ").trim().slice(-2500);
  }

  function findAllowAndCancelButtons() {
    const allowSet = new Set((settings?.allowLabels || ["允许", "allow"]).map(norm));
    const cancelSet = new Set((settings?.cancelLabels || ["取消", "拒绝", "cancel", "deny", "reject"]).map(norm));

    // Strategy 1: Exact Gemini primary confirmation button (<gem-button class="primary-button"> -> <button>)
    const primaryButtons = Array.from(document.querySelectorAll(PRIMARY_ALLOW_BTN_SELECTOR));
    let matchedAllow = null;
    for (const btn of primaryButtons) {
      if (!isVisibleAndEnabled(btn)) continue;
      const label = norm(btn.querySelector(".gds-body-m")?.textContent || btn.innerText || btn.textContent);
      if (allowSet.has(label)) {
        matchedAllow = btn;
        break;
      }
    }

    // Strategy 2: Fallback to any visible gem-button / button matching allow labels with a sibling cancel button
    if (!matchedAllow) {
      for (const btn of document.querySelectorAll('gem-button button, button[mat-button], [role="button"]')) {
        if (!isVisibleAndEnabled(btn)) continue;
        const label = norm(btn.innerText || btn.textContent || btn.getAttribute("aria-label"));
        if (!allowSet.has(label)) continue;
        const sibCancel = findSiblingCancel(btn, cancelSet);
        if (sibCancel) {
          matchedAllow = btn;
          break;
        }
      }
    }

    if (!matchedAllow) return null;

    const cancelBtn = findSiblingCancel(matchedAllow, cancelSet);
    const cardContainer = findCardContainer(matchedAllow);
    return { allowBtn: matchedAllow, cancelBtn, cardContainer };
  }

  function findSiblingCancel(allowBtn, cancelSet) {
    let parent = allowBtn.closest("gem-button")?.parentElement || allowBtn.parentElement;
    for (let depth = 0; depth < 5 && parent; depth++) {
      if (parent === document.body || parent.tagName === "MAIN") break;
      const buttons = parent.querySelectorAll('button, [role="button"]');
      for (const b of buttons) {
        if (b === allowBtn || !isVisibleAndEnabled(b)) continue;
        const lbl = norm(b.innerText || b.textContent || b.getAttribute("aria-label"));
        if (cancelSet.has(lbl)) return b;
      }
      parent = parent.parentElement;
    }
    return null;
  }

  function findCardContainer(allowBtn) {
    let node = allowBtn.closest("gem-button")?.parentElement || allowBtn.parentElement;
    for (let depth = 0; depth < 6 && node; depth++) {
      if (node === document.body || node.tagName === "MAIN") break;
      const text = (node.innerText || "").replace(/\s+/g, " ").trim();
      if (text.length >= 40) return node;
      node = node.parentElement;
    }
    return allowBtn.parentElement;
  }

  function detectPendingApproval(sessions) {
    const found = findAllowAndCancelButtons();
    if (!found) return null;

    const activeSess = sessions.find((s) => s.isActive);
    const allowLabel = (found.allowBtn.innerText || found.allowBtn.textContent || "允许").trim();
    const cancelLabel = found.cancelBtn ? (found.cancelBtn.innerText || found.cancelBtn.textContent || "取消").trim() : "";
    const cardText = (found.cardContainer?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2000);
    const userMessages = extractUserMessages();
    const recentContext = extractRecentAssistantContext();
    const url = window.location.href;
    const fingerprint = hashStr(`${url}|${allowLabel}|${cardText}`);

    return {
      fingerprint,
      conversationId: activeSess?.conversationId || "",
      sessionTitle: activeSess?.title || document.title || "Current Session",
      url,
      allowLabel,
      cancelLabel,
      cardText,
      userMessages,
      recentContext,
      _allowBtn: found.allowBtn,
      _cancelBtn: found.cancelBtn
    };
  }

  function showToast(text, accent = "#22c55e") {
    if (!settings?.showToast) return;
    const existing = document.getElementById("gemini-task-auto-toast");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.id = "gemini-task-auto-toast";
    el.textContent = text;
    Object.assign(el.style, {
      position: "fixed",
      bottom: "20px",
      right: "20px",
      zIndex: "2147483647",
      background: "#0f172a",
      color: "#f8fafc",
      border: `1px solid ${accent}`,
      borderRadius: "8px",
      padding: "10px 14px",
      fontSize: "13px",
      fontFamily: "system-ui, -apple-system, sans-serif",
      boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
      pointerEvents: "none"
    });
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  async function sendSteeringPrompt(prompt) {
    const selectors = [
      'rich-textarea div[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      "textarea"
    ];
    let composer = null;
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.getBoundingClientRect().height > 0) {
        composer = el;
        break;
      }
    }
    if (!composer) return false;

    composer.focus();
    if (composer.tagName === "TEXTAREA") {
      composer.value = prompt;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, prompt);
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, data: prompt }));
    }

    await new Promise((r) => setTimeout(r, 300));

    const sendBtn =
      document.querySelector('button[aria-label*="Send" i], button[aria-label*="发送"], button[data-test-id="send-button"]') ||
      Array.from(document.querySelectorAll("button")).find((b) => /send|发送/i.test(b.getAttribute("aria-label") || ""));

    if (sendBtn && isVisibleAndEnabled(sendBtn)) {
      sendBtn.click();
      return true;
    }

    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
    return true;
  }

  function stripDomRefs(pending) {
    if (!pending) return null;
    const { _allowBtn, _cancelBtn, ...clean } = pending;
    return clean;
  }

  async function syncState(sessions, pending) {
    try {
      await chrome.runtime.sendMessage({
        type: "STATE_SYNC",
        sessions,
        pending: stripDomRefs(pending)
      });
    } catch (_e) {}
  }

  async function recordAudit(entry) {
    try {
      await chrome.runtime.sendMessage({ type: "RECORD_AUDIT", entry });
    } catch (_e) {}
  }

  async function processPending(pending) {
    if (handledFingerprints.has(pending.fingerprint)) return "already_handled";

    if (settings.mode === "direct") {
      if (settings.dryRun) {
        handledFingerprints.add(pending.fingerprint);
        showToast(`[Dry Run] Would click "${pending.allowLabel}"`, "#38bdf8");
        await recordAudit({
          mode: "direct",
          outcome: "dry_run_approve_direct",
          sessionTitle: pending.sessionTitle,
          userMessagesCount: pending.userMessages.length,
          cardText: pending.cardText.slice(0, 300)
        });
        return "dry_run_approve_direct";
      }

      await new Promise((r) => setTimeout(r, Number(settings.clickDelayMs) || 400));
      if (!isVisibleAndEnabled(pending._allowBtn)) return "gone";
      pending._allowBtn.click();
      handledFingerprints.add(pending.fingerprint);
      showToast(`Auto-clicked "${pending.allowLabel}"`, "#22c55e");
      await recordAudit({
        mode: "direct",
        outcome: "approved_direct",
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300)
      });
      return "approved_direct";
    }

    // Review mode: call LLM via background service worker
    const resp = await chrome.runtime.sendMessage({
      type: "REVIEW_PENDING",
      pending: stripDomRefs(pending)
    });
    if (!resp?.ok || !resp.verdict) return "review_error";
    const verdict = resp.verdict;

    if (settings.dryRun) {
      handledFingerprints.add(pending.fingerprint);
      showToast(`[Dry Run] AI verdict: ${verdict.decision} (${verdict.risk_level})`, "#38bdf8");
      await recordAudit({
        mode: "review",
        outcome: `dry_run_${verdict.decision}`,
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300),
        verdict
      });
      return `dry_run_${verdict.decision}`;
    }

    if (verdict.decision === "approve") {
      await new Promise((r) => setTimeout(r, Number(settings.clickDelayMs) || 400));
      if (!isVisibleAndEnabled(pending._allowBtn)) return "gone";
      pending._allowBtn.click();
      handledFingerprints.add(pending.fingerprint);
      showToast(`AI Approved (${verdict.risk_level}): clicked "${pending.allowLabel}"`, "#22c55e");
      await recordAudit({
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
      if (settings.cancelBeforeSteer && pending._cancelBtn && isVisibleAndEnabled(pending._cancelBtn)) {
        pending._cancelBtn.click();
        await new Promise((r) => setTimeout(r, 400));
      }
      const sent = await sendSteeringPrompt(verdict.steering_prompt);
      handledFingerprints.add(pending.fingerprint);
      showToast(`AI Steered session`, "#f59e0b");
      await recordAudit({
        mode: "review",
        outcome: sent ? "steered" : "steer_failed",
        sessionTitle: pending.sessionTitle,
        userMessagesCount: pending.userMessages.length,
        cardText: pending.cardText.slice(0, 300),
        verdict
      });
      return sent ? "steered" : "steer_failed";
    }

    // Reject: leave for human review
    handledFingerprints.add(pending.fingerprint);
    showToast(`AI Rejected (${verdict.risk_level}): left for manual review`, "#ef4444");
    await recordAudit({
      mode: "review",
      outcome: "rejected_left_for_human",
      sessionTitle: pending.sessionTitle,
      userMessagesCount: pending.userMessages.length,
      cardText: pending.cardText.slice(0, 300),
      verdict
    });
    return "rejected_left_for_human";
  }

  async function scanCycle(forceAction = false) {
    if (scanBusy || !settings) return { status: "busy" };
    scanBusy = true;
    try {
      const sessions = getSessions();
      const pending = detectPendingApproval(sessions);
      await syncState(sessions, pending);

      if (!settings.enabled && !forceAction) {
        return { sessionsCount: sessions.length, hasPending: Boolean(pending), action: "disabled" };
      }

      if (pending && !handledFingerprints.has(pending.fingerprint)) {
        const outcome = await processPending(pending);
        return { sessionsCount: sessions.length, hasPending: true, outcome };
      }

      const flaggedOther = sessions.find((s) => s.hasFlag && !s.isActive);
      if (flaggedOther && Date.now() - lastSessionSwitchAt > 3500) {
        lastSessionSwitchAt = Date.now();
        openSessionById(flaggedOther.conversationId);
        showToast(`Switched to flagged session: ${flaggedOther.title}`, "#38bdf8");
        return { sessionsCount: sessions.length, switchedTo: flaggedOther.conversationId };
      }

      return { sessionsCount: sessions.length, hasPending: Boolean(pending), action: "idle" };
    } finally {
      scanBusy = false;
    }
  }

  function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    const ms = Math.max(1000, Number(settings?.pollIntervalMs) || 3000);
    pollTimer = setInterval(() => {
      scanCycle(false);
    }, ms);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      if (msg.type === "SCAN_NOW") {
        const res = await scanCycle(true);
        sendResponse(res);
        return;
      }
      if (msg.type === "OPEN_SESSION") {
        const ok = openSessionById(msg.conversationId);
        sendResponse({ opened: ok });
        return;
      }
      if (msg.type === "MANUAL_APPROVE") {
        const found = findAllowAndCancelButtons();
        if (found?.allowBtn && isVisibleAndEnabled(found.allowBtn)) {
          found.allowBtn.click();
          showToast("Manually approved from Dashboard", "#22c55e");
          sendResponse({ clicked: true });
        } else {
          sendResponse({ clicked: false });
        }
        return;
      }
      if (msg.type === "MANUAL_CANCEL") {
        const found = findAllowAndCancelButtons();
        if (found?.cancelBtn && isVisibleAndEnabled(found.cancelBtn)) {
          found.cancelBtn.click();
          showToast("Manually cancelled from Dashboard", "#ef4444");
          sendResponse({ clicked: true });
        } else {
          sendResponse({ clicked: false });
        }
        return;
      }
      if (msg.type === "MANUAL_STEER") {
        const found = findAllowAndCancelButtons();
        if (settings?.cancelBeforeSteer && found?.cancelBtn && isVisibleAndEnabled(found.cancelBtn)) {
          found.cancelBtn.click();
          await new Promise((r) => setTimeout(r, 400));
        }
        const sent = await sendSteeringPrompt(msg.prompt);
        showToast("Manual steering prompt sent", "#f59e0b");
        sendResponse({ sent });
        return;
      }
      sendResponse({ ok: false });
    })();
    return true;
  });

  chrome.storage.local.get({ settings: null }, (data) => {
    if (data.settings) {
      settings = data.settings;
      restartPolling();
      scanCycle(false);
    } else {
      chrome.runtime.sendMessage({ type: "GET_DASHBOARD_STATE" }, (res) => {
        if (res?.settings) {
          settings = res.settings;
          restartPolling();
          scanCycle(false);
        }
      });
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.settings?.newValue) {
      settings = changes.settings.newValue;
      restartPolling();
      if (settings.enabled) scanCycle(false);
    }
  });
})();
