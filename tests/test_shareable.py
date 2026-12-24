"""Nothing personal may ever be part of what gets shared."""

import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
SIGNATURE = ROOT / "personal" / "signature" / "signature.svg"


def tracked():
    out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, text=True, check=True)
    return [ROOT / name for name in out.stdout.split("\0") if name]


def test_the_personal_folder_is_not_tracked():
    assert not [p for p in tracked() if "personal" in p.relative_to(ROOT).parts]


def test_no_shared_file_contains_the_signature():
    if not SIGNATURE.exists():
        pytest.skip("no signature here")
    path = "".join(re.findall(r'\bd="([^"]*)"', SIGNATURE.read_text()))
    assert len(path) > 1000
    pieces = {path[i : i + 40] for i in range(0, len(path) - 40, 40)}
    for file in tracked():
        if not file.exists():
            continue
        text = file.read_bytes().decode("utf-8", "ignore")
        windows = {text[i : i + 40] for i in range(len(text) - 39)}
        assert not pieces & windows, file


def test_the_signature_has_no_page_frame():
    if not SIGNATURE.exists():
        pytest.skip("no signature here")
    text = SIGNATURE.read_text()
    assert "<rect" not in text
    assert text.count("<path") == 7


def test_fonts_are_bundled_with_their_licences():
    fonts = ROOT / "plotterey" / "web" / "fonts"
    css = (fonts / "fonts.css").read_text()
    files = re.findall(r'url\("([^"]+)"\)', css)
    assert files
    assert all((fonts / f).stat().st_size > 5000 for f in files)
    assert "http" not in css
    assert len(list(fonts.glob("*OFL*.txt"))) == 2
