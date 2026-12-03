"use strict";

/**
 * Browser-side DOM routines evaluated via CDP Runtime.evaluate.
 * Preserves the exact verified Gemini DOM selectors from content.js.
 */

function scanGeminiPageInDom({ allowLabels, cancelLabels }) {
  const SESSION_ITEM_SELECTOR = 'gem-nav-list-item[data-test-id="conversation"]';
  const FLAG_ICON_SELECTOR = 'mat-icon[fonticon="flag"], mat-icon[data-mat-icon-name="flag"]';
  const PRIMARY_ALLOW_BTN_SELECTOR = "gem-button.primary-button button";
  const TURN_SELECTOR = "user-query, model-response";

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

  const href = window.location.href || "";
  const host = window.location.hostname || "";
  const onGoogleAccounts = host.includes("accounts.google.com");

  const signInLink = document.querySelector(
    'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"]'
  );
  const hasComposer = Boolean(
    document.querySelector(
      'rich-textarea div[contenteditable="true"], div[role="textbox"][contenteditable="true"], div.ql-editor[contenteditable="true"]'
    )
  );
  const hasAccountAvatar = Boolean(
    document.querySelector(
      'a[href*="accounts.google.com/SignOutOptions"], img[src*="googleusercontent.com"], button[aria-label*="Google Account" i], button[aria-label*="Google 账号"]'
    )
  );

  const items = document.querySelectorAll(SESSION_ITEM_SELECTOR);
  const sessions = [];
  for (const item of items) {
    const link = item.querySelector('a[mat-list-item], a[href*="/app/"], a[href*="/spark/"]');
    if (!link) continue;
    const conversationId = item.getAttribute("data-conversation-id") || "";
    const linkHref = link.getAttribute("href") || "";
    const titleEl = item.querySelector(".title-text");
    const title = (titleEl?.textContent || link.getAttribute("aria-label") || conversationId || "Untitled").trim();
    const flagIcon = item.querySelector(FLAG_ICON_SELECTOR);
    const hasFlag = Boolean(flagIcon && isVisibleFlag(flagIcon));
    const isActive =
      link.getAttribute("aria-current") === "page" ||
      Boolean(conversationId && window.location.pathname.includes(conversationId.replace(/^c_/, "")));

    sessions.push({
      conversationId,
      title,
      href: linkHref,
      hasFlag,
      isActive
    });
  }

  let authStatus = "checking";
  if (onGoogleAccounts) {
    authStatus = "login_required";
  } else if (host.includes("gemini.google.com")) {
    if (sessions.length > 0 || (hasComposer && hasAccountAvatar)) {
      authStatus = "logged_in";
    } else if (signInLink && isVisibleAndEnabled(signInLink) && !hasAccountAvatar) {
      authStatus = "login_required";
    } else if (hasComposer && !signInLink) {
      authStatus = "logged_in";
    }
  }

  let sidebarCollapsed = false;
  if (authStatus === "logged_in" && sessions.length === 0) {
    const menuBtn = document.querySelector(
      'button[data-test-id="side-nav-menu-button"][aria-expanded="false"], button[aria-label*="Main menu" i][aria-expanded="false"], button[aria-label*="主菜单"][aria-expanded="false"]'
    );
    if (menuBtn && isVisibleAndEnabled(menuBtn)) {
      sidebarCollapsed = true;
    }
  }

  function extractUserQueryText(userQueryEl) {
    const lines = Array.from(userQueryEl.querySelectorAll("p.query-text-line"))
      .map((p) => (p.innerText || p.textContent || "").trim())
      .filter(Boolean);
    if (lines.length > 0) return lines.join("\n");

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
    return body || thinkText;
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
    if (formatted.length > 0) return formatted.join("\n\n").slice(-3500);

    const mainEl = document.querySelector("main") || document.body;
    return (mainEl?.innerText || "").replace(/\s+/g, " ").trim().slice(-2500);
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

  function detectPendingApproval() {
    const allowSet = new Set((allowLabels || ["允许", "allow"]).map(norm));
    const cancelSet = new Set((cancelLabels || ["取消", "拒绝", "cancel", "deny", "reject"]).map(norm));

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

    if (!matchedAllow) {
      for (const btn of document.querySelectorAll('gem-button button, button[mat-button], [role="button"]')) {
        if (!isVisibleAndEnabled(btn)) continue;
        const label = norm(btn.innerText || btn.textContent || btn.getAttribute("aria-label"));
        if (!allowSet.has(label)) continue;
        if (findSiblingCancel(btn, cancelSet)) {
          matchedAllow = btn;
          break;
        }
      }
    }

    if (!matchedAllow) return null;

    const cancelBtn = findSiblingCancel(matchedAllow, cancelSet);
    const cardContainer = findCardContainer(matchedAllow);
    const activeSess = sessions.find((s) => s.isActive);
    const allowLabel = (matchedAllow.innerText || matchedAllow.textContent || "允许").trim();
    const cancelLabel = cancelBtn ? (cancelBtn.innerText || cancelBtn.textContent || "取消").trim() : "";
    const cardText = (cardContainer?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2000);
    const userMessages = extractUserMessages();
    const recentContext = extractRecentAssistantContext();
    const fingerprint = hashStr(`${href}|${allowLabel}|${cardText}`);

    return {
      fingerprint,
      conversationId: activeSess?.conversationId || "",
      sessionTitle: activeSess?.title || document.title || "Current Session",
      url: href,
      allowLabel,
      cancelLabel,
      cardText,
      userMessages,
      recentContext
    };
  }

  const pending = authStatus === "logged_in" ? detectPendingApproval() : null;

  return {
    url: href,
    title: document.title || "",
    authStatus,
    sidebarCollapsed,
    sessions,
    pending
  };
}

function expandSidebarInDom() {
  const menuBtn = document.querySelector(
    'button[data-test-id="side-nav-menu-button"][aria-expanded="false"], button[aria-label*="Main menu" i][aria-expanded="false"], button[aria-label*="主菜单"][aria-expanded="false"]'
  );
  if (!menuBtn) return false;
  menuBtn.click();
  return true;
}

function openSessionByIdInDom(conversationId) {
  const SESSION_ITEM_SELECTOR = 'gem-nav-list-item[data-test-id="conversation"]';
  const item = document.querySelector(
    `${SESSION_ITEM_SELECTOR}[data-conversation-id="${CSS.escape(conversationId)}"]`
  );
  if (!item) return false;
  const link = item.querySelector('a[mat-list-item], a[href*="/app/"], a[href*="/spark/"]');
  if (!link) return false;
  link.scrollIntoView({ block: "nearest", behavior: "instant" });
  link.click();
  return true;
}

function clickPendingButtonInDom({ target, allowLabels, cancelLabels }) {
  const PRIMARY_ALLOW_BTN_SELECTOR = "gem-button.primary-button button";

  function norm(text) {
    return (text || "").replace(/\s+/g, " ").trim().toLowerCase();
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

  const allowSet = new Set((allowLabels || ["允许", "allow"]).map(norm));
  const cancelSet = new Set((cancelLabels || ["取消", "拒绝", "cancel", "deny", "reject"]).map(norm));

  let matchedAllow = null;
  for (const btn of document.querySelectorAll(PRIMARY_ALLOW_BTN_SELECTOR)) {
    if (!isVisibleAndEnabled(btn)) continue;
    const label = norm(btn.querySelector(".gds-body-m")?.textContent || btn.innerText || btn.textContent);
    if (allowSet.has(label)) {
      matchedAllow = btn;
      break;
    }
  }
  if (!matchedAllow) {
    for (const btn of document.querySelectorAll('gem-button button, button[mat-button], [role="button"]')) {
      if (!isVisibleAndEnabled(btn)) continue;
      const label = norm(btn.innerText || btn.textContent || btn.getAttribute("aria-label"));
      if (!allowSet.has(label)) continue;
      if (findSiblingCancel(btn, cancelSet)) {
        matchedAllow = btn;
        break;
      }
    }
  }

  if (!matchedAllow) return { clicked: false, reason: "allow_button_not_found" };

  if (target === "cancel") {
    const cancelBtn = findSiblingCancel(matchedAllow, cancelSet);
    if (!cancelBtn || !isVisibleAndEnabled(cancelBtn)) {
      return { clicked: false, reason: "cancel_button_not_found" };
    }
    cancelBtn.click();
    return { clicked: true, label: (cancelBtn.innerText || cancelBtn.textContent || "").trim() };
  }

  matchedAllow.click();
  return { clicked: true, label: (matchedAllow.innerText || matchedAllow.textContent || "").trim() };
}

async function sendSteeringPromptInDom(prompt) {
  function isVisibleAndEnabled(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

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
    Array.from(document.querySelectorAll("button")).find((b) =>
      /send|发送/i.test(b.getAttribute("aria-label") || "")
    );

  if (sendBtn && isVisibleAndEnabled(sendBtn)) {
    sendBtn.click();
    return true;
  }

  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  return true;
}

module.exports = {
  scanGeminiPageInDom,
  expandSidebarInDom,
  openSessionByIdInDom,
  clickPendingButtonInDom,
  sendSteeringPromptInDom
};
