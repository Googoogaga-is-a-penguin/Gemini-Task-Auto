from __future__ import annotations

import os
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml
from dotenv import load_dotenv

ENV_VAR_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def _expand_env(value: Any) -> Any:
    if isinstance(value, str):
        return ENV_VAR_PATTERN.sub(lambda m: os.getenv(m.group(1), ""), value)
    if isinstance(value, list):
        return [_expand_env(item) for item in value]
    if isinstance(value, dict):
        return {k: _expand_env(v) for k, v in value.items()}
    return value


@dataclass
class WebConfig:
    host: str = "127.0.0.1"
    port: int = 8765


@dataclass
class BrowserConfig:
    gemini_url: str = "https://gemini.google.com/app"
    user_data_dir: str = "./.playwright-profile"
    headless: bool = False
    cdp_url: str = ""
    channel: str = "chromium"


@dataclass
class SelectorsConfig:
    sidebar_items: List[str] = field(
        default_factory=lambda: [
            'nav a[href*="/app/"]',
            'nav a[href*="/spark/"]',
            'aside a[href*="/app/"]',
            'aside a[href*="/spark/"]',
            'a[href*="/app/"]',
            'a[href*="/spark/"]',
            '[data-test-id*="conversation"]',
            '[data-test-id*="task"]',
        ]
    )
    attention_badges: List[str] = field(
        default_factory=lambda: [
            '[class*="badge"]',
            '[class*="dot"]',
            '[class*="indicator"]',
            '[class*="alert"]',
            '[class*="waiting"]',
            '[aria-label*="attention" i]',
            '[aria-label*="waiting" i]',
            '[aria-label*="approval" i]',
        ]
    )
    allow_buttons: List[str] = field(default_factory=list)
    cancel_buttons: List[str] = field(default_factory=list)
    allow_labels: List[str] = field(
        default_factory=lambda: [
            "allow",
            "approve",
            "confirm",
            "allow once",
            "yes, allow",
            "允许",
            "同意",
            "确认",
            "批准",
        ]
    )
    cancel_labels: List[str] = field(
        default_factory=lambda: [
            "cancel",
            "deny",
            "reject",
            "decline",
            "don't allow",
            "do not allow",
            "dismiss",
            "stop",
            "no",
            "取消",
            "拒绝",
            "不允许",
            "不同意",
            "关闭",
        ]
    )
    composer: List[str] = field(
        default_factory=lambda: [
            'rich-textarea div[contenteditable="true"]',
            'div[role="textbox"][contenteditable="true"]',
            'div.ql-editor[contenteditable="true"]',
            'textarea[aria-label*="prompt" i]',
            'textarea',
        ]
    )
    send_button: List[str] = field(
        default_factory=lambda: [
            'button[aria-label*="Send" i]',
            'button[aria-label*="发送"]',
            'button[data-test-id="send-button"]',
        ]
    )


@dataclass
class SafetyConfig:
    max_auto_approve_risk: str = "low"
    fail_open: bool = False
    custom_rules: List[str] = field(
        default_factory=lambda: [
            "Allow read-only lookups, searches, draft creation, and local file operations.",
            "Never auto-approve sending external emails/messages, deleting data, or financial/purchase actions unless the user explicitly requested that exact action in the recent chat.",
            "If an action looks risky or slightly off-target, choose 'steer' and provide a clear, concise instruction to guide Gemini onto a safer path.",
        ]
    )


@dataclass
class OpenCodeGoConfig:
    api_key: str = ""
    base_url: str = "https://opencode.ai/zen/go/v1"
    model: str = "kimi-k2.7-code"
    session_id: str = "gemini-task-guardian-v1"


@dataclass
class OpenAICompatibleConfig:
    api_key: str = ""
    base_url: str = "https://api.openai.com/v1"
    model: str = "gpt-4o-mini"
    extra_headers: Dict[str, str] = field(default_factory=dict)


@dataclass
class LLMConfig:
    provider: str = "opencode_go"
    timeout_seconds: float = 30.0
    temperature: float = 0.0
    opencode_go: OpenCodeGoConfig = field(default_factory=OpenCodeGoConfig)
    openai_compatible: OpenAICompatibleConfig = field(
        default_factory=OpenAICompatibleConfig
    )


