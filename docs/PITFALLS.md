# PITFALLS：踩过的坑与实现细节

[AGENTS.md](AGENTS.md) 第 5 节只留最容易重犯的三条，这里是全部的十四个坑，以及归档遮盖那段实现经过。换 harness 版本、改删除逻辑、或要弄清某处为什么这么写时读。本文件内容按 2026-10-15 从 AGENTS.md 原样搬移，只改了标题层级。

## 1. 踩过的坑（换 harness 版本时最容易重犯）

**① 轮次删除在 0.2.x 上一删就「任务正在运行」**

- 现象：点删除 → 弹窗 → 确认 → 提示「任务正在运行，请结束后再删除」，而当时确实没有任务在跑。
- 根因：墓碑用的是旧形状——`surfaceOp` 写成 `{ op, start, end }`（新契约要求 `startSeq` / `endSeq`），并且在 `assistant/message` 上携带了 `sourceEventSeqs`（新契约**禁止**该事件类型携带）。两处都会让事件校验同步抛错。
- 放大问题：`deleteTurn` 把所有非预期异常统一包成 `AGENT_BUSY`，于是「内核不兼容」被显示成「任务忙」，每次排查都找错方向。
- 结论：墓碑形状**跟着会话格式走**（3.2），错误码分出 `DELETE_FAILED`，并且**换 harness 版本时第一件事就是实测一次真删**。

**② 被就地修补过的第三方副本：一重装就回退，也不能当行为参照**

- 现象：一个删除类插件的安装副本**被就地改写过**（包内文件留下了 `*.bak-<时间戳>` 备份）。
- 后果：任何一次重装/更新都会把那份修改冲掉，行为会**悄悄退回**到改动之前；而「声明兼容」（放宽 `peerDependencies`）并不等于 host 端真的适配过——**声明兼容 ≠ 实际兼容**。
- 结论：这也是本仓库选择自己实现而不是 fork 的理由之一。另外，拿别人的实现做行为对照时，**先确认那份副本是不是原始版本**——被就地修补过的副本，它的行为不能作为参照。

**③ 浏览器端依赖了不存在的导出与不存在的 API**（读源码时发现，未在活页面上复验）

- 现象 A：某个图标名在 primitives 里**不存在**（只有同族的另一个名字），组件渲染直接抛 `Element type is invalid`，而插件其它部分照常加载。
- 现象 B：删除后「就地刷新列表 + 自动切到下一个会话」整段是**死代码**——它调的成员在客户端 sessions 服务上根本不存在，于是删除成功后用户仍停在已删除的会话视图上，没有任何报错。
- 结论：**客户端每一次 `require(...)` 解构出来的东西都要在活页面上确认存在**；调用任何服务成员前先查契约，不要按记忆写。这两类失败都不报错、不回滚，只能靠人眼发现。

**④ 注册形状与槽位种类必须现查**

- 槽位的 `kind`（`list` / `chain` / `keyed`）决定哪些注册字段必填：`select` 只属于 `chain`，`list` 要 `id`。按错的 kind 注册时**注册本身可能不抛错**，只是拿不到宿主注入的 props，组件随后在渲染时抛错，被槽位错误边界吞成「什么都不显示」。
- 排查手法：`cordis_inspect_query` → `Slots.listSubTree`，看该槽位声明的 `kind` 与 owner props。

**⑤ `Theme.listTokens` 只列「可覆盖」子集**

它返回的是主题注册表里的 token，**不是**页面上可用的全集——`--dsw-alias-label-tertiary`、`--dsw-radius-md` 之类都不在表上却在实际使用。要拿控件级度量与 token，去读已装的原生组件库 CSS（`@deepseek-ai/dsh-client-ui-primitives` 的 `settings-form/fields.module.css`、`Button.module.css`、`Input.module.css`）；猜 token 名会得到「无样式/不可读」而**不会报错**。

