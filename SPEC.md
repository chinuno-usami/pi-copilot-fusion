# pi-copilot-fusion 实施规范（GVS）

## 0. 目标

构建 Pi 扩展包 `pi-copilot-fusion`，在 `@earendil-works/pi-coding-agent` 上本地复刻 **Copilot Fusion** 思路：

- 虚拟模型档位：`fusion/standard`、`fusion/high`、`fusion/max`
- 执行模式：**Single**、**Cascade**、**Critique**
- 保护主会话 Prompt Cache
- Judge / Critic 原始流量不进入主会话树；仅 Critique 汇总反馈按规则注入一次
- 各档位、各角色使用的模型均可由用户手动指定
- 提供 `/fusion` 控制命令与诚实的成本遥测

本 SPEC 在与早期聊天导出计划冲突时优先。优先遵循 Pi 官方文档与 `examples/extensions/jev-router.ts`，不要臆造 API。

### 0.1 已确认的产品决策

| # | 决策 |
|---|---|
| 模型池 | 用户按档位 × 角色手动指定模型（见 §5）；内置默认仅为示例与回退 |
| 数据外发 | sidecar（classifier / Judge / Critic）**只能**调用用户配置中出现的模型；不自动发现、不跨配置回退到其他厂商 |
| classifier 频率 | 每个 `reason === "user"` 轮都调用（有配置且可用时） |
| `/fusion <tier>` | 保留，命令内调用 `pi.setModel` |
| Critique 触发 | 策略自动触发 + `/fusion critique` 手动触发 + `fusion_consult_critics` 工具 |
| Critic 输入 | 本轮 `edit`/`write` 工具参数拼成的伪 diff（不跑 `git diff`） |
| 被拒草稿 | 升级后用 `context_edit` 隐藏（纳入 M3） |
| 真实成本评测 | 不纳入 GVS；仅离线回放测试 |
| 测试框架 | vitest |

## 1. 非目标

- **不要**臆造 `pi-extension-toolkit`、`/create-extension`、`/verify-standards`。
- **不要**在 agent loop 内用 `pi.setModel()` 做路由。
- **不要**宣称与 GitHub Copilot Fusion 对等，或未经核实的 67% 节省。
- **不要**硬依赖虚构/不可用的模型 ID。
- **不要**在首次 GVS 运行中发布到 npm（除非后续明确要求）。

## 2. 宿主约束（必须遵守）

权威参考（已安装的 Pi 文档）：

- `docs/virtual-models.md`
- `docs/extensions.md`
- `docs/packages.md`
- `docs/models.md`（decision / classifier 模型）
- `examples/extensions/jev-router.ts`

硬性规则：

1. **路由中枢只能是 `pi.registerVirtualModel(...).route(request, ctx)`。**
2. 粘性行为：
   - `continuation` → 优先 `request.previous`
   - `retry` → 优先 `request.failed`（除非健康检查/降级要求换模）
   - `direct`（如 compaction）→ 便宜模型
3. 将 phase / pattern / root 持久化在 **`route()` 返回的 `state`** 中（可 JSON 序列化，跟随 session tree）。
4. Sidecar 调用使用 **`ctx.modelRegistry.complete` / `streamSimple` / `classify`**，禁止绕过扩展 provider 的裸 `@earendil-works/pi-ai` `complete`。
5. Sidecar / classifier 用量必须用 **`pi.appendUsage(...)`** 记账。
6. 包形态为普通 Pi package：`keywords: ["pi-package"]`、`pi.extensions`，宿主库（`@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`typebox`）放在 `peerDependencies` 且版本为 `"*"`，ESM，Node `>=22`。
7. 宿主库同时以 devDependency 安装（供 `tsc` 与测试解析类型），**不得**进入 `dependencies`。
8. 测试运行器固定为 `vitest`（devDependency，精确版本）；`npm test` = `vitest run`。
9. 可用性探测用 `ctx.modelRegistry.getAvailable()` / `getAvailableOfType("classifier")` 过滤；`find()` 会返回无凭据的目录条目，`route()` 返回无凭据模型会直接报错。
10. 唯一允许调用 `pi.setModel()` 的位置是 `/fusion <tier>` 命令处理器（用户显式选择虚拟模型，不是路由）；`route()`、事件钩子、workflows 中禁止调用。

## 3. 包目录结构

```text
pi-copilot-fusion/
├── SPEC.md
├── README.md
├── package.json
├── tsconfig.json
├── .gitignore
├── config/
│   ├── default-policies.json
│   └── fusion.example.json          # 用户配置示例（档位 × 角色模型）
├── src/
│   ├── index.ts
│   ├── config/
│   │   ├── schema.ts            # TypeBox schema
│   │   └── load.ts              # 分层加载 + 合并 + 校验
│   ├── router/
│   │   ├── classifier.ts
│   │   ├── decision-table.ts
│   │   ├── availability.ts      # getAvailable 过滤 + 角色候选解析
│   │   ├── state.ts             # FusionState 类型 + 从 branch 读取最新 pi.virtual-model-state
│   │   ├── markers.ts           # [fusion:rejected] / <fusion-critique> 等文本标记 + 「本轮边界」工具函数
│   │   └── cache-guard.ts
│   ├── workflows/
│   │   ├── single.ts
│   │   ├── cascade.ts
│   │   └── critique.ts
│   ├── sidecar/
│   │   └── client.ts
│   └── ui/
│       ├── status.ts
│       └── commands.ts
└── test/
    ├── route-sticky.test.ts
    ├── route-state-branch.test.ts
    ├── cascade.test.ts
    ├── critique.test.ts
    ├── config-load.test.ts
    ├── cost-replay.test.ts
    └── package-contract.test.ts
