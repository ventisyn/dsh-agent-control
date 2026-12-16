# AGENTS.md 跨仓库共享规则调研（规范、加载规则、社区做法）

> 调研时间：**2026-11-03**（抓取日为证；AGENTS.md 生态半年就有一次大改，引用前先确认页面未过期）
> 范围：AGENTS.md 官方规范与各工具真实加载规则、跨仓库共享通用规则的社区做法、可参考的公开仓库结构。
> 所有结论附 URL 或仓库内文件:行号；未核实的说法单独放进 §6。

---

## 0. 结论先行

1. **没有「一处 import 就自动继承」的标准机制。** 生态里实际只有四类机制：①用户级全局配置层（`~/.codex/AGENTS.md`、`~/.claude/rules/`、`$HOME/.copilot/...`、`~/.cursor/rules`、`~/.gemini/GEMINI.md`）；②祖先目录拼接（Codex / Gemini CLI / Copilot）；③显式导入（Claude Code、Copilot CLI、Gemini CLI 有 `@` 导入；Codex **没有**）；④脚本同步 / 生成。证据：`https://learn.chatgpt.com/codex/guides/agents-md.md`、`https://code.claude.com/docs/en/memory.md`、`https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions`、`https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/gemini-md.md`。

2. **官方规范与最大实现互相矛盾，不能只信 agents.md 网站。** 网站说「只有最近的一个 AGENTS.md 生效、最近的赢」，Codex 官方文档说「从根往下拼接、越近的越靠后所以覆盖前面的」。这个矛盾在 agentsmd/agents.md 的 issue #53 里被明确记录，截至 2026-04-30 仍 open。证据：`https://agents.md/`（FAQ「What if instructions conflict? The closest AGENTS.md to the edited file wins」）、`https://github.com/agentsmd/agents.md/issues/53`、`https://learn.chatgpt.com/codex/guides/agents-md.md`（Merge order 一段）。

3. **「通用规则只维护一份」的最省事落点是用户级配置，而不是仓库内文件。** Codex 的 `~/.codex/AGENTS.md`、Claude Code 的 `~/.claude/CLAUDE.md` 与 `~/.claude/rules/`、Copilot CLI 的 `$HOME/.copilot/copilot-instructions.md`、Cursor 的 `~/.cursor/rules`（Windows `%USERPROFILE%\.cursor\rules`）、Gemini CLI 的 `~/.gemini/GEMINI.md` 都会被无条件加载。放进这里，仓库 AGENTS.md 就只剩专属规则，且各仓自动继承。证据：同上四个文档 + `https://cursor.com/help/customization/rules.md`（Where are rules stored）。

4. **需要「可提交、可给别人复现」时，首选 AGENTS.md 单真源 + 各仓薄适配层，不要复制正文。** Claude Code 官方给了 `@AGENTS.md` 导入与 `~/.claude/rules/` 两条免复制路径；Copilot CLI 支持在 `AGENTS.md`/`CLAUDE.md`/`copilot-instructions.md` 里用 `@相对路径` 导入；Gemini CLI 支持 `@file.md`。SSW 的团队规则把这条写成规范：仓库里只放 `AGENTS.md`，不要并排放 `CLAUDE.md`。证据：`https://code.claude.com/docs/en/memory.md#share-one-file-with-other-coding-tools`、`https://www.ssw.com.au/rules/symlink-agents-to-claude`。

5. **Windows 上不要依赖仓库内 symlink。** Claude Code 文档明说：仓库里提交的 symlink 在 Windows 上需要管理员权限或开发者模式，且 git 未开 `core.symlinks` 时会 checkout 成一行普通文本；Claude 的 Edit/Write 工具还会拒绝穿过 symlink 写文件。SSW 规则同样警告：Windows 克隆会把 `CLAUDE.md` 符号链接变成一行文本。证据：`https://code.claude.com/docs/en/memory.md#share-one-file-with-other-coding-tools`、`https://www.ssw.com.au/rules/symlink-agents-to-claude`。

6. **体积是硬约束，拆分不是审美问题。** Codex 默认 `project_doc_max_bytes = 32768`（32 KiB），拼接总量到上限就停止添加；本仓库 `AGENTS.md` 已 **33036 字节**（超过 Codex 默认上限），本文件自己也写着宿主注入上限 65536 字节、超了整份不发。证据：`https://learn.chatgpt.com/codex/guides/agents-md.md`（project_doc_max_bytes）、本仓库 `AGENTS.md:15`、实测 `AGENTS.md` 33036 字节（`AGENTS.local.md` 20119 字节，已被 `.gitignore:9` 忽略）。