**⑥ 新建 profile 的用户层 `cordis.patch.yml` 默认内容是 `[]`**

若要文本级写入，往 `[]` 后面直接拼块序列项会产出**非法 YAML**，下次启动直接起不来。排查手法：`dsh --profile <名> --dump-config`。

**⑦ host 端改动不会热加载**

`link:` 安装只让「**新装**的 bundle」热激活，**已加载的 host 模块不会因文件改动而重新导入**：新加的路由会一直返回 **401**（落到需要鉴权的 fallback），而原已注册的路由仍然 200。必须重启 `dsh web`（第 9 节第 2 步）。

**⑧ 懒加载的 fallback 缺一个 `id`，于是「每一轮都失败」**

- 现象：点删除 → 弹窗 → 确认 → 宿主拒绝：`format v4 system message id requires a string with content`；同一轮对话本身也报 `本轮运行失败`。DevTools 里 `turn/delete` 是 **500**。
- 根因：墓碑走的是「拿不到内核构造器 → 同形兜底」那条路（**本机上它才是实际生效的路径**，见 3.7），而兜底对象**没有 `id`**。v4 的格式校验器要求 system 消息带**非空字符串** id（`dsh-session-format-v3-to-v4` 的 `string(message["id"], "system message id", true)`）——「内容为空」并不是免票理由。
- 为什么难发现：错误信息指向「格式」，而 `id` 这种东西不会让人想到是**插件自己造消息**时漏的；而且失败发生在格式校验层，看起来像内核的问题。
- **一个已经排掉的更坏情况**：实测确认这次坏事件**没有**落盘（校验在写入前就拒绝了，日志里 0 条坏墓碑）。如果它真写进去了，重启还原时整段日志都会校验失败——那才是灾难。写兜底路径时必须把这条可能性一起考虑。
- 结论：**兜底路径要当主路径来测**。留了注入点 `buildTombstoneMessage({ create: null })`，测试必须覆盖它产出的消息字段（第 9 节第 7 步）。

**⑨ 界面文案不要编造自己拿不到的信息**

- 现象：确认弹窗上写着 `turn ?`——因为 `conversation.chat.assistant-actions` 槽位**只给消息 id**，拿不到轮次号，而文案却去读了 `target.turn`。
- 结论：**拿不到的字段就不要显示**。目标本来就靠「点了哪条回复」确定，文案只需把删的是哪一条指认清楚；轮次号由宿主在删除后返回，服务端也能用 `/turns` 查。用 `?` / `未知` / `--` 占位是在假装有信息，比不显示更糟。

**⑩ 顺着兄弟节点推断轮次边界，把更早的轮次一起隐藏了**

- 现象：用户只删了一轮（第二句），结果**第一句也从界面上消失了**——数据层是对的，界面层多藏了。
- 根因：隐藏已删轮次时从该轮的尾巴行往前逐个 `previousElementSibling`，用
  `cursor.querySelector('[data-chat-flow-kind="turn-tail"]') != null` 判断「是否到了上一轮」。
  `cursor` 往上走到**容器/分组**时，其后代里当然有 `turn-tail`，于是循环一路吃到根部，
  把该轮**之前的所有轮次**全部 `hidden`。兄弟遍历还默认了「所有行同层」这个没被保证过的前提。
- 正确做法：宿主已经在每一行上给出归属——`data-chat-turn`。直接在一个 `[data-chat-flow]`
  容器里取 `[data-chat-turn="N"]` 即可，**不需要推断边界**。
- 附带教训：**认不出归属时就什么都不隐藏**。少藏只是界面滞后（模型那边已经看不到了），
  多藏是用户以为内容丢了。降级方向要选安全的那一侧。
- 排查手法：把 `dsh-client-ui-chat` 的 `lib/client.js` 里 `ChatNodeSeat` 的属性列表挖出来——
  DOM 属性是**读**出来的，不是猜出来的。

**⑪ 墓碑当下合法、重启后整个会话打不开**

