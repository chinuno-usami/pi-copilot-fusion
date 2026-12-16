# pi-copilot-fusion

Pi 扩展包：注册 `fusion/standard`、`fusion/high`、`fusion/max` 三个虚拟模型，按意图在 Single / Cascade / Critique 间路由，保护主会话 Prompt Cache，并提供诚实的 sidecar 成本遥测。

完整行为与约束见 [SPEC.md](./SPEC.md)。

## 快速开始

```bash
# 在本仓库目录开发 / 试用
pi -e . --model fusion/high
```

或在 Pi agent 设置中加入包路径：

```json
{
  "packages": ["./path/to/pi-copilot-fusion"]
}
```

本地目录按 Pi 的 package 发现规则加载（`package.json` → `keywords: ["pi-package"]` + `pi.extensions`）。

## 开发

```bash
npm install
npm run check   # tsc --noEmit
npm test        # vitest run
```

要求 Node.js >= 22、pi >= 1.8（依赖 `registerVirtualModel` 与 `agent_before_settle`）。宿主包按 pi packages 规范以 `"*"` 声明为 peerDependencies，不打包。

## 配置（fusion.json）

分层合并（后者覆盖前者；**角色列表整表替换**，不做数组合并）：

1. 内置 `config/default-policies.json`
2. 用户级 `~/.pi/agent/fusion.json`
3. 项目级 `<cwd>/.pi/fusion.json`（仅当项目已信任）

示例见 `config/fusion.example.json`（最小覆盖层：仅 `version` 与 `tiers.*.roles` / `defaults.roles`；tier 已支持按字段部分覆盖，只写 `roles` 也能加载）。按档位手动指定角色模型：

```jsonc
{
  "version": 1,
  "tiers": {
    "high": {
      "patterns": ["single", "cascade", "critique"],
      "maxEscalation": "root_heavy",
      "roles": {
        "drafter": [{ "provider": "github-copilot", "id": "claude-haiku-5.5" }],
        "root_workhorse": [{ "provider": "github-copilot", "id": "claude-sonnet-5.5" }],
        "root_heavy": [{ "provider": "github-copilot", "id": "claude-opus-5.5" }],
        "judge": [{ "provider": "github-copilot", "id": "gpt-6-luna" }],
        "critics": [{ "provider": "github-copilot", "id": "gemini-4-neon" }]
      }
    }
  }
}
```

重载：`/fusion reload`（会重新注册虚拟模型 limits + route 闭包，并输出配置校验 warnings：缺失的 tier×intent、不可达 decision 行（exact 优先于通配、与顺序无关）、重复候选、critic 与 root 同家族）。

关键默认（`config/default-policies.json`，均可在 `fusion.json` 覆盖）：`classifier.contextUserMessages`（分类携带最近用户消息）、`judge.failMode`（判官不可用时 mutating bash 拦截/edit 放行）、`escalation.onVerifyFailures/maxPerTurn`（轮内验证失败升级）、`retry.sameModelAttempts/cooldownMs`（同模型重试；候选连续失败才冷却、成功即重置，普通轮解析与 `/fusion roles` 都跳过冷却候选，context overflow 直接换更大窗口的 root）、`cache.forceSwitchIntents`（debug/architecture 强制升 heavy，但不越过档位 `maxEscalation`）、`critique.minSeverity`（注入严重度门槛）、`cascade.compactionRole`（direct/compaction 角色）、`thinking.byIntent`（主路由档位映射，默认关）、`budget.maxSidecarCostPerTurnUsd`（sidecar 轮预算，0=不限）。

### 数据外发

- Sidecar（classifier / Judge / Critic）与所有路由目标**只能**调用合并配置中出现的模型。
- 不会自动发现、不会跨配置回退到其他厂商。
- 请用自己的 `fusion.json` 覆盖内置示例池，避免把请求打到你未授权的 provider。
- Judge/Critic 输入中文件内容与 diff 包进 `<untrusted>` 块（块内 `<` `>` 转义为 `&lt;` `&gt;`，按转义后字节预算截断且始终闭合）并脱敏常见 secret（`sk-`、`AKIA…`、`gh[pousr]_`/`github_pat_`、`AIza…`、JWT、`xox[bp]-`、私钥块）；`.env*`、`*.pem`/`*.key`/`*.p12`、`id_{rsa,dsa,ecdsa,ed25519}*`、`.npmrc`/`.netrc`/`.pypirc`/`.git-credentials`/`credentials(.json)` 只发文件名。
- Cascade 批次中因 `judge.maxTotalBytes` 放不下的 mutating bash 不会未审执行：整批拒绝并升级。

## `/fusion` 命令

| 参数 | 作用 |
|------|------|
| （空）/ `status` | pattern / root / 节省摘要；刷新 footer |
| `stats` | 实际花费 vs `root_heavy` 与 `root_workhorse` 双基线（含 fusion-* sidecar）；pattern 占比、escalate（按轮去重）/critique 率（均 ≤100%）、cache 命中率、每 pattern 平均成本；无定价模型单列 |
| `standard` \| `high` \| `max` | `pi.setModel(fusion/<tier>)`（**唯一**允许的 setModel 路径） |
| `roles` | 各角色解析结果、来源层、是否可用 |
| `critique` | 手动触发 Critique（会话忙时拒绝） |
| `reload` | 重载配置并重新注册虚拟模型 |

