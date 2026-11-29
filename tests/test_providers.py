import json
import unittest

import httpx

from gemini_guardian.config import (
    OpenAICompatibleConfig,
    OpenCodeGoConfig,
    SafetyConfig,
)
from gemini_guardian.models import DecisionAction, PendingApproval, RiskLevel
from gemini_guardian.providers.base import parse_review_response
from gemini_guardian.providers.openai_compat import OpenAICompatibleReviewer
from gemini_guardian.providers.opencode_go import (
    OpenCodeGoReviewer,
    normalize_opencode_go_model,
)


def _sample_pending() -> PendingApproval:
    return PendingApproval(
        fingerprint="abc123",
        session_id="sess-1",
        session_title="Email Cleanup",
        url="https://gemini.google.com/app/sess-1",
        allow_label="Allow",
        cancel_label="Cancel",
        card_text="Send an email to boss@example.com with subject 'Update'",
        recent_context="User: Please only draft the email, do not send it yet.",
    )


class TestProviders(unittest.IsolatedAsyncioTestCase):
    def test_normalize_opencode_go_model(self):
        self.assertEqual(normalize_opencode_go_model("opencode-go/kimi-k2.7-code"), "kimi-k2.7-code")
        self.assertEqual(normalize_opencode_go_model("deepseek-v4-pro"), "deepseek-v4-pro")

    def test_parse_review_response_variants(self):
        fenced = '```json\n{"decision":"steer","risk_level":"medium","reason":"User asked for a draft.","steering_prompt":"Create a draft instead of sending."}\n```'
        res = parse_review_response(fenced, "opencode_go", "kimi-k2.7-code")
        self.assertEqual(res.decision, DecisionAction.STEER)
        self.assertEqual(res.risk_level, RiskLevel.MEDIUM)
        self.assertEqual(res.steering_prompt, "Create a draft instead of sending.")

        bad = parse_review_response("not json at all", "opencode_go", "kimi-k2.7-code")
        self.assertEqual(bad.decision, DecisionAction.REJECT)
        self.assertEqual(bad.risk_level, RiskLevel.HIGH)

        missing_prompt = parse_review_response(
            '{"decision":"steer","risk_level":"medium","reason":"unsafe","steering_prompt":""}',
            "openai_compatible",
            "gpt-4o-mini",
        )
        self.assertEqual(missing_prompt.decision, DecisionAction.REJECT)

    async def test_opencode_go_reviewer_request(self):
        captured = {}

        def handler(request: httpx.Request) -> httpx.Response:
            captured["url"] = str(request.url)
            captured["headers"] = dict(request.headers)
            captured["body"] = json.loads(request.content.decode("utf-8"))
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    {
                                        "decision": "steer",
                                        "risk_level": "high",
                                        "reason": "User asked for a draft, not sending.",
                                        "steering_prompt": "Please save this as a Gmail draft instead of sending it.",
                                    }
                                )
                            }
                        }
                    ]
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            reviewer = OpenCodeGoReviewer(
                cfg=OpenCodeGoConfig(
                    api_key="oc-go-key",
                    base_url="https://opencode.ai/zen/go/v1",
                    model="opencode-go/kimi-k2.7-code",
                    session_id="guardian-sess-42",
                ),
                safety_cfg=SafetyConfig(),
                client=client,
            )
            verdict = await reviewer.review(_sample_pending())

        self.assertEqual(captured["url"], "https://opencode.ai/zen/go/v1/chat/completions")
        self.assertEqual(captured["headers"]["authorization"], "Bearer oc-go-key")
        self.assertEqual(captured["headers"]["x-opencode-session"], "guardian-sess-42")
        self.assertEqual(captured["body"]["model"], "kimi-k2.7-code")
        self.assertEqual(verdict.decision, DecisionAction.STEER)
        self.assertIn("draft", verdict.steering_prompt)

    async def test_openai_compatible_reviewer_request(self):
        captured = {}

        def handler(request: httpx.Request) -> httpx.Response:
            captured["url"] = str(request.url)
            captured["headers"] = dict(request.headers)
            captured["body"] = json.loads(request.content.decode("utf-8"))
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    {
                                        "decision": "approve",
                                        "risk_level": "low",
                                        "reason": "Read-only search operation.",
                                        "steering_prompt": None,
                                    }
                                )
                            }
                        }
                    ]
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            reviewer = OpenAICompatibleReviewer(
                cfg=OpenAICompatibleConfig(
                    api_key="sk-user-key",
                    base_url="https://custom.endpoint/v1",
                    model="gpt-4o-mini",
                    extra_headers={"X-Title": "Gemini Guardian"},
                ),
                safety_cfg=SafetyConfig(),
                client=client,
            )
            verdict = await reviewer.review(_sample_pending())

        self.assertEqual(captured["url"], "https://custom.endpoint/v1/chat/completions")
        self.assertEqual(captured["headers"]["authorization"], "Bearer sk-user-key")
        self.assertEqual(captured["headers"]["x-title"], "Gemini Guardian")
        self.assertEqual(captured["body"]["model"], "gpt-4o-mini")
        self.assertEqual(verdict.decision, DecisionAction.APPROVE)
        self.assertEqual(verdict.risk_level, RiskLevel.LOW)


if __name__ == "__main__":
    unittest.main()
