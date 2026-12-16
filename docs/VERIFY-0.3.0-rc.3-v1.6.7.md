# VERIFY — 0.3.0-rc.3-v1.6.7

> 适配版本：harness 从 0.2.2-rc.5 升级到 0.3.0-rc.3（跨 0.2.3 系列与 0.3.0 预发布）。本轮除了适配，还按用户要求把会话菜单的「删除会话…」挪到「归档会话」下面。

## 1. 变更

| 位置 | 处理 |
| --- | --- |
| `package.json` | 版本 → `0.3.0-rc.3-v1.6.7`；`engines.dsh` → `>=0.3.0-rc.3`。 |
| `src/host-wiring.mjs` | `webServer.register` 增加路由级 `auth` 选项；`GET /api/agent-control/restart/status` 显式 `auth: 'anonymous'`（restart-helper 的匿名就绪探针）。其余路由沿用宿主默认 `required`。`assertTrustedJsonRequest` 不再调用已移除的 `connection.requestRejection`，保留插件自己的同源 Origin / `x-dsh-agent-control: 1` 校验。 |
| `src/restart-tool.mjs` | `checkRestartTrust(headers)` 去掉宿主 rejection 参数（宿主准入已前移到 WebServer `auth`）。 |
| `client.js` | 客户端 inject 加上 `uiSession` 与 `uiSession.sessionStatus`（新增的 Cordis 属性读取校验要求）；`attachCompletionAlerts` 直接读 `ctx.uiSession.sessionStatus`。会话删除菜单项改为 `ctx.contextMenus.register` 的贡献（`afterContent: true`，order 700，排在归档 600 之后），图标走 `contextMenu.icon` keyed 槽位（key `agent-control.delete`）；移除 `sidebar.workspaces.session.menu.item` 槽位注册与 `SessionMenuDelete`。 |
| `test/*.test.mjs` | 删掉 4 条「宿主 requestRejection 401/403 照抄」的旧用例（接口已删）；新增路由 auth 策略用例与 contextMenus 贡献用例。 |

## 2. 0.3.0-rc.3 的破坏性变更（对照升级指南）

- `v0.2.3-alpha.2`：ui-slots / ui-primitives / ui-dockkit 变为 immediately 动态插件包（本插件只 `require('@deepseek-ai/dsh-client-ui-primitives')` 仍可用）；React 19；标准 props 增加 `useTheme`/`useResponsive`。
- `v0.2.3-alpha.3`：`@deepseek-ai/dsh-session` 拆为库 + `dsh-session-store`；`ctx.sessions` 改由 store 提供（本插件只用 `ctx.sessions` 面，未直接 import 这些包）。`ctx.emit` 隔离 listener 错误。
- `v0.2.3-alpha.4`：Session 状态迁入 `ctx.sessionData`；投影缓存读取门面移除（本插件只用 `storageDomain.get('session_projcache').table('sessions').delete`，该域与表仍在）；`sessionActivities` → `sessionPanelActivities`（本插件未用）。
- `v0.2.3-alpha.1`：Node 24.22.3+ / 26.13.1+ 要求（宿主自带运行时）。
- `v0.3.0-rc.1` / `v0.3.0-rc.2`：Computer use 改为内置开关；Chat 预设工具范围变化。与插件无关。
- 真正打中本插件的是两处：(1) WebServer 路由新增 `auth` 策略、默认 `required`，`connection.requestRejection` 被删；(2) Cordis 新增未声明 inject 的属性读取拒绝（读 `uiSession.sessionStatus` 必须同时在 inject 里声明 `uiSession` 与 `uiSession.sessionStatus`）。

## 3. 实测（隔离实例，0.3.0-rc.3）

- 隔离 `DSH_HOME` + `rc3test` profile（base + web-app + 本插件 `link:`）；`--dump-config` 0 error/warn、六行结构在。
- 探测：带浏览器凭据时 5 条只读探针均 200；匿名时只有 `GET /api/agent-control/restart/status` 200（`auth: 'anonymous'`），其余探针 401。
- 页面：设置页出现「热重启 / 任务完成提醒 / 每轮花费」三节并渲染；「热重启」一节报版本 `0.3.0-rc.3-v1.6.7`、pid、端口。
- 一轮真实回复：回复下方出现 ¥0.0322 花费徽章与「删除这一轮」按钮；点「删除这一轮」→ 确认弹窗 → 勾选确认 → 该轮被替换为压缩提示（`/api/agent-control/turns` 返回 `turns: [1]`）。
- 会话删除：会话行「…」→「删除会话…」（此时菜单顺序：… 归档会话 → 删除会话…）→ 确认弹窗 → 确认删除后：会话目录消失、投影缓存清空、界面回到「选择一个工作区开始」（workspace 记账保留该 id 的归档标记，属 keepArchived 设计；由启动时 `pruneOrphanArchives` 清理）。
- 会话菜单顺序：改前 `删除会话…` 在 `归档会话` 之前；改后菜单快照为 `置顶会话 → 重命名 → 标为未读 → 分叉会话 → 复制 Session ID → 在应用中打开 → 归档会话 → 删除会话…`。点新位置上的「删除会话…」能正常打开确认弹窗。
- 关闭实例：`POST /api/agent-control/shutdown` 202 → 进程退出、端口关闭。
- 热重启：`POST /api/agent-control/restart` 202 → `last.json` `ok:true`、`durationMs:13326`、新 pid、新 bootId；辅助进程的匿名状态探针通过（未授权时该探针会 401，证明 `auth: 'anonymous'` 是必须的）；页面重连正常。
- 离线测试：339 项全绿（restart 54 / restart-helper 22 / host 85 / client 90 / features 18 / locale 5 / turn-delete 25 / session-delete 40）。

## 4. 仍然未验证

- 子代理后代会话删除、fork 保留、`TURN_COMPACTED`、`DELETE_FAILED` 真实渲染等旧版「仍然未验证」项未重跑。
- `restart_harness` 模型工具路径（本轮只验了 HTTP POST /restart 与 UI 设置页入口背后的同一状态机）。
- 用户真实 profile（DSH-X）本轮之前已因升级缺依赖（node_modules 少多包）；本次只往隔离 profile 验证，尚未在真实 profile 上复核。

## 5. 说明

- 升级指南使用：`v0.2.2-rc.5` → `v0.2.3-alpha.1` → alpha.2 → alpha.3 → alpha.4 → `v0.3.0-alpha.1` → `v0.3.0-rc.1` → `v0.3.0-rc.2`；只读了命中的条目（session store/data、session state map、client packages dynamic、React 19、standard props、tool registry roots、cordis emit 隔离等），未逐条通读无关的 CUA / Forge / pi-ai 条目。
- 发布前隐私检查：已过。
