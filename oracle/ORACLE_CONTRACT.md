# P034-T004 — 独立 Python Oracle 契约（ORACLE_CONTRACT.md）

- **任务：** P034-T004 独立 Python Oracle（IMPLEMENTATION_PLAN §5）
- **基线：** `fe15346`（T003 完成，独立复核 PASS）
- **契约：** `pageintegrity.trace/v1`，契约 ID `PI-TRACE-V1-FROZEN-2026-11-27`
- **实现语言：** Python 3.12+ 标准库 only。运行期零第三方依赖、零网络访问。
- **测试依赖：** pytest 9.2.0（仅测试用，装在项目 `.venv/`，不属于 Oracle 运行依赖；见 §9）

本文件是 Oracle 实现的规则总账：每条规则都锚定冻结规格的章节号。
§5 列出所有“规格留有解释空间、Oracle 自行选定读法”的地方；§6 列出
与 TypeScript 实现（T002）已知的差异——差异为零时明说为零，不得含糊。

## 1. 目标与非目标

**目标：** 对 `pageintegrity.trace/v1` bundle（trace.json + 输出文件）独立
判定页链、键集合、输出多重集合与三态结论（PROJECT_BOOK §8–§9），为
T005–T009 提供 parity 基准。

**非目标：** 不替代 T002 校验器（Oracle 有自己的结构校验，但那是独立
复核手段，不是生产校验路径）；不生成 trace；不做 UI/CLI 之外的任何事；
不访问网络、环境凭据、全局时钟或用户目录（PROJECT_BOOK §9.2）。

## 2. 运行方式（精确命令）

任务卡写的验收命令是 `python -m pytest -q oracle/tests` 与
`python -m oracle.pageintegrity_oracle --self-test`。本机事实：

- 系统 `python3` 没有 pytest（PEP 668 外部管理环境），项目在
  `~/workspace/p034-pageintegrity/.venv/` 建了 venv 并装了 pytest 9.2.0
  （`.venv/` 已加入 `.gitignore`，不提交）。
- Oracle 包在 `oracle/python/pageintegrity_oracle/`，所以模块路径是
  `pageintegrity_oracle`，不是 `oracle.pageintegrity_oracle`。

**实际验收命令（以仓库根目录为 cwd，除非注明）：**

```bash
.venv/bin/python -m pytest -q oracle/tests
cd oracle/python && python3 -m pageintegrity_oracle --self-test
cd oracle/python && python3 -m pageintegrity_oracle audit --trace TRACE.json \
    [--output OUTPUT] [--out REPORT.json] [--no-generated-at]
```

CLI 退出码（PROJECT_BOOK §9.3）：0 COMPLETE、1 INCOMPLETE、2 UNPROVABLE、
3 INVALID_INPUT、4 INTERNAL_ERROR。

`generatedAt` 仅在调用方提供时才写入报告（CLI 默认写入当前 UTC 时间；
`--no-generated-at` 或审计函数不传参时省略）。核心审计函数是纯函数：
同一输入字节产生同一报告字节（自测包含确定性检查）。

## 3. 模块划分

| 模块 | 职责 |
|---|---|
| `jcs.py` | RFC 8785 JCS（§4.1） |
| `digests.py` | rowSha256 / pageSha256（§4.2） |
| `parse.py` | 严格 JSON 解析：重复属性、深度、超限字符串、孤立代理项、BOM（§4.3） |
| `validate.py` | 冻结 schema 的手写镜像 + 跨字段规则（§4.4–§4.5） |
| `keys.py` | key.path 解析与键规范化（§4.6） |
| `chain.py` | 分页链分析 F04–F09（§4.7） |
| `multiset.py` | 键多重集合与预期总量 F01–F03 + 范围绑定（§4.8） |
| `output_audit.py` | 输出文件解析与对账 F10–F12（§4.9） |
| `verdict.py` | 三态引擎与证明条件（§4.10） |
| `audit.py` | 编排 + `pageintegrity.report/v1` 报告（§4.11） |
| `__main__.py` | CLI 与 `--self-test` |

## 4. 规则总账

### 4.1 JCS（RFC 8785 §3.2；PROJECT_BOOK §0.2；TRACE_CONTRACT §4）

