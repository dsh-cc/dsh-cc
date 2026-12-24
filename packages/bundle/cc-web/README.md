# @dsh-cc/bundle-web

English | [中文](README.zh.md)

Single package for a DeepSeek Harness **`web`** profile: the full dsh-cc Claude Code
experience — settings cascade, permission engine, CC tools registry, session
titles, schedule, optional SQLite session store, Tavily search — without the TUI launcher.

## Quick start

```sh
npm install -g @deepseek-ai/dsh
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```

## Requirements

- dsh `>= 0.3.0-alpha.1`.
- `@dsh-cc/cli` is not needed: the launcher is TUI-only, and the `web` profile installs this one package.

## What it provides

- Settings cascade — the five-level `settings.json` precedence chain replaces the stock settings provider.
- Permission engine — allow/deny/ask rules plus the `/permissions` command and CC permission modes.
- CC tools registry — `@dsh-cc/tools` replaces the stock agent tool rows.
- Session titles — the CC session-title provider replaces the stock title row.
- Schedule — the host-plane schedule service and its tools.
- Optional SQLite session store — set `DSH_CC_SESSION_STORE=sqlite`.
- Tavily web search — `@dsh-cc/web-search-tavily`, key from `TAVILY_API_KEY`.
- CC plugin layer, user scope — installed∩enabled user plugins mount their skills (e.g. `dsh-cc-mode`), slash commands (dropping bare names reserved by the browser client), and settings namespaces (volatile, read-only overlays). Hooks, subagents, MCP servers, rules, and `/plugin` management stay off on the web lane; discovery reads the user homes only, never the launch directory.

## Migrating from two packages

Existing `web` profiles built on `@dsh-cc/bundle-permissions` and `@dsh-cc/bundle-shell` should quit `dsh web`, remove both, then add this one:

```sh
dsh plugin --profile web remove @dsh-cc/bundle-permissions @dsh-cc/bundle-shell
dsh plugin --profile web add @dsh-cc/bundle-web
dsh web
```
