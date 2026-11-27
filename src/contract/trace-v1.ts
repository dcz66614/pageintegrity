/**
 * pageintegrity.trace/v1 — TypeScript 类型定义。
 *
 * 与 specs/pageintegrity.trace.v1.schema.json 逐字段对应（PROJECT_BOOK §0，
 * 契约 ID PI-TRACE-V1-FROZEN-2026-11-27）。本文件只定义类型，不含校验逻辑；
 * 校验由 T002 的 Trace validator 实现。任何字段增删、改名或语义变化都必须
 * 先提交 ADR 并提升 SPEC_VERSION，不得静默修改。
 */

/** 固定契约字面值（PROJECT_BOOK §0.2）。 */
export const TRACE_SCHEMA_ID = "pageintegrity.trace/v1" as const;

/** 契约冻结 ID（PROJECT_BOOK §0.7）。 */
export const TRACE_CONTRACT_ID = "PI-TRACE-V1-FROZEN-2026-11-27" as const;

/** v1 容量上限（PROJECT_BOOK §0.6）。 */
export const TRACE_LIMITS = {
  /** trace 总记录数上限。 */
  maxRecords: 100_000,
  /** 页数上限。 */
  maxPages: 1_000,
  /** 输出文件字节上限（128 MiB）。 */
  maxOutputBytes: 128 * 1024 * 1024,
  /** 单条规范化记录字节上限（1 MiB）。 */
  maxRecordBytes: 1024 * 1024,
} as const;

/** 取数来源类型（§0.2）。 */
export type SourceKind = "N8N" | "DLT" | "GENERIC";

/** 采集方式（§0.2）。 */
export type CaptureMode = "INSTRUMENTED" | "MANUAL";

/** 快照类型（§0.2）。 */
export type SnapshotKind = "SOURCE_SNAPSHOT" | "IMMUTABLE_EXPORT" | "UNKNOWN";

/** 唯一键类型（§0.2）；v1 不支持浮点数主键。 */
export type KeyType = "STRING" | "INTEGER" | "UUID";

/** 键/游标编码（§0.2）。 */
export type KeyEncoding = "PLAIN" | "SHA256";

/** 唯一性依据（§0.2）。 */
export type UniquenessBasis =
  | "SOURCE_CONSTRAINT"
  | "SOURCE_CONTRACT"
  | "USER_ASSERTED"
  | "UNKNOWN";

/** 预期总量依据（§0.2）。 */
export type ExpectedTotalBasis = "SOURCE_COUNT" | "USER_ASSERTED" | "UNKNOWN";

/** 输出容器（§0.2）。 */
export type OutputFormat = "JSONL" | "JSON_ARRAY";

/** 64 位小写十六进制 SHA-256 摘要（v1 只接受小写，见 specs/TRACE_CONTRACT.md §8.1）。 */
export type Sha256Hex = string;

/** ISO-8601 UTC 时间戳（Z 或 +00:00 后缀）。 */
export type UtcDateTime = string;

/**
 * CursorRef（§0.2）：{ encoding, value }。
 * 数字游标转为无前导零的十进制字符串；不透明 token 原样保存或保存其 SHA-256。
 * PLAIN 时 value 不得是带 scheme:// 的完整 URL，也不得含凭据串。
 */
export interface CursorRef {
  encoding: KeyEncoding;
  value: string;
}

/** 取数来源（§0.2）。 */
export interface TraceSource {
  kind: SourceKind;
  /** 用户可读的非敏感来源标签。 */
  label: string;
  /** 生成 trace 的程序。 */
  producer: string;
  /** 生成 trace 的程序版本。 */
  producerVersion: string;
}

/** 单次提取运行（§0.2）。 */
export interface TraceRun {
  /** 单次提取运行的稳定 ID；不得使用真实凭据。 */
  id: string;
  startedAt: UtcDateTime;
  /** 结束不得早于开始（时序比较由校验器核验）。 */
  finishedAt: UtcDateTime;
  source: TraceSource;
}

