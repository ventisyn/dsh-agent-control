# DSH 内部调研：AGENTS.md / AGENTS.local.md 的加载机制

> 调研对象：本机安装的 DeepSeek Harness `0.2.1-rc.5`（下文源码路径均以 harness 安装根 `<harness>` 为起点）。
> 目的：判断 DSH 能否支撑「通用规则只维护一份 + 各仓库专属规则分离」；为后续方案提供可复现的证据。
> 结论口径分三类：**[源码]** = 直接读 0.2.1-rc.5 安装包源码/包内文档；**[实测]** = 用包导出的 API 在临时目录跑出的结果；**[推测]** = 依据现有证据的推断，未验证。

---

## 结论速览

| # | 结论 | 证据 |
| --- | --- | --- |
| C1 | DSH 里读 AGENTS.md 的实现只有一个包：`@deepseek-ai/dsh-agent-instructions`；默认由 `dsh-base` 挂载，`maxBytes: 65536`。 | [源码] `$BASE/cordis.patch.yml:303-306` |
| C2 | 读取分两段：**用户全局链**（`$DSH_HOME/AGENTS.md` → `$DSH_AGENTS_HOME/AGENTS.md`）+ **项目链**（项目根 → cwd 的每一层目录）。 | [源码] `$AI/lib/index.js:646-676` |
| C3 | 项目根 = 从 cwd 向上找**第一个含 `.git` 的目录**；找不到才继续上溯，到盘根还没有就回退 cwd。**仓库父目录的 AGENTS.md 不会被读**。 | [源码] `$AI/lib/index.js:574-582` |
| C4 | cwd 之下的**子目录/嵌套 AGENTS.md 初始不读**；只有本会话用 `read`/`write`/`edit` 成功碰过那个目录后，下一次请求才追加。bash 里 `cd` 不算。 | [源码] `$AI/lib/index.js:1210-1221, 1052`；[文档] `README.zh.md:219` |
| C5 | `AGENTS.local.md` 是**项目目录级的叠加 overlay**（不是覆盖），同目录里排在 `AGENTS.md` 之后；**两个全局根没有 local overlay**；DSH 不看 `.gitignore`。 | [源码] `$AI/lib/index.js:17-18, 674, 655-671`；[文档] `README.zh.md:221` |
| C6 | `65536` 不是硬编码，是 `dsh-base` 的行配置默认值；它限制的是**渲染后整条基线消息**（含 `<system-reminder>` 框架），不是单文件大小。 | [源码] `$BASE/cordis.patch.yml:306`、`$AI/lib/index.js:324-334, 361-440` |
| C7 | 超限行为是**分层降级**：先整份省略「更宽泛」的文件，再二分截断「最具体」的文件，并写 `Workspace instruction budget 65536 bytes: …` 提示。**不是整份不发**。 | [源码] `$AI/lib/index.js:317-323, 341-440`；[实测] §3.3 |
| C8 | 唯一会「整份不发」的阈值是 `maxSourceBytes`（默认 1 MiB，单文件超限即忽略）；`maxBytes <= 0` 则整个基线不加载。 | [源码] `$AI/lib/index.js:19, 699-709, 766-767`；[实测] §3.3 场景 D |
| C9 | **不支持 `@import` / `include`**：不解释 `@path`、`.claude/rules/`、小写文件名。指令内容只做 `</system-reminder>` 转义后原样拼接。 | [文档] `README.zh.md:221`；[源码] `$AI/lib/index.js:138-143` |
| C10 | 没有「额外指令文件列表」配置项；但有两个现成扩展点：全局固定文件（C2）与 `ctx.systemPrompt.section()` 插件钩子（可注入任意文本，需自己写插件）。 | [源码] `$AI/lib/index.js:25-31`；[文档] `$SP/README.md:54-67` |

**与本仓库现有说法冲突**：`AGENTS.md:15` 写「宿主上限 65536 字节，超了整份不发（本机实测过一次）」。在 `0.2.1-rc.5` 上，源码与本地 API 实测（§3.3）都显示超限是**截断/省略宽泛文件 + 警告**，只有超过 `maxSourceBytes`（1 MiB）才整份不发。建议更正这一句（详见 §3.4）。