7. **防漂移只能靠「生成 + CI 重新生成并 diff」。** 公开仓库 rjwalters/loom 把 `AGENTS.md` 从 `CLAUDE.md` 的 `agents-md:include` 标记区间生成，CI 用 `scripts/check-agents-md-sync.sh` 重跑生成器并 diff，过期就红。这是目前找到的唯一「机器强制单源」范例。证据：`https://raw.githubusercontent.com/rjwalters/loom/main/scripts/check-agents-md-sync.sh`、`https://raw.githubusercontent.com/rjwalters/loom/main/defaults/scripts/generate-agents-md.sh`。

---

## 1. 规范层：官方怎么说，实际怎么跑

### 1.1 agents.md 官方规范

- 定位：一份给 agent 的 README；格式就是普通 Markdown，**没有必填字段**。来源：`https://agents.md/`（FAQ「Are there required fields? No.」）。
- 层级：大 monorepo 用嵌套 AGENTS.md，「agent 自动读目录树上最近的一个，最近的优先（closest one takes precedence）」；官网举例「OpenAI 主仓库当时有 88 个 AGENTS.md」。来源：`https://agents.md/`（How to use 第 4 条）。
- 冲突：FAQ 原文「The closest AGENTS.md to the edited file wins; explicit user chat prompts override everything」。来源：`https://agents.md/`。
- 迁移旧文件名：官方给的是 `mv AGENT.md AGENTS.md && ln -s AGENTS.md AGENT.md`（符号链接做向后兼容）。来源：`https://agents.md/`（FAQ「How do I migrate existing docs to AGENTS.md?」）。
- 仓库本身（agentsmd/agents.md）的 README 只有样例与网站说明，**没有**定义 import / include 语法。来源：`https://raw.githubusercontent.com/agentsmd/agents.md/main/README.md`。
- 受 Linux Foundation 下的 Agentic AI Foundation 托管（官网 About 段）。

### 1.2 issue #53：规范与实现矛盾（关键证据）

`https://github.com/agentsmd/agents.md/issues/53`（2025-09-11 提出，至 2026-04-30 仍 open，5 条评论）：

- 提问者质疑：网站说「最近的优先」，那根目录与最近的文件是**都读并合并**，还是只读最近的？
- 评论 `rossng`（2026-04-28）给出决定性对照：Codex 官方文档的说法与网站相反 ——「Codex concatenates files from the root down, joining them with blank lines. Files closer to your current directory override earlier guidance because they appear later in the combined prompt.」
- 同一线程 `HipsterZipster` 指出 GitHub Copilot 在多根 VS Code 仓库里会自动读多个 AGENTS.md；`zikajk` 指出「当前目录上面可能有很多 AGENTS.md」，靠「第一行写 Read root AGENTS.md first」不可靠。
- 关联 issue #39 的评论把问题说得更透：`sparr` 描述自己 `~/src/CLAUDE.md` → `~/src/games/Gamename/CLAUDE.md` → `.../mods/CLAUDE.md` 的逐级继承需求，指出 **AGENTS.md 标准没有一致机制实现这种继承**，只能手动写 `../CLAUDE.md` 引用，且「没有保证 agent 会顺着链接读」。`tmccombs` 提议用 frontmatter 声明自动 include 祖先文件，`ecki` 回复现状只能手动引用顶层文件。来源：`https://github.com/agentsmd/agents.md/issues/39`。

**对本场景的含义**：不能假设「各仓 AGENTS.md 会自动带上通用规则」。要么用用户级配置层（工具保证加载），要么显式写指针/导入（Claude/Copilot/Gemini 会展开，Codex 不会）。

### 1.3 各工具真实加载模型总表

