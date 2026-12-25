import asyncio

from mix_agent.api import routes_messages
from mix_agent.db.models import ModelUsageEvent
from mix_agent.db.session import SessionLocal
from mix_agent.providers.adapters import Adapter
from mix_agent.runs import engine, engine_provider
from sqlalchemy import select


def make_model(
    signed,
    monkeypatch,
    pricing=None,
    model_id="priced",
    *,
    preset_id="openai",
    provider_name=None,
    api_key="test-key",
):
    async def no_models(self):
        return []

    monkeypatch.setattr(Adapter, "list_models", no_models)
    created = signed.post(
        "/api/v1/providers",
        json={
            "name": provider_name or preset_id,
            "preset_id": preset_id,
            "base_url": "",
            "api_key": api_key,
            "allow_private": True,
        },
    )
    assert created.status_code == 200, created.text
    provider = created.json()
    data = {
        "provider_id": provider["id"],
        "model_id": model_id,
        "capabilities": {},
        "context_window": 20000,
    }
    if pricing is not None:
        data["pricing_override"] = pricing
    model = signed.post("/api/v1/models", json=data)
    assert model.status_code == 200, model.text
    return model.json()["id"], provider


def _drive(signed, monkeypatch, model_id, usage, key):
    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    conversation = signed.post("/api/v1/conversations", json={}).json()["id"]
    queued = signed.post(
        f"/api/v1/conversations/{conversation}/messages",
        json={"model_id": model_id, "content": "hello", "mode": "chat"},
        headers={"Idempotency-Key": key},
    )
    assert queued.status_code == 200, queued.text

    class FakeAdapter:
        def __init__(self, provider, secret):
            pass

        async def stream(self, model, history, tools, mode, settings):
            yield {"kind": "text", "text": "hello"}
            yield {
                "kind": "response",
                "message": {"role": "assistant", "content": "hello"},
                "tool_calls": [],
                "usage": usage,
            }

    monkeypatch.setattr(engine_provider, "Adapter", FakeAdapter)
    asyncio.run(engine.drive(queued.json()["run_id"]))
    return queued.json()["run_id"]


def test_usage_recorded_and_reported_with_cost(signed, monkeypatch):
    model_id, _ = make_model(
        signed, monkeypatch, {"input": 3, "output": 15, "cache_read": 0.3}, model_id="priced-cost"
    )
    _drive(signed, monkeypatch, model_id, {"input_tokens": 1000, "output_tokens": 2000}, "usage-cost")
    with SessionLocal() as db:
        event = db.scalar(
            select(ModelUsageEvent).where(ModelUsageEvent.data["model_id"].as_string() == "priced-cost")
        )
        assert event.data["input_tokens"] == 1000
        assert event.data["output_tokens"] == 2000
        assert event.data["input_source"] == "provider"
        assert event.data["pricing_source"] == "manual"
        assert event.data["cost_usd"] == 0.033
    usage = signed.get("/api/v1/settings/usage?days=30")
    assert usage.status_code == 200, usage.text
    body = usage.json()
    assert body["total"]["requests"] == 1
    assert body["total"]["input_tokens"] == 1000
    assert body["total"]["output_tokens"] == 2000
    assert body["total"]["cost_usd"] == 0.033
    group = next(item for item in body["groups"] if item["model_id"] == "priced-cost")
    assert group["pricing_source"] == "manual"
    assert group["unpriced"] is False


def test_unpriced_usage_is_reported_separately(signed, monkeypatch):
    model_id, _ = make_model(signed, monkeypatch, model_id="priced-unknown")
    _drive(signed, monkeypatch, model_id, {"input_tokens": 10, "output_tokens": 5}, "usage-unknown")
    usage = signed.get("/api/v1/settings/usage?days=30")
    assert usage.status_code == 200, usage.text
    body = usage.json()
    assert body["total"]["cost_usd"] is None
    assert body["total"]["unpriced_requests"] == 1
    group = next(item for item in body["groups"] if item["model_id"] == "priced-unknown")
    assert group["unpriced"] is True
    assert group["cost_usd"] is None


