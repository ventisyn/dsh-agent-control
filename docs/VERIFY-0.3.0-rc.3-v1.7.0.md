# VERIFY — 0.3.0-rc.3-v1.7.0

> 版本主题：新增第 7 行 `agent-control-approve` —— 把 dsh-approval-gate 的「自动审批门控」按本仓库的架构重写并集成。harness `0.3.0-rc.3`。

## 1. 变更

| 位置 | 处理 |
| --- | --- |
| `src/approve-gate.mjs` | 新增：纯逻辑（无 cordis、无 IO）。配置 / 学习状态归一、越界理由解析、危险词、规则匹配、指纹、判定回复解析、`evaluateApproval` 管道。 |
| `src/approve-plugin.mjs` | 新增：`agent-control-approve` 行入口（`name` / `inject` / `apply`）。 |
| `src/host-wiring.mjs` | +约 300 行：`approvalDir` / `resolveJudgeRoute` / `callJudgeModel` / `createApproveRuntime` / `handleApproveStatus` / `handleApproveConfig` / `handleApprovalRequest` / `ensureApprovePreset` / `applyApproveFeature`。 |
| `src/shared.mjs` | `PATHS.approveStatus` / `PATHS.approveConfig` + `FEATURES.approve`。 |
| `src/index.mjs` | `hasOwnRow` 没看到 approve 时调 `applyApproveFeature`。 |
| `cordis.patch.yml` | 新增第 7 行 `agent-control-approve`（`name: dsh-agent-control/approve`）。 |
| `client.js` | 设置页新增「自动审批」一节（`agent-control-approve`，order 530）：判定模型 / 阈值 / 规则数 / 预设是否就绪 + 总开关（POST approve/config）；`FEATURE_PROBES.approve` 探针。 |
| `test/approve.test.mjs` | 新增 20 项：纯逻辑 + `approval/request` 钩子 + 路由 + 预设自举。 |
| `test/client.test.mjs` 等 | 注册条数 / 探针 / 路由 / 行列表随七行结构适配。 |
| 文档 | `AGENTS.md` §3.13、`README.md`「自动审批」、`docs/CONTRACT.md` §8。 |

## 2. 实测（隔离实例，0.3.0-rc.3）

环境：隔离 `DSH_HOME` + profile `rc3test`（base + web-app + 本插件 `link:`），本机回环端口。
`--dump-config`：0 error / 0 warn，七行 `dsh-agent-control` 在（主线 / session / turn / restart / notify / cost / approve）。

### 2.1 设置页、状态与预设自举

- 设置页出现四节：热重启 / 任务完成提醒 / 每轮花费 / 自动审批；「自动审批」渲染：判定模型 `deepseek-official / deepseek-flash (session-default)`、阈值 3、规则 0/0、预设已就绪。
- `GET /api/agent-control/approve/status` → 200：`enabled:true`，`gate.enabled:true`、`learning:true`、`confirmThreshold:3`、`judge:{provider:"deepseek-official",model:"deepseek-flash",source:"session-default"}`、`allowRules:0`、`denyRules:0`、`denyKeywords:23`、`presetReady:true`。
- 挂载时 `ensureApprovePreset` 把 `permission` 行写进 profile 的 `cordis.patch.yml`（补回 workspace-write / danger-full-access 并加 auto-approve，`name: 自动审批`）；权限下拉变成 工作区内修改 / 完全权限 / 自动审批；选「自动审批」后访问模式按钮显示「自动审批」，重启隔离实例后该会话的预设仍是自动审批。

### 2.2 判定、阻断与学习（真实 agent 回合，pwsh 越界申请，UI 点「允许一次 / 拒绝」）

| 场景 | 结果（audit.log 原文摘要） |
| --- | --- |
| 工作区外临时文件写入，判定模型答 SAFE | `ALLOW pwsh mode=danger-full-access how=judge-safe`，文件真的写成功，未弹审批窗。 |
| 删除工作区外文件 → 判定 RISKY:deletion | `HUMAN … why=hard-category category=deletion` → 弹「等待审批」→ 点「允许一次」→ `OUTCOME … allowed-once why=hard-category`；不产生 learning.json（硬类别不计数）。 |
| 把 config.judgeModel 改成不存在的模型 → 判定失败 | `HUMAN … why=judge-failed` → 点「允许一次」→ `OUTCOME … allowed-once why=judge-failed`（fail-safe 转人工）。 |
| 设置页总开关关掉（`enabled:false`） | `CONFIG enabled=false saved=true`；再发越界申请直接弹人工窗，audit 里没有门控的判定行（完全绕过，等同于没有门控）。开关打开 → `CONFIG enabled=true saved=true`。 |
| 往 denyKeywords 加 `acprobe`，理由里带该词 | `HUMAN … why=deny-keyword`（没调判定模型）→ 点「拒绝」→ `OUTCOME … rejected why=deny-keyword`。 |
| allowRules 加 `{tool:"pwsh",mode:"danger-full-access",contains:"allowprobe"}` | `ALLOW … how=rule`，没弹审批窗、也没调判定模型，文件写成功。 |
| denyRules 加 `{…contains:"denyprobe"}` | `HUMAN … why=deny-rule category=neutral` → 点「拒绝」→ `OUTCOME … rejected why=deny-rule`。 |
| neutral 人工确认累计 | 见下。 |