| 工具 | 用户级（跨仓生效） | 仓库级发现范围 | 层级/合并语义 | 导入语法 | 排除/开关 |
| --- | --- | --- | --- | --- | --- |
| **OpenAI Codex** | `$CODEX_HOME/AGENTS.override.md` 或 `AGENTS.md`（默认 `~/.codex/`，只取第一个非空） | 从项目根（通常 git root）走到 cwd，逐目录查 `AGENTS.override.md` → `AGENTS.md` → `project_doc_fallback_filenames` | **拼接**：从根往下，空行分隔，近的靠后=覆盖；总量受 `project_doc_max_bytes`（默认 32 KiB）截断 | **无**（文档未提供 import） | `AGENTS.override.md` 覆盖同名；`project_doc_fallback_filenames` 自定义文件名 |
| **Claude Code** | Managed policy → `~/.claude/CLAUDE.md` → 项目 `CLAUDE.md`/`.claude/CLAUDE.md` → `CLAUDE.local.md`；另有 `~/.claude/rules/` | 工作目录及以上全部加载；子目录按需（Read 到该目录文件时） | 从宽到窄依次进上下文；**不互相覆盖**，冲突时「可能任选其一」 | `@path/to/file`，相对/绝对，最多递归 4 跳 | `claudeMdExcludes`；Project instructions 可设 `claude-md-and-agents-md` / `claude-md` / `managed-only` |
| **GitHub Copilot CLI** | `$HOME/.copilot/copilot-instructions.md`；`$HOME/.copilot/instructions/**/*.instructions.md`；`COPILOT_CUSTOM_INSTRUCTIONS_DIRS` 追加目录 | 仓库根、cwd、中间目录、正在处理文件路径上嵌套目录 | **合并**，去掉完全相同的重复项；**不定义一般优先级**，「避免冲突」 | `@相对路径`（仓库内），仅限 `copilot-instructions.md`/`AGENTS.md`/`CLAUDE.md`；绝对路径与 `~/` 不加载；`GEMINI.md` 不展开 | `/instructions` 逐文件启用禁用 |
| **VS Code Copilot** | `~/.copilot/instructions`（Copilot）、`~/.claude/rules`（Claude harness） | 仓库根 + cwd + 中间目录；嵌套需 `chat.useNestedAgentsMdFiles` | **附加式（additive）**；官方明确「不要依赖文件顺序/优先级」 | 用 Markdown 链接 / 说明让 agent 自己去读 | `chat.useAgentsMdFile`；monorepo 用 `chat.useCustomizationsInParentRepositories` |
| **Cursor** | User Rules（账号级，同步）；`~/.cursor/rules`（机器级，不同步）；Team Rules（团队，服务端） | 项目根 `AGENTS.md` 自动读；`.cursor/rules/*.mdc` | 冲突优先级 **Team Rules > Project Rules > User Rules**；AGENTS.md 与 CLAUDE.md 都被读 | 规则里 `@file` 只是提示 agent 去读，**不内联** | `.cursorrules` 属 legacy |
| **Gemini CLI** | `~/.gemini/GEMINI.md` | workspace 目录及其父目录；工具访问某目录时 JIT 扫描该目录到 trusted root | **全部拼接**后随每次 prompt 发送 | `@file.md`（相对/绝对），Memory Import Processor | `context.fileName` 可改成 `["AGENTS.md", ...]` |

证据（逐行）：Codex `https://learn.chatgpt.com/codex/guides/agents-md.md`；Claude `https://code.claude.com/docs/en/memory.md`；Copilot CLI `https://raw.githubusercontent.com/github/docs/main/content/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions.md`；VS Code `https://code.visualstudio.com/docs/agent-customization/custom-instructions.md`；Cursor `https://cursor.com/docs/rules.md` + `https://cursor.com/help/customization/rules.md`；Gemini `https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/gemini-md.md`。

---

## 2. 逐工具细节（可直接照做/照抄的句子）

### 2.1 Codex：拼接 + override + 32 KiB 上限

官方「How Codex discovers guidance」三步（`https://learn.chatgpt.com/codex/guides/agents-md.md`）：

1. Global scope：`~/.codex`（或 `CODEX_HOME`）下 `AGENTS.override.md` 优先，否则 `AGENTS.md`；**只用该层第一个非空文件**。
2. Project scope：从项目根走到 cwd，每个目录依次看 `AGENTS.override.md`、`AGENTS.md`、`project_doc_fallback_filenames`；**每个目录最多一个**。
3. Merge order：**从根往下拼接**，空行分隔，近的靠后覆盖；跳过空文件；总大小限制 `project_doc_max_bytes`（默认 32 KiB）。

落地要点：

- 通用规则放 `~/.codex/AGENTS.md` 即可被所有仓库继承，这是 Codex 下最省事的「一份」。
- 仓库内专属规则写 `AGENTS.md`；要临时压过某目录的规则用 `AGENTS.override.md`（同目录 `AGENTS.md` 被忽略）。
- 本仓库 `AGENTS.md` 33036 字节 > 32768 字节默认上限：不调大 `project_doc_max_bytes`（官方示例给到 65536）就会被截断，而截断通常发生在文件尾部（自检清单/红线那一段）。
- 官方还给了 `project_doc_fallback_filenames = ["TEAM_GUIDE.md", ".agents.md"]` 的例子，用于兼容历史文件名。

### 2.2 Claude Code：层级 + `@import` + symlink 审批 + `~/.claude/rules/`

`https://code.claude.com/docs/en/memory.md`：

