# pageintegrity.trace/v1 — 字段清单与契约摘要

- **契约 ID：** `PI-TRACE-V1-FROZEN-2026-11-27`
- **规格版本：** 1.0.0（`PROJECT_BOOK.md` §0，`IMPLEMENTATION_PLAN.md` §0.1）
- **机器可读 Schema：** `specs/pageintegrity.trace.v1.schema.json`（JSON Schema Draft 2020-12）
- **来源：** `PROJECT_BOOK.md` §0（§0.2 冻结字段表为权威；本文件是其逐字段转写，不得自行增删改字段或语义）

“必填”列照抄规格书 §0.2：“是”表示该字段必须出现在 trace 中（值为 null 的字段仍须出现，见类型列）；“可空”仅 `scope.sha256` 一处，表示该字段本身可缺省——出现时须为 64 位小写十六进制字符串，null 不允许（见 §8 决策 10）。

## 1. 冻结字段清单

| 路径 | 类型 | 必填 | 语义与约束（PROJECT_BOOK §0.2 原文转写） | Schema 映射 |
|---|---|---|---|---|
| `schema` | string | 是 | 固定字面值 `pageintegrity.trace/v1` | `properties.schema.const` |
| `run.id` | string | 是 | 单次提取运行的稳定 ID；不得使用真实凭据 | `properties.run.properties.id` |
| `run.startedAt` | ISO-8601 UTC | 是 | 运行开始时间 | `properties.run.properties.startedAt` |
| `run.finishedAt` | ISO-8601 UTC | 是 | 运行结束时间；结束不得早于开始（时序比较由校验器核验，见 §5） | `properties.run.properties.finishedAt` |
| `run.source.kind` | enum | 是 | `N8N`、`DLT` 或 `GENERIC`；只标识来源类型，不触发连接 | `properties.run.properties.source.properties.kind` |
| `run.source.label` | string | 是 | 用户可读的非敏感来源标签 | `properties.run.properties.source.properties.label` |
| `run.source.producer` | string | 是 | 生成 trace 的程序 | `properties.run.properties.source.properties.producer` |
| `run.source.producerVersion` | string | 是 | 生成 trace 的程序版本 | `properties.run.properties.source.properties.producerVersion` |
| `capture.mode` | enum | 是 | `INSTRUMENTED` 或 `MANUAL`；用于报告证据等级，不代表密码学真实性 | `properties.capture.properties.mode` |
| `scope.sha256` | SHA-256 | 可空 | 规范化查询范围指纹；包含过滤条件和影响结果集合的参数，不含凭据；可缺省，出现时须为 64 位小写 hex，null 不允许（§8 决策 10） | `properties.scope.properties.sha256` |
| `snapshot.kind` | enum | 是 | `SOURCE_SNAPSHOT`、`IMMUTABLE_EXPORT` 或 `UNKNOWN` | `properties.snapshot.properties.kind` |
| `snapshot.id` | string/null | 是 | 来源提供的快照 ID，或不可变源导出物的 SHA-256 标识；未知时为 null | `properties.snapshot.properties.id` |
| `snapshot.capturedAt` | ISO-8601/null | 是 | 快照建立时间；未知时为 null | `properties.snapshot.properties.capturedAt` |
| `snapshot.scopeSha256` | SHA-256/null | 是 | 快照所覆盖的查询范围指纹 | `properties.snapshot.properties.scopeSha256` |
| `key.path` | JSON Pointer/null | 是 | 每条记录稳定唯一键所在路径；按 RFC 6901；未知时为 null | `properties.key.properties.path` |
| `key.type` | enum/null | 是 | `STRING`、`INTEGER`、`UUID`；v1 不支持浮点数主键 | `properties.key.properties.type` |
| `key.encoding` | enum/null | 是 | `PLAIN` 或 `SHA256`；敏感键建议使用 `SHA256` | `properties.key.properties.encoding` |
| `key.uniqueWithinSnapshot` | boolean | 是 | 来源契约是否声明该键在同一快照与查询范围内唯一 | `properties.key.properties.uniqueWithinSnapshot` |
| `key.uniquenessBasis` | enum | 是 | `SOURCE_CONSTRAINT`、`SOURCE_CONTRACT`、`USER_ASSERTED` 或 `UNKNOWN` | `properties.key.properties.uniquenessBasis` |
| `expectedTotal.value` | integer/null | 是 | 同一快照、同一查询范围内的权威预期记录数；未知时为 null | `properties.expectedTotal.properties.value` |
| `expectedTotal.basis` | enum | 是 | `SOURCE_COUNT`、`USER_ASSERTED` 或 `UNKNOWN` | `properties.expectedTotal.properties.basis` |
| `expectedTotal.snapshotId` | string/null | 是 | 预期总量对应的快照 ID | `properties.expectedTotal.properties.snapshotId` |
| `expectedTotal.scopeSha256` | SHA-256/null | 是 | 预期总量对应的查询范围指纹 | `properties.expectedTotal.properties.scopeSha256` |
| `pages[].index` | integer | 是 | 从 0 开始，连续递增，不得跳号或重排 | `properties.pages.items.properties.index` |
| `pages[].requestCursor` | CursorRef/null | 是 | 发起本页请求时使用的游标；第一页必须为 null | `properties.pages.items.properties.requestCursor` |
| `pages[].returnCursor` | CursorRef/null | 是 | 本页响应给出的下一页游标；它不是当前页游标 | `properties.pages.items.properties.returnCursor` |
| `pages[].hasMore` | boolean | 是 | 来源明确给出的“是否还有下一页” | `properties.pages.items.properties.hasMore` |
| `pages[].recordsCaptured` | boolean | 是 | 是否完整捕获本页所有记录的键和行摘要 | `properties.pages.items.properties.recordsCaptured` |
| `pages[].records[]` | array | 是 | 本页记录清单；空页必须显式使用空数组 | `properties.pages.items.properties.records` |
| `pages[].records[].key` | string | 是 | 按 `key.type` 规范化后的唯一键；`SHA256` 模式保存摘要而非原值 | `properties.pages.items.properties.records.items.properties.key` |
| `pages[].records[].rowSha256` | SHA-256 | 是 | 完整记录按 RFC 8785 JCS 规范化后计算的 SHA-256 | `properties.pages.items.properties.records.items.properties.rowSha256` |
| `pages[].pageSha256` | SHA-256/null | 是 | 本页按顺序排列的 `(key,rowSha256)` 清单经 JCS 规范化后的摘要；未捕获记录时为 null | `properties.pages.items.properties.pageSha256` |
| `output.path` | relative path/null | 是 | 相对 bundle 根目录的输出文件路径；不得绝对路径、不得包含 `..` | `properties.output.properties.path` |
| `output.format` | enum | 是 | `JSONL` 或 `JSON_ARRAY` | `properties.output.properties.format` |
| `output.sha256` | SHA-256/null | 是 | 最终输出文件原始字节的 SHA-256 | `properties.output.properties.sha256` |
| `output.recordCount` | integer/null | 是 | 最终输出文件解析出的对象记录数 | `properties.output.properties.recordCount` |