- 对象键按 UTF-16 码元排序；无多余空白。
- 字符串只转义 `"`、`\` 与 C0 控制字符；无短转义的控制字符用小写
  `\u00xx`（`jcs.py`）。
- 数字按 ECMAScript `Number::toString`（ECMA-262 §7.1.12.1）；`-0`
  序列化为 `0`；非有限数拒绝。
- JSON 数字按 double 解析（`parse.py` 用 `parse_int=float`）：
  超出安全整数范围的 ID 必须以字符串保存（PROJECT_BOOK §0.2），
  因此 float 解析不丢失任何合法精度。
- 证据：`tests/contract/jcs-vectors.json` 18 向量 + T001 fixture
  摘要 5 项全部通过；与 T002 独立参考 `scripts/jcs_parity.py`
  子进程比对一致（`test_jcs.py`）。

### 4.2 摘要（PROJECT_BOOK §0.2；TRACE_CONTRACT §8.1；VALIDATOR_NOTES D4/D5）

- `rowSha256` = 完整记录 JCS 规范化后的 SHA-256。
- `pageSha256` = 有序 `[{key, rowSha256}]` **对象数组**（不是二元组）
  的 JCS SHA-256。
- 全部摘要比较按字符串精确相等，小写 only（`^[0-9a-f]{64}$`）；
  不做大小写归一化，不按字节值比较。
- `pageSha256` 与记录值不符是 **INVALID_INPUT**（`PAGE_SHA256_MISMATCH`），
  不是 verdict：trace 自身的摘要声明内在不一致，输入不可信。

### 4.3 严格解析（PROJECT_BOOK §0.6；VALIDATOR_NOTES D7/D8）

| 规则 | 代码 | 界 |
|---|---|---|
| 非法 JSON、BOM、尾随内容、坏转义、孤立代理项、非有限数、非法 UTF-8 | `PARSE_ERROR` | — |
| 重复 JSON object property（带 JSON Pointer 路径） | `DUPLICATE_PROPERTY` | — |
| 嵌套深度 | `MAX_DEPTH_EXCEEDED` | > 100 层容器（根容器计为第 1 层，见 §5 I1） |
| 单个字符串 | `FIELD_TOO_LARGE` | > 1 MiB UTF-8 |

- 解析层先于一切（VALIDATOR_NOTES D1）：解析失败不进入 schema 层。

### 4.4 结构校验（冻结 schema 的镜像；PROJECT_BOOK §0.2；TRACE_CONTRACT §1/§8）

手写镜像覆盖全部 36 个叶字段：存在性、类型、枚举、可空性、`minLength: 1`
字段表（TRACE_CONTRACT §8 决策 11）、摘要正则、UTC 时间戳正则
（`Z` 或 `+00:00`）、`pages` 1–1000 项、首项 `index=0` 且
`requestCursor=null`、单页记录 ≤100,000、输出路径规则、记录键的
`if/then` 规范化形状（SHA256 模式须为 64 位小写 hex；PLAIN+INTEGER
须为无前导零十进制；PLAIN+UUID 须为小写标准 UUID）。

- `scope.sha256` 可缺省、出现时须为 64 位小写 hex、**null 不允许**
  （TRACE_CONTRACT §8 决策 10）。
- `additionalProperties: false`：未知字段即 `SCHEMA_VIOLATION`。
- 结构错误代码统一为 `SCHEMA_VIOLATION`（与 T002 一致）。
- 本 Oracle 不是 JSON Schema 引擎；镜像与 Ajv 行为一致是靠
  27 固定 + 1,000 生成样本的 verdict 一致性验证的（§8）。

### 4.5 跨字段规则（TRACE_CONTRACT §5；VALIDATOR_NOTES D1–D3/D6/D9）

| 规则 | 代码 |
|---|---|
| `run.finishedAt < run.startedAt` | `FINISHED_BEFORE_STARTED` |
| 跨页记录总量 > 100,000 | `TOTAL_RECORDS_EXCEEDED` |
| 已捕获页 `pageSha256` 为 null | `PAGE_SHA256_MISSING` |
| 未捕获页 `pageSha256` 非 null | `PAGE_SHA256_UNEXPECTED` |
| `pageSha256` 重算不符 | `PAGE_SHA256_MISMATCH` |
| PLAIN 游标含 URL / 凭据串（D2 八条模式，按顺序匹配） | `CURSOR_CREDENTIAL` |

- `scope.sha256` 缺省不是错误，是前提缺口：证明条件
  `scope.sha256-present` 的等价物是 `SCOPE_BOUND` FAIL，结论至多
  UNPROVABLE（VALIDATOR_NOTES D3；TRACE_CONTRACT §8 决策 10）。
- 层顺序：解析 → 结构 → 跨字段；首个失败层决定结果代码。

### 4.6 键规范化（PROJECT_BOOK §0.2；TRACE_CONTRACT §8 决策 4）

- `key.path` 按 RFC 6901 解析进记录；空字符串指针指整个文档。
- INTEGER：JSON 数字须为整数（float 须为整值且绝对值 < 2^53），
  规范化为无前导零十进制字符串；字符串形式的数字不是 INTEGER 键。
- UUID：小写标准连字符形式。
- STRING：保持原始 Unicode 序列，不折叠大小写、不 trim。
- `SHA256` 编码：trace 键与输出键均为规范化键字符串的 SHA-256
  hex（以 clean-sha256-keys fixture 核实：trace 键 = sha256(小写 UUID 字符串)）。
- 报告中的键一律用 SHA-256 指纹，不写原始键（PROJECT_BOOK §9.4/§11）。

### 4.7 分页链（PROJECT_BOOK §0.4 规则 1–7；§8.1）

| 检查 | Finding 代码 | 族 |
|---|---|---|
| 页码不为 `0..n-1` | `PAGE_INDEX_GAP` | F07 |
| 非末页 `hasMore=false` 但后有页 | `EARLY_TERMINATION` | F08 |
| `hasMore=true` 但 `returnCursor=null` | `HASMORE_WITHOUT_CURSOR` | F09 |
| 前页 `returnCursor` ≠ 后页 `requestCursor`（精确相等；任一为 null 而另一非 null 亦算断链） | `CURSOR_MISMATCH` | F05 |
| 返回游标值在多页重复 / 请求游标值被多页请求 / 沿游标走回已访页 | `CURSOR_CYCLE` | F04 |
| 两页 `pageSha256` 相同且有序记录清单相同 | `DUPLICATE_PAGE` | F06 |
| 末页 `hasMore=true` 且有返回游标，或 `hasMore=false` 却有返回游标 | `CHAIN_NOT_CLOSED` | —（§0.4 规则 4，无 T003 族） |

- 空页不自动等于结束；只有 `hasMore=false` 才表示来源宣称终止
  （§0.4 规则 7）。两空页摘要相同且清单相同，按规则 5 仍属重复页；
  T003 生成器在干净样本中每 bundle 至多一空页，故干净样本不受影响。

### 4.8 键多重集合与预期总量（PROJECT_BOOK §8.2；§12.1）

- `N_pages` = 已捕获页记录总数；`U_pages` = 不同键数；
  `D_pages = N_pages - U_pages`。
- 同一页内重复键 → `DUPLICATE_KEY_SAME_PAGE`（F01）；跨页重复键 →
  `DUPLICATE_KEY_CROSS_PAGE`（F02）。Finding 的 `pageIndex` 取
  第二次出现的位置。
- F03（重复替代遗漏）：`D_pages > 0` 且预期总量权威
  （`value` 非 null 且 `basis=SOURCE_COUNT`）且 `U_pages == value`
  且 `N_pages != value` → `DUPLICATE_SUBSTITUTES_MISSING`（F03）。
- 数量核验（仅当全部页已捕获且总量权威）：`N_pages != value` 或
  `U_pages != value` → `COUNT_MISMATCH`。
- 范围绑定（双方非 null 才比较；任一缺失是前提缺口，不是矛盾）：
  `scope.sha256` / `snapshot.scopeSha256` / `expectedTotal.scopeSha256`
  两两不等 → `SCOPE_MISMATCH`；
  `expectedTotal.snapshotId` ≠ `snapshot.id`（双方非 null）→
  `SNAPSHOT_MISMATCH`。

### 4.9 输出文件对账（PROJECT_BOOK §8.3；§0.6）

- JSONL：无 BOM、无空白行、每行一个 JSON 对象；JSON_ARRAY：顶层
  数组、成员全为对象。违反 → **INVALID_INPUT**（`OUTPUT_PARSE_ERROR`，
  见 §5 I7）。单条规范化记录 > 1 MiB → `RECORD_TOO_LARGE`；
  文件 > 128 MiB → `OUTPUT_TOO_LARGE`（§0.6 字面码的映射见 §6）。
- 文件原始字节 SHA-256 ≠ `output.sha256` → `OUTPUT_SHA256_MISMATCH`；
  解析记录数 ≠ `output.recordCount` → `OUTPUT_RECORD_COUNT_MISMATCH`。
- 逐键比较摘要多重集合：输出摘要多重集合是页摘要的子集 →
  缺行（F10 `OUTPUT_MISSING_RECORD`）；页摘要是输出的子集 →
  多行（F11 `OUTPUT_EXTRA_RECORD`）；双方各有对方没有的摘要 →
  同键内容改变（F12 `OUTPUT_ROW_CHANGED`）。
- 多重集合不等时另记一条 `PAGE_OUTPUT_MULTIPLICITY_MISMATCH`
  （PROJECT_BOOK §12.1 的 F03 预期 Finding 之一）。
- 输出记录无可用键（`key.path` 取不到或无法规范化）→
  `OUTPUT_RECORD_KEY_MISSING`，该记录不计入输出多重集合。

### 4.10 三态引擎（PROJECT_BOOK §0.5；§8.4）

优先级：任一 Finding → **INCOMPLETE**；无 Finding 时任一证明条件
非 PASS → **UNPROVABLE**；全部 PASS → **COMPLETE**。

证明条件（ID 沿用 §12.4 示例写法）：

| 条件 ID | PASS 当且仅当 |
|---|---|
| `TRACE_STRUCTURE_VALID` | 解析 + 结构 + 跨字段全部通过（仅对合法 trace 评估） |
| `CAPTURE_INSTRUMENTED` | `capture.mode = INSTRUMENTED` |
| `SCOPE_BOUND` | 三个范围指纹均存在且完全相同（`scope.sha256` 缺省即 FAIL） |
| `SNAPSHOT_BOUND` | `snapshot.kind` 为 `SOURCE_SNAPSHOT`/`IMMUTABLE_EXPORT` 且 `snapshot.id` 非 null |
| `EXPECTED_TOTAL_BOUND_TO_SNAPSHOT` | `value` 非 null、`basis = SOURCE_COUNT`、`snapshotId = snapshot.id`、`scopeSha256 = scope.sha256` |
| `STABLE_UNIQUE_KEY` | `key.path`/`type`/`encoding` 非 null、`uniqueWithinSnapshot = true`、`uniquenessBasis` 为 `SOURCE_CONSTRAINT`/`SOURCE_CONTRACT` |
| `RECORDS_FULLY_CAPTURED` | 全部页 `recordsCaptured = true` |
| `PAGE_CHAIN_CLOSED` | 无 F04–F09 / `CHAIN_NOT_CLOSED` Finding |
| `COUNTS_MATCH_EXPECTED_TOTAL` | 已比较且 `N_pages = U_pages = expectedTotal.value`；未比较时为 UNKNOWN |
| `OUTPUT_EQUALS_PAGE_MULTISET` | 已比较且多重集合相等；未比较时为 UNKNOWN |
| `OUTPUT_FILE_VERIFIED` | 输出已提供、文件已提交、SHA-256 与记录数声明均相符；未提供时为 UNKNOWN，声明缺失时为 FAIL |

Fail-closed 铁律（§0.5）：`expectedTotal.value=null`、
`snapshot.kind=UNKNOWN` / `snapshot.id=null`、稳定唯一键缺失、
任一页未完整捕获，任一成立即不可能 COMPLETE。测试名按计划固定为
`test_no_integrity_oracle_never_complete`（`oracle/tests/test_fail_closed.py`）。

### 4.11 报告（PROJECT_BOOK §9.4）

`audit_bundle` 返回 `pageintegrity.report/v1`：`verdict`、`runId`、
`schemaVersion`、`scopeSha256`、`snapshot`、`expectedTotal`、`counts`
（pageCount、pageRecordCount、uniqueKeyCount、duplicateKeyCount、
outputRecordCount、expectedTotal）、`proofConditions[]`、`findings[]`
（按 pageIndex、code、fieldPath、keyFingerprint、message 确定性排序）、
`artifactHashes`、`assumptions[]`、`limitations[]`，以及调用方提供时
才有的 `generatedAt`。COMPLETE 时 assumptions 记入 §12.3 的条件性结论
声明（依赖来源快照、总量与唯一键声明；不证明来源数据本身正确，
不证明 trace 未被伪造）。

## 5. 解释空间：Oracle 自行选定的读法

规格未明文规定、Oracle 必须选定一读法的各点（均记录于此，供独立
审查挑战；任何一条被推翻都须同步改代码、测试与本文档）：

- **I1 深度计数：** 根容器计为第 1 层；嵌套 > 100 层容器即拒绝。
  D7 只定界 100，未定计数起点；真实 trace 约 6 层，边界不可观测。
- **I2 重复键检测的前提：** 重复键 Finding 要求 `key.path` 非 null、
  `key.type` 非 null、`uniqueWithinSnapshot = true`；`uniquenessBasis`
  不参与——被声明唯一的键出现重复即是反证（basis 只影响 COMPLETE
  前提 `STABLE_UNIQUE_KEY`）。依据 §0.5 与 §13（无稳定唯一键时
  “不把相同行内容直接当重复实体”）。
- **I3 游标分叉：** 同一请求游标值被两页请求，视为游标图分叉，
  记 `CURSOR_CYCLE`。§0.4 未明文写请求游标唯一，但线性链要求每页
  请求游标由唯一前页返回；分叉即链不再线性。
- **I4 末页矛盾：** 末页 `hasMore=true` 且有返回游标，或
  `hasMore=false` 却有返回游标，记 `CHAIN_NOT_CLOSED`（§0.4 规则 4；
  无 T003 故障族覆盖此形状）。
- **I5 数量比较的暂停：** 任一页未捕获、总量缺失、总量非
  `SOURCE_COUNT`、键不可用时，暂停数量与输出多重集合比较（不判
  PASS 也不判 FAIL），结论由前提缺口决定为 UNPROVABLE。依据 §0.5
  与 T003 复核对 proof-gap-records-not-captured 的裁定
  （未捕获页是缺口，不是反证）。
- **I6 输出缺失的区分：** trace 声明 `output.path = null`（未提供
  输出）→ 前提缺口 UNPROVABLE；`path` 非 null 但审计未收到文件字节
  → `OUTPUT_MISSING`，INCOMPLETE。依据 §0.5 两处并列措辞
  （UNPROVABLE 列“最终输出文件没有提供”；INCOMPLETE 列“输出文件缺失”）。
- **I7 输出文件格式错误：** JSONL 的 BOM/空白行/非对象行、
  JSON_ARRAY 的非对象成员 → **INVALID_INPUT**（`OUTPUT_PARSE_ERROR`），
  因为无法解析的输出根本无法审计；fail-closed，不猜测。
  T007 的 TS 侧对此的定级若不同，以独立复核裁定为准。
- **I8 输出摘要/计数声明缺失：** `output.sha256` 或 `output.recordCount`
  为 null（但文件已提交）→ `OUTPUT_FILE_VERIFIED` FAIL，结论至多
  UNPROVABLE；多重集合比较仍照常进行（文件内容本身可验）。
- **I9 INTEGER 输出键：** 输出记录的 INTEGER 键必须是 JSON 数字；
  字符串形式的十进制数不视为 INTEGER 键（§0.2 的十进制字符串是
  规范化后的键形式，不是原始记录值形式）。
- **I10 F03 的判定式：** 见 §4.8（`D > 0` 且总量权威且 `U = value`
  且 `N ≠ value`）。F03 固定样本同时触发 F02/F10 信号是 §12.1
  自身定义所致，Oracle 如实报告全部信号（T003 复核 O1）。

## 6. 与 TypeScript 实现（T002）的差异

经逐项核对，**已知的语义差异为零**。以下三点是“同一规则的不同
落点”，不是行为差异：

- **D-1 超限代码：** §0.6 字面要求超限返回 `INPUT_LIMIT_EXCEEDED`；
  Oracle 与 T002（VALIDATOR_NOTES D9）一致使用 `OUTPUT_TOO_LARGE` /
  `TOTAL_RECORDS_EXCEEDED` / `RECORD_TOO_LARGE` 等具体代码，
  字面码到用户报告的映射留给 T008/T010（T002 复核 O3 同款待办）。
- **D-2 游标扫描重复触发：** 同一违规游标出现在两页时，
  `CURSOR_CREDENTIAL` 按出现次数触发（如 protocol-relative 样本触发
  两次）。T002 逐游标扫描，行为相同；不是分歧。
- **D-3 深度计数起点：** 见 I1。T002 的 `MAX_JSON_DEPTH` 同为 100；
  起点约定若与 T002 不同，只在 > 100 层输入上可观测，冻结样本
  中不存在此类输入。

若独立复核发现任何其他差异，以冻结规格为准，Oracle 与 TS 实现
须同步修正，不得各执一词。

## 7. 已知局限

1. **预期结论是结构读数，不是引擎输出的复核：** Oracle 的 verdict
   是对 PROJECT_BOOK §4.2/§12 的独立实现；它与 T003 manifest 的
   一致性（§8）证明的是“Oracle 读数 = 规格读数”，不是“规格读数
   本来正确”。T009/S0 仍须以 Oracle + TS 实现双跑为准。
2. **生成样本的多样性上限：** 生成样本只用 STRING/PLAIN 键 + JSONL
   （T003 复核 O2）；INTEGER/UUID/SHA256 键与 JSON_ARRAY 只在固定
   样本中出现。Oracle 对这些形状的覆盖来自固定样本与单测。
3. **输出键缺失的定位：** `OUTPUT_RECORD_KEY_MISSING` 不带行号
   （行号在报告的 `expected`/`actual` 文本中未展开）；T007 可补。
4. **无真实数据验证：** 全部样本为合成数据；真实来源的 trace 形态
   差异（如超大整数键、非 ASCII 游标）只在单测层面覆盖。
5. **结构校验是手写镜像：** 不是 JSON Schema 引擎；若冻结 schema
   未来修订，镜像须同步修订（见 §4.4）。

## 8. 本轮实测证据（2026-11-27，提交时复核）

- `python -m pytest -q oracle/tests`（`.venv/bin/python`）：**54 passed**。
  - JCS：18 向量 + 5 fixture 摘要 + 与 `scripts/jcs_parity.py` 子进程一致。
  - 固定样本 29/29：verdict 全对；12 故障族逐族检出；3 干净样本
    COMPLETE 且 0 Finding；7 证明缺口 UNPROVABLE 且 0 Finding；
    5 无效输入 INVALID_INPUT 且代码与 manifest 一致；另 2 个 T012 新增
    固定样本（chain-not-closed INCOMPLETE、proof-gap-uncaptured-with-records
    UNPROVABLE）亦全对。
  - 生成样本 1,000/1,000：verdict 与 manifest 0 不符；12 族召回率
    均为 1.0（F01–F08 各 67/67，F09–F12 各 66/66）；200 干净对照
    误报 0（S0 上限 4）。
  - fail-closed：`test_no_integrity_oracle_never_complete` 11 变体
    全部非 COMPLETE（含计划 §4.4 的 4 类去除）。
- `python -m pageintegrity_oracle --self-test`（`oracle/python/`）：
  **59/59**（JCS 23/23、固定样本 29/29、fail-closed 6/6、确定性 1/1）。
- T002 回归（`pnpm test:contract` / `test:hash` / `typecheck`）：
  全部 exit 0；冻结文件、schema、T001 Golden、T002 源码零改动。
- 证据文件：`oracle/evidence/oracle-s0-results.jsonl`（逐样本 verdict
  与 Finding 代码）、`oracle/evidence/oracle-s0-summary.json`
  （分族召回与误报汇总）。`evidence/` 在 `.gitignore` 内，不入 git。

## 9. 依赖清单

- 运行期：Python 3.12+ 标准库 only（`hashlib`、`json`、`re`、
  `datetime`、`argparse`、`copy`、`pathlib`）。无第三方包，无网络。
- 测试期：pytest 9.2.0（`.venv/`，不提交；`pip install pytest` 可复现）。
- 本文件、代码与测试均不读取、不调用 TypeScript 实现与生产 CLI。