参数自动补全：`status|stats|roles|critique|reload|standard|high|max`。

工具：`fusion_consult_critics`（仅当前模型为 `fusion/*` 时有效）。

## 模式摘要

- **Single**：粘性 root，无 sidecar 裁判。
- **Cascade**：drafter 起草 → tool_call Judge → 拒绝则 turn_end 隐藏草稿并 escalate 到 `root_heavy`；轮内验证类 bash 累计失败达阈值时，同一 `turn_end` 只写 `fusion-escalate` 记录触发升级（不隐藏消息）。
- **Critique**：异构 critic；经 `agent_before_settle` 以 `custom_message`（`fusion-critique`）单次注入；**不用** context 钩子，避免污染主会话 Prompt Cache。非 critique pattern 时也可按档位 `autoCritique`（intent 命中或连续失败）自动触发；仅注入严重度达标或带 `file:line` 的问题，并标注来源 critic 模型。compaction 时这些反馈不进入摘要（`session_before_compact` 原地剔除，保留区不动）。

物理路由只经 `registerVirtualModel.route()+state`；阶段状态只由 `route()` 写入，其他钩子从 branch 读 `pi.virtual-model-state`。

## 与 `jev/auto` 等路由扩展共存

- Fusion 自己做意图分类与档位内路由；再叠 `jev/auto` / 其他「自动选模」扩展容易双重路由、状态不一致。
- 建议：需要 Fusion 时直接选 `fusion/<tier>`，不要同时启用会改写同一会话物理模型的自动路由。
- 若必须并存：确保另一扩展**不会**在 Fusion 会话里调用 `setModel` 抢路由；Fusion 仅允许用户通过 `/fusion <tier>` 切换虚拟模型。

## 遥测（`/fusion stats`）

- **现算**：从 `sessionManager.getBranch()` 读取，不维护内存累加器。
- **实际** = assistant 消息 usage + `fusion-classifier` / `fusion-judge` / `fusion-critic` usage entry。
- **基线** = 同样 token（含 cache 读写比例）按当前档位已解析的 `root_heavy` 与 `root_workhorse` 目录价重算（双基线）；输出标注「基线为估算」。
- **决策遥测**：`route()` 每用户轮以 `appendEntry("fusion-decision", …)` 写 intent/verifiable/pattern/模型/contextTokens/cacheHot/耗时（不进上下文）；retry 失败写 `fusion-retry` 记录供冷却与 roles 标注。`/fusion stats` 从 branch 现算 pattern 占比、escalate 率、critique 注入率、cacheRead/(input+cacheRead) 命中率与每 pattern 平均成本。
- **无定价**（`cost` 缺失或全 0，如部分 kiro / 本地代理）：单列请求数与 token，**不计入**节省比例，并提示数据不完整。
- **订阅制**（如 `github-copilot`）目录价只是换算参考，须与账单区分。

## 已知限制

### Cascade `turn_end` → `route` 时序（已核实）

对照本地 `@earendil-works/pi-coding-agent`（`AgentSession._dispatchTurnEndBoundary`）：

1. `route()` 内 `ctx.sessionManager.getBranch()` 可用。
2. `turn_end` 返回的 boundary entries 在下一次 `route()` 之前已写入 branch。

主路径依赖 `fusion-escalate` custom entry；若宿主改变 boundary 提交顺序，仍有 messages 中 `[fusion:rejected]` 兜底。禁止用 context 钩子隐藏被拒草稿。轮内验证失败升级（F4）同样在 `turn_end` 写 `fusion-escalate`，计数=本轮 branch 已落盘的验证失败 + 本次 event 的失败。

### 其他

- cache-guard 对厂商 cache TTL 的估算是近似的；粘性路由仍是主防线。
- 无定价模型不做美元比较，只按 token / 冷热规则启用 cascade。
- Critique：失败 / 超时 / `NO_ISSUES` 不注入、不中断用户轮；每轮自动至多一次。
- Compaction 省略 critique：宿主 `SessionBeforeCompactResult` 无 `customInstructions` 字段，暂未接 hook（保留 `critiqueCompactInstructions()` 供后续）。
- Status footer 只在 `turn_end`、`model_select` 与 `/fusion` 命令后刷新，不在每次 `route()` 刷新。

## 建议的手动评测（不在 GVS 自动化范围内）

1. 配置真实凭据与 `fusion.json`，`pi -e . --model fusion/high`。
2. 简单改写任务：确认走 cascade draft 且未升级时 `/fusion stats` 低于纯 `root_heavy` 基线。
3. 故意让 Judge 拒绝：确认被拒草稿隐藏后 escalate，stats 计入 judge sidecar。
4. 触发 `/fusion critique` 与自动 settle：确认 custom_message 注入一次且主会话无 context 钩子污染。
5. 切到非 `fusion/*` 模型：footer 清空。