---

## 0. 证据符号

| 符号 | 含义 |
| --- | --- |
| `$AI` | `<harness>/node_modules/.pnpm/@deepseek-ai+dsh-agent-inst*/node_modules/@deepseek-ai/dsh-agent-instructions` |
| `$BASE` | `<harness>/node_modules/.pnpm/@deepseek-ai+dsh-base@0.2.1*/node_modules/@deepseek-ai/dsh-base` |
| `$HP` | `<harness>/node_modules/.pnpm/@deepseek-ai+dsh-home-paths*/node_modules/@deepseek-ai/dsh-home-paths` |
| `$SP` | `<harness>/node_modules/.pnpm/@deepseek-ai+dsh-system-pro*/node_modules/@deepseek-ai/dsh-system-prompt` |
| `README.zh.md` | 指 `$AI/README.zh.md`（包内中文文档，与源码同版本） |

上游仓库（公开）：`https://github.com/deepseek-ai/deepseek-harness`，本包对应目录 `packages/context/agent-instructions`（`$AI/package.json:8-12`）。本机安装的 `lib/index.js` 是单文件 bundle，行号在 `0.2.1-rc.5` 包内稳定；不同版本行号会漂移。

---

## 1. DSH 从哪些路径读取 AGENTS.md

### 1.1 唯一实现

- `@deepseek-ai/dsh-agent-instructions` 是读工作区指令的插件。在整个 `<harness>/node_modules/.pnpm` 里搜 `AGENTS` / `CLAUDE.md`：`CLAUDE.md` 的命中只在该包；`AGENTS` 的其它命中都是 README 注释或与指令加载无关的代码。
- 它默认随 `dsh-base` 挂载，配置行 `id: agent-instructions`、`maxBytes: 65536`（`$BASE/cordis.patch.yml:303-306`）。
- 插件声明依赖服务 `sessionProjections`、`workingDirectory`；拿不到 `ctx.get("fs")` 时整段逻辑 no-op（`$AI/lib/index.js:1196, 1237-1238`）。

### 1.2 用户全局链（顺序固定）

**[源码]** `$AI/lib/index.js:646-676`：

1. `$DSH_HOME/AGENTS.md`；
2. `$DSH_AGENTS_HOME/AGENTS.md`（默认 `~/.agents/AGENTS.md`）；
3. 然后才是项目链。

- 两个根都只找 `AGENTS.md` 一个文件名（`USER_GLOBAL_FILE`，`$AI/lib/index.js:168, 655-671`），**没有** `CLAUDE.md`、**没有** `.local` overlay（`README.zh.md:221`）。
- 根路径解析在 `$HP/lib/index.js:11-21, 109-126`：配置路径 > 环境变量（`DSH_HOME` / `DSH_AGENTS_HOME`）> 默认 `~/.dsh` / `~/.agents`。空白环境变量按未设置处理。
- 配置行里的 `dshHome` / `agentsHome` 字段会被忽略（`README.zh.md:40`；源码 `resolveDiscoveryConfig` 只从进程解析，`$AI/lib/index.js:77-85`）。
- 两个全局根在去重上属于**同一个候选组**：内容（trim 后）相同时只渲染先出现的 `$DSH_HOME` 那份（`$AI/lib/index.js:197-201, 730-746`；`README.zh.md:222`）。
- 模型看到的标题分别是 `Instructions from: ~/.dsh/AGENTS.md` 与 `Instructions from: ~/.agents/AGENTS.md`；配置了环境变量时显示 `$DSH_HOME/AGENTS.md` / `$DSH_AGENTS_HOME/AGENTS.md`（`$HP/lib/index.js:95-166`；`README.zh.md:140-146`）。

> 本机现状：`$DSH_HOME/AGENTS.md` 与 `~/.agents/AGENTS.md` 都不存在（只读探测），所以当前会话只加载了项目级文件。这一点与本次会话实际收到的系统提示一致：只有 `Instructions from: AGENTS.md` 和 `Instructions from: AGENTS.local.md` 两条。

