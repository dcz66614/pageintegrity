# ADR-001 — Web UI built with vanilla TypeScript instead of React + Vite

- **Status:** Accepted
- **Date:** 2026-11-27 (P034-T013; decided in the T011 independent review,
  `evidence/t011/REVIEW.md` finding F4)
- **Context:** PROJECT_BOOK §10.1 specifies "Web UI | React + Vite".
  The shipped Web UI (`src/web/`, `src/worker/`, built by
  `scripts/build-web.mjs`) is dependency-free vanilla TypeScript compiled
  by the installed `tsc`, with a runtime CJS loader and Node-builtin
  shims so the real frozen core runs inside a Web Worker.
- **Decision:** Ship the vanilla-TypeScript UI. Do not add React + Vite.
- **Why:**
  1. The T011 task card (IMPLEMENTATION_PLAN.md §5) forbids any
     `package.json` change beyond three acceptance script lines, so
     React/Vite could not be added as dependencies at all.
  2. The frozen core cannot run in a browser as-is
     (`node:crypto` in `src/core/hash.ts`, `node:fs` in
     `src/contract/validator.ts` and `src/core/output-reader.ts`, Ajv 8
     CommonJS), and no bundler may be added. The chosen approach — a
     small CJS loader (`src/worker/cjs-loader.ts`) plus pure-JS shims
     (`src/worker/shims/`) and a build-time bare-specifier rewrite —
     lets the browser worker execute the real frozen `auditBundle`
     instead of a re-implementation.
  3. Every functional requirement in PROJECT_BOOK §7 (UI and
     interaction), §10.2 (architecture) and §10.3 (module division) is
     met. §10.3's module division is by directory (`src/web/`,
     `src/worker/`), not by framework. This was verified by the T011
     reviewer's own end-to-end re-run (real Chromium) and full source
     read, and again by the T012 integration suite (11/11 E2E, incl.
     cancel/clear/error-input regressions).
  4. The T011 card itself never names a framework.
  5. The approach preserves the project's offline / no-new-dependency
     guarantees: the UI loads zero remote resources and the build adds
     no packages.
- **Consequences:**
  - The UI is plain TypeScript + DOM. Contributors expecting React
    idioms must read `src/web/app.ts` as-is; there is no component
    model and no JSX.
  - The build script owns the browser shims and the specifier rewrite;
    any new `node:` import in the worker graph must get a shim and a
    rewrite entry, or `pnpm build:web` fails loudly (step 6 verifies
    zero bare specifiers remain).
  - If a future task ever adds a bundler and React, this ADR must be
    superseded explicitly — the deviation must not silently become the
    undocumented default.
- **Related note (no action):** the test stack is `node:test` plus a CDP
  driver rather than §10.1's "Vitest、Playwright". That matches the
  project's established harness from T001 onward and is not a T011
  deviation.
