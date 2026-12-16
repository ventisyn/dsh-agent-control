# VERIFY — 0.3.0-rc.3-v2.0.0

> 版本主题：插件改名 `dsh-agent-control` → `dsh-plugin-besket`。harness `0.3.0-rc.3`。
> 按版本规则 X 位 +1（路由前缀、组件行 id、包名、`localStorage` 键与数据目录都换了新名）。

## 1. 变更

| 位置 | 处理 |
| --- | --- |
| `package.json` | `name` → `dsh-plugin-besket`；`version` → `0.3.0-rc.3-v2.0.0`；子路径导出随包名走（`dsh-plugin-besket/<组件>`）。 |
| `cordis.patch.yml` | 七行 id → `besket` / `besket-session` / `besket-turn` / `besket-restart` / `besket-notify` / `besket-cost` / `besket-approve`；name → `dsh-plugin-besket` 与 `dsh-plugin-besket/<组件>`。 |
| `src/shared.mjs` | `PLUGIN_NAME` → `dsh-plugin-besket`；`API_PREFIX` → `/api/besket`；`CORE_SERVICE` → `besketCore`；`FEATURES` 的 plugin / probe 同步。 |
| `src/host-wiring.mjs` 等 | 路由注释与路径、可信头 → `x-dsh-plugin-besket`；数据目录 `$DSH_HOME/besket/{approval,restart}`；重启日志 `besket-restart-*.log`；预设注释。 |
| `client.js` | API 路径、`LOCALE_NS`、自定义事件、`localStorage` 键、CSS 类前缀（`dsh-plugin-besket-*`）、槽位 id（`besket-*`）、`window.__dshBesket`、`data-besket-*` 属性。 |
| `src/turn-delete.mjs` | `DELETION_PROVIDER` → `dsh-plugin-besket`；新增 `LEGACY_DELETION_PROVIDERS = ['dsh-agent-control']`，旧版写入的删除摘要仍认。 |
| `client.js`（兼容） | 新增 `LEGACY_OBSERVE_PREFS_KEYS = ['dsh-agent-control:observe']`：新键读不到时兜底读旧键，保存后写新键。 |
| `test/*` | 断言里的名字 / 路由 / 常量全部跟随；`client` +1（旧键兜底）、`turn-delete` +1（旧 provider 摘要）。 |
| 文档 | README / AGENTS / CONTRACT / PITFALLS / RELEASING / PLAN-hot-restart / ADR 的现行名字更新；历史 `docs/VERIFY-*` 与 `docs/research/` 保留原样（记录当时状态）。 |

## 2. 实测（隔离实例，0.3.0-rc.3）

环境：隔离 `DSH_HOME` + profile `rc3test`（base + web-app + 本插件 `link:`），本机回环端口。

- `--dump-config`：exit 0，0 error / 0 warn；`# == dsh-plugin-besket` 段落在，七行 id 是 `besket` / `besket-session` / `besket-turn` / `besket-restart` / `besket-notify` / `besket-cost` / `besket-approve`，name 是 `dsh-plugin-besket` 与 `dsh-plugin-besket/<组件>`。
- 匿名 `GET /api/besket/restart/status` → 200，`version: 0.3.0-rc.3-v2.0.0`；旧前缀 `/api/agent-control/restart/status` → 404。
- 带 cookie 的六条状态探针 `/api/besket/{session,turn,notify,cost,approve,restart}/status` 全 200 且 `ok:true`；旧前缀 `/api/agent-control/*` 的三条抽查 → 404。
- 页面：`window.__dshBesket` 存在（`id: dsh-plugin-besket`），旧 `window.__dshAgentControl` 为 `undefined`；`window.__dshBesket.features()` 六项全 `true`。设置页四节（热重启 / 任务完成提醒 / 每轮花费 / 自动审批）都在；「自动审批」节渲染判定模型 `deepseek-official / deepseek-flash (session-default)`、阈值 3、规则 0/0、预设已就绪。
- `POST /api/besket/shutdown`（cookie + 同源 Origin + JSON）→ 202 `{ok:true}`，实例退出、端口释放。
- 兼容（离线单测）：旧 `provider: dsh-agent-control` 的 `compaction/summary` 仍被 `isTurnDeletionSummary` 认作本插件的删除记录；旧 `localStorage` 键在新键读不到时会读出来，保存后写新键。

### 2.1 离线测试

```
restart 54 · restart-helper 22 · host 85 · client 94 · features 18 · locale 5 · turn-delete 26 · session-delete 40 · approve 20 = 364 项全绿
node --check 全部源码 / 测试文件通过
```

## 3. 仍然未验证

- 真实旧会话里旧 provider 的删除摘要重放（只做了单测；隔离实例里没有旧删除记录）。
- 旧 `localStorage` 键的真实浏览器迁移（只做了单测，用假 `localStorage`）。
- 主 profile 的升级流程：本轮未动主实例，profile 仍装旧名 `dsh-agent-control@0.3.0-rc.3-v1.7.0`。
- GitHub 仓库是否一起改名、远端发布：待用户确认。
- 旧路由 `/api/agent-control/*` 已 404 —— 有意打破（X 位升级）。

## 4. 说明

- 历史 `docs/VERIFY-*` 与 `docs/research/` 里的旧名保留原样（它们记录的是当时的版本）。
- 页面首次加载若早于宿主就绪，六条探针会超时记成不可用（页面刷新后恢复）——旧版既有行为，本轮第一次导航时正好碰到，重载后六项全 `true`。
- 发布前隐私检查：已过。