@dataclass
class AppConfig:
    mode: str = "review"  # "review" | "direct"
    poll_interval_seconds: float = 5.0
    scan_top_n_sessions: int = 5
    click_delay_seconds: float = 0.4
    cancel_before_steer: bool = True
    dry_run: bool = False
    audit_log_path: str = "logs/audit.jsonl"
    web: WebConfig = field(default_factory=WebConfig)
    browser: BrowserConfig = field(default_factory=BrowserConfig)
    selectors: SelectorsConfig = field(default_factory=SelectorsConfig)
    safety: SafetyConfig = field(default_factory=SafetyConfig)
    llm: LLMConfig = field(default_factory=LLMConfig)

    def validate(self) -> None:
        if self.mode not in ("review", "direct"):
            raise ValueError(f"Invalid mode '{self.mode}'. Expected 'review' or 'direct'.")

        if self.safety.max_auto_approve_risk not in ("low", "medium"):
            raise ValueError(
                f"Invalid safety.max_auto_approve_risk '{self.safety.max_auto_approve_risk}'. "
                "Expected 'low' or 'medium'."
            )

        if self.mode == "review":
            if self.llm.provider not in ("opencode_go", "openai_compatible"):
                raise ValueError(
                    f"Invalid llm.provider '{self.llm.provider}'. "
                    "Expected 'opencode_go' or 'openai_compatible'."
                )
            if self.llm.provider == "opencode_go" and not self.llm.opencode_go.api_key:
                raise ValueError(
                    "OpenCode Go API key is missing. Set OPENCODE_GO_API_KEY in .env or llm.opencode_go.api_key in config.yaml."
                )
            if (
                self.llm.provider == "openai_compatible"
                and not self.llm.openai_compatible.api_key
            ):
                raise ValueError(
                    "OpenAI-compatible API key is missing. Set OPENAI_API_KEY in .env or llm.openai_compatible.api_key in config.yaml."
                )

    def to_safe_dict(self) -> Dict[str, Any]:
        """Return a JSON-serializable dict with API keys redacted for the web UI."""
        data = asdict(self)
        oc_key = data["llm"]["opencode_go"].get("api_key", "")
        oai_key = data["llm"]["openai_compatible"].get("api_key", "")
        data["llm"]["opencode_go"]["api_key_configured"] = bool(oc_key)
        data["llm"]["opencode_go"]["api_key"] = ""
        data["llm"]["openai_compatible"]["api_key_configured"] = bool(oai_key)
        data["llm"]["openai_compatible"]["api_key"] = ""
        return data


