"""Set the bundled Selkies web client's tab, touch and installed-app metadata."""
import hashlib
import json
import sys
from importlib.resources import files
from pathlib import Path

from PIL import Image


def fail(message):
    sys.exit(f"brand-selkies: {message} — adapt patches/brand-selkies.py to this Selkies release")


def replace_once(text, old, new, what):
    """Replace the one place the upstream client has `old`; a release that
    moved or reworded it fails the image build instead of shipping unbranded."""
    count = text.count(old)
    if count != 1:
        fail(f"Selkies' index.html has {count} occurrences of {what} ({old!r}), expected 1")
    return text.replace(old, new)


web = files("selkies.selkies_web")
logo = Path(sys.argv[1])
png = logo.read_bytes()
(web / "icon.png").write_bytes(png)
with Image.open(logo) as image:
    image.resize((512, 512), Image.Resampling.LANCZOS).save(web / "icon-512.png")
    image.save(web / "favicon.ico")

# Give browsers that cached the upstream icons a fresh URL when the artwork changes.
version = hashlib.sha256(png).hexdigest()[:12]
index = web / "index.html"
html = replace_once(index.read_text(), "<title>Selkies</title>", "<title>Browser</title>", "the tab title")
chinese_manifest = "assets/manifest.zh-CN.json"
html = replace_once(html, 'rel="manifest"', f'rel="manifest" data-zh-href="{chinese_manifest}"', "the manifest link")
for name in ("icon.png", "icon-512.png"):
    html = replace_once(html, f'href="{name}"', f'href="{name}?v={version}"', f"the {name} link")
index.write_text(html)

manifest = json.loads((web / "manifest.json").read_text())
if not isinstance(manifest.get("icons"), list) or not manifest["icons"]:
    fail("Selkies' manifest.json lists no icons")
# Extra desktop resources belong under assets/ so nested console prefixes stay usable.
for filename, base, lang, title in (("manifest.json", "", "en-US", "Browser"),
                                    (chinese_manifest, "../", "zh-CN", "浏览器")):
    icons = [{**icon, "src": f"{base}{icon['src']}?v={version}"} for icon in manifest["icons"]]
    localized = {**manifest, "lang": lang, "name": title, "short_name": title,
                 "start_url": base or ".", "icons": icons}
    (web / filename).write_text(json.dumps(localized, ensure_ascii=False))
