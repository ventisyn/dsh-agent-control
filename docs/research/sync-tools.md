# 多仓库规则同步工具调研

> 调研时间：2026-11-03。星数、最近推送时间取自当天 GitHub API / npm / PyPI。
> 场景：三个同级仓库各有一份手写 `AGENTS.md`（约 33KB / 27KB / 53KB）。通用规则重复、专属规则混在一起，目标是把通用规则维护成一份、各仓库只保留差异。
> 本文只回答「工具能不能解决」，不评价各仓库规则本身的质量。

## 0. 结论先行

1. **市面上绝大多数「规则同步」工具解决的是「同一个仓库内，多个 AI 工具各读各的文件」，不是「多个仓库共享一份通用规则」。** ruler、agentmeld、agentsync、oneharness、sync-claude-md 的模型都是「单仓库一个源目录」；把它们当成多仓库方案会失望。
2. **真正触及「一份通用规则 → 多个仓库」的只有 4 个：**
   - **agents-md-sync**：中央模板目录 + 每仓库 `.agents/` addenda，**最贴合本场景**；
   - **rulesync（dyoshikawa）**：`--input-roots` 共享源树 + 仓库 overlay，或 `sources` 从 Git 仓库拉规则；
   - **RuleSync（rulesync.dev，SaaS）**：账户级 `pull`，把共享文件写进每个仓库；
   - **team-ai-sync**：CI 从源仓库向多目标仓库提 PR。
3. **同时做到「共享通用段 + 仓库专属段叠加」的只有 agents-md-sync（段级）与 rulesync（文件级合并 / 多 root 文件拼接）。** 其余要么整份覆盖（RuleSync SaaS、team-ai-sync），要么根本不做叠加（ruler 的 global 是回退不是叠加；agentsync 软链是 1:1；oneharness 两层独立）。
4. **没有任何工具能自动判断哪些内容属于「通用」。** 所有方案都要求先人工把三份 `AGENTS.md` 拆成「通用片段 + 仓库专属片段」；工具只负责分发与拼接。这是本次落地的主要工作量，不是选型能省掉的。
5. **若只需要维护 `AGENTS.md`**：首选 agents-md-sync。**若还要一并对齐 `CLAUDE.md` / `.cursor/rules` / copilot 文件**：选 rulesync。两者不要同时用（都会写 `AGENTS.md`）。
6. **Windows 上软链有额外门槛。** agentsync / agentmeld 的软链路线在原生 Windows 需要开发者模式或管理员权限，否则要走 WSL；写文件的方案（agents-md-sync、rulesync）没有这个门槛。
7. **与 DSH 对齐的关键事实**：`AGENTS.md` 官方的「跨文件共享」机制只有「嵌套 AGENTS.md、就近优先」，**没有 import/include**（<https://agents.md/>）；DSH 侧已有 `AGENTS.local.md` 作为本机专属层（本仓库 `AGENTS.md:220`）。跨仓库通用段没有官方机制，只能靠工具或 CI 拼接。

## 1. 先分清四个问题

选型前必须区分下面四件事，很多工具只做了其中一件：

| 代号 | 问题 | 典型工具 |
| --- | --- | --- |
| A | 同一仓库内，把一份规则同步到多个 AI 工具的文件 | ruler、agentmeld、agentsync、rulesync、oneharness |
| B | 多个仓库共享同一份通用规则（一个源 → 多个仓库） | agents-md-sync、rulesync（input-roots / sources）、RuleSync SaaS、team-ai-sync |
| C | 在共享通用段之上叠加「本仓库专属段」 | agents-md-sync（段级）、rulesync（文件级） |
| D | 反向导入已有文件 / 从现有配置迁移 | rulesync `import`/`convert`、agentsync `init --wizard`、agentmeld `init` |

本场景需要的是 **B + C**；A 是顺带需求（如果还要维护 CLAUDE.md 等）。

## 2. 逐个工具

### 2.1 agents-md-sync —— 最贴合「中央模板 + 仓库专属 addenda」

