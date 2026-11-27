#!/usr/bin/env python3
"""Independent S0 gate verification (P034-T009).

Recomputes every S0 metric from `evidence/s0/raw-results.jsonl` plus the
fixture files on disk — WITHOUT calling any TypeScript production code.
The raw-results file is the only input that carries engine outputs; this
script re-derives denominators, per-family recall, false-positive rate,
coverage, TS/Oracle parity, fail-closed results and byte-hash integrity
from it, and checks them against S0_GATE_SPEC.json.

What this script does NOT do:
  - It never imports or runs TypeScript (no `auditBundle`, no node).
  - It never re-runs the Oracle CLI to compute expected verdicts; the
    Oracle verdicts in the raw file are the evidence, and this script
    checks them against the frozen manifests (which record the expected
    verdict per case) and against the TS verdicts for parity.
  - It does recompute trace/output byte hashes from the fixture files
    with the independent pure-stdlib Python JCS (scripts/jcs_parity.py),
    so a fabricated raw-results file whose hashes do not match the
    fixtures on disk is caught.

Usage:
    python3 scripts/verify_s0_independent.py --input evidence/s0/raw-results.jsonl
    [--gate-spec S0_GATE_SPEC.json] [--root <repo root>]

Exit 0 iff every gate check passes (S0 PASS); exit 1 otherwise, with
each failed check listed on stdout.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

# The independent Python JCS lives in scripts/ next to this file.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from jcs_parity import canonicalize  # noqa: E402  (stdlib-only module)

FAMILY_FINDING_CODE = {
    "F01": "DUPLICATE_KEY_SAME_PAGE",
    "F02": "DUPLICATE_KEY_CROSS_PAGE",
    "F03": "DUPLICATE_SUBSTITUTES_MISSING",
    "F04": "CURSOR_CYCLE",
    "F05": "CURSOR_MISMATCH",
    "F06": "DUPLICATE_PAGE",
    "F07": "PAGE_INDEX_GAP",
    "F08": "EARLY_TERMINATION",
    "F09": "HASMORE_WITHOUT_CURSOR",
    "F10": "OUTPUT_MISSING_RECORD",
    "F11": "OUTPUT_EXTRA_RECORD",
    "F12": "OUTPUT_ROW_CHANGED",
}
COUNT_KEYS = [
    "pageCount",
    "pageRecordCount",
    "uniqueKeyCount",
    "duplicateKeyCount",
    "outputRecordCount",
    "expectedTotal",
]
ALLOWED_FAIL_CLOSED_VERDICTS = {"UNPROVABLE", "INVALID_INPUT"}


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def serialize_output_bytes(output: dict | None) -> bytes | None:
    """T003 serialization rule: JSONL = canonicalize(record) + '\\n' per
    line; JSON_ARRAY = exactly canonicalize(records), no trailing newline."""
    if output is None:
        return None
    if output["format"] == "JSONL":
        return "".join(canonicalize(r) + "\n" for r in output["records"]).encode("utf-8")
    return canonicalize(output["records"]).encode("utf-8")


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, help="raw-results.jsonl to verify")
    parser.add_argument("--gate-spec", default="S0_GATE_SPEC.json")
    parser.add_argument("--root", default=None, help="repo root (default: parent of scripts/)")
    args = parser.parse_args(argv)

    root = Path(args.root) if args.root else Path(__file__).resolve().parent.parent
    gate_spec_path = root / args.gate_spec
    raw_path = Path(args.input)
    if not raw_path.is_absolute():
        raw_path = root / raw_path

    failures: list[str] = []
    notes: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        if not ok:
            failures.append(f"{name}: {detail}")

    gate = load_json(gate_spec_path)
    fixed_manifest = load_json(root / "fixtures" / "s0" / "fixed" / "manifest.json")
    gen_manifest = load_json(root / "fixtures" / "s0" / "generator" / "manifest.json")

    # ------------------------------------------------------------------ raw file
    lines = raw_path.read_text(encoding="utf-8").splitlines()
    if not lines:
        print("S0 FAIL: raw-results file is empty")
        return 1
    meta = json.loads(lines[0])
    rows = [json.loads(line) for line in lines[1:] if line.strip()]
    check("raw file meta line", meta.get("kind") == "s0-meta", "first line is not the s0-meta object")
    check("meta seed", meta.get("seed") == gate["seed"], f"seed {meta.get('seed')} != {gate['seed']}")
    check(
        "meta gateSpecSha256",
        meta.get("gateSpecSha256") == sha256_hex(gate_spec_path.read_bytes()),
        "gate spec file changed since the run (S0_GATE_SPEC.json hash mismatch)",
    )
    det = meta.get("determinism", {})
    check(
        "determinism 100/100",
        det.get("runs") == 100 and det.get("identicalReportBytes") is True
        and det.get("distinctCoreHashes") == 1,
        f"determinism={det}",
    )

    # ------------------------------------------------------------------ inventory
    expected_ids = set()
    for c in fixed_manifest["cases"]:
        expected_ids.add(("fixed", c["id"]))
    for e in gen_manifest["cases"]:
        expected_ids.add(("generated", e["id"]))
    for v in gate["failClosedVariants"]["variants"]:
        expected_ids.add(("fail-closed", v["id"]))
    seen_ids = [(r.get("set"), r.get("caseId")) for r in rows]
    check(
        "row inventory",
        len(rows) == len(expected_ids) and set(seen_ids) == expected_ids
        and len(set(seen_ids)) == len(seen_ids),
        f"rows={len(rows)} expected={len(expected_ids)} "
        f"(missing={sorted(expected_ids - set(seen_ids))[:5]}, "
        f"extra={sorted(set(seen_ids) - expected_ids)[:5]}, "
        f"duplicates={len(seen_ids) - len(set(seen_ids))})",
    )
    by_id = {(r["set"], r["caseId"]): r for r in rows}

    # ------------------------------------------------- manifest hash integrity
    bad_manifest_hashes = []
    for e in gen_manifest["cases"]:
        p = root / "fixtures" / "s0" / "generator" / e["file"]
        if sha256_hex(p.read_bytes()) != e["sha256"]:
            bad_manifest_hashes.append(e["id"])
    check("generated manifest hashes", not bad_manifest_hashes,
          f"case-file hash mismatch: {bad_manifest_hashes[:5]}")
    for c in fixed_manifest["cases"]:
        case_dir = root / "fixtures" / "s0" / "fixed" / c["id"]
        for name, want in c["files"].items():
            if sha256_hex((case_dir / name).read_bytes()) != want:
                bad_manifest_hashes.append(f"{c['id']}/{name}")
    check("fixed manifest hashes", not bad_manifest_hashes,
          f"file hash mismatch: {bad_manifest_hashes[:5]}")

    # ------------------------------------------------- byte-hash integrity
    # Recompute the exact trace/output bytes each engine ran on, from the
    # fixture files, and compare with the hashes recorded in the raw rows.
    bad_byte_hashes = []
    for e in gen_manifest["cases"]:
        case_file = root / "fixtures" / "s0" / "generator" / e["file"]
        d = load_json(case_file)
        row = by_id.get(("generated", d["caseId"]))
        if row is None:
            continue
        trace_bytes = canonicalize(d["trace"]).encode("utf-8")
        output_bytes = serialize_output_bytes(d["output"])
        if sha256_hex(trace_bytes) != row["traceSha256"]:
            bad_byte_hashes.append(f"{d['caseId']} trace")
        want_out = None if output_bytes is None else sha256_hex(output_bytes)
        if want_out != row["outputSha256"]:
            bad_byte_hashes.append(f"{d['caseId']} output")
    for c in fixed_manifest["cases"]:
        case_dir = root / "fixtures" / "s0" / "fixed" / c["id"]
        row = by_id.get(("fixed", c["id"]))
        if row is None:
            continue
        if sha256_hex((case_dir / "trace.json").read_bytes()) != row["traceSha256"]:
            bad_byte_hashes.append(f"{c['id']} trace")
        out_name = "output.jsonl" if (case_dir / "output.jsonl").exists() else (
            "output.json" if (case_dir / "output.json").exists() else None
        )
        want_out = None if out_name is None else sha256_hex((case_dir / out_name).read_bytes())
        if want_out != row["outputSha256"]:
            bad_byte_hashes.append(f"{c['id']} output")
    check("byte-hash integrity", not bad_byte_hashes,
          f"trace/output byte hash mismatch vs fixtures: {bad_byte_hashes[:5]}")

    # ------------------------------------------------- fixed expectations
    fixed_bad = []
    for c in fixed_manifest["cases"]:
        row = by_id.get(("fixed", c["id"]))
        if row is None:
            continue
        if row["tsVerdict"] != c["expectedVerdict"] or row["oracleVerdict"] != c["expectedVerdict"]:
            fixed_bad.append(
                f"{c['id']}: expected {c['expectedVerdict']}, "
                f"TS {row['tsVerdict']}, Oracle {row['oracleVerdict']}"
            )
    check("fixed expectations 29/29", not fixed_bad, "; ".join(fixed_bad[:5]))

    # ------------------------------------------------- generated expectations
    gen_bad = []
    for e in gen_manifest["cases"]:
        row = by_id.get(("generated", e["id"]))
        if row is None:
            continue
        if row["tsVerdict"] != e["expectedVerdict"] or row["oracleVerdict"] != e["expectedVerdict"]:
            gen_bad.append(
                f"{e['id']}: expected {e['expectedVerdict']}, "
                f"TS {row['tsVerdict']}, Oracle {row['oracleVerdict']}"
            )
    check("generated expectations 1000/1000", not gen_bad, "; ".join(gen_bad[:5]))

    # ------------------------------------------------- per-family recall
    gen_rows = [r for r in rows if r["set"] == "generated"]
    fault_rows = [r for r in gen_rows if r["labels"]]
    clean_rows = [r for r in gen_rows if not r["labels"]]
    per_family: dict[str, dict] = {}
    thresholds = gate["thresholds"]
    for fam, code in FAMILY_FINDING_CODE.items():
        fam_rows = [r for r in fault_rows if fam in r["labels"]]
        tp_ts = sum(1 for r in fam_rows if code in r["tsFindingCodes"])
        tp_or = sum(1 for r in fam_rows if code in r["oracleFindingCodes"])
        rec_ts = tp_ts / len(fam_rows) if fam_rows else 0.0
        rec_or = tp_or / len(fam_rows) if fam_rows else 0.0
        # Overlap signals fired on this family's cases (recorded, not gated).
        overlap_ts = {}
        overlap_or = {}
        for r in fam_rows:
            for c in r["tsFindingCodes"]:
                if c != code:
                    overlap_ts[c] = overlap_ts.get(c, 0) + 1
            for c in r["oracleFindingCodes"]:
                if c != code:
                    overlap_or[c] = overlap_or.get(c, 0) + 1
        per_family[fam] = {
            "denominator": len(fam_rows),
            "tpTs": tp_ts,
            "tpOracle": tp_or,
            "recallTs": rec_ts,
            "recallOracle": rec_or,
            "overlapTs": overlap_ts,
            "overlapOracle": overlap_or,
        }
        check(
            f"per-family recall {fam} (TS)",
            rec_ts >= thresholds["perFamilyRecall"]["min"],
            f"TS recall {rec_ts:.4f} ({tp_ts}/{len(fam_rows)}) < 0.95",
        )
        check(
            f"per-family recall {fam} (Oracle)",
            rec_or >= thresholds["perFamilyRecall"]["min"],
            f"Oracle recall {rec_or:.4f} ({tp_or}/{len(fam_rows)}) < 0.95",
        )

    # ------------------------------------------------- overall verdict recall
    for engine in ("ts", "oracle"):
        tp = sum(1 for r in fault_rows if r[f"{engine}Verdict"] == "INCOMPLETE")
        rec = tp / len(fault_rows) if fault_rows else 0.0
        check(
            f"overall verdict recall ({engine})",
            rec >= thresholds["overallVerdictRecall"]["min"],
            f"{engine} recall {rec:.4f} ({tp}/{len(fault_rows)}) < 0.95",
        )

    # ------------------------------------------------- false-positive rate
    fpr = {}
    clean_complete = {}
    for engine in ("ts", "oracle"):
        fp = sum(1 for r in clean_rows if r[f"{engine}Verdict"] == "INCOMPLETE")
        fpr[engine] = fp / len(clean_rows) if clean_rows else 0.0
        clean_complete[engine] = sum(
            1 for r in clean_rows if r[f"{engine}Verdict"] == "COMPLETE"
        )
        check(
            f"false-positive rate ({engine})",
            fpr[engine] <= thresholds["falsePositiveRate"]["max"],
            f"{engine} FPR {fpr[engine]:.4f} ({fp}/{len(clean_rows)}) > 0.02",
        )
        if clean_complete[engine] != len(clean_rows):
            notes.append(
                f"OBSERVATION ({engine}): clean COMPLETE {clean_complete[engine]}/"
                f"{len(clean_rows)} — a clean control that is not COMPLETE is "
                f"reported here (FPR counts INCOMPLETE only, per §4.3)."
            )

    # ------------------------------------------------- family coverage 12/12
    covered = []
    for c in fixed_manifest["cases"]:
        if c["kind"] != "fault":
            continue
        row = by_id.get(("fixed", c["id"]))
        if row and row["tsVerdict"] == "INCOMPLETE" and row["oracleVerdict"] == "INCOMPLETE":
            covered.append(c["faultFamily"])
    check("family coverage 12/12", sorted(set(covered)) == sorted(FAMILY_FINDING_CODE),
          f"covered={sorted(set(covered))}")

    # ------------------------------------------------- TS/Oracle parity (recomputed)
    parity_bad = []
    for r in rows:
        verdict_ok = r["tsVerdict"] == r["oracleVerdict"]
        codes_ok = sorted(r["tsFindingCodes"]) == sorted(r["oracleFindingCodes"])
        counts_ok = all(
            r["tsCounts"].get(k) == r["oracleCounts"].get(k) for k in COUNT_KEYS
        )
        cond_ok = sorted(r["tsConditions"]) == sorted(r["oracleConditions"])
        sigs_ok = sorted(r["tsFindingSigs"]) == sorted(r["oracleFindingSigs"])
        is_invalid = r["tsVerdict"] == "INVALID_INPUT" or r["oracleVerdict"] == "INVALID_INPUT"
        ok = verdict_ok and codes_ok and counts_ok and cond_ok and (is_invalid or sigs_ok)
        if not ok:
            parity_bad.append(
                f"{r['set']}/{r['caseId']}: verdict {verdict_ok}, codes {codes_ok}, "
                f"counts {counts_ok}, conditions {cond_ok}, sigs {sigs_ok}"
            )
    check("TS/Oracle parity 100%", not parity_bad, "; ".join(parity_bad[:5]))

    # ------------------------------------------------- fail-closed variants
    fc_bad = []
    for v in gate["failClosedVariants"]["variants"]:
        row = by_id.get(("fail-closed", v["id"]))
        if row is None:
            fc_bad.append(f"{v['id']}: missing row")
            continue
        if row["tsVerdict"] not in ALLOWED_FAIL_CLOSED_VERDICTS:
            fc_bad.append(f"{v['id']}: TS verdict {row['tsVerdict']} (COMPLETE forbidden)")
        if row["oracleVerdict"] not in ALLOWED_FAIL_CLOSED_VERDICTS:
            fc_bad.append(f"{v['id']}: Oracle verdict {row['oracleVerdict']} (COMPLETE forbidden)")
    check("fail-closed 100% never COMPLETE", not fc_bad, "; ".join(fc_bad[:5]))

    # ------------------------------------------------- known coverage gaps (recomputed)
    chain_not_closed = 0
    uncaptured_with_records = 0
    for e in gen_manifest["cases"]:
        d = load_json(root / "fixtures" / "s0" / "generator" / e["file"])
        pages = d["trace"]["pages"]
        last = pages[-1]
        if last.get("returnCursor") is not None:
            chain_not_closed += 1
        for p in pages:
            if p["recordsCaptured"] is False and len(p["records"]) > 0:
                uncaptured_with_records += 1
    notes.append(
        f"KNOWN GAP (recomputed): CHAIN_NOT_CLOSED-shaped generated cases = "
        f"{chain_not_closed}/1000 (T005 review O3; recorded in S0_GATE_SPEC.json, "
        f"does not fail the gate)."
    )
    notes.append(
        f"KNOWN GAP (recomputed): uncaptured pages with listed records = "
        f"{uncaptured_with_records}/1000 (T006 review O1; recorded in "
        f"S0_GATE_SPEC.json, does not fail the gate)."
    )

    # ------------------------------------------------- summary
    total_ms = sum(r.get("tsMs", 0) for r in rows)
    total_oracle_ms = sum(r.get("oracleMs", 0) for r in rows)
    print("=" * 72)
    print("P034 S0 GATE — independent verification")
    print(f"input: {raw_path}")
    print(f"gate spec: {gate_spec_path} (sha256 {sha256_hex(gate_spec_path.read_bytes())[:16]}…)")
    print(f"seed: {gate['seed']}  rows: {len(rows)} "
          f"(fixed {sum(1 for r in rows if r['set'] == 'fixed')}, "
          f"generated {sum(1 for r in rows if r['set'] == 'generated')}, "
          f"fail-closed {sum(1 for r in rows if r['set'] == 'fail-closed')})")
    print(f"engine time: TS total {total_ms} ms, Oracle total {total_oracle_ms} ms")
    print("-" * 72)
    print("per-family finding recall (generated set; own finding code only):")
    for fam in sorted(FAMILY_FINDING_CODE):
        p = per_family[fam]
        print(
            f"  {fam}: n={p['denominator']:3d}  TS {p['tpTs']:3d} "
            f"({p['recallTs']:.3f})  Oracle {p['tpOracle']:3d} ({p['recallOracle']:.3f})"
            + (f"  overlap TS {p['overlapTs']} Oracle {p['overlapOracle']}"
               if p["overlapTs"] or p["overlapOracle"] else "")
        )
    print(f"overall verdict recall: TS "
          f"{sum(1 for r in fault_rows if r['tsVerdict'] == 'INCOMPLETE')}/{len(fault_rows)}, "
          f"Oracle {sum(1 for r in fault_rows if r['oracleVerdict'] == 'INCOMPLETE')}/{len(fault_rows)}")
    print(f"false-positive rate: TS {fpr['ts']:.4f} "
          f"({sum(1 for r in clean_rows if r['tsVerdict'] == 'INCOMPLETE')}/{len(clean_rows)}), "
          f"Oracle {fpr['oracle']:.4f} "
          f"({sum(1 for r in clean_rows if r['oracleVerdict'] == 'INCOMPLETE')}/{len(clean_rows)})")
    print(f"clean COMPLETE: TS {clean_complete['ts']}/{len(clean_rows)}, "
          f"Oracle {clean_complete['oracle']}/{len(clean_rows)}")
    print(f"family coverage: {len(set(covered))}/12")
    print(f"TS/Oracle parity mismatches: {len(parity_bad)}")
    print(f"fail-closed variants: {len(gate['failClosedVariants']['variants'])} checked, "
          f"COMPLETE count: 0" if not fc_bad else f"FAILURES: {fc_bad}")
    print(f"determinism: {det.get('runs')} runs, distinct core hashes "
          f"{det.get('distinctCoreHashes')}")
    for n in notes:
        print(f"NOTE: {n}")
    print("=" * 72)
    if failures:
        print(f"S0 FAIL — {len(failures)} failed check(s):")
        for f in failures:
            print(f"  FAIL: {f}")
        return 1
    print("S0 PASS — every gate check passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