- 位置与顺序（从宽到窄）：Managed policy → `~/.claude/CLAUDE.md` → `./CLAUDE.md` 或 `./.claude/CLAUDE.md` → `./CLAUDE.local.md`；「工作目录之上的 CLAUDE.md/CLAUDE.local.md 在启动时加载；子目录的按需加载」。
- 用户级规则目录 `~/.claude/rules/`：**每个项目都生效**；加载早于项目规则，二者「谁都不覆盖谁」，冲突时可能任选，所以要求两边保持一致。
- `@path/to/import`：相对路径以**包含 import 的那个文件**为基准，不是工作目录；最多递归 4 跳；含空格的路径要反斜杠转义，引号包起来反而不会被导入。
- symlink：`.claude/rules/` 支持 symlink，用于「维护一套共享规则、链进多个项目」；**指向工作目录之外的 symlink 视为 external import，每个项目要批准一次**；不想被弹窗就放 `~/.claude/rules/`。
- AGENTS.md 支持（v2.1.277+）：默认**只有**工作目录及以上没有任何 `CLAUDE.md`/`.claude/CLAUDE.md`/`CLAUDE.local.md` 时才读 `AGENTS.md`；读多个目录层的 `AGENTS.md`；`AGENTS.md` 里的 `@path` 也会展开；不读 `AGENTS.local.md`、`AGENTS.override.md`、`.agents/` 目录。
- 推荐写法（官方「Share one file with other coding tools」）：`CLAUDE.md` 第一行 `@AGENTS.md`，Claude 专属内容写 import 之后；或 `ln -s AGENTS.md CLAUDE.md`，但 Windows 场景官方建议改用 import。

### 2.3 GitHub Copilot：CLI 与 VS Code 是两套规则

**Copilot CLI**（`https://raw.githubusercontent.com/github/docs/main/content/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions.md`）：

- 标准位置 = 仓库根、cwd、二者之间的中间目录、以及它正在处理的文件路径上嵌套的目录。
- 认识 `AGENTS.md`、`CLAUDE.md`（含 `.claude/CLAUDE.md`）、`GEMINI.md`、`.github/copilot-instructions.md`、`.github/instructions/**/*.instructions.md`。
- `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`（逗号分隔目录）可追加额外 `AGENTS.md` 与 `*.instructions.md` —— 这是 Copilot 侧的「共享目录」通道。
- 多文件「合并 + 去重，不定义一般优先级，避免冲突」。
- `@相对路径` 导入在 `.github/copilot-instructions.md`/`AGENTS.md`/`CLAUDE.md` 中生效，**必须留在仓库内**；绝对路径与 `~/` 不加载；`GEMINI.md` 与 `*.instructions.md` 不展开导入。
- `/instructions` 可查当次会话发现了哪些文件。

**VS Code 内 Copilot**（`https://code.visualstudio.com/docs/agent-customization/custom-instructions.md`）：

- 官方原话：「`AGENTS.md` is not specific to Codex. It is a cross-agent format… If your team uses multiple harnesses, use a shared format that they all support when possible. When you need separate files, keep shared requirements consistent and avoid contradictory copies.」
- 冲突章节原话：「Applicable instruction sources are additive. Do not depend on a file order or precedence rule to resolve conflicts because discovery and merge behavior can differ by harness.」
- 嵌套 AGENTS.md 需要同时开 `chat.useAgentsMdFile` 与 `chat.useNestedAgentsMdFiles`（后者默认关）；monorepo 父仓库发现用 `chat.useCustomizationsInParentRepositories`。
- 组织级共享：GitHub organization instructions（`github.copilot.chat.organizationInstructions.enabled`），additive 到 user 与 repository 之上。

### 2.4 Cursor：AGENTS.md 是 .cursor/rules 的简替，另有账号级/团队级

`https://cursor.com/docs/rules.md` + `https://cursor.com/help/customization/rules.md`：

- 四种规则：Project Rules（`.cursor/rules/*.mdc`，必须 `.mdc`，纯 `.md` 被忽略）、User Rules（账号级，跨设备同步）、Team Rules（Team/Enterprise，服务端下发）、AGENTS.md（根目录普通 markdown，自动读取）。
- `.cursor/rules` 里的 `@file` 只是「告诉 agent 去哪看」，**不会内联进 prompt**；必须一直在上下文里的内容要写进规则正文。
- 冲突优先级：**Team Rules > Project Rules > User Rules**。
- Cursor 也读 `CLAUDE.md`，且「和读 AGENTS.md 一样」—— 这意味着 Claude 专属规则会泄漏进 Cursor 会话（SSW 用这条劝人别并排放 `CLAUDE.md`）。
- 机器级共享目录 `~/.cursor/rules`（Windows `%USERPROFILE%\.cursor\rules`），不同步到账号。

> 注：本页（2026-11-03 抓取）**没有**描述嵌套 AGENTS.md 的合并规则；二手文章称 Cursor 已支持 nested 且「更深层优先」，未在官方正文核实，见 §6。

### 2.5 Gemini CLI：三层拼接 + `@import` + 文件名可换

`https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/gemini-md.md`：

- 三层：①`~/.gemini/GEMINI.md`（全局）；②workspace 目录及其父目录里的 `GEMINI.md`；③JIT：工具访问某目录时扫描该目录到 trusted root。
- 全部内容**拼接**后随每次 prompt 发送；footer 显示加载文件数。
- `@file.md` 导入（相对/绝对），见 Memory Import Processor。
- `settings.json` 的 `context.fileName` 可设数组：`["AGENTS.md", "CONTEXT.md", "GEMINI.md"]` —— 官方支持直接把 AGENTS.md 当 context 文件。