- 仓库：<https://github.com/trick77/agents-md-sync>，npm 包名 `agents-md-sync`，MIT。
- 活跃度：**★2**（fork 1），2026-04 创建，2026-10-30 仍有推送；Node 22+。
- 机制：中央模板目录（`common/` + `profiles/<name>/`）+ 每仓库 `.agents/*.md` addenda；按 `<!-- include: NAME.md -->` 标记组合；本地 addenda **放在中央片段之前**。`AGENTS.md` 是 tool-owned，每次运行整体重写。
- 目标：只写 `AGENTS.md`（首次运行会在 `.agents/` 生成 `PROJECT.md` 占位）。不生成 `CLAUDE.md` / `.cursor/rules` / copilot 文件。
- **多仓库共享：✅ 核心设计。** 模板目录可单独 git 版本化，CI 里 checkout 到目标仓库旁边即可（README「In a pipeline」给了 GitHub Actions 示例）。
- **专属段叠加：✅ 段级。** `.agents/NAME.md` 会前置拼到中央 `NAME.md` 前；`PROJECT.md` 必填；`--skip` 可跳过片段。组合结果 = 本地段 + 空行 + 中央段。
- 成本：`npx agents-md-sync --template-dir <dir> --profile <name> [--check]`；`--check` 适合 CI 漂移门禁；无守护进程、无软链。
- 风险：星数 2、单人项目、只维护一个文件；模板目录需要在 CI 中可取（另 checkout 或 submodule）；>12KB 会告警（README 明确）。
- 证据：README「The problem / What this does / Model / Usage / Template directory layout」；npm registry 描述「Compose AGENTS.md from a central markdown template directory and per-repo .agents/ addenda」。
- 适配度：★★★★★（若目标只是 AGENTS.md）

### 2.2 rulesync（dyoshikawa）—— 能力最全的「生成式」方案

- 仓库：<https://github.com/dyoshikawa/rulesync>，npm 包名 `rulesync`，MIT；**★1577**（fork 168），2025-06 创建，2026-11-02 推送，60 个 open issue。
- 机制：`.rulesync/` 源 → `generate` 写各工具文件；`import` 反向导入；`convert` 做工具间转换；`--input-roots` 合并多个源树；`sources` + `install` 从 GitHub/git/npm 拉 rules/skills 到 `.curated/`。
- 目标：40+ 工具（README「Supported Tools and Features」表），包括 **`AGENTS.md`**（README:167）和 **DeepSeek Harness**（README:157）；也支持 Claude Code、Cursor、Copilot、Codex 等。
- **多仓库共享：✅ 两条路。**
  1. `rulesync generate --input-roots ~/.aiglobal/.rulesync ./.rulesync`：文档标题就是「Primary use case: centralized rules across all repos」，并明确「a globally shared base plus a per-repo overlay」。合并语义是**后者按文件名覆盖前者**，不是行级合并。
  2. `sources` 声明一个 Git 仓库里的 rules（`rulesPath`），`rulesync install` 后 `generate`；也支持 npm transport（实验性）。
- **专属段叠加：✅ 文件级 + 多 root 文件拼接。** 多个 `root: true` 的规则文件会拼进同一个目标文件（global-mode 文档明确「combined with a blank line between files」）；`localRoot: true` 会生成 `AGENTS.local.md`（DSH 也读它）。所以「通用段 + 专属段」可以拆成两个 `root: true` 文件，生成时合并为一个 `AGENTS.md`。
- 迁移：`rulesync import --targets claudecode` 等示例见 README；**`--targets agentsmd` 是否支持，未验证**（README 只列了 claudecode/cursor/copilot）。
- 成本：Node CLI + JSONC 配置；概念多（root/localRoot/targets/features/inputRoots/sources/delete）；生成物是完整文件；要处理 `.gitignore` 与 `--delete`。
- 证据：README 安装段与支持表；`docs/guide/separate-input-root.md`（多源树合并、centralized rules 段）；`docs/guide/global-mode.md`（多 root 文件合并、`localRoot`）；`docs/reference/file-formats.md` 第 5 行（跟随源文件软链）、第 28 行（`localRoot`）、第 33–40 行（`agentsmd.subprojectPath`）；`docs/reference/cli-commands.md`（`--input-roots` / `--global` / `--delete` / `--check` / `--watch`）。
- 适配度：★★★★☆（要派生多工具时最佳；配置成本最高）

### 2.3 ruler —— 单仓库多工具，多仓库只是 global 回退

