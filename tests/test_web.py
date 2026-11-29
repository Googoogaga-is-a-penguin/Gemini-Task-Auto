import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi.testclient import TestClient

from gemini_guardian.config import AppConfig
from gemini_guardian.guardian import GeminiGuardian
from gemini_guardian.models import PendingApproval, SessionInfo
from gemini_guardian.web import DashboardRuntime, create_app


class MockWebBrowser:
    is_connected = True

    def __init__(self) -> None:
        self.sessions = [
            SessionInfo(session_id="s1", title="Research Task", needs_attention_hint=True),
            SessionInfo(session_id="s2", title="Normal Chat", needs_attention_hint=False),
        ]
        self.allow_clicks = 0
        self.cancel_clicks = 0
        self.steers: List[str] = []

    async def list_sessions(self) -> List[SessionInfo]:
        return self.sessions

    async def open_session(self, session: SessionInfo) -> bool:
        return True

    async def detect_pending_approval(
        self, session_id: str = "active", session_title: str = "Current Session"
    ) -> Optional[PendingApproval]:
        if session_id == "s1":
            return PendingApproval(
                fingerprint="fp-web-1",
                session_id="s1",
                session_title="Research Task",
                url="https://gemini.google.com/spark/s1",
                allow_label="Allow",
                cancel_label="Cancel",
                card_text="Allow Gemini to run web search?",
            )
        return None

    async def click_allow(self, delay_seconds: float = 0.0) -> bool:
        self.allow_clicks += 1
        return True

    async def click_cancel(self, delay_seconds: float = 0.0) -> bool:
        self.cancel_clicks += 1
        return True

    async def send_steering_prompt(self, prompt: str) -> bool:
        self.steers.append(prompt)
        return True

    async def inspect_dom(self) -> Dict[str, Any]:
        return {
            "url": "https://gemini.google.com/app",
            "title": "Gemini",
            "sidebar_candidates": [{"tag": "a", "href": "/spark/s1", "text": "Research Task"}],
            "visible_buttons": [{"tag": "button", "text": "Allow", "sibling_buttons": ["Cancel"]}],
            "composer_candidates": [{"tag": "div", "role": "textbox"}],
        }


class TestWebDashboard(unittest.TestCase):
    def test_dashboard_endpoints(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.yaml"
            cfg = AppConfig(
                mode="direct",
                dry_run=True,
                click_delay_seconds=0.0,
                audit_log_path=str(Path(tmp) / "audit.jsonl"),
            )
            browser = MockWebBrowser()
            guardian = GeminiGuardian(cfg, browser)
            runtime = DashboardRuntime(cfg, cfg_path, browser=browser, guardian=guardian)
            client = TestClient(create_app(runtime))

            # Serve HTML UI
            r = client.get("/")
            self.assertEqual(r.status_code, 200)
            self.assertIn("Gemini Task Guardian", r.text)

            # Status + Poll
            r = client.post("/api/poll")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["outcomes"], ["dry_run_approve_direct"])

            # Sessions list
            r = client.get("/api/sessions")
            self.assertEqual(len(r.json()["sessions"]), 2)

            # Live DOM inspector
            r = client.post("/api/dom/inspect")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["visible_buttons"][0]["text"], "Allow")

            # Config update persists to YAML
            r = client.put(
                "/api/config",
                json={
                    "provider": "openai_compatible",
                    "openai_model": "gpt-4.1-mini",
                    "selectors": {"allow_buttons": ['button[data-test-id="allow-btn"]']},
                },
            )
            self.assertEqual(r.status_code, 200)
            self.assertTrue(cfg_path.exists())
            self.assertEqual(
                r.json()["selectors"]["allow_buttons"],
                ['button[data-test-id="allow-btn"]'],
            )

            # Audit log
            r = client.get("/api/audit")
            self.assertEqual(len(r.json()["entries"]), 1)


if __name__ == "__main__":
    unittest.main()
