# @dsh-cc/web-settings-bridge

[English](README.md) | 中文

把 `~/.dsh/settings.json` 的 `web.searchProvider` 送进 `web` 条目的 config，于是改一个设置文件就能选中
搜索 provider —— 不用加插件行，不用写代码。它同时把 web 客户端欢迎通知的确认命名空间注册到 settings
cascade 上，让浏览器欢迎步骤能真正保存确认，而不是报 "The acknowledgement could not be saved.
Please try again."。它还注册 `agent-preset-registry` 命名空间，并把
`agent-preset-registry.selectedDefault` 镜像进 registry 条目的 config —— 于是 web UI 里切换默认
agent preset 能真正保存并生效，而不是抛
`settings namespace "agent-preset-registry" is not registered`。

## 为什么需要它

每个 cc 线路都用 `@dsh-cc/settings/cascade` 替掉了 harness 的 settings 服务。于是“设置键 → web runtime
volatile”这条链在本仓并不存在：键写进去了，没人读。cascade 发布的还只是五层合并后的文档，而它的文档事件
和 `scope.watch` 都看不见被更高优先级来源遮蔽的改动，所以合并文档根本分不清“用户改过”和“没人改过”。
本桥改读原始用户文件。

同一个替换也困住了经 settings 服务读写的浏览器设置面：harness 会从插件 Config 自动派生那些命名空间，
cascade 则要求每个命名空间显式注册。欢迎通知是其中最显眼的一个 —— 它的确认状态存在
`ui-settings-general` 命名空间里 —— 所以本桥用 `z.object({ welcomeNoticeVersion: z.string() })`
注册该命名空间。刻意用普通 `z.string()` 而不是 harness 变体的 `z.string().volatile()`：cascade 在
serve 路径上从不拆 Volatile cell，volatile 字段会送出一个 cell 对象，而客户端对确认版本做的是字符串
等值比较，通知将永远关不掉。注册容忍 cc 线路的挂载次序竞态（provider 的异步初始化在 preset 挂载扫描
期间才 settle，注册会推迟到它到位）与重复注册；schema 拒绝的存量 section 在延迟路径上也只降级为一行
日志，不会从延迟回调里抛出去。

## 它做什么

每面镜像都是数据描述的 —— `{ ns, sourceKey, entryId, configKey }` —— 现出厂两面：`web.searchProvider`
镜像和 `agent-preset-registry.selectedDefault` 镜像。每次触发时每面镜像各自读
`$DSH_HOME/settings.json`，取出自己的键，通过 `configEditor.edit` 写进各自的目标条目 —— 只在条目
config 还不是这个值时才写。删掉键就会把条目的对应字段去掉（取消选中 provider，或让默认 preset 落回
组合默认）。目录监听是共享的（`src/watcher.ts` 的一个 `SettingsWatcher`），每个触发同时扇出到两面镜像；
没有每面镜像各自的 watcher。

触发源：

1. **启动**，在 `appReady` 提交之后。`fs.watch` 不会补发当前文件，而 cascade 可能在本插件订阅之前或之后
   发布，所以首轮必须显式跑一次。
2. **家目录**，非递归监听并按 `settings.json` 过滤文件名。监听目录而不是文件：cascade 落盘是“写临时文件
   再改名”，监听文件会跟到一个已死的 inode；而且全新安装时根本没有这个文件，监听文件会 ENOENT 失败，
   永远看不到它被创建。回调没有文件名时也照样处理：Node 允许不给，丢掉就等于丢掉遮蔽改动的唯一通知。
3. **`settings/document-updated`**，只当提示用。它只为已提交的文档触发，所以遮蔽改动从不靠它兜底。

事件做去抖，所有轮次跑在同一条串行链上，并排在就绪门之后。

## 三条保证

**绝不写共享的 home patch。** HOME 层 `cordis.patch.yml` 里针对 `web` 行的 config 覆盖不会让
`configEditor.edit` 抛错 —— 编辑器会把 HOME 层选作写入目标，改写它等于改所有 profile 的配置。本桥在写入
前检测这种归属，并在 change 回调里再查一次（该回调在编辑器取锁、重载各层之后才运行）。读不出或解析失败的
patch 文件按“被占有”处理：这里的 fail safe 就是干脆不写。

行判定完全照搬 loader 的真值规则：
`row.id === 'web' && !row.insert && (!row.name || row.name === <活跃条目名>) && Object.hasOwn(row, 'config')`。
因为 loader 只在 `if (insert)` 时走 insert 分支，只在 `!name || name === target.name` 时应用 config 覆盖。
用 `undefined` 判断代替真值判断会漏掉 `name: ""`/`null` 与 `insert: null`/`false`，进而改写共享文件；
拿内置插件名当常量比较会漏掉 profile patch 用另一个 specifier 重新声明过的 `web` 行。`insert` 列表不遍历：
那里的子项是重新声明条目，编辑器会在写任何东西之前抛 `overridden`。

**绝不循环。** 值与活跃 config 已经一致就不写，因此写完之后的那一轮会收敛而不是重放。有效值取自活跃合取
后的条目 config，而不是编辑器的 `configuration()` 视图：后者返回 `override?.config ?? {}`，把“没有覆盖”
和“显式空覆盖”抹成同一个，并诱使实现退回按 key 的继承兜底 —— 那正是会循环的比较。

**绝不让会话崩。** 收敛链从不 reject。文件存在但不可用（JSON 损坏、根不是对象、`web` 段不是对象、值不是
字符串包括 `null`）时保持上一次选择不动：缺键才是取消路径，坏文件不能抹掉可用配置。只有 ENOENT 会重试
—— 短暂重试，用来区分“真的删了”和 temp+rename 的写空洞 —— 确认删除后收敛为未设置。

## 什么时候停止尝试

写入被拒时按结构判别，绝不靠匹配错误消息：

- 回调内的守卫先置一个归属闩锁、**之后**再抛。catch 读的是闩锁而不是异常：编辑器在 `finally` 里 await 锁
  清理，unlink 失败会把回调抛出的错误整个替换掉，只有闩锁能活下来。
- 判定为 home patch 占有的（预检或守卫）本会话停止编辑并说明原因。去掉 home 覆盖后重启即恢复。
- 其他情形（编辑器自己的“configuration changed during the edit”竞态、锁超时、重新声明行产生的
  `overridden`）保持 armed 并重试，按“同一个未解决的改动”累计连续拒绝次数。重试由桥自己的定时器发起，
  不依赖下一个事件：一次 settings 编辑就是那次编辑的最后一个事件，竞态里丢掉的写入否则就只能等一个
  永远不来的触发——而报告它的 warning 在 TUI 里根本看不见。第三次即停止，每类失败只留一行日志。真竞态
  靠这次重试收敛；结构性冲突花三次尝试后安静下来。

## 配置

`~/.dsh/settings.json`：

```json
{ "web": { "searchProvider": "tavily" } }
```

该键的优先级：设置文件（镜像进活跃 config）> `DSH_WEB_SEARCH_PROVIDER`（启动 shell 覆盖）> 路由默认。
profile 层的 `searchProvider` 值会被镜像覆盖 —— 想钉住选择请用 HOME 层覆盖。

## API

`apply`、`name`、`inject`、`WebSettingsBridge`、`WebSettingsSchema`、`HomeOwnedError`、
`WELCOME_NOTICE_NAMESPACE`、`WelcomeNoticeSchema`，以及
`readSource`、`classify`、`ownsWebConfig`、`homeOwnsWebConfig`、`homeOwnsWebConfigSync`、`homePatchPath`。