### 1.3 项目根发现：向上遍历，但只找到第一个 `.git`

**[源码]** `findProjectRoot`，`$AI/lib/index.js:574-582`：

```js
let current = resolve(cwd);
for (;;) {
  for (const marker of markers)
    if (await existsAsMarker(join(current, marker), fileSystem, signal)) return current;
  const parent = dirname(current);
  if (parent === current) return resolve(cwd);   // 到盘根仍未找到 -> 回退 cwd
  current = parent;
}
```

- 默认 marker 是 `.git`（`$AI/lib/index.js:16`）。
- 「没找到 marker 就继续向上」是**明确语义**（`README.zh.md:42`）；但一旦找到就**停**，不会继续读更上层。
- **含义 A**：在仓库根开会话时，项目根 = cwd，只读这一层；仓库父目录（例如把几个仓库放在同一个 `Projects/` 下）里的 `AGENTS.md` **不会**被读。
- **含义 B**：在**没有 `.git` 的目录**（含父目录层）开会话时，项目根回退到 cwd，只读 cwd 一层，也不向上读父目录。
- **含义 C**：marker 探测遇到权限/IO 错误会抛错，不回退到祖先目录（`$AI/lib/index.js:545-563`；`README.zh.md:42`）。

### 1.4 项目链：项目根 → cwd 的每一层，先 base 后 local

**[源码]** `discoverInstructionFiles`，`$AI/lib/index.js:672-675`：

```js
const cwd = resolve(options.cwd);
const projectRoot = options.projectRoot ?? await findProjectRoot(cwd, config.projectRootMarkers, ...);
for (const dir of ancestorChain(projectRoot, cwd))
  for (const candidates of [config.instructionFileCandidates, config.localInstructionFileCandidates])
    for (const file of await allExistingInstructionFiles(dir, projectRoot, candidates, ...))
      addFile(file);
```

- `ancestorChain` 生成「从宽泛到具体」的目录链（`$AI/lib/index.js:589-602`），注入顺序也是这个顺序。
- 每个目录的候选顺序：`instructionFileCandidates`（默认 `['AGENTS.md', 'CLAUDE.md']`）→ `localInstructionFileCandidates`（默认 `['AGENTS.local.md', 'CLAUDE.local.md']`）（`$AI/lib/index.js:17-18`）。
- 所以同一个目录里，`AGENTS.md` 在前、`AGENTS.local.md` 在后；后者在提示语里被当作「更具体」的规则（模板见 `README.zh.md:136-152`：「More specific instructions take precedence over broader ones」）。
- 文件按绝对路径去重，同一文件不会重复加入（`$AI/lib/index.js:650-654`）。
- 候选文件名是精确匹配：不做小写化、不读 `.claude/rules/`（`README.zh.md:221`）。名字里不能含路径分隔符或 `.`/`..`/`''`（`$AI/lib/index.js:20-24, 86-88`）。

### 1.5 子目录/嵌套 AGENTS.md：touch 驱动，不主动扫描

初始基线只覆盖「项目根 → cwd」这条链，**cwd 之下的子目录不读**。之后：

- 插件监听 `tools/result`；只有本会话成功的 `read` / `write` / `edit` 调用（`FILE_TOUCH_TOOL_NAMES`，`$AI/lib/index.js:1210-1221`）且参数里有 `file_path`，才会记一个 touch；
- touch 沿父级执行 token 上浮，在所在步骤结束后排队（`$AI/lib/index.js:1399-1405, 1425-1444`）；
- 下一次请求的 pre-step 里，`descendantDirsBetween(cwd, touchedPath)` 把「cwd → 该文件父目录」之间的目录加入扫描范围（`$AI/lib/index.js:1052, 609-615`），新出现的指令文件以 `Additional instructions from: <相对路径>` 注入（`README.zh.md:166-178`）。

**含义**：子目录的 `AGENTS.md` 是否被注入，取决于 agent 有没有用 DSH 的 fs 工具碰过那个目录。`bash` 里的 `cd`、外部编辑器、其他工具都不触发（`README.zh.md:219`）。初始 prompt 不会包含 `packages/app/AGENTS.md` 这类文件。

