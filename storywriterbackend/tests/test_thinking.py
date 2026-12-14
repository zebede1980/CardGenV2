"""Who asks the model to think, and Story Writer's Continue, against a fake model.

Run from storywriterbackend/:
    uv run --python 3.12 --with-requirements requirements.txt --with pytest python -m pytest tests -q
"""
import asyncio
import json
import os
import tempfile

os.environ.setdefault("DATABASE_URL", f"sqlite:///{os.path.join(tempfile.mkdtemp(), 'test.db')}")
os.environ["INTERNAL_API_SECRET"] = "test-secret"

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.models import Base, SessionLocal, Settings, Story, StorySegment, User, engine
from app.routers import generation
from app.schemas import GenerateRequest
from app.services import gen_stream
from app.services.llm_service import LLMService, ReasoningChunk

HEADERS = {"X-User-Id": "1", "X-Internal-Secret": "test-secret"}
NANO = "https://nano-gpt.com/api/v1"
DEEPSEEK = "deepseek/deepseek-v4-pro-0813"
SSE_OK = b'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'


# ── What each call says about thinking ───────────────────────────────────────

def _send(model=DEEPSEEK, base=NANO, stream=True, refuse=None, **kwargs):
    """Run one call; returns (reply, request bodies). `refuse` maps a setting to
    the error the host gives while it is present."""
    seen = []

    def handler(request):
        body = json.loads(request.content)
        seen.append(body)
        for setting, message in (refuse or {}).items():
            if setting in body:
                return httpx.Response(400, json={"error": {"message": message}})
        if stream:
            return httpx.Response(200, content=SSE_OK, headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json={"choices": [{"message": {"content": "Hi"}}]})

    async def run():
        llm = LLMService(Settings(api_base_url=base, api_key="k", model=model, temperature=0.8))
        llm.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        return "".join([c async for c in llm.generate([{"role": "user", "content": "x"}], stream=stream, **kwargs)])

    return asyncio.run(run()), seen


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("model, effort", [
    (DEEPSEEK, "none"),
    ("z-ai/glm-5.3", "low"),
    ("zai-org/glm-5.3", "low"),  # an older vendor prefix in saved settings
    ("plain/model", None),
    ("not/listed", None),
    (DEEPSEEK + ":reasoning-effort/high", None),
    (DEEPSEEK + ":thinking", None),
])
def test_a_call_that_needs_no_thinking_says_so(model, effort, stream):
    reply, seen = _send(model, stream=stream)
    assert reply == "Hi" and len(seen) == 1
    assert seen[0].get("reasoning_effort") == effort


def test_a_call_that_asks_for_thinking_is_unchanged():
    assert _send(request_reasoning=True)[1][0]["reasoning_effort"] == "high"
    assert _send(request_reasoning=True, reasoning_effort="medium")[1][0]["reasoning_effort"] == "medium"


def test_thinking_switched_off_in_a_mode_beats_its_saved_effort():
    assert _send(request_reasoning=False, reasoning_effort="high")[1][0]["reasoning_effort"] == "none"


def test_other_providers_are_not_sent_the_setting():
    for base in ("https://openrouter.ai/api/v1", "https://example.test/v1"):
        assert "reasoning_effort" not in _send(base=base)[1][0]


@pytest.mark.parametrize("stream", [True, False])
def test_a_host_that_refuses_the_settings_is_asked_without_them(stream):
    reply, seen = _send(stream=stream, refuse={"reasoning_effort": "reasoning_effort is not supported",
                                               "max_tokens": "max_tokens must be <= 8192"})
    assert reply == "Hi" and len(seen) == 3
    assert "reasoning_effort" not in seen[2] and "max_tokens" not in seen[2]


def test_an_effort_that_was_asked_for_is_not_dropped_quietly():
    with pytest.raises(httpx.HTTPStatusError):
        _send(request_reasoning=True, refuse={"reasoning_effort": "reasoning_effort is not supported"})


def test_no_catalogue_means_no_setting_and_no_fetch_per_call(text_catalog, monkeypatch):
    fetches = []

    async def fetch():
        fetches.append(1)
        raise httpx.ConnectError("down")

    monkeypatch.setattr(text_catalog, "_fetch", fetch)
    for _ in range(3):
        reply, seen = _send()
        assert reply == "Hi" and "reasoning_effort" not in seen[0]
    assert len(fetches) == 1


# ── Continue ─────────────────────────────────────────────────────────────────

