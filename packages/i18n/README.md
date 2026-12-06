# Shared English dictionary

`en.shared.json` is the canonical English text for every Japanese UI key that
both editions use. Edition-specific labels stay in their own tables.

The editions keep separate pnpm workspaces and Docker builds, so they cannot
import a shared npm package at build time. Instead `scripts/sync-i18n.py`
generates the same module into both trees:

- `apps/web/src/app/i18n.shared.ts`
- `apps/desktop/ui/src/lib/i18n/shared.ts`

Each local `en` table spreads `sharedEn` first and keeps only its own keys.
`python3 scripts/sync-i18n.py --check` fails when a generated module is stale
or when an edition redefines a shared key.

## Adding a shared label

1. Add the Japanese key and English text to `en.shared.json`.
2. Run `python3 scripts/sync-i18n.py`.
3. Run the UI tests; `sharedTokens.test.ts` checks that both generated copies
   are byte-identical.
