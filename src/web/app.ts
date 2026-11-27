/**
 * PageIntegrity Web UI — main-thread controller (P034-T011,
 * PROJECT_BOOK §7).
 *
 * Local, offline, no persistence: input files are read into memory,
 * sent to the audit worker (transferred — the main thread's copies
 * are detached), and dropped on Clear. Nothing is written to
 * localStorage, IndexedDB, cookies, or any server; refreshing the
 * page loses the session (§7.3).
 *
 * The UI never decides a verdict: every verdict, finding and proof
 * condition is rendered from the `pageintegrity.report/v1` the
 * worker returns (which comes from the frozen core's `auditBundle`).
 * The timeline is a read-only display of the user's own trace pages;
 * the diff panel groups the report's findings by category; proof
 * conditions link to their evidence field paths.
 *
 * Three-state visual rules (§7.2): COMPLETE green + ✓, INCOMPLETE
 * red + ✕, UNPROVABLE amber + ? with the explicit wording "无法证明
 * 完整" and no "通过" implication anywhere in the UNPROVABLE view.
 * INVALID_INPUT is an error page, never a verdict banner. State is
 * distinguished by shape and label as well as colour.
 *
 * Redaction (§7.3): keys/cursors are fingerprinted/masked by
 * default; revealing a raw key/cursor needs an explicit click, and
 * the export redaction mode (hash / mask / retain) is a separate
 * control. Replacing or removing an input clears any displayed
 * report immediately — a stale COMPLETE must never linger.
 *
 * Only erasable TypeScript syntax is used.
 */
import type { AuditReport } from "../core/report.ts";
import type { TraceV1 } from "../contract/trace-v1.ts";
import { AuditClient, defaultWorkerFactory } from "./worker-client.ts";
import {
  buildFingerprintMap,
  displayKey,
  maskCursor,
  type RedactionMode,
} from "./redact.ts";
import { escapeHtml, renderReportHtml } from "./html.ts";

type Verdict = AuditReport["verdict"];

interface FileMeta {
  name: string;
  size: number;
  sha256: string;
}

/** Categories for the diff panel (display grouping only). */
const DIFF_CATEGORIES: ReadonlyArray<{
  id: string;
  label: string;
  codes: ReadonlySet<string>;
}> = [
  { id: "duplicate", label: "重复键", codes: new Set(["DUPLICATE_KEY_SAME_PAGE", "DUPLICATE_KEY_CROSS_PAGE", "DUPLICATE_SUBSTITUTES_MISSING"]) },
  { id: "missing", label: "缺失键", codes: new Set(["OUTPUT_MISSING_RECORD"]) },
  { id: "extra", label: "额外键", codes: new Set(["OUTPUT_EXTRA_RECORD"]) },
  { id: "changed", label: "内容变更", codes: new Set(["OUTPUT_ROW_CHANGED"]) },
  { id: "count", label: "数量不一致", codes: new Set(["COUNT_MISMATCH", "OUTPUT_RECORD_COUNT_MISMATCH", "PAGE_OUTPUT_MULTIPLICITY_MISMATCH"]) },
  { id: "cursor", label: "游标断链", codes: new Set(["CURSOR_CYCLE", "CURSOR_MISMATCH", "PAGE_INDEX_GAP", "DUPLICATE_PAGE"]) },
  { id: "early", label: "提前终止", codes: new Set(["EARLY_TERMINATION", "HASMORE_WITHOUT_CURSOR", "CHAIN_NOT_CLOSED"]) },
  { id: "output", label: "输出文件", codes: new Set(["OUTPUT_MISSING", "OUTPUT_SHA256_MISMATCH", "OUTPUT_RECORD_KEY_MISSING"]) },
  { id: "scope", label: "范围 / 快照", codes: new Set(["SCOPE_MISMATCH", "SNAPSHOT_MISMATCH"]) },
  { id: "other", label: "其他", codes: new Set() },
];

