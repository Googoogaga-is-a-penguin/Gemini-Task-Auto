import os
import tempfile
import unittest
from pathlib import Path

from gemini_guardian.config import load_config


class TestConfig(unittest.TestCase):
    def test_load_and_expand_env_opencode_go(self):
        yaml_text = """
mode: review
llm:
  provider: opencode_go
  opencode_go:
    api_key: "${TEST_OC_KEY}"
    base_url: "https://opencode.ai/zen/go/v1/"
    model: "kimi-k2.7-code"
"""
        os.environ["TEST_OC_KEY"] = "oc-secret-123"
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "config.yaml"
                cfg_path.write_text(yaml_text, encoding="utf-8")
                cfg = load_config(cfg_path)
                cfg.validate()
                self.assertEqual(cfg.llm.provider, "opencode_go")
                self.assertEqual(cfg.llm.opencode_go.api_key, "oc-secret-123")
                self.assertEqual(cfg.llm.opencode_go.base_url, "https://opencode.ai/zen/go/v1")
        finally:
            os.environ.pop("TEST_OC_KEY", None)

    def test_load_openai_compatible_and_validate(self):
        yaml_text = """
mode: review
llm:
  provider: openai_compatible
  openai_compatible:
    api_key: "sk-test-xyz"
    base_url: "https://api.openai.com/v1"
    model: "gpt-4o-mini"
"""
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.yaml"
            cfg_path.write_text(yaml_text, encoding="utf-8")
            cfg = load_config(cfg_path)
            cfg.validate()
            self.assertEqual(cfg.llm.provider, "openai_compatible")
            self.assertEqual(cfg.llm.openai_compatible.model, "gpt-4o-mini")

    def test_direct_mode_allows_missing_api_key(self):
        yaml_text = """
mode: direct
llm:
  provider: opencode_go
  opencode_go:
    api_key: ""
"""
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.yaml"
            cfg_path.write_text(yaml_text, encoding="utf-8")
            cfg = load_config(cfg_path)
            cfg.validate()
            self.assertEqual(cfg.mode, "direct")


if __name__ == "__main__":
    unittest.main()
