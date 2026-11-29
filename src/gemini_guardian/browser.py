from __future__ import annotations

import asyncio
import hashlib
import logging
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, List, Optional

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.async_api import Browser, BrowserContext, Page, Playwright

from gemini_guardian.config import BrowserConfig, SelectorsConfig
from gemini_guardian.models import PendingApproval, SessionInfo

logger = logging.getLogger(__name__)

LIST_SESSIONS_JS = r"""
(cfg) => {
  const results = [];
  const seen = new Set();
  const attentionRegex = /(allow|approve|confirm|action required|needs approval|waiting|pending|input needed|允许|确认|等待|需要确认|待批准)/i;
  const sidebarSelectors = (cfg && cfg.sidebar_items && cfg.sidebar_items.length)
    ? cfg.sidebar_items
    : ['nav a[href*="/app/"]', 'nav a[href*="/spark/"]', 'a[href*="/app/"]', 'a[href*="/spark/"]'];
  const badgeSelector = (cfg && cfg.attention_badges && cfg.attention_badges.length)
    ? cfg.attention_badges.join(', ')
    : '[class*="badge"], [class*="dot"], [class*="indicator"]';

  const candidates = [];
  for (const sel of sidebarSelectors) {
    try {
      for (const el of document.querySelectorAll(sel)) candidates.push(el);
    } catch (_e) {}
  }

  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.left > 440) continue;

    const href = el.getAttribute('href') || '';
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text && !href) continue;

    let sessionId = '';
    const m = href.match(/\/(?:app|spark)\/([a-zA-Z0-9_-]+)/);
    if (m) {
      sessionId = m[1];
    } else if (el.getAttribute('data-conversation-id')) {
      sessionId = el.getAttribute('data-conversation-id');
    } else {
      sessionId = 'idx-' + results.length + '-' + text.slice(0, 32).replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    if (seen.has(sessionId)) continue;
    seen.add(sessionId);

    const ariaLabel = el.getAttribute('aria-label') || '';
    const combined = `${text} ${ariaLabel}`;
    let hasBadgeEl = false;
    try {
      hasBadgeEl = Boolean(el.querySelector(badgeSelector));
    } catch (_e) {}

    const needsAttention = attentionRegex.test(combined) || hasBadgeEl;
    const isActive =
      el.getAttribute('aria-current') === 'page' ||
      (href && window.location.pathname.includes(href)) ||
      /selected|active/i.test(el.className || '');

    el.setAttribute('data-guardian-session-id', sessionId);

    results.push({
      session_id: sessionId,
      title: text.slice(0, 120) || sessionId,
      href,
      index: results.length,
      needs_attention_hint: needsAttention,
      badge_text: hasBadgeEl ? 'badge' : '',
      is_active: isActive,
    });
  }

  return results;
}
"""

