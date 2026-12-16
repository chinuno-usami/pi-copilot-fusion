# pi-copilot-fusion 改进计划（GVS 执行用）

目标：让已有的配置真正生效，让路由能在轮内响应验证失败，补齐 Judge/Critique 的质量门槛和决策遥测。不推翻现有架构。

## 不变量（所有任务都必须保持）

- 物理路由只经 `registerVirtualModel` 的 `route()`+state；运行时禁止 `pi.setModel`（仅 `src/ui/commands.ts` 例外）。
- 阶段状态只由 `route()` 写入；其他钩子只从 branch / custom entry 读取。
- Critique 反馈只经 `agent_before_settle` + `custom_message` 注入，每轮一次，不用 `context` 钩子。
- 新增遥测/记账只用 `appendEntry`/`appendUsage`，不进 LLM 上下文，不改写已有消息（保护 Prompt Cache）。
- sidecar 只用 `ctx.modelRegistry`，只用配置内模型。
- 新配置项必须同时进 `FusionConfigSchema`、`FusionConfigPartialSchema`、`config/default-policies.json`，并在 `src/`（`src/config/` 之外）被读取。
- 每个任务 Fn 至少有一个 vitest 用例，标题含 `[Fn]`（如 `it("[F4] escalates after 2 failed test runs", …)`）。

## P0：接线与正确性

F1 测试隔离
- 所有调用 `loadFusionConfig` 的测试显式传临时 `agentDir`；任何测试不得读取真实 `~/.pi/agent`。
- 验收：在 `PI_CODING_AGENT_DIR` 指向 `scripts/gvs/fixtures/hostile-agent`（含干扰 `fusion.json`）时 `npm test` 仍全绿。

F2 接线 `autoCritique`
- `critique.onBeforeSettle` 增加第二触发器：pattern 不是 critique 时，若 tier 的 `autoCritique.enabled` 且（本轮 intent ∈ `intents` 或连续失败轮数 ≥ `onConsecutiveFailures`）并且本轮有成功的 edit/write，则允许注入。
- 本轮已 escalate 的不再自动 critique（与 F4/F13 预算互斥）。
- intent 从 branch 上 route() 写入的 state / F11 决策记录中读取，不在钩子里重新分类。

F3 `verifiable` 与 `allowEscalation` 生效
- 默认决策表为每个 tier 的 `edit` 增加 `verifiable:false → single`（或 standard 下 single），`verifiable:true → cascade`；其余保持通配行。
- `allowEscalation:false` 时被拒草稿只能回到 `root_workhorse`，不得升到 `root_heavy`；且受 tier `maxEscalation` 封顶。
- 修 `heuristicIntent`：`verifiable` 不再因“上一轮用过 bash”恒真，改为“上一轮运行过匹配 VERIFY_RE 的 bash 命令”或用户文本命中；ARCH/MULTI 关键词优先于单独的 `fix`。

F4 轮内验证失败升级
- 在 `cascade.onTurnEnd`（`turn_end` 每个内循环回合触发）中识别“验证类 bash 失败”：命令匹配 VERIFY_RE 且 `isError`。
- 同一 turnKey 内累计达 `escalation.onVerifyFailures`（默认 2）且当前处于 drafter 阶段时，写入 `fusion-escalate` 记录；复用已有 `detectEscalation` 路径升到 heavy。
- 每用户轮最多升级 `escalation.maxPerTurn`（默认 1）次；非验证类 bash 失败（grep 无匹配等）不计数。

F5 retry 与熔断
- `reason==="retry"`：同模型最多重试 `retry.sameModelAttempts`（默认 1）次；超过或错误为非瞬时（鉴权、模型不存在）时切同角色下一个可用候选。
- 会话内熔断：候选连续失败达阈值后冷却 `retry.cooldownMs`；`resolveRole` 跳过冷却中的候选；`/fusion roles` 显示冷却原因。
- 熔断状态从 branch 记录推导，不引入模块级可变全局（或在 `session_start` 重置）。