### 1.6 去重：同一候选组内按内容折叠

**[源码]** `dedupInstructionFilesByCandidateGroup`，`$AI/lib/index.js:730-746`：

- 分组键是「目录」（两个全局根算同一组；每个项目目录各自一组）；
- 组内比较 `trim()` 后的 SHA-1，内容相同只保留**最早出现**的那个；
- 不同目录之间不折叠（即使内容相同）。

**含义**：同目录下把 `AGENTS.md` 复制成 `AGENTS.local.md` 不会重复注入；但不同仓库的同一份通用规则会各自注入一次（这恰是「多仓库重复维护」的根源）。

---

## 2. AGENTS.local.md 的机制

| 问题 | 答案 | 证据 |
| --- | --- | --- |
| 是否允许 | 允许，且默认启用 | `$AI/lib/index.js:18, 674` |
| 与 AGENTS.md 的关系 | **叠加**，不是覆盖；两个文件的正文都会渲染 | `README.zh.md:38`（「叠加的本地 overlay」）、`README.zh.md:68`（「在基础文件之后加载」） |
| 优先级 | 同目录里排在基础文件之后，因此被视为「更具体」；提示语要求更具体者优先 | `$AI/lib/index.js:674` + 模板 `README.zh.md:136-152` |
| 是否全局也有 | **没有**：两个用户全局根只读 `AGENTS.md` | `$AI/lib/index.js:655-671`；`README.zh.md:221` |
| 是否受 .gitignore 影响 | 不受。DSH 只按文件名探测，不看忽略规则 | `$AI/lib/index.js:625-645`（只 stat 候选文件名） |
| 内容相同会怎样 | 同目录内与 `AGENTS.md` trim 后内容一致 → 只渲染 `AGENTS.md` | `$AI/lib/index.js:730-746` |
| 本次会话是否真的注入 | 是：系统提示里有独立的 `Instructions from: AGENTS.local.md` 段 | 本会话实际注入（观察证据） |

补充：本仓库把「本机特有信息」约定写进 `AGENTS.local.md`（`AGENTS.md:220`），并用 `.gitignore:9` 忽略它；当前两文件合计约 52 KiB（`AGENTS.md` 33036 B + `AGENTS.local.md` 20119 B），加渲染框架后离 65536 预算约 12 KiB。

---

## 3. 65536 字节上限：在哪、怎么算、超了怎么办

### 3.1 65536 从哪来

- **不是包内硬编码**。包的 `Config.maxBytes` 是**必填**字段（`$AI/lib/index.js:25-31`、`$AI/lib/types/config.d.ts:11-12`），本身没有默认值。
- 65536 来自 `dsh-base` 的默认挂载行：

```yaml
# $BASE/cordis.patch.yml:303-306
- id: agent-instructions
  name: '@deepseek-ai/dsh-agent-instructions'
  config:
    maxBytes: 65536
```

- profile 的 `cordis.patch.yml` 可以按行 id 覆盖配置；patch 规则是「整行 config 替换、后写覆盖先写」（`$BASE/cordis.patch.yml:1-7`）。本机当前 profile 的 patch 里没有 `agent-instructions` 行 → 生效值就是 65536。

### 3.2 预算作用于「整条渲染后的基线消息」

`buildInstructionText` 把 `<system-reminder>`、intro、每个 `Instructions from: <path>` 段、以及预算提示拼成一条文本（`$AI/lib/index.js:324-334`），预算比较的是这条完整文本的 UTF-8 字节数（`$AI/lib/index.js:128-137`）。实测单文件 80000 B 的基线渲染后文本长度正好 65536（§3.3 场景 A）。

### 3.3 超限行为：分层降级 [源码 + 实测]

**[源码]** `renderInstructionContext`，`$AI/lib/index.js:361-440`，按优先级依次尝试：

