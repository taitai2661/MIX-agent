"""Aggregation maths for the usage dashboard (no database required)."""

from datetime import date

from mix_agent.api.usage_report import build_usage_report, hit_ratio


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _FakeDB:
    """Answers the three aggregation queries in the order the report issues them."""

    def __init__(self, group_rows, provider_rows, day_rows):
        self._results = [_Result(group_rows), _Result(provider_rows), _Result(day_rows)]

    def scalars(self, _statement):
        return []

    def execute(self, _statement):
        return self._results.pop(0)


def test_hit_ratio_is_none_without_prompt_tokens():
    assert hit_ratio(0, 0) is None
    assert hit_ratio(800, 200) == 0.8


def test_report_exposes_the_cache_split_per_group_provider_and_day():
    group_rows = [
        (
            "model-1",
            "provider-1",
            "chat",
            2,  # requests
            2000,  # input
            300,  # output
            1500,  # cached
            2300,  # total
            400,  # cache write
            500,  # uncached input
            0.00234,  # cost
            2,  # priced
            0,  # estimated
            1,  # manual
            1,  # known source
            0,  # subscription
        )
    ]
    provider_rows = [("provider-1", 2, 2000, 300, 1500, 2300, 400, 500, 0.00234, 2, 0)]
    day_rows = [(date(2026, 12, 23), 2, 2000, 300, 1500, 2300, 400, 500, 0.00234, 2)]
    report = build_usage_report(_FakeDB(group_rows, provider_rows, day_rows), "owner-1", 30)

    group = report["groups"][0]
    assert group["cached_tokens"] == 1500
    assert group["cache_write_tokens"] == 400
    assert group["uncached_input_tokens"] == 500
    assert group["cache_hit_ratio"] == 0.75
    assert group["pricing_source"] == "manual"

    provider = report["providers"][0]
    assert provider["cache_hit_ratio"] == 0.75

    day = report["days"][0]
    assert day["cached_tokens"] == 1500
    assert day["cache_hit_ratio"] == 0.75

    total = report["total"]
    assert total["cached_tokens"] == 1500
    assert total["cache_write_tokens"] == 400
    assert total["cache_hit_ratio"] == 0.75
    assert total["unpriced_requests"] == 0


def test_report_keeps_unpriced_groups_unpriced():
    group_rows = [
        ("model-2", "provider-2", "chat", 1, 10, 5, 0, 15, 0, 10, 0.0, 0, 0, 0, 0, 0),
    ]
    report = build_usage_report(
        _FakeDB(group_rows, [("provider-2", 1, 10, 5, 0, 15, 0, 10, 0.0, 0, 0)], []), "owner-1", 30
    )
    assert report["total"]["cost_usd"] is None
    assert report["total"]["unpriced_requests"] == 1
    assert report["total"]["cache_hit_ratio"] == 0.0
    assert report["groups"][0]["unpriced"] is True
