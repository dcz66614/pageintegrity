# How to reproduce this release

Everything below runs locally and offline after the one-time dependency
install. Expected results are stated per step; if a step disagrees, the
release is not reproduced — do not adjust a threshold or a fixture to
make it pass.

## 0. Prerequisites

- Node.js 24.22.1 (`.node-version`; Node 26 LTS is the spec target,
  Node 24 the verified compatibility target)
- pnpm 10.34.9 (`packageManager` field)
- Python 3.12.3 (standard library only, for the Oracle)
- git

Check: `node --version` → `v24.22.1`; `pnpm --version` → `10.34.9`;
`python3 --version` → `Python 3.12.3`.

## 1. Get the tree and install

```sh
git clone <this repository>
cd p034-pageintegrity
git log --oneline -1        # the release commit (P034-T013); the T014 freeze record compares against this commit
pnpm install                # one-time network fetch; everything after this is offline
pnpm build                  # compile the CLI into dist/ (exit 0)
pnpm typecheck              # exit 0
pnpm lint                   # exit 0
```

## 2. Full test suite

```sh
pnpm test
```

Expected (all exit 0): core 89/89, contract 32/32, CLI 33/33, web
25/25, integration 6/6, zero failures. The integration suite includes
the 50,000-record P95 guard, the 100-run determinism check and the
network-zero check.

```sh
pnpm test:e2e
```

Expected: 11/11 in a real Chromium, including the live
`INPUT_LIMIT_EXCEEDED` banner case. (Takes ~70 s; the over-limit case
can time out under heavy parallel load — that is a test-timeout issue,
not a product issue; re-run it standalone if it flakes.)

## 3. S0 gate (independent re-verification)

```sh
pnpm test:s0
```

Expected: **S0 PASS**, 1,036 rows (29 fixed + 1,000 generated +
7 fail-closed), TS/Oracle parity 0 mismatches, per-family recall 1.000
on all 12 families, overall recall 800/800 on both engines,
false-positive rate 0/200, clean COMPLETE 200/200, fail-closed 7/7,
determinism 100 runs / 1 distinct core SHA
(`7db8b7e0721c2e6d297ab545193684bbe22e096da7270fcc70d275ee5d8eeead`).
Takes ~90 s (the Oracle runs 1,036 subprocess calls).

Note: this step **regenerates** `evidence/s0/raw-results.jsonl`
(`evidence/` is gitignored). The raw file's hash therefore changes on
every re-run — only per-row timings and `generatedAt` differ; the
metrics are identical. If you re-run the gate, update
`evidence/s0/S0_REPORT.md` alongside it (date line, history note, hash
table) so the report and the raw file describe the same run. That is
the S0 staleness rule, and it is why the report records every run's
hash instead of claiming one eternal value.

To reproduce the fixtures themselves from the frozen seed:

```sh
pnpm fixtures:reproduce --seed 20261127
pnpm fixtures:validate
```

## 4. Recorder examples (end-to-end COMPLETE)

```sh
node examples/recorder-js/recorder.mjs --out /tmp/pi-rec-js
node bin/pageintegrity validate-trace --trace /tmp/pi-rec-js/trace.json   # valid: true, exit 0
node bin/pageintegrity audit --trace /tmp/pi-rec-js/trace.json \
  --output /tmp/pi-rec-js/output.jsonl                                     # verdict COMPLETE, exit 0

python3 examples/recorder-python/recorder.py --out /tmp/pi-rec-py
node bin/pageintegrity validate-trace --trace /tmp/pi-rec-py/trace.json   # valid: true, exit 0
node bin/pageintegrity audit --trace /tmp/pi-rec-py/trace.json \
  --output /tmp/pi-rec-py/output.jsonl                                     # verdict COMPLETE, exit 0
```

Both recorders page over the same five local records in three pages;
both audits must return COMPLETE with all 11 proof conditions PASS.

## 5. Performance measurement (optional, ~5 minutes)

```sh
pnpm measure:perf
```

Expected: TS `auditBundle` P95 ≈ 1,294 ms and CLI P95 ≈ 2,070 ms over
100 / 5 runs on the 50,000-record bundle (7,390,105 B, ≤ 64 MiB) —
both ≤ 5,000 ms — determinism 100/100 one core hash, Oracle verdict
COMPLETE 3/3. The Oracle itself takes ~222–236 s per run on the same
bundle (pure-Python reference timing, reported in
`evidence/integration/perf-50k.json`, not gated). Raw per-run durations
are in that JSON file; do not trust the summary alone.

## 6. Web UI (manual check)

```sh
pnpm build:web
node scripts/serve-web.mjs 8080
# open http://127.0.0.1:8080 — audit the recorder output from step 4
# and confirm the green COMPLETE state; then audit a fault fixture
# (e.g. fixtures/s0/fixed/F01-duplicate-key-same-page/) and
# confirm the red INCOMPLETE state and the finding list.
```

## 7. Release files

```sh
pnpm release:generate     # regenerates SBOM.spdx.json, SOURCE_MANIFEST.csv, SHA256SUMS.txt
pnpm verify:release       # exit 0: bundle complete and consistent
pnpm audit:licenses       # exit 0: 106 packages, all allowed licences
sha256sum -c release/SHA256SUMS.txt   # all OK (the verify script does the same check)
```

`verify:release` checks: all required documents exist; LICENSE is the
MIT text; the SBOM's package count matches `pnpm-lock.yaml` and no
package lacks a licence; the manifest lists exactly the git-tracked
files with matching size + SHA-256; the frozen trace-schema hash
matches; and no high-confidence secret format appears in any tracked
file. Regenerate the release files after any tree change — a stale
manifest fails verification by design.

## 8. What is NOT reproduced here

- The S0 gate's Oracle runs use the Python Oracle in `oracle/python/`
  (stdlib only). Its self-test: `python3 -m pageintegrity_oracle
  --self-test` from `oracle/python/`.
- `evidence/` raw data is gitignored and regenerated by the steps
  above; it is not part of the source release. The frozen evidence for
  the release commit is the set of files listed in the T014 review pack.
