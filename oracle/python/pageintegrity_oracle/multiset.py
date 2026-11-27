"""Key-multiset and expected-total analysis for the PageIntegrity Oracle.

PROJECT_BOOK section 8.2:
- M_pages(k): the multiset of normalized keys over all captured pages.
- N_pages = total rows, U_pages = distinct keys, D_pages = N - U.
- D_pages > 0 proves at least one key repeats.
- With an authoritative expectedTotal, U_pages < value proves at
  least one record is missing (under the key-unique, same-snapshot
  assumption), and N_pages != value is itself an inconsistency.

PROJECT_BOOK section 12.1 (F03): a duplicate that substitutes for a
real record — unique keys equal the expected total while the page row
count does not — is INCOMPLETE, not hidden by the matching totals.

Scope/snapshot binding (section 0.5): fingerprints that are present
but unequal contradict each other (INCOMPLETE); a missing fingerprint
is a premise gap, never a contradiction (TRACE_CONTRACT section 8
decision 10; the verdict layer turns it into UNPROVABLE).

Fail-closed suspensions (section 0.5 / 8.4): duplicate and count
findings require a stable unique key (key.path present, key.type
present, uniqueWithinSnapshot true). Count comparisons additionally
require every page captured and an authoritative expectedTotal
(value present, basis SOURCE_COUNT). When a premise is missing the
check is suspended, not passed — the verdict layer reports the gap.
"""

from __future__ import annotations

from collections import Counter

from .errors import Finding
from .keys import key_fingerprint

__all__ = ["analyze_key_multiset", "MultisetResult"]


class MultisetResult:
    """Counts and suspension flags for the verdict layer."""

    def __init__(self) -> None:
        self.page_record_count = 0
        self.unique_key_count: int | None = None
        self.duplicate_key_count: int | None = None
        self.key_usable = False
        self.all_captured = True
        self.total_authoritative = False
        self.counts_compared = False


def _key_usable(trace: dict) -> bool:
    """A stable unique key exists for duplicate detection (section 0.5).

    Note: uniquenessBasis is NOT required here — a key declared unique
    (uniqueWithinSnapshot=true) with a user-asserted basis is still a
    uniqueness claim a duplicate contradicts; the basis only gates the
    COMPLETE premise STABLE_UNIQUE_KEY in the verdict layer.
    """
    key = trace.get("key", {})
    return (
        key.get("path") is not None
        and key.get("type") is not None
        and key.get("uniqueWithinSnapshot") is True
    )


