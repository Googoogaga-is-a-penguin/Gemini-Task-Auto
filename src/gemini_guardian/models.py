from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Optional


class DecisionAction(str, Enum):
    APPROVE = "approve"
    STEER = "steer"
    REJECT = "reject"


class RiskLevel(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"

    @property
    def severity(self) -> int:
        return {RiskLevel.LOW: 1, RiskLevel.MEDIUM: 2, RiskLevel.HIGH: 3}[self]


@dataclass
class SessionInfo:
    """Represents a Gemini conversation/session entry in the sidebar."""

    session_id: str
    title: str
    href: str = ""
    index: int = 0
    needs_attention_hint: bool = False
    badge_text: str = ""
    is_active: bool = False


@dataclass
class PendingApproval:
    """Represents a confirmation prompt waiting for user approval inside a Gemini session."""

    fingerprint: str
    session_id: str
    session_title: str
    url: str
    allow_label: str
    cancel_label: str
    card_text: str
    recent_context: str = ""
    detected_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )


@dataclass
class ReviewDecision:
    """Structured safety review result returned by an LLM provider."""

    decision: DecisionAction
    risk_level: RiskLevel
    reason: str
    steering_prompt: Optional[str] = None
    provider: str = ""
    model: str = ""
    raw_response: str = ""
