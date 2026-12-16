# 多仓库 AGENTS.md 怎么维护：调研与落地方案

> 调研日期：2026-11-03。对象：本机 DSH `0.2.1-rc.5` + 本机 15 个带 `AGENTS.md` 的仓库。
> 方法：读 DSH 安装包源码（`dsh-agent-instructions`）+ 本地实测统计 + 三个方向的网络调研（见 §8）。
> 文中 `$DSH_HOME` 指 `~/.dsh`，`~/.agents` 指共享 agent 配置根（可用 `DSH_AGENTS_HOME` 覆盖）。

---

## 0. 一页结论

1. **DSH 原生就支持「通用规则只维护一份」**：用户全局链 `$DSH_HOME/AGENTS.md` → `~/.agents/AGENTS.md`，再叠加「git 根 → 当前目录」每一层的 `AGENTS.md` / `AGENTS.local.md`。不需要第三方工具。
2. **但你现在的文件已经吃满预算**：`dsh-agent-control` 33KB + `AGENTS.local.md` 20KB = 53KB，`dsh-plan-act-accept` 单份 53.7KB。预算是**整条链合计 65536 字节**，超限时**先整份省略更宽泛的文件**（全局最先被丢）。此时直接加 12KB 全局规则，全局规则会静默消失。
3. **生态没有跨工具的 import 标准**：Claude Code / Copilot CLI / Gemini CLI 有 `@path` 导入，Codex 和 DSH 都没有；Codex 默认上限 32 KiB，你的 33KB 文件已经超了。
4. **工具只解决「分发」，不解决「拆分」**：没有任何工具能自动判断哪些条款是通用的。真正能跨仓库的只有 `agents-md-sync`（段级）和 `rulesync`（文件级合并）；ruler / agentmeld / agentsync 都是「单仓库多工具」。
5. **最小可行动作**（不装任何工具）：建 `$DSH_HOME/AGENTS.md`（≤12KB）→ 三个仓库删掉通用章 → 加一个字节预算校验脚本。预计每个仓库减重 9–19KB。

---

## 1. DSH 到底怎么加载 AGENTS.md（源码确认）

源码：`@deepseek-ai/dsh-agent-instructions` 的 `lib/index.js`（0.2.1-rc.5）。默认由 `dsh-base` 挂载，`maxBytes: 65536`。

### 1.1 加载顺序

| 顺序 | 位置 | 说明 |
| --- | --- | --- |
| 1 | `$DSH_HOME/AGENTS.md` | 所有项目生效；两个全局根内容相同时只渲染先出现的这份 |
| 2 | `~/.agents/AGENTS.md` | 同上；两个全局根都**没有** `.local` 叠加 |
| 3 | 「项目根 → 当前工作目录」每一层目录的 `AGENTS.md` / `CLAUDE.md` | 项目根 = 从 cwd 向上找到的第一个含 `.git` 的目录；找不到就回退 cwd |
| 4 | 同层目录的 `AGENTS.local.md` / `CLAUDE.local.md` | 叠加（不是覆盖），排在 `AGENTS.md` 之后，被视为更具体 |

含义：

- **仓库父目录的 `AGENTS.md` 不会被读**。把三个仓库放在同一个 `javaScripProjects/` 下，在仓库根开会话时，父目录那份不生效。
- **cwd 之下的子目录初始也不读**：只有本会话用 `read`/`write`/`edit` 成功碰过那个目录，下一次请求才追加；在 bash 里 `cd` 不算。
- **不支持 `@import` / include**：内容只做 `</system-reminder>` 转义后原样拼接。
- **symlink 会被跟随**（最终组件是软链时读目标），但 Windows 建链成本高，见 §3。
- 改完文件后，当前会话不会自动刷新；开新会话或重启最稳。

### 1.2 预算与降级（最容易踩的坑）

- `65536` 限制的是**渲染后的整条基线消息**，涵盖「全局 + 项目 + local」全部内容，不是单文件。
- 超限时：先尝试丢掉最宽泛的文件（从全局开始），保留「后缀」（最具体的）；只剩最具体一份仍超，就**截断**它的尾部（保留开头）。
- 注入文本顶部会出现 `Workspace instruction budget 65536 bytes: omitted …; truncated …` 警告，模型能看到哪些被丢。
- 单文件超过 `maxSourceBytes`（默认 1 MiB）才会整份忽略。
- 因此 `AGENTS.md:15` 的「宿主上限 65536 字节，超了整份不发」**不准确**，建议改成上面的降级语义。

### 1.3 预算红线（按当前实测推算）