1. 完整文本 ≤ maxBytes → 原样全部注入（369-374）；
2. 否则从**最宽泛**的文件开始整份省略，保留后缀（更具体的文件），直到放得下（375-388）；
3. 只剩「最具体」一个还放不下 → 对该文件做二分截断（保留开头，按 UTF-8 边界对齐），并给出 truncated 记录（341-359, 389-420）；
4. 极端情况：只保留预算提示，甚至提示本身被截断（421-439）。

每次降级都会在正文最前面写一行：

```
Workspace instruction budget <maxBytes> bytes: omitted <paths>; truncated <path> from <N> to <M> bytes
```

（`$AI/lib/index.js:317-323`；`README.zh.md:74`）

**本地 API 实测**（用包导出的 `loadBaselineInstructions()`，在临时目录构造场景；maxBytes=65536、maxSourceBytes=1048576）：

| 场景 | 输入 | 结果 |
| --- | --- | --- |
| A | 仅 `AGENTS.md` 80000 B | 返回文本长度 **65536**；首行 `Workspace instruction budget 65536 bytes: truncated AGENTS.md from 80000 to 65143 bytes`；`truncated[0] = AGENTS.md:80000→65143` |
| B | `AGENTS.md` 80000 B + `AGENTS.local.md` 小文件 | 返回 384 B：**整份省略** `AGENTS.md`（`omitted: ["AGENTS.md"]`），保留 `AGENTS.local.md` 正文 |
| C | `AGENTS.md` 小 + `AGENTS.local.md` 小 | 两条都渲染，顺序 `AGENTS.md` → `AGENTS.local.md`，无警告 |
| D | `AGENTS.md` 200 B，但 `maxSourceBytes=100` | 返回 `undefined`（**整份不发**；单文件读入上限） |
| E | 仅 `AGENTS.md` 70000 B | 同 A：截断到 65143 B，总长 65536 |

**结论**：

- 超过 65536 **不会**整份丢弃；会丢「宽泛文件」或截断「最具体文件」的**尾部**，并在正文前给出可见警告。
- 因为截断保留**开头**，AGENTS.md 末尾的章节（例如本仓库的「附录：旧节号对照」「自检清单」）在预算紧张时最先丢失。
- 真正「整份不发」的阈值是 `maxSourceBytes`（默认 1048576 B，单文件超限即忽略该文件）；`maxBytes <= 0` 或非有限值时整个基线不加载（`$AI/lib/index.js:766-767, 1236`）。
- 另一条「不发」路径：所有候选都不存在 / 全被 `maxSourceBytes` 忽略 → `loadBaselineInstructionSet` 返回 `undefined`（`780-791`），即没有基线消息。

### 3.4 与本仓库 `AGENTS.md:15` 说法的冲突

本仓库 `AGENTS.md:15`：「本文件会被整份注入每一次对话。宿主上限 65536 字节，超了整份不发（本机实测过一次）。硬上限 70 KB，目标 50 KB 以内。」

- 前半句「整份注入每一次对话」基本正确（首次请求注入一次持久基线，之后不重复；新会话/切换 cwd 会重新注入）。
- 后半句「超了整份不发」在 `0.2.1-rc.5` 上**不成立**：源码与 API 实测都是「省略宽泛文件 / 截断最具体文件 + 警告」。
- 已排除「不同小版本实现不同」的简单解释：`0.2.1-rc.2` 的指令包入口文件与 rc.5 同为 60147 B，且 `renderInstructionContext` / `truncateToFit` / `markerText` 的预算逻辑逐行一致（抽查）；`0.2.0-rc.2` / `0.2.1-alpha.2` 的安装树里根本没有这个包（搜索无命中）。
- 那次「本机实测」的可能解释（**[推测]**，未验证）：当时的宿主版本用的是另一套机制；或看到的是截断后的内容/警告，误以为整份没发；或实际触发的是 `maxSourceBytes`（1 MiB）。
- 建议：更正 `AGENTS.md:15` 为「默认预算 65536 字节（渲染后整条基线）；超限时先省略更宽泛文件、再截断最具体文件，尾部内容会丢失并出现 budget 警告；单文件超过 1 MiB 才整份忽略」。同时保留文件瘦身纪律——截断丢的是尾部，风险仍然真实。

