# @dsh-cc/bundle-web

[English](README.md) | 中文

面向 DeepSeek Harness **`web`** profile 的单个包：完整的 dsh-cc Claude Code
体验——设置级联、权限引擎、CC 工具注册表、会话标题、定时任务、可选的 SQLite
会话存储与 Tavily 搜索——不需要 TUI 启动器。

## 快速开始

> **升级到 harness 0.4.0-alpha.1？** 请先阅读[版本化迁移指南](https://github.com/dsh-cc/dsh-cc/blob/15d1f1c68cb41179463dd8ccbafe72e4daad3397/docs/upgrade-guide/v0.4.0-alpha.1/dsh-cc-migration/guide.md)并备份 `$DSH_HOME`，然后再安装或启动。直接 `dsh plugin add` 可能选中稳定版 `latest`——请安装精确版本。

```sh
npm install -g @deepseek-ai/dsh@0.4.0-alpha.1
dsh plugin --profile web add --save-exact @dsh-cc/bundle-web@0.9.8-alpha.2
dsh web
```

## 环境要求

- dsh `>= 0.4.0-alpha.1`。
- 不需要 `@dsh-cc/cli`：启动器仅服务于 TUI，`web` profile 安装这一个包即可。

## 提供内容

- 设置级联——五级 `settings.json` 优先级链取代内置设置提供者。
- 权限引擎——allow/deny/ask 规则，外加 `/permissions` 命令与 CC 权限模式。
- CC 工具注册表——以 `@dsh-cc/tools` 取代内置 agent 工具行。
- 会话标题——CC 版会话标题提供者取代内置标题行。
- 定时任务——host-plane 的 schedule 服务及其工具。
- 可选 SQLite 会话存储——设置 `DSH_CC_SESSION_STORE=sqlite`。
- Tavily 网络搜索——`@dsh-cc/web-search-tavily`，密钥取自 `TAVILY_API_KEY`。
- CC 插件层（user 作用域）——已安装且已启用的用户插件挂载其技能（如 `dsh-cc-mode`）、斜杠命令（自动跳过浏览器端保留的裸命令名）与设置命名空间（易失、只读的 overlay）。hooks、子代理、MCP 服务器、规则与 `/plugin` 管理在 web 泳道上保持关闭；发现只读取用户目录，绝不读取启动目录。

## 从两个包迁移

请先阅读[版本化迁移指南](https://github.com/dsh-cc/dsh-cc/blob/15d1f1c68cb41179463dd8ccbafe72e4daad3397/docs/upgrade-guide/v0.4.0-alpha.1/dsh-cc-migration/guide.md)并做好备份。已有的 `web` profile 由 `@dsh-cc/bundle-permissions` 与 `@dsh-cc/bundle-shell` 搭建，应先退出 `dsh web`，移除这两个包，再按精确版本添加本包：

```sh
dsh plugin --profile web remove @dsh-cc/bundle-permissions @dsh-cc/bundle-shell
dsh plugin --profile web add --save-exact @dsh-cc/bundle-web@0.9.8-alpha.2
dsh web
```