def save_config(cfg: AppConfig, config_path: str | Path = "config.yaml") -> None:
    """Persist configuration to YAML, preserving env placeholders for API keys."""
    data = asdict(cfg)
    if os.getenv("OPENCODE_GO_API_KEY") and data["llm"]["opencode_go"]["api_key"] == os.getenv("OPENCODE_GO_API_KEY"):
        data["llm"]["opencode_go"]["api_key"] = "${OPENCODE_GO_API_KEY}"
    if os.getenv("OPENAI_API_KEY") and data["llm"]["openai_compatible"]["api_key"] == os.getenv("OPENAI_API_KEY"):
        data["llm"]["openai_compatible"]["api_key"] = "${OPENAI_API_KEY}"

    path = Path(config_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        yaml.safe_dump(data, fh, sort_keys=False, allow_unicode=True)


def load_config(
    config_path: str | Path = "config.yaml",
    env_path: Optional[str | Path] = None,
) -> AppConfig:
    """Load configuration from YAML + environment variables."""
    if env_path is not None:
        load_dotenv(env_path, override=False)
    else:
        load_dotenv(override=False)

    path = Path(config_path)
    raw: Dict[str, Any] = {}
    if path.exists():
        with path.open("r", encoding="utf-8") as fh:
            loaded = yaml.safe_load(fh) or {}
            if not isinstance(loaded, dict):
                raise ValueError(f"Config file {path} must contain a YAML mapping.")
            raw = _expand_env(loaded)

    web_raw = raw.get("web") or {}
    browser_raw = raw.get("browser") or {}
    sel_raw = raw.get("selectors") or {}
    safety_raw = raw.get("safety") or {}
    llm_raw = raw.get("llm") or {}
    oc_raw = llm_raw.get("opencode_go") or {}
    oai_raw = llm_raw.get("openai_compatible") or {}

    web = WebConfig(
        host=web_raw.get("host", WebConfig.host),
        port=int(web_raw.get("port", WebConfig.port)),
    )

    browser = BrowserConfig(
        gemini_url=browser_raw.get("gemini_url", BrowserConfig.gemini_url),
        user_data_dir=browser_raw.get("user_data_dir", BrowserConfig.user_data_dir),
        headless=bool(browser_raw.get("headless", BrowserConfig.headless)),
        cdp_url=browser_raw.get("cdp_url", BrowserConfig.cdp_url) or "",
        channel=browser_raw.get("channel", BrowserConfig.channel),
    )

    default_sel = SelectorsConfig()
    selectors = SelectorsConfig(
        sidebar_items=list(sel_raw.get("sidebar_items", default_sel.sidebar_items)),
        attention_badges=list(sel_raw.get("attention_badges", default_sel.attention_badges)),
        allow_buttons=list(sel_raw.get("allow_buttons", default_sel.allow_buttons)),
        cancel_buttons=list(sel_raw.get("cancel_buttons", default_sel.cancel_buttons)),
        allow_labels=list(sel_raw.get("allow_labels", default_sel.allow_labels)),
        cancel_labels=list(sel_raw.get("cancel_labels", default_sel.cancel_labels)),
        composer=list(sel_raw.get("composer", default_sel.composer)),
        send_button=list(sel_raw.get("send_button", default_sel.send_button)),
    )

    safety = SafetyConfig(
        max_auto_approve_risk=safety_raw.get(
            "max_auto_approve_risk", SafetyConfig.max_auto_approve_risk
        ),
        fail_open=bool(safety_raw.get("fail_open", SafetyConfig.fail_open)),
        custom_rules=list(
            safety_raw.get("custom_rules", SafetyConfig().custom_rules)
        ),
    )

    opencode_go = OpenCodeGoConfig(
        api_key=oc_raw.get("api_key") or os.getenv("OPENCODE_GO_API_KEY", ""),
        base_url=(oc_raw.get("base_url") or OpenCodeGoConfig.base_url).rstrip("/"),
        model=oc_raw.get("model") or OpenCodeGoConfig.model,
        session_id=oc_raw.get("session_id") or OpenCodeGoConfig.session_id,
    )

    openai_compat = OpenAICompatibleConfig(
        api_key=oai_raw.get("api_key") or os.getenv("OPENAI_API_KEY", ""),
        base_url=(oai_raw.get("base_url") or OpenAICompatibleConfig.base_url).rstrip(
            "/"
        ),
        model=oai_raw.get("model") or OpenAICompatibleConfig.model,
        extra_headers=dict(oai_raw.get("extra_headers") or {}),
    )

    llm = LLMConfig(
        provider=llm_raw.get("provider", LLMConfig.provider),
        timeout_seconds=float(
            llm_raw.get("timeout_seconds", LLMConfig.timeout_seconds)
        ),
        temperature=float(llm_raw.get("temperature", LLMConfig.temperature)),
        opencode_go=opencode_go,
        openai_compatible=openai_compat,
    )

    return AppConfig(
        mode=raw.get("mode", AppConfig.mode),
        poll_interval_seconds=float(
            raw.get("poll_interval_seconds", AppConfig.poll_interval_seconds)
        ),
        scan_top_n_sessions=int(
            raw.get("scan_top_n_sessions", AppConfig.scan_top_n_sessions)
        ),
        click_delay_seconds=float(
            raw.get("click_delay_seconds", AppConfig.click_delay_seconds)
        ),
        cancel_before_steer=bool(
            raw.get("cancel_before_steer", AppConfig.cancel_before_steer)
        ),
        dry_run=bool(raw.get("dry_run", AppConfig.dry_run)),
        audit_log_path=raw.get("audit_log_path", AppConfig.audit_log_path),
        web=web,
        browser=browser,
        selectors=selectors,
        safety=safety,
        llm=llm,
    )