---

## 4. 是否支持 @import / include 其它文件

**不支持。** [源码 + 文档]

- `README.zh.md:221`（「已知限制」）：「候选语义有意保持简单：不解释小写名称、`.claude/rules/` 与 `@path` import」。
- 源码里没有任何解析文件内容引用的逻辑：读到内容后只做 `</system-reminder>` 转义，再原样拼进 `Instructions from: <path>` 段（`$AI/lib/index.js:138-143, 141-143`）。因此 `@docs/foo.md` 或 `![...]` 之类都只是普通文本，不会展开。
- 也没有「递归包含」或「glob 收集」的实现；候选文件名必须精确匹配（`$AI/lib/index.js:625-645`）。

**替代路径**（按可靠程度排序，含 [推测] 标记）：

1. **全局文件**：把通用规则放进 `$DSH_HOME/AGENTS.md` 或 `$DSH_AGENTS_HOME/AGENTS.md`——唯一真正「只维护一份、每次注入」的机制（C2）。
2. **symlink**：`README.zh.md:225` 明确说明「最终组件是 symlink 的候选文件会被解析并加载其目标」。因此可以让每个仓库的 `AGENTS.md` 指向同一份共享文件（[推测] Windows 上创建 symlink 需要权限/开发者模式；且 symlink 占用了「仓库专属规则」的位置，需另找位置放专属规则）。
3. **自写插件**：用 `ctx.systemPrompt.section({ name, order, text })` 把共享文件内容注入系统提示（`$SP/README.md:54-67`）；需要写插件并自行处理作用域、体积与缓存（见 §5）。
4. **索引式**：项目 `AGENTS.md` 只写「开工前先读 `<共享路径>/COMMON.md`」，靠模型主动 `read`。可行但不保证（模型可能不读），且多一次工具调用（[推测]）。
5. **skill 机制**：把共享规则做成技能（按需触发），不是每次注入；不属于「规则自动生效」方案（[推测]，本次未展开验证）。

---

## 5. 额外指令文件的配置项 / 插件钩子

### 5.1 插件配置能做什么（[源码] `$AI/lib/index.js:25-31`、`$AI/lib/types/config.d.ts:8-25`）

| 字段 | 默认 | 能做的事 |
| --- | --- | --- |
| `maxBytes`（必填） | 无（dsh-base 给 65536） | 调整整条基线预算 |
| `maxSourceBytes` | 1048576 | 调整单文件读入上限 |
| `projectRootMarkers` | `['.git']` | 改「哪里算项目根」 |
| `instructionFileCandidates` | `['AGENTS.md','CLAUDE.md']` | **每个项目目录**额外/替换基础文件名 |
| `localInstructionFileCandidates` | `['AGENTS.local.md','CLAUDE.local.md']` | **每个项目目录**额外/替换 overlay 文件名 |

**没有**「额外文件绝对路径列表」这类字段；`instructionFileCandidates` 仍是「每个目录按名字查找」，不能把 `/some/shared/COMMON.md` 直接挂进来（除非用 symlink 放进每个目录）。

### 5.2 profile 配置（[源码] `$BASE/cordis.patch.yml:1-7, 303-306`）

- profile 的 `cordis.patch.yml` 可以按行 id 覆盖整行 config（last write winning），所以 `maxBytes`、候选文件名都能改，不需要改包源码。
- 本机当前 profile 未覆盖这一行 → 使用 dsh-base 的 65536。

### 5.3 插件钩子：`ctx.systemPrompt`（[源码] `$SP/README.md:54-78`）

- `ctx.systemPrompt.section({ name, order, text })` 可以注册任意系统提示段落；`variable()` 可注册插值变量；通过 `agent.ctx` 注册则只影响该 agent（`$SP/README.md:28`）。
- 这是「加载额外规则文件」最直接的通用扩展点：写一个小插件，读共享文件、注册成 section 即可（[推测] 实现难度低；但会进 system prompt，影响 KV cache，且未见专门的字节预算/截断机制）。
- 另有两个配置项可放少量通用文本：`personaPrefix` / `personaSuffix`（`$SP/README.md:44-50`），但它们属于系统提示模板，不适合放长规则。