F6 root 切换收益
- 向 `shouldSwitchRoot` 传入 `projectedGainUsd` 估算（价差 × 估计剩余 token，按 intent 调整）。
- `cache.forceSwitchIntents`（默认 `["debug","architecture"]`）中的 intent 在需要从 workhorse 升 heavy 时绕过收益比较，reason 中注明。

## P1：质量门槛

F7 思考档位
- sidecar（judge/critic/classifier）把候选 `thinkingLevel` 透传给 registry 调用；先核对 pi-ai 的 options 类型（`reasoning` 字段），不支持时在 `/fusion roles` 标注“thinking 忽略”。
- 主路由可选 `thinking.byIntent` 映射，默认关闭；开启时档位变化与换 root 一样经 cache-guard（缓存热则保持）。

F8 Judge 失败策略与 bash 模式
- `judge.failMode`：`{ "mutatingBash": "closed", "edit": "open" }`。mutating bash 在 judge 超时/异常时拦截并按 reject 处理。
- 修 `bashMutatingPatterns`：`>\s*\S` 不得匹配 `2>&1`；补充 `git commit|push|reset|checkout|clean`、`npm publish`、`curl|wget … | sh`、`chmod`、`chown`、`kill`。
- Judge 输入追加本轮最近一次验证类 bash 的结果摘要（截断）。

F9 Critique 注入门槛
- critic 输出每条问题带严重度（`[high]`/`[med]`/`[low]`）和可选 `file:line`。
- 仅注入严重度 ≥ `critique.minSeverity`（默认 `med`）或带定位的问题；每条标注来源 critic 模型。
- bash 修改过的文件（mutating bash 涉及的路径）也纳入 pseudo-diff 来源说明（至少列出文件名）。

F10 分类器上下文
- 分类输入包含最近 `classifier.contextUserMessages`（默认 3）条用户消息（总长截断）+ 本轮已改文件数 + 最近失败信号。
- 低置信（分类器概率 < 0.5 或启发式与上一轮冲突且信号弱）时保持上一轮 intent。

## P2：遥测、成本、配置

F11 决策遥测
- 每用户轮 `appendEntry("fusion-decision", …)`：intent、verifiable、pattern、root/drafter 模型、contextTokens、cacheHot、是否 escalate、是否 critique、classifier 耗时。
- `/fusion stats` 新增：各 pattern 占比、escalate 率、critique 注入率、cacheRead/(input+cacheRead) 命中率、每 pattern 平均成本；基线同时给出 vs heavy 与 vs workhorse。

F12 虚拟上限与 compaction
- `computeVirtualLimits` 只取 `root_workhorse`/`root_heavy`。
- `reason==="direct"` 使用 `cascade.compactionRole`（默认 `root_workhorse`）。

F13 配置校验与示例
- `/fusion reload` 与加载时输出 warnings：缺失的 tier×intent 组合、不可达行、重复候选、critic 与 root 同 provider 家族。
- `config/fusion.example.json` 改为最小覆盖层（只含 `version` 与 `tiers.*.roles` / `defaults.roles`），并有测试断言其与默认合并后可加载。为此 `FusionConfigPartialSchema` 的 tier 需改为 `Type.Partial(TierConfigSchema)`，合并逻辑按字段覆盖。
- 可选：`budget.maxSidecarCostPerTurnUsd`，超出则本轮跳过 critique。

F14 sidecar 输入安全
- Judge/Critic 提示中把文件内容、diff、工具参数包进 `<untrusted>` 定界块，system 声明块内文本是数据不是指令。
- 对常见 secret 模式（`AKIA…`、`-----BEGIN … PRIVATE KEY-----`、`sk-…`、`ghp_…`、`xox[bp]-…`）脱敏；`.env*`、`*.pem`、`id_rsa*` 文件内容不发送，仅发送文件名。

## 验收

`.pi/gvs.json` 中全部 checks 通过，且 reviewer 确认每个 Fn 的行为由对应 `[Fn]` 用例覆盖（不是只做字符串存在）。
