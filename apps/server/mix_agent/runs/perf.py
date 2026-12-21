"""Opt-in phase timing for agent-run steps.

Set ``MIX_RUN_PERF_LOG=1`` to emit one INFO record per phase. With
``MIX_LOG_FORMAT=json`` each record carries ``run_id``, ``step``, ``phase`` and
``ms`` so a slow turn can be attributed to tools, compaction, provider I/O or
persistence without guessing. The timer is a no-op when the variable is unset:
no clock reads, no log records, no change to the hot path.
"""

import logging
import os
import time

LOGGER = logging.getLogger("mix_agent.perf.run")

ENABLED = os.getenv("MIX_RUN_PERF_LOG", "").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}


class StepTimer:
    """Measure consecutive phases of one engine step."""

    def __init__(self, run_id: str, step: int):
        self.run_id = run_id
        self.step = step
        self._last = time.perf_counter() if ENABLED else 0.0

    def mark(self, phase: str) -> None:
        if not ENABLED:
            return
        current = time.perf_counter()
        LOGGER.info(
            "run phase",
            extra={
                "run_id": self.run_id,
                "step": self.step,
                "phase": phase,
                "ms": round((current - self._last) * 1000, 1),
            },
        )
        self._last = current