---

## 6. 生效与刷新时机（维护时容易踩）

- **无文件 watcher**：外部编辑 AGENTS.md 不会让当前会话立即更新（`README.zh.md:12, 219`）。
- 基线在**第一次 pre-step**注入（`$AI/lib/index.js:1406-1424`），作为持久的 `user/message`（`1304-1313, 1335-1344`）。
- 同会话内，只有 DSH 的 `read`/`write`/`edit` 碰到指令文件或更深目录，才会触发下一次请求的刷新/追加（§1.5）。
- **恢复会话**会重新读取可见基线对应的文件并与已注入状态对账：内容变了会产生 `Updated instructions from: …`，消失/去重会产生 `Instructions removed: …`（`$AI/lib/index.js:1114-1173`；`README.zh.md:12, 170-202`）。
- **切换工作目录**会改变基线身份（cwd/projectRoot 参与 identity，`$AI/lib/index.js:39-48`），下一次请求追加一条「替代基线」（`1253-1256`）。
- 实用建议：改完 AGENTS.md 后想确认生效——重启实例或开新会话最稳；在同一会话里用编辑工具改也能触发 touch 刷新。

---

## 7. 对「通用规则一份 + 各仓库专属规则分离」的含义

按 DSH 现有机制，能做到「通用规则只维护一份」的组合是：

### 推荐组合（零代码）

1. 通用规则放 **`$DSH_HOME/AGENTS.md`**（或与其它 agent 工具共享的 `~/.agents/AGENTS.md`）——基于 dsh-base 的 profile 默认挂载该插件，全局链永远在最前，注入所有会话；
2. 每个仓库的 `AGENTS.md` 只保留**专属**规则；
3. 各仓库的 `AGENTS.local.md` 保留**本机**信息（现有约定不变，`AGENTS.md:220`）。

命中的机制：C2（全局链）、C5（local overlay）、C6（预算）、1.4（顺序：全局更宽泛、项目更具体，正好符合「项目覆盖通用」）。

**代价 / 风险**：

- 全局文件对所有挂载了该插件的 DSH 会话生效（包括与这几个仓库无关的会话）；建议在文件开头写清适用范围与「项目规则优先」。
- 全局文件不在任何仓库的版本控制里；可放 dotfiles 仓库再软链到固定路径（[推测] 同一文件系统上的软链可被 `stat`/`createReadStream` 跟随，未实测）。
- 全局文件同样受 65536 预算影响；它和项目基线是**同一条消息**的组成部分，越宽泛越先被省略（§3.3），所以不要把关键通用规则写太长。

### 其它选择与代价

| 方案 | 机制依据 | 代价 |
| --- | --- | --- |
| 每个仓库 `AGENTS.md` 软链到共享文件 | `README.zh.md:225`（symlink 跟随目标） | 占用仓库专属规则的位置；Windows 建链需权限；专属规则只能另放 |
| 自写插件注册 systemPrompt section | `$SP/README.md:54-67` | 需维护插件；进 system prompt；预算/作用域自管 |
| 项目 AGENTS.md 只写索引 + 要求先读共享文件 | 无（靠模型主动 read） | 不保证执行，多一次工具调用；不适合硬规则 |
| `instructionFileCandidates` 加共享文件名 | `$AI/lib/index.js:29` | 仍按每个目录查找，不能跨仓库共享（除非 symlink/复制） |
| skill 承载通用规则 | `dsh-skill-filesystem`（按需加载） | 不是每次注入，触发依赖技能描述匹配 |

**[推测]** 若后续要「一份文件 + 每个仓库只写差异」的极致方案，最干净的仍是「全局文件放通用 + 每仓库 AGENTS.md 放差异」；DSH 没有 `@import`，任何「在仓库 AGENTS.md 里引用共享文件」的做法都不会被内核自动展开。

---

## 8. 复现方法（本地 API 级，不启动实例）

