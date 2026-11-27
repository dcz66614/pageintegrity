/**
 * HTML report rendering for the Web UI export (P034-T011).
 *
 * Produces the self-contained HTML report the user downloads
 * (PROJECT_BOOK §7.1 "下载 HTML 报告"). Same escaping discipline
 * as the CLI renderer (`src/cli/render.ts`): every value taken from
 * the report or the trace is HTML-escaped, because a trace can
 * carry arbitrary strings; the page references no external
 * resources. This module is deliberately independent of `src/cli/`
 * so the web/worker boundary stays clean.
 *
 * The renderer applies the chosen redaction mode to key values:
 * `hash` (default) shows fingerprints, `mask` shows masked keys,
 * `retain` shows full keys. The report JSON itself never contains
 * raw keys; only this HTML rendering can embed them, and only in
 * `retain` mode.
 *
 * Pure functions, no I/O. Only erasable TypeScript syntax is used.
 */
import type { AuditReport } from "../core/report.ts";
import { displayKey, type RedactionMode } from "./redact.ts";

/** Escape a value for safe interpolation into HTML text/attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface HtmlExportOptions {
  redaction: RedactionMode;
  /** fingerprint -> raw key, built from the trace; may be empty. */
  keyByFingerprint: ReadonlyMap<string, string>;
}

function verdictLabel(verdict: AuditReport["verdict"]): string {
  if (verdict === "COMPLETE") return "COMPLETE — 条件完整";
  if (verdict === "INCOMPLETE") return "INCOMPLETE — 发现反证";
  if (verdict === "UNPROVABLE") return "UNPROVABLE — 无法证明完整";
  return "INVALID_INPUT — 输入错误";
}

/**
 * Render a `pageintegrity.report/v1` as a self-contained HTML page.
 * The verdict line, counts, limit mapping, known divergences, proof
 * conditions and findings are all included; `generatedAt` is shown
 * whenever present. UNPROVABLE is rendered amber with the explicit
 * "无法证明完整" wording — never anything that reads as a pass.
 */
export function renderReportHtml(
  report: AuditReport,
  options: HtmlExportOptions,
): string {
  const { redaction, keyByFingerprint } = options;
  const limitFindings = report.findings.filter(
    (f) =>
      f.code === "OUTPUT_TOO_LARGE" ||
      f.code === "RECORD_TOO_LARGE" ||
      f.code === "TOTAL_RECORDS_EXCEEDED",
  );
  const rows = report.findings
    .map((f) => {
      const key =
        f.keyFingerprint === ""
          ? ""
          : displayKey(
              keyByFingerprint.get(f.keyFingerprint) ?? null,
              f.keyFingerprint,
              redaction,
            );
      return (
        `<tr><td>${escapeHtml(f.code)}</td>` +
        `<td>${f.pageIndex === null ? "—" : String(f.pageIndex)}</td>` +
        `<td>${escapeHtml(key === "" ? "—" : key)}</td>` +
        `<td>${escapeHtml(f.fieldPath === "" ? "—" : f.fieldPath)}</td>` +
        `<td>${escapeHtml(f.message)}</td></tr>`
      );
    })
    .join("\n");
  const conditions = report.proofConditions
    .map(
      (c) =>
        `<li><strong>${escapeHtml(c.conditionId)}</strong> — ${escapeHtml(c.status)}: ${escapeHtml(c.message)}</li>`,
    )
    .join("\n");
  const divergences = report.knownDivergences
    .map(
      (d) =>
        `<li><strong>${escapeHtml(d.id)}</strong>: ${escapeHtml(d.summary)}</li>`,
    )
    .join("\n");
  const counts = report.counts;
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>PageIntegrity 报告 — ${escapeHtml(report.verdict)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em;color:#1a1a1a}h1{font-size:1.4em}.verdict-COMPLETE{color:#1a7f37}.verdict-INCOMPLETE{color:#cf222e}.verdict-UNPROVABLE{color:#9a6700}.verdict-INVALID_INPUT{color:#cf222e}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left;font-size:.9em}</style>
</head><body>
<h1 class="verdict-${escapeHtml(report.verdict)}">${escapeHtml(verdictLabel(report.verdict))}</h1>
<p>runId: ${escapeHtml(report.runId ?? "—")} · schema: ${escapeHtml(report.schemaVersion)} · generatedAt: ${escapeHtml(report.generatedAt ?? "—")}</p>
<h2>计数</h2>
<p>页数 ${counts.pageCount ?? "—"} · 页记录 ${counts.pageRecordCount ?? "—"} · 唯一键 ${counts.uniqueKeyCount ?? "—"} · 重复键 ${counts.duplicateKeyCount ?? "—"} · 输出记录 ${counts.outputRecordCount ?? "—"} · 预期总量 ${counts.expectedTotal ?? "—"}</p>
${limitFindings.length > 0 ? `<h2>容量限制</h2><p>INPUT_LIMIT_EXCEEDED（PROJECT_BOOK §0.6）：${limitFindings.map((f) => escapeHtml(f.code)).join("、")}</p>` : ""}
<h2>证明条件</h2>
<ul>
${conditions === "" ? "<li>无（INVALID_INPUT 不产生证明条件）</li>" : conditions}
</ul>
<h2>发现 (${report.findings.length})</h2>
<table><thead><tr><th>代码</th><th>页</th><th>键 (${escapeHtml(redaction)})</th><th>字段路径</th><th>说明</th></tr></thead><tbody>
${rows === "" ? "<tr><td colspan=\"5\">无发现</td></tr>" : rows}
</tbody></table>
<h2>已知差异</h2>
<ul>
${divergences}
</ul>
</body></html>
`;
}