DETECT_PENDING_APPROVAL_JS = r"""
(cfg) => {
  const ALLOW_LABELS = new Set(((cfg && cfg.allow_labels) || ['allow', 'approve', 'confirm', '允许', '同意', '确认']).map(s => s.toLowerCase()));
  const CANCEL_LABELS = new Set(((cfg && cfg.cancel_labels) || ['cancel', 'deny', 'reject', '取消', '拒绝']).map(s => s.toLowerCase()));
  const CUSTOM_ALLOW_SELS = (cfg && cfg.allow_buttons) || [];
  const CUSTOM_CANCEL_SELS = (cfg && cfg.cancel_buttons) || [];
  const CLICKABLE_SELECTOR = 'button, [role="button"], input[type="button"], input[type="submit"]';
  const IGNORED_ANCESTOR = 'code, pre, textarea, [contenteditable="true"]';
  const CONFIRM_HINT = /(confirm|approval|permission|consent|action[-_]?card|tool[-_]?call|dialog)/i;

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function labelOf(el) {
    const t = norm(el.innerText || el.textContent);
    return t || norm(el.getAttribute('aria-label') || el.value || '');
  }

  function isVisibleAndEnabled(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest && el.closest(IGNORED_ANCESTOR)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryAllDeep(root, selector, acc = []) {
    if (!root || !root.querySelectorAll) return acc;
    try {
      for (const node of root.querySelectorAll(selector)) acc.push(node);
    } catch (_e) {}
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) queryAllDeep(el.shadowRoot, selector, acc);
    }
    return acc;
  }

  for (const old of queryAllDeep(document, '[data-guardian-btn]')) {
    old.removeAttribute('data-guardian-btn');
  }

  function buildResult(allowBtn, cancelBtn, cardNode) {
    allowBtn.setAttribute('data-guardian-btn', 'allow');
    if (cancelBtn) cancelBtn.setAttribute('data-guardian-btn', 'cancel');
    const mainEl = document.querySelector('main') || document.body;
    return {
      allow_label: (allowBtn.innerText || allowBtn.textContent || allowBtn.getAttribute('aria-label') || 'Allow').trim(),
      cancel_label: cancelBtn ? (cancelBtn.innerText || cancelBtn.textContent || 'Cancel').trim() : '',
      card_text: (cardNode ? cardNode.innerText || '' : '').replace(/\s+/g, ' ').trim().slice(0, 2000),
      recent_context: (mainEl.innerText || '').trim().slice(-3000),
      url: window.location.href,
    };
  }

  // Strategy 1: User-calibrated exact CSS selectors
  for (const sel of CUSTOM_ALLOW_SELS) {
    const matches = queryAllDeep(document, sel).filter(isVisibleAndEnabled);
    if (matches.length) {
      const allowBtn = matches[0];
      let cancelBtn = null;
      for (const csel of CUSTOM_CANCEL_SELS) {
        const cmatches = queryAllDeep(document, csel).filter(isVisibleAndEnabled);
        if (cmatches.length) {
          cancelBtn = cmatches[0];
          break;
        }
      }
      return buildResult(allowBtn, cancelBtn, allowBtn.closest('[role="dialog"], section, article, div') || allowBtn.parentElement);
    }
  }

  // Strategy 2: Label + confirmation context heuristic
  const buttons = queryAllDeep(document, CLICKABLE_SELECTOR);
  for (const btn of buttons) {
    if (!isVisibleAndEnabled(btn)) continue;
    const lbl = labelOf(btn);
    if (!ALLOW_LABELS.has(lbl)) continue;

    let parent = btn.parentElement;
    let cancelBtn = null;
    let container = null;

    for (let depth = 0; depth < 6 && parent; depth++) {
      if (parent === document.body || parent === document.documentElement || parent.tagName === 'MAIN') {
        break;
      }

      const siblings = parent.querySelectorAll(CLICKABLE_SELECTOR);
      for (const sib of siblings) {
        if (sib === btn || !isVisibleAndEnabled(sib)) continue;
        if (CANCEL_LABELS.has(labelOf(sib))) {
          cancelBtn = sib;
          container = parent;
          break;
        }
      }
      if (cancelBtn) break;

      const role = parent.getAttribute('role') || '';
      const hint = `${parent.className || ''} ${parent.id || ''} ${parent.getAttribute('data-test-id') || ''}`;
      if (role === 'dialog' || role === 'alertdialog' || CONFIRM_HINT.test(hint)) {
        container = parent;
      }
      parent = parent.parentElement;
    }

    if (!container) continue;

    let cardNode = container;
    if ((cardNode.innerText || '').trim().length < 40 && cardNode.parentElement && cardNode.parentElement.tagName !== 'MAIN') {
      cardNode = cardNode.parentElement;
    }
    return buildResult(btn, cancelBtn, cardNode);
  }

  return null;
}
"""