def analyze_key_multiset(trace: dict) -> tuple[list[Finding], MultisetResult]:
    findings: list[Finding] = []
    result = MultisetResult()
    pages = trace.get("pages", [])
    key_spec = trace.get("key", {})
    expected_total = trace.get("expectedTotal", {})
    snapshot = trace.get("snapshot", {})
    scope = trace.get("scope", {})

    result.all_captured = all(page.get("recordsCaptured") is True for page in pages)
    result.total_authoritative = (
        expected_total.get("value") is not None
        and expected_total.get("basis") == "SOURCE_COUNT"
    )
    result.key_usable = _key_usable(trace)

    # M_pages is built from captured pages only: an uncaptured page's
    # record list is not authoritative (section 0.2 recordsCaptured).
    captured_records: list[tuple[str, str, int]] = []  # (key, rowSha256, page)
    for position, page in enumerate(pages):
        if page.get("recordsCaptured") is not True:
            continue
        for record in page.get("records", []):
            captured_records.append(
                (record.get("key"), record.get("rowSha256"), position)
            )
    result.page_record_count = sum(len(page.get("records", [])) for page in pages)

    if result.key_usable:
        counts: Counter[str] = Counter(key for key, _, _ in captured_records)
        result.unique_key_count = len(counts)
        result.duplicate_key_count = sum(c - 1 for c in counts.values() if c > 1)
        n_pages = len(captured_records)
        u_pages = len(counts)
        d_pages = n_pages - u_pages
        # Duplicate keys (F01 same-page / F02 cross-page).
        occurrences: dict[str, list[tuple[int, str]]] = {}
        for key, digest, position in captured_records:
            occurrences.setdefault(key, []).append((position, digest))
        for key in sorted(occurrences):
            places = occurrences[key]
            if len(places) < 2:
                continue
            pages_seen = {position for position, _ in places}
            second_position = sorted(position for position, _ in places)[1]
            if len(pages_seen) == 1:
                findings.append(
                    Finding(
                        code="DUPLICATE_KEY_SAME_PAGE",
                        page_index=second_position,
                        key_fingerprint=key_fingerprint(key),
                        field_path=f"/pages/{second_position}/records",
                        expected="each key at most once per page",
                        actual=f"key occurs {len(places)} times on page {second_position}",
                        family="F01",
                        message=f"key occurs {len(places)} times on page {second_position}",
                    )
                )
            else:
                findings.append(
                    Finding(
                        code="DUPLICATE_KEY_CROSS_PAGE",
                        page_index=second_position,
                        key_fingerprint=key_fingerprint(key),
                        field_path=f"/pages/{second_position}/records",
                        expected="each key at most once across all pages",
                        actual=(
                            f"key occurs {len(places)} times across pages "
                            f"{sorted(pages_seen)}"
                        ),
                        family="F02",
                        message=(
                            f"key occurs {len(places)} times across pages "
                            f"{sorted(pages_seen)}"
                        ),
                    )
                )
        # F03: duplicate substitutes for a missing record — unique keys
        # equal the authoritative total while the page row count does not.
        value = expected_total.get("value")
        if (
            d_pages > 0
            and result.total_authoritative
            and value is not None
            and u_pages == value
            and n_pages != value
        ):
            findings.append(
                Finding(
                    code="DUPLICATE_SUBSTITUTES_MISSING",
                    key_fingerprint="",
                    field_path="/expectedTotal/value",
                    expected=f"page rows == unique keys == {value}",
                    actual=f"page rows {n_pages}, unique keys {u_pages}",
                    family="F03",
                    message=(
                        "unique keys equal the expected total but a "
                        "duplicate row substitutes for a real record"
                    ),
                )
            )
        # Count comparisons (only when every page is captured and the
        # total is authoritative; otherwise the gap is a premise, not
        # a contradiction).
        if result.all_captured and result.total_authoritative and value is not None:
            result.counts_compared = True
            if n_pages != value:
                findings.append(
                    Finding(
                        code="COUNT_MISMATCH",
                        field_path="/expectedTotal/value",
                        expected=f"page record count == {value}",
                        actual=f"page record count {n_pages}",
                        family="",
                        message=(
                            f"page record count {n_pages} != expected total {value}"
                        ),
                    )
                )
            if u_pages != value:
                findings.append(
                    Finding(
                        code="COUNT_MISMATCH",
                        field_path="/expectedTotal/value",
                        expected=f"unique key count == {value}",
                        actual=f"unique key count {u_pages}",
                        family="",
                        message=(
                            f"unique key count {u_pages} != expected total {value}"
                        ),
                    )
                )

    # Scope / snapshot binding: present-but-unequal is a contradiction
    # (INCOMPLETE); a missing side is a premise gap, not a finding.
    scope_sha = scope.get("sha256")
    snapshot_scope = snapshot.get("scopeSha256")
    total_scope = expected_total.get("scopeSha256")
    pairs = [
        (scope_sha, snapshot_scope, "/snapshot/scopeSha256", "scope.sha256"),
        (scope_sha, total_scope, "/expectedTotal/scopeSha256", "scope.sha256"),
        (snapshot_scope, total_scope, "/expectedTotal/scopeSha256", "snapshot.scopeSha256"),
    ]
    for left, right, field_path, left_name in pairs:
        if left is not None and right is not None and left != right:
            findings.append(
                Finding(
                    code="SCOPE_MISMATCH",
                    field_path=field_path,
                    expected=f"equal to {left_name} {left}",
                    actual=str(right),
                    family="",
                    message=(
                        f"scope fingerprint {right} at {field_path} does not "
                        f"equal {left_name} {left}"
                    ),
                )
            )
    snapshot_id = snapshot.get("id")
    total_snapshot_id = expected_total.get("snapshotId")
    if (
        snapshot_id is not None
        and total_snapshot_id is not None
        and snapshot_id != total_snapshot_id
    ):
        findings.append(
            Finding(
                code="SNAPSHOT_MISMATCH",
                field_path="/expectedTotal/snapshotId",
                expected=f"equal to snapshot.id {snapshot_id}",
                actual=str(total_snapshot_id),
                family="",
                message=(
                    "expectedTotal.snapshotId does not equal snapshot.id"
                ),
            )
        )
    return findings, result
