# Greeting core

Canonical source for the greeting modules shared by both UI editions.

The editions keep separate pnpm workspaces and Docker builds, so this is not
imported at runtime. `scripts/sync-greeting.py` copies the files into:

- `apps/web/src/features/chat/greeting/`
- `apps/desktop/ui/src/features/chat/greeting/`

`translate.ts` is identical in both editions except for the i18n import path
(`@/app/i18n` in web, `@/lib/i18n` in desktop); the sync script rewrites that
one import for the desktop copy. `translations.ts` is also canonical here and
is copied verbatim: it holds the union of both editions' fragment and
suggestion ids with one shared English wording for each shared id. Before it
was added, the editions had separate, already diverged English maps that the
translator imported but this package never supplied.

Edit `translate.ts` and `translations.ts` here, not the copies.
`scripts/check-greeting-parity.py` fails when an edition's copy no longer
matches the canonical map or a greeting has no English entry.

The rest of the greeting (`pools`, `signals`, `suggestions`, `compose`) still
has real edition-specific branches and remains guarded by
`scripts/check-greeting-parity.py`.