@pytest.fixture()
def client():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    with SessionLocal() as db:
        db.add(User(username="cardgen_1", password="x"))
        db.commit()
        db.add(Settings(user_id=1, api_key="k", api_base_url=NANO, model=DEEPSEEK, temperature=0.8, top_p=0.9,
                        context_window=8000))
        db.add(Story(user_id=1, title="The Salt Road", synopsis="A courier."))
        db.commit()
    app = FastAPI()
    app.include_router(generation.router, prefix="/api")
    with TestClient(app) as c:
        yield c


def _script(monkeypatch, *replies):
    """Each reply is a list of chunks; a number is a pause in seconds."""
    calls, queue = [], list(replies)

    async def generate(llm, messages, stream=False, **kwargs):
        calls.append({"messages": messages, "kwargs": kwargs})
        for item in queue.pop(0):
            if isinstance(item, (int, float)):
                await asyncio.sleep(item)
            elif getattr(llm, "closed", False):
                raise RuntimeError("the model connection was closed under a running part")
            elif isinstance(item, ReasoningChunk) and not kwargs.get("yield_reasoning"):
                continue
            else:
                yield item
        llm.finish_reason = "stop"

    async def close(llm):
        llm.closed = True

    monkeypatch.setattr(LLMService, "generate", generate)
    monkeypatch.setattr(LLMService, "close", close)
    return calls


def _continue(client):
    res = client.post("/api/generate/", json={"story_id": 1}, headers=HEADERS)
    assert res.status_code == 200
    events = [json.loads(b[6:]) for b in res.text.split("\n\n") if b.startswith("data: ")]
    return events, "".join(e["content"] for e in events if e["type"] == "chunk"), res.text


def _saved():
    with SessionLocal() as db:
        return [s.content for s in db.query(StorySegment).order_by(StorySegment.order_index)]


def test_continue_thinks_and_shows_only_the_story(client, monkeypatch):
    calls = _script(monkeypatch, [ReasoningChunk("Mira should "), ReasoningChunk("doubt him."), "\n\nThe lamp ", "went out."])
    events, shown, raw = _continue(client)
    assert calls[0]["kwargs"]["request_reasoning"] is True and calls[0]["kwargs"]["top_p"] == 0.9
    assert shown == "The lamp went out." and _saved() == ["The lamp went out."]
    assert "doubt him" not in raw and events[-1]["type"] == "done"


def test_continue_without_any_reasoning_still_works(client, monkeypatch):
    _script(monkeypatch, ["The ", "lamp ", "went out."])
    assert _continue(client)[1] == "The lamp went out." and _saved() == ["The lamp went out."]


def test_a_think_block_written_as_text_is_hidden_too(client, monkeypatch):
    _script(monkeypatch, ["<th", "ink>plan", " it</thi", "nk>\n", "The lamp ", "went out."])
    assert _continue(client)[1] == "The lamp went out." and _saved() == ["The lamp went out."]


def test_only_reasoning_is_followed_by_a_request_for_the_story(client, monkeypatch):
    calls = _script(monkeypatch, [ReasoningChunk("Plan.")], ["The lamp went out."])
    assert _continue(client)[1] == "The lamp went out." and _saved() == ["The lamp went out."]
    assert len(calls) == 2 and "next part of the story" in calls[1]["messages"][-1]["content"]


def test_nothing_at_all_is_an_error_not_an_empty_part(client, monkeypatch):
    _script(monkeypatch, [ReasoningChunk("Plan.")], [])
    events, shown, _ = _continue(client)
    assert events[-1]["type"] == "error" and shown == "" and _saved() == []


def test_the_phone_hears_something_while_the_model_thinks(client, monkeypatch):
    monkeypatch.setattr(gen_stream, "SSE_HEARTBEAT_SECONDS", 0.05)
    _script(monkeypatch, [ReasoningChunk("Plan."), 0.3, "The lamp went out."])
    _, shown, raw = _continue(client)
    assert raw.index(": ping\n\n") < raw.index("The lamp") and shown == "The lamp went out."


def test_a_part_is_saved_when_the_connection_drops_while_thinking(client, monkeypatch):
    _script(monkeypatch, [ReasoningChunk("Plan."), 0.2, "The lamp went out."])

    async def run():
        with SessionLocal() as db:
            res = await generation.generate_story_chunk(GenerateRequest(story_id=1), db, db.get(User, 1), None)
            await res.body_iterator.__anext__()
            waiting = asyncio.ensure_future(res.body_iterator.__anext__())
            await asyncio.sleep(0.05)
            waiting.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiting
            await asyncio.sleep(0.6)

    asyncio.run(run())
    assert _saved() == ["The lamp went out."]