def test_usage_reports_provider_breakdown_with_names(signed, monkeypatch):
    model_key, provider = make_model(
        signed,
        monkeypatch,
        {"input": 1, "output": 2},
        model_id="nvidia/nemotron-super",
        preset_id="nvidia-nim",
        provider_name="NVIDIA NIM",
        api_key="nim-key",
    )
    provider_key = provider["id"]
    _drive(signed, monkeypatch, model_key, {"input_tokens": 100, "output_tokens": 50}, "usage-provider")
    usage = signed.get("/api/v1/settings/usage?days=30")
    assert usage.status_code == 200, usage.text
    body = usage.json()
    row = next((item for item in body["providers"] if item["provider_id"] == provider_key), None)
    assert row is not None, body.get("providers")
    assert row["provider_name"] == "NVIDIA NIM"
    assert row["requests"] == 1
    assert row["input_tokens"] == 100
    assert row["output_tokens"] == 50
    assert row["total_tokens"] == 150
    assert row["unpriced"] is False
    # 100 input * $1/M + 50 output * $2/M = $0.0002
    assert abs(row["cost_usd"] - 0.0002) < 1e-9
    group = next(item for item in body["groups"] if item["model_id"] == "nvidia/nemotron-super")
    assert group["provider_name"] == "NVIDIA NIM"
    assert group["mode"] == "chat"


def test_subscription_usage_is_labeled_not_unpriced(signed, monkeypatch):
    model_key, provider = make_model(
        signed,
        monkeypatch,
        {"input": 1, "output": 2},
        model_id="glm-5.3-flash",
        preset_id="opencode-go",
        provider_name="OpenCode Go",
        api_key="go-key",
    )
    assert provider["data"]["billing_mode"] == "subscription"
    provider_key = provider["id"]
    _drive(signed, monkeypatch, model_key, {"input_tokens": 100, "output_tokens": 50}, "usage-sub")
    body = signed.get("/api/v1/settings/usage?days=30").json()
    assert body["total"]["subscription_requests"] == 1
    assert body["total"]["unpriced_requests"] == 0
    group = next(item for item in body["groups"] if item["model_id"] == "glm-5.3-flash")
    assert group["subscription"] is True
    assert group["pricing_source"] == "subscription"
    assert group["unpriced"] is False
    assert group["cost_usd"] == 0.0
    row = next(item for item in body["providers"] if item["provider_id"] == provider_key)
    assert row["subscription"] is True
    assert row["unpriced"] is False


def test_mixed_subscription_and_metered_group_does_not_collapse_to_subscription(signed, monkeypatch):
    model_key, provider = make_model(
        signed,
        monkeypatch,
        {"input": 1, "output": 2},
        model_id="mixed-metered",
        preset_id="opencode-go",
        provider_name="Go then metered",
        api_key="go-key",
    )
    provider_key = provider["id"]
    _drive(signed, monkeypatch, model_key, {"input_tokens": 100, "output_tokens": 50}, "usage-mix-1")

    # Switching the same provider row to a metered preset keeps the group key
    # (model, provider, mode) unchanged but records a metered event next.
    switched = signed.patch(
        f"/api/v1/providers/{provider_key}",
        json={"name": "Go then metered", "preset_id": "openrouter", "base_url": ""},
    )
    assert switched.status_code == 200, switched.text
    _drive(signed, monkeypatch, model_key, {"input_tokens": 1000, "output_tokens": 2000}, "usage-mix-2")

    body = signed.get("/api/v1/settings/usage?days=30").json()
    assert body["total"]["requests"] == 2
    assert body["total"]["subscription_requests"] == 1
    assert body["total"]["unpriced_requests"] == 0
    # 1000 input * $1/M + 2000 output * $2/M = $0.005 (subscription adds $0)
    assert abs(body["total"]["cost_usd"] - 0.005) < 1e-9
    group = next(item for item in body["groups"] if item["model_id"] == "mixed-metered")
    assert group["requests"] == 2
    assert group["subscription"] is False
    assert group["unpriced"] is False
    assert group["pricing_source"] == "manual"
    assert abs(group["cost_usd"] - 0.005) < 1e-9
    row = next(item for item in body["providers"] if item["provider_id"] == provider_key)
    assert row["requests"] == 2
    assert row["subscription"] is False
    assert row["unpriced"] is False
    assert abs(row["cost_usd"] - 0.005) < 1e-9