INSPECT_DOM_JS = r"""
() => {
  function queryAllDeep(root, selector, acc = []) {
    if (!root || !root.querySelectorAll) return acc;
    try {
      for (const node of root.querySelectorAll(selector)) acc.push(node);
    } catch (_e) {}
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) queryAllDeep(el.shadowRoot, selector, acc);
    }
    return acc;
  }

  function isVis(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  const sidebar = [];
  for (const el of document.querySelectorAll('a, button, [role="button"], [role="listitem"]')) {
    if (!isVis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.left > 420) continue;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const href = el.getAttribute('href') || '';
    if (!text && !href) continue;
    sidebar.push({
      tag: el.tagName.toLowerCase(),
      href,
      text: text.slice(0, 80),
      aria_label: el.getAttribute('aria-label') || '',
      data_test_id: el.getAttribute('data-test-id') || '',
      classes: String(el.className || '').slice(0, 120),
      has_svg_or_badge: Boolean(el.querySelector('svg, mat-icon, [class*="badge"], [class*="dot"]')),
    });
    if (sidebar.length >= 40) break;
  }

  const buttons = [];
  for (const btn of queryAllDeep(document, 'button, [role="button"]')) {
    if (!isVis(btn)) continue;
    const r = btn.getBoundingClientRect();
    if (r.left <= 340 && r.top > 80) continue; // skip left sidebar duplicates
    const p = btn.parentElement;
    const sibTexts = p
      ? Array.from(p.querySelectorAll('button, [role="button"]'))
          .filter(s => s !== btn && isVis(s))
          .map(s => (s.innerText || s.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];
    buttons.push({
      tag: btn.tagName.toLowerCase(),
      text: (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      aria_label: btn.getAttribute('aria-label') || '',
      data_test_id: btn.getAttribute('data-test-id') || '',
      classes: String(btn.className || '').slice(0, 100),
      parent_tag: p ? p.tagName.toLowerCase() : '',
      parent_test_id: p ? (p.getAttribute('data-test-id') || '') : '',
      parent_classes: p ? String(p.className || '').slice(0, 100) : '',
      sibling_buttons: sibTexts,
    });
    if (buttons.length >= 50) break;
  }

  const composers = [];
  for (const el of queryAllDeep(document, '[contenteditable="true"], textarea, [role="textbox"]')) {
    if (!isVis(el)) continue;
    composers.push({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      aria_label: el.getAttribute('aria-label') || '',
      data_test_id: el.getAttribute('data-test-id') || '',
      classes: String(el.className || '').slice(0, 100),
    });
  }

  return {
    url: window.location.href,
    title: document.title,
    sidebar_candidates: sidebar,
    visible_buttons: buttons,
    composer_candidates: composers,
  };
}
"""

CLICK_TAGGED_BUTTON_JS = r"""
(kind) => {
  function queryAllDeep(root, selector, acc = []) {
    if (!root || !root.querySelectorAll) return acc;
    for (const node of root.querySelectorAll(selector)) acc.push(node);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) queryAllDeep(el.shadowRoot, selector, acc);
    }
    return acc;
  }
  const matches = queryAllDeep(document, `[data-guardian-btn="${kind}"]`);
  if (!matches.length) return false;
  const target = matches[0];
  target.scrollIntoView({ block: 'center', behavior: 'instant' });
  target.click();
  return true;
}
"""


