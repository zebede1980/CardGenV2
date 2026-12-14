import pytest

# Shapes copied from nano-gpt's live catalogue, 2026-12-14.
CATALOG = [
    {"id": "deepseek/deepseek-v4-pro-0813", "reasoning": {"supported_efforts": ["none", "low", "high"]}},
    {"id": "z-ai/glm-5.3", "reasoning": {"supported_efforts": ["low", "high"]}},
    {"id": "plain/model"},
]


@pytest.fixture(autouse=True)
def text_catalog(monkeypatch):
    """No test asks the real nano-gpt which efforts a model takes."""
    from app.services import text_catalog as tc  # after the test module has set DATABASE_URL

    async def fetch():
        return CATALOG

    monkeypatch.setattr(tc, "_fetch", fetch)
    monkeypatch.setattr(tc, "_efforts", None)
    monkeypatch.setattr(tc, "_next_fetch_at", 0.0)
    return tc
