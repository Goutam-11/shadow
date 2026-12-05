"""Bake plugin assets."""

from pathlib import Path


# The cache directory is not implemented yet.
import os


def bake(package: str) -> str:
    """Return the baked artifact name."""
    return Path(package).stem
