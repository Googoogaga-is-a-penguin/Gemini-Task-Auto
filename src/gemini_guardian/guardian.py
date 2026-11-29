from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Protocol, Set

from gemini_guardian.config import AppConfig
from gemini_guardian.models import (
    DecisionAction,
    PendingApproval,
    ReviewDecision,
    RiskLevel,
    SessionInfo,
)
from gemini_guardian.providers.base import SafetyReviewer

logger = logging.getLogger(__name__)


class BrowserController(Protocol):
    async def list_sessions(self) -> List[SessionInfo]: ...
    async def open_session(self, session: SessionInfo) -> bool: ...
    async def detect_pending_approval(
        self, session_id: str = "active", session_title: str = "Current Session"
    ) -> Optional[PendingApproval]: ...
    async def click_allow(self, delay_seconds: float = 0.4) -> bool: ...
    async def click_cancel(self, delay_seconds: float = 0.2) -> bool: ...
    async def send_steering_prompt(self, prompt: str) -> bool: ...


class GeminiGuardian:
    """Monitors Gemini sessions and approves, steers, or rejects pending operations."""

    def __init__(
        self,
        config: AppConfig,
        browser: BrowserController,
        reviewer: Optional[SafetyReviewer] = None,
    ) -> None:
        self.config = config
        self.browser = browser
        self.reviewer = reviewer
        self.handled_fingerprints: Set[str] = set()

        # Live runtime state for the local web dashboard
        self.running: bool = False
        self.total_polls: int = 0
        self.last_poll_at: Optional[str] = None
        self.last_error: Optional[str] = None
        self.discovered_sessions: List[SessionInfo] = []
        self.last_pending: Optional[PendingApproval] = None
        self.last_decision: Optional[ReviewDecision] = None
        self._poll_lock = asyncio.Lock()

    def _max_risk(self) -> RiskLevel:
        return RiskLevel(self.config.safety.max_auto_approve_risk)

    def read_audit_log(self, limit: int = 50) -> List[Dict[str, Any]]:
        log_path = Path(self.config.audit_log_path)
        if not log_path.exists():
            return []
        lines = log_path.read_text(encoding="utf-8").splitlines()
        entries: List[Dict[str, Any]] = []
        for line in reversed(lines[-limit:]):
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return entries

    def _write_audit_log(
        self,
        pending: PendingApproval,
        outcome: str,
        decision: Optional[ReviewDecision] = None,
    ) -> None:
        log_path = Path(self.config.audit_log_path)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        record: Dict[str, Any] = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "mode": self.config.mode,
            "dry_run": self.config.dry_run,
            "outcome": outcome,
            "session_id": pending.session_id,
            "session_title": pending.session_title,
            "url": pending.url,
            "fingerprint": pending.fingerprint,
            "allow_label": pending.allow_label,
            "card_text": pending.card_text[:500],
        }
        if decision is not None:
            record["review"] = {
                "decision": decision.decision.value,
                "risk_level": decision.risk_level.value,
                "reason": decision.reason,
                "steering_prompt": decision.steering_prompt,
                "provider": decision.provider,
                "model": decision.model,
            }
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")

    def status_snapshot(self) -> Dict[str, Any]:
        return {
            "running": self.running,
            "mode": self.config.mode,
            "dry_run": self.config.dry_run,
            "provider": self.config.llm.provider,
            "poll_interval_seconds": self.config.poll_interval_seconds,
            "total_polls": self.total_polls,
            "last_poll_at": self.last_poll_at,
            "last_error": self.last_error,
            "sessions_count": len(self.discovered_sessions),
            "handled_count": len(self.handled_fingerprints),
            "has_pending": self.last_pending is not None,
        }

    def pending_snapshot(self) -> Dict[str, Any]:
        decision_dict = None
        if self.last_decision is not None:
            decision_dict = {
                "decision": self.last_decision.decision.value,
                "risk_level": self.last_decision.risk_level.value,
                "reason": self.last_decision.reason,
                "steering_prompt": self.last_decision.steering_prompt,
                "provider": self.last_decision.provider,
                "model": self.last_decision.model,
            }
        return {
            "pending": asdict(self.last_pending) if self.last_pending else None,
            "decision": decision_dict,
        }

    async def manual_approve(self) -> bool:
        clicked = await self.browser.click_allow(0.0)
        if clicked and self.last_pending:
            self.handled_fingerprints.add(self.last_pending.fingerprint)
            self._write_audit_log(self.last_pending, "approved_manual", self.last_decision)
            self.last_pending = None
        return clicked

    async def manual_cancel(self) -> bool:
        clicked = await self.browser.click_cancel(0.0)
        if clicked and self.last_pending:
            self.handled_fingerprints.add(self.last_pending.fingerprint)
            self._write_audit_log(self.last_pending, "cancelled_manual", self.last_decision)
            self.last_pending = None
        return clicked

    async def manual_steer(self, prompt: str) -> bool:
        if self.config.cancel_before_steer:
            await self.browser.click_cancel(0.0)
        sent = await self.browser.send_steering_prompt(prompt)
        if sent and self.last_pending:
            self.handled_fingerprints.add(self.last_pending.fingerprint)
            self._write_audit_log(
                self.last_pending,
                "steered_manual",
                ReviewDecision(
                    decision=DecisionAction.STEER,
                    risk_level=RiskLevel.MEDIUM,
                    reason="Manual steering prompt sent from local web dashboard.",
                    steering_prompt=prompt,
                    provider="manual",
                    model="dashboard",
                ),
            )
            self.last_pending = None
        return sent

    async def handle_pending_approval(self, pending: PendingApproval) -> str:
        """Evaluate and act on a single detected PendingApproval. Returns outcome label."""
        if pending.fingerprint in self.handled_fingerprints:
            return "already_handled"

        self.last_pending = pending
        self.last_decision = None

        logger.info(
            "Detected pending approval in session '%s' [%s]: %s",
            pending.session_title,
            pending.allow_label,
            pending.card_text[:140],
        )

        # Direct mode: auto-click Allow without API review
        if self.config.mode == "direct":
            if self.config.dry_run:
                logger.info("[DRY RUN] Would directly click '%s'", pending.allow_label)
                self.handled_fingerprints.add(pending.fingerprint)
                self._write_audit_log(pending, "dry_run_approve_direct")
                return "dry_run_approve_direct"

            clicked = await self.browser.click_allow(self.config.click_delay_seconds)
            outcome = "approved_direct" if clicked else "click_failed"
            if clicked:
                self.handled_fingerprints.add(pending.fingerprint)
                self.last_pending = None
                logger.info("Approved directly: clicked '%s'", pending.allow_label)
            self._write_audit_log(pending, outcome)
            return outcome

        # Review mode: call LLM API first
        if self.reviewer is None:
            raise RuntimeError("Safety reviewer is required in 'review' mode.")

        try:
            decision = await self.reviewer.review(pending)
        except Exception as exc:
            logger.error("Safety review API call failed: %s", exc)
            if self.config.safety.fail_open:
                logger.warning("fail_open=true: approving despite API error.")
                decision = ReviewDecision(
                    decision=DecisionAction.APPROVE,
                    risk_level=RiskLevel.MEDIUM,
                    reason=f"API error ({exc}); approved because fail_open=true.",
                )
            else:
                decision = ReviewDecision(
                    decision=DecisionAction.REJECT,
                    risk_level=RiskLevel.HIGH,
                    reason=f"API error ({exc}); fail-safe reject.",
                )

        # Enforce max_auto_approve_risk guardrail
        if (
            decision.decision == DecisionAction.APPROVE
            and decision.risk_level.severity > self._max_risk().severity
        ):
            logger.warning(
                "Downgrading 'approve' to 'reject' because risk=%s exceeds max_auto_approve_risk=%s",
                decision.risk_level.value,
                self._max_risk().value,
            )
            decision = ReviewDecision(
                decision=DecisionAction.REJECT,
                risk_level=decision.risk_level,
                reason=f"{decision.reason} (Blocked: risk '{decision.risk_level.value}' exceeds configured max '{self._max_risk().value}'.)",
                steering_prompt=None,
                provider=decision.provider,
                model=decision.model,
                raw_response=decision.raw_response,
            )

        self.last_decision = decision

        if self.config.dry_run:
            outcome = f"dry_run_{decision.decision.value}"
            self.handled_fingerprints.add(pending.fingerprint)
            self._write_audit_log(pending, outcome, decision)
            return outcome

        if decision.decision == DecisionAction.APPROVE:
            clicked = await self.browser.click_allow(self.config.click_delay_seconds)
            outcome = "approved_reviewed" if clicked else "click_failed"
            if clicked:
                self.handled_fingerprints.add(pending.fingerprint)
                self.last_pending = None
            self._write_audit_log(pending, outcome, decision)
            return outcome

        if decision.decision == DecisionAction.STEER and decision.steering_prompt:
            if self.config.cancel_before_steer and pending.cancel_label:
                await self.browser.click_cancel(self.config.click_delay_seconds)
            sent = await self.browser.send_steering_prompt(decision.steering_prompt)
            outcome = "steered" if sent else "steer_failed"
            if sent:
                self.handled_fingerprints.add(pending.fingerprint)
                self.last_pending = None
            self._write_audit_log(pending, outcome, decision)
            return outcome

        # Reject: leave unapproved for manual user inspection
        self.handled_fingerprints.add(pending.fingerprint)
        self._write_audit_log(pending, "rejected_left_for_human", decision)
        return "rejected_left_for_human"

    async def poll_once(self) -> List[str]:
        """Scan the active session and sidebar sessions for pending approvals."""
        async with self._poll_lock:
            outcomes: List[str] = []
            self.total_polls += 1
            self.last_poll_at = datetime.now(timezone.utc).isoformat()
            self.last_error = None

            active_pending = await self.browser.detect_pending_approval(
                session_id="active",
                session_title="Active Session",
            )
            if active_pending is not None:
                outcomes.append(await self.handle_pending_approval(active_pending))

            sessions = await self.browser.list_sessions()
            self.discovered_sessions = sessions
            if not sessions:
                return outcomes

            flagged = [s for s in sessions if s.needs_attention_hint and not s.is_active]
            others = [s for s in sessions if not s.needs_attention_hint and not s.is_active]
            candidates = flagged + others[: max(0, self.config.scan_top_n_sessions - len(flagged))]

            for session in candidates:
                opened = await self.browser.open_session(session)
                if not opened:
                    continue
                pending = await self.browser.detect_pending_approval(
                    session_id=session.session_id,
                    session_title=session.title,
                )
                if pending is not None:
                    outcomes.append(await self.handle_pending_approval(pending))

            return outcomes

    async def run_forever(self) -> None:
        self.running = True
        logger.info(
            "Starting Gemini Task Guardian (mode=%s, poll=%.1fs, dry_run=%s)",
            self.config.mode,
            self.config.poll_interval_seconds,
            self.config.dry_run,
        )
        try:
            while self.running:
                try:
                    await self.poll_once()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self.last_error = str(exc)
                    logger.exception("Error during poll cycle: %s", exc)
                await asyncio.sleep(self.config.poll_interval_seconds)
        finally:
            self.running = False