| 组成 | 建议上限 | 理由 |
| --- | --- | --- |
| `$DSH_HOME/AGENTS.md` | 12 KB | 全局是「最宽泛」，超限第一个被丢 |
| 单仓 `AGENTS.md` + `AGENTS.local.md` | 48 KB | 与全局合计 ≤ 60KB，给框架文本和告警留余量 |
| 合计 | ≤ 60 KB | 硬上限 65536 |

---

## 2. 你的现状（本机实测）

### 2.1 分布

`~/Projects` 下共 15 个 `AGENTS.md`（含 2 个 30B 占位），跨 Node 插件、Java、前端、Markdown 工具、量化脚本。三份 DSH 仓库的规模：

| 仓库 | `AGENTS.md` | `AGENTS.local.md` | 合计 | 加 12KB 全局后 |
| --- | --- | --- | --- | --- |
| dsh-agent-control | 33.0 KB | 20.1 KB | 53.2 KB | 65.2 KB（贴线） |
| dsh-approval-gate | 27.4 KB | 5.5 KB | 32.9 KB | 44.9 KB（安全） |
| dsh-plan-act-accept | 53.7 KB | 无 | 53.7 KB | 65.7 KB（**超**） |

### 2.2 已经发生漂移（这就是手工维护的必然结果）

- 三个仓库的 H2 章节结构几乎同构（1 这是什么 / 2 结构 / 3 机制 / 4 版本耦合 / 5 环境 / 6 编码 / 7 提交 / 8 红线 / 9 自检 / 10 分支 / 11 版本号），说明是同一模板复制后各自改写。
- 但**正文几乎没有逐字相同的段落**（三仓完全相同的段落数为 0）；即使最像的「Git 提交规范」，B/C 两仓相似度也只有 0.5。
- 通用条款覆盖率参差：14 份里「中文/语言」11 份、「提交规范」8 份、「版本号」8 份、「编码约定」8 份、「隐私/凭据」6 份、「自检清单」5 份、「删除归档 trash」只有 3 份。
- 也就是说：`dsh-agent-control` 的 `trash/` 归档规则、`AGENTS.local.md` 约定、隐私检查，在另外两个 DSH 仓库里缺失或不同——**用户以为的「通用规则」并没有真的通用**。

### 2.3 按章节估算的「可外移」字节

| 仓库 | 通用型章节（编码/提交/红线/自检/分支/版本）占比 | 外移后预计 |
| --- | --- | --- |
| dsh-agent-control | 9.2 KB（28%） | 约 24 KB + local |
| dsh-approval-gate | 17.5 KB（64%） | 约 10 KB + local |
| dsh-plan-act-accept | 18.7 KB（35%） | 约 35 KB |

把三仓的通用章合并去重后，全局文件大约 **12–16 KB**，正好落在 §1.3 的建议区间；三仓合计降到约 55KB，预算安全。

---

## 3. 生态里有哪些思路

### 3.1 六类机制（按「能否跨仓库」排序）

| 机制 | 谁支持 | 跨仓库 | 主要坑 |
| --- | --- | --- | --- |
| **用户级全局文件** | DSH（`$DSH_HOME` / `~/.agents`）、Codex（`~/.codex/AGENTS.md`）、Claude Code（`~/.claude/CLAUDE.md` / `~/.claude/rules/`）、Copilot CLI（`$HOME/.copilot/`）、Cursor（`~/.cursor/rules`）、Gemini CLI（`~/.gemini/GEMINI.md`） | ✅ 所有仓库自动继承 | 只在本机，换机器/同事不复现 |
| **祖先目录拼接** | Codex、DSH、Gemini CLI、Copilot | ⚠️ 只能靠父目录（DSH 只到 git 根，父目录不读） | 规范矛盾（见 3.2） |
| **显式 `@path` 导入** | Claude Code、Copilot CLI、Gemini CLI | ✅（绝对/相对路径） | **Codex 和 DSH 都不支持** |
| **软链** | Claude Code（`.claude/rules`）、社区 SSW 规范 | ✅ 1:1 | Windows 需管理员/开发者模式；git 未开 `core.symlinks` 会 checkout 成文本 |
| **生成器 + CI 校验** | loom、rulesync、agents-md-sync | ✅ 生成到多仓 | 要维护生成器；生成物要提交 |
| **SaaS / 组织级** | RuleSync（rulesync.dev）、GitHub org instructions、Cursor Team Rules | ✅ | 平台锁定、账户依赖 |

### 3.2 一个必须知道的矛盾

`agents.md` 官网 FAQ 说「最近的一个 AGENTS.md 赢」，Codex 官方文档说「从根往下拼接、越近的越靠后所以覆盖前面」。这个矛盾在 `agentsmd/agents.md#53` 里被记录，截至 2026-04-30 仍 open。**所以不能假设「各仓 AGENTS.md 会自动带上父目录/兄弟仓库的通用规则」**——要么用用户级全局层，要么显式生成。