共 36 个叶字段（规格书 §0.2 表格为 34 行，其中 `run.startedAt / run.finishedAt` 与 `run.source.producer / producerVersion` 各合并为一行，本清单将其拆开）。

## 2. 文件组合

一次审计输入由两个本地文件组成（§0.1）：

1. `trace.json`：本次审计的 trace（即本契约描述的对象）。
2. `output.jsonl` 或 `output.json`：被审计的最终输出文件，内容为 JSON 对象记录。

MVP 只支持 JSONL 与 JSON Array 两种输出容器。`trace.json` 不保存授权头、Cookie、API Key、完整请求 URL 或原始请求体。查询范围用脱敏后的 SHA-256 指纹表示；敏感游标可用 SHA-256 指纹代替原值。

## 3. CursorRef 与游标规则

`CursorRef` 的固定结构为 `{ "encoding": "PLAIN" | "SHA256", "value": "..." }`（§0.2）：

- 页码、offset 等数字游标转换为无前导零的十进制字符串；
- 不透明 token 原样保存或保存其 SHA-256；
- 下一页 `requestCursor` 必须与上一页 `returnCursor` 完全相等；
- 不得把完整 URL、Authorization、Cookie 或含凭据查询串作为 `PLAIN` 游标写入 trace。

Schema 强制的子集：`PLAIN` 时 value 不得匹配 `scheme://`（见 §8）；`SHA256` 时 value 必须是 64 位小写十六进制摘要（§8.1）。Authorization/Cookie 等凭据串的扫描由记录器与校验器（T002）执行，不在 schema 内（见 §5、§8）。