1. 用 Node `import()` 加载 `$AI/lib/index.js` 的导出 `loadBaselineInstructions`（`$AI/lib/index.js:755-757`）；
2. 在临时目录构造 `.git` 目录与 `AGENTS.md` / `AGENTS.local.md`；
3. 传入参数：

```js
{
  cwd,
  dshHome: <临时>, agentsHome: <临时>,
  projectRootMarkers: ['.git'],
  instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
  localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
  maxBytes: 65536,
  maxSourceBytes: 1048576,
}
```

4. 读返回值的 `text.length`、`omitted`、`truncated` 即可复现 §3.3 的五个场景（A/E：单文件超 65536 → 截断；B：宽泛文件被整份省略；C：叠加顺序；D：单文件超 `maxSourceBytes` → `undefined`）。

注意：这是 API 级验证，没有经过真实会话的 pre-step/持久消息流程；注入时机与消息形状依据源码与本次会话的实际系统提示，未做端到端实验。

---

## 9. 未验证 / 待确认

1. **0.2.2-alpha.2**（本机另一版本目录）：其安装树未包含 `dsh-agent-instructions`，无法比较行为差异（未验证）。
2. **`AGENTS.md:15` 的「整份不发」历史实测**：未定位到对应版本/机制；建议保留为「待复核」，或按 §3.4 更正（未验证）。
3. **全局文件用软链指向 dotfiles 仓库**：源码用 `stat`/`createReadStream`（跟随软链），但未实测 Windows 建链与 DSH 沙箱策略下的行为（推测）。
4. **`ctx.systemPrompt.section` 是否有长度预算/截断**：本次未确认；若要往系统提示塞长规则需先验证（推测无专门预算）。
5. **子代理/多 agent 的加载**：本次会话本身是子代理，实际收到了 `AGENTS.md` 与 `AGENTS.local.md`（观察证据），说明子代理会话同样加载；机制上指令按 agent/会话归属（`README.zh.md:88`）。未测 Team 场景下每个 teammate 的加载是否一致。
6. **端到端注入实验**：未在运行中的实例里构造超限 AGENTS.md 验证 warn 的实际提示形态（API 级已验证）。

---

## 附录：关键行号索引

| 主题 | 位置 |
| --- | --- |
| 默认候选名 / 默认 maxSourceBytes | `$AI/lib/index.js:16-19` |
| Config schema | `$AI/lib/index.js:25-31`；`$AI/lib/types/config.d.ts:8-25` |
| 全局根常量和显示名 | `$AI/lib/index.js:145-168`；`$HP/lib/index.js:95-166` |
| 全局链发现 | `$AI/lib/index.js:655-671` |
| 项目根向上查找 | `$AI/lib/index.js:574-582` |
| root→cwd 链 | `$AI/lib/index.js:589-602` |
| 项目链发现（base→local） | `$AI/lib/index.js:672-675` |
| 单文件读入上限 | `$AI/lib/index.js:699-709` |
| 同组内容去重 | `$AI/lib/index.js:730-746` |
| 预算渲染/降级 | `$AI/lib/index.js:298-440` |
| 预算提示文本 | `$AI/lib/index.js:317-323` |
| 禁用条件（maxBytes/maxSourceBytes≤0） | `$AI/lib/index.js:766-767, 1236` |
| 触达工具白名单 | `$AI/lib/index.js:1210-1221` |
| 嵌套目录发现 | `$AI/lib/index.js:609-615, 1052` |
| 注入时序（pre-step / step-end / tools-result） | `$AI/lib/index.js:1399-1444` |
| 恢复会话对账 | `$AI/lib/index.js:1114-1173` |
| dsh-base 默认挂载与 65536 | `$BASE/cordis.patch.yml:303-306` |
| patch 覆盖语义 | `$BASE/cordis.patch.yml:1-7` |
| `ctx.systemPrompt.section` 用法 | `$SP/README.md:54-78` |
| 已知限制（无 @import / 无 watcher / symlink） | `README.zh.md:219-226` |
| 全局根无 local overlay | `README.zh.md:221`；`$AI/lib/index.js:655-671` |
| 本仓库相关说法 | `AGENTS.md:15, 220`；`.gitignore:9` |