class GeminiBrowser:
    """Playwright controller for navigating Gemini sessions, inspecting live DOM, and acting on confirmation prompts."""

    def __init__(
        self,
        cfg: BrowserConfig,
        selectors: Optional[SelectorsConfig] = None,
    ) -> None:
        self.cfg = cfg
        self.selectors = selectors or SelectorsConfig()
        self._playwright: Optional[Playwright] = None
        self._browser: Optional[Browser] = None
        self._context: Optional[BrowserContext] = None
        self._page: Optional[Page] = None

    @property
    def is_connected(self) -> bool:
        return self._page is not None and not self._page.is_closed()

    @property
    def page(self) -> Page:
        if self._page is None:
            raise RuntimeError("Browser is not started. Call start() first.")
        return self._page

    async def start(self) -> None:
        from playwright.async_api import async_playwright

        self._playwright = await async_playwright().start()

        if self.cfg.cdp_url:
            logger.info("Connecting to existing Chrome via CDP: %s", self.cfg.cdp_url)
            self._browser = await self._playwright.chromium.connect_over_cdp(
                self.cfg.cdp_url
            )
            contexts = self._browser.contexts
            self._context = contexts[0] if contexts else await self._browser.new_context()
            pages = self._context.pages
            gemini_page = next(
                (p for p in pages if "gemini.google.com" in (p.url or "")),
                None,
            )
            self._page = gemini_page or (pages[0] if pages else await self._context.new_page())
        else:
            profile_dir = Path(self.cfg.user_data_dir).resolve()
            profile_dir.mkdir(parents=True, exist_ok=True)
            logger.info(
                "Launching persistent Playwright browser (%s) at %s",
                self.cfg.channel,
                profile_dir,
            )
            launch_kwargs: Dict[str, Any] = {
                "user_data_dir": str(profile_dir),
                "headless": self.cfg.headless,
                "viewport": {"width": 1366, "height": 900},
            }
            if self.cfg.channel and self.cfg.channel != "chromium":
                launch_kwargs["channel"] = self.cfg.channel
            self._context = await self._playwright.chromium.launch_persistent_context(
                **launch_kwargs
            )
            pages = self._context.pages
            self._page = pages[0] if pages else await self._context.new_page()

        if "gemini.google.com" not in (self._page.url or ""):
            await self._page.goto(self.cfg.gemini_url, wait_until="domcontentloaded")
            await asyncio.sleep(2.0)

    async def close(self) -> None:
        if self._context and not self.cfg.cdp_url:
            await self._context.close()
        if self._browser:
            await self._browser.close()
        if self._playwright:
            await self._playwright.stop()
        self._page = None
        self._context = None
        self._browser = None
        self._playwright = None

    async def ensure_sidebar_open(self) -> None:
        """Open Gemini's left navigation drawer if it appears collapsed."""
        try:
            menu_btn = self.page.locator(
                'button[aria-label*="Main menu" i], button[aria-label*="主菜单"], button[data-test-id="side-nav-menu-button"]'
            ).first
            if await menu_btn.is_visible(timeout=500):
                expanded = await menu_btn.get_attribute("aria-expanded")
                if expanded == "false":
                    await menu_btn.click()
                    await asyncio.sleep(0.4)
        except Exception:
            pass

    async def inspect_dom(self) -> Dict[str, Any]:
        """Capture a live snapshot of sidebar elements, visible buttons, and composers for selector calibration."""
        await self.ensure_sidebar_open()
        return await self.page.evaluate(INSPECT_DOM_JS)

    async def list_sessions(self) -> List[SessionInfo]:
        """Return sessions visible in the Gemini sidebar."""
        await self.ensure_sidebar_open()
        raw_items: List[Dict[str, Any]] = await self.page.evaluate(
            LIST_SESSIONS_JS, asdict(self.selectors)
        )
        return [SessionInfo(**item) for item in raw_items]

    async def open_session(self, session: SessionInfo) -> bool:
        """Click a session in the sidebar (or navigate to its href) and wait for it to load."""
        selector = f'[data-guardian-session-id="{session.session_id}"]'
        try:
            locator = self.page.locator(selector).first
            if await locator.is_visible(timeout=1500):
                await locator.click()
                await asyncio.sleep(1.2)
                return True
        except Exception as exc:
            logger.debug("Sidebar click failed for %s: %s", session.session_id, exc)

        if session.href:
            target = (
                session.href
                if session.href.startswith("http")
                else f"https://gemini.google.com{session.href}"
            )
            await self.page.goto(target, wait_until="domcontentloaded")
            await asyncio.sleep(1.5)
            return True

        return False

    async def detect_pending_approval(
        self,
        session_id: str = "active",
        session_title: str = "Current Session",
    ) -> Optional[PendingApproval]:
        """Inspect the currently open Gemini session for a pending Allow confirmation card."""
        raw: Optional[Dict[str, Any]] = await self.page.evaluate(
            DETECT_PENDING_APPROVAL_JS, asdict(self.selectors)
        )
        if not raw:
            return None

        digest_source = f"{raw.get('url', '')}|{raw.get('allow_label', '')}|{raw.get('card_text', '')}"
        fingerprint = hashlib.sha256(digest_source.encode("utf-8")).hexdigest()[:16]

        return PendingApproval(
            fingerprint=fingerprint,
            session_id=session_id,
            session_title=session_title,
            url=raw.get("url", self.page.url),
            allow_label=raw.get("allow_label", "Allow"),
            cancel_label=raw.get("cancel_label", ""),
            card_text=raw.get("card_text", ""),
            recent_context=raw.get("recent_context", ""),
        )

    async def click_allow(self, delay_seconds: float = 0.4) -> bool:
        if delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        return bool(await self.page.evaluate(CLICK_TAGGED_BUTTON_JS, "allow"))

    async def click_cancel(self, delay_seconds: float = 0.2) -> bool:
        if delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        return bool(await self.page.evaluate(CLICK_TAGGED_BUTTON_JS, "cancel"))

    async def send_steering_prompt(self, prompt: str) -> bool:
        composer = None
        for sel in self.selectors.composer:
            loc = self.page.locator(sel).last
            try:
                if await loc.is_visible(timeout=800):
                    composer = loc
                    break
            except Exception:
                continue

        if composer is None:
            logger.error("Could not locate Gemini prompt input box to send steering prompt.")
            return False

        await composer.click()
        await composer.fill(prompt)
        await asyncio.sleep(0.3)

        for sel in self.selectors.send_button:
            btn = self.page.locator(sel).last
            try:
                if await btn.is_visible(timeout=500) and await btn.is_enabled():
                    await btn.click()
                    await asyncio.sleep(0.8)
                    return True
            except Exception:
                continue

        await composer.press("Enter")
        await asyncio.sleep(0.8)
        return True
