# P034 PageIntegrity（页链证）项目书

**项目副标题：** API 取数完整性审计器  
**PROJECT_ID：** P034  
**SLUG：** pageintegrity  
**SPEC_VERSION：** 1.0.0  
**规格状态：** SPEC_FROZEN  
**立项日期：** 2026-11-27  
**预算上限：** 88 小时  
**真人参与：** 0；全部验证使用合成数据与自动化  
**许可证：** MIT（项目自有代码）  
**运行边界：** 本地离线、CPU-only、不调用 LLM、不调用收费 API、不向外部服务发送数据  
**Owner 代理：** Muse（调度、门禁、证据归档；不编写业务代码）

> **一句话定义：** AI 帮用户取数、显示成功，不代表数据真的取全了。PageIntegrity 独立审查已完成的数据提取过程，核对分页链、游标、唯一键多重集合与预期总量，给出完整性结论，不替代分页客户端。

本书定义产品、输入契约、算法和验收边界；配套 `IMPLEMENTATION_PLAN.md` 定义施工任务与交接。文中性能阈值是待验收目标，不是已经取得的成绩。本规格冻结不代表软件已经开发或通过终审。

---

## 0. 先冻结输入契约：`pageintegrity.trace/v1`

本节优先于项目其他章节。`pageintegrity.trace/v1` 是 PageIntegrity MVP 唯一输入契约。施工开始后不得自行增加、删除、改名字段，不得改变字段语义、游标比较方式、摘要算法或 COMPLETE 判定条件。任何变更必须先提交 ADR，说明兼容影响、迁移方式和测试影响，经项目 Owner 明确批准后提升 `SPEC_VERSION`；未经批准继续按 v1 执行。

### 0.1 契约目标与文件组合

一次审计输入由两个本地文件组成：

1. `trace.json`：描述一次已完成的取数运行、查询范围、数据快照、预期总量、逐页游标、逐页记录清单及最终输出文件元数据。
2. `output.jsonl` 或 `output.json`：被审计的最终输出文件，内容为 JSON 对象记录。

MVP 只支持 JSONL 与 JSON Array 两种输出容器。`trace.json` 不保存授权头、Cookie、API Key、完整请求 URL 或原始请求体。查询范围用脱敏后的 SHA-256 指纹表示；敏感游标可用 SHA-256 指纹代替原值。

### 0.2 冻结字段与语义

| 路径 | 类型 | 必填 | 语义与约束 |
|---|---|---:|---|
| `schema` | string | 是 | 固定字面值 `pageintegrity.trace/v1` |
| `run.id` | string | 是 | 单次提取运行的稳定 ID；不得使用真实凭据 |
| `run.startedAt` / `run.finishedAt` | ISO-8601 UTC | 是 | 运行开始和结束时间；结束不得早于开始 |
| `run.source.kind` | enum | 是 | `N8N`、`DLT` 或 `GENERIC`；只标识来源类型，不触发连接 |
| `run.source.label` | string | 是 | 用户可读的非敏感来源标签 |
| `run.source.producer` / `producerVersion` | string | 是 | 生成 trace 的程序和版本 |
| `capture.mode` | enum | 是 | `INSTRUMENTED` 或 `MANUAL`；用于报告证据等级，不代表密码学真实性 |
| `scope.sha256` | SHA-256 | 可空 | 规范化查询范围指纹；包含过滤条件和影响结果集合的参数，不含凭据 |
| `snapshot.kind` | enum | 是 | `SOURCE_SNAPSHOT`、`IMMUTABLE_EXPORT` 或 `UNKNOWN` |
| `snapshot.id` | string/null | 是 | 来源提供的快照 ID，或不可变源导出物的 SHA-256 标识；未知时为 null |
| `snapshot.capturedAt` | ISO-8601/null | 是 | 快照建立时间；未知时为 null |
| `snapshot.scopeSha256` | SHA-256/null | 是 | 快照所覆盖的查询范围指纹 |
| `key.path` | JSON Pointer/null | 是 | 每条记录稳定唯一键所在路径；按 RFC 6901；未知时为 null |
| `key.type` | enum/null | 是 | `STRING`、`INTEGER`、`UUID`；v1 不支持浮点数主键 |
| `key.encoding` | enum/null | 是 | `PLAIN` 或 `SHA256`；敏感键建议使用 `SHA256` |
| `key.uniqueWithinSnapshot` | boolean | 是 | 来源契约是否声明该键在同一快照与查询范围内唯一 |
| `key.uniquenessBasis` | enum | 是 | `SOURCE_CONSTRAINT`、`SOURCE_CONTRACT`、`USER_ASSERTED` 或 `UNKNOWN` |
| `expectedTotal.value` | integer/null | 是 | 同一快照、同一查询范围内的权威预期记录数；未知时为 null |
| `expectedTotal.basis` | enum | 是 | `SOURCE_COUNT`、`USER_ASSERTED` 或 `UNKNOWN` |
| `expectedTotal.snapshotId` | string/null | 是 | 预期总量对应的快照 ID |
| `expectedTotal.scopeSha256` | SHA-256/null | 是 | 预期总量对应的查询范围指纹 |
| `pages[].index` | integer | 是 | 从 0 开始，连续递增，不得跳号或重排 |
| `pages[].requestCursor` | CursorRef/null | 是 | 发起本页请求时使用的游标；第一页必须为 null |
| `pages[].returnCursor` | CursorRef/null | 是 | 本页响应给出的下一页游标；它不是当前页游标 |
| `pages[].hasMore` | boolean | 是 | 来源明确给出的“是否还有下一页” |
| `pages[].recordsCaptured` | boolean | 是 | 是否完整捕获本页所有记录的键和行摘要 |
| `pages[].records[]` | array | 是 | 本页记录清单；空页必须显式使用空数组 |
| `pages[].records[].key` | string | 是 | 按 `key.type` 规范化后的唯一键；`SHA256` 模式保存摘要而非原值 |
| `pages[].records[].rowSha256` | SHA-256 | 是 | 完整记录按 RFC 8785 JCS 规范化后计算的 SHA-256 |
| `pages[].pageSha256` | SHA-256/null | 是 | 本页按顺序排列的 `(key,rowSha256)` 清单经 JCS 规范化后的摘要；未捕获记录时为 null |
| `output.path` | relative path/null | 是 | 相对 bundle 根目录的输出文件路径；不得绝对路径、不得包含 `..` |
| `output.format` | enum | 是 | `JSONL` 或 `JSON_ARRAY` |
| `output.sha256` | SHA-256/null | 是 | 最终输出文件原始字节的 SHA-256 |
| `output.recordCount` | integer/null | 是 | 最终输出文件解析出的对象记录数 |

