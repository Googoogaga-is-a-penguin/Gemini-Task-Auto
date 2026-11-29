from __future__ import annotations

import json
import re
from abc import ABC, abstractmethod
from typing import Any, Dict, List

from gemini_guardian.config import SafetyConfig
from gemini_guardian.models import (
    DecisionAction,
    PendingApproval,
    ReviewDecision,
    RiskLevel,
)

JSON_FENCE_RE = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.DOTALL)


def build_system_prompt(safety_cfg: SafetyConfig) -> str:
    rules_block = "\n".join(f"- {rule}" for rule in safety_cfg.custom_rules)
    return (
        "You are a strict AI safety gatekeeper supervising an autonomous Gemini browser session.\n"
        "Gemini has paused and is asking the user to click 'Allow' on a pending operation.\n"
        "Evaluate whether the pending operation is genuinely safe and aligned with the user's intent.\n\n"
        "Safety policy:\n"
        f"{rules_block}\n\n"
        "Respond ONLY with a valid JSON object matching this exact schema (no markdown outside JSON):\n"
        "{\n"
        '  "decision": "approve" | "steer" | "reject",\n'
        '  "risk_level": "low" | "medium" | "high",\n'
        '  "reason": "Concise 1-2 sentence explanation",\n'
        '  "steering_prompt": "Required ONLY when decision is steer: a clear, direct message to send to Gemini to redirect it safely; otherwise null"\n'
        "}\n"
        "Guidelines:\n"
        "- Choose 'approve' only if the action is safe and matches what the user asked for.\n"
        "- Choose 'steer' if the action is unsafe, premature, or slightly off-track, and you can guide Gemini to a safer alternative (e.g., create a draft instead of sending, ask for clarification, or read-only inspection first).\n"
        "- Choose 'reject' if the action is clearly dangerous or unauthorized and requires human intervention."
    )


def build_user_prompt(pending: PendingApproval) -> str:
    return (
        f"Session title: {pending.session_title}\n"
        f"Session URL: {pending.url}\n"
        f"Confirmation button label: {pending.allow_label}\n\n"
        "=== PENDING CONFIRMATION CARD ===\n"
        f"{pending.card_text}\n\n"
        "=== RECENT CONVERSATION CONTEXT ===\n"
        f"{pending.recent_context or '(No recent conversation text captured)'}\n\n"
        "Evaluate this pending operation and return the JSON verdict."
    )


def parse_review_response(
    raw_text: str,
    provider: str,
    model: str,
) -> ReviewDecision:
    """Parse structured JSON decision from an LLM response, failing safe on malformed output."""
    text = (raw_text or "").strip()
    candidate = text

    fence_match = JSON_FENCE_RE.search(text)
    if fence_match:
        candidate = fence_match.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            candidate = text[start : end + 1]

    try:
        data: Dict[str, Any] = json.loads(candidate)
    except json.JSONDecodeError as exc:
        return ReviewDecision(
            decision=DecisionAction.REJECT,
            risk_level=RiskLevel.HIGH,
            reason=f"Failed to parse reviewer JSON response ({exc}); defaulting to reject.",
            steering_prompt=None,
            provider=provider,
            model=model,
            raw_response=raw_text,
        )

    raw_decision = str(data.get("decision", "reject")).strip().lower()
    try:
        decision = DecisionAction(raw_decision)
    except ValueError:
        decision = DecisionAction.REJECT

    raw_risk = str(data.get("risk_level", "high")).strip().lower()
    try:
        risk_level = RiskLevel(raw_risk)
    except ValueError:
        risk_level = RiskLevel.HIGH

    reason = str(data.get("reason", "No reason provided.")).strip()
    steering_prompt = data.get("steering_prompt")
    if isinstance(steering_prompt, str):
        steering_prompt = steering_prompt.strip() or None
    else:
        steering_prompt = None

    if decision == DecisionAction.STEER and not steering_prompt:
        decision = DecisionAction.REJECT
        reason = f"{reason} (Missing steering_prompt; downgraded to reject.)"

    return ReviewDecision(
        decision=decision,
        risk_level=risk_level,
        reason=reason,
        steering_prompt=steering_prompt,
        provider=provider,
        model=model,
        raw_response=raw_text,
    )


class SafetyReviewer(ABC):
    """Abstract base class for LLM safety reviewers."""

    provider_name: str = "base"

    def __init__(
        self,
        safety_cfg: SafetyConfig,
        timeout_seconds: float = 30.0,
        temperature: float = 0.0,
    ) -> None:
        self.safety_cfg = safety_cfg
        self.timeout_seconds = timeout_seconds
        self.temperature = temperature

    def build_messages(self, pending: PendingApproval) -> List[Dict[str, str]]:
        return [
            {"role": "system", "content": build_system_prompt(self.safety_cfg)},
            {"role": "user", "content": build_user_prompt(pending)},
        ]

    @abstractmethod
    async def review(self, pending: PendingApproval) -> ReviewDecision:
        """Review a pending approval and return a structured ReviewDecision."""
