"""Keep the current work and its photos on this computer."""

import hashlib
import json
import os
import re
import threading
from pathlib import Path

_KINDS = {b"\x89PNG": "image/png", b"\xff\xd8\xff": "image/jpeg", b"RIFF": "image/webp", b"GIF8": "image/gif"}


def _write(path: Path, data: bytes) -> None:
    """Replace a file in one step, so a crash never leaves half of it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".new")
    with open(temporary, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, path)


def version(text: bytes) -> str:
    return f'"{hashlib.sha256(text).hexdigest()}"'


class Store:
    def __init__(self, folder: Path):
        self._project = folder / "project.json"
        self._photos = folder / "photos"
        self._saving = threading.Lock()

    def load(self) -> bytes:
        return self._project.read_bytes() if self._project.exists() else b"null"

    def save(self, text: bytes, replaces: str | None) -> bool:
        """Save, but only over the version the page has seen."""
        json.loads(text)
        with self._saving:
            if replaces != version(self.load()):
                return False
            _write(self._project, text)
            return True

    def add_photo(self, data: bytes) -> str | None:
        """Returns the photo's name, or None if this is not a photo."""
        if not _kind(data):
            return None
        sha = hashlib.sha256(data).hexdigest()
        if not (self._photos / sha).exists():
            _write(self._photos / sha, data)
        return sha

    def photo(self, sha: str) -> tuple[bytes, str] | None:
        if not re.fullmatch(r"[0-9a-f]{64}", sha) or not (self._photos / sha).exists():
            return None
        data = (self._photos / sha).read_bytes()
        return data, _kind(data)

    def forget_unused_photos(self) -> None:
        used = self.load().decode()
        for photo in self._photos.glob("*"):
            if photo.name not in used:
                photo.unlink()


def _kind(data: bytes) -> str | None:
    return next((kind for magic, kind in _KINDS.items() if data.startswith(magic)), None)