## 4. JCS 与摘要规则

`rowSha256` 使用 RFC 8785 JSON Canonicalization Scheme（JCS）对完整 JSON 对象规范化后计算（§0.2）：

- JSON 数字遵守 JCS/ECMAScript 数值语义；
- 超过安全整数范围的 ID 应作为字符串保存，不得以浮点数近似；
- `key` 的整数编码采用无前导零的十进制字符串；
- UUID 采用小写标准连字符形式；
- 字符串键保持原始 Unicode 字符序列，不做隐式大小写折叠或 trim。

`pageSha256` 是本页按顺序排列的 `(key,rowSha256)` 清单经 JCS 规范化后的摘要（§8.1）。摘要的实际计算与比对由校验器（T002）与分析器（T005–T007）实现；本任务只冻结摘要的格式与语义。

## 5. 强制边界：schema 内 vs schema 外

JSON Schema 能表达结构、类型、枚举、可空性与单值约束，但不能表达跨字段比较、跨页聚合与解析层规则。下表逐项登记每条 §0 规则的强制位置；独立审查员逐字段核对时以本表为准，不得把 schema 外的规则误当成已由 schema 保证。

| 规则（来源） | Schema 强制 | Schema 外强制位置 |
|---|---|---|
| 字段存在、类型、枚举、可空性、单值上限（§0.2、§0.6） | 是 | — |
| `pages` 至少 1 页、至多 1,000 页（§0.2、§0.6） | 是（`minItems`/`maxItems`） | — |
| 第一页 `index=0` 且 `requestCursor=null`（§0.4 规则 1） | 是（`prefixItems`） | — |
| 单页记录数 ≤100,000（§0.6 总量上限的单页推论） | 是（`records.maxItems`） | — |
| `run.finishedAt` 不早于 `run.startedAt`（§0.2） | 否 | T002 校验器（时序比较） |
| 页码严格 `0..n-1`、游标链闭合、hasMore/returnCursor 一致、无环、无重复页（§0.4 规则 2–7） | 否（除首项外） | T005 分页链分析器 |
| 跨页记录总量 ≤100,000、输出文件 ≤128 MiB、单条规范化记录 ≤1 MiB（§0.6） | 否 | T002 校验器（聚合计数与字节计数） |
| 拒绝重复 JSON object property、非法 JSON、超深嵌套、超限字段（§0.6） | 否 | 解析层（T002；本任务的 `test-contract.mjs` 已实现重复属性扫描作为示范） |
| JSONL 无 BOM/空白行/非对象行；JSON_ARRAY 无非对象成员（§0.6） | 否 | T007 输出文件核验 |
| `output.path` 仅限 bundle 根目录内相对普通文件，拒绝符号链接逃逸（§0.6） | 部分（拒绝绝对路径与 `..`） | T002/T007（符号链接解析与存在性检查） |
| PLAIN 游标不得含 Authorization/Cookie 等凭据串（§0.2） | 部分（拒绝 `scheme://`） | T002 校验器（凭据串扫描） |
| 三态判定与 fail-closed 铁律（§0.5） | 否 | T008 三态引擎、T009 S0 门禁 |

## 6. 三态与 fail-closed

三态结论的规范性判定见 `PROJECT_BOOK.md` §0.5，本契约只重申其与输入字段的关系：

