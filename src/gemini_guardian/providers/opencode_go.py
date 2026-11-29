from __future__ import annotations

from typing import Any, Dict, Optional

import httpx

from gemini_guardian import __version__
from gemini_guardian.config import OpenCodeGoConfig, SafetyConfig
from gemini_guardian.models import PendingApproval, ReviewDecision
from gemini_guardian.providers.base import SafetyReviewer, parse_review_response


def normalize_opencode_go_model(model: str) -> str:
    """OpenCode Go expects bare model IDs (e.g. 'kimi-k2.7-code'), not 'opencode-go/...'."""
    cleaned = (model or "").strip()
    if cleaned.lower().startswith("opencode-go/"):
        return cleaned.split("/", 1)[1]
    return cleaned


class OpenCodeGoReviewer(SafetyReviewer):
    """Safety reviewer backed by an OpenCode Go subscription (OpenAI-compatible endpoint)."""

    provider_name = "opencode_go"

    def __init__(
        self,
        cfg: OpenCodeGoConfig,
        safety_cfg: SafetyConfig,
        timeout_seconds: float = 30.0,
        temperature: float = 0.0,
        client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        super().__init__(
            safety_cfg=safety_cfg,
            timeout_seconds=timeout_seconds,
            temperature=temperature,
        )
        self.cfg = cfg
        self.model = normalize_opencode_go_model(cfg.model)
        self._external_client = client

    def build_endpoint(self) -> str:
        base = self.cfg.base_url.rstrip("/")
        if base.endswith("/chat/completions"):
            return base
        return f"{base}/chat/completions"

    def build_headers(self) -> Dict[str, str]:
        return {
            "Authorization": f"Bearer {self.cfg.api_key}",
            "Content-Type": "application/json",
            "User-Agent": f"gemini-task-guardian/{__version__}",
            "x-opencode-session": self.cfg.session_id,
        }

    def build_payload(self, pending: PendingApproval) -> Dict[str, Any]:
        return {
            "model": self.model,
            "messages": self.build_messages(pending),
            "temperature": self.temperature,
            "response_format": {"type": "json_object"},
        }

    async def review(self, pending: PendingApproval) -> ReviewDecision:
        endpoint = self.build_endpoint()
        headers = self.build_headers()
        payload = self.build_payload(pending)

        if self._external_client is not None:
            resp = await self._external_client.post(
                endpoint, headers=headers, json=payload, timeout=self.timeout_seconds
            )
            resp.raise_for_status()
            body = resp.json()
        else:
            async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                resp = await client.post(endpoint, headers=headers, json=payload)
                resp.raise_for_status()
                body = resp.json()

        content = _extract_chat_completion_text(body)
        return parse_review_response(
            raw_text=content,
            provider=self.provider_name,
            model=self.model,
        )


def _extract_chat_completion_text(body: Dict[str, Any]) -> str:
    choices = body.get("choices") or []
    if not choices:
        return ""
    message = choices[0].get("message") or {}
    content = message.get("content", "")
    if isinstance(content, list):
        parts = [
            part.get("text", "")
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        ]
        return "\n".join(parts)
    return str(content or "")