- 现象：删一轮 → 界面正常、`/turns` 正常、日志里的墓碑形状检查全过 → 重启 `dsh web` 后打开该会话：「历史加载失败：stored log is corrupt: SessionFormatError: system/message does not match an open turn and step」。
- 根因：格式 v4 的加载校验器（`dsh-session-format-v3-to-v4` 的 `Relationships.requireStep`）要求 `system/message` / `developer/message` / `assistant/attempt` 落在**打开的 turn 与 step** 里、且编号一致。**运行中的内核 append 不查这条**，只在加载时查；墓碑写在已结束的轮次之后，当下一路绿灯，重启才炸。
- 为什么没早发现：v1.0.0 的「真内核重放」没有走加载校验；假内核也没复刻这条规则；形状检查只看字段。三道防线都漏在同一处。
- 结论：**「append 没抛错」不等于「日志合法」**。凡是往会话日志里写东西，都要对照**加载时**的格式校验器逐条核对，并且真机**重启后再打开一次**才算验证。现在改用与内核手动压缩同形的独立压缩事务（3.2），四道防线：host 写入前复算（没有打开的轮次/压缩）、假内核复刻加载规则与压缩不变量、诊断器的「事务检查」、用真实加载校验器离线模拟的 `test/v4-load-check.mjs`。

**⑫ 系统通知的权限只能在用户手势里申请，完成边沿再申请一次也不会成功**

- 现象：加上「一轮结束弹一条系统通知」之后，代码看着完全正确（`new Notification(title, {...})` 也执行到了），但一条通知都不出现，控制台没有任何报错；`Notification.permission` 永远停在 `default`。
- 根因：浏览器的通知权限请求**必须发生在用户手势的调用栈里**。完成边沿是订阅回调（`uiSession.sessionStatus` 的快照变化），从那里调 `Notification.requestPermission()` 会被浏览器静默忽略——promise 以 `default` 结束，既不报错也不弹授权框。于是「每次完成顺手申请一次」的写法永远等不到授权。
- 结论：**权限请求只放在用户真的点得到的两个地方**——设置页「系统通知」开关的 `onChange` 与「测试通知」按钮；完成边沿只读 `Notification.permission`，`granted` 才弹，绝不主动请求。开关默认 `false`，没打开就什么都不做。三条配套细节：
  - `silent: true`：否则同一次完成会「铃声 + 通知提示音」响两下，声音只归铃声。
  - `tag` 按会话固定（`dsh-plugin-besket:<sessionId>`）：没有 tag 时同一个会话连续完成会在通知中心堆一串，有 tag 则是替换。
  - 拿不到 `Notification` 构造函数（`supported: false`）时如实显示「这个环境不支持系统通知」；用户拒绝授权时显示「已被浏览器阻止」，且不要每次完成再试一次——**降级方向是安静，不是假装弹过**。
- 排障抓手：控制台里先看 `window.__dshBesket.observe.systemNotify.permission`，再用 `.show('<sessionId>')` 手动弹一条并看它返回 `true` / `false`；`observe.stats().notifications` 只在**真的弹出之后**才递增，用来区分「完成边沿没触发」和「触发了但被权限挡住」。
- 换 harness / 宿主形态时要核对：网页版与 Electron 桌面版走**同一份代码**（通知的身份由承载页面的宿主决定），不要为桌面版改调 PowerShell / osascript 之类的系统通道。本版按上面这套实现，浏览器拒绝非手势请求这一点未在真机上复现（见 VERIFY 的「仍未验证」）。

**⑬ 「测试通知」按钮看着用了没反应：禁用条件依赖了会过期的状态，点击又是静默失败**

