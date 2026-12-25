# MIX-agent unified check entrypoint.
# 使い方: `make check` が10超の check-*.py を集約実行 (Docker不要・高速分のみ)。
# 重い E2E / 3-OS / イメージbuild は CI に任せる。
.PHONY: check check-py check-parity check-docs shellcheck thresholds

check: check-py check-parity check-docs shellcheck thresholds

check-py:
	uv run --project apps/server ruff check apps/server runners deploy scripts tests experiments packages
	uv run --project apps/server ruff format --check apps/server runners deploy scripts tests experiments packages
	uv run --project apps/server python scripts/check-async-db.py
	uv run --project apps/server python scripts/check-compose-prod.py
	uv run --project apps/server python scripts/check-pyright-budget.py --max-warnings 0

check-parity:
	python3 scripts/check-memory-parity.py
	python3 scripts/check-error-i18n.py
	python3 scripts/check-greeting-parity.py
	python3 scripts/sync-greeting.py --check
	python3 scripts/sync-ui-core.py --check
	python3 scripts/sync-i18n.py --check
	python3 scripts/check-browser-parity.py
	python3 scripts/check-run-event-parity.py
	python3 scripts/sync-run-status.py --check
	python3 scripts/sync-chatgpt-contract.py --check
	python3 scripts/check-chatgpt-parity.py
	python3 scripts/check-quota-parity.py
	python3 scripts/check-skill-parity.py
	python3 scripts/check-snapshot-parity.py

check-docs:
	python3 scripts/check-readme-parity.py
	python3 scripts/check-doc-links.py
	node scripts/check-version-consistency.mjs

shellcheck:
	find scripts harness deploy -name '*.sh' -type f -exec shellcheck -S warning {} +

thresholds:
	python3 scripts/check-thresholds.py