### 3.3 工具选型（只列真正相关的）

| 工具 | 星数 | 解决什么 | 对本场景 |
| --- | --- | --- | --- |
| `agents-md-sync`（trick77） | ★2 | 中央模板目录 + 每仓库 `.agents/*.md` addenda，段级拼接，`--check` 可做 CI 门禁 | **最贴合**，但只产 `AGENTS.md`、单人项目、>12KB 会告警 |
| `rulesync`（dyoshikawa） | ★1577 | 多源树合并（`--input-roots` 共享根 + 仓库 overlay）、多 `root: true` 文件拼接、可派生 `CLAUDE.md`/`.cursor`/copilot；`localRoot` → `AGENTS.local.md` | 能力最全，配置最重；派生多工具时首选 |
| `ruler` | ★2956 | 单仓库 `.ruler/` → 各工具 | global 只是「无本地 .ruler/ 时回退」，**不叠加**（issue #626） |
| `agentsync` / `agentmeld` | ★74 / 新 | 软链分发 | 原生 Windows 需开发者模式/管理员 |
| `sync-claude-md` / `oneharness` | 小 | 只补 `CLAUDE.md` 引用 / 两层转译 | 不解决多仓叠加 |
| RuleSync SaaS / `team-ai-sync` | — | 账户级拉取 / CI 向多仓提 PR | 整份覆盖，适合组织，不适合个人内网仓库 |

**三个硬结论**：

1. 没有工具能自动拆「通用 vs 专属」——这一步只能人工/模型做，工具只负责分发与校验。
2. 想「一份源、多仓、还能叠加专属段」：只 `AGENTS.md` 选 `agents-md-sync`；还要派生多工具选 `rulesync`；两者不要同时用（都会写 `AGENTS.md`）。
3. Windows 上软链方案直接排除（SSW 规范也这么建议）。

---

## 4. 方案对比

| | A 原生分层（推荐） | B 共享仓 + 生成器 | C 生成器 + CI 门禁 | D 软链 |
| --- | --- | --- | --- | --- |
| 做法 | 全局 `$DSH_HOME/AGENTS.md` + 各仓瘦身 | `agents-md-sync` / `rulesync` 从共享仓生成 | B + 重生成 diff 失败即红 | 各仓 `AGENTS.md` 链到共享文件 |
| 改动量 | 小（只改文本） | 中（加配置 + 生成物） | 中偏大 | 小 |
| 可提交、换机器可复现 | ❌（全局文件不在仓库里） | ✅ | ✅ | ✅ |
| 多工具 | 需各自配全局层 | ✅（rulesync） | ✅ | 部分 |
| 预算可控 | ✅ | ✅ | ✅（可加断言） | ✅ |
| Windows | ✅ | ✅ | ✅ | ❌ |
| 适用 | 单人、本机、只 DSH | 要提交/多工具/多人 | 团队、强约束 | 不推荐 |

**推荐组合**：**A 打底，B 作为「需要提交/多工具」时的升级**。两者不冲突：A 的全局文件可以同时是 B 的共享源（放进 dotfiles 仓库，再软链或生成）。

---

## 5. 推荐落地（三阶段）

### 阶段 1（今天，30–60 分钟）：三层拆分

1. **建 `$DSH_HOME/AGENTS.md`**（约 8–12KB），只放真正跨仓库通用的东西。骨架如下（缩进块）：

       # 所有仓库通用规则（全局）

       > 本文件对所有项目生效。项目自己的 AGENTS.md 更具体，冲突时以项目为准。
       > 这里只写「换任何仓库都不变」的规则；技术栈与目录结构写到项目文件。

       ## 语言与沟通
       ## 文件与删除（trash/ 归档）
       ## Git 提交规范（类型、英文标题、72 字符）
       ## 隐私与凭据红线
       ## 文档维护（AGENTS.md / AGENTS.local.md 的分工）
       ## 完成前自检（通用四条）
       ## 若本仓库是 DSH 插件项目（版本号 <harness>-v<plugin>、发布流程要点）

   「DSH 插件」那一节用**显式适用条件**写在标题里：模型会按仓库性质判断，Java/前端仓库不会误用；篇幅小（约 2KB），可以接受。

2. **三个 DSH 仓库删掉已外移的通用章**，在文件开头留一句「通用规则见全局 `AGENTS.md`（`$DSH_HOME`），本文件只写本仓专属」。建议保留的：这是什么、仓库结构、关键机制、版本耦合、命令、专属自检。

3. **控制 `AGENTS.local.md`**：它也在同一预算里。`dsh-agent-control` 的 20KB 建议压到 6–8KB（本机环境、沙箱怪癖、发布记录这类可以移到仓库外的笔记）。

