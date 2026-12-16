from __future__ import annotations

import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "generate-ts-api.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("generate_ts_api", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class GenerateTsApiTest(unittest.TestCase):
    def test_generated_file_matches_openapi_contract_and_detects_drift(self):
        mod = _load_module()
        self.assertEqual(0, mod.main(["--check"]))

        with TemporaryDirectory() as tmp:
            out = Path(tmp) / "generated.ts"
            self.assertEqual(0, mod.main(["--output", str(out)]))
            self.assertEqual(0, mod.main(["--check", "--output", str(out)]))
            text = out.read_text(encoding="utf-8")
            self.assertIn("export interface ChatResponseDTO", text)
            self.assertIn("export interface MerchantInsightsResponseDTO", text)
            self.assertIn("export interface ErrorResponse", text)
            self.assertIn("traceId?: string | null;", text)
            self.assertIn("details?: Record<string, unknown> | null;", text)
            self.assertIn("export interface ApiEndpoints", text)
            self.assertIn("'/api/v1/products/{productId}/favorite'", text)
            self.assertIn("response: null;", text)
            self.assertIn("response: OrderResponseDTO;", text)

            out.write_text(text + "\n// manual drift\n", encoding="utf-8")
            self.assertEqual(1, mod.main(["--check", "--output", str(out)]))


if __name__ == "__main__":
    unittest.main()
