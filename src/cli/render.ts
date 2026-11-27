/**
 * Report rendering for the PageIntegrity CLI (P034-T010).
 *
 * Two renderings of a `pageintegrity.report/v1` (PROJECT_BOOK §9.4):
 * a one-screen human summary for stdout, and a self-contained HTML
 * page (no external resources; every value from the report is
 * HTML-escaped, because a trace can carry arbitrary strings). The
 * JSON form is the report object itself, serialized with 2-space
 * indent (the same shape the Oracle CLI writes).
 *
 * Pure functions, no I/O. Only erasable TypeScript syntax is used
 * (no enums, no parameter properties) so Node's type stripping can
 * load it.
 */
import type { AuditReport } from "../core/report.ts";

/** Serialize a report as JSON text (2-space indent, trailing newline). */
export function serializeReportJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Escape a value for safe interpolation into HTML text/attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function verdictClass(verdict: string): string {
  switch (verdict) {
    case "COMPLETE":
      return "complete";
    case "INCOMPLETE":
      return "incomplete";
    case "UNPROVABLE":
      return "unprovable";
    default:
      return "invalid";
  }
}

function countLine(report: AuditReport): string {
  const c = report.counts;
  const parts: string[] = [];
  if (c.pageCount !== null) parts.push(`pages=${c.pageCount}`);
  if (c.pageRecordCount !== null) {
    parts.push(`pageRecords=${c.pageRecordCount}`);
  }
  if (c.uniqueKeyCount !== null) parts.push(`uniqueKeys=${c.uniqueKeyCount}`);
  if (c.duplicateKeyCount !== null) {
    parts.push(`duplicateKeys=${c.duplicateKeyCount}`);
  }
  if (c.outputRecordCount !== null) {
    parts.push(`outputRecords=${c.outputRecordCount}`);
  }
  if (c.expectedTotal !== null) parts.push(`expectedTotal=${c.expectedTotal}`);
  return parts.length > 0 ? parts.join(" ") : "counts unavailable";
}

function proofSummary(report: AuditReport): string {
  let pass = 0;
  let fail = 0;
  let unknown = 0;
  for (const condition of report.proofConditions) {
    if (condition.status === "PASS") pass += 1;
    else if (condition.status === "FAIL") fail += 1;
    else unknown += 1;
  }
  return `${pass} PASS, ${fail} FAIL, ${unknown} UNKNOWN`;
}

/** True iff any finding uses a §0.6 over-limit specific code. */
export function limitFindingFired(report: AuditReport): boolean {
  const specific = new Set(Object.keys(report.limitCodeMapping.specific));
  return report.findings.some((f) => specific.has(f.code));
}

/**
 * One-screen human summary for stdout. Stable line order (verdict,
 * run, counts, proof conditions, findings, limit mapping, known
 * divergences, report destination) so scripts can grep it.
 */
