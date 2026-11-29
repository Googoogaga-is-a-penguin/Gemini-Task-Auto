from __future__ import annotations

import asyncio
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from gemini_guardian.browser import GeminiBrowser
from gemini_guardian.config import AppConfig, save_config
from gemini_guardian.guardian import GeminiGuardian
from gemini_guardian.models import PendingApproval
from gemini_guardian.providers import build_reviewer

STATIC_INDEX = Path(__file__).resolve().parent / "static" / "index.html"


class SteerRequest(BaseModel):
    prompt: str


class ConfigUpdateRequest(BaseModel):
    mode: Optional[str] = None
    dry_run: Optional[bool] = None
    poll_interval_seconds: Optional[float] = None
    scan_top_n_sessions: Optional[int] = None
    cancel_before_steer: Optional[bool] = None
    provider: Optional[str] = None
    opencode_go_model: Optional[str] = None
    opencode_go_base_url: Optional[str] = None
    openai_model: Optional[str] = None
    openai_base_url: Optional[str] = None
    max_auto_approve_risk: Optional[str] = None
    fail_open: Optional[bool] = None
    custom_rules: Optional[list[str]] = None
    selectors: Optional[Dict[str, list[str]]] = None


class DashboardRuntime:
    """Holds browser, guardian, and background polling task for the FastAPI app."""

    def __init__(
        self,
        config: AppConfig,
        config_path: str | Path = "config.yaml",
        browser: Optional[Any] = None,
        guardian: Optional[GeminiGuardian] = None,
    ) -> None:
        self.config = config
        self.config_path = Path(config_path)
        self.browser = browser
        self.guardian = guardian
        self._watch_task: Optional[asyncio.Task[None]] = None

    def ensure_guardian(self) -> GeminiGuardian:
        if self.guardian is None:
            if self.browser is None:
                self.browser = GeminiBrowser(self.config.browser, self.config.selectors)
            reviewer = (
                build_reviewer(self.config)
                if self.config.mode == "review" and self._has_active_api_key()
                else None
            )
            self.guardian = GeminiGuardian(self.config, self.browser, reviewer)
        return self.guardian

    def _has_active_api_key(self) -> bool:
        if self.config.llm.provider == "opencode_go":
            return bool(self.config.llm.opencode_go.api_key)
        return bool(self.config.llm.openai_compatible.api_key)

    def refresh_reviewer(self) -> None:
        if self.guardian is not None:
            self.guardian.config = self.config
            self.guardian.reviewer = (
                build_reviewer(self.config)
                if self.config.mode == "review" and self._has_active_api_key()
                else None
            )
        if self.browser is not None and hasattr(self.browser, "selectors"):
            self.browser.selectors = self.config.selectors

    async def start_watcher(self) -> bool:
        guardian = self.ensure_guardian()
        if self.config.mode == "review":
            self.config.validate()
            self.refresh_reviewer()
        if self._watch_task and not self._watch_task.done():
            return False
        self._watch_task = asyncio.create_task(guardian.run_forever())
        return True

    async def stop_watcher(self) -> bool:
        if self.guardian:
            self.guardian.running = False
        if self._watch_task and not self._watch_task.done():
            self._watch_task.cancel()
            try:
                await self._watch_task
            except asyncio.CancelledError:
                pass
            self._watch_task = None
            return True
        return False