`CursorRef` 的固定结构为 `{ "encoding": "PLAIN" | "SHA256", "value": "..." }`。页码、offset 等数字游标转换为无前导零的十进制字符串；不透明 token 原样保存或保存其 SHA-256。下一页 `requestCursor` 必须与上一页 `returnCursor` 完全相等。不得把完整 URL、Authorization、Cookie 或含凭据查询串作为 `PLAIN` 游标写入 trace。

`rowSha256` 使用 RFC 8785 JSON Canonicalization Scheme（JCS）对完整 JSON 对象规范化后计算。JSON 数字遵守 JCS/ECMAScript 数值语义；超过安全整数范围的 ID 应作为字符串保存，不得以浮点数近似。`key` 的整数编码采用无前导零的十进制字符串；UUID 采用小写标准连字符形式；字符串键保持原始 Unicode 字符序列，不做隐式大小写折叠或 trim。

### 0.3 最小结构示例

以下是结构示意；示例中的 SHA-256 值为占位符，不是可直接通过校验的真实摘要。

```json
{
  "schema": "pageintegrity.trace/v1",
  "run": {
    "id": "synthetic-run-001",
    "startedAt": "2026-11-27T00:00:00Z",
    "finishedAt": "2026-11-27T00:00:02Z",
    "source": {
      "kind": "GENERIC",
      "label": "synthetic-demo",
      "producer": "demo-recorder",
      "producerVersion": "1.0.0"
    }
  },
  "capture": { "mode": "INSTRUMENTED" },
  "scope": { "sha256": "0000000000000000000000000000000000000000000000000000000000000000" },
  "snapshot": {
    "kind": "SOURCE_SNAPSHOT",
    "id": "snapshot-2026-11-27-001",
    "capturedAt": "2026-11-27T00:00:00Z",
    "scopeSha256": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "key": {
    "path": "/id",
    "type": "STRING",
    "encoding": "PLAIN",
    "uniqueWithinSnapshot": true,
    "uniquenessBasis": "SOURCE_CONSTRAINT"
  },
  "expectedTotal": {
    "value": 3,
    "basis": "SOURCE_COUNT",
    "snapshotId": "snapshot-2026-11-27-001",
    "scopeSha256": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "pages": [
    {
      "index": 0,
      "requestCursor": null,
      "returnCursor": { "encoding": "PLAIN", "value": "offset:2" },
      "hasMore": true,
      "recordsCaptured": true,
      "records": [
        { "key": "id-001", "rowSha256": "0000000000000000000000000000000000000000000000000000000000000000" },
        { "key": "id-002", "rowSha256": "0000000000000000000000000000000000000000000000000000000000000000" }
      ],
      "pageSha256": "0000000000000000000000000000000000000000000000000000000000000000"
    },
    {
      "index": 1,
      "requestCursor": { "encoding": "PLAIN", "value": "offset:2" },
      "returnCursor": null,
      "hasMore": false,
      "recordsCaptured": true,
      "records": [
        { "key": "id-003", "rowSha256": "0000000000000000000000000000000000000000000000000000000000000000" }
      ],
      "pageSha256": "0000000000000000000000000000000000000000000000000000000000000000"
    }
  ],
  "output": {
    "path": "output.jsonl",
    "format": "JSONL",
    "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
    "recordCount": 3
  }
}
```

### 0.4 分页链规范

1. `pages` 至少有一页；第一页 `index=0` 且 `requestCursor=null`。
2. `index` 必须严格为 `0,1,...,n-1`。
3. 对每个非末页，`hasMore=true`、`returnCursor` 非 null，且下一页 `requestCursor` 与其完全相等。
4. 末页必须 `hasMore=false` 且 `returnCursor=null`。
5. 游标不得形成环；同一页摘要不得在不同页重复，除非记录清单确实不同且能解释。
6. `hasMore=true` 但没有可传递的下一游标、游标断链、页码缺口、重复页或提前终止均是可观察的分页矛盾。
7. 空页不自动等于结束；只有 `hasMore=false` 才表示来源宣称终止。连续空页仍按游标链分析，不擅自推断来源语义。

### 0.5 三态结论的规范性判定

**COMPLETE** 必须同时满足以下全部条件：

- trace 结构和摘要校验通过；
- `capture.mode=INSTRUMENTED`，且输入字段完整；
- `snapshot.kind` 为 `SOURCE_SNAPSHOT` 或 `IMMUTABLE_EXPORT`，`snapshot.id` 非空；
- `scope.sha256`、`snapshot.scopeSha256`、`expectedTotal.scopeSha256` 完全相同；
- `expectedTotal.value` 非空，来源依据为 `SOURCE_COUNT`，且 `expectedTotal.snapshotId` 与 `snapshot.id` 相同；
- 稳定键存在，`uniqueWithinSnapshot=true`，`uniquenessBasis` 为 `SOURCE_CONSTRAINT` 或 `SOURCE_CONTRACT`；
- 所有页都捕获了完整记录清单；页码连续，游标链闭合，无重复页、游标环或提前终止；
- 页记录总数与唯一键数均等于 `expectedTotal.value`，没有重复键；
- 最终输出文件存在，文件 SHA-256 正确，记录数正确；输出文件中 `(key,rowSha256)` 的多重集合与所有页记录清单完全一致；
- 没有任何阻断级矛盾。

在同一快照、同一查询范围、键确实唯一的前提下，若取回了恰好 N 个不同键，而来源权威总数也是 N，则可在该契约假设下证明集合覆盖完整。该推理不证明来源数据本身正确，也不证明 trace 的生成者没有伪造输入。