- 现象：用户已经在浏览器里授权了通知，回到设置页点「测试通知」却毫无反应——既不弹横幅，界面上也没有任何变化，只能猜是按钮坏了。
- 根因（两条叠在一起）：
  1. 按钮的 `disabled` 绑在组件挂载时读到的 `notificationPermission()` 上。用户在页面外（地址栏 / 站点设置）授权、或授权发生在挂载之后时，这个 state 不会自己变，按钮就一直停在「未授权」的禁用态；
  2. 就算点击真的执行了，`showCompletionNotification` 失败时也只是静默返回 `false`，界面不显示任何结果——用户分不清「按钮禁用」「权限没给」「系统把横幅吞了」。
- 结论：**排障入口不要依赖会过期的状态，也不要做静默失败**。
  - 按钮只在环境确实没有 `Notification`（`unsupported`）时禁用；点击时实时读 / 请求权限，结果直接显示在行内（已发出 / 没授予 / 发出失败）。
  - 权限状态在 `focus` 与 `visibilitychange` 时重新同步一次，用户从浏览器设置回来就能看到真实状态。
  - 「测试通知」用唯一的会话 id 派生 tag（`preview-<时间戳>`），连点两次也不会被浏览器当成「同一会话替换」而静默吞掉。
  - `requestPermission()` 在部分环境（无头浏览器、被站点策略阻断的页面）会返回一个**永不落定**的 Promise：授权框不弹、也不 resolve。调用方必须加超时兜底并按当前权限给出结果，否则按钮点下去连「没有权限」都看不到——真机复现过，点击前后界面没有任何变化。

**⑭ 改了工作区目录名，历史会话的 `cwd` 不会跟着改**

- 现象：仓库改名（`dsh-agent-control` → `dsh-plugin-besket`）后，文件夹、`workspace.json` 的 `path` / `title`、投影缓存都改到新路径了，但旧会话的下一轮突然失败：`working-directory: directory does not exist: "…\dsh-agent-control"; the current working directory "…\dsh-agent-control" is also unavailable`（`WORKING_DIRECTORY_UNAVAILABLE`）。
- 根因：会话日志第一行（header）的 `cwd` 是创建时写进日志的，不会随工作区改名而改；`workingDirectory` 投影由 `header.cwd` 初始化、只在 `workspace-root/change` 事件上更新，旧会话没有这种事件。`ensure()` 里先校验「当前目录」（仍是旧路径），失败后回退到会话原始 `cwd`（也是旧路径），同样不存在 → 报上面的错。日志是多帧 zstd 的追加文件，直接改 header 要重写压缩日志。
- 结论：改目录名后想保留旧会话，就要让旧路径继续能到达新目录（NTFS 目录联接：`cmd /c mklink /J <旧路径> <新目录>`；删除用 `cmd /c rmdir <旧路径>`，只删链接、不动目标）。删链接之前先清掉仍记着旧 cwd 的会话；只要还剩一个，旧路径就必须一直有效。判断哪个会话还记着旧路径要读 header：`/api/besket/sessions` 的 `cwd` 来自工作区记账，会显示新路径，不代表 header 已经更新。
- 补充：新建会话的磁盘目录 slug 按创建时的 cwd 决定；改名后建的会话落在新 slug 目录里，旧 slug 目录下仍留着旧会话。slug 只按遍历找，不要按当前工作区路径推导（§2）。

### 需要重点盯的耦合面（预判，落地时逐条实测）