def test_mixed_unpriced_rows_are_not_masked_by_subscription_or_priced_events(signed, monkeypatch):
    model_key, provider = make_model(
        signed,
        monkeypatch,
        model_id="mixed-unpriced",
        preset_id="opencode-go",
        provider_name="Sub and unpriced",
        api_key="go-key",
    )
    provider_key = provider["id"]
    _drive(signed, monkeypatch, model_key, {"input_tokens": 100, "output_tokens": 50}, "usage-unpriced-1")

    switched = signed.patch(
        f"/api/v1/providers/{provider_key}",
        json={"name": "Sub and unpriced", "preset_id": "openrouter", "base_url": ""},
    )
    assert switched.status_code == 200, switched.text
    _drive(signed, monkeypatch, model_key, {"input_tokens": 10, "output_tokens": 5}, "usage-unpriced-2")

    # Give the model a manual price for one more event in the same group.
    priced = signed.patch(
        f"/api/v1/models/{model_key}",
        json={"pricing_override": {"input": 1, "output": 2}},
    )
    assert priced.status_code == 200, priced.text
    _drive(signed, monkeypatch, model_key, {"input_tokens": 1000, "output_tokens": 2000}, "usage-unpriced-3")

    body = signed.get("/api/v1/settings/usage?days=30").json()
    assert body["total"]["requests"] == 3
    assert body["total"]["subscription_requests"] == 1
    assert body["total"]["priced_requests"] == 2
    assert body["total"]["unpriced_requests"] == 1
    group = next(item for item in body["groups"] if item["model_id"] == "mixed-unpriced")
    assert group["requests"] == 3
    assert group["subscription"] is False
    assert group["unpriced"] is True
    assert group["pricing_source"] == "manual"
    assert abs(group["cost_usd"] - 0.005) < 1e-9
    row = next(item for item in body["providers"] if item["provider_id"] == provider_key)
    assert row["requests"] == 3
    assert row["subscription"] is False
    assert row["unpriced"] is True
    assert abs(row["cost_usd"] - 0.005) < 1e-9


def test_prompt_cache_reads_are_recorded_and_reported(signed, monkeypatch):
    """A Responses-shaped payload must not report every cache hit as zero."""
    model_id, _ = make_model(
        signed,
        monkeypatch,
        {"input": 3, "output": 15, "cache_read": 0.3, "cache_write": 3.75},
        model_id="cached-model",
    )
    _drive(
        signed,
        monkeypatch,
        model_id,
        {
            "input_tokens": 1000,
            "output_tokens": 100,
            "input_tokens_details": {"cached_tokens": 800},
        },
        "usage-cache-read",
    )
    body = signed.get("/api/v1/settings/usage?days=30").json()
    assert body["total"]["cached_tokens"] == 800
    assert body["total"]["uncached_input_tokens"] == 200
    assert body["total"]["cache_hit_ratio"] == 0.8
    # 200 uncached * $3/M + 800 cached * $0.3/M + 100 output * $15/M.
    assert abs(body["total"]["cost_usd"] - 0.00234) < 1e-9
    # The daily series carries the cache split so a trend is visible.
    assert body["days"][-1]["cached_tokens"] == 800
    assert body["days"][-1]["cache_hit_ratio"] == 0.8


def test_anthropic_cache_writes_are_priced_without_double_counting(signed, monkeypatch):
    model_id, _ = make_model(
        signed,
        monkeypatch,
        {"input": 3, "output": 15, "cache_read": 0.3, "cache_write": 3.75},
        model_id="anthropic-cached",
    )
    _drive(
        signed,
        monkeypatch,
        model_id,
        {
            "input_tokens": 1000,
            "output_tokens": 100,
            "cache_read_input_tokens": 5000,
            "cache_creation_input_tokens": 2000,
        },
        "usage-cache-write",
    )
    body = signed.get("/api/v1/settings/usage?days=30").json()
    assert body["total"]["cached_tokens"] == 5000
    assert body["total"]["cache_write_tokens"] == 2000
    # Anthropic's input_tokens is already the uncached remainder.
    assert body["total"]["uncached_input_tokens"] == 1000
    # 1000 * $3/M + 5000 * $0.3/M + 2000 * $3.75/M + 100 * $15/M.
    assert abs(body["total"]["cost_usd"] - 0.0135) < 1e-9


def test_run_usage_endpoint_reports_the_cache_share(signed, monkeypatch):
    model_id, _ = make_model(
        signed,
        monkeypatch,
        {"input": 3, "output": 15, "cache_read": 0.3},
        model_id="run-cached",
    )
    run_id = _drive(
        signed,
        monkeypatch,
        model_id,
        {"input_tokens": 1000, "output_tokens": 100, "prompt_tokens_details": {"cached_tokens": 750}},
        "usage-run-cache",
    )
    response = signed.get(f"/api/v1/runs/{run_id}/usage")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run_id"] == run_id
    assert body["requests"] == 1
    assert body["cached_tokens"] == 750
    assert body["uncached_input_tokens"] == 250
    assert body["cache_hit_ratio"] == 0.75
    assert body["steps"][0]["cache_hit_ratio"] == 0.75
