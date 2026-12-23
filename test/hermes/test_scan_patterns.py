"""test/fixtures/hermes-scan-patterns.json must hold every scan pattern of the
installed Hermes Agent that can block or question a plugin (#309), so a Hermes
update can't add a rule that test/plugin-hermes-scan.test.js doesn't know.

Skipped where Hermes isn't installed; the Hermes CI job runs it.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

try:
    from tools.skills_guard import THREAT_PATTERNS
except ImportError:
    THREAT_PATTERNS = None

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "hermes-scan-patterns.json"


@unittest.skipIf(THREAT_PATTERNS is None, "needs Hermes Agent")
class ScanPatterns(unittest.TestCase):
    def test_the_copy_has_every_blocking_pattern(self):
        copied = {
            (p["id"], p.get("original", p["pattern"]))
            for p in json.loads(FIXTURE.read_text(encoding="utf-8"))["patterns"]
        }
        missing = [
            pid for regex, pid, severity, category, *_ in THREAT_PATTERNS
            if (severity == "critical" or (category == "injection" and severity == "high"))
            and (pid, regex if isinstance(regex, str) else regex.pattern) not in copied
        ]
        self.assertEqual(missing, [])

    def test_the_copy_is_valid(self):
        for p in json.loads(FIXTURE.read_text(encoding="utf-8"))["patterns"]:
            re.compile(p.get("original", p["pattern"]))


if __name__ == "__main__":
    unittest.main()