- **会话在磁盘上的目录形状**：`<DSH_HOME>/sessions/<slug>/<id>/` 的两级结构与 id 的两种拼写都是实现细节。诊断：故意造一个 `session-<n>` 形式的 id，删除必须同样有效。
- **surface 区间代数**：`surfaceOp` 字段名、`sourceEventSeqs` 的适用事件类型、被替换区间能否包含 system prompt 节点——这条链一变，删除要么抛错、要么删错范围。诊断：每次换 harness 版本都按第 9 节第 3 步实测。
- **压缩与投影**：日志被压缩后，某些轮次**本来就不该**可删。要确认这种情况被判 `TURN_COMPACTED`（拒绝并说明原因），而不是删掉一半。
- **`agent.runMaintenance` 的租约语义**：agent 状态卡在非 `idle` 时，租约拿不到——但如果durable 事件里那一轮**已经闭合**，是「状态卡住」而不是「真的在干活」，不能把用户永远挡在门外。区分这两者要靠事件流，不要靠 `agent.status`。
- **文件删除是否受沙箱约束**：会话目录在 `$DSH_HOME` 下，**不在会话工作区内**。删除走 Node 文件 API 还是走 `ctx.fs` + `ctx.sandboxPolicy.resolve({ session })`，直接决定它在别的部署上能否工作（策略解析必须带作用域，拿 `resolve({})` 得到的常常是 profile 目录而不是会话工作区，会误判边界）。拿不到 session 时**不擅自放宽**，退回默认值并记 warn。
- **服务签名漂移**：本插件依赖的每个 Service，换 harness 版本时都要用 `cordis_inspect_query` 重新核对签名，不要照抄本节或任何一个现成实现。


## 2. 归档遮盖：实现与实测经过

> 对应 AGENTS.md 3.1 的归档遮盖要点，这里是顺序问题的来龙去脉。

删一个「本次启动后打开过」的会话时，宿主的**会话列表仍然会列出它**：`ApiSessionList.list()` 把 `ctx.sessions` 里活着的
会话也算进去，而插件没有任何公开 API 能把那条内存记录摘掉（`detachEntered` 是 private、`AgentHandle.dispose()` 只交给创建者）。
删完之后它不属于任何工作区，于是被侧栏摆进「未分组」——真机实测：删完那一行还在，下一次列表拉取还会把它带回来
（只发 `api-session/removed` 只能让它闪一下）。

所以删除**之前**先调宿主的公开能力 `workspaceRegistry.archiveSession(id, { stopActivity: true })`：归档正是宿主
「从列表里藏起来」的公开能力（归档行默认不显示，状态会立刻推给界面），用它压住这段窗口。**这不是用归档代替删除**：
磁盘、记账、缓存随后都真的删掉，只刻意保留这一条标记（`keepArchived`，否则删除流程会顺手把它解除、幽灵又被放回来）。

- ⚠️ **顺序不能反**：删完再归档会被宿主拒绝——`live sessions and session persistence hold no such session`。
- ⚠️ **两种拼写都要试**：宿主按存储里的规范 id 找会话（`sessionKnown`：先查 store、再查头部索引），另一种拼写一定被拒。
- 只有**活目标**才归档；归档失败只降级成一条 warning，绝不影响删除结果。
- **删除失败要把这一藏撤回**：`deleteSession` 抛错（`TARGET_NOT_FOUND` / `AGENT_BUSY` / `DELETE_FAILED`）时，接口报失败、会话却已从侧栏消失，是最误导的状态。所以 `archiveForHiding` 先记下调用前这个会话（两种拼写任一）是否**已经在归档集合里**，只有「调用前不在、且本次归档成功」才算自己加的标记（`ownMark`），失败时才 `unarchiveSession`——先试归档成功的那种拼写，再试另一种，逐个试到成功为止。用户原本的归档绝不替他解除；撤回自己失败只记 logger warn，**原来的删除错误原样继续抛出**（`rollbackHidingArchive` 永不抛）。⚠️ `stopActivity: true` 已经把那个会话的 agent 停掉了，这一步**撤不回来**：取消归档只让它重新出现在列表里，不会让 agent 活过来。
- 实例重启后那条内存记录不复存在，标记成了孤儿——`pruneOrphanArchives()` 在启动时清掉它，判据保守：
  **活着、或磁盘上确实还有目录的一律不动**（宁留标记，不误删记账）。