**INCOMPLETE**：发现明确反证，包括重复键、重复页、游标环、页链断裂、`hasMore` 与游标矛盾、预期总量与实际数量不符、最终输出缺行/多行/行内容改变、输出文件缺失或摘要不匹配、快照或查询范围相互矛盾等。若同时存在证据缺口，具体反证优先，结论仍为 INCOMPLETE。

**UNPROVABLE**：没有发现足以确认失败的具体反证，但缺少一个或多个证明前提，例如预期总量未知或仅由用户自行估计、快照 ID 缺失、查询范围无法绑定、稳定主键缺失/不可信、页面记录未完整捕获、最终输出文件没有提供。绝不允许因为“没有发现重复”就推导为 COMPLETE。

**Fail-closed 铁律：** 当 `expectedTotal.value=null`、`snapshot.kind=UNKNOWN` / `snapshot.id=null`、稳定唯一键缺失，或必要页面记录未捕获时，若报告为 COMPLETE，测试立即 FAIL。该断言必须单独出现在 S0 门禁中。

### 0.6 文件、容量与兼容边界

- trace 文件 UTF-8 JSON；拒绝重复 JSON object property、非法 JSON、超深嵌套和超限字段。
- 输出文件只支持 JSONL（每行一个 JSON object）与 JSON_ARRAY（顶层对象数组）。
- JSONL 不允许 BOM、空白记录行或非对象记录；JSON_ARRAY 不允许非对象数组成员。
- v1 上限：100,000 条记录、1,000 页、输出文件 128 MiB、单条规范化记录 1 MiB。超过上限返回明确的 `INPUT_LIMIT_EXCEEDED`，不得截断后给出 COMPLETE。
- 路径只允许 bundle 根目录内的相对普通文件；拒绝绝对路径、`..`、符号链接逃逸和路径穿越。
- v1 不提供 CSV/Parquet 解析；用户可在本地转换成 JSONL，但转换后的文件就是本次被审计的最终输出物，转换前后的语义不在本工具证明范围内。

### 0.7 契约冻结规则

契约 ID：`PI-TRACE-V1-FROZEN-2026-11-27`。T001 必须将本节落成机器可读 JSON Schema、字段清单和契约摘要，并由独立审查员逐字段核对。施工期间禁止静默变更；任何破坏性字段/语义变化都需要新 schema 版本，不能把 v2 字段塞进 v1。

---

## 1. 用户痛点与产品定位

### 1.1 首要用户

中文独立开发者、自动化工程师或小型数据团队成员。他使用 AI 编程助手生成 n8n 工作流、dlt 资源或 REST API 分页脚本，日常在 Windows/Linux 笔记本和本地虚拟机上开发；完成一轮取数后，看到节点显示成功、记录总数看似合理，准备把结果交给后续缓存、报表、RAG 或业务脚本。

### 1.2 具体场景与痛点假设

场景：周三下午，开发者让 AI 帮忙写一个从 REST API 或 n8n Data Table 读取全部记录的工作流。运行结束后显示“成功”，输出记录数也与预期数量接近。他将 JSON 文件交给下一步流程，直到下游出现缺失项或重复项才发现分页结果不可靠。

以下是立项规划假设，不是用户调查结果：

| 项目 | 规划假设 |
|---|---|
| 频率 | 每月约 1–3 次需要对批量分页结果做人工复核 |
| 痛点强度 | 4.5/5；静默遗漏可能污染缓存、报表、检索索引或自动化判断 |
| 每次代价 | 15–60 分钟检查分页日志、抽样 ID、重跑脚本和定位下游差异 |
| 当前 workaround | 对比总数、手写 `Set` 去重、抽查首尾页、重新运行、检查 API 日志 |
| workaround 不足 | 总数相同也可能重复与遗漏互相抵消；抽样不能证明完整；重复运行可能得到另一组不稳定分页结果 |
| 当前缺口 | 没有一个轻量、离线、事后、与取数客户端独立的工具，将分页链、唯一键、权威总量和最终文件作为一个完整性证明对象 |

第二用户是维护开源数据连接器或 AI 生成数据脚本的工程师，需要在提交代码前用合成故障验证分页逻辑。项目不假定这些用户已经愿意付费，也不把规划频率当作行业统计。

### 1.3 产品定位

PageIntegrity 是**事后独立审计器**，不是分页引擎、ETL 平台或数据质量平台。用户把一次运行的 `trace.json` 和最终输出文件放入本地审计包；PageIntegrity 对它们进行确定性核验，输出三态结论和最小失败见证。

README 的核心演示应当是：两个运行都显示“43,584 条记录”，但其中一个有大量重复键替代真实记录；PageIntegrity 不看总数就宣布成功，而是显示重复键、唯一键数、分页证据和 UNPROVABLE/INCOMPLETE/COMPLETE 的原因。

### 1.4 价值边界

PageIntegrity 证明的是：在输入 trace 所声明的快照、查询范围、唯一键和权威总量假设下，分页记录清单与最终输出文件是否内部一致、是否满足完整性条件。它不证明：
- API 服务器返回的数据本身符合业务事实；
- 来源系统的总数接口没有撒谎；
- trace 由可信进程真实捕获，或未被攻击者伪造；
- 业务过滤条件本身正确；
- 记录字段语义、类型、数值或业务规则正确；
- 某条记录在数据源中存在但从未被任何 trace 记录的情况下，能够在没有独立总量/快照的前提下凭空识别其 ID。

---

## 2. 立项证据与来源核实

### 2.1 n8n #33440：总数正确但重复和遗漏并存

