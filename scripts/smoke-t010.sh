#!/usr/bin/env bash
# P034-T010 clean-temp-directory smoke test.
# Copies the built CLI into a fresh temp dir (nothing installed
# system-wide) and runs it there. Two variants:
#   A. built CLI: bin/ + dist/ + package.json + specs/ (+ node_modules symlink)
#   B. source fallback: bin/ + src/ + package.json + specs/ (+ node_modules symlink), no dist/
# Bash only; PowerShell is NOT available on this Linux VM.
set -u
export PATH="/home/hatch/.npm-global/bin:$PATH"
REPO=~/workspace/p034-pageintegrity
LOG=$REPO/evidence/t010/smoke-test.log
mkdir -p "$REPO/evidence/t010"
: > "$LOG"

say() { echo "$@" | tee -a "$LOG"; }
run() { # run <label> <command...>  (records exit code, keeps going)
  local label="$1"; shift
  {
    echo "=== $label ==="
    echo "\$ $*"
    "$@"
    echo "exit=$?"
    echo
  } >> "$LOG" 2>&1
}

SMOKE=$(mktemp -d /tmp/pageintegrity-smoke-XXXXXX)
say "smoke dir: $SMOKE"
say "node: $(node --version)"
say ""

# ---------- Variant A: built CLI ----------
A=$SMOKE/built
mkdir -p "$A"
cp -r "$REPO/bin" "$A/bin"
cp -r "$REPO/dist" "$A/dist"
cp "$REPO/package.json" "$A/package.json"
cp -r "$REPO/specs" "$A/specs"
ln -s "$REPO/node_modules" "$A/node_modules"
cp -r "$REPO/fixtures/s0/fixed/clean-3-records" "$A/clean-3-records"
cp -r "$REPO/fixtures/s0/fixed/F01-duplicate-key-same-page" "$A/F01-duplicate-key-same-page"
say "--- variant A: built CLI (dist present) ---"
say "tree: $(cd "$A" && ls)"
run "A: version" env -C "$A" node bin/pageintegrity version
run "A: --help (first 3 lines)" bash -c "cd '$A' && node bin/pageintegrity --help | head -3"
run "A: audit COMPLETE" bash -c "cd '$A' && node bin/pageintegrity audit --trace clean-3-records/trace.json --bundle clean-3-records --out report-clean.json --generated-at 2026-11-27T06:30:00Z"
run "A: audit INCOMPLETE (F01)" bash -c "cd '$A' && node bin/pageintegrity audit --trace F01-duplicate-key-same-page/trace.json --bundle F01-duplicate-key-same-page --out report-f01.json --generated-at 2026-11-27T06:30:00Z"
run "A: report HTML from the written report" bash -c "cd '$A' && node bin/pageintegrity report --input report-clean.json --format html --out report-clean.html"
run "A: report files exist" bash -c "cd '$A' && ls -l report-clean.json report-f01.json report-clean.html && head -c 120 report-clean.html; echo"

# ---------- Variant B: source fallback (no dist) ----------
B=$SMOKE/source
mkdir -p "$B"
cp -r "$REPO/bin" "$B/bin"
cp -r "$REPO/src" "$B/src"
cp "$REPO/package.json" "$B/package.json"
cp -r "$REPO/specs" "$B/specs"
ln -s "$REPO/node_modules" "$B/node_modules"
cp -r "$REPO/fixtures/s0/fixed/clean-3-records" "$B/clean-3-records"
say "--- variant B: source fallback (no dist/, Node type stripping) ---"
run "B: version" env -C "$B" node bin/pageintegrity version
run "B: audit COMPLETE" bash -c "cd '$B' && node bin/pageintegrity audit --trace clean-3-records/trace.json --bundle clean-3-records --out report-clean.json --generated-at 2026-11-27T06:30:00Z"

say "smoke dir kept at: $SMOKE (inspect, then delete; nothing installed system-wide)"
say "smoke log: $LOG"