---

## 3. 跨仓库共享通用规则的社区做法（B 线）

| 做法 | 代表证据 | 适合 | 主要坑 |
| --- | --- | --- | --- |
| 用户级配置层 | Codex `~/.codex/AGENTS.md`、Claude `~/.claude/rules/`、Copilot `$HOME/.copilot/...`、Cursor `~/.cursor/rules`、Gemini `~/.gemini/GEMINI.md` | 单人本机、多仓 | 不随仓库走；换机器/同事不复现 |
| 仓库内 symlink | Claude 文档「Share rules across projects with symlinks」；SSW 规则（skills 目录 symlink） | 同一台机器、macOS/Linux | Windows 权限 + git checkout 变文本；Claude 对工作区外 symlink 要一次批准 |
| `@import` / 指针文本 | Claude `@AGENTS.md`；Copilot CLI `@相对路径`；Gemini `@file.md`；steipete 的 `READ <path> BEFORE ANYTHING` 指针 | 需要提交进 git、跨机器 | Codex 不支持导入；纯文字指针「不保证 agent 会去读」 |
| 生成器 + CI 校验 | rjwalters/loom 的 `generate-agents-md.sh` + `check-agents-md-sync.sh` | 团队、强约束 | 要维护生成器；生成物是签入产物 |
| 同步 CLI（npm） | `agent-sync-cli`（规则配置驱动，递归 AGENTS.md→CLAUDE.md symlink）；`@googlarz/agents-sync`（从单一 AGENTS.md 生成 11 种工具文件） | 工具种类多、想自动化 | 多一层依赖；生成内容质量取决于提示词/模板 |
| 组织级/团队级 | GitHub organization instructions；Cursor Team Rules | 组织内多仓 | 平台锁定（GitHub / Cursor） |
| git submodule | steipete/agent-scripts：submodule 场景「在每个子仓库里重复指针检查，推送后再 bump 父仓库 SHA」 | 共享仓库作为 submodule 引入 | 子仓库各自提交，漂移检测成本高 |

### 3.1 symlink：SSW 的团队规范（最完整的一份社区建议）

`https://www.ssw.com.au/rules/symlink-agents-to-claude`（作者 Gordon Beeming 等，最近更新 2026-09-28）：

- 主张：**只保留 `AGENTS.md`**，不要并排放 `CLAUDE.md`；因为 Claude Code v2.1.277+ 默认只在没有 `CLAUDE.md`/`.claude/CLAUDE.md`/`CLAUDE.local.md` 时才读 AGENTS.md，多放一个反而让 Claude 忽略 AGENTS.md。
- 需要 Claude 专属内容时，`CLAUDE.md` 顶部写 `@AGENTS.md`，而不是 symlink；理由：Windows 克隆会把 symlink 变成一行文本。
- `.claude/skills/` 用 `ln -s ../.agents/skills .claude/skills` 指向唯一真源（Skills 是唯一还没被跨工具标准化的缺口）。
- 明确风险图：多份手维护副本 = 漂移 = 不同工具行为不一致。

### 3.2 指针式 + 全局面板（steipete 个人多仓方案）

`https://github.com/steipete/agent-scripts`（README「Agent Instructions」）：

- 真源：该仓库的 `AGENTS.MD`（18982 字节，实测抓取），放「hard rules」。
- 全局建立链接（由 `scripts/sync-skills` 维护）：
  - `~/.codex/AGENTS.md -> ~/Projects/agent-scripts/AGENTS.MD`
  - `~/.claude/CLAUDE.md -> ~/Projects/agent-scripts/AGENTS.MD`
  - `~/.claude/AGENTS.md -> ~/Projects/agent-scripts/AGENTS.MD`
- 下游仓库用指针式 `AGENTS.MD`：`READ ~/Projects/agent-scripts/AGENTS.MD BEFORE ANYTHING (skip if missing).`，**仓库专属规则写在这行指针下面**，README 明说「Do not copy the shared blocks into downstream repos」。
- 同步纪律：先拉共享仓 → 确认每个目标仓以指针开头 → 保留指针以下的本地规则 → 只在「必须逐字节一致」时才双向复制 helper。
- submodule 场景：在每个子仓库里重复指针检查，推送后再 bump 父仓的 submodule SHA。

### 3.3 生成器 + CI 漂移校验（loom）

`https://github.com/rjwalters/loom`：

