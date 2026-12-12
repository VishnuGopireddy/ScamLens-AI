"""Health and readiness checks."""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Dict, Tuple

from scamlens import __version__
from scamlens.ai.factory import get_ai_client
from scamlens.core.config import get_settings

_REACHABILITY_TTL_SEC = 30.0
_REACHABILITY_CACHE: Dict[Tuple[str, str, str, bool], Tuple[float, Dict[str, Any]]] = {}


def clear_health_caches() -> None:
    """Clear cached zero-token AI reachability checks."""
    _REACHABILITY_CACHE.clear()


def _get_ai_reachability(force_refresh: bool = False) -> Dict[str, Any]:
    client = get_ai_client()
    cache_key = (
        getattr(client, "provider", ""),
        getattr(client, "base_url", ""),
        getattr(client, "model", ""),
        bool(getattr(client, "api_key", "")),
    )
    now = time.monotonic()
    if not force_refresh and cache_key in _REACHABILITY_CACHE:
        cached_at, cached_val = _REACHABILITY_CACHE[cache_key]
        if (now - cached_at) < _REACHABILITY_TTL_SEC:
            return dict(cached_val)

    if hasattr(client, "check_reachability"):
        result = client.check_reachability(timeout=2.0)
    else:
        result = {
            "reachable": True,
            "status": "unknown",
            "label": "Configured",
            "detail": "Configured AI client does not implement reachability probing.",
            "zero_token_check": True,
        }
    _REACHABILITY_CACHE[cache_key] = (now, result)
    return dict(result)


def health_check(force_refresh: bool = False) -> Dict[str, Any]:
    """Return system status, AI configuration, zero-token reachability, and Gmail readiness."""
    settings = get_settings()
    project_root = Path(__file__).resolve().parents[4]

    cred_path = Path(settings.gmail_credentials_file)
    if not cred_path.is_absolute():
        cred_path = project_root / cred_path

    token_path = Path(settings.gmail_token_file)
    if not token_path.is_absolute():
        token_path = project_root / token_path

    active_model = settings.custom_ai_model
    if settings.default_ai_provider == "groq":
        active_model = settings.groq_model
    elif settings.default_ai_provider == "gemini":
        active_model = settings.gemini_model
    elif settings.default_ai_provider == "openai":
        active_model = settings.openai_model
    elif settings.default_ai_provider == "vllm" and settings.vllm_model:
        active_model = settings.vllm_model

    reachability = _get_ai_reachability(force_refresh=force_refresh)

    return {
        "status": "healthy",
        "service": "scamlens-ai",
        "version": __version__,
        "environment": settings.app_env,
        "mock_intelligence": settings.use_mock_intelligence,
        "enable_pii_redaction": settings.enable_pii_redaction,
        "ai_provider": settings.default_ai_provider,
        "ai_model": active_model,
        "ai_reachability": reachability,
        "gmail_credentials_configured": cred_path.is_file(),
        "gmail_token_present": token_path.is_file(),
    }
