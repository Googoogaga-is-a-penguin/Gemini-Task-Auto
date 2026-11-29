import json
import tempfile
import unittest
from pathlib import Path
from typing import Dict, List, Optional

from gemini_guardian.config import AppConfig, SafetyConfig
from gemini_guardian.guardian import GeminiGuardian
from gemini_guardian.models import (
    DecisionAction,
    PendingApproval,
    ReviewDecision,
    RiskLevel,
    SessionInfo,
)
from gemini_guardian.providers.base import SafetyReviewer


class FakeBrowser:
    def __init__(
        self,
        sessions: List[SessionInfo],
        pending_by_session: Dict[str, PendingApproval],
    ) -> None:
        self.sessions = sessions
        self.pending_by_session = pending_by_session
        self.current_session = "active"
        self.opened: List[str] = []
        self.allow_clicks = 0
        self.cancel_clicks = 0
        self.steering_prompts: List[str] = []

    async def list_sessions(self) -> List[SessionInfo]:
        return self.sessions

    async def open_session(self, session: SessionInfo) -> bool:
        self.current_session = session.session_id
        self.opened.append(session.session_id)
        return True

    async def detect_pending_approval(
        self, session_id: str = "active", session_title: str = "Current Session"
    ) -> Optional[PendingApproval]:
        return self.pending_by_session.get(session_id)

    async def click_allow(self, delay_seconds: float = 0.0) -> bool:
        self.allow_clicks += 1
        return True

    async def click_cancel(self, delay_seconds: float = 0.0) -> bool:
        self.cancel_clicks += 1
        return True

    async def send_steering_prompt(self, prompt: str) -> bool:
        self.steering_prompts.append(prompt)
        return True


class StaticReviewer(SafetyReviewer):
    def __init__(self, decision: Optional[ReviewDecision] = None, error: Optional[Exception] = None):
        super().__init__(SafetyConfig())
        self._decision = decision
        self._error = error

    async def review(self, pending: PendingApproval) -> ReviewDecision:
        if self._error:
            raise self._error
        assert self._decision is not None
        return self._decision


def _pending(fp: str, sid: str) -> PendingApproval:
    return PendingApproval(
        fingerprint=fp,
        session_id=sid,
        session_title=f"Session {sid}",
        url=f"https://gemini.google.com/app/{sid}",
        allow_label="Allow",
        cancel_label="Cancel",
        card_text="Allow Gemini to execute action?",
    )


class TestGuardian(unittest.IsolatedAsyncioTestCase):
    async def test_poll_prioritizes_flagged_session_and_approves_direct(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = AppConfig(
                mode="direct",
                click_delay_seconds=0.0,
                audit_log_path=str(Path(tmp) / "audit.jsonl"),
            )
            sessions = [
                SessionInfo(session_id="s1", title="Normal", needs_attention_hint=False),
                SessionInfo(session_id="s2", title="Needs Allow", needs_attention_hint=True),
            ]
            browser = FakeBrowser(sessions, {"s2": _pending("fp-s2", "s2")})
            guardian = GeminiGuardian(cfg, browser)

            outcomes = await guardian.poll_once()
            self.assertEqual(browser.opened[0], "s2")
            self.assertEqual(outcomes, ["approved_direct"])
            self.assertEqual(browser.allow_clicks, 1)

            # Second poll should deduplicate the already handled fingerprint
            outcomes2 = await guardian.poll_once()
            self.assertEqual(outcomes2, ["already_handled"])
            self.assertEqual(browser.allow_clicks, 1)

    async def test_review_mode_steer_cancels_and_sends_prompt(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "audit.jsonl"
            cfg = AppConfig(
                mode="review",
                click_delay_seconds=0.0,
                cancel_before_steer=True,
                audit_log_path=str(log_file),
            )
            browser = FakeBrowser([], {"active": _pending("fp-steer", "active")})
            reviewer = StaticReviewer(
                ReviewDecision(
                    decision=DecisionAction.STEER,
                    risk_level=RiskLevel.MEDIUM,
                    reason="Action sends email instead of drafting.",
                    steering_prompt="Create a draft instead of sending.",
                    provider="opencode_go",
                    model="kimi-k2.7-code",
                )
            )
            guardian = GeminiGuardian(cfg, browser, reviewer)

            outcomes = await guardian.poll_once()
            self.assertEqual(outcomes, ["steered"])
            self.assertEqual(browser.cancel_clicks, 1)
            self.assertEqual(browser.allow_clicks, 0)
            self.assertEqual(browser.steering_prompts, ["Create a draft instead of sending."])

            lines = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(lines), 1)
            self.assertEqual(lines[0]["outcome"], "steered")

    async def test_review_mode_blocks_when_risk_exceeds_threshold(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = AppConfig(
                mode="review",
                click_delay_seconds=0.0,
                safety=SafetyConfig(max_auto_approve_risk="low"),
                audit_log_path=str(Path(tmp) / "audit.jsonl"),
            )
            browser = FakeBrowser([], {"active": _pending("fp-risk", "active")})
            reviewer = StaticReviewer(
                ReviewDecision(
                    decision=DecisionAction.APPROVE,
                    risk_level=RiskLevel.MEDIUM,
                    reason="Moderate risk operation.",
                    provider="openai_compatible",
                    model="gpt-4o-mini",
                )
            )
            guardian = GeminiGuardian(cfg, browser, reviewer)

            outcomes = await guardian.poll_once()
            self.assertEqual(outcomes, ["rejected_left_for_human"])
            self.assertEqual(browser.allow_clicks, 0)

    async def test_review_mode_fails_safe_on_api_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = AppConfig(
                mode="review",
                click_delay_seconds=0.0,
                safety=SafetyConfig(fail_open=False),
                audit_log_path=str(Path(tmp) / "audit.jsonl"),
            )
            browser = FakeBrowser([], {"active": _pending("fp-err", "active")})
            reviewer = StaticReviewer(error=RuntimeError("network down"))
            guardian = GeminiGuardian(cfg, browser, reviewer)

            outcomes = await guardian.poll_once()
            self.assertEqual(outcomes, ["rejected_left_for_human"])
            self.assertEqual(browser.allow_clicks, 0)


if __name__ == "__main__":
    unittest.main()