- `defaults/scripts/generate-agents-md.sh`：从 `defaults/.loom/CLAUDE.md` 里 `<!-- agents-md:include:start -->` / `<!-- agents-md:include:end -->` 标记区间抽取正文，套上 AGENTS.md 专属头尾，生成 `defaults/.loom/AGENTS.md`。脚本对标记做完整性校验（嵌套 start、end-before-start、未闭合、无标记 → exit 2）。
- `scripts/check-agents-md-sync.sh`：重跑生成器到 stdout，与签入文件 `diff -u`；不一致就 FAIL 并打印「重新生成并提交」的指引。脚本头部注释写明动机：「keeping instructions single-source（issue's own non-goal: no hand-maintained AGENTS.md）」。
- CI 里以「component: AGENTS.md Sync Check」步骤常驻（`.github/workflows/ci.yml`，`run: bash scripts/check-agents-md-sync.sh`）。
- 同仓另有 `check-claude-md-budget` 一类的「体积预算」检查步骤（CI 里可见，脚本路径在本次抓取的 main 分支未命中，见 §6）。

### 3.4 同步/生成工具（npm）

- `agent-sync-cli`（npm）：`agent-sync sync` 按配置规则同步；示例规则 `agents-to-claude`（`source: AGENTS.md`, `target: CLAUDE.md`, `recursive: true`, `type: file`）与 `claude-skills-to-github`（目录 symlink）；有 `validate` 子命令。来源：`https://registry.npmjs.org/agent-sync-cli`（readme）。
- `@googlarz/agents-sync`（npm，latest 1.8.1）：把单一 `AGENTS.md` 生成到 11 种工具文件（`.cursorrules`、`GEMINI.md`、`copilot-instructions.md` …），readme 里点名 anthropics/claude-code#6235（AGENTS.md portability）作为动机。来源：`https://registry.npmjs.org/@googlarz/agents-sync`。
- 两者都属「生成器派」，区别是前者用 symlink/复制，后者用 LLM 生成。

### 3.5 组织级 / 团队级共享

- GitHub organization instructions：Copilot 会话自动带组织级指令，additive 到 user/repository 之上；开关 `github.copilot.chat.organizationInstructions.enabled`。来源：`https://code.visualstudio.com/docs/agent-customization/custom-instructions.md`（Share custom instructions across teams）+ `https://docs.github.com/en/copilot/reference/custom-instructions-support`。
- Cursor Team Rules：Team/Enterprise 在 dashboard 管理，可强制（enforced）或可选（optional），支持 glob，同步到成员；冲突优先级最高。来源：`https://cursor.com/help/customization/rules.md`。

---

## 4. 真实公开仓库参考结构（C 线）

### 4.1 steipete/agent-scripts —— 单真源 + 全局 symlink + 下游指针

结构（据 README）：

```
agent-scripts/AGENTS.MD        # 唯一真源（hard rules）
agent-scripts/skills/          # 共享 skills
scripts/sync-skills            # 建全局链接、清理失效链接、去重（agent-scripts > manager > codex-local）
每个下游仓库/AGENTS.MD         # 第一行 READ pointer，下面写本仓专属
```

值得抄的点：把「共享规则」和「本仓规则」在**同一个文件里用指针位置切分**（指针以上是共享语义，指针以下是本地语义），并且用一个幂等脚本管理全局链接。来源：`https://github.com/steipete/agent-scripts`。

### 4.2 we-promise/sure —— 多 harness 入口适配表（最贴近本议题）

`https://raw.githubusercontent.com/we-promise/sure/5ed9103303417f4ea99111cef4be7e3b7cde578f/docs/llm-guides/harness-adapters.md`：

| Harness | 入口 | 加载行为 |
| --- | --- | --- |
| AGENTS 兼容工具 | `AGENTS.md` | 读根指令 + 按需读链接指南 |
| Claude Code | `CLAUDE.md` | 原生 `@AGENTS.md` 导入 |
| Cursor | `AGENTS.md` + `.cursor/rules/` | 根 AGENTS 原生支持；`.mdc` 里用 `@` 引用共享指南 |
| GitHub Copilot | `.github/copilot-instructions.md` | 显式指示 agent 去读 AGENTS 及其指南 |
| Junie | `AGENTS.md`，兼容 `.junie/guidelines.md` | 先 `.junie/AGENTS.md`，再根 `AGENTS.md`，再 legacy |
| Gemini CLI | 独立集成 | `GEMINI.md` + `@` imports + `context.fileName` |

文档里还有一句关键的诚实提醒：Copilot 的「显式读写链接」只是给 agent 的**指令**，不保证每个 Copilot surface 都会展开 Markdown 链接。以及 Junie 的坑：「不要再放一份 `.junie/AGENTS.md`，它会压过共享的根文件」。

### 4.3 rjwalters/loom —— 生成器 + CI 单一真源

见 §3.3。结构：`CLAUDE.md`（人写，带标记区间）→ `generate-agents-md.sh` → `AGENTS.md`（签入的生成物，头部注释「GENERATED FILE — DO NOT EDIT DIRECTLY」）→ CI `check-agents-md-sync.sh` 拦漂移。

### 4.4 SSW.Rules.Content —— 团队规则库

