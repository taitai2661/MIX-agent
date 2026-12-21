"""Phase timing stays invisible unless it is explicitly enabled."""

import logging

from mix_agent.runs import perf


def test_disabled_timer_does_not_log(monkeypatch, caplog):
    monkeypatch.setattr(perf, "ENABLED", False)
    timer = perf.StepTimer("run-1", 1)

    with caplog.at_level(logging.INFO, logger="mix_agent.perf.run"):
        timer.mark("tools")

    assert [r for r in caplog.records if r.name == "mix_agent.perf.run"] == []


def test_enabled_timer_reports_each_phase(monkeypatch, caplog):
    monkeypatch.setattr(perf, "ENABLED", True)
    timer = perf.StepTimer("run-1", 2)

    with caplog.at_level(logging.INFO, logger="mix_agent.perf.run"):
        timer.mark("tools")
        timer.mark("provider")

    records = [r for r in caplog.records if r.name == "mix_agent.perf.run"]
    assert [record.phase for record in records] == ["tools", "provider"]
    assert all(record.run_id == "run-1" for record in records)
    assert all(record.step == 2 for record in records)
    assert all(isinstance(record.ms, float) for record in records)
