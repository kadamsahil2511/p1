"""Repo-root runtime paths. An environment variable overrides the default."""

import os
from pathlib import Path


def repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _override(name: str) -> Path | None:
    value = os.getenv(name, "").strip()
    return Path(value) if value else None


def env_file() -> Path:
    return _override("P1_ENV_FILE") or (repo_root() / ".env")


def data_dir() -> Path:
    chosen = _override("P1_DATA_DIR") or _override("DATA_DIR")
    if chosen is None:
        return repo_root() / "data"
    return chosen if chosen.is_absolute() else repo_root() / chosen


def default_sources_file() -> Path:
    return _override("P1_DEFAULT_SOURCES") or (Path(__file__).resolve().parent / "data" / "default_sources.json")


def kb_file() -> Path:
    return _override("P1_KB_PATH") or (Path(__file__).resolve().parent / "data" / "codegenius_kb.json")
