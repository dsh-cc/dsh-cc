# moa — 分层级联路由

`@dsh-cc/moa` 将主会话轮次路由到四个 lane 别名（`sketch` / `draft` /
`blueprint` / `masterplan`）：每个用户轮次由 System One 决策调用分类到
足够胜任的最便宜档位；可选的验收 judge 在拒绝时升级到上一档。
**默认关闭** —— `moa.enabled: false` 时不挂载任何监听、零开销。
子代理 / fork 永远不被覆盖。

## 配置（`moa` 命名空间）

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `false` | 在主代理上启用分层路由 |
| `acceptance.enabled` | `false` | 运行验收 judge 并对拒绝采取行动 |
| `acceptance.shadow` | `false` | 运行 judge，仅记录结论 |
| `acceptance.tau` | `0.7` | `P(acceptable) < tau` 时拒绝 |
| `max-escalations` | `1` | 每条消息的升级上限（读取时钳制为 3） |
| `judge-route` | 别名 `gauge` | 别名或 `{provider, model, protocol}`；未设置时用 `gauge` 通道别名（须解析为 System One 路由，否则 moa 保持未启用） |
| `classify-budget-tokens` | `4000` | 分类输入预算 |
| `call-budget-ms` | `8000` | 每条消息的级联截止时间 |
| `context-routing.mode` | `off` | off/shadow/active —— 上下文感知分类 v2（见下） |
| `context-routing.timeout-ms` | `1500` | 单次决策超时毫秒数（读取时钳制 100..8000） |
| `context-routing.max-input-tokens` | `4000` | 路由状态 + 问题的预算（读取时钳制 512..16000） |
| `context-routing.max-under-tier-probability` | `0.10` | 所选档位之上的概率质量上限（0..0.5） |
| `context-routing.min-top-probability` | `0.60` | 最高概率低于此值时回落到实际选择（0.25..1） |

## 上下文路由 v2

`context-routing`（可选，默认 `off`）把对四档答案取 argmax 的做法，替换为
上下文感知的分类加尾部风险档位策略：分类器看到该轮的有界历史切片（当前
请求、最近三条用户请求、最近一次助手回答与工具名 —— 绝不含参数、路径或
结果），应用的档位是「其之上的概率质量不超过 `max-under-tier-probability`」
的最便宜档位。`shadow` 与旧分类器并行：模型仍由旧结果决定，因此 shadow 明确
接受双份分类调用的开销；`active` 完全取代旧分类器。两者都要求
`moa.enabled: true` 且武装成功，显式 `/model` 依然优先。升级重试路径与
子代理 / fork 会话永不分类。启用 `active` 前必须先通过离线评估闸门
（`moa/eval/context-routing.json`，120 条盲标用例）；把
`context-routing.mode` 设回 `off` 即完成全部回滚。

## 启用阶梯

启用时 moa 通过 `ccModelRoutes` 解析四个 lane 别名（`resolveTiers`，
`src/tiers.ts:50`）。任一 lane 不能解析为具体的 provider 和 model 时拒绝启用。
解析后的阶梯必须由「连续段」构成且至少含两条不同路由：同一路由只能紧邻重复
（`[A,A,B,C]` 可启用），在另一路由之后再次出现（`[A,B,A,C]`）会因升级会向下
跳而拒绝，全部相同的阶梯同样拒绝。升级沿启用时拍下的阶梯快照移到下一个不同档位。

## 如实的模型记账

当 moa 在 boot 选择上覆盖某个档位时，以下两处原本会谎报实际服务的模型：

- **过滤幻影通知。** 覆盖生效时，harness 几乎每一步都会重发
  `[model changed: …]` 通知，声称会话将继续使用一个覆盖层并不会
  服务的模型。共置的 sanitizer（`@dsh-cc/moa/sanitizer`，在 TUI driver
  与 ACP model control 中紧跟 harness 的 `installModelSelection` 注册）
  会精确丢弃这些行：仅当覆盖在 boot 选择上激活时。其余一切状态 ——
  moa 关闭、已解除武装、校验失败、或根本没有 moa —— 通知原样透传。
- **覆盖期间 `/model` 依然生效（逃生舱）。** 会话中途 `/model`
  切换离开 boot 选择会在下一轮分类之前解除 moa 的武装：线路按你的
  选择服务、不再发出状态行；切回 boot 选择后从下一轮重新武装。
  此前该切换在覆盖期间会被静默忽略。
- **系统提示声明实际模型。** 只要覆盖生效，moa 的 assemble 监听器会把
  系统提示的 `provider`/`model` 变量改写为解析后的档位对（绝不写 effort
  字段）；任何 fail-open 路径（分类失败/超时、偏离 boot 选择、已禁用）
  都保留 harness 自己的选择变量 —— 提示与线路始终一致。
