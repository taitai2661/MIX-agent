# UI conventions (共通基準)

This document is the single source of truth for the visual *choices* shared by
both editions of MIX agent. When a pane needs one of these roles, it must use
the listed primitive or class — never retype the markup. Japanese terminology
and UI copy rules live in [`ui-glossary.md`](ui-glossary.md).

| Edition | Token file | Primitives | Guard |
| --- | --- | --- | --- |
| Desktop | `apps/desktop/ui/src/styles/tokens.css` | `components/ui/*`, `components/{layout,common,shared}.tsx` | `lib/designTokens.test.ts` |
| Web | `apps/web/src/style.css` (canonical `:root` at the top) | `components/{button,primitives,shared,modal}.tsx` | `src/designTokens.test.ts` |
| Both | — | — | `apps/desktop/ui/src/lib/sharedTokens.test.ts` |

The two editions keep separate token files because their pnpm workspaces and
CI builds are deliberately independent. `sharedTokens.test.ts` is the contract
between them: changing a palette role, type step, radius, shadow, default
accent, sidebar width or a shared English translation fails until both files
change together.

## Shared decisions

- **Palette.** Warm drafting-paper neutrals on surfaces (a manila tint, not
  gray), one ink-blue accent for focus / selection / primary actions, semantic
  colours only for meaning. Light bg `#f4f2ed`, surface `#fdfcf9`, fg
  `#1f1e1c`, accent `#2f55d4`; dark bg `#141412`, surface `#1b1b19`, fg
  `#ebe9e3`, accent `#86a2ff`. Values live in the token files, not here — the
  test above keeps them identical.
- **Accent picker.** Both editions offer the same seven swatches and default
  to blue. The palettes are mirrored in `lib/accent.ts` (desktop) and
  `components/accent.tsx` (web); changing one must change the other.
- **Type.** 12px is the floor for Japanese text (`text-2xs` / `--text-2xs`);
  10px is reserved for numeric counters and single-letter avatars. No negative
  tracking on small text. Transcript answers use `text-base` (15px) on a 1.75
  leading; the empty-state headline is the one `font-display` (serif) moment.
- **Radius.** 7 / 10 / 13 / 17 / 22 / 28, role-based; never a bare `rounded`.
- **Motion.** One easing curve `cubic-bezier(0.22, 1, 0.36, 1)` and three
  durations: 140ms feedback, 180ms enter, 220ms panel. Hover changes colour or
  surface only — no lift, no glow, no looping motion. One short entrance on
  load, not a stagger on every card.
- **Shell rhythm.** Both shells open with a 256px sidebar. Desktop is a fixed
  three-pane workbench with a 40px titlebar; the web edition keeps the same
  token rhythm inside a responsive, scrollable page.
- **Signature.** `StatusDot` (live / warning / danger / idle), the amber approval
  dot in the thread list, and `Kbd` are the recurring details. The live dot
  means a run is active, the approval dot means a thread needs a decision and
  matches the header approval chip; a keycap means a keyboard shortcut. None is
  decorative.
- **Copy.** Japanese keys are canonical; shared English text lives in
  `packages/i18n/en.shared.json` and is generated into each edition by
  `scripts/sync-i18n.py`. Edition-specific labels stay in
  `apps/desktop/ui/src/lib/i18n/en.ts` and `apps/web/src/app/i18n.ts`.
  No hardcoded UI labels, no exclamation marks, no trailing periods on labels.
- **Shared greeting logic.** `packages/greeting-core` is the canonical source
  for the calendar and translator; `scripts/sync-greeting.py` writes the
  copies into both editions. Edit the package, not the generated files.

## Icon scale

Every lucide icon size in the app is one of these, chosen by the icon's role:

| Context | Size |
| --- | --- |
| App titlebar controls (`App.tsx` chrome) | 16 |
| Sidebar nav rows, dropdown menu items | 15 |
| Panel header icon / close / back, dialog close, `Alert` icon | 14 |
| `Card` title icon, row glyphs, icon-only `Button` (`size="icon-sm"`), `Trash2` | 13 |
| Glyph inside a labelled `Button` (any size), disclosure chevrons, `Spinner` in a button | 12 |
| `Spinner` standalone (component default) | 13 |
| Icon inside a `Badge` / status chip | 10 |
| Micro glyph next to a `text-2xs` label | 11 |
| Glyph inside `Button size="icon-xs"` / tab-close | 10 |
| `EmptyState` icon | 22 |