const LIMIT_CODES = new Set([
  "OUTPUT_TOO_LARGE",
  "RECORD_TOO_LARGE",
  "TOTAL_RECORDS_EXCEEDED",
]);

const FIX_SUGGESTIONS: Readonly<Record<string, string>> = {
  PARSE_ERROR: "检查 trace 文件是否为合法 JSON（注意尾随逗号与 BOM）。",
  SCHEMA_VIOLATION: "对照 pageintegrity.trace/v1 契约核对字段、枚举与必填项。",
  DUPLICATE_PROPERTY: "trace JSON 中存在重复属性名，删除重复项后重试。",
  CURSOR_CREDENTIAL: "PLAIN 游标中不得出现 URL 或凭据字样，改用不透明 token 或其 SHA-256。",
  OUTPUT_TOO_LARGE: "输出文件超过 128 MiB 上限（INPUT_LIMIT_EXCEEDED），请拆分后重试。",
  RECORD_TOO_LARGE: "单条规范化记录超过 1 MiB 上限（INPUT_LIMIT_EXCEEDED）。",
  TOTAL_RECORDS_EXCEEDED: "跨页记录总数超过 100,000 上限（INPUT_LIMIT_EXCEEDED）。",
  OUTPUT_PARSE_ERROR: "输出文件须为合法 JSONL（每行一个对象）或 JSON_ARRAY。",
  OUTPUT_PATH_TRAVERSAL: "输出路径不得包含 .. 或绝对路径。",
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing element #${id}`);
  return node as T;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function shortDigest(hex: string): string {
  return hex === "" ? "—" : `${hex.slice(0, 12)}…`;
}

function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface AppState {
  traceText: string | null;
  trace: TraceV1 | null;
  traceFile: File | null;
  outputFile: File | null;
  traceMeta: FileMeta | null;
  outputMeta: FileMeta | null;
  report: AuditReport | null;
  running: boolean;
  redaction: RedactionMode;
  keyByFingerprint: Map<string, string>;
  downloadUrls: Array<string>;
}

const state: AppState = {
  traceText: null,
  trace: null,
  traceFile: null,
  outputFile: null,
  traceMeta: null,
  outputMeta: null,
  report: null,
  running: false,
  redaction: "hash",
  keyByFingerprint: new Map(),
  downloadUrls: [],
};

/**
 * Cancel discipline for the pre-post window: `startAudit` reads the
 * files before posting, and a cancel click during that read must
 * abort the post (not just terminate a worker that has no run yet).
 * `auditPosted` is true only between `client.audit(...)` and the
 * result/error callback.
 */
let auditPosted = false;
let cancelRequested = false;

const client = new AuditClient({
  factory: defaultWorkerFactory,
  callbacks: {
    onReady: (n) => {
      el("worker-status").textContent = `Worker 就绪（已加载 ${n} 个模块）`;
    },
    onResult: (_runId, report) => {
      auditPosted = false;
      state.running = false;
      state.report = report;
      // INVALID_INPUT is not an audit conclusion (the error panel says
      // so); the status line must not call it "审计完成" (T011 review F3).
      setStatus(
        report.verdict === "INVALID_INPUT"
          ? "输入无效 — 未进行审计"
          : `审计完成 — ${report.verdict}`,
      );
      renderReport();
      updateButtons();
    },
    onError: (_runId, message) => {
      auditPosted = false;
      state.running = false;
      showFatal(message);
      updateButtons();
    },
    onWorkerError: (message) => {
      setStatus(`Worker 加载失败：${message}。请刷新页面重试。`);
    },
  },
});

// Pre-warm the worker at page load so the first audit does not pay
// the one-time preload (Ajv closure + frozen schema + core import).
client.warmup();
setStatus("Worker 正在加载…");

function setStatus(text: string): void {
  el("worker-status").textContent = text;
}

function updateButtons(): void {
  (el("audit-btn") as HTMLButtonElement).disabled =
    state.traceMeta === null || state.running;
  (el("cancel-btn") as HTMLButtonElement).disabled = !state.running;
  (el("download-json") as HTMLButtonElement).disabled = state.report === null;
  (el("download-html") as HTMLButtonElement).disabled = state.report === null;
}

function clearReportDisplay(): void {
  state.report = null;
  el("summary").innerHTML = "";
  el("summary").hidden = true;
  el("timeline").innerHTML = "";
  el("timeline").hidden = true;
  el("diff-panel").innerHTML = "";
  el("diff-panel").hidden = true;
  el("proof-list").innerHTML = "";
  el("proof-section").hidden = true;
  el("error-panel").innerHTML = "";
  el("error-panel").hidden = true;
  el("report-section").hidden = true;
  updateButtons();
}

/** Drop every in-memory input, report and download URL. */
function clearAll(): void {
  client.dispose();
  state.traceText = null;
  state.trace = null;
  state.traceFile = null;
  state.outputFile = null;
  state.traceMeta = null;
  state.outputMeta = null;
  state.report = null;
  state.running = false;
  state.keyByFingerprint = new Map();
  for (const url of state.downloadUrls) URL.revokeObjectURL(url);
  state.downloadUrls = [];
  (el("trace-input") as HTMLInputElement).value = "";
  (el("output-input") as HTMLInputElement).value = "";
  el("trace-meta").textContent = "未选择文件";
  el("output-meta").textContent = "未选择文件";
  clearReportDisplay();
  setStatus("Worker 未启动");
  updateButtons();
}

function showFatal(message: string): void {
  const panel = el("error-panel");
  panel.hidden = false;
  panel.innerHTML =
    `<h2>内部错误</h2><p>${escapeHtml(message)}</p>` +
    `<p>这不是审计结论；请重试，问题持续请检查输入文件。</p>`;
  el("summary").hidden = true;
}

function verdictBanner(report: AuditReport): string {
  const v = report.verdict;
  if (v === "COMPLETE") {
    return `<div class="banner banner-complete" role="status" data-verdict="COMPLETE">
      <span class="banner-icon" aria-hidden="true">✓</span>
      <span class="banner-title">COMPLETE — 条件完整</span>
      <span class="banner-note">基于声明快照与来源总量的条件性结论；点击下方证明条件可展开全部前提。</span>
    </div>`;
  }
  if (v === "INCOMPLETE") {
    const first = report.findings[0];
    const firstText =
      first === undefined
        ? "存在反证。"
        : `第一处反证：${escapeHtml(first.code)}（页 ${first.pageIndex === null ? "—" : first.pageIndex}，${escapeHtml(first.fieldPath === "" ? "—" : first.fieldPath)}）。`;
    return `<div class="banner banner-incomplete" role="status" data-verdict="INCOMPLETE">
      <span class="banner-icon" aria-hidden="true">✕</span>
      <span class="banner-title">INCOMPLETE — 发现反证</span>
      <span class="banner-note">${firstText}</span>
    </div>`;
  }
  if (v === "UNPROVABLE") {
    const missing = report.proofConditions
      .filter((c) => c.status !== "PASS")
      .map((c) => c.conditionId);
    return `<div class="banner banner-unprovable" role="status" data-verdict="UNPROVABLE">
      <span class="banner-icon" aria-hidden="true">?</span>
      <span class="banner-title">UNPROVABLE — 无法证明完整</span>
      <span class="banner-note">未发现反证，但缺少证明前提，因此不能判定为完整——这不是通过。缺少的前提：${missing.length === 0 ? "（见证明条件）" : escapeHtml(missing.join("、"))}。</span>
    </div>`;
  }
  return "";
}

function renderSummary(report: AuditReport): void {
  const section = el("summary");
  section.hidden = false;
  const c = report.counts;
  const limit = report.findings.filter((f) => LIMIT_CODES.has(f.code));
  section.innerHTML =
    verdictBanner(report) +
    `<dl class="counts">
      <div><dt>记录总数</dt><dd>${c.pageRecordCount ?? "—"}</dd></div>
      <div><dt>唯一键数</dt><dd>${c.uniqueKeyCount ?? "—"}</dd></div>
      <div><dt>重复键数</dt><dd>${c.duplicateKeyCount ?? "—"}</dd></div>
      <div><dt>预期总量</dt><dd>${c.expectedTotal ?? "—"}</dd></div>
      <div><dt>页数</dt><dd>${c.pageCount ?? "—"}</dd></div>
      <div><dt>输出记录</dt><dd>${c.outputRecordCount ?? "—"}</dd></div>
      <div><dt>快照状态</dt><dd>${report.snapshot === null ? "—" : escapeHtml(report.snapshot.kind)}</dd></div>
      <div><dt>生成时间</dt><dd>${escapeHtml(report.generatedAt ?? "—")}</dd></div>
    </dl>` +
    (limit.length > 0
      ? `<p class="limit-banner" role="note">INPUT_LIMIT_EXCEEDED（PROJECT_BOOK §0.6）：${limit.map((f) => escapeHtml(f.code)).join("、")}。字面码 INPUT_LIMIT_EXCEEDED 对应上述具体码。</p>`
      : "") +
    `<details class="divergences"><summary>已知差异（${report.knownDivergences.length}）</summary><ul>${report.knownDivergences
      .map((d) => `<li><strong>${escapeHtml(d.id)}</strong>：${escapeHtml(d.summary)}</li>`)
      .join("")}</ul></details>`;
}

function cursorCell(
  value: { encoding: string; value: string } | null,
  pageIndex: number,
  which: string,
): string {
  if (value === null) return `<span class="cursor-null">null</span>`;
  const id = `cursor-${which}-${pageIndex}`;
  const masked =
    value.encoding === "SHA256" ? value.value : maskCursor(value.value, value.encoding);
  const shown = masked.length > 24 ? `${masked.slice(0, 24)}…` : masked;
  const label = `${value.encoding}:${shown}`;
  return `<span class="cursor" data-expanded="false" id="${id}">${escapeHtml(label)}</span>
    <button type="button" class="expand-btn" data-target="${id}" data-raw="${escapeHtml(value.value)}" data-masked="${escapeHtml(label)}">展开</button>`;
}

function renderTimeline(): void {
  const section = el("timeline");
  const trace = state.trace;
  if (trace === null) {
    section.hidden = true;
    section.innerHTML = "";
    return;
  }
  section.hidden = false;
  const findingsByPage = new Map<number, Array<string>>();
  for (const f of state.report?.findings ?? []) {
    if (f.pageIndex === null) continue;
    const list = findingsByPage.get(f.pageIndex) ?? [];
    list.push(f.code);
    findingsByPage.set(f.pageIndex, list);
  }
  const items = trace.pages
    .map((page, i) => {
      const codes = findingsByPage.get(i) ?? [];
      return `<li class="page-item${codes.length > 0 ? " has-finding" : ""}">
        <span class="page-index">第 ${page.index} 页</span>
        <span>请求游标 ${cursorCell(page.requestCursor, i, "req")}</span>
        <span>返回游标 ${cursorCell(page.returnCursor, i, "ret")}</span>
        <span>hasMore: ${page.hasMore ? "true" : "false"}</span>
        <span>记录 ${page.records.length} 条</span>
        <span>已捕获: ${page.recordsCaptured ? "是" : "否"}</span>
        <span>页摘要 ${escapeHtml(page.pageSha256 === null ? "—" : shortDigest(page.pageSha256))}</span>
        ${codes.length > 0 ? `<span class="page-findings">${codes.map((c) => escapeHtml(c)).join("、")}</span>` : ""}
      </li>`;
    })
    .join("");
  section.innerHTML = `<h2>页链时间线（${trace.pages.length} 页）</h2><ol class="page-list">${items}</ol>`;
}

function categoryOf(code: string): (typeof DIFF_CATEGORIES)[number] {
  for (const cat of DIFF_CATEGORIES) {
    if (cat.codes.has(code)) return cat;
  }
  return DIFF_CATEGORIES[DIFF_CATEGORIES.length - 1] as (typeof DIFF_CATEGORIES)[number];
}

function renderDiff(report: AuditReport): void {
  const section = el("diff-panel");
  if (report.findings.length === 0) {
    section.hidden = false;
    section.innerHTML = "<h2>差异面板</h2><p>无差异：未发现重复、缺失、额外或变更的记录。</p>";
    return;
  }
  section.hidden = false;
  const groups = new Map<string, typeof report.findings>();
  for (const f of report.findings) {
    const cat = categoryOf(f.code);
    const list = groups.get(cat.id) ?? [];
    list.push(f);
    groups.set(cat.id, list);
  }
  let html = "<h2>差异面板</h2>";
  for (const cat of DIFF_CATEGORIES) {
    const list = groups.get(cat.id);
    if (list === undefined || list.length === 0) continue;
    html += `<section class="diff-group"><h3>${escapeHtml(cat.label)}（${list.length}）</h3><ul>`;
    for (const f of list) {
      const keyText =
        f.keyFingerprint === ""
          ? ""
          : displayKey(
              state.keyByFingerprint.get(f.keyFingerprint) ?? null,
              f.keyFingerprint,
              state.redaction,
            );
      const rawKey = state.keyByFingerprint.get(f.keyFingerprint);
      html += `<li><strong>${escapeHtml(f.code)}</strong> · 页 ${f.pageIndex === null ? "—" : f.pageIndex} · <code>${escapeHtml(f.fieldPath === "" ? "—" : f.fieldPath)}</code>` +
        (keyText !== "" ? ` · 键 <span class="key-text">${escapeHtml(keyText)}</span>` : "") +
        (rawKey !== undefined && state.redaction !== "retain"
          ? ` <button type="button" class="expand-btn" data-raw="${escapeHtml(rawKey)}">展开原始键</button>`
          : "") +
        `<br>期望：${escapeHtml(f.expected === "" ? "—" : f.expected)}；实际：${escapeHtml(f.actual === "" ? "—" : f.actual)}<br>${escapeHtml(f.message)}</li>`;
    }
    html += "</ul></section>";
  }
  section.innerHTML = html;
}

function renderProof(report: AuditReport): void {
  const section = el("proof-section");
  const list = el("proof-list");
  if (report.proofConditions.length === 0) {
    section.hidden = true;
    list.innerHTML = "";
    return;
  }
  section.hidden = false;
  list.innerHTML = report.proofConditions
    .map((c) => {
      const icon = c.status === "PASS" ? "✓" : c.status === "FAIL" ? "✕" : "?";
      return `<li class="proof-${c.status.toLowerCase()}"><span class="proof-icon" aria-hidden="true">${icon}</span>
        <strong>${escapeHtml(c.conditionId)}</strong> — ${escapeHtml(c.status)}
        <span>${escapeHtml(c.message)}</span>
        ${c.evidenceRefs.length > 0 ? `<details><summary>证据来源（${c.evidenceRefs.length}）</summary><code>${c.evidenceRefs.map((r) => escapeHtml(r)).join("<br>")}</code></details>` : ""}
      </li>`;
    })
    .join("");
}

function renderInvalidInput(report: AuditReport): void {
  const panel = el("error-panel");
  panel.hidden = false;
  const items = report.findings
    .map((f) => {
      const suggestion = FIX_SUGGESTIONS[f.code] ?? "核对输入文件后重试。";
      return `<li><strong>${escapeHtml(f.code)}</strong> · <code>${escapeHtml(f.fieldPath === "" ? "—" : f.fieldPath)}</code><br>${escapeHtml(f.message)}<br>修复建议：${escapeHtml(suggestion)}</li>`;
    })
    .join("");
  const limit = report.findings.filter((f) => LIMIT_CODES.has(f.code));
  panel.innerHTML =
    `<h2>输入错误（INVALID_INPUT）</h2><p>这不是审计结论：输入未能通过校验，无法进行三态判定。</p>` +
    (limit.length > 0
      ? `<p class="limit-banner" role="note">INPUT_LIMIT_EXCEEDED（PROJECT_BOOK §0.6）：${limit.map((f) => escapeHtml(f.code)).join("、")}。</p>`
      : "") +
    `<ul>${items === "" ? "<li>未说明的输入错误。</li>" : items}</ul>`;
}

function renderReport(): void {
  const report = state.report;
  if (report === null) return;
  el("error-panel").hidden = true;
  el("error-panel").innerHTML = "";
  if (report.verdict === "INVALID_INPUT") {
    el("summary").hidden = true;
    el("timeline").hidden = true;
    el("diff-panel").hidden = true;
    el("proof-section").hidden = true;
    renderInvalidInput(report);
  } else {
    el("error-panel").hidden = true;
    renderSummary(report);
    renderTimeline();
    renderDiff(report);
    renderProof(report);
  }
  el("report-section").hidden = false;
  updateButtons();
}

async function readFileMeta(file: File): Promise<{ meta: FileMeta; buffer: ArrayBuffer }> {
  const buffer = await file.arrayBuffer();
  // File bytes SHA-256 (WebCrypto, over the raw bytes).
  const hashBytes = await crypto.subtle.digest("SHA-256", buffer);
  const sha = [...new Uint8Array(hashBytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { meta: { name: file.name, size: file.size, sha256: sha }, buffer };
}

async function onTraceFile(file: File): Promise<void> {
  const { meta, buffer } = await readFileMeta(file);
  // A new input invalidates any displayed report immediately.
  clearReportDisplay();
  state.traceFile = file;
  state.traceMeta = meta;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
  state.traceText = text;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // Invalid JSON: parsed stays null.
  }
  state.trace =
    parsed !== null &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { pages?: unknown }).pages)
      ? (parsed as TraceV1)
      : null;
  const format =
    state.trace === null
      ? "未知"
      : ((state.trace as unknown as { output?: { format?: string } }).output?.format ?? "未知");
  el("trace-meta").textContent =
    `${meta.name} · ${formatBytes(meta.size)} · SHA-256 ${shortDigest(meta.sha256)} · 输出格式 ${format}`;
  // Build the fingerprint -> raw-key map for the redaction views.
  if (state.trace !== null) {
    const keys: Array<string> = [];
    for (const page of state.trace.pages) {
      for (const record of page.records) keys.push(record.key);
    }
    state.keyByFingerprint = await buildFingerprintMap(keys);
  } else {
    state.keyByFingerprint = new Map();
  }
  updateButtons();
}