```

配置分层（优先级从低到高，按字段深合并；角色候选列表整体替换而非拼接）：

1. 内置 `config/default-policies.json`
2. 用户级 `~/.pi/agent/fusion.json`（agent 目录优先通过 Pi 导出的常量/函数发现，找不到再用该默认路径）
3. 项目级 `<cwd>/${CONFIG_DIR_NAME}/fusion.json`，仅当 `ctx.isProjectTrusted()` 时读取

配置在 `session_start` 加载，`/fusion reload` 重载；解析或校验失败 → `ctx.ui.notify` 告警并忽略该层。

## 4. 架构

### 4.1 虚拟模型

注册在 provider `fusion` 下：

| ID | 意图 |
|---|---|
| `standard` | 优先便宜 root；允许 Cascade；Critique 默认少开/关闭 |
| `high` | 默认主力 root；Cascade 常用；困难轮次启用 Critique |
| `max` | 强 root；Cascade + Critique 可用；更早升级 |

每个虚拟模型：

- 暴露 thinking levels（按支持提供 `low|medium|high|xhigh`）
- 声明保守的 `contextWindow` / `maxTokens`：取该档位 `root_workhorse`、`root_heavy`、`drafter` 各自**首个可用候选**中的最小值（不含更后面的备选，以免小窗口备选拉低显示）；配置重载后重新注册虚拟模型以更新
- 实现 `async route(request, ctx)`，返回 `{ model, thinkingLevel, state }`

档位由**所选虚拟模型 id** 决定（`request.model.id`），不存在 state 里。

虚拟 thinking level 语义：原样透传给物理模型作为推理强度（与 jev-router 一致），由 Pi clamp。策略文件可按角色覆盖（如 drafter 固定 `low`）。

### 4.2 路由器状态

建议的 state 形状：

```ts
type FusionState = {
  pattern: "single" | "cascade" | "critique";
  phase: "root" | "draft" | "escalate" | "revise";
  root?: { provider: string; id: string };
  /** 本轮真实 user 消息的 entry id，用于判断「是否仍是同一轮」 */
  turnKey?: string;
  lastDecision?: string;
};
```

- `root`：本轮当前物理模型，cache-guard 判断「是否切换 / 切换代价」的依据。
- 「是否已 Critique」「是否已被拒」**不存 state**，一律从消息中的文本标记推导（见 4.3a），避免两处不一致。

- 只在状态实际变化时返回新对象；否则返回 `undefined`（Pi 对任何新对象都会写一条 entry）。
- `direct` 请求无 state，返回的 state 被忽略。
- **禁止**用模块级内存变量保存 phase / pattern（fork、`/tree`、resume 后会错乱）。

### 4.3 模式选择

仅在 `reason === "user"` 时决策（不要每个 continuation 都重判）：

1. 每个 user 轮都优先用 **classifier / decision model**：取当前档位配置的 `classifier` 候选，经 `getAvailableOfType("classifier")` 过滤后取第一个，调用 `classify()`；传 `request.signal` 并设超时。检查 `stopReason`（classify 不抛错）。
2. 未配置或不可用 classifier → 启发式（关键词 / 工具历史 / 连续失败次数）。
3. `config/default-policies.json` 中的决策表将 `{tier, intent, verifiable}` 映射到 **pattern**（及是否允许升级）；物理模型一律由 5.1 的角色解析得到，决策表不得引用模型 id。
   - `intent` 枚举：`chat`（问答/解释，不改文件）、`edit`（局部修改）、`multi_file`（跨文件/重构）、`architecture`（设计/方案）、`debug`（定位失败）。
   - `verifiable`：本轮是否有可自动验证的信号（测试/编译/lint 命令）。
   - classifier 问题：`intent`（`enum`，上述 5 类）与 `verifiable`（`bool`）；输入仅为本轮真实 user 文本（截断至 4KB）与上一轮工具名列表，不含文件内容。
   - “连续失败”= 本会话最近连续 ≥2 个 user 轮中均含 `isError` 的 `bash` 结果，或均存在 `fusion-escalate`；命中时 intent 提升为 `debug` 并视为困难。
   - “困难意图”= `multi_file` / `architecture` / `debug`。
4. 对话式 / 纯问答 → 强制 `single`。
5. 常规编辑 / 跑测循环 → 允许 `cascade`。
6. 跨文件 / 架构 / 连续失败 → 允许 `critique` 或升级 root。

### 4.3a 钩子间状态传递（必须遵守）

只有 `route()` 的返回值能写路由 state；`tool_call` / `turn_end` / 命令处理器都不能写，但 `turn_end` / `agent_before_settle` 可以追加 `custom` / `custom_message` / `context_edit` entry。因此：

1. **读**：非 route 的钩子通过 `ctx.sessionManager.getBranch()` 取最后一条 `customType === "pi.virtual-model-state"` 且 `data.provider === "fusion"` 的 entry 读取 `data.state`（封装在 `router/state.ts`）。
2. **门控**：所有钩子先检查 `ctx.model?.provider === "fusion"`，否则直接返回（不影响用户选物理模型时的行为）。
3. **写**：阶段转换由 `route()` 推导。信号来源有两类：① 其他钩子写入 branch 的 `custom` entry（如 `fusion-escalate`，不进模型上下文）；② `request.messages` 中的文本标记（如 `[fusion:rejected]`、`<fusion-critique>`）。① 优先，② 为兜底。只匹配文本标记，不依赖 `isError`。
4. **消息中没有 customType**：`request.messages` 是 pi-ai `Message[]`，custom_message 在其中只是一条 `role: "user"` 消息，**不带 `customType`**。因此 Critique 消息正文须以 `<fusion-critique>` 开头。
5. **本轮边界**：「最后一条真实 user 消息」= 最后一条 `role: "user"` 且正文不以任何 fusion 标记开头的消息。所有「本轮」判断共用 `markers.ts` 中的同一函数。
6. 标记字符串集中定义为常量，测试覆盖「拦截 reason → route 识别」与「Critique 消息不打乱本轮边界」。

### 4.4 Cascade（省钱版）

**事实前提**：在虚拟模型中，drafter 就是主会话当时的物理模型，**不是旁路**。它的起草与被拦截的 toolResult 会进入转录；升级到 `root_heavy` 时，重模型缓存通常是冷的（全量重读上下文）。只有 Judge / Critic / classifier 是真正的 sidecar。

**不要**把「root 已经起草出 tool_call → judge → block」作为主路径；那会先烧掉昂贵起草成本。

启用条件（由 `cache-guard` 在 user 轮判定）：

- 决策表允许 cascade，且
- 预期升级成本可接受：上下文低于 `cascade.maxContextTokens`，或当前 root 已是 drafter，或重模型缓存已冷
- 否则本轮降为 `single`（保持当前 root）

必需时序：

1. user 轮 `route()` 决定 `pattern=cascade, phase=draft`，选择 `drafter` 物理模型。
2. Drafter 发出变更工具调用。
3. `tool_call` 钩子（仅 `phase=draft`）调用 Judge：
   - 默认只评 `edit` / `write`；`bash` 仅评匹配策略中「变更型」模式的命令，跑测试/只读命令不评。
   - 同一条 assistant 消息的多个 tool call **批量评一次**：`tool_call` 事件只有 `toolCallId`；从 `ctx.sessionManager.getBranch()` 取最后一条 assistant entry（文档保证此时已写入），以其 entry id 为缓存键，取出同批全部待评 tool call 一起送审。缓存为有界 LRU（仅作去重，丢失只会多评一次，不影响正确性）。拒绝时整批拦截。
   - Judge 输入：用户目标（本轮真实 user 文本）、每个 tool call 的 toolName + `path` + `oldText`/`newText`（或 `content` / 命令），以及 **edit 目标文件中匹配位置前后 `judge.contextLines` 行**（只读本地文件；读不到则省略）。按 `judge.maxFieldBytes` / `judge.maxTotalBytes` 截断。
   - 优先 classifier：`bool` 问题，`probability >= judge.passProbability` 即通过；无 classifier → 配置的 `judge` 聊天模型以约束 JSON `{ "pass": boolean, "reason": string }` 输出；超时、异常、解析失败 → **放行**，不中断。
4. 通过 → 放行，保持当前粘性。
5. 失败 → `return { block: true, reason: "[fusion:rejected] <简短理由>" }`。不额外注入 `custom_message`。
6. **同一个 `turn_end`（drafter 这一轮）里立即处理升级**，赶在重模型首次请求之前：若 `event.toolResults` 中有 `[fusion:rejected]`，返回 entries：
   - `context_edit`（`replacement: null`）隐藏 `event.messageEntryId` 及 `event.toolResultEntryIds` 中**全部**结果（整批被拦截，保持 tool call / result 配对一致）
   - `custom` entry：`customType: "fusion-escalate"`，`data: { turnKey, reason }`。`custom` entry 不进模型上下文，只给 route 读
   - **不**隐藏更早已成功执行的 drafter 工具调用（已改动磁盘，重模型必须知道）
   - 不返回 `continue: true`（被拦截的 toolResult 已保证有下一次请求）
   - 效果：重模型首次请求即为不含失败草稿的干净上下文，不产生额外 cache miss
7. 下一次 `route()`（continuation）按顺序判定：
   1. `state.phase === "escalate"` 且 `state.turnKey === 当前 turnKey` → 保持 `root_heavy`，返回 `undefined` state
   2. 本轮（turnKey 之后）branch 上存在 `fusion-escalate` entry（经 `ctx.sessionManager.getBranch()` 读取）→ 返回 `root_heavy`（受档位 `maxEscalation` 限制），`state = { ...state, phase: "escalate", turnKey }`
   3. 兜底：`request.messages` 本轮仍含 `[fusion:rejected]`（隐藏或 entry 写入失败时）→ 同 2
8. 升级单向：本轮内保持 `root_heavy`；仅在新的 user 轮由 cache-guard 重新评估。
9. `turnKey` = 本轮真实 user 消息的 entry id（route 中从 branch 取；取不到时用该消息文本的短哈希）。
10. **需在 M3 中实测确认**：① route 的 `ctx.sessionManager.getBranch()` 可用（`docs/virtual-models.md` 已写明，仅需用例覆盖）；② `turn_end` 返回的 entries 在下一次 `route()` 前已写入 branch。文档只保证 boundary entries 在所有 handler 结束后追加，未明确写与 route 的先后。若不成立，依靠第 7.3 步兜底，并在 README 的已知限制中注明「重模型会看到被拒草稿」。禁止改用 `context` 钩子隐藏。

### 4.5 Critique

三种触发方式，共用同一套 critic 执行器（`workflows/critique.ts`）：

| 触发 | 时机 | 反馈去向 |
|---|---|---|
| 自动 | 本轮 `pattern=critique`（档位允许 + 困难意图），且本轮至少有一次成功的 `edit`/`write`，在 `agent_before_settle` | 注入 `custom_message` + `continue: true` |
| 手动 `/fusion critique` | 空闲时，针对最近一个含变更的 user 轮 | `pi.sendMessage(..., { triggerTurn: true })` |
| 工具 `fusion_consult_critics` | 主模型自己发起；参数为问题摘要 + 拟定方案 | 作为 tool result 返回（天然只进一次） |

执行规则：

1. **输入**：本轮成功执行的 `edit` / `write` 工具参数拼成伪 diff（`edit` → `--- path` + `-oldText` / `+newText`；`write` → 新文件内容，超长截断），外加本轮真实 user 文本与 root 最后一条 assistant 文本。按 `critique.maxInputBytes` 截断。不跑 `git diff`（避免混入用户自己的未提交改动）。工具触发时输入为工具参数。
2. **Critic 选择**：当前档位配置的 `critics` 列表，经 `getAvailable()` 过滤，排除与当前 root **同模型家族**的模型，取前 `critique.maxCritics` 个。家族取候选的 `family` 字段，缺省按 id 前缀推断（`claude-*`→anthropic、`gpt-*`/`o<数字>`→openai、`gemini-*`→google、`grok-*`→xai、`glm-*`→zhipu、`kimi-*`→moonshot、`mai-*`→microsoft、`deepseek-*`→deepseek，其他→provider id）。**不得**按 provider 排除：`github-copilot`、`cursor` 等单个 provider 下有多个家族。排除后不足 1 个 → 放宽为同家族不同模型；仍无 → 跳过（告警，不中断）。**不得**使用配置之外的模型。
3. 并发调用，各自 `critique.timeoutMs`，`Promise.allSettled`；每个成功调用 `appendUsage(kind: "fusion-critic")`。
4. 聚合去重为一段短反馈（字符上限 `critique.maxFeedbackChars`）；提示词只报逻辑漏洞 / 边界 / 并发 / 安全问题，忽略风格。所有 critic 均无实质问题 → 不注入。
5. **注入格式**：`custom_message`，`customType: "fusion-critique"`，`display: false`，正文以 `<fusion-critique>` 开头。下一次 `route()` 看到该标记 → `phase="revise"`，保持同一 root。
6. **每个 user 轮至多自动注入一次**：守卫 = branch 上本轮是否已有 `fusion-critique` entry（不用内存标志）。修订轮结束后不再触发，防止无限循环。手动触发不受此限，但仍每次命令只注入一次。
7. **禁止**用 `context` 钩子注入：它是每次请求的临时投影，不持久化，且会使缓存前缀不稳定。
8. 不要在会话中途用 `context_edit` 删除已持久化的 Critique 消息（改变前缀 → cache miss）。可选：在 `session_before_compact` 的自定义摘要中省略它们（compaction 本就重建缓存，无额外代价）。

### 4.6 缓存 / 成本守卫

`cache-guard.ts` 职责（务实首版）：

- 追踪上次物理 root，并近似估算切换成本
- continuation 默认保持 root
- 主要在 user 轮评估是否切换；仅当预期收益大于 cache miss 时切换
- 接受厂商 cache TTL 精确计算不完美；粘性路由才是主防线
- 上下文 token 估算：优先取最近 assistant 消息的 `usage`（input + cacheRead + cacheWrite），无则按字符数粗估
- 缓存冷热：按该模型在 branch 上最后一次响应的时间戳 + 模型 `promptCache.short`（缺省保守取 300s）判定；不要硬编码 `PI_CACHE_RETENTION`
- 无定价模型（如 kiro）：不做美元比较，只用 token 规则——上下文 < `cascade.maxContextTokens` 才启用 cascade；user 轮不因「更便宜」而切换 root；usage 无缓存字段时一律视为冷
- 为 Cascade 提供「升级成本是否可接受」判定（见 4.4）
- 纯函数实现，输入为 messages / 定价 / 时间，便于单测

遥测必须包含 sidecar / classifier 花费：每次 `classify()` / `complete()` 后用结果的 `usage` 调用 `pi.appendUsage({ kind: "fusion-judge" | "fusion-critic" | "fusion-classifier", provider, model, usage })`。扩展内调用不会自动记账（自动记账只适用于 codemode）。无 usage 时跳过，不要捏造。

### 4.7 UI / 命令

- 在 `hasUI` 时用 `ctx.ui.setStatus("fusion", ...)` 展示 pattern / root / 节省估算；只在 `turn_end` 与命令执行后刷新，不在每次 `route()` 里刷新；当前模型不是 `fusion/*` 时清空
- `/fusion` 命令：
  - 无参数 / `status` → 显示 pattern、root、缓存/节省摘要
  - `standard|high|max` → `pi.setModel(对应 fusion/<tier> 虚拟模型)`（用户显式选择，见 2.10）；不写 state
  - `stats` → 实际花费 vs 基线估算。实际 = branch 上所有 assistant usage + `fusion-*` usage entry。基线 = 同样的 token（含缓存读/写比例）全部按 `root_heavy` 定价重算。输出须标注「基线为估算」。无定价模型（`cost` 缺失或全 0，如本地代理）单独列出请求数与 token 数，不计入节省比例，并提示「部分模型无定价，节省数据不完整」；订阅制 provider（如 Copilot）的目录价只是换算参考，须注明
  - 数据从 `ctx.sessionManager.getBranch()` 现算，不维护内存累加器
  - `roles` → 按档位列出各角色解析后的实际模型、来源层（内置 / 用户 / 项目）、是否可用（有无凭据）
  - `critique` → 手动触发 Critique（见 4.5）；会话忙时拒绝并提示
  - `reload` → 重载配置并重新注册虚拟模型，输出校验告警
  - 参数自动补全：`status|stats|roles|critique|reload|standard|high|max`
- 工具 `fusion_consult_critics`（M4）：仅当 `ctx.model` 为 `fusion/*` 时有效，否则返回说明；参数用 TypeBox 定义

### 4.8 健康检查 / 降级

- 所选物理模型不在 `getAvailable()` 中 → 同角色列表中的下一候选；角色全部不可用 → 按 5.1 的角色降级；仍无 → 抛出可读错误（列出缺少凭据的角色）。不得回退到配置之外的模型
- `retry`：`failed.message.errorMessage` 类似 overload / rate-limit → 故障转移到同角色候选；context overflow → 换同档位配置中 `contextWindow` 更大的 root 候选；其他 → 保持 `failed` 模型
- `direct`（compaction 等）→ 当前档位 root 候选（含 drafter）中最便宜、可用、且 `contextWindow` 足以容纳当前上下文的模型；不确定时用 `request.previous`。注意：direct 请求无 state，档位仍由 `request.model.id` 得到
- Cascade / Critique / classifier 机制失败或超时 → 降级为 `single`，不要中断用户轮次；所有 sidecar 调用传 abort signal

## 5. 策略即数据与用户指定模型

### 5.1 结构

内置 `config/default-policies.json`、用户级和项目级 `fusion.json` 共用同一 schema（`src/config/schema.ts`，TypeBox）。用户通过 `tiers.<tier>.roles` **按档位手动指定**每个角色的模型：

```jsonc
{
  "version": 1,
  "tiers": {
    "standard": {
      "patterns": ["single", "cascade"],
      "maxEscalation": "root_workhorse",
      "roles": {
        "classifier":     [{ "provider": "<p>", "id": "<id>" }],
        "drafter":        [{ "provider": "<p>", "id": "<id>", "thinkingLevel": "low" }],
        "root_workhorse": [{ "provider": "<p>", "id": "<id>" }],
        "root_heavy":     [],
        "judge":          [{ "provider": "<p>", "id": "<id>" }],
        "critics":        []
      }
    },
    "high": { "...": "同上" },
    "max":  { "...": "同上" }
  },
  "defaults": { "roles": { "...": "未在档位中指定的角色从这里继承" } },
  "cascade":  { "...": "见 5.3" },
  "judge":    { "...": "见 5.3" },
  "critique": { "...": "见 5.3" },
  "classifier": { "timeoutMs": 4000 }
}
```

规则：

- 角色解析顺序：`tiers.<tier>.roles.<role>` → `defaults.roles.<role>` → 角色缺失。
- 每个角色是有序候选列表，取第一个可用的（`getAvailable()` / `getAvailableOfType("classifier")`）。
- `thinkingLevel` 可选；缺省时透传虚拟 thinking level。
- `family` 可选；用于 Critic 异构判定（见 4.5）。
- `classifier` 角色只接受 classifier 类型模型；其余角色只接受聊天模型。类型不符 → 校验告警并忽略该候选。
- 角色缺失时的降级：
  - `classifier` → 启发式
  - `judge` → 先用 classifier 角色答 `bool`；都没有 → 本档位禁用 cascade
  - `drafter` → 禁用 cascade
  - `root_heavy` → 升级目标取 `root_workhorse`
  - `critics` 为空 → 禁用 critique
  - `root_workhorse` → 用 `root_heavy`；二者皆无 → `request.previous`；仍无 → 抛出可读错误，提示配置 `fusion.json`

### 5.2 数据外发边界

- sidecar（classifier / judge / critics）与所有路由目标**只能**来自合并后配置中的模型。代码中不得有「枚举 `getAvailable()` 自动挑选」的回退路径。
- 内置默认也属于配置；它应只含保守示例，并在 README 中提示用户用自己的 `fusion.json` 覆盖。
- 项目级配置可新增模型（属于受信任项目的显式配置）；未受信任时不读。
- `/fusion roles` 必须能让用户看清哪些模型会收到代码。

### 5.3 默认参数（可被配置覆盖）

| 键 | 默认 | 说明 |
|---|---|---|
| `classifier.timeoutMs` | 4000 | 超时走启发式 |
| `cascade.maxContextTokens` | 40000 | 上下文超过此值且重模型缓存热时不启用 cascade |
| `judge.passProbability` | 0.6 | classifier `bool` 通过线 |
| `judge.tools` | `["edit","write"]` | 另加 `bash` 变更型命令 |
| `judge.bashMutatingPatterns` | `rm\s`、`git\s+(push\|reset\|checkout)`、`>\s*\S`、`mv\s`、`sed\s+-i` | 正则字符串列表 |
| `judge.contextLines` | 30 | edit 目标前后各取的行数 |
| `judge.maxFieldBytes` / `maxTotalBytes` | 8192 / 24576 | |
| `judge.timeoutMs` | 8000 | 超时放行 |
| `critique.maxCritics` | 2 | 上限 3 |
| `critique.timeoutMs` | 20000 | 每个 critic |
| `critique.maxInputBytes` | 32768 | |
| `critique.maxFeedbackChars` | 2000 | |
| `cache.defaultTtlSeconds` | 300 | 模型未声明 `promptCache` 时 |

档位默认：

| 档位 | patterns | maxEscalation | 自动 critique |
|---|---|---|---|
| standard | single, cascade | root_workhorse | 关 |
| high | single, cascade, critique | root_heavy | 仅 架构/跨文件/连续 2 次失败 |
| max | single, cascade, critique | root_heavy | 困难意图即开 |

### 5.4 内置默认模型

内置默认按本机 2026 年已验证可用的模型设定：**优先 `aiclient2api-claude-kiro`**（下称 kiro，本地代理 `127.0.0.1:3000`），kiro 无对应模型或不可用时回退 `github-copilot`。`config/fusion.example.json` 与之相同，供用户复制修改。均不可用时按 5.1 降级，并在 `session_start` 用 `notify` 提示「请配置 fusion.json」。

表中 `a → b` 表示候选顺序；`k:` = kiro，`c:` = github-copilot。

| 角色 | standard | high | max |
|---|---|---|---|
| classifier | `model-router/jev-1.13` | 同左 | 同左 |
| drafter | `k:claude-haiku-4-5` → `c:mai-code-2-flash` | `k:claude-haiku-4-5` → `c:claude-haiku-5.5` | `k:claude-sonnet-5-5` → `c:claude-sonnet-5.5` |
| root_workhorse | `k:claude-sonnet-5-5` → `c:claude-haiku-5.5` | `k:claude-sonnet-5-5` → `c:claude-sonnet-5.5` | `k:claude-opus-5-5` → `c:claude-opus-5.5` |
| root_heavy | `k:claude-opus-5-5` → `c:claude-sonnet-5.5` | `k:claude-opus-5-5` → `c:claude-opus-5.5` | `c:claude-fable-5` → `cursor/claude-fable-5-2` → `k:claude-opus-5-5` |
| judge | `k:gpt-5.6-luna` → `c:gpt-6-luna` | 同左 | 同左 |
| critics | — | `k:gpt-5.6-sol`, `c:gemini-4-neon`, `c:gpt-6.1-sol` | `k:gpt-5.6-sol`, `c:gemini-4-argon`, `c:gpt-6.2-sol`, `c:kimi-k3` |

依据与已知限制：

- kiro 实测（最小请求）：`claude-haiku-4-5`、`claude-sonnet-5-5`、`claude-opus-5-5`、`gpt-5.6-luna|sol|terra` 均可调用，延迟约 2–3s。共同限制：`maxTokens` 32K；`claude-haiku-4-5` 窗口 200K（standard/high 虚拟模型的 `contextWindow` 因此为 200K）；目录无 `cost`；带 `cache_control` 连发两次均未返回 `cache_read/creation` 字段，缓存行为不可观测。
- kiro 的 `gpt-5.6-*` 是否真正由 OpenAI 家族模型服务无法从本地确认；按 id 前缀视为 openai 家族。若实为同一后端，异构性以 Copilot 的 gemini 候选保证。
- max 档 `root_heavy` 未优先 kiro：kiro 无 fable，若用 `k:claude-opus-5-5` 则与 `root_workhorse` 同模型，升级失去意义。
- 缓存：kiro 模型未声明 `promptCache`，按 `cache.defaultTtlSeconds` 处理。usage 中无缓存字段时，缓存守卫不得推断「热」，一律按「未知 = 冷」处理。
- 成本：kiro 无定价，其请求按 4.7 单列、不计入节省比例；以 kiro 为主时 `/fusion stats` 主要反映请求数/token 数而非美元。
- classifier：`model-router/jev-1.13` 实测可用（约 0.8s，单次约 $0.00001）；kiro 与 Copilot 均无 classifier 模型；`openai/gpt-6-luna` 的 Decisions 调用经自定义 base URL 返回 401。
- judge 用与 drafter 不同家族（openai）的模型；失败时按 5.1 回退到 classifier。
- 不进入默认：`cursorcli2api`（无 thinking/图像，输出上限 16K，无定价）、`llama-local`（输出上限 8K）、`zai-coding-cn`（订阅制定价不可比）。
- Copilot 实际按 premium request 倍率计费，目录 token 价只用于相对比较。

## 6. 里程碑顺序（GVS workers）

按顺序执行；在 Sticky Single 跑通前，不要跳去做 Critique 打磨。

### M0 — 包脚手架

- `package.json` / `tsconfig.json` / README / gitignore
- 扩展入口可加载且不抛错
- 脚本：`check`（`tsc --noEmit`）、`test`（`vitest run`）

### M1 — 配置 + Sticky Single 虚拟路由

- `src/config/`：schema、分层加载、合并、校验告警；`config/fusion.example.json`
- 角色解析（档位 → defaults → 降级），只用配置内模型
- 注册三个虚拟模型
- `route()` 在 continuation / retry 上保持粘性
- `direct` → 便宜且窗口足够的模型
- router state 可往返；状态未变时返回 `undefined`
- `router/state.ts` 能从假 branch 读取最新 `pi.virtual-model-state`
- 可用性过滤与候选回退
- 用假 registry 做粘性单测；覆盖「不同分支读到各自 state」
- `/fusion standard|high|max`、`/fusion roles`、`/fusion reload`

### M2 — Classifier + 决策表

- 每个 user 轮调用配置的 classifier 做意图分类（记 usage）
- 启发式回退
- `/fusion status` 展示所选 pattern / root

### M3 — Cascade

- 起草 → 裁判 → 升级路径：`tool_call` 拦截 → `turn_end` 隐藏被拒草稿 + 写 `fusion-escalate` → route 升级；文本标记兜底
- 实测确认 4.4 第 10 条的两个时序假设，并把结论写进 README
- cache-guard 的启用判定
- 按需拦截变更工具；同批 tool call 只评一次
- Judge 输入含目标文件局部上下文；写入 usage；失败放行
- 用假 classify / complete 做测试
- `cost-replay.test.ts`：用固定 usage 与定价回放「不升级 / 升级 / 不启用 cascade」三种序列，断言 cache-guard 的启用判定与成本方向一致

### M4 — Critique + 清理

- 三种触发：自动（`agent_before_settle`）、`/fusion critique`、`fusion_consult_critics` 工具
- 伪 diff 输入；Critic 仅来自配置、排除与 root 同模型家族（见 4.5）
- 每轮至多自动注入一次（以 branch 上的 `fusion-critique` entry 为守卫）；`<fusion-critique>` 标记不打乱本轮边界
- 可选 compaction 摘要中省略 Critique
- Critic 失败时回退到 single

### M5 — 遥测 / 文档打磨

- 节省报告诚实（计入 sidecar）
- README：用法 `pi -e . --model fusion/high`（本地目录按 package 发现规则加载）、`fusion.json` 配置指南、数据外发说明、已知限制
- 手动真实成本评测不在本次 GVS 范围内；README 可列出建议的手动评测步骤
- 注明与 `jev/auto` 共存关系（不要盲目叠用）

## 7. 验收预期

验收检查：

1. package manifest 检查（`pi.extensions`、`pi-package` keyword、`files` 等）
2. `npm run check`
3. `npm test`
4. 扩展契约冒烟检查（必需文件 + `src/` 中仅命令文件可调用 `pi.setModel` + Cascade judge + `src/` 中存在 `appendUsage` + 不得使用 `pi-ai` 裸 `complete`/`stream`）

Reviewer 还须审 **目标本身**，不能只看 checks 变绿：

- 虚拟模型存在，且通过 `route()` 路由
- Cascade 是省钱的「起草→裁判→升级」设计，且有 cache-guard 启用判定
- 阶段状态只经 `route()` 写入，无模块级 phase 变量
- Critique 不经 `context` 钩子注入
- sidecar 用量记账存在
- 策略数据驱动，并带回退
- sidecar 与路由目标只来自配置，无「自动挑选可用模型」的路径
- 被拒草稿在重模型首次请求前隐藏（或 README 已记录限制）

## 8. 给 workers 的实现说明

- 模块保持小而清晰；Pi import 放在扩展边界。
- router / workflows 优先依赖注入，便于测试。
- 不要在 worker 中嵌套启动 `/gvs`，也不要加载会递归触发工作流的扩展。
- 优先阅读本地已安装 `pi-coding-agent` 文档，不要信网上不实 API。
- 冲突时以本 SPEC 为准。