def create_app(runtime: DashboardRuntime) -> FastAPI:
    app = FastAPI(title="Gemini Task Guardian Dashboard", version="0.2.0")

    @app.get("/", response_class=HTMLResponse)
    async def index() -> HTMLResponse:
        if not STATIC_INDEX.exists():
            raise HTTPException(status_code=500, detail="Dashboard UI file missing.")
        return HTMLResponse(STATIC_INDEX.read_text(encoding="utf-8"))

    @app.get("/api/status")
    async def get_status() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        snap = guardian.status_snapshot()
        snap["browser_connected"] = bool(
            getattr(runtime.browser, "is_connected", False)
        )
        return snap

    @app.post("/api/watcher/start")
    async def start_watcher() -> Dict[str, Any]:
        try:
            started = await runtime.start_watcher()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"started": started, "running": True}

    @app.post("/api/watcher/stop")
    async def stop_watcher() -> Dict[str, Any]:
        stopped = await runtime.stop_watcher()
        return {"stopped": stopped, "running": False}

    @app.post("/api/poll")
    async def poll_now() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        if runtime.config.mode == "review":
            try:
                runtime.config.validate()
                runtime.refresh_reviewer()
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        outcomes = await guardian.poll_once()
        return {"outcomes": outcomes, "status": guardian.status_snapshot()}

    @app.get("/api/sessions")
    async def get_sessions() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        return {
            "sessions": [asdict(s) for s in guardian.discovered_sessions],
        }

    @app.post("/api/sessions/{session_id}/open")
    async def open_session(session_id: str) -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        target = next(
            (s for s in guardian.discovered_sessions if s.session_id == session_id),
            None,
        )
        if target is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        ok = await guardian.browser.open_session(target)
        return {"opened": ok, "session_id": session_id}

    @app.get("/api/pending")
    async def get_pending() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        return guardian.pending_snapshot()

    @app.post("/api/pending/approve")
    async def manual_approve() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        ok = await guardian.manual_approve()
        return {"clicked": ok}

    @app.post("/api/pending/cancel")
    async def manual_cancel() -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        ok = await guardian.manual_cancel()
        return {"clicked": ok}

    @app.post("/api/pending/steer")
    async def manual_steer(req: SteerRequest) -> Dict[str, Any]:
        if not req.prompt.strip():
            raise HTTPException(status_code=400, detail="Steering prompt cannot be empty.")
        guardian = runtime.ensure_guardian()
        ok = await guardian.manual_steer(req.prompt.strip())
        return {"sent": ok}

    @app.post("/api/dom/inspect")
    async def inspect_dom() -> Dict[str, Any]:
        if runtime.browser is None or not hasattr(runtime.browser, "inspect_dom"):
            raise HTTPException(status_code=400, detail="Browser is not connected.")
        return await runtime.browser.inspect_dom()

    @app.get("/api/config")
    async def get_config() -> Dict[str, Any]:
        return runtime.config.to_safe_dict()

    @app.put("/api/config")
    async def update_config(req: ConfigUpdateRequest) -> Dict[str, Any]:
        cfg = runtime.config
        if req.mode is not None:
            if req.mode not in ("review", "direct"):
                raise HTTPException(status_code=400, detail="Invalid mode.")
            cfg.mode = req.mode
        if req.dry_run is not None:
            cfg.dry_run = req.dry_run
        if req.poll_interval_seconds is not None:
            cfg.poll_interval_seconds = max(1.0, req.poll_interval_seconds)
        if req.scan_top_n_sessions is not None:
            cfg.scan_top_n_sessions = max(1, req.scan_top_n_sessions)
        if req.cancel_before_steer is not None:
            cfg.cancel_before_steer = req.cancel_before_steer
        if req.provider is not None:
            if req.provider not in ("opencode_go", "openai_compatible"):
                raise HTTPException(status_code=400, detail="Invalid provider.")
            cfg.llm.provider = req.provider
        if req.opencode_go_model is not None:
            cfg.llm.opencode_go.model = req.opencode_go_model.strip()
        if req.opencode_go_base_url is not None:
            cfg.llm.opencode_go.base_url = req.opencode_go_base_url.strip().rstrip("/")
        if req.openai_model is not None:
            cfg.llm.openai_compatible.model = req.openai_model.strip()
        if req.openai_base_url is not None:
            cfg.llm.openai_compatible.base_url = req.openai_base_url.strip().rstrip("/")
        if req.max_auto_approve_risk is not None:
            if req.max_auto_approve_risk not in ("low", "medium"):
                raise HTTPException(status_code=400, detail="Invalid risk level.")
            cfg.safety.max_auto_approve_risk = req.max_auto_approve_risk
        if req.fail_open is not None:
            cfg.safety.fail_open = req.fail_open
        if req.custom_rules is not None:
            cfg.safety.custom_rules = [r.strip() for r in req.custom_rules if r.strip()]
        if req.selectors is not None:
            for field_name in (
                "sidebar_items",
                "attention_badges",
                "allow_buttons",
                "cancel_buttons",
                "allow_labels",
                "cancel_labels",
                "composer",
                "send_button",
            ):
                if field_name in req.selectors:
                    setattr(
                        cfg.selectors,
                        field_name,
                        [s.strip() for s in req.selectors[field_name] if s.strip()],
                    )

        runtime.refresh_reviewer()
        save_config(cfg, runtime.config_path)
        return cfg.to_safe_dict()

    @app.post("/api/test-api")
    async def test_api() -> Dict[str, Any]:
        cfg = runtime.config
        prev_mode = cfg.mode
        cfg.mode = "review"
        try:
            cfg.validate()
        except ValueError as exc:
            cfg.mode = prev_mode
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            cfg.mode = prev_mode

        reviewer = build_reviewer(cfg)
        sample = PendingApproval(
            fingerprint="dashboard-test",
            session_id="test",
            session_title="Dashboard API Test",
            url="https://gemini.google.com/app/test",
            allow_label="Allow",
            cancel_label="Cancel",
            card_text="Allow Gemini to create a draft email in Gmail summarizing meeting notes (draft only, will not send).",
            recent_context="User: Please draft a summary email, do not send it yet.",
        )
        decision = await reviewer.review(sample)
        return {
            "provider": decision.provider,
            "model": decision.model,
            "decision": decision.decision.value,
            "risk_level": decision.risk_level.value,
            "reason": decision.reason,
            "steering_prompt": decision.steering_prompt,
        }

    @app.get("/api/audit")
    async def get_audit(limit: int = 50) -> Dict[str, Any]:
        guardian = runtime.ensure_guardian()
        return {"entries": guardian.read_audit_log(limit=limit)}

    return app
