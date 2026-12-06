// Backward-compat shim: the store was split into `src/lib/ui/` slices
// (`surface`, `thread`, `panel`, `display`, `palette`, composed in `mod`).
// Every existing `@/lib/ui` / `./lib/ui` import keeps working through here.
export * from "./ui/mod";