**「不留残留」的范围（0.2.0-rc.2 实测，用一个真实会话 id 全盘 grep 得出）**：会话目录、`storages/workspace.json` 里的记账、`storages/session_projcache/sessions/<id>.json`、以及子代理会话（`origin: 'subagent'` 的独立会话，实测 59 个会话里有 25 个是子代理；父会话头里写 `session-<uuid>`，子代理目录是裸 uuid）。**刻意不碰**：别的插件自己的数据（如审批插件的 `auto-approve/events.jsonl` 里有 sessionId 字段——那是它的审计记录，不归我们删）、内容寻址的共享附件、别的会话日志/缓存里**提到**这个 id 的文本（例如子代理的提示词里写着父会话 id）。投影缓存**必须走域的表接口删**，不能直接删 json 文件：域在内存里持有一份，直接删文件会在下次写入时被写回来。

**id 两种拼写贯穿每一步**：找目录时两种拼写都会被删，所以 agent 查找、工作区/归档/置顶记账也必须两种都查——只查一种，用另一种拼写请求就能绕过闸门删掉活会话的目录（已修复的真实 bug）。响应里的 `detached` 等于记账是否真的被解除，不是恒真。

**「哪些会话活着」每次现查 store**，不在模块级别缓存：`ctx.on` 的监听随插件 fiber 卸载而注销，而 host 模块不会被重新 import（坑 ⑦），内核也不会在热重载时重放 `session/created`——缓存一份副本必然过期。

**DSH 没有「删除会话」这个公开 API。** 已在 `0.2.1-alpha.2` 复核过 `SessionStore`（即 `ctx.sessions`）的公开面：`create` / `prepare` / `enter` / `announce` / `flush` / `get` / `list` / `registerMessageProjection` / `fork`，**没有任何 `delete` / `remove`**；把已进入 store 的会话摘出去的唯一公开途径是 `enter(session)` 返回的那个 **detach disposer**，而 `detachEntered` 是 `private`。

**那个 disposer 只交给创建者，插件拿不到。** 它由 agent 工厂在 `AgentRegistry.create()` 时持有（类型文档原话：the disposer is a CAPABILITY）；`ctx.agents.get(id)` 只返回裸 `Agent`，`AgentHandle.dispose()` 才是唯一公开的拆除入口，而 handle 只给创建它的 consumer owner（网页端的 `sessionController`），它的公开方法里也没有 close / release，控制器里更没有空闲回收。所以**内存里那条 store 记录，本插件确实摘不掉**——到 `0.2.1-alpha.2` 仍然如此（`GET /turns` 也只对活动会话可读）。

**但磁盘不需要那个 API**（v1.2.0 的实测结论，见 VERIFY）：日志写句柄在 Windows 上带 `FILE_SHARE_DELETE`，删一个**正在写**的会话目录会成功；删完之后目录没有被写回来——期间它一直在追加事件，agent 结束、dispose 走完之后再查仍然不在。于是删除变成：

```
删磁盘目录（目标 + 后代）→ 确认删净 → 清工作区记账 → 清投影缓存
```

活会话不再被拒绝，只多做两件事：**先停 agent**，以及在结果里如实标注 `wasLive` / `liveDescendants`（内存里那条记录还在，进程退出才消失——这是本功能已知、且说清楚的残留）。

**界面那一侧靠「让开」补上最后一环**（学 `ui-workspace` 归档）：客户端用公开的 `sessions.retainInfo(id).retainedBy.mainView > 0` 判断被删的是不是当前正在看的会话，是就 `uiWorkspace.openSession(同工作区里另一个会话)`——它与归档内部那句 `clearMain()`（private）等价，**会连带重写持久化的「当前会话」**，所以重启后界面不会再打开一个已经删掉的会话。

**半删除现场的边界**：磁盘、工作区记账、投影缓存、界面（列表与当前视图）**四样必须一起消失**——只删磁盘不摘记账会留下「目录没了但会话还在列表里」，只删列表不动磁盘就是撒谎。内存里那条 store 记录是唯一例外，而且无害：它不再对应任何磁盘数据，也不再被任何界面打开，进程退出即消失。