- **COMPLETE** 要求同时满足：trace 结构与摘要校验通过；`capture.mode=INSTRUMENTED`；快照为 `SOURCE_SNAPSHOT` 或 `IMMUTABLE_EXPORT` 且 `snapshot.id` 非空；`scope.sha256`、`snapshot.scopeSha256`、`expectedTotal.scopeSha256` 完全相同；`expectedTotal.value` 非空且依据为 `SOURCE_COUNT` 且 `expectedTotal.snapshotId` 与 `snapshot.id` 相同；稳定键存在且 `uniqueWithinSnapshot=true` 且 `uniquenessBasis` 为 `SOURCE_CONSTRAINT` 或 `SOURCE_CONTRACT`；所有页完整捕获、页码连续、游标链闭合；页记录总数与唯一键数均等于 `expectedTotal.value` 且无重复键；最终输出文件摘要、记录数、`(key,rowSha256)` 多重集合与页清单完全一致；无阻断级矛盾。若 `scope.sha256` 缺省，则三者无法完全相同，结论至多为 UNPROVABLE（查询范围无法绑定，见 §0.5；§8 决策 10）。
- **INCOMPLETE**：发现明确反证（重复键、重复页、游标环、页链断裂、hasMore 与游标矛盾、数量不符、输出不符、快照/范围矛盾等）。
- **UNPROVABLE**：无具体反证，但缺少一个或多个证明前提。绝不允许因为“没有发现重复”就推导为 COMPLETE。

**Fail-closed 铁律：** 当 `expectedTotal.value=null`、`snapshot.kind=UNKNOWN` / `snapshot.id=null`、稳定唯一键缺失，或必要页面记录未捕获时，若报告为 COMPLETE，测试立即 FAIL。该断言必须单独出现在 S0 门禁中（T009，测试名 `test_no_integrity_oracle_never_complete`）。

## 7. 容量上限

v1 上限（§0.6）：100,000 条记录、1,000 页、输出文件 128 MiB、单条规范化记录 1 MiB。超过上限返回明确的 `INPUT_LIMIT_EXCEEDED`，不得截断后给出 COMPLETE。v1 不提供 CSV/Parquet 解析。

## 8. 冻结解释

以下解释是 T001 在落成机器可读契约时对规格文字的精确化，独立审查员逐字段核对时可逐条挑战；任何一条被推翻都须回到本文件与 schema 同步修正，不得只改一处：

1. **SHA-256 大小写：** v1 只接受小写十六进制摘要（`^[0-9a-f]{64}$`），全部摘要字段（`scope.sha256`、`snapshot.scopeSha256`、`expectedTotal.scopeSha256`、`output.sha256`、`pages[].records[].rowSha256`、`pages[].pageSha256`、SHA256 编码的记录 key 与游标 value）均由 schema 强制；含大写字母的摘要在 schema 层即被拒绝。比较一律按字符串精确相等，不做大小写归一化，不按字节值比较。依据：IMPLEMENTATION_PLAN §5 T002 验收“所有摘要格式严格 64 位小写 hex”；PROJECT_BOOK §0.3 示例全部为小写；小写单一规则使 TS 校验器（T002）与独立 Python Oracle（T004）对同一输入不可能分歧，满足 S0 parity 要求。
2. **UTC 时间戳：** 规格写 “ISO-8601 UTC”；schema 要求 `Z` 或 `+00:00` 后缀（`format: date-time` + 正则）。带其他时区偏移的时间戳不是 UTC，不予接受。
3. **PLAIN 游标 URL：** 规格禁止把完整 URL 作为 `PLAIN` 游标写入；schema 以 `not: { pattern: "^[a-zA-Z][a-zA-Z0-9+.-]*://" }` 拒绝任何 `scheme://` 开头的值。协议相对 URL（如 `//host/path`）不以 `scheme://` 开头，schema 不拦截，归 T002 凭据/URL 扫描处理（见 §5）。凭据串（Authorization/Cookie 等）的判定无精确机械定义，留给 T002 做字符串扫描（见 §5）。
4. **键规范化：** 规格规定整数键无前导零、UUID 小写标准形式、SHA256 模式存摘要；schema 以根级 `allOf` 中的 `if/then` 条目强制：`encoding=SHA256` 时记录 key 须为 64 位小写十六进制；`encoding=PLAIN` 且 `type=INTEGER` 时须匹配 `^(0|-?[1-9][0-9]*)$`；`encoding=PLAIN` 且 `type=UUID` 时须匹配小写 UUID 正则。`type` 或 `encoding` 为 null 时不施加记录 key 约束（无法确定规范化形式）。
5. **JSON Pointer：** `key.path` 使用 `format: json-pointer`（RFC 6901）；空字符串是合法指针（ whole document），规格未排除，不予拒绝。
6. **首项约束：** schema 用 `prefixItems` 强制第一页 `index=0` 且 `requestCursor=null`；其余页链规则不在 schema 内（见 §5）。
7. **输出路径：** schema 拒绝以 `/`、盘符（`X:`）、反斜杠开头的路径，以及任何含 `..` 路径段的值；`..` 出现在普通文件名内（如 `a..b`）不拒绝。符号链接逃逸不在 schema 内（见 §5）。
8. **$id：** schema 的 `$id`（`https://pageintegrity.local/schemas/pageintegrity.trace/v1`）仅为标识符，永不发起网络请求。
9. **Ajv strictTuples 关闭：** 校验脚本用 `strict: true, strictTuples: false`。Ajv 的 strictTuples 要求 `prefixItems` 元组完全界定数组（minItems == maxItems == 元组长度，或 `items: false`）；`pages` 是合法的部分元组——只约束第 0 项、数组其余 1..1000 项开放——JSON Schema 规范允许，Ajv 此项只是风格检查而非规范要求。其余 strict 检查（strictTypes 等）全部开启；首项规则本身由 `invalid-first-page-index.json` / `invalid-first-page-cursor.json` 两个样本覆盖。