- 仓库：<https://github.com/intellectronica/ruler>，npm `@intellectronica/ruler`，MIT；**★2956**（fork 165），2025-05 创建，2026-10-28 推送，20 个 open issue。
- 机制：`.ruler/*.md` 递归发现 + 排序拼接（每段前置 `<!-- Source: <path> -->`），写入各工具文件；默认 `.bak` 备份并自动维护 `.gitignore`；`revert` 撤销；`--nested` 支持 monorepo 多 `.ruler/` 目录（`README:147-179` 标注为 experimental）。
- 目标：30+（README 表格），含 `AGENTS.md`（伪 agent，确保根文件存在）、Claude、Copilot、Cursor、Codex、Gemini 等。
- **多仓库共享：❌ 只有一个 global config，而且是回退不是叠加。** `ruler init --global` 写 `$XDG_CONFIG_HOME/ruler`（README:121-127）；`apply` 从当前目录向上找最近的 `.ruler/`，**找不到才回退**到全局（README:227）。项目有本地 `.ruler/` 时全局内容不会叠加。相关 issue：<https://github.com/intellectronica/ruler/issues/626>（closed，2026-06）。
- **专属段叠加：⚠️ 同仓库内可以多文件拼接 + 根 `AGENTS.md` 作为最高优先级输入 prepend（README:136）；但 `agentsmd` 目标会整体重写根 `AGENTS.md`（`src/agents/AgentsMdAgent.ts` 的 `applyRulerConfig`，内容加 `<!-- Generated by Ruler -->`）。这两条组合起来是否自反馈，**未验证**。**
- 重要副作用：默认把 `AGENTS.md`、`CLAUDE.md` 写进 `.gitignore`（README:1016-1017）；要提交 `AGENTS.md` 必须 `[gitignore].enabled = false`（README:1056-1075）并自己加 CI 校验。
- 成本：Node CLI，`ruler init && ruler apply`，上手最简单。
- 适配度：★★☆（同仓库多工具很好；核心的「多仓库共享 + 本地叠加」不支持）

### 2.4 agentsync（dallay）—— 软链分发

- 仓库：<https://github.com/dallay/agentsync>，npm **`@dallay/agentsync`**，MIT；**★74**（fork 7），2026-01 创建，2026-11-02 推送；Rust 单二进制 + npm 包装。
- ⚠️ 包名坑：npm 上裸 `agentsync` 是另一个包（baranovxyz/agentsync，0 star）。必须写 `@dallay/agentsync`。
- 机制：`.agents/` 源 + `.agents/agentsync.toml`；target 类型有 `symlink` / `symlink-contents` / `nested-glob` / `module-map`；`apply` 建链、`status` 检查、`revert` 还原。
- 目标：30+ 工具（README 表格）；`AGENTS.md` 通过 `[agents.root]` 伪目标；`CLAUDE.md`、`.cursor/rules/agentsync.mdc`、`.github/copilot-instructions.md` 等都可配。
- **多仓库共享：❌ 单仓库源。** `source_dir` 相对配置文件（configuration 参考第 14-16 行），各 target 的 `source` 相对源目录；没有多源合并。理论上可让 `source` 指向仓库外共享文件，但没有官方支持、也没有叠加能力（**未验证**）。
- **专属段叠加：❌ 软链是 1:1。** `nested-glob` 只是把子目录的 `AGENTS.md` 映射成子目录的 `CLAUDE.md`（monorepo 场景，configuration 参考第 225-231 行），不能把两段合成一个文件。
- Windows：官方指南明确原生软链需要开发者模式或管理员；否则建议 WSL（<https://dallay.github.io/agentsync/guides/windows-symlink-setup/>）。
- 适配度：★★（软链思路可参考；不解决段叠加）

### 2.5 agentmeld —— 单仓库多工具 + per-tool overlay

- 仓库：<https://github.com/moneytool/agentmeld>，PyPI `agentmeld`，MIT；**★4**（fork 0），2026-09 创建，2026-10-17 推送；README「Status」自述 **Alpha**。
- 机制：根 `AGENTS.md` 为唯一真源（不移动）；其他工具位置用 `@AGENTS.md` import / symlink / 生成文件；`.ai/overlays/<tool>.md` 只追加给某一个工具；`.ai/rules/*.md` 生成 Cursor/Copilot 规则；`install-hooks` 自动同步；`restore` 退出管理。
- 目标：AGENTS.md、Claude Code、GitHub Copilot、Cursor、Gemini CLI、Zed（README「Support matrix」；部分标 ※ 未验证）。
- **多仓库共享：❌ 单仓库模型。**
- **专属段叠加：⚠️ 有 per-tool overlay（不是 per-repo）。** 根 `AGENTS.md` 仍要自己维护一份完整内容；overlay 只解决「某个工具独有的内容」。
- Windows：无开发者模式时自动 fallback 为复制副本（README「Windows, macOS, Linux」）。
- 适配度：★★（单仓库多工具的好参考；不解决多仓库）