async function onOutputFile(file: File): Promise<void> {
  const { meta } = await readFileMeta(file);
  clearReportDisplay();
  state.outputFile = file;
  state.outputMeta = meta;
  el("output-meta").textContent =
    `${meta.name} · ${formatBytes(meta.size)} · SHA-256 ${shortDigest(meta.sha256)}`;
  updateButtons();
}

function download(filename: string, content: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  state.downloadUrls.push(url);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
}

function bind(): void {
  const traceInput = el("trace-input") as HTMLInputElement;
  const outputInput = el("output-input") as HTMLInputElement;
  traceInput.addEventListener("change", () => {
    const f = traceInput.files?.[0];
    if (f !== undefined) void onTraceFile(f);
  });
  outputInput.addEventListener("change", () => {
    const f = outputInput.files?.[0];
    if (f !== undefined) void onOutputFile(f);
  });
  const wireDrop = (zoneId: string, handler: (f: File) => Promise<void>) => {
    const zone = el(zoneId);
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
      const f = e.dataTransfer?.files?.[0];
      if (f !== undefined) void handler(f);
    });
  };
  wireDrop("trace-drop", onTraceFile);
  wireDrop("output-drop", onOutputFile);

  el("remove-trace").addEventListener("click", () => {
    clearReportDisplay();
    state.traceFile = null;
    state.traceMeta = null;
    state.trace = null;
    state.traceText = null;
    state.keyByFingerprint = new Map();
    traceInput.value = "";
    el("trace-meta").textContent = "未选择文件";
    updateButtons();
  });
  el("remove-output").addEventListener("click", () => {
    clearReportDisplay();
    state.outputFile = null;
    state.outputMeta = null;
    outputInput.value = "";
    el("output-meta").textContent = "未选择文件";
    updateButtons();
  });
  el("audit-btn").addEventListener("click", () => {
    if (state.traceFile === null || state.running) return;
    void (async () => {
      clearReportDisplay();
      cancelRequested = false;
      auditPosted = false;
      state.running = true;
      setStatus("审计中…（Worker 执行，可取消）");
      updateButtons();
      // Re-read the files fresh: the previous audit's bytes were
      // transferred to the worker and detached.
      const trace = await state.traceFile!.arrayBuffer();
      const output =
        state.outputFile === null ? null : await state.outputFile.arrayBuffer();
      // Cancel may have landed while the files were being read —
      // abort before posting so no result can surface afterwards.
      if (cancelRequested) {
        state.running = false;
        updateButtons();
        return;
      }
      client.audit(trace, output, utcNow());
      auditPosted = true;
    })();
  });
  el("cancel-btn").addEventListener("click", () => {
    if (!state.running) return;
    cancelRequested = true;
    if (auditPosted) {
      client.cancel();
      auditPosted = false;
    }
    state.running = false;
    setStatus("已取消：旧任务的结果不会显示。");
    updateButtons();
  });
  (el("redaction-select") as HTMLSelectElement).addEventListener("change", (e) => {
    state.redaction = (e.target as HTMLSelectElement).value as RedactionMode;
    if (state.report !== null) {
      renderDiff(state.report);
    }
  });
  el("download-json").addEventListener("click", () => {
    if (state.report === null) return;
    download(
      `pageintegrity-report-${state.report.runId ?? "unknown"}.json`,
      `${JSON.stringify(state.report, null, 2)}\n`,
      "application/json",
    );
  });
  el("download-html").addEventListener("click", () => {
    if (state.report === null) return;
    download(
      `pageintegrity-report-${state.report.runId ?? "unknown"}.html`,
      renderReportHtml(state.report, {
        redaction: state.redaction,
        keyByFingerprint: state.keyByFingerprint,
      }),
      "text/html",
    );
  });
  el("clear-btn").addEventListener("click", () => clearAll());

  // Delegated expand buttons (raw key / cursor reveal needs an explicit click, §7.3).
  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (!target.classList.contains("expand-btn")) return;
    const raw = target.getAttribute("data-raw");
    if (raw === null) return;
    const spanId = target.getAttribute("data-target");
    if (spanId !== null) {
      const span = document.getElementById(spanId);
      if (span !== null) {
        const expanded = span.getAttribute("data-expanded") === "true";
        if (expanded) {
          span.setAttribute("data-expanded", "false");
          span.textContent = target.getAttribute("data-masked") ?? "";
          target.textContent = "展开";
        } else {
          span.setAttribute("data-expanded", "true");
          span.textContent = raw;
          target.textContent = "收起";
        }
        return;
      }
    }
    // Key expand inside a diff entry: replace the masked text.
    const prev = target.previousElementSibling;
    if (prev !== null && prev.classList.contains("key-text")) {
      if (target.textContent === "展开原始键") {
        prev.textContent = raw;
        target.textContent = "收起";
      } else {
        target.textContent = "展开原始键";
        if (state.report !== null) renderDiff(state.report);
      }
    }
  });

  // Test-only hook for E2E assertions (booleans/counts only — never bytes).
  (window as unknown as { __pi: unknown }).__pi = {
    state: () => ({
      hasTrace: state.traceFile !== null,
      hasOutput: state.outputFile !== null,
      hasReport: state.report !== null,
      verdict: state.report === null ? null : (state.report.verdict as Verdict),
      running: state.running,
      workerReady: client.isReady(),
      redaction: state.redaction,
    }),
    hasInputs: () => state.traceFile !== null || state.outputFile !== null,
  };
  updateButtons();
}

bind();