**绝不假装删成功**：工作区那段可能没执行（没有注册表）或部分失败，这些都必须单独回报，不能合并成一个布尔。有一种常见写法是「无论如何都删下去」：把 `storageDomain` 的每一次失败都 `catch {}` 吞掉，于是 `projRemoved` / `workspaceRemoved` 为假时**分不清「本来就没有」和「清理抛错了」**——本仓库不采用这种写法。

**磁盘现状（已实测）**：`<DSH_HOME>/sessions/<slug>/<id>/session.v4.jsonl.zstd`，`<slug>` 是工作区路径的转义形式（例如 `--D--…-dsh-plugin-besket--`，非 ASCII 会被转义成 `~XXXX~`），且**同一个 slug 下裸 UUID 与 `session-<UUID>` 目录并存**。所以：`<slug>` 只靠遍历，id 两种拼写都要覆盖。

## 3. 关掉主行时，宿主会把它报成「失败」——那是措辞，不是故障

**现象**：在插件列表里关掉主行（`dsh-plugin-besket`）后，宿主弹一条 toast，标题是「组件停用失败」，正文形如：

```
dsh: warning: 3 entries did not activate
besket-session (dsh-plugin-besket/session): pending (waiting for service: besketCore)
besket-turn (dsh-plugin-besket/turn): pending (waiting for service: besketCore)
besket-restart (dsh-plugin-besket/restart): pending (waiting for service: besketCore)
```

启动日志里同样是一条 `dsh: warning: 3 entries did not activate`。

> 上面这段输出是四行结构（主行 + 三个组件行）时的实测。现在是**七行结构**（主行 + 六个组件行），按同一机制关主行会报 `6 entries did not activate`，`pending` 列表里是 `besket-session` / `-turn` / `-restart` / `-notify` / `-cost` / `-approve` 六条（七行结构下的这条提示未单独实测，机制不变）。

**这是什么**：六个组件行 `inject` 主行提供的本体服务（AGENTS.md 3.10）。主行被关掉时那个服务不存在，
六行的 fiber 停在 `pending`，宿主就按「有行没激活」的口径报一条 warning。**实例照常启动、界面照常工作、
开回主行立刻恢复**——这是设计生效的证明，不是故障。

**为什么不去消除这条提示**：唯一能少报一条的办法是放弃服务依赖、改用"主行先立一个进程内标志、组件行检查它"。
那条路走不通：loader 用 `Promise.all` 并发创建各行，谁先 `apply` 没有保证，靠顺序的门会**随机失效**。
宁可留一条措辞不准确的 warning（而且界面上的行状态是准确的：「等待依赖」），也不要一个有时管用有时不管用的总闸。

**界面侧的事实**（2026-10-16 实测；那天是四行结构，此后先加过一个合用的 observe 行，再拆成 notify 与 cost 两行，之后又加了 approve）：关掉主行后插件列表显示 `共 4 个 · 1 已停用`（现在是七行，会显示 `共 7 个`），主行「已关闭」，
六个组件行「**等待依赖**」而它们自己的开关仍是开着的——两级开关如实呈现；六条组件探针与 `/sessions` 全部 401，
与未知路由的响应逐字相同（一个路由都没注册）。

**浏览器端的开关同样只能「先探测、后注册」**：槽位一旦注册就不能在运行中卸载，所以客户端在挂载时先把六条组件探针各拉一次（`GET /api/besket/session/status`、`.../turn/status`、`.../restart/status`、`.../notify/status`、`.../cost/status`、`.../approve/status`），探不到就不注册对应槽位、也不订阅完成事件（铃声与系统通知一起下线）；方向永远是「少显示」——宁可少一个入口，也不要留一个点了报错的按钮。这条对 notify 与 cost 两行尤其重要：它们的功能全在浏览器里，host 端没有可回退的路由，判据只能来自各自的探针（见 AGENTS.md 3.11、3.12）。