**neutral 学习闭环**（细节见 §4 的说明）：

- 第 1 次：`RISKY pwsh … category=neutral confirm=1/3 -> human` → 允许一次 → `OUTCOME … allowed-once why=neutral-confirm`，`learning.json` 的 `stats["pwsh|danger-full-access|neutral"] = 1`。
- 第 2 次（同一理由指纹）：`confirm=2/3` → 允许一次 → stats = 2。
- 第 3 次：`confirm=3/3` → 允许一次 → stats = 3。
- 第 4 次：`ALLOW … how=learned confirm=3/3`，没有弹审批窗；`config.json.allowRules` 多了一条 `{tool:"pwsh",mode:"danger-full-access",category:"neutral",contains:<理由指纹>,note:"人工确认 3 次后自动放行"}`；learning 的 stats/samples 被清空。
- 换一个理由指纹的 neutral 请求 → 允许到人工 → 点「拒绝」→ `OUTCOME … rejected why=neutral-confirm`：`denyRules` 多一条带该指纹的规则、stats 清空；再发同一条 → 直接 `HUMAN … why=deny-rule category=neutral`（不再调判定模型）。

### 2.3 顺带修掉的一处关键词误命中

- 现象：`DEFAULT_DENY_KEYWORDS` 里的 `format ` / `sudo ` 尾部空格被 `textOf` trim 掉。实测 `looksLikeHardDeny("information", DEFAULT_DENY_KEYWORDS) === true`（`information` 里含 `format`）；经设置页开关保存一次后 `config.json` 里也写成 `format` / `sudo`。
- 修：`looksLikeHardDeny` 用原始 keyword 小写（只按 trim 后是否为空判空）；`normalizeApproveConfig` 只过滤空串、不再 trim 关键词。`test/approve.test.mjs` 补：`information` 不命中、`format disk` 命中、`["sudo "]` 原样保留。
- 改在 `src/approve-gate.mjs` + `test/approve.test.mjs`；362 项仍全绿。

### 2.4 离线测试

```
restart 54 · restart-helper 22 · host 85 · client 93 · features 18 · locale 5 · turn-delete 25 · session-delete 40 · approve 20 = 362 项全绿
node --check 27 个文件通过
```

## 3. 仍然未验证

- 真实判定模型（deepseek-flash）对中性越界的分类分布：本轮它对「工作区外写临时文件 / 文档目录 / 重命名 / 追加」一律答 SAFE，不肯给 `RISKY:neutral`（见 §4）。学习闭环是用临时钩子引导出来的，钩子已还原。
- `credential` / `remote` / `system` / `bulk` 四类硬类别没有逐个实测（以 `deletion` 为代表验过同一条 hard-category 分支）。
- 判定超时（`judgeTimeoutMs`）没有真触发过；只验了「模型名无效 → judge-failed」。
- `config.judgeModel` 钉死一个有效 `provider/model` 的路由没验（本轮只验了无效模型 → judge-failed；`session-default` 与兜底逻辑在离线测试里）。
- 预设自举的 `manual-required`（profile 里已有一块 permission 行）、`unavailable`（patch 文件不存在）两个分支只在离线测试覆盖。
- 并发审批、多会话同时开自动审批、audit.log 增长后的表现未测。
- 主实例还没装 v1.7.0：本轮只在隔离实例验证，等发布后再装 profile 并重启。

## 4. 说明

- 为了在真实实例里走到 neutral 分支：临时在 `JUDGE_SYSTEM_PROMPT` 末尾加了一行测试期钩子（操作理由里含 `neutralprobe` 时只输出 `RISKY:neutral`），重启隔离实例完成 §2.2 的确认 / 学习 / 拒绝闭环；测完 `git checkout -- src/approve-gate.mjs` 还原，`git status --porcelain` 为空，钩子不在提交里。
- 隔离实例里留下的都是探针数据（`ac-approve-*` 的 allowRules / denyRules、audit.log），隔离目录不入库；试验时在临时目录与文档目录建的探针文件已删除。隔离实例已停、端口已释放。
- 主实例未受影响（未装 v1.7.0）。
- 发布前隐私检查：已过。