export function renderHumanSummary(
  report: AuditReport,
  reportDestination: string | null,
): string {
  const lines: string[] = [];
  lines.push(`verdict: ${report.verdict}`);
  if (report.runId !== null) lines.push(`run: ${report.runId}`);
  lines.push(`counts: ${countLine(report)}`);
  lines.push(`proof conditions: ${proofSummary(report)}`);
  lines.push(`findings (${report.findings.length}):`);
  for (const f of report.findings) {
    const page = f.pageIndex === null ? "n/a" : String(f.pageIndex);
    lines.push(
      `  [${f.severity}] ${f.code} ${f.fieldPath} (page ${page}) expected=${JSON.stringify(f.expected)} actual=${JSON.stringify(f.actual)} — ${f.message}`,
    );
  }
  if (limitFindingFired(report)) {
    const mapping = report.limitCodeMapping;
    const specific = Object.keys(mapping.specific).join(", ");
    lines.push(
      `limit mapping: ${mapping.literal} -> ${specific} (${mapping.note})`,
    );
  }
  if (report.knownDivergences.length > 0) {
    for (const d of report.knownDivergences) {
      lines.push(`known divergence: ${d.id} — ${d.summary}`);
    }
  }
  if (reportDestination !== null) {
    lines.push(`report written to: ${reportDestination}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Render a report as a self-contained HTML page. */
export function renderReportHtml(report: AuditReport): string {
  const esc = escapeHtml;
  const counts = report.counts;
  const countRow = (label: string, value: number | null): string =>
    `<tr><td>${esc(label)}</td><td>${value === null ? "—" : esc(String(value))}</td></tr>`;
  const proofRows = report.proofConditions
    .map(
      (c) =>
        `<tr><td>${esc(c.conditionId)}</td><td class="${c.status.toLowerCase()}">${esc(c.status)}</td><td>${esc(c.message)}</td><td>${esc(c.evidenceRefs.join(", "))}</td></tr>`,
    )
    .join("\n");
  const findingRows = report.findings
    .map(
      (f) =>
        `<tr><td>${esc(f.code)}</td><td>${esc(f.severity)}</td><td>${f.pageIndex === null ? "—" : esc(String(f.pageIndex))}</td><td>${esc(f.fieldPath)}</td><td>${esc(f.expected)}</td><td>${esc(f.actual)}</td><td>${esc(f.message)}</td></tr>`,
    )
    .join("\n");
  const mappingRows = Object.entries(report.limitCodeMapping.specific)
    .map(([code, meaning]) => `<tr><td>${esc(code)}</td><td>${esc(meaning)}</td></tr>`)
    .join("\n");
  const divergenceRows = report.knownDivergences
    .map(
      (d) => `<tr><td>${esc(d.id)}</td><td>${esc(d.summary)}</td><td>${esc(d.detail)}</td></tr>`,
    )
    .join("\n");
  const listItems = (items: readonly string[]): string =>
    items.length > 0
      ? items.map((item) => `<li>${esc(item)}</li>`).join("\n")
      : "<li>—</li>";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>PageIntegrity report — ${esc(report.verdict)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#111}
.badge{display:inline-block;padding:.2rem .6rem;border-radius:.3rem;color:#fff;font-weight:700}
.complete{background:#1a7f37}.incomplete{background:#b3261e}.unprovable{background:#9a6700}.invalid{background:#5b5b5b}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}
th,td{border:1px solid #ccc;padding:.35rem .5rem;text-align:left;vertical-align:top}
th{background:#f2f2f2}
.PASS{color:#1a7f37;font-weight:700}.FAIL{color:#b3261e;font-weight:700}.UNKNOWN{color:#9a6700;font-weight:700}
code{word-break:break-all}
</style>
</head>
<body>
<h1>PageIntegrity report <span class="badge ${verdictClass(report.verdict)}">${esc(report.verdict)}</span></h1>
<p>schema: <code>${esc(report.schema)}</code> &middot; run: <code>${report.runId === null ? "—" : esc(report.runId)}</code> &middot; schema version: <code>${esc(report.schemaVersion)}</code> &middot; generated at: <code>${report.generatedAt === undefined ? "—" : esc(report.generatedAt)}</code></p>
<h2>Counts</h2>
<table>
<tr><th>count</th><th>value</th></tr>
${countRow("pages", counts.pageCount)}
${countRow("page records", counts.pageRecordCount)}
${countRow("unique keys", counts.uniqueKeyCount)}
${countRow("duplicate keys", counts.duplicateKeyCount)}
${countRow("output records", counts.outputRecordCount)}
${countRow("expected total", counts.expectedTotal)}
</table>
<h2>Proof conditions (${esc(proofSummary(report))})</h2>
<table>
<tr><th>condition</th><th>status</th><th>message</th><th>evidence</th></tr>
${proofRows}
</table>
<h2>Findings (${report.findings.length})</h2>
<table>
<tr><th>code</th><th>severity</th><th>page</th><th>field</th><th>expected</th><th>actual</th><th>message</th></tr>
${findingRows}
</table>
<h2>Artifact hashes</h2>
<table>
<tr><th>artifact</th><th>SHA-256</th></tr>
<tr><td>trace bytes</td><td><code>${report.artifactHashes.traceSha256 === null ? "—" : esc(report.artifactHashes.traceSha256)}</code></td></tr>
<tr><td>output file</td><td><code>${report.artifactHashes.outputSha256 === undefined || report.artifactHashes.outputSha256 === null ? "—" : esc(report.artifactHashes.outputSha256)}</code></td></tr>
<tr><td>output file (claimed)</td><td><code>${report.artifactHashes.outputSha256Claimed === undefined || report.artifactHashes.outputSha256Claimed === null ? "—" : esc(report.artifactHashes.outputSha256Claimed)}</code></td></tr>
</table>
<h2>Limit mapping (PROJECT_BOOK §0.6)</h2>
<p>Literal code: <code>${esc(report.limitCodeMapping.literal)}</code>. ${esc(report.limitCodeMapping.note)}</p>
<table>
<tr><th>specific code</th><th>meaning</th></tr>
${mappingRows}
</table>
<h2>Known divergences</h2>
<table>
<tr><th>id</th><th>summary</th><th>detail</th></tr>
${divergenceRows}
</table>
<h2>Assumptions</h2>
<ul>
${listItems(report.assumptions)}
</ul>
<h2>Limitations</h2>
<ul>
${listItems(report.limitations)}
</ul>
</body>
</html>
`;
}
