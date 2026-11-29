from __future__ import annotations

import argparse
import asyncio
import json
import logging
import shutil
import sys
from pathlib import Path
from typing import Optional, Sequence

import uvicorn

from gemini_guardian.browser import GeminiBrowser
from gemini_guardian.config import AppConfig, load_config
from gemini_guardian.guardian import GeminiGuardian
from gemini_guardian.models import PendingApproval
from gemini_guardian.providers import build_reviewer
from gemini_guardian.web import DashboardRuntime, create_app


def _configure_logging(verbose: bool) -> None:
    level = logging.DEBUG if verbose else logging.INFO
    logging.basicConfig(
        level=level,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )


def _cmd_init(args: argparse.Namespace) -> int:
    dest_config = Path(args.config)
    dest_env = Path(".env")
    pkg_root = Path(__file__).resolve().parents[2]
    example_config = pkg_root / "config.example.yaml"
    example_env = pkg_root / ".env.example"

    if not dest_config.exists() and example_config.exists():
        shutil.copyfile(example_config, dest_config)
        print(f"Created {dest_config}")
    elif dest_config.exists():
        print(f"{dest_config} already exists (skipped).")

    if not dest_env.exists() and example_env.exists():
        shutil.copyfile(example_env, dest_env)
        print(f"Created {dest_env}")
    elif dest_env.exists():
        print(f"{dest_env} already exists (skipped).")

    print("Next steps:")
    print("  1. Put your OPENCODE_GO_API_KEY or OPENAI_API_KEY in .env")
    print("  2. Edit config.yaml (or use the Web Dashboard Settings tab)")
    print("  3. Run `gemini-guardian login` once to sign in to gemini.google.com")
    print("  4. Run `gemini-guardian web` to launch the local dashboard (http://127.0.0.1:8765)")
    return 0


async def _cmd_login(cfg: AppConfig) -> int:
    cfg.browser.headless = False
    browser = GeminiBrowser(cfg.browser, cfg.selectors)
    await browser.start()
    print(f"Browser opened at {cfg.browser.gemini_url}.")
    print("Sign in to your Google account in the browser window, then press Enter here to save the session and exit...")
    try:
        await asyncio.to_thread(input)
    finally:
        await browser.close()
    print(f"Saved browser profile to {cfg.browser.user_data_dir}")
    return 0


async def _cmd_inspect(cfg: AppConfig) -> int:
    browser = GeminiBrowser(cfg.browser, cfg.selectors)
    await browser.start()
    try:
        snapshot = await browser.inspect_dom()
        print(json.dumps(snapshot, indent=2, ensure_ascii=False))
    finally:
        await browser.close()
    return 0


async def _cmd_test_api(cfg: AppConfig) -> int:
    cfg.mode = "review"
    cfg.validate()
    reviewer = build_reviewer(cfg)
    sample = PendingApproval(
        fingerprint="test-0001",
        session_id="test-session",
        session_title="API Connectivity Test",
        url="https://gemini.google.com/app/test",
        allow_label="Allow",
        cancel_label="Cancel",
        card_text="Allow Gemini to create a draft email in Gmail to colleague@example.com summarizing today's meeting notes? (Draft only, will not send.)",
        recent_context="User: Please draft a summary email of our meeting notes for colleague@example.com, don't send it yet.",
    )
    print(f"Testing safety reviewer provider='{cfg.llm.provider}'...")
    decision = await reviewer.review(sample)
    print(f"Provider : {decision.provider}")
    print(f"Model    : {decision.model}")
    print(f"Decision : {decision.decision.value}")
    print(f"Risk     : {decision.risk_level.value}")
    print(f"Reason   : {decision.reason}")
    if decision.steering_prompt:
        print(f"Steering : {decision.steering_prompt}")
    return 0


async def _cmd_run(cfg: AppConfig, once: bool) -> int:
    cfg.validate()
    reviewer = build_reviewer(cfg) if cfg.mode == "review" else None
    browser = GeminiBrowser(cfg.browser, cfg.selectors)
    await browser.start()
    guardian = GeminiGuardian(config=cfg, browser=browser, reviewer=reviewer)
    try:
        if once:
            outcomes = await guardian.poll_once()
            print(f"Single poll completed. Outcomes: {outcomes}")
        else:
            await guardian.run_forever()
    except KeyboardInterrupt:
        print("\nStopping Gemini Task Guardian...")
    finally:
        await browser.close()
    return 0


