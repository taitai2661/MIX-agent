-- Auto routing decision log (schema version 10).
--
-- One row per provider request, holding the candidate score breakdown and the
-- selected/runner-up model ids. Prompt text is never stored; the row is safe to
-- export for offline replay. Bounded retention (90 days) is applied
-- opportunistically by the writer, not by a scheduler.

CREATE TABLE IF NOT EXISTS auto_decisions (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    run_id TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS auto_decisions_owner_created_idx
    ON auto_decisions(owner_id, created_at);
CREATE INDEX IF NOT EXISTS auto_decisions_run_idx
    ON auto_decisions(run_id);
