"""Generate localized desktop manifests and icon cache-bust metadata for nginx.

Selkies 2.3+ embeds its HTML5 web client inside the binary and serves its icons
from `--ui-icon`. nginx rewrites the entry page's title, manifest link and icon
cache-bust query string with `sub_filter` and serves the English and Chinese
web-app manifests generated here.
"""
import hashlib
import json
import struct
import sys
from pathlib import Path


def fail(message):
    sys.exit(f"brand-selkies: {message}")


def png_dimensions(data):
    """Read (width, height) from a PNG's IHDR chunk without third-party libs."""
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        fail("logo is not a valid PNG file")
    width, height = struct.unpack(">II", data[16:24])
    if width <= 0 or height <= 0:
        fail(f"invalid PNG dimensions: {width}x{height}")
    return width, height


def main():
    if len(sys.argv) != 3:
        fail("usage: brand-selkies.py <logo.png> <output-dir>")
    logo = Path(sys.argv[1])
    out_dir = Path(sys.argv[2])
    png = logo.read_bytes()
    width, height = png_dimensions(png)
    version = hashlib.sha256(png).hexdigest()[:12]

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "version").write_text(f"{version}\n", encoding="utf-8")

    # Extra desktop resources belong under assets/ so nested console prefixes stay usable.
    base_manifest = {
        "display": "fullscreen",
        "background_color": "#000000",
        "theme_color": "#000000",
    }
    for filename, base, lang, title in (
        ("manifest.json", "", "en-US", "Browser"),
        ("manifest.zh-CN.json", "../", "zh-CN", "浏览器"),
    ):
        localized = {
            **base_manifest,
            "lang": lang,
            "name": title,
            "short_name": title,
            "start_url": base or ".",
            "icons": [{
                "src": f"{base}icon.png?v={version}",
                "sizes": f"{width}x{height}",
                "type": "image/png",
            }],
        }
        (out_dir / filename).write_text(
            json.dumps(localized, ensure_ascii=False), encoding="utf-8"
        )


if __name__ == "__main__":
    main()
