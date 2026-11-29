from __future__ import annotations

from typing import Any, Dict, Optional

import httpx

from gemini_guardian.config import OpenAICompatibleConfig, SafetyConfig
from gemini_guardian.models import PendingApproval, ReviewDecision
from gemini_guardian.providers.base import SafetyReviewer, parse_review_response
from gemini_guardian.providers.opencode_go import _extract_chat_completion_text


class OpenAICompatibleReviewer(SafetyReviewer):
    """Safety reviewer backed by a user-provided API key following the OpenAI Chat Completions API."""

    provider_name = "openai_compatible"

    def __init__(
        self,
        cfg: OpenAICompatibleConfig,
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
        self.model = cfg.model.strip()
        self._external_client = client

    def build_endpoint(self) -> str:
        base = self.cfg.base_url.rstrip("/")
        if base.endswith("/chat/completions"):
            return base
        return f"{base}/chat/completions"

    def build_headers(self) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.cfg.api_key}",
            "Content-Type": "application/json",
        }
        headers.update(self.cfg.extra_headers)
        return headers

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