4. 用一个 20 行的脚本核对预算（可以放进仓库 `scripts/check-agents-budget.mjs`）：读取本机全局文件 + 仓库 `AGENTS.md` + `AGENTS.local.md`，打印各自字节与合计，超过 60KB 退出码 1。

### 阶段 2（本周）：逐仓拆分

| 仓库 | 外移 | 保留 |
| --- | --- | --- |
| dsh-agent-control | §7 编码约定里的通用条、§8 Git 提交规范全文、§9 的通用红线 | §1–4、§5 的 harness 相关、§6、§9 的插件专属自检 |
| dsh-approval-gate | §6 编码约定、§7 提交规范、§10 分支开发流程（8.6KB，大部分通用）、§11 版本号规范、§8 红线 | §1–5、§9 的插件专属检查 |
| dsh-plan-act-accept | §6–§11 全部通用章（约 18.7KB），§4 版本耦合里与具体插件无关的部分 | §1–3、§4 的插件特定项、§5 的环境细节 |

外移后预计：agent-control 约 24KB、approval-gate 约 10KB、plan-act 约 35KB；加全局 12KB 后最大约 47KB，预算安全。

### 阶段 3（需要时）：生成器 + CI

- **只用 DSH、只自己维护** → 阶段 1 就够了，不要引入工具。
- **要把规则提交进仓库、换机器可复现** → 新建一个 `agent-rules` 仓库（只放 `shared/*.md`），用 `agents-md-sync`（只产 `AGENTS.md`）或 `rulesync`（还要产 `CLAUDE.md`/`.cursor` 时）生成到各仓，生成物提交。
- **要防漂移** → 照抄 `rjwalters/loom` 的模式：生成器 + CI 里「重生成 → diff → 不一致就红」。同时把字节预算断言加进去。

---

## 6. 风险与边界

1. **全局文件对本机所有项目生效**，包括与这几个仓库无关的仓库；所以它必须真的通用，且写清「项目优先」。
2. **全局文件不在版本控制里**；哪天换机器就没了。要可复现就放进 dotfiles / `agent-rules` 仓库，再软链到固定路径（同一文件系统内，DSH 会跟随软链）。
3. **超预算时全局先被丢**：这是本方案最大的坑，必须先瘦身再建全局文件。
4. **Codex 用户额外注意**：默认 `project_doc_max_bytes = 32768`；`dsh-agent-control` 的 33KB 已超，Codex 会截断（通常是尾部自检/红线）。要么调大，要么瘦身。
5. **DSH 改文件不热更新**：改完 `AGENTS.md` 后开新会话或重启实例；同会话内只有用编辑工具碰过文件才可能刷新。
6. **不要依赖 `.agentroot` 分组方案**：它需要把 profile 的 `projectRootMarkers` 改成 `['.agentroot']` 并在分组根放 marker，等于让所有仓库都换根；收益（DSH 插件共用段）用「全局文件里的适用小节」或生成器就能拿到，不值得改宿主配置。

---

## 7. 未验证

- 本机未实际创建 `$DSH_HOME/AGENTS.md` 验证注入（改动会影响所有项目，留待用户确认后做）；机制来自源码 + 包内文档。
- `AGENTS.local.md` 是否也受「全局先省略」影响：从源码看在同一候选链里，推断是；未单独实测。
- Claude Code 是否读 `~/.claude/AGENTS.md`：文档只写 `~/.claude/CLAUDE.md` 与 `~/.claude/rules/`，未把 `AGENTS.md` 放进用户级；跨工具共享时以文档为准。
- `rulesync` 的 `--targets agentsmd` 是否直接支持：README 只列了部分 target，未逐一验证。

---

## 8. 调研产物与来源

- [DSH 加载机制（源码 + 本地 API 五场景实测）](dsh-context-loading.md)
- [生态、规范与社区实践](ecosystem-patterns.md)
- [同步工具选型](sync-tools.md)

主要外部来源：

- AGENTS.md 规范：https://agents.md/ ；issue #53：https://github.com/agentsmd/agents.md/issues/53
- Codex：https://learn.chatgpt.com/codex/guides/agents-md.md
- Claude Code：https://code.claude.com/docs/en/memory.md
- Copilot CLI：https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions
- Cursor：https://cursor.com/docs/rules.md
- Gemini CLI：https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/gemini-md.md
- loom（生成器 + CI 校验）：https://github.com/rjwalters/loom
- steipete/agent-scripts（单真源 + 全局软链 + 下游指针）：https://github.com/steipete/agent-scripts
- SSW symlink 规范（Windows 警告）：https://www.ssw.com.au/rules/symlink-agents-to-claude
- rulesync：https://github.com/dyoshikawa/rulesync
- agents-md-sync：https://github.com/trick77/agents-md-sync
- ruler：https://github.com/intellectronica/ruler
