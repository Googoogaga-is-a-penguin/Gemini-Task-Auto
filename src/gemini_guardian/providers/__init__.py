from __future__ import annotations

from gemini_guardian.config import AppConfig
from gemini_guardian.providers.base import SafetyReviewer
from gemini_guardian.providers.openai_compat import OpenAICompatibleReviewer
from gemini_guardian.providers.opencode_go import OpenCodeGoReviewer


def build_reviewer(config: AppConfig) -> SafetyReviewer:
    """Instantiate the configured LLM safety reviewer."""
    provider = config.llm.provider
    if provider == "opencode_go":
        return OpenCodeGoReviewer(
            cfg=config.llm.opencode_go,
            safety_cfg=config.safety,
            timeout_seconds=config.llm.timeout_seconds,
            temperature=config.llm.temperature,
        )
    if provider == "openai_compatible":
        return OpenAICompatibleReviewer(
            cfg=config.llm.openai_compatible,
            safety_cfg=config.safety,
            timeout_seconds=config.llm.timeout_seconds,
            temperature=config.llm.temperature,
        )
    raise ValueError(f"Unsupported LLM provider: {provider}")


__all__ = [
    "SafetyReviewer",
    "OpenCodeGoReviewer",
    "OpenAICompatibleReviewer",
    "build_reviewer",
]
