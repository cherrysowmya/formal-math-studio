import json
from pathlib import Path
import re
import runpy
import tempfile
import unittest
from unittest.mock import patch


class PagesTests(unittest.TestCase):
    def test_preview_packages_only_public_assets_and_never_loads_local_credentials(self):
        root = Path(__file__).resolve().parents[1]
        builder = runpy.run_path(str(root / "scripts/build-pages.py"))["build"]
        with tempfile.TemporaryDirectory() as tmp, patch("formal_math.credentials._read", side_effect=AssertionError("Must not read local credentials")):
            builder(tmp)
            output = Path(tmp)
            html = (output / "index.html").read_text()
            self.assertIn('name="formal-math-mode" content="preview"', html)
            assets = {"index.html", "app.js", "styles.css", "preview-config.json", ".nojekyll",
                      "clash-display-regular.woff2", "clash-display-medium.woff2", "bricolage-grotesque-medium.ttf"}
            for attr, stem, extension in (("href", "styles", "css"), ("src", "app", "js")):
                match = re.search(rf'{attr}="\./({stem}\.[a-f0-9]{{16}}\.{extension})"', html)
                self.assertIsNotNone(match, f"Expected a versioned {stem} asset")
                filename = match[1]
                self.assertEqual((output / filename).read_bytes(), (output / f"{stem}.{extension}").read_bytes())
                assets.add(filename)
            self.assertEqual({p.name for p in output.iterdir()}, assets)
            config = json.loads((output / "preview-config.json").read_text())
            self.assertTrue(all(not p["key_configured"] and p["key_source"] is None for p in config["providers"].values()))
            self.assertNotIn("env_file", str(config))


if __name__ == "__main__":
    unittest.main()