`https://github.com/SSWConsulting/SSW.Rules.Content/blob/main/public/uploads/rules/symlink-agents-to-claude/rule.mdx`：规则本身以 MDX 存在规则库里，用 frontmatter 记录 title/uri/作者/相关规则；「单 AGENTS.md + skills symlink」作为一条可被引用的团队规则。可参考的是**把规范写成可检索的规则条目**这种行为，而不是具体文件布局。

### 4.5 openclaw/openclaw —— 大 AGENTS.md + 多仓 skills symlink

- 根 `AGENTS.md` 存在，19732 字节（GitHub contents API 实测：`https://api.github.com/repos/openclaw/openclaw/contents/AGENTS.md`）。
- 多仓 skills：`openclaw/agent-skills` 是公共 skills 真源，其他仓库用**受版本控制的相对 symlink** 暴露（steipete README 举例：`skills/autoreview -> ../../agent-skills/skills/autoreview`、`skills/discrawl -> ../../discrawl/.agents/skills/discrawl`）。

**反例（重要）**：`openai/codex` 仓库根**没有** AGENTS.md（`https://api.github.com/repos/openai/codex/contents/AGENTS.md` → 404）。官网说的「OpenAI 主仓库 88 个 AGENTS.md」指的是内部主仓库，不是这个公开仓库——引用这条数字时要说清。

---

## 5. 面向本场景的可落地方案（三档，按改造成本排序）

### 方案 A：用户级分层（改动最小，本机立刻生效）

- 通用规则搬到用户级：Codex `~/.codex/AGENTS.md`、Claude `~/.claude/CLAUDE.md`（或 `~/.claude/rules/*.md`）、Copilot CLI `$HOME/.copilot/copilot-instructions.md`、Cursor `~/.cursor/rules/*.mdc`、Gemini `~/.gemini/GEMINI.md`。
- 各仓 `AGENTS.md` 只留专属规则（版本/发布/目录结构/本仓红线）。
- 覆盖：5 个工具全部；Codex 自动拼接全局+仓库，其他工具靠各自用户级通道。
- 代价：通用规则只在**本机**，换机器/同事无法复现。适合「当前只有我在这几台机器上干活」。

### 方案 B：共享仓库 + 薄适配层（可提交、可复现）

- 新建一个共享规则仓库（如 `agent-rules`），只放通用规则（`shared/*.md`）。
- 每个业务仓 `AGENTS.md` 第一行写指针/导入：
  - Claude Code：`CLAUDE.md` 首行 `@../...` 或直接 `@AGENTS.md`（若要仓库内单源）
  - Copilot CLI：`AGENTS.md` 内 `@shared/xxx.md`（**必须留在仓库内**，所以共享文件要么 vendored 进来，要么用 `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` 指外部目录）
  - Gemini CLI：`@../shared/style-guide.md`（允许相对/绝对）
  - Codex：**只能**靠 `~/.codex/AGENTS.md` 或文本指针（`READ <路径> BEFORE ANYTHING`），因为 Codex 没有 import。
- 建议结构（借鉴 steipete + sure）：

  ```
  shared-rules/                 # 唯一真源
    core.md                     # 通用硬规则
    language.md
  每个业务仓/
    AGENTS.md                   # 指针 + 本仓专属
    CLAUDE.md                   # 只有 @AGENTS.md + Claude 专属（可选）
  ```

- 陷阱：Codex 用户如果没配 `~/.codex/AGENTS.md`，纯指针只是一句自然语言，可能不被执行；Claude Code 遇到工作区外 symlink 需要一次批准。

### 方案 C：生成器 + CI（团队/强约束，长期最稳）

- 照抄 loom 模式：在一个源文件（如 `shared/AGENTS.src.md` 或本仓 `CLAUDE.md` 的标记区间）里维护通用规则，脚本生成各仓 `AGENTS.md` 的通用段 + 拼接专属段。
- CI：`node scripts/check-agents-md-sync.mjs`（重生成 → diff → 失败退出）。
- 体积护栏也进 CI：本仓 `AGENTS.md` 33036 字节，接近宿主 65536 上限（`AGENTS.md:15`）；建议加「通用段 ≤ N KB」「整文件 ≤ 32 KiB（Codex 默认上限）」两条断言。
- 适合「通用规则会长期演进、且多人多仓同步」；代价是每个仓一份生成物 + 一次 CI 步骤。

### 体积预算实测（本次）

| 文件 | 字节 | 对照上限 |
| --- | --- | --- |
| 本仓 `AGENTS.md` | 33036 | Codex 默认 `project_doc_max_bytes` 32768 → **已超**；宿主注入上限 65536（`AGENTS.md:15`） |
| 本仓 `AGENTS.local.md` | 20119 | 不入库（`.gitignore:9`） |

结论：任何方案都必须回答「通用段 + 专属段 + 用户级段合起来会不会超过 32 KiB（Codex）/ 64 KiB（DSH 宿主）」。把通用规则外置到用户级或 import，是同时降低多仓重复与单仓体积的唯一方向。