## Typography roles

| Role | Classes / primitive |
| --- | --- |
| Page title | `text-lg font-medium tracking-tight text-fg` (the `Page` header) |
| Pane section heading | `SectionHeading` (`text-sm font-medium text-fg`) |
| `Card` title | `Card`'s `title` slot (`text-sm font-medium text-fg`) |
| Group label | `SectionLabel` (`text-2xs font-medium text-faint`, sentence case) |
| Row / list title | `text-sm font-medium text-fg` |
| Description, hint, explainer | `text-xs text-muted` |
| Meta, timestamp, count | `text-xs text-faint` (dense rows: `text-2xs text-faint`) |

Never restyle a group label with uppercase or tracking: use `SectionLabel`.
`Field`'s hint and `ToggleRow`'s hint are both `text-xs text-muted`.

### Micro typography

`text-2xs` (12px) is the floor for Japanese text. `text-3xs` (10px) exists only
for numeric counters and single-letter avatars — never for a label, hint or
body copy. There is no 8/9px size: `text-[8px]`/`text-[9px]` are banned.

Hero display sizes come from `text-display-sm` / `text-display`; do not write
`text-[22px]` or `text-[28px]` again.

## Surfaces, borders, radius

* A card is `rounded-xl border border-line bg-surface shadow-xs` — always via `Card`.
  Chips, inline code and payload blocks nested inside a card are `rounded-md`.
* Radius is role-based, never the bare `rounded` utility (which is Tailwind's
  4px default and outside this scale):

  | Role | Class |
  | --- | --- |
  | Card, table, page-level surface | `rounded-xl` (17) |
  | Inline block inside a message (tool call, live block, terminal) | `rounded-lg` (13) |
  | Control, chip, payload / `pre` block, menu item | `rounded-md` (10) |
  | Micro tag, segmented-option highlight, focus ring | `rounded-sm` (7) |
  | Avatar, dot, pill | `rounded-full` |

* Dividers are plain `border-line`. Do not use `border-line/60`, `border-line/70`
  or a full-opacity `border-warning` on a card (`Alert` keeps its own `/25` tone border).
  Translucent `border-line/…` is banned; `border-line-strong` is the only emphasis.
* Panel headers are `PanelHeader` (h-titlebar, `px-3`, close `X` 14). No padding or
  `titleClass` overrides.
* Open documents (browser pages, terminal, review) share one tablist in
  `UnifiedTabStrip` docked at the top of the right panel, so the strip ends at
  the panel's left edge instead of spanning the chat column. The right panel
  header below it carries the docked observation surfaces plus
  full/width/dock/close. Never render a second tab strip inside the panel body
  or the browser pane.
* A right panel's scroll body is the exported `PANEL_BODY` constant
  (`p-3 gap-3` + `stable-scroll` so content does not shift when a scrollbar appears).
* Popover/dialog overlay is `bg-scrim` (a token), not a literal `bg-black/…`.
* Popover shells are `rounded-xl`; only dialogs and chat bubbles use `rounded-2xl`.

## Read-state ladder

Every list or pane reads top to bottom: **pending → error → empty → content**.

* pending: `ListSkeleton` (card-shaped) or `TableSkeleton` (table-shaped); a popover
  list uses `ListboxSkeleton`.
