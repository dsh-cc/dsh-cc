# @dsh-cc/llm-config-migration

[English](README.md) | 中文

一次性迁移，把 `~/.dsh/settings.json` 从模型配置源的位置上退役：插件在启动时把遗留的 `llm-pi-ai` 与 `agent-default-model` 用户段，经由 [`@dsh-cc/settings/entry-config`](../settings) 的迁移入口（串行链内的三态规则、逐 provider 行、默认模型的 pair 单元 + effort 行契约）拷入 profile patch 的 entry config。设计文档：`docs/plans/2026-12-16-unify-model-config-source.md`（r9 三席 GO）。

## 工作原理

- 纯 cordis 插件（无 Service、无 isolate realm），常驻挂载于 cc preset，因此每个 profile 组合——含 headless——都会运行。触发点为 `ctx.inject(['settings', 'configEditor'])`（两服务齐备后延迟触发），带进程内单飞守卫；共享 preset 被 cc/vwa 双重包含时在同一守卫下无害。
- **完成前先就绪**：只有当编辑器在场、两个命名空间都由本 pass 自己的注册步骤注册（容忍「已被注册」）、且每个命名空间的读取返回终态读结果（well-formed / 显式缺失 / malformed）时，pass 才写 marker。未注册或不可读的命名空间下次启动重试；空读取永远不会被冻结成成功。
- **逐行持久 marker**（`<patchPath>.llm-config-migration.json`）：按命名空间记录每一行的终态结果（provider 行；默认模型的 pair 行与 effort 行）。终态行永不重评——迁移后的删除保持删除；非终态行下次启动重试；marker 写失败幂等重跑（sans-models 深比较 ⇒ copied、不重写）；损坏的 marker 视同缺失。
- **malformed 是带诊断的终态**：畸形段不阻塞另一命名空间、其行绝不拷入（不向受信文件洗数据）、前三次启动各告警一次，且**自愈**——后续读取变为 well-formed 时重新评估该命名空间。恢复方式：修复或删除该段，或删除 marker 文件。
- **源读取面**：仅 user 层（`readUserSection` 语义）。flag/policy 提供的行被有意不迁移（设计的 flag/policy 处置；见计划文档的 changelog 披露）。

## 退役

统一切换发布后迁移至少保留两个发布周期；移除以直升级测试（迁移前的 settings 状态 → 候选移除版本 → 车道从 patch 解析）为门。marker 写入后，稳态启动成本为一次命名空间注册、一次用户段读取、一次 marker 读取。