### 2.6 sync-claude-md —— 只补 CLAUDE.md 引用

- 仓库：<https://github.com/lohn/sync-claude-md>，npm/PyPI/Go 三种分发，MIT；**★0**，2026-06 创建，2026-10-30 推送。
- 机制：为每个相邻的 `AGENTS.md` 创建/更新 `CLAUDE.md` 里的 `@AGENTS.md` 引用（**保留 CLAUDE.md 现有内容**），`--gemini` 同理；可做 pre-commit hook；`check` 干跑。
- 多仓库共享：❌ 只在单仓库内工作。
- 专属段叠加：✅ 保留 `CLAUDE.md` 的其他内容（只追加/移除引用）。
- 价值：如果最终以 `AGENTS.md` 为唯一真源，这个工具能零成本让 Claude Code 读它；适合作为其他方案的下游补丁。
- 适配度：★★★（作为补丁，不是共享方案）

### 2.7 oneharness —— 单仓库/全局两层的转译器

- PyPI：<https://pypi.org/project/oneharness/>（0.1.1；**PyPI 未给出仓库链接**）。
- 机制：`.1harness/`（config.yaml + AGENTS.md + skills + instructions + mcp）→ `oneharness sync` 转译到 Claude Code / OpenCode / Copilot VS Code；`sync.lock` 跟踪所有权；`--global` 写用户目录。
- **多仓库共享：❌ 文档明确「Each level syncs independently. OneHarness does not merge between levels.」**
- 专属段叠加：❌ 项目层与全局层独立，不合并。
- 风险：来源不透明、0.x、适配器只有 3 个。
- 适配度：★

### 2.8 RuleSync（rulesync.dev，SaaS + CLI）—— 同名不同产品，账户级多仓库

- 站点：<https://www.rulesync.dev/>；CLI：`npx rulesync-cli`（npm）。
- 机制：dashboard 维护共享文件（任意路径，Markdown/JSON），`rulesync-cli pull` 拉到当前仓库；`diff` / `push` / `list` / `status`；**账户级同步**（不需要项目配置文件）；pull 模式 `replace`（整份写）或 `ask`；可配置 symlink。
- **多仓库共享：✅ 核心卖点**（首页「Built for teams with 5, 50, or 500 repos」）。
- **专属段叠加：⚠️ 服务端按文件顺序组合，后者在下面；每仓库专属内容要另建一个未被管理的文件，或靠 symlink。没有「仓库本地追加段」的机制（未验证细则）。**
- 成本/风险：需登录账户、内容上传第三方、beta 期免费但后续收费；离线/隐私敏感仓库不适合（尤其本场景要求不写本机隐私信息）。
- 注意：与 dyoshikawa/rulesync **完全无关**，仅同名。
- 适配度：★★（概念对，但依赖 SaaS）

### 2.9 team-ai-sync（补充）—— CI 向多仓库发 PR

- 仓库：<https://github.com/paladini/team-ai-sync>，GitHub Action / GitLab Component / Bitbucket Pipe，MIT；**★10**，2026-06 创建，2026-07 推送。
- 机制：源仓库放共享文件 + `sync-config.json`；CI 把文件复制到目标仓库并开 PR；`syncMode: overwrite | skip`，`deleteOrphans` 可选。
- **多仓库共享：✅（整文件级）。**
- **专属段叠加：❌** 整文件覆盖或「只补缺失」，没有段合并；目标仓库的专属内容必须放进不被同步的文件。
- 适配度：★★（团队级分发，不是段级方案）

### 2.10 agent-rules（补充/排除）

- <https://github.com/steipete/agent-rules>（★5671）README 已声明是 2025 年的旧东西，并指向 <https://github.com/steipete/agent-scripts>；**不是同步工具**。
- <https://github.com/lirantal/agent-rules>（★65）是规则集合，不是同步器。
- 结论：不是本次候选。

## 3. 适配度排序（针对本场景）