* error: block-level `ErrorBox`; inline/mutation errors beside their control use
  `ErrorBadge`. Never a bare `<p className="text-danger">` or a pre-stringified
  `<Alert tone="danger">` (that is `ErrorBox`'s body).
* empty: `EmptyState` (icon 22, title, optional sub). In a compact surface (side panel,
  popover, sidebar list) use `EmptyState compact`, which drops the box and renders the
  title at `text-xs`. A filtered list with a one-tap reset uses `SearchEmptyState`.

## Actions

* Destructive icon-only: `DeleteIconButton` — it owns the confirm dialog, the
  `ghost-danger`/`icon-sm` chrome, `Trash2` 13 and the pending `Spinner` 12. If you use
  `useConfirm` directly you must render `{dialog}` (a pane that forgot left its delete
  button silently broken).
* Refresh: `Button variant="ghost" size="sm"` + `RefreshCw` 12 (`Spinner` 12 while pending).
* Create / import (the pane's primary action): `Button variant="primary"` (default md size).
  Primary is ink on the neutral ramp; blue is reserved for focus, selection and
  the chat send button, which opts into `bg-brand` explicitly.
* Export: `Button size="sm"` + `Download` 12.
* Icon-only buttons are always `size="icon-sm"` with a 13px glyph — not `size="sm"`.
  Micro affordances inside a dense row (tab close, address-bar action) use
  `size="icon-xs"` with a 10px glyph.
* Dense toolbars use `size="xs"` (`h-6 px-2 text-2xs`) rather than overriding
  height/padding/font on a `size="sm"` button.
* The selected row is `SELECTED_ROW` from `components/layout.tsx`; never retype
  `bg-brand-soft ring-1 ring-brand/20 ring-inset`.

## Payload / pre blocks

Tool arguments, JSON dumps and skill bodies share one recipe:

```
rounded-md border border-line bg-inset px-2 py-1.5 font-mono text-xs leading-5 text-muted
```

Code with a copy header is `CodeBlock` (`components/CopyButton.tsx`); fenced markdown
falls back to the `.markdown-body pre` rule in `tokens.css`.

## Buttons, hints and one-offs

* Never restate the focus ring (`focus-visible:outline-…`): the global `:focus-visible`
  rule in `tokens.css` is the only focus ring in the app.
* Never hardcode a colour literal (`bg-white`, `bg-black/…`); every colour is a token,
  including the `Switch` thumb (`bg-on-solid`). Terminal ANSI magenta/cyan are
  `text-ansi-magenta` / `text-ansi-cyan`; browser-tab avatars use `bg-avatar-1…6`
  with `text-avatar-fg`; the Windows close button uses `bg-close-hover` /
  `text-close-fg`.
* Fixed panel widths come from a single module constant (see `SIDEBAR_WIDTH`,
  `RIGHT_PANEL_WIDTH`) — do not also state the width in a Tailwind class.
* Arbitrary values (`text-[14px]`, `rounded-[20px]`, `min-h-[64px]`) are banned where a
  token exists (`text-base`, `rounded-2xl`, `min-h-16`).

## Web primitive parity

The web edition expresses the same roles with plain CSS classes. Use the
primitives in `apps/web/src/components/primitives.tsx` instead of retyping
control chrome:

| Desktop role | Web component / class |
| --- | --- |
| `Card` | `Card` / `.card` |
| `Input`, `Textarea` | `Input`, `Textarea` / `.ui-input`, `.ui-textarea` |
| `Segmented` | `Segmented` / `.ui-segmented` |
| `Kbd`, `StatusDot` | `Kbd`, `StatusDot` / `.ui-kbd`, `.status-dot` |
| `DialogContent` | `ModalFrame` / `.modal-backdrop`, `.modal-panel` |
| `Button` | `Button` / `.button` with `btn-primary`, `btn-outline`, `btn-ghost` |

The old `.mcp-install-backdrop` / `.mcp-install-panel` selectors remain as
aliases so the MCP installer keeps its layout, but new dialogs must use the
canonical modal classes.

## Enforcement

Desktop: `src/lib/designTokens.test.ts` scans every `.ts`/`.tsx` file for unknown
colour utilities, bare `rounded`, translucent dividers, off-scale icon sizes and
text below the 10px floor. Web: `src/designTokens.test.ts` checks the same
choices in `style.css` (12px floor, one easing curve, no `transition: all`, no
undeclared bare variables). `sharedTokens.test.ts` in the desktop workspace
checks the contract between the two. Add a token or fix the call site instead of
working around a test.
