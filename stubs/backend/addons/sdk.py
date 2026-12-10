"""Paperdana 애드온 SDK 스텁 (단독 개발·테스트용)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter


class AddonRouter(APIRouter):
    def __init__(self, addon_id: str):
        super().__init__(prefix=f"/api/x/{addon_id}", tags=[f"addon:{addon_id}"])
        self.route_levels: dict[tuple[str, str], Any] = {}

    def _register(self, method: str, path: str, level: Any = None, **kwargs: Any):
        self.route_levels[(method.upper(), path)] = level
        return getattr(super(), method.lower())(path, **kwargs)

    def get(self, path: str, *, level: Any = None, **kwargs: Any):
        return self._register("GET", path, level=level, **kwargs)

    def post(self, path: str, *, level: Any = None, **kwargs: Any):
        return self._register("POST", path, level=level, **kwargs)

    def put(self, path: str, *, level: Any = None, **kwargs: Any):
        return self._register("PUT", path, level=level, **kwargs)

    def delete(self, path: str, *, level: Any = None, **kwargs: Any):
        return self._register("DELETE", path, level=level, **kwargs)


class Sdk:
    def __init__(self, addon_id: str):
        self.addon_id = addon_id

    def router(self) -> AddonRouter:
        return AddonRouter(self.addon_id)

    def library_dir(self, create: bool = True) -> Path:
        p = Path(".") / ".sdk_library" / self.addon_id
        if create:
            p.mkdir(parents=True, exist_ok=True)
        return p

    def pc_dir(self, create: bool = True) -> Path:
        p = Path(".") / ".sdk_pc" / self.addon_id
        if create:
            p.mkdir(parents=True, exist_ok=True)
        return p