10. **`scope.sha256` 可缺省、不可为 null（F1 修复，2026-11-27）：** 规格 §0.2 该行是 34 行中唯一“可空”（其余可空字段均写“是”+类型栏“/null”）；类型栏裸写“SHA-256”，而其余三个 SHA-256 字段均写“SHA-256/null”。按表格两栏区分的字面含义裁定：key 可缺省；出现时须为 64 位小写十六进制字符串；null 不允许。备选读法“可缺省或为 null”已考虑并否决——若允许 null，规格会像其余字段一样写“/null”。本条与 §6 联动：`scope.sha256` 缺省时三者无法完全相同，结论至多 UNPROVABLE。样本：`valid-scope-omitted.json`（`scope: {}` 合法）、`invalid-scope-sha256-null.json`（`scope.sha256: null` 非法）。

11. **空字符串收紧（`minLength: 1`，F3 修复，2026-11-27）：** schema 对以下字段附加 `minLength: 1`：`run.id`、`run.source.label`、`run.source.producer`、`run.source.producerVersion`、`snapshot.id`、`expectedTotal.snapshotId`、`output.path`、`cursorRef.value`、`pageRecord.key`。规格未明文要求；本条为 fail-closed 方向的收紧（空字符串无信息量，拒绝比接受更安全），不改变任何字段的必填/可空语义。`minLength` 只约束字符串，`null` 值不受影响。

## 9. 契约摘要复算

`specs/CONTRACT_SHA256.txt` 记录以下文件的 SHA-256：schema、本文档、两份样本清单（`fixtures/contract/valid-manifest.json`、`invalid-manifest.json`）与全部样本文件。复算方法：

```bash
node scripts/test-contract.mjs   # 其中第 5 步逐项重算并比对
```

或手动：

```bash
sha256sum specs/pageintegrity.trace.v1.schema.json specs/TRACE_CONTRACT.md fixtures/contract/valid/*.json fixtures/contract/invalid/*.json fixtures/contract/*-manifest.json
```

任何文件内容变化都会使对应哈希失效；`CONTRACT_SHA256.txt` 本身不列入哈希（无法自哈希）。

## 10. 变更规则

施工期间禁止静默变更本契约。任何破坏性字段/语义变化都需要新 schema 版本，不能把 v2 字段塞进 v1；变更必须先提交 ADR，说明兼容影响、迁移方式和测试影响，经项目 Owner 明确批准后提升 `SPEC_VERSION`（§0.7）。