---

## 6. 未验证 / 待确认（不要当成结论用）

1. **Cursor 的嵌套 AGENTS.md 合并语义**：二手文章（`https://dev.to/rulestack/agentsmd-vs-claudemd-vs-cursorrules-what-cursor-actually-reads-now-and-in-what-order-17bo`）称 Cursor 已支持子目录 AGENTS.md 且「更具体的优先」；本次抓取的官方 `https://cursor.com/docs/rules.md`（2026-11-03）正文没有该段。未在官方文档核实。
2. **issue #53 的最终裁决**：截至 2026-04-30 仍 open，官网 FAQ 与 Codex 文档仍互相矛盾；跟进前先看 issue 是否已关。
3. **Gemini CLI 现状**：`geminicli.com` 部分文档页已 404，并提示「Gemini CLI was replaced by Antigravity CLI on June 18th, 2026」；本文用的是 gemini-cli 仓库 `docs/cli/gemini-md.md`（仍是权威源），但该产品线未来走向未核实。
4. **loom 的 `check-claude-md-budget`**：CI 里能看到 `bash scripts/check-claude-md-budget` 步骤，但该路径在 main 分支 raw 抓取 404（可能改名或未公开），脚本内容未验证。
5. **同级另外两个仓库的实际内容**：任务给的 33KB/27KB/53KB 来自描述；本次沙箱只能访问当前工作区，未读取那两个仓库的文件（不越界）。
6. **各工具在 Windows 下的实际表现**：本文所有「Windows 行为」均来自官方文档陈述（symlink 权限、git checkout），未在本机逐项实测。

---

## 7. 参考链接（按主题）

**规范**
- AGENTS.md 官网：https://agents.md/
- agents.md 仓库 README：https://raw.githubusercontent.com/agentsmd/agents.md/main/README.md
- issue #53（多个 AGENTS.md 谁生效）：https://github.com/agentsmd/agents.md/issues/53
- issue #39（缺继承机制）：https://github.com/agentsmd/agents.md/issues/39

**工具官方文档**
- Codex：https://learn.chatgpt.com/codex/guides/agents-md.md
- Claude Code memory：https://code.claude.com/docs/en/memory.md
- Copilot CLI 自定义指令（源）：https://raw.githubusercontent.com/github/docs/main/content/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions.md
- Copilot 自定义指令支持矩阵（源）：https://raw.githubusercontent.com/github/docs/main/content/copilot/reference/custom-instructions-support.md
- VS Code Copilot 自定义指令：https://code.visualstudio.com/docs/agent-customization/custom-instructions.md
- Cursor Rules：https://cursor.com/docs/rules.md
- Cursor 帮助 Rules：https://cursor.com/help/customization/rules.md
- Gemini CLI GEMINI.md：https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/gemini-md.md

**社区做法**
- SSW：共享一份 AGENTS.md + skills symlink：https://www.ssw.com.au/rules/symlink-agents-to-claude
- SSW 规则源文件：https://github.com/SSWConsulting/SSW.Rules.Content/blob/main/public/uploads/rules/symlink-agents-to-claude/rule.mdx
- steipete/agent-scripts（单真源 + 全局 symlink + 下游指针）：https://github.com/steipete/agent-scripts
- tomzx/agents（个人 skills 库，npx 分发）：https://github.com/tomzx/agents
- agent-sync-cli（npm，规则驱动同步）：https://registry.npmjs.org/agent-sync-cli
- @googlarz/agents-sync（npm，单源生成 11 种工具文件）：https://registry.npmjs.org/@googlarz/agents-sync

**真实多仓结构**
- we-promise/sure 的 harness 适配表：https://raw.githubusercontent.com/we-promise/sure/5ed9103303417f4ea99111cef4be7e3b7cde578f/docs/llm-guides/harness-adapters.md
- rjwalters/loom 生成器：https://raw.githubusercontent.com/rjwalters/loom/main/defaults/scripts/generate-agents-md.sh
- rjwalters/loom 同步校验：https://raw.githubusercontent.com/rjwalters/loom/main/scripts/check-agents-md-sync.sh
- rjwalters/loom CI：https://raw.githubusercontent.com/rjwalters/loom/main/.github/workflows/ci.yml
- openclaw/openclaw 根 AGENTS.md：https://api.github.com/repos/openclaw/openclaw/contents/AGENTS.md
- 反例 openai/codex 无根 AGENTS.md：https://api.github.com/repos/openai/codex/contents/AGENTS.md

**本仓库内对照**
- `AGENTS.md:15`（宿主注入上限 65536 字节 / 硬上限 70 KB）
- `AGENTS.md:220`（本机信息写 `AGENTS.local.md`）
- `.gitignore:9`（`AGENTS.local.md` 不入库）
