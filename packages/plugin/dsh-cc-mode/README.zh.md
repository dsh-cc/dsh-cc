# @dsh-cc/plugin-dsh-cc-mode

[English](README.md) | 中文

官方 dsh-cc 插件，提供 dsh-cc 工作模式，通过 `/dsh-cc-mode` 口令激活：
计划优先、三席评审、证据纪律，以及按 playbook 路由的工作方式。

## 组件

| 组件 | 用途 |
| --- | --- |
| `dsh-cc-mode` skill | 模式载荷：计划优先、三席评审、证据纪律和 playbook 路由。 |
| `worker.md` | 普通 spawn 子 agent 的契约，工作前必读。 |
| 8 个 playbook | `investigation`、`bug-fix`、`feature`、`refactoring`、`design-doc`、`ship-pr`、`long-run`、`pause-safely`。 |

## 安装

使用支持插件安装命令的客户端。

```text
/plugin marketplace add dsh-cc/dsh-cc
/plugin install dsh-cc-mode@dsh-cc
```

在消息中输入 `/dsh-cc-mode` 即可激活该模式。

## 更新

先更新插件市场，再更新已安装的插件缓存。

```text
/plugin marketplace update dsh-cc
/plugin update dsh-cc-mode@dsh-cc
```

更新后请重启 dsh。仅更新插件市场不会更新已安装的插件。

## 模式改变了什么

**自主性边界。** 可逆工作和本地验证无需询问即可继续。不可逆操作 —— 强推到共享分支、
部署或发布、回滚任务分支提交无法恢复的破坏，以及向会话之外的人或渠道发送消息 ——
从不委派；只有顶层处于模式中的 agent 可以执行，且必须在执行时由操作者确认具体操作。

**持久化边界。** 没有持久化的模式标志。模式状态是对话上下文（skill 正文）、
todo 列表，以及长时间运行时的一个 goal 目标。模式正文能否在上下文压缩后存活
未作规定；用户通过重新输入 `/dsh-cc-mode` 重建该模式。

**项目规则。** 模式遵从项目自身的 AGENTS.md 和 orchestration skill；
它的两条安全底线优先于它们 —— 计划优先门禁和不可逆操作返回规则。

**长时运行限制（v1）。** 某一轮如果修改了操作者既有的未跟踪文件，
会保留其字节并报告，而不是提交。
