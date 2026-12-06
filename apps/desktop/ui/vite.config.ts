/// <reference types="vitest" />
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2022",
    sourcemap: "hidden",
    // `hidden` writes .map files for crash symbolication without adding a
    // `sourceMappingURL` comment, so production stays clean while beta
    // backtraces remain actionable. `false` blinded prod debugging entirely.
    // Budget: the desktop WebView loads from disk, but the chat path still
    // owns the startup experience — keep the initial chunk small and push
    // everything else into named async chunks (see the `lazy` panes in
    // App.tsx, including ChatPane itself). Warn at 600 kB per chunk; the main
    // shell chunk is ~480 kB (radix + tauri plugins + lucide icons + shell
    // code), ChatPane ~176 kB and markdown ~158 kB load as needed. The v0.5.8
    // shell (notifications, palette recency, surface switcher) measures
    // ~511 kB; the CI budget is 520 kB.
    // `reportCompressedSize` reports gzip sizes (the honest number for
    // update-payload cost). `chunkSizeWarningLimit` is a warning, not a hard
    // CI failure; do not raise it without moving the weight into a lazy chunk
    // first (see `manualChunks` below and the `lazy` panes in App.tsx).
    // The hard gate lives in `../scripts/check-bundle-budget.mjs`, run via
    // `pnpm build:budget`: per-chunk raw 600 kB (same as the warning limit)
    // plus a total-JS-gzip ceiling, so dependency creep fails the build.
    // Kept as `hidden` (not `false`) deliberately: the maps ship without a
    // `sourceMappingURL` comment, so production stays clean while beta
    // backtraces remain actionable — `false` would blind prod debugging.
    chunkSizeWarningLimit: 600,
    reportCompressedSize: true,
    rollupOptions: {
      output: {
        manualChunks: {
          // Markdown rendering (react-markdown + remark-gfm + remark-breaks)
          // is only needed by the transcript and file previews.
          markdown: ["react-markdown", "remark-gfm", "remark-breaks"],
          vendor: ["react", "react-dom", "@tanstack/react-query", "zustand"],
          radix: [
            "@radix-ui/react-dialog",
            "@radix-ui/react-dropdown-menu",
            "@radix-ui/react-label",
            "@radix-ui/react-popover",
            "@radix-ui/react-separator",
            "@radix-ui/react-slot",
            "@radix-ui/react-switch",
            "@radix-ui/react-tabs",
            "@radix-ui/react-tooltip",
          ],
          icons: ["lucide-react"],
          // Tauri bridges are only needed for native operations; keep them
          // out of the first-paint shell so the entry chunk stays under the
          // CI bundle budget.
          tauri: [
            "@tauri-apps/api",
            "@tauri-apps/plugin-notification",
            "@tauri-apps/plugin-os",
            "@tauri-apps/plugin-window-state",
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      // Floor, not ceiling: new code should arrive tested, and a dip below
      // the line fails CI so drift is caught at the PR, not in review.
      // Ratchet: re-baselined 2026-12-06 against the full run
      // (measured 70.46 / 64.55 / 61.87 for lines / functions / branches),
      // statements 68.93. Floors sit just below the measurement so unrelated
      // suites do not flake. The 2026-12-01 branch floor (78.5) cannot be
      // restored until the newly included surfaces are tested.
      thresholds: {
        lines: 68,
        functions: 62,
        branches: 61,
        statements: 66,
        // The global floor says nothing about the shell and the permission
        // surfaces, which used to sit at 0%. Per-file floors keep those smoke
        // tests (and the code they render) from silently drifting away again.
        // Values are just below the achieved coverage of the focused suites:
        // App 64/58/19/64, ApprovalDrawer 100/94/100/100,
        // ToolsPane 92/64/100/92, UpdateSettings 78/44/67/78
        // (statements / branches / functions / lines).
        "src/App.tsx": {
          lines: 60,
          functions: 15,
          branches: 50,
          statements: 60,
        },
        "src/features/tools/ApprovalDrawer.tsx": {
          lines: 95,
          functions: 95,
          branches: 85,
          statements: 95,
        },
        "src/features/tools/ToolsPane.tsx": {
          lines: 85,
          functions: 90,
          branches: 55,
          statements: 85,
        },
        "src/features/settings/UpdateSettings.tsx": {
          lines: 70,
          functions: 55,
          branches: 35,
          statements: 70,
        },
      },
    },
  },
});