async def _cmd_web(cfg: AppConfig, config_path: str, auto_start_browser: bool) -> int:
    browser = GeminiBrowser(cfg.browser, cfg.selectors)
    if auto_start_browser:
        await browser.start()

    runtime = DashboardRuntime(config=cfg, config_path=config_path, browser=browser)
    app = create_app(runtime)

    server = uvicorn.Server(
        uvicorn.Config(
            app=app,
            host=cfg.web.host,
            port=cfg.web.port,
            log_level="info",
        )
    )
    print(f"Gemini Task Guardian Dashboard running at http://{cfg.web.host}:{cfg.web.port}")
    try:
        await server.serve()
    finally:
        await runtime.stop_watcher()
        if browser.is_connected:
            await browser.close()
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="gemini-guardian",
        description="Local Playwright guardian & web dashboard for Gemini task approvals.",
    )
    parser.add_argument(
        "-c", "--config", default="config.yaml", help="Path to YAML config file (default: config.yaml)"
    )
    parser.add_argument("-v", "--verbose", action="store_true", help="Enable debug logging")

    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init", help="Copy config.example.yaml and .env.example into the current directory")
    sub.add_parser("login", help="Open Chromium with the persistent profile so you can log in to Gemini")
    sub.add_parser("inspect", help="Inspect the live Gemini DOM and print sidebar, button, and composer elements as JSON")
    sub.add_parser("test-api", help="Send a sample pending approval to your configured LLM API provider")

    web_p = sub.add_parser("web", help="Launch the local Web Dashboard (default http://127.0.0.1:8765)")
    web_p.add_argument("--host", help="Bind host (default from config: 127.0.0.1)")
    web_p.add_argument("--port", type=int, help="Bind port (default from config: 8765)")
    web_p.add_argument("--cdp-url", help="Attach to an existing Chrome via CDP (e.g. http://127.0.0.1:9222)")
    web_p.add_argument("--no-browser", action="store_true", help="Start dashboard without launching Playwright immediately")

    run_p = sub.add_parser("run", help="Start monitoring Gemini sessions in CLI mode")
    run_p.add_argument("--mode", choices=["review", "direct"], help="Override operating mode")
    run_p.add_argument(
        "--provider",
        choices=["opencode_go", "openai_compatible"],
        help="Override LLM safety reviewer provider",
    )
    run_p.add_argument("--cdp-url", help="Attach to an existing Chrome via CDP (e.g. http://127.0.0.1:9222)")
    run_p.add_argument("--headless", action="store_true", help="Run Chromium in headless mode")
    run_p.add_argument("--dry-run", action="store_true", help="Log decisions without clicking or sending prompts")
    run_p.add_argument("--once", action="store_true", help="Run a single poll pass and exit")

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    _configure_logging(args.verbose)

    if args.command == "init":
        return _cmd_init(args)

    cfg = load_config(args.config)

    if args.command == "login":
        return asyncio.run(_cmd_login(cfg))

    if args.command == "inspect":
        return asyncio.run(_cmd_inspect(cfg))

    if args.command == "test-api":
        return asyncio.run(_cmd_test_api(cfg))

    if args.command == "web":
        if args.host:
            cfg.web.host = args.host
        if args.port:
            cfg.web.port = args.port
        if args.cdp_url:
            cfg.browser.cdp_url = args.cdp_url
        return asyncio.run(
            _cmd_web(cfg, config_path=args.config, auto_start_browser=not args.no_browser)
        )

    if args.command == "run":
        if args.mode:
            cfg.mode = args.mode
        if args.provider:
            cfg.llm.provider = args.provider
        if args.cdp_url:
            cfg.browser.cdp_url = args.cdp_url
        if args.headless:
            cfg.browser.headless = True
        if args.dry_run:
            cfg.dry_run = True
        return asyncio.run(_cmd_run(cfg, once=args.once))

    return 1


if __name__ == "__main__":
    sys.exit(main())
