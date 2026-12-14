"""Which reasoning efforts a nano-gpt model accepts, from its public catalogue.

The same rule as defaultReasoningEffort() in proxy/server.js, which covers the
calls the proxy makes itself; keep the two in step.
"""
import logging
import os
import re
import time
from typing import Optional
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger(__name__)

CATALOG_URL = os.environ.get("TEXT_CATALOG_URL") or "https://nano-gpt.com/api/v1/models?detailed=true"
TTL_SECONDS = 6 * 60 * 60
RETRY_SECONDS = 5 * 60

# A model id that already says whether to think (":thinking", ":reasoning-effort/…").
_ID_STATES_EFFORT_RE = re.compile(r"thinking|:reasoning-effort", re.IGNORECASE)

_efforts: Optional[dict] = None  # model id -> efforts it accepts
_next_fetch_at = 0.0


async def _fetch() -> list:
    async with httpx.AsyncClient(timeout=8.0) as client:
        response = await client.get(CATALOG_URL)
        response.raise_for_status()
        return response.json().get("data") or []


async def _load() -> None:
    global _efforts, _next_fetch_at
    if _efforts is not None:
        _next_fetch_at = time.monotonic() + RETRY_SECONDS  # others use the old copy meanwhile
    try:
        efforts = {}
        for m in await _fetch():
            model_id = m.get("id")
            if not model_id:
                continue
            accepted = (m.get("reasoning") or {}).get("supported_efforts") or m.get("reasoning_efforts") or []
            efforts[model_id] = accepted
            # Saved settings can hold an older vendor prefix (zai-org/ for z-ai/).
            efforts.setdefault(model_id.split("/")[-1], accepted)
        _efforts = efforts
        _next_fetch_at = time.monotonic() + TTL_SECONDS
    except Exception as e:
        logger.warning(f"Text model catalogue fetch failed: {e}")
        _next_fetch_at = time.monotonic() + RETRY_SECONDS


async def quiet_effort(api_base_url: str, model: str) -> Optional[str]:
    """The reasoning_effort for a call that doesn't need thinking: off where the
    model allows it, else its lowest. None leaves the request as it is."""
    if not model or urlsplit(api_base_url or "").netloc != urlsplit(CATALOG_URL).netloc:
        return None
    if _ID_STATES_EFFORT_RE.search(model):
        return None
    if time.monotonic() >= _next_fetch_at:
        await _load()
    known = _efforts or {}
    accepted = known.get(model) or known.get(model.split("/")[-1]) or []
    return next((effort for effort in ("none", "low") if effort in accepted), None)