评分口径：B=多仓库共享，C=专属段叠加，A=多工具目标覆盖，W=Windows 成本，M=维护活跃度。

| 排名 | 工具 | B | C | A | W | M | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **agents-md-sync** | ✅ | ✅ 段级 | ❌ 只 AGENTS.md | 低（纯写文件） | 低（★2） | 最贴合，但生态极小、只做一个文件 |
| 2 | **rulesync（dyoshikawa）** | ✅ | ✅ 文件级 | ✅ 40+ | 低 | 高（★1577） | 能力最全；配置最重 |
| 3 | 自建拼接脚本 + CI | ✅ | ✅ 可控 | 取决于脚本 | 低 | 自己维护 | 20–50 行 node 即可，无外部依赖 |
| 4 | sync-claude-md | ❌ | ✅（保留本地内容） | ❌ 只 CLAUDE.md | 低 | 低（★0） | 只能当补丁 |
| 5 | RuleSync SaaS | ✅ | ⚠️ 弱 | ✅ 任意文件 | 低 | 未知（beta） | 依赖云、整份覆盖 |
| 6 | team-ai-sync | ✅ | ❌ | ✅ 任意文件 | 低 | 低（★10） | 适合团队整文件分发 |
| 7 | agentsync | ❌ | ❌ | ✅ 30+ | **高（软链）** | 中（★74） | 软链思路参考 |
| 8 | agentmeld | ❌ | ⚠️ per-tool | ✅ 少量 | 中（Windows fallback） | 低（★4, Alpha） | 单仓库多工具参考 |
| 9 | ruler | ❌（global 回退） | ⚠️ 同仓库 | ✅ 30+ | 低 | 高（★2956） | 单仓库多工具可用，不解决 B |
| 10 | oneharness | ❌ | ❌ | ❌ 3 个 | 低 | 低（0.x） | 可忽略 |

**明确回答「哪些能直接解决多仓库共享通用段」：**

- 能直接解决：**agents-md-sync、rulesync（input-roots / sources）、RuleSync SaaS、team-ai-sync**。
- 只能解决别的部分：**ruler、agentsync、agentmeld、oneharness**（同仓库多工具）；**sync-claude-md**（CLAUDE.md 引用补丁）；**agent-rules**（规则素材，不是工具）。

## 4. 落地建议

### 4.1 先做拆分（绕不过去）

没有工具能自动识别「哪些段落通用」。建议：

1. 人工对比三份 `AGENTS.md` 的章节标题，先圈出同名/近义章节（本次已看到：编码约定、Git 提交规范、安全红线、自检清单、分支与发布流程、开发环境在三个仓库里高度重合）；
2. 把这些章节的**共同部分**抽成通用片段（保留可执行的命令与红线，去掉仓库名、版本号、路径、本机信息）；
3. 每仓库只保留差异段（本仓库特有的契约、坑、验证清单）；
4. 拆分时同步做字节预算：本仓库 `AGENTS.md:15` 记载宿主上限 65536 字节、目标 50KB 以内；同级 `dsh-plan-act-accept/AGENTS.md` 已约 53KB，**拼接后必须重新量**。

### 4.2 三个可选方案

**方案 A（推荐，若只维护 AGENTS.md）：agents-md-sync**

- 建一个独立的「规则模板」仓库：`common/` 放通用片段，`profiles/` 按技术栈放差异片段；
- 每个业务仓库放 `.agents/PROJECT.md`（仓库专属、必填）+ 可选的 `.agents/CODING.md` 等 addenda；
- CI 里 checkout 模板仓库 → `npx agents-md-sync --template-dir <dir> --profile <name> --check`，PR 上拦截漂移；
- 优点：概念最直观、段级叠加、不碰软链；缺点：只产 `AGENTS.md`，且项目只有 2 star，需接受维护风险（可 fork 或自己写等价脚本）。

**方案 B（推荐，若要同时维护 CLAUDE.md/.cursor/copilot）：rulesync**

- 共享源树（单独 git 仓库或本机固定目录）放通用规则，形如 `.rulesync/rules/10-common.md`（`root: true`）；
- 每个业务仓库的 `.rulesync/rules/20-repo.md` 放专属规则（`root: true`），并用 `rulesync.jsonc` 的 `inputRoots: [<共享源>, "./.rulesync"]`；
- `rulesync generate --targets agentsmd,claudecode,copilot,cursor --features rules`；
- 本机私有内容用 `localRoot: true` 生成 `AGENTS.local.md`（DSH 会读，且已被本仓库约定为本机信息文件，`AGENTS.md:220`）；
- 优点：一次生成所有工具文件、有 `--check`、有 `import`；缺点：配置概念多，且「多源树合并」是**按文件名替换**，拆分文件时要避免同名覆盖。

