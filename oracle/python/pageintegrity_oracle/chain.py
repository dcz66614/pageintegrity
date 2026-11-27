"""Page-chain analysis for the PageIntegrity Oracle.

PROJECT_BOOK section 0.4 (pagination rules 1-7) and section 8.1:
- pages are 0..n-1 in order (F07: index gap / disorder);
- every non-last page has hasMore=true and a return cursor that the
  next page's request cursor equals exactly (F05: mismatch);
- hasMore=true with no return cursor is a contradiction (F09);
- a non-last page with hasMore=false terminates early (F08);
- the last page has hasMore=false and returnCursor=null;
- cursors must not form a cycle (F04);
- the same pageSha256 must not repeat across pages whose record lists
  are identical (F06; section 0.4 rule 5).

Only non-null cursors take part in linkage/cycle checks. Findings are
returned in deterministic order (the orchestrator sorts them anyway).
"""

from __future__ import annotations

from .errors import Finding

__all__ = ["analyze_page_chain"]


def _cursor_key(cursor) -> tuple | None:
    """A cursor's identity is its (encoding, value) pair, compared
    exactly (PROJECT_BOOK section 0.2)."""
    if cursor is None:
        return None
    return (cursor.get("encoding"), cursor.get("value"))


def analyze_page_chain(trace: dict) -> list[Finding]:
    findings: list[Finding] = []
    pages = trace.get("pages", [])
    n = len(pages)
    if n == 0:
        return findings  # schema layer already rejects this

    # Rule 2: indices strictly 0..n-1 (F07).
    for position, page in enumerate(pages):
        if page.get("index") != position:
            findings.append(
                Finding(
                    code="PAGE_INDEX_GAP",
                    page_index=position,
                    field_path=f"/pages/{position}/index",
                    expected=str(position),
                    actual=str(page.get("index")),
                    family="F07",
                    message=(
                        f"page at position {position} has index "
                        f"{page.get('index')}, expected {position}"
                    ),
                )
            )

    # Rules 3-4: hasMore / returnCursor / linkage, position by position.
    for position, page in enumerate(pages):
        is_last = position == n - 1
        has_more = page.get("hasMore")
        return_cursor = page.get("returnCursor")
        if not is_last:
            if has_more is False:
                findings.append(
                    Finding(
                        code="EARLY_TERMINATION",
                        page_index=position,
                        field_path=f"/pages/{position}/hasMore",
                        expected="true (a later page exists)",
                        actual="false",
                        family="F08",
                        message=(
                            f"page {position} declares hasMore=false but "
                            f"page {position + 1} follows"
                        ),
                    )
                )
            if has_more is True and return_cursor is None:
                findings.append(
                    Finding(
                        code="HASMORE_WITHOUT_CURSOR",
                        page_index=position,
                        field_path=f"/pages/{position}/returnCursor",
                        expected="a return cursor",
                        actual="null",
                        family="F09",
                        message=(
                            f"page {position} declares hasMore=true but "
                            "returns no cursor"
                        ),
                    )
                )
            next_page = pages[position + 1]
            next_request = next_page.get("requestCursor")
            if return_cursor is not None and next_request is not None:
                if _cursor_key(return_cursor) != _cursor_key(next_request):
                    findings.append(
                        Finding(
                            code="CURSOR_MISMATCH",
                            page_index=position + 1,
                            field_path=f"/pages/{position + 1}/requestCursor",
                            expected=str(return_cursor),
                            actual=str(next_request),
                            family="F05",
                            message=(
                                f"page {position + 1} requestCursor does not "
                                f"equal page {position} returnCursor"
                            ),
                        )
                    )
            elif return_cursor is not None and next_request is None:
                findings.append(
                    Finding(
                        code="CURSOR_MISMATCH",
                        page_index=position + 1,
                        field_path=f"/pages/{position + 1}/requestCursor",
                        expected=str(return_cursor),
                        actual="null",
                        family="F05",
                        message=(
                            f"page {position + 1} requestCursor is null but "
                            f"page {position} returned a cursor"
                        ),
                    )
                )
        else:
            if has_more is True and return_cursor is None:
                findings.append(
                    Finding(
                        code="HASMORE_WITHOUT_CURSOR",
                        page_index=position,
                        field_path=f"/pages/{position}/returnCursor",
                        expected="a return cursor",
                        actual="null",
                        family="F09",
                        message=(
                            f"last page {position} declares hasMore=true but "
                            "returns no cursor"
                        ),
                    )
                )
            elif has_more is True:
                findings.append(
                    Finding(
                        code="CHAIN_NOT_CLOSED",
                        page_index=position,
                        field_path=f"/pages/{position}/hasMore",
                        expected="false (no further page follows)",
                        actual="true",
                        family="",
                        message=(
                            f"last page {position} declares hasMore=true and "
                            "returns a cursor, but no further page follows"
                        ),
                    )
                )
            elif return_cursor is not None:
                findings.append(
                    Finding(
                        code="CHAIN_NOT_CLOSED",
                        page_index=position,
                        field_path=f"/pages/{position}/returnCursor",
                        expected="null (last page)",
                        actual=str(return_cursor),
                        family="",
                        message=(
                            f"last page {position} declares hasMore=false but "
                            "returns a cursor"
                        ),
                    )
                )

    # Cursor cycles (F04): a return-cursor value repeated across pages,
    # a request-cursor value requested by more than one page, or the
    # cursor walk revisiting a page.
    seen_return: dict[tuple, int] = {}
    for position, page in enumerate(pages):
        key = _cursor_key(page.get("returnCursor"))
        if key is None:
            continue
        if key in seen_return:
            findings.append(
                Finding(
                    code="CURSOR_CYCLE",
                    page_index=position,
                    field_path=f"/pages/{position}/returnCursor",
                    expected=f"a fresh cursor (first returned by page {seen_return[key]})",
                    actual=str(page.get("returnCursor")),
                    family="F04",
                    message=(
                        f"cursor {page.get('returnCursor')!r} is returned by "
                        f"both page {seen_return[key]} and page {position}"
                    ),
                )
            )
        else:
            seen_return[key] = position
    seen_request: dict[tuple, int] = {}
    for position, page in enumerate(pages):
        key = _cursor_key(page.get("requestCursor"))
        if key is None:
            continue
        if key in seen_request:
            findings.append(
                Finding(
                    code="CURSOR_CYCLE",
                    page_index=position,
                    field_path=f"/pages/{position}/requestCursor",
                    expected=f"a fresh cursor (first requested by page {seen_request[key]})",
                    actual=str(page.get("requestCursor")),
                    family="F04",
                    message=(
                        f"cursor {page.get('requestCursor')!r} is requested "
                        f"by both page {seen_request[key]} and page {position}"
                    ),
                )
            )
        else:
            seen_request[key] = position
    # Walk the cursor graph from page 0.
    request_to_position: dict[tuple, int] = {}
    for position, page in enumerate(pages):
        key = _cursor_key(page.get("requestCursor"))
        if key is not None and key not in request_to_position:
            request_to_position[key] = position
    visited = {0}
    position = 0
    while True:
        key = _cursor_key(pages[position].get("returnCursor"))
        if key is None or key not in request_to_position:
            break
        nxt = request_to_position[key]
        if nxt in visited:
            findings.append(
                Finding(
                    code="CURSOR_CYCLE",
                    page_index=nxt,
                    field_path=f"/pages/{position}/returnCursor",
                    expected="a cursor leading to an unvisited page",
                    actual=str(pages[position].get("returnCursor")),
                    family="F04",
                    message=(
                        f"following the return cursor of page {position} "
                        f"revisits page {nxt}"
                    ),
                )
            )
            break
        visited.add(nxt)
        position = nxt

    # Duplicate page (F06): the same pageSha256 on pages whose ordered
    # record lists are identical (PROJECT_BOOK section 0.4 rule 5).
    by_digest: dict[str, list[int]] = {}
    for position, page in enumerate(pages):
        digest = page.get("pageSha256")
        if digest is not None:
            by_digest.setdefault(digest, []).append(position)
    for digest, positions in sorted(by_digest.items()):
        if len(positions) < 2:
            continue
        first_records = [
            (r.get("key"), r.get("rowSha256"))
            for r in pages[positions[0]].get("records", [])
        ]
        for other in positions[1:]:
            other_records = [
                (r.get("key"), r.get("rowSha256"))
                for r in pages[other].get("records", [])
            ]
            if other_records == first_records:
                findings.append(
                    Finding(
                        code="DUPLICATE_PAGE",
                        page_index=other,
                        field_path=f"/pages/{other}/pageSha256",
                        expected=f"a digest distinct from page {positions[0]}",
                        actual=digest,
                        family="F06",
                        message=(
                            f"page {other} repeats the pageSha256 and the "
                            f"identical record list of page {positions[0]}"
                        ),
                    )
                )
    return findings