- **状态栏显示实际配对。** 覆盖生效时，状态栏渲染
  `<模型 id> ◂ <档位别名>`（例如 `<模型 id> ◂ sketch`），
  而非裸档位别名 —— 内置底栏与自定义命令负载（`moa: {tier, model}`）
  皆如此。真实切换离开时清空该段；无覆盖时显示普通选择。
- **状态栏显示未武装的原因。** `moa.enabled: true` 但武装被拒（路由不可用、
  档位阶梯退化、judge 路由窗口校验失败）时，状态栏渲染
  `moa:unarmed — <原因>`，自定义命令负载携带 `moa: {unarmed}` ——
  配置问题因此可见，而非只藏在警告行里。武装成功（或收到已路由通知）即清空。
  `moa disabled`（默认关闭人群）不渲染任何内容。

## Provider 形态（`moa` 路由）

moa 也可以作为 LLM provider 被选择。第二个预设行（`@dsh-cc/moa/provider`）
注册 `moa` provider id，并只声明一个模型（`moa (tiered routing)`），因此每条
lane 的模型选择器都能选中该路由 `{provider: 'moa', model: 'moa'}` —— 包括从不
调用准入接缝的 lane。选中该路由后，会话切换为 provider 形态：适配器在认领
（claim）时对主会话轮次分类，把请求转发到解析出的档位路由，照常执行
judge/升级配置，并在外层盖上路由标记（`{provider: 'moa', model: 'moa'}`），
而物理请求携带档位自己的 provider 与 model。选中该路由会解除准入模式的
路由；准入路由也不会分类 provider 形态的会话：`moa.enabled` 只管准入模式，
`moa.acceptance.*` 在两种模式下都管 judge。继承了 moa 路由的子代理会话
仍会被分类并服务，但 judge 与升级对它永不生效。
进程级所有权槽守护 `moa` id：最先挂载的预设树注册并占有它；属主卸载后，
存活树重新选举自己的适配器；若该 id 已被外来副本占用，挂载会大声失败。

| 键 | 默认 | 含义 |
|---|---|---|
| `provider.fallback-tier` | `blueprint` | 没有可用分类时服务的档位，也是拒绝时的兜底（`sketch` / `draft` / `blueprint` / `masterplan`，越界值告警一次后钳制） |

provider 形态的分类复用 `classify-budget-tokens` 与 `call-budget-ms`（同一套
预算族、同一套钳制约定）。携带的 reasoning effort 若不在解析出的档位声明
范围内，会在转发边界被移除；实际生效的 effort 记录在每条 serve 行里。
内层 `replayState` 在外层 finish 块之前被剥掉，因此 moa 路由的历史不携带
回放状态。

**purpose 键。** 每次内层转发都带 `purpose: 'moa-forward'`。按物理流计数的
消费方跳过该 purpose，因此一次物理请求只在最外层请求上计一次。

**台账（`routing.jsonl`）。** provider 形态的行相对于准入行是增量的：

- `type: 'route'`：`sessionId`（字符串；无会话调用为 `null`）、
  `via: 'provider'`（旧行/准入行不带）、`servedTier`、`servedProvider`、
  `servedModel`、`effectiveEffort`、`cache`（`claim` | `floor`）、
  `originTurnId`、`bindOk`，以及可选的 `fallbackReason`（`classify-failed` |
  `classify-timeout` | `unarmed` | `tier-unresolvable` | `no-claim`）、
  `failure`（拒绝行，例如 `MOA_FLOOR_UNRESTORABLE`）与 `scope: 'child'`。
  拒绝行不服务任何请求，也不带 `served*` 字段。
- `type: 'serve'`：每次转发一条 —— `sessionId`、`turnId`、`tier`、
  `provider`、`model`、可选的 `effectiveEffort`、`bindOk`、`reason`
  （未绑定、回落或 `auxiliary`）、`cache`、`originSeq`、`scope`。
- 状态行（排队的 `kind:'moa'` 通知）携带发布标记
  `{via: 'provider', tier?, model?, originTurnId}`：只有标记与格式正确的
  数值 `originTurnId` 同时存在，该行才能充当发布权威；准入模式的通知永不
  携带该标记；读取用户选择的读者会跳过 `via:'provider'` 行。

带 provider 标记的会话即使没有准入覆盖，也会激活状态栏通道。状态行在下一个
pre-step 拼接点落地，或随该轮过期 —— 若该轮在下一个 pre-step 之前就结束，
则不显示状态行。