**方案 C（零第三方依赖）：共享仓库 + 20–50 行拼接脚本**

- 通用片段放一个独立仓库（或 git submodule），脚本按固定顺序拼接 + 注入「生成于 <commit>」注释；
- CI 里跑脚本 + `git diff --exit-code` 做漂移门禁；
- 优点：完全可控、无工具维护风险、Windows 无障碍；缺点：要自己写和养脚本，工具生态的好处（多工具目标、软链、revert）都没有。

### 4.3 明确不建议

- **ruler 作为多仓库方案**：global 配置只在没有本地 `.ruler/` 时回退，不能叠加；而且默认把 `AGENTS.md` 加入 `.gitignore`。
- **agentsync / agentmeld 作为跨仓库方案**：单仓库模型；软链在原生 Windows 需开发者模式/管理员或 WSL。
- **RuleSync SaaS 用于内部仓库**：规则内容要上传第三方账户，且是整份覆盖；与本场景「不写本机隐私信息」的要求冲突。
- **同时使用多个生成器**：都会写 `AGENTS.md`，必然互相覆盖。

## 5. 未验证 / 推测（明确标注）

- **ruler**：根 `AGENTS.md` 被 prepend 与 `agentsmd` 目标重写之间的交互（可能自反馈）。源码见 `src/agents/AgentsMdAgent.ts`，但未实际运行验证。
- **rulesync**：`import --targets agentsmd` 是否支持 `AGENTS.md`（README 示例只列 claudecode/cursor/copilot）。
- **rulesync**：project 模式（非 global）下多个 `root: true` 文件是否必然合并；global-mode 文档明确写了合并，project 模式未逐条实测。
- **agents-md-sync**：未实际安装运行；组合顺序与覆盖细节以 README 为准。
- **oneharness**：维护者与源码仓库（PyPI 未给链接）。
- **RuleSync SaaS**：定价、隐私条款、每仓库差异化能力（仅看了首页/docs 文本）。
- **各工具在 Windows 上的实际表现**：除 agentsync 的软链指南外，未逐一本机实测。

## 6. 证据索引

- agents-md-sync：<https://github.com/trick77/agents-md-sync>（README「Model」「Usage」「Template directory layout」「In a pipeline」）；<https://registry.npmjs.org/agents-md-sync>
- rulesync：<https://github.com/dyoshikawa/rulesync>；`docs/guide/separate-input-root.md`、`docs/guide/global-mode.md`、`docs/guide/declarative-sources.md`、`docs/reference/file-formats.md`、`docs/reference/cli-commands.md`
- ruler：<https://github.com/intellectronica/ruler>（README:121-127、136、147-179、227、1016-1017、1056-1075）；<https://github.com/intellectronica/ruler/issues/626>；`src/agents/AgentsMdAgent.ts`
- agentsync：<https://github.com/dallay/agentsync>（README:96-97、225-231、402-405）；`website/docs/src/content/docs/reference/configuration.mdx` 第 14-16、225-231 行；<https://dallay.github.io/agentsync/guides/windows-symlink-setup/>
- agentmeld：<https://github.com/moneytool/agentmeld>（README「Support matrix」「Where the source of truth lives」「Windows, macOS, Linux」「Status」）
- sync-claude-md：<https://github.com/lohn/sync-claude-md>（README「Why」「CLI」）
- oneharness：<https://pypi.org/project/oneharness/>（「How It Works」「Scope Levels」「Diagnostics」）
- RuleSync SaaS：<https://www.rulesync.dev/>；<https://www.rulesync.dev/docs>（「Sync behavior」「Account-wide sync defaults」）
- team-ai-sync：<https://github.com/paladini/team-ai-sync>（README「How it works」「Configuration」）
- AGENTS.md 规范（嵌套、无 import）：<https://agents.md/>
- 本仓库约束：`AGENTS.md:15`（65536 字节上限）、`AGENTS.md:220`（本机信息写 `AGENTS.local.md`）
