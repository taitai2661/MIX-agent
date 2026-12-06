# harness/ — archived prototypes, NOT production code.

- `dsh/adapter-prototype.sh`: early shell prototype of the Desktop adapter.
  Superseded by `apps/desktop/` (Tauri 2 + Rust). Kept for history; do not
  import from CI or docs. New experiments belong in `experiments/` with a
  README line, or in `scripts/bench/` if they score model runs.

CI `shellcheck` still parses these files so they don't rot, but nothing
depends on them.