来源：[n8n Issue #33440](https://github.com/n8n-io/n8n/issues/33440)，创建日期 2026-07-02。已核对 Issue 正文和活动记录。

- 报告场景是 Data Table `Get row(s)`、`Return All=true`，表超过 1,000 行。
- 报告样本为 43,584 条唯一记录；节点输出仍是 43,584 条，但只有约 27,831 个唯一 ID，约 36% 重复，约 15,750 条真实记录静默缺失。
- 报告明确称没有错误消息，节点报告成功且总数正确。
- 约数边界：43,584 - 27,831 = 15,753；Issue 将缺失数写为约 15,750，故本项目保留“约”字，不把 15,750 当精确值。
- Issue 说明的根因是分页查询未设置稳定 `ORDER BY`，`LIMIT/OFFSET` 在多页查询间可能依赖不稳定物理顺序；作者提供了启用稳定排序后的 workaround。
- 维护者在 2026-07-02 评论称该问题已知、修复在途，并指向 [PR #33358](https://github.com/n8n-io/n8n/pull/33358)；同日自动回复记录了 Linear 跟踪号 `GHC-8850`。Issue 的活动记录随后显示关闭。本规格只采用维护者给出的“已有修复在途”解释，不使用 GitHub 页面上的关闭原因标签来描述修复状态。
- PR #33358 于 2026-07-02 合并，并在 2026-07-07 的发布活动中关联到 n8n 2.30.0，标题为“Return Data Table rows in a deterministic order when paginating”；变更是在用户排序后追加唯一主键 `id` 作为最终 tie-breaker，覆盖 Data Table 节点、公开 API 和 CSV 导出路径。

边界：这是一个真实、可复现、后续已有修复的历史故障案例。它证明“总数正确不等于记录完整”这一故障模式曾发生，不证明当前 n8n 版本仍有该缺陷，也不证明所有分页系统都存在该问题。

### 2.2 dlt #4557：Arrow/Pandas 边界去重误删新记录

来源：[dlt Issue #4557](https://github.com/dlt-hub/dlt/issues/4557)。截至 2026-11-27 检索，页面状态为 Open；Issue 于 2026-10-13 创建，描述 dlt 1.31.0 开发版本上的问题。

- 单列 `primary_key` 情况下，Arrow table 和 Pandas frame 在增量加载时，可能删除与上一批边界行有相同主键、但游标值更新的新行。
- Issue 给出的复现中，dict 路径保留 `(id=1, ts=12)`，Arrow 路径丢失该行；评论称 Pandas 路径也存在同类问题。
- 报告的根因在 ArrowIncremental 对单列主键复用行索引，边界去重按主键值删除整组行，而不是只删除已经加载的边界行。
- Issue 作者和评论者提供了合成复现及候选修复思路；本项目不把候选修复描述为已合并或已发布。

边界：这是特定数据承载格式与增量去重路径的报告，不代表 dlt 所有资源、所有目的地或所有版本都会丢行。

### 2.3 dlt #4523：降序游标同值边界导致提前停止

来源：[dlt Issue #4523](https://github.com/dlt-hub/dlt/issues/4523)，创建于 2026-10-07。页面显示于 2026-10-15 通过 [PR #4525](https://github.com/dlt-hub/dlt/pull/4525) 关闭。

- 已加载记录与下一页新记录具有相同 cursor 值时，降序增量逻辑可能把第一页的已加载边界行误当成越界信号，未请求第二页。
- Issue 的合成复现中，第二页新记录 `id=2, ts=2` 没有被加载，运行没有报错。
- PR #4525 于 2026-10-15 合并，调整边界去重与停止条件，并加入回归测试；PR 描述记录本地定向测试 95 项通过，合并时 GitHub 显示 73 checks passed。

边界：该 Issue 已有修复关联，不能描述为当前未修复缺陷。它用来说明“游标值相同不意味着后续页没有新记录”，也说明单纯检查最后一个游标值不够。

### 2.4 官方文档与研究

| 来源 | 已核实内容 | 本项目借鉴 | 不照搬/不主张 |
|---|---|---|---|
| n8n 官方 Data Table / HTTP Request 文档 | **未核实：** 本轮未能可靠读取对应官方页面正文，因此不把具体节点行为作为规格事实；施工前如需引用，T001 必须重新核对官方文档 | 仅保留为后续适配参考入口 | 不把未核实文档当成需求证据 |
| [dlt Cursor 文档](https://dlthub.com/docs/general-usage/incremental/cursor) | dlt 管理 start/last cursor、边界重叠去重和 row_order；文档提醒无序来源可能丢行或重复 | 记录游标边界、来源排序假设和快照 | 不复制增量状态管理 |
| [GitHub REST API 分页文档](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api) | 使用 Link header 的 `rel="next"` 等关系导航下一页 | 将“下一页链接”抽象成可比较 CursorRef | 不开发 GitHub API 客户端 |
| [Great Expectations：Define Expectations](https://docs.greatexpectations.io/docs/core/define_expectations/) | Expectation/Expectation Suite 表达数据应满足的断言 | 借鉴显式、可验证的断言与报告 | 不做通用字段质量规则或 Expectation Suite |
| [Great Expectations：Run Validations](https://docs.greatexpectations.io/docs/core/run_validations/) | 对 Batch Definition 与 Expectation Suite 运行验证 | 借鉴验证结果分层 | 不替代通用数据质量平台 |
| [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785.html) | 定义 JSON Canonicalization Scheme | 统一行摘要与页摘要的字节表示 | 不声称 JCS 能认证来源真实性 |
| [Data pipeline quality: Influencing factors, root causes of data-related issues, and processing problem areas for developers](https://doi.org/10.1016/j.jss.2023.111855) | 2024 年 Journal of Systems and Software 研究；摘要报告 41 项质量影响因素，并指出其样本中数据集成/摄取是开发者经常询问的主题（47%） | 说明数据摄取和集成是值得单独验证的工程阶段 | 样本结果不等于 PageIntegrity 用户发生率或市场规模 |
| [Watermarks in Stream Processing Systems](https://doi.org/10.14778/3476311.3476389) | 2021 年 PVLDB 论文；摘要研究无界流的时间完整性与 watermark | 借鉴“完整性必须有边界和假设”的思想 | PageIntegrity 不实现流处理 watermark 或无界流证明 |

### 2.5 证据等级

- `VERIFIED_PRIMARY`：已打开对应 GitHub Issue/PR 或官方文档，核对正文/状态/日期。
- `RESEARCH_CONTEXT`：论文题录与摘要已核对，只作领域背景。
- `UNVERIFIED`：若后续发现的具体版本行为、用户频率、节省时间、商业需求没有直接证据，必须标为未核实，不得从以上案例外推。

GitHub Stars 只表示生态关注度，不作为痛点发生率、市场规模或购买意愿证明。本规格不使用未经复核的 Star 数。

---

## 3. 竞品、先例与差异化

### 3.1 与 n8n 原生分页的区别

n8n 是取数/自动化执行工具，负责发请求、翻页、聚合结果和继续工作流。PageIntegrity 不发请求，不接管 `Return All`，也不判断 n8n 节点配置是否正确；它在任务结束后读取 trace 和最终输出，独立核对分页链、唯一键多重集合、权威总量和最终文件。

### 3.2 与 dlt 增量游标的区别

dlt 管理增量游标、范围边界、去重和目的地加载。PageIntegrity 不维护跨运行状态、不推进游标、不做数据加载；它审计某次已完成运行中每页的请求/返回游标、页面记录和最终输出是否一致。它可以检查 dlt 运行被导出的 trace，但不替代 dlt 的资源或 destination。

### 3.3 与 Great Expectations 的区别

Great Expectations 以 Expectations/Expectation Suites 检查数据批次是否符合用户定义的质量断言，例如列值、分布或业务规则。PageIntegrity 的核心不是“字段值是否符合业务规则”，而是“这次分页取数是否把同一快照范围内应有的唯一记录完整取回，并把它们写进最终文件”。两者可互补，不能互相替代。

### 3.4 竞争差异化声明

PageIntegrity 不声称发明分页、游标、唯一键、哈希或数据质量检查。其差异化组合是：

1. 面向已完成的分页运行，而非分页执行过程；
2. 将请求游标、返回游标、`hasMore` 和页记录清单作为一条可验证链；
3. 用稳定唯一键多重集合检测“总数正确但重复替代遗漏”；
4. 将权威总量和快照 ID 纳入 COMPLETE 的硬前提；
5. 把最终输出文件与分页记录清单逐条核对；
6. 以 COMPLETE / INCOMPLETE / UNPROVABLE 三态输出，并将不可证明情形明确 fail-closed；
7. 完全本地、离线、确定性、可由独立 Oracle 复核。

### 3.5 最大反对意见

“没有源端可信总量和快照，事后审计器无法知道源数据中到底还缺什么；用户还要额外生成 trace，增加了接入成本。”

该反对意见成立。PageIntegrity 不掩盖这个限制：缺少可信预期总量、稳定唯一键或快照依据时必须返回 UNPROVABLE。MVP 通过通用 trace 模板、JavaScript/Python 只读记录示例和 n8n/dlt 字段映射说明降低接入成本，但不承诺自动兼容所有分页 API。

---

## 4. 目标、非目标与成功定义

### 4.1 MVP 目标

- G01：冻结并验证 `pageintegrity.trace/v1`。
- G02：确定性检查页码、请求游标、返回游标、`hasMore`、游标环和重复页。
- G03：确定性计算页记录总数、唯一键数量、重复键和多重集合。
- G04：核验预期总量与同一快照、同一查询范围绑定。
- G05：解析最终 JSONL/JSON Array 文件，验证文件摘要、记录数、键和行摘要。
- G06：实现三态结论与机器可读证据报告。
- G07：提供本地 CLI 和本地 Web UI。
- G08：提供 12 种合成故障场景、1,000 次固定种子随机测试和独立 Python Oracle。
- G09：无网络运行；测试不使用真实用户数据或真人参与者。

### 4.2 非目标

- 不执行 HTTP 请求，不连接 API、数据库、n8n、dlt、S3 或云服务。
- 不管理分页、重试、速率限制、认证、增量状态或任务调度。
- 不实现 CSV、Parquet、Excel、数据库表或 PDF 输入解析。
- 不判断业务数据是否真实、正确、合理或符合用户业务规则。
- 不实现通用数据质量平台、Schema Registry、数据目录或数据血缘平台。
- 不用 LLM 解释或裁决结果。
- 不将 trace 内部一致性描述成来源真实性或防篡改认证。
- 不采集遥测、不建立账号、不上传文件、不提供云端 SaaS。
- 不对任意 API 分页语义提供完整兼容承诺。

### 4.3 成功定义

MVP 通过条件：
- S0 的 12/12 故障族覆盖；
- 固定种子 1,000 次生成实验：支持场景召回率 ≥95%，误报率 ≤2%；
- fail-closed 断言 100% 通过；
- TS 生产实现与独立 Python Oracle 在固定 Golden 集上 parity 100%；
- 50,000 条记录、≤64 MiB 输入包的审计 P95 ≤5 秒（以 T001 记录的基准 VM 环境为准）；
- 所有功能本地运行、CPU-only，运行期网络请求为 0；
- 全部测试数据合成，真人参与数为 0。

---

## 5. 用户流程

1. 用户从 AI 生成的工作流/脚本中导出一次运行的页级 trace；或使用项目提供的 JavaScript/Python 只读 recorder 示例，为现有分页循环添加记录回调。Recorder 只记录请求/响应元数据，不发请求、不改变分页行为。
2. 用户将 `trace.json` 与最终 `output.jsonl` / `output.json` 放在同一审计目录。
3. 用户打开本地 Web UI 或运行 CLI，选择 trace 和输出文件。
4. PageIntegrity 校验 schema、文件大小、路径和摘要；解析页面链和输出记录。
5. 系统计算页记录多重集合、唯一键、预期总量、输出差异和快照绑定。
6. 系统给出三态结果、阻断原因、最早异常页、重复键/缺失计数和证明前提。
7. 用户在本地查看详细证据，选择报告脱敏方式，导出 JSON/HTML 报告。
8. 用户可清空本次会话；应用不持久化原始数据。

---

## 6. 功能需求

| ID | 需求 | 验收要点 |
|---|---|---|
| FR-01 | Trace v1 解析 | 严格验证 schema、必填字段、枚举、时间、摘要和路径 |
| FR-02 | 分页链审计 | 页码连续、游标接续、hasMore/returnCursor 一致、无环 |
| FR-03 | 页面完整性审计 | 页摘要正确、重复页检测、recordsCaptured 检查 |
| FR-04 | 唯一键多重集合 | 识别页内/跨页重复键，计算记录总数与唯一键数 |
| FR-05 | 权威总量与快照核验 | 核验 snapshotId、scopeSha256、expectedTotal 绑定 |
| FR-06 | 最终输出审计 | 支持 JSONL/JSON_ARRAY；核对原始文件 SHA、记录数、键和 rowSha256 |
| FR-07 | 三态裁决 | 只输出 COMPLETE、INCOMPLETE、UNPROVABLE；invalid schema 单独返回 INVALID_INPUT |
| FR-08 | 证据报告 | `pageintegrity.report/v1` JSON + 独立 HTML |
| FR-09 | CLI | 支持 `validate-trace`、`audit`、`report`、`version` |
| FR-10 | 本地 UI | 文件选择、页链时间线、差异面板、报告导出、清空会话 |
| FR-11 | 隐私控制 | 只读本地文件；键/游标可哈希；报告默认脱敏；清空输入 |
| FR-12 | 合成验证 | 12 故障族、1,000 固定种子样本、独立 Oracle 和 fail-closed 测试 |\n| FR-13 | Trace 生成示例 | 提供 JS/Python 只读记录示例及 n8n/dlt 字段映射，不含网络客户端 |

---

## 7. 完整 UI 与交互设计

### 7.1 页面布局

- 顶栏：PageIntegrity 标识、版本、`本地离线`状态说明、清空会话按钮。
- 输入区：`trace.json` 拖放/选择框、最终输出文件选择框；显示文件名、大小、SHA-256 和格式。
- 审计摘要：大号三态结论；下方显示记录总数、唯一键数、重复键数、预期总量、页数和快照状态。
- 左侧页链时间线：每页显示页码、请求游标摘要、返回游标摘要、hasMore、记录数和页摘要。
- 中央差异面板：重复键、缺失键、额外键、内容变更、提前终止、游标断链。
- 右侧证明条件：逐条显示 PASS / FAIL / UNKNOWN；点击可查看证据来源和字段路径。
- 底部报告区：下载 JSON 报告、下载 HTML 报告、切换报告脱敏、清空本次数据。

### 7.2 三态视觉规则

- COMPLETE：中性绿色状态；必须显示“基于声明快照与来源总量的条件性结论”，并可展开证明前提。
- INCOMPLETE：红色状态；突出第一处可复现反证，提供页码、键摘要、差异计数和原始字段路径。
- UNPROVABLE：琥珀色状态；列出缺少的证明前提，例如“缺少同快照权威总量”，不得显示“基本通过”或绿色进度。
- INVALID_INPUT：输入错误页面，不混入三态结果；显示 schema 路径、错误代码和修复建议。

### 7.3 交互要求

- 任何“展开原始键/游标”操作必须显式点击；报告默认使用脱敏键。
- 可在本地预览完整键值；可选择导出时保留、掩码或哈希。
- 用户可以替换输入文件、删除某个输入、清空全部输入；修改证据字段后必须重新计算摘要，不能保留旧的 COMPLETE。
- 长任务在 Worker 执行；支持取消；取消后不得显示旧任务的结果。
- 不保存到 localStorage、IndexedDB、云端或遥测服务；刷新页面即失去当前会话数据。

---

## 8. 核心算法与数学定义

### 8.1 页面链验证

令页面序列为 `P0...Pn-1`。对每页检查：
- `P0.requestCursor = null`；
- `Pi.index = i`；
- 对 `i < n-1`，`Pi.hasMore = true` 且 `Pi.returnCursor = P(i+1).requestCursor`；
- `Pn-1.hasMore = false` 且 `Pn-1.returnCursor = null`；
- 请求游标/返回游标图不得出现环；
- `pageSha256` 必须等于该页有序 `(key,rowSha256)` 列表的 JCS SHA-256。

### 8.2 多重集合与唯一键

将所有页记录键按规范化值汇总为多重集合 `M_pages(k)`。定义：
- `N_pages = Σ |Pi.records|`；
- `U_pages = |{k : M_pages(k) > 0}|`；
- `D_pages = N_pages - U_pages`。

若存在 `D_pages > 0`，说明至少一个键重复；若 `expectedTotal` 有效且 `U_pages < expectedTotal.value`，则在“键唯一且同快照”假设下至少有缺失记录。若 `N_pages` 与 `expectedTotal.value` 不同，也构成不一致。

### 8.3 最终输出文件对账

对最终文件每条 JSON 对象：
1. 按 `key.path` JSON Pointer 取键；
2. 按 `key.type` 规范化键；
3. 按 JCS 计算完整行 `rowSha256`；
4. 构建 `M_output(key,rowSha256)`。

比较 `M_output` 与 `M_pages` 的多重集合。顺序变化不自动判失败；缺行、多行、键改变或同键内容改变都产生明确差异。文件原始 SHA-256 与 `output.sha256` 不符时判 INCOMPLETE。

### 8.4 三态优先级

1. 先收集确定性反证。只要发现分页矛盾、重复键、数量不符、文件不符或快照范围矛盾，结论为 INCOMPLETE。
2. 若无确定性反证，再检查 COMPLETE 的所有必要前提。
3. 任一必要前提缺失或不可信，结论为 UNPROVABLE。
4. 只有全部前提满足才允许 COMPLETE。

这避免把“没有检测到异常”误当成“已经证明完整”。

---

## 9. 数据结构、报告与接口

### 9.1 核心数据类型

- `TraceV1`：严格对应 §0 冻结契约。
- `CursorRef`：`{encoding, value}` 或 null。
- `PageRecord`：`{key, rowSha256}`。
- `PageEvidence`：页码、请求游标、返回游标、hasMore、recordsCaptured、记录清单和页摘要。
- `Finding`：`code`、`severity`、`pageIndex`、`keyFingerprint`、`fieldPath`、`expected`、`actual`。
- `ProofCondition`：`conditionId`、`status(PASS|FAIL|UNKNOWN)`、`evidenceRefs[]`。
- `AuditReport`：`pageintegrity.report/v1`、verdict、counts、findings、proofConditions、artifactHashes、limitations。

### 9.2 核心接口

```ts
validateTrace(input: unknown): TraceValidation
analyzePageChain(trace: TraceV1): ChainFindings
analyzeKeyMultiset(trace: TraceV1): KeyFindings
auditOutput(trace: TraceV1, outputBytes: Uint8Array): OutputFindings
deriveVerdict(trace: TraceV1, findings: Findings): VerdictResult
auditBundle(traceBytes: Uint8Array, outputBytes: Uint8Array): AuditReport
```

核心分析函数必须是纯函数或只依赖传入的字节；不得访问网络、环境凭据、全局时钟或用户目录。时间戳只用于报告，不参与随机决策或 verdict。

### 9.3 CLI 契约

```text
pageintegrity validate-trace --trace ./trace.json
pageintegrity audit --trace ./trace.json --bundle ./audit-bundle/
pageintegrity report --input ./audit-report.json --format html --out ./report.html
pageintegrity version
```

退出码：
- `0`：COMPLETE；
- `1`：INCOMPLETE；
- `2`：UNPROVABLE；
- `3`：INVALID_INPUT；
- `4`：INTERNAL_ERROR。

审计报告必须在三态结果下都可生成；CLI 退出码不能被 shell 管道或 UI 包装层吞掉。

### 9.4 报告字段

`pageintegrity.report/v1` 至少包含：
- `verdict`；
- `runId`、`schemaVersion`；
- `scopeSha256`、`snapshot`、`expectedTotal`；
- `counts`：pageCount、pageRecordCount、uniqueKeyCount、duplicateKeyCount、outputRecordCount；
- `proofConditions[]`；
- `findings[]`；
- `artifactHashes`；
- `assumptions[]`、`limitations[]`；
- `generatedAt`。

报告不写入授权头、Cookie、原始凭据或默认未脱敏的完整键。

---

## 10. 技术栈、系统架构与模块

### 10.1 技术栈

| 层 | 选择 | 版本策略 |
|---|---|---|
| Runtime / CLI | Node.js 26 LTS；Node 24 LTS 作为兼容验证目标 | T001 探测 VM；精确版本写入 `.node-version` / `package.json` / lockfile |
| 语言 | TypeScript | 使用 T001 验证通过的稳定版本；锁定精确版本 |
| Web UI | React + Vite | 稳定主版本；无云组件、无远程字体 |
| 校验 | Ajv + JSON Schema Draft 2020-12 | lockfile 固定版本 |
| JCS | `canonicalize`（RFC 8785 实现，Apache-2.0） | 锁定版本并保留第三方许可声明 |
| SHA-256 | Node `crypto` / WebCrypto；统一测试向量 | 生产和浏览器端输出必须一致 |
| 测试 | Vitest、Playwright | 锁定版本；测试数据合成 |
| 独立 Oracle | Python 3.12+ 标准库 | 不复用 TypeScript 核心实现 |
| 包管理 | Corepack + pnpm | lockfile 冻结全部依赖 |

依赖许可策略：项目自有代码 MIT；第三方依赖必须有可核对 SPDX 许可。Apache-2.0/BSD/ISC/MIT 可按 NOTICE/许可要求纳入；GPL/AGPL 或许可不明依赖不引入。运行期不得下载依赖或访问外网。

### 10.2 架构

```text
Local User
   |
   +--> CLI -----------------------+
   |                               |
   +--> Local Web UI --> WebWorker |
                                   v
                         Trace Validator
                                   |
                         Page Chain Analyzer
                                   |
                         Key Multiset Analyzer
                                   |
                         Output File Auditor
                                   |
                          Verdict Engine
                                   |
                      JSON / HTML Report
                                   |
                       Local file download
```

数据只在用户本机进程/浏览器内存中流动。Web UI 可由本地静态服务器提供，但只绑定 loopback；审计核心不发起任何外部网络请求。

### 10.3 模块划分

| 模块 | 文件归属 | 职责 |
|---|---|---|
| Contract | `specs/`、`src/contract/` | JSON Schema、类型、常量 |
| Canonicalization | `src/core/canonicalize.ts` | JCS 与 SHA-256 |
| Cursor Chain | `src/core/cursor-chain.ts` | 页码、游标、hasMore、环检测 |
| Key Multiset | `src/core/key-multiset.ts` | 键规范化、重复统计、计数核验 |
| Output Auditor | `src/core/output-reader.ts` | JSONL/JSON_ARRAY、行摘要、文件摘要 |
| Verdict | `src/core/verdict.ts` | 三态优先级、证明条件、Finding |
| CLI | `src/cli/` | 本地命令、退出码 |
| UI | `src/web/` | 文件输入、时间线、差异、报告 |
| Worker | `src/worker/` | 后台分析、取消、版本隔离 |
| Oracle | `oracle/python/` | 独立参考算法与 parity |
| Fixtures | `fixtures/` | Golden、12 故障族、随机生成种子 |\n| Recorder Examples | `examples/recorder/` | 对现有分页循环做只读记录的 JS/Python 示例和字段映射 |

---

## 11. 隐私、安全与开源合规

- 全部测试数据由程序生成；不得使用真实用户数据、公开个人数据集或真人参与者。
- 运行期禁止外部 HTTP、遥测、崩溃上传、远程字体、在线分析和外部模型。
- 不接收凭据字段；trace 规范禁止 Authorization、Cookie、API Key 和原始含凭据 URL。
- 敏感主键和游标可使用 SHA-256 指纹；报告默认脱敏，用户可在本地显式查看、修改导出脱敏规则或删除输入。
- UI 提供清空全部数据；不使用 localStorage、IndexedDB 或云端持久化。
- 对路径穿越、符号链接逃逸、超大文件、超深 JSON、重复键字段、异常 Unicode、恶意文件名和取消任务进行测试。
- 项目自有代码 MIT；保留依赖 LICENSE/NOTICE/SBOM；不得把第三方 issue 中的代码片段直接复制进实现。
- PageIntegrity 不提供金融建议、医疗诊断或业务决策；报告只描述取数完整性证据。

---

## 12. 样例输入、输出与解释

### 12.1 样例：总数正确但重复替代遗漏

假设权威快照总量为 5。两页共记录 6 行，键分别为 `A,B,C` 与 `C,D,E`。总行数为 6，但唯一键只有 5，且 `C` 重复。若输出文件只有 `A,B,C,D,E` 五条，则分页证据与最终输出也不一致。

预期结论：`INCOMPLETE`。Finding 至少包含 `DUPLICATE_KEY`、`PAGE_OUTPUT_MULTIPLICITY_MISMATCH`；不能因唯一键数量等于 expectedTotal 就忽略页清单中多出的重复行。

### 12.2 样例：缺少完整性预言

若页面链没有循环、没有可见重复，最终输出与已捕获页清单相符，但 `expectedTotal.value=null`，或 `snapshot.kind=UNKNOWN`，则没有证据证明来源中没有未被取回的记录。

预期结论：`UNPROVABLE`，不是 COMPLETE。

### 12.3 样例：完整性条件满足

同一来源快照、同一查询范围、来源权威总量为 3；稳定唯一键有 3 个且互不重复；页链连续闭合；输出文件摘要与记录清单相符，输出文件也包含恰好这 3 条记录。

预期结论：`COMPLETE`，同时报告“条件性结论：依赖来源快照、总量和唯一键声明”。

### 12.4 报告示例（字段示意）

```json
{
  "schema": "pageintegrity.report/v1",
  "verdict": "UNPROVABLE",
  "counts": {
    "pageCount": 4,
    "pageRecordCount": 4000,
    "uniqueKeyCount": 4000,
    "duplicateKeyCount": 0,
    "outputRecordCount": 4000,
    "expectedTotal": null
  },
  "proofConditions": [
    { "conditionId": "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT", "status": "UNKNOWN" },
    { "conditionId": "STABLE_UNIQUE_KEY", "status": "PASS" },
    { "conditionId": "PAGE_CHAIN_CLOSED", "status": "PASS" },
    { "conditionId": "OUTPUT_EQUALS_PAGE_MULTISET", "status": "PASS" }
  ],
  "findings": [
    {
      "code": "EXPECTED_TOTAL_MISSING",
      "severity": "BLOCKING",
      "fieldPath": "/expectedTotal/value"
    }
  ],
  "assumptions": [],
  "limitations": [
    "未提供同一快照的权威预期总量，不能证明不存在未取回记录。"
  ]
}
```

---

## 13. 风险、限制与处理

| 风险 | 影响 | 处理 |
|---|---|---|
| 没有权威预期总量 | 无法证明是否遗漏 | UNPROVABLE，不推断 COMPLETE |
| 没有稳定唯一键 | 无法可靠区分重复记录与合法相同内容 | UNPROVABLE；不把相同行内容直接当重复实体 |
| 没有稳定快照 | 分页期间源数据变化可能造成跨时刻混合 | UNPROVABLE 或对明确的快照矛盾判 INCOMPLETE |
| trace 由用户伪造 | 无法认证采集过程真实性 | 明示条件性证明；不宣称签名认证 |
| 最终输出格式不支持 | 无法可靠解析 | INVALID_INPUT；不尝试猜测格式 |
| 记录规模超限 | 内存/性能风险 | 明确拒绝，不能截断分析 |
| 源系统语义不同 | 同一游标字段可能有不同闭区间/开区间语义 | 只检查契约记录的游标链，不擅自推断业务语义 |
| trace 生成成本高 | 采用率可能不足 | 提供最小记录模板和示例；不把自动适配器纳入 88h MVP |

---

## 14. 最终交付物

1. MIT 源码仓库及 `source-release.zip`。
2. 本地 CLI 与 Web UI。
3. `pageintegrity.trace/v1` JSON Schema 与示例模板。
4. `pageintegrity.report/v1` JSON Schema 与 HTML 报告。
5. 12 个故障族 Golden Fixtures。
6. 1,000 次固定种子随机生成实验数据与原始结果。
7. 独立 Python Oracle 与 parity 报告。
8. S0 门禁定义、独立核验脚本和原始证据。
9. README、USER_GUIDE、HOW_TO_REPRODUCE、SECURITY、LICENSE、SBOM、SOURCE_MANIFEST、SHA256SUMS。
10. 通用 trace 模板、JS/Python 只读 recorder 示例、n8n/dlt 字段映射说明。\n11. REVIEW_INDEX、分批 REVIEW_PACK、独立审查报告、运行日志和 UI 截图。

所有性能、测试、平台兼容和发布结论以冻结源码版本的真实日志为准；当前规格没有预先声称任何测试已通过。

---

## 15. 参考来源清单

访问核对日期：2026-11-27。

1. n8n Issue #33440 — https://github.com/n8n-io/n8n/issues/33440
2. n8n PR #33358 — https://github.com/n8n-io/n8n/pull/33358
3. n8n Linear 追踪号 GHC-8850（由 GitHub Issue 活动记录引用；Linear 正文访问权限未核实）— https://linear.app/n8n/issue/GHC-8850
4. dlt Issue #4557 — https://github.com/dlt-hub/dlt/issues/4557
5. dlt Issue #4523 — https://github.com/dlt-hub/dlt/issues/4523
6. dlt PR #4525 — https://github.com/dlt-hub/dlt/pull/4525
7. n8n Data Table rows — https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.datatable/rows/
8. n8n HTTP Request — https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/
9. dlt Cursor — https://dlthub.com/docs/general-usage/incremental/cursor
10. GitHub REST API pagination — https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
11. Great Expectations Define Expectations — https://docs.greatexpectations.io/docs/core/define_expectations/
12. Great Expectations Run Validations — https://docs.greatexpectations.io/docs/core/run_validations/
13. RFC 8785 JCS — https://www.rfc-editor.org/rfc/rfc8785.html
14. Data pipeline quality, Journal of Systems and Software, 2024 — https://doi.org/10.1016/j.jss.2023.111855
15. Watermarks in Stream Processing Systems, PVLDB, 2021 — https://doi.org/10.14778/3476311.3476389
16. Node.js release schedule — https://nodejs.org/en/about/previous-releases
17. canonicalize npm package — https://www.npmjs.com/package/canonicalize