/** 采集方式（§0.2）。 */
export interface TraceCapture {
  mode: CaptureMode;
}

/** 查询范围（§0.2）。 */
export interface TraceScope {
  /** 规范化查询范围指纹；可缺省（§8 决策 10），出现时须为 64 位小写十六进制；null 不允许。 */
  sha256?: Sha256Hex;
}

/** 数据快照（§0.2）。 */
export interface TraceSnapshot {
  kind: SnapshotKind;
  /** 来源提供的快照 ID，或不可变源导出物的 SHA-256 标识；未知时为 null。 */
  id: string | null;
  /** 快照建立时间；未知时为 null。 */
  capturedAt: UtcDateTime | null;
  /** 快照所覆盖的查询范围指纹。 */
  scopeSha256: Sha256Hex | null;
}

/** 稳定唯一键声明（§0.2）。 */
export interface TraceKey {
  /** 每条记录稳定唯一键所在路径（RFC 6901 JSON Pointer）；未知时为 null。 */
  path: string | null;
  type: KeyType | null;
  encoding: KeyEncoding | null;
  /** 来源契约是否声明该键在同一快照与查询范围内唯一。 */
  uniqueWithinSnapshot: boolean;
  uniquenessBasis: UniquenessBasis;
}

/** 权威预期总量（§0.2）。 */
export interface TraceExpectedTotal {
  /** 同一快照、同一查询范围内的权威预期记录数；未知时为 null。 */
  value: number | null;
  basis: ExpectedTotalBasis;
  /** 预期总量对应的快照 ID。 */
  snapshotId: string | null;
  /** 预期总量对应的查询范围指纹。 */
  scopeSha256: Sha256Hex | null;
}

/** 一条页记录（§0.2）。 */
export interface TracePageRecord {
  /** 按 key.type 规范化后的唯一键；SHA256 模式保存摘要而非原值。 */
  key: string;
  /** 完整记录按 RFC 8785 JCS 规范化后计算的 SHA-256。 */
  rowSha256: Sha256Hex;
}

/** 一页（§0.2）。 */
export interface TracePage {
  /** 从 0 开始，连续递增，不得跳号或重排。 */
  index: number;
  /** 发起本页请求时使用的游标；第一页必须为 null。 */
  requestCursor: CursorRef | null;
  /** 本页响应给出的下一页游标；它不是当前页游标。 */
  returnCursor: CursorRef | null;
  /** 来源明确给出的“是否还有下一页”。 */
  hasMore: boolean;
  /** 是否完整捕获本页所有记录的键和行摘要。 */
  recordsCaptured: boolean;
  /** 本页记录清单；空页必须显式使用空数组。 */
  records: TracePageRecord[];
  /** 本页按顺序排列的 (key,rowSha256) 清单经 JCS 规范化后的摘要；未捕获时为 null。 */
  pageSha256: Sha256Hex | null;
}

/** 最终输出文件元数据（§0.2）。 */
export interface TraceOutput {
  /** 相对 bundle 根目录的输出文件路径；不得绝对路径、不得包含 ..。 */
  path: string | null;
  format: OutputFormat;
  /** 最终输出文件原始字节的 SHA-256。 */
  sha256: Sha256Hex | null;
  /** 最终输出文件解析出的对象记录数。 */
  recordCount: number | null;
}

/** pageintegrity.trace/v1 根对象（§0.2）。 */
export interface TraceV1 {
  schema: typeof TRACE_SCHEMA_ID;
  run: TraceRun;
  capture: TraceCapture;
  scope: TraceScope;
  snapshot: TraceSnapshot;
  key: TraceKey;
  expectedTotal: TraceExpectedTotal;
  /** 至少一页，最多 1,000 页；第一页 index=0 且 requestCursor=null。 */
  pages: TracePage[];
  output: TraceOutput;
}
