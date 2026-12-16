/**
 * dsh-plugin-besket — 浏览器端 bundle。
 *
 * 经 `window.__ModuleLoader__.load({ id: 'dsh-plugin-besket', factory })` 注册；
 * 不用 JSX、不 import CSS，样式只用 DSH 设计 token（`--dsw-*`）。
 *
 * 界面把破坏性操作摆到用户够得着的地方、在真正执行前问清楚，并在任务完成时提醒
 * （铃声 + 可选系统通知）、在每轮回复下方标出花费。
 * 校验与失败语义都在 host 端（`src/`）；这里不替 host 做判断，也不假装成功——
 * 失败一律把 host 返回的原因原样显示出来。
 *
 * 常量必须与 `src/shared.mjs` 保持一致（浏览器 bundle 与 host 模块不共享模块图）。
 */
;(function bootstrap() {
  const PLUGIN_ID = 'dsh-plugin-besket'
  const API = {
    sessions: '/api/besket/sessions',
    sessionDelete: '/api/besket/session/delete',
    turns: '/api/besket/turns',
    turnDelete: '/api/besket/turn/delete',
    // 热重启（契约见 docs/PLAN-hot-restart.md 3.2）。与 src/shared.mjs 的 PATHS 逐字一致。
    restartStatus: '/api/besket/restart/status',
    restart: '/api/besket/restart',
    // 关闭实例：热重启之后的收尾入口（实例被启动器失去跟踪时唯一的关掉它的办法，
    // 见 docs/VERIFY-0.2.1-alpha.1-v1.1.0.md 6.10）。与 src/shared.mjs 的 PATHS 逐字一致。
    shutdown: '/api/besket/shutdown',
  }
  /**
   * 各组件的**只读**可用性探针（与 host 的 `FEATURES` 逐字一致，见 src/shared.mjs）。
   *
   * 挂载（apply）时各拉一次：只有 2xx 且 `ok: true` 才算「这个组件在本进程里装着」。
   * 组件被关掉时那条路由根本不存在（404 / 落宿主的鉴权 fallback），于是这里拿不到，
   * 客户端就不注册对应的槽位入口——**判据必须在注册之前**（已经注册的槽位无法在运行中卸载）。
   */
  const FEATURE_PROBES = {
    session: '/api/besket/session/status',
    turn: '/api/besket/turn/status',
    // 热重启复用已有的状态接口（它本来就是辅助进程的就绪探针），不再多开一条路由。
    restart: '/api/besket/restart/status',
    // 提醒与花费是两个**独立开关**的行：铃声 / 系统通知归 notify、金额归 cost，各自一条只读探针。
    notify: '/api/besket/notify/status',
    cost: '/api/besket/cost/status',
    approve: '/api/besket/approve/status',
  }
  /**
   * 探测的超时上限。
   *
   * 超时按「不可用」处理：**判据的方向要选安全的那一侧**——宁可少显示一个按钮，也不要在组件
   * 已经关掉之后留下一个点了报错的按钮。探针是同源只读 GET，正常在毫秒级返回。
   */
  const FEATURE_PROBE_TIMEOUT_MS = 3000
  const LOCALE_NS = 'besket'
  /** 自定义事件：按钮只派发目标，弹窗统一监听。 */
  const REQUEST_EVENT = 'dsh-plugin-besket:request-delete'
  /**
   * 自定义事件：请求打开「重启 DSH」确认弹窗。
   *
   * 与删除请求同一个模式、**同一个 overlay 宿主**（`besket-dialog`）：按钮只派发意图，
   * 宿主统一监听，所以不会出现第二个弹窗宿主或第二个 overlay 槽位注册。
   * 重启真正的状态在模块级态机里（见 `nextRestartPhase`），这个事件只负责「把弹窗叫起来」。
   */
  const RESTART_REQUEST_EVENT = 'dsh-plugin-besket:request-restart'
  /**
   * 自定义事件：请求打开「关闭 DSH」确认弹窗。
   *
   * 与删除 / 重启**同一个模式、同一个 overlay 宿主**：按钮只派发意图，
   * `OverlayDialogs` 统一监听，所以 overlay 槽位永远只有一条注册。
   */
  const SHUTDOWN_REQUEST_EVENT = 'dsh-plugin-besket:request-shutdown'
  /** 自定义事件：重启流程状态变了（设置页与浮层横幅订阅同一份状态）。 */
  const RESTART_CHANGED_EVENT = 'dsh-plugin-besket:restart-changed'
  /**
   * 自定义事件：某会话的「已删轮次」变了。
   *
   * ⚠️ 必须有这个广播。踩过的坑：删除成功后只清了 `deletedTurnsCache`，
   * 但没有**任何东西会再去读它**——标记组件的 `useEffect` 依赖是 `[turn, sessionId]`，
   * 删除发生在这两个值之外，所以它既不重跑，也没人通知它。
   * 结果是「服务端删掉了、界面还显示着，刷新页面才对」。
   */
  const TURNS_CHANGED_EVENT = 'dsh-plugin-besket:turns-changed'

  /**
   * 删除一轮时，该轮各行**收起折叠**的时长。
   *
   * 时序是：先量出像素高度 → 下一帧开始过渡 → 过渡结束才 `display: none`。
   * 期间立刻带上 `hidden` 的语义（`aria-hidden`），只是视觉收尾延后。
   */
  const TURN_FADE_MS = 240

  /**
   * 一轮里多行之间的收起间隔。
   *
   * 三行（问题 / 回复 / 操作条）同时收起会缩成一团；各延后这么多毫秒，看起来才是
   * 「自上而下卷起来」。
   */
  const TURN_FADE_STAGGER_MS = 50

  // ---------------------------------------------------------------------------
  // 「提醒与花费」：notify（任务完成铃声）与 cost（每轮花费）两个**独立开关**的组件行
  //
  // 两个功能都只发生在浏览器里：完成铃声靠 `uiSession.sessionStatus` 的 running 边沿，
  // 每轮花费靠 Chat 已经算好的 `turn-tail.tokenUsage`（精确的 provider 用量）乘一份价目表。
  // host 端每行各有一条只读探针，没有请求体、没有模型工具，所以这里不需要任何新的 HTTP 交互。
  //
  // 下面这些常量与函数沿用 `observe` 作为「提醒与花费」这个统称（`__dshBesket.observe`
  // 仍是两行共用的排障抓手）；界面上的入口、插件列表里的行与设置页的两节都按 notify / cost 分开。
  // ---------------------------------------------------------------------------

  /**
   * 设置存浏览器 localStorage，不进 profile、不写任何文件：插件仍然只有「会话日志」这一份
   * 持久事实。换浏览器或清掉站点数据会回到默认值；设置页里每改一项即刻生效。
   */
  const OBSERVE_PREFS_KEY = 'dsh-plugin-besket:observe'
  /** 改名前的 localStorage 键：只读兜底，读到旧值就继续用（下一次保存会写新键，旧键不再写）。 */
  const LEGACY_OBSERVE_PREFS_KEYS = ['dsh-agent-control:observe']
  /** 设置变化广播：设置页与铃声监听读的是同一份模块级快照。 */
  const OBSERVE_PREFS_EVENT = 'dsh-plugin-besket:observe-prefs'
  /** 完成铃声的可选音效（`none` = 不响）。全部用 Web Audio 现场合成，不带任何音频资源。 */
  const OBSERVE_SOUNDS = ['chime', 'ding', 'bell', 'none']
  /** 默认设置：开铃、三音、60% 音量、所有会话的完成都提醒、显示每轮花费。 */
  const DEFAULT_OBSERVE_PREFS = {
    chime: true,
    sound: 'chime',
    volume: 0.6,
    /** `all` = 任何会话完成都响；`current` = 只响当前正在看的那个会话。 */
    scope: 'all',
    /** 完成时同时弹一条系统通知（浏览器 Notification）。默认关，首次打开要授权；与铃声开关互不影响。 */
    systemNotify: false,
    cost: true,
    /** 自定义价目表（按 `provider/model` 覆盖内置表）；`null` = 只用内置表。 */
    pricing: null,
  }

  /**
   * 三个合成音效的音高与包络（单位：赫兹 / 秒）。
   *
   * 用固定音高而不是从资源文件解码：插件没有静态资源目录，音频文件会随 `files` 一起发布、
   * 还要处理 MIME 与缓存，成本远大于收益。合成音在任何浏览器里都能出声，也能按音量缩放。
   */
  const SOUND_TONES = {
    chime: [
      { frequency: 523.25, at: 0, duration: 0.16, gain: 0.6 },
      { frequency: 659.25, at: 0.1, duration: 0.18, gain: 0.6 },
      { frequency: 783.99, at: 0.2, duration: 0.34, gain: 0.55 },
    ],
    ding: [{ frequency: 880, at: 0, duration: 0.5, gain: 0.5 }],
    bell: [
      { frequency: 1046.5, at: 0, duration: 1.2, gain: 0.5 },
      { frequency: 1568, at: 0, duration: 0.9, gain: 0.18 },
      { frequency: 2093, at: 0, duration: 0.6, gain: 0.1 },
    ],
  }

  /** 金额折算的基数：价目表里的单价都是「每百万 token」。 */
  const PRICE_UNIT = 1_000_000

  /**
   * 内置价目表：每百万 token 的人民币单价，按 `provider/model` 精确匹配。
   *
   * 数值抄自 DeepSeek 官方《模型 & 价格》（2026-11 抓取）：
   * deepseek-flash 高峰时段输入（缓存命中）0.04、输入（未命中）2、输出 8；空闲时段全部减半；
   * deepseek-v4-pro 高峰 0.30 / 9.0 / 27.0，空闲减半。DeepSeek 不报告缓存写 token，
   * 所以 `cacheWrite` 记 0；其它 provider 若报告了这一桶，可在设置页用自定义价目表覆盖。
   *
   * **价格会变**：这里只是默认值。未知模型一律显示「—」，不猜价格；金额也都标成估算。
   */
  const BUILTIN_PRICING = {
    'deepseek-official/deepseek-flash': {
      currency: 'CNY',
      peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
    },
    'deepseek-official/deepseek-v4-pro': {
      currency: 'CNY',
      peak: { input: 9, cacheRead: 0.3, cacheWrite: 0, output: 27 },
      offPeak: { input: 4.5, cacheRead: 0.15, cacheWrite: 0, output: 13.5 },
    },
  }

  /**
   * 内置「模型级」价目表：每百万 token 的**美元**单价，键是归一化后的模型名。
   *
   * 用途：OpenRouter 这类聚合 provider 的 `routes.model` 形如 `anthropic/claude-opus-5.5`，
   * 根本对不上 `provider/model` 精确表（那是给自家 provider 用的）。这里按**模型本身**记价，
   * 查表时先去掉 provider 前缀、把版本里的点换成横线、去掉日期后缀，再匹配。
   *
   * 数值来自公开的模型价格目录（litellm 的 `model_prices_and_context_window.json`，2026-11 抓取），
   * 取各厂商**官方直连价**；聚合 provider（OpenRouter 等）可能加价，所以金额仍是**估算**，
   * 设置页始终可以用自定义价目表整条覆盖。没有峰谷：同一个价同时当高峰与空闲价。
   */
  const BUILTIN_MODEL_PRICING = {
    // Anthropic
    'claude-opus-5-5': { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
    'claude-opus-5': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
    'claude-opus-4-5': { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
    'claude-sonnet-5-5': { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
    'claude-sonnet-5': { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 },
    'claude-sonnet-4-6': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
    'claude-sonnet-4-5': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
    'claude-haiku-4-5': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 },
    'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    // OpenAI
    'gpt-5-6': { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 20 },
    'gpt-5-5': { input: 5, cacheRead: 0.5, cacheWrite: 0, output: 30 },
    'gpt-5-4': { input: 2.5, cacheRead: 0.25, cacheWrite: 0, output: 15 },
    'gpt-5-4-mini': { input: 0.75, cacheRead: 0.075, cacheWrite: 0, output: 4.5 },
    'gpt-5-4-nano': { input: 0.2, cacheRead: 0.02, cacheWrite: 0, output: 1.25 },
    'gpt-5-2': { input: 1.75, cacheRead: 0.175, cacheWrite: 0, output: 14 },
    'gpt-5-1': { input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10 },
    'gpt-5-mini': { input: 0.25, cacheRead: 0.025, cacheWrite: 0, output: 2 },
    'gpt-5-nano': { input: 0.05, cacheRead: 0.005, cacheWrite: 0, output: 0.4 },
    'gpt-5': { input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10 },
    'gpt-4-1': { input: 2, cacheRead: 0.5, cacheWrite: 0, output: 8 },
    'gpt-4-1-mini': { input: 0.4, cacheRead: 0.1, cacheWrite: 0, output: 1.6 },
    'gpt-4-1-nano': { input: 0.1, cacheRead: 0.025, cacheWrite: 0, output: 0.4 },
    'o3-mini': { input: 1.1, cacheRead: 0.275, cacheWrite: 0, output: 4.4 },
    'o3': { input: 2, cacheRead: 0.5, cacheWrite: 0, output: 8 },
    'o4-mini': { input: 1.1, cacheRead: 0.275, cacheWrite: 0, output: 4.4 },
    // Google
    'gemini-2-5-pro': { input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10 },
    'gemini-2-5-flash': { input: 0.3, cacheRead: 0.03, cacheWrite: 0, output: 2.5 },
    'gemini-2-5-flash-lite': { input: 0.1, cacheRead: 0.01, cacheWrite: 0, output: 0.4 },
    // xAI
    'grok-4-7': { input: 2, cacheRead: 0.5, cacheWrite: 0, output: 6 },
    'grok-4-6': { input: 2, cacheRead: 0.5, cacheWrite: 0, output: 6 },
    'grok-4-5': { input: 2, cacheRead: 0.3, cacheWrite: 0, output: 6 },
    'grok-4-3': { input: 1.25, cacheRead: 0.2, cacheWrite: 0, output: 2.5 },
    'grok-4': { input: 3, cacheRead: 0, cacheWrite: 0, output: 15 },
    // DeepSeek（OpenRouter 等聚合 provider 的美元口径；自家 provider 仍走上面的 CNY 峰谷表）
    'deepseek-chat': { input: 0.28, cacheRead: 0.028, cacheWrite: 0, output: 0.42 },
    'deepseek-reasoner': { input: 0.28, cacheRead: 0.028, cacheWrite: 0, output: 0.42 },
  }

  /**
   * 把模型 id 归一化成「模型本身」的名字，用于跨 provider 匹配价格。
   *
   * `anthropic/claude-opus-5.5` → `claude-opus-5-5`；`openai/gpt-5.1-2025-11-13` → `gpt-5-1`；
   * `google/gemini-2.5-pro` → `gemini-2-5-pro`。只做字符串层面的规范化，不做语义猜测。
   */
  function normalizeModelId(model) {
    let name = String(model ?? '').toLowerCase().trim()
    const slash = name.lastIndexOf('/')
    if (slash !== -1) name = name.slice(slash + 1)
    name = name.replace(/\./g, '-')
    name = name.replace(/-v\d+:\d+$/, '')
    name = name.replace(/-\d{4}-\d{2}-\d{2}$/, '')
    name = name.replace(/-\d{8}$/, '')
    name = name.replace(/-latest$/, '')
    return name
  }

  /** 设置页里那套控件与花费徽章的样式类（追加进 STYLE_CSS）。 */
  const COST_CLASS = 'dsh-plugin-besket-cost'
  const OBSERVE_CONTROL_CLASS = 'dsh-plugin-besket-observe-control'
  const OBSERVE_VALUE_CLASS = 'dsh-plugin-besket-observe-value'
  /** 控件旁边的辅助文案（系统通知的权限状态）：tertiary 12/18，与开关分开。 */
  const OBSERVE_HINT_CLASS = 'dsh-plugin-besket-observe-hint'
  const OBSERVE_SELECT_CLASS = 'dsh-plugin-besket-observe-select'
  const OBSERVE_PRICING_CLASS = 'dsh-plugin-besket-observe-pricing'
  const OBSERVE_TEXTAREA_CLASS = 'dsh-plugin-besket-observe-textarea'
  /**
   * 开关与音量滑块。
   *
   * 开关的结构与外观都照官方 `Switch` 原语：`button[type=button][role=switch][aria-checked]`
   * 里面一个 span 滑块，36×20 / 999px 圆角 / 2px 内边距 / `--dsw-alias-border-l3` 轨道一律抄
   * `_switch_1ik0f_5` 与 `_thumb_1ik0f_33` 的规则；拿不到原语时由本文件的兜底按钮渲染同样的结构。
   * 音量滑块官方没有对应控件，按官方 token 自绘轨道与圆形 thumb（不再用 accent-color 的浏览器彩色）。
   */
  const SWITCH_CLASS = 'dsh-plugin-besket-switch'
  const SWITCH_THUMB_CLASS = 'dsh-plugin-besket-switch-thumb'
  const OBSERVE_RANGE_CLASS = 'dsh-plugin-besket-observe-range'
  /** 已填充段的比例，由 React 以行内自定义属性写进滑块。 */
  const RANGE_FILL_VAR = '--dsh-plugin-besket-range-fill'

  /** 模块级设置快照：第一次读时从 localStorage 解析，之后靠 `saveObservePrefs` 更新。 */
  let observePrefsCache

  /**
   * 这一轮按高峰价还是空闲价算。
   *
   * DeepSeek 官方的口径：北京时间周一至周五（不含法定节假日）09:00–12:00 与 14:00–18:00
   * 是高峰，其余时段（含周末）是空闲。**节假日没有公开的机器可读日历**，这里按工作日算，
   * 所以节假日的花费会被高估一倍——宁可高估也不要低估。
   *
   * @param {number} [timestampMs] - 该轮结束时间；拿不到就用当前时间。
   * @returns {boolean} 高峰时段为 true；时区信息拿不到时也按高峰处理（高估）。
   */
  function isPeakPricingTime(timestampMs) {
    const time = Number.isFinite(timestampMs) ? timestampMs : Date.now()
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
      const parts = formatter.formatToParts(new Date(time))
      const pick = (type) => parts.find((part) => part.type === type)?.value
      const weekday = pick('weekday')
      const hour = Number(pick('hour'))
      const minute = Number(pick('minute'))
      if (!Number.isInteger(hour) || !Number.isInteger(minute)) return true
      if (weekday === 'Sat' || weekday === 'Sun') return false
      const minutes = hour * 60 + minute
      return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
    } catch {
      return true
    }
  }

  /** 把用户填的价目表规范化成 `{ currency, peak, offPeak }`；坏字段回落到 `fallback`。 */
  function normalizePriceBand(band, fallback) {
    const source = band !== null && typeof band === 'object' ? band : {}
    const read = (key) => {
      const value = Number(source[key])
      return Number.isFinite(value) && value >= 0 ? value : fallback[key]
    }
    return {
      input: read('input'),
      cacheRead: read('cacheRead'),
      cacheWrite: read('cacheWrite'),
      output: read('output'),
    }
  }

  /** 当前生效的价目表：内置表 + 设置里的自定义覆盖（按 `provider/model` 整条覆盖）。 */
  function observePricingTable() {
    const table = {}
    // 模型级内置表（美元，无峰谷）：同一个价同时当高峰与空闲价。
    for (const [key, band] of Object.entries(BUILTIN_MODEL_PRICING)) {
      table[key] = { currency: 'USD', peak: { ...band }, offPeak: { ...band } }
    }
    for (const [key, entry] of Object.entries(BUILTIN_PRICING)) table[key] = { ...entry }
    const custom = getObservePrefs().pricing
    if (custom === null || typeof custom !== 'object') return table
    for (const [key, entry] of Object.entries(custom)) {
      if (typeof key !== 'string' || key === '') continue
      if (entry === null || typeof entry !== 'object') continue
      const base = table[key] ?? {
        currency: 'CNY',
        peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      }
      table[key] = {
        currency: typeof entry.currency === 'string' ? entry.currency : base.currency,
        // 允许只写一份扁平单价：它同时当高峰价用，空闲价沿用基表。
        peak: normalizePriceBand(entry.peak ?? entry, base.peak),
        offPeak: normalizePriceBand(entry.offPeak ?? entry, base.offPeak),
      }
    }
    return table
  }

  /**
   * 查一条路由对应的价格条目。顺序：
   *   1. `provider/model` 精确（自家 provider 的 DeepSeek 峰谷表、用户的精确覆盖）；
   *   2. 归一化后的模型名精确（`anthropic/claude-opus-5.5` → `claude-opus-5-5`）；
   *   3. 模型名前缀匹配（`gpt-5-chat` 落到 `gpt-5`，`claude-opus-5-5-20260101` 已在第 2 步归一化命中）。
   *
   * @param {Record<string, any>} table - 合并后的价目表。
   * @param {string} provider - 路由的 provider 名。
   * @param {string} model - 路由的模型 id（可能带 provider 前缀）。
   * @returns {{ key: string, entry: any, matched: 'exact' | 'model' | 'prefix' } | undefined}
   */
  function lookupModelEntry(table, provider, model) {
    const exactKey = `${provider}/${model}`
    if (table[exactKey] !== undefined) return { key: exactKey, entry: table[exactKey], matched: 'exact' }
    const normalized = normalizeModelId(model)
    if (normalized === '') return undefined
    if (table[normalized] !== undefined) return { key: normalized, entry: table[normalized], matched: 'model' }
    // 前缀匹配只在内置模型表里做：用户表与 provider 表都是精确键，按前缀猜会误配。
    const candidates = Object.keys(BUILTIN_MODEL_PRICING)
      .filter((key) => normalized.startsWith(key) || key.startsWith(normalized))
    if (candidates.length === 0) return undefined
    candidates.sort((a, b) => b.length - a.length)
    const key = candidates[0]
    if (table[key] === undefined) return undefined
    return { key, entry: table[key], matched: 'prefix' }
  }

  /** 把一轮的 token 用量折算成金额（纯函数，离线测试直接调）。 */
  function computeTurnCost(usage, options = {}) {
    if (usage === null || typeof usage !== 'object') return null
    const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0)
    const buckets = {
      uncachedInput: count(usage.uncachedInputTokens),
      cacheRead: count(usage.cacheReadTokens),
      cacheWrite: count(usage.cacheWriteTokens),
      output: count(usage.outputTokens),
    }
    const routes = Array.isArray(usage.routes)
      ? usage.routes.filter((route) => route !== null && typeof route === 'object')
      : []
    const route = routes.length > 0
      ? { provider: String(routes[0].provider ?? ''), model: String(routes[0].model ?? '') }
      : null
    const table = options.table ?? observePricingTable()
    const lookup = route === null ? undefined : lookupModelEntry(table, route.provider, route.model)
    const peak = options.peak ?? isPeakPricingTime(options.time)
    if (lookup === undefined) {
      return { known: false, route, routeCount: routes.length, peak, buckets, usage }
    }
    const entry = lookup.entry
    const band = peak ? entry.peak : entry.offPeak
    const cost = (buckets.uncachedInput * band.input
      + buckets.cacheRead * band.cacheRead
      + buckets.cacheWrite * band.cacheWrite
      + buckets.output * band.output) / PRICE_UNIT
    return {
      known: true,
      route,
      routeCount: routes.length,
      peak,
      buckets,
      band,
      currency: entry.currency ?? 'CNY',
      cost,
      usage,
      /** 命中的价目键与匹配方式，排障与 tooltip 用。 */
      pricingKey: lookup.key,
      matched: lookup.matched,
    }
  }

  /** 金额文案：小于 1 元保留四位，大于等于 1 元保留两位，极小的金额不写成 0。 */
  function formatCost(cost, currency = 'CNY') {
    const symbol = currency === 'USD' ? '$' : (currency === 'CNY' ? '¥' : `${currency} `)
    const value = Number.isFinite(cost) && cost > 0 ? cost : 0
    if (value === 0) return `${symbol}0`
    if (value < 0.00005) return `<${symbol}0.0001`
    if (value < 1) return `${symbol}${value.toFixed(4)}`
    return `${symbol}${value.toFixed(2)}`
  }

  /** 一轮花费的明细文案（放在原生 `title` 里，多行用换行分隔）。 */
  function describeTurnCost(result, t = translate) {
    if (result === null) return ''
    const lines = []
    if (result.known !== true) {
      lines.push(t('cost.unknown'))
      if (result.route !== null) lines.push(`${result.route.provider}/${result.route.model}`)
      const buckets = result.buckets ?? {}
      lines.push(`${t('cost.usageLine')}: ${buckets.uncachedInput ?? 0} / ${buckets.cacheRead ?? 0} / ${buckets.cacheWrite ?? 0} / ${buckets.output ?? 0}`)
      lines.push(t('cost.unknownHint'))
      return lines.join('\n')
    }
    if (result.routeCount > 1) lines.push(t('cost.mixedRoutes'))
    if (result.matched !== 'exact') {
      lines.push(t('cost.pricingFrom').replace('{key}', String(result.pricingKey ?? '')))
    }
    const band = result.band
    const money = (value, price) => `${value} × ${symbolOf(result.currency)}${price}/M`
    lines.push(`${t('cost.uncachedInput')}: ${money(result.buckets.uncachedInput, band.input)}`)
    lines.push(`${t('cost.cacheRead')}: ${money(result.buckets.cacheRead, band.cacheRead)}`)
    if (result.buckets.cacheWrite > 0) {
      lines.push(`${t('cost.cacheWrite')}: ${money(result.buckets.cacheWrite, band.cacheWrite)}`)
    }
    lines.push(`${t('cost.output')}: ${money(result.buckets.output, band.output)}`)
    lines.push(`${t('cost.total')}: ${formatCost(result.cost, result.currency)}`)
    lines.push(result.peak ? t('cost.peak') : t('cost.offPeak'))
    return lines.join('\n')
  }

  /** 币种符号（与 `formatCost` 同一套规则）。 */
  function symbolOf(currency) {
    if (currency === 'USD') return '$'
    if (currency === 'CNY' || currency === undefined) return '¥'
    return `${currency} `
  }

  /** 规范化一份设置（坏值一律回落到默认值，不抛）。 */
  function normalizeObservePrefs(raw) {
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    const sound = OBSERVE_SOUNDS.includes(source.sound) ? source.sound : DEFAULT_OBSERVE_PREFS.sound
    const volume = Number(source.volume)
    return {
      chime: source.chime !== false,
      sound,
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_OBSERVE_PREFS.volume,
      scope: source.scope === 'current' ? 'current' : 'all',
      systemNotify: source.systemNotify === true,
      cost: source.cost !== false,
      pricing: source.pricing !== null && typeof source.pricing === 'object' && !Array.isArray(source.pricing)
        ? source.pricing
        : null,
    }
  }

  /** 把自定义价目表格式化进设置页的文本框；没有自定义时是空串。 */
  function formatPricingDraft(pricing) {
    if (pricing === null || typeof pricing !== 'object' || Array.isArray(pricing)) return ''
    try {
      return JSON.stringify(pricing, null, 2)
    } catch {
      return ''
    }
  }

  /** 读设置：第一次从 localStorage 解析，之后读模块级快照。 */
  function getObservePrefs() {
    if (observePrefsCache !== undefined) return observePrefsCache
    let parsed
    try {
      // 走 window.localStorage 而不是 globalThis.localStorage：Node 的全局 localStorage 访问
      // 会打一条实验性警告（本机离线测试里就出现过），窗口对象上没有它时干脆什么都不读。
      let raw = globalThis.window?.localStorage?.getItem?.(OBSERVE_PREFS_KEY)
      if (raw === null || raw === undefined || raw === '') {
        for (const legacyKey of LEGACY_OBSERVE_PREFS_KEYS) {
          const legacyRaw = globalThis.window?.localStorage?.getItem?.(legacyKey)
          if (typeof legacyRaw === 'string' && legacyRaw !== '') { raw = legacyRaw; break }
        }
      }
      parsed = typeof raw === 'string' && raw !== '' ? JSON.parse(raw) : undefined
    } catch {
      parsed = undefined
    }
    observePrefsCache = normalizeObservePrefs(parsed)
    return observePrefsCache
  }

  /** 改一份设置：合并 → 缓存 → 写 localStorage → 广播。写失败只影响持久化，不影响当前页面。 */
  function saveObservePrefs(patch) {
    observePrefsCache = normalizeObservePrefs({ ...getObservePrefs(), ...patch })
    try {
      globalThis.window?.localStorage?.setItem?.(OBSERVE_PREFS_KEY, JSON.stringify(observePrefsCache))
    } catch {
      // 隐私模式 / 配额满：这次改动在当前页面照样生效，只是刷新后回到默认值。
    }
    try {
      window.dispatchEvent?.(new CustomEvent(OBSERVE_PREFS_EVENT))
    } catch {
      // 没有 window（离线测试）时不需要广播。
    }
    return observePrefsCache
  }

  /** 已经真正发出声的次数（排障与真机验证用：能据此判断「完成边沿确实触发了播放」）。 */
  let observeChimeCount = 0

  /** 浏览器端的 AudioContext（只建一次；拿不到音频能力时返回 null）。 */
  let observeAudioContext
  function ensureAudioContext() {
    if (observeAudioContext !== undefined) return observeAudioContext
    const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext
    if (typeof Ctor !== 'function') {
      observeAudioContext = null
      return observeAudioContext
    }
    try {
      observeAudioContext = new Ctor()
    } catch {
      observeAudioContext = null
    }
    return observeAudioContext
  }

  /** 恢复被浏览器挂起的音频上下文（自动播放策略；拿不到就静默放弃）。 */
  function resumeAudio(engine) {
    try {
      if (engine !== null && engine.state === 'suspended' && typeof engine.resume === 'function') {
        const resumed = engine.resume()
        if (resumed !== null && typeof resumed === 'object' && typeof resumed.catch === 'function') {
          resumed.catch(() => {})
        }
      }
    } catch {
      // 恢复失败只意味着这次没声音。
    }
  }

  /** 按预设合成一次提示音。返回是否真的发出了声。 */
  function playCompletionChime(sound, volume) {
    const tones = SOUND_TONES[sound]
    if (tones === undefined) return false
    const engine = ensureAudioContext()
    if (engine === null) return false
    try {
      resumeAudio(engine)
      const master = engine.createGain()
      master.gain.value = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : DEFAULT_OBSERVE_PREFS.volume))
      master.connect(engine.destination)
      const start = engine.currentTime + 0.02
      for (const tone of tones) {
        const oscillator = engine.createOscillator()
        const envelope = engine.createGain()
        oscillator.type = sound === 'bell' ? 'sine' : 'triangle'
        oscillator.frequency.value = tone.frequency
        const toneStart = start + tone.at
        envelope.gain.setValueAtTime(0.0001, toneStart)
        envelope.gain.exponentialRampToValueAtTime(Math.max(0.0002, tone.gain), toneStart + 0.012)
        envelope.gain.exponentialRampToValueAtTime(0.0001, toneStart + tone.duration)
        oscillator.connect(envelope)
        envelope.connect(master)
        oscillator.start(toneStart)
        oscillator.stop(toneStart + tone.duration + 0.02)
      }
      observeChimeCount += 1
      return true
    } catch {
      return false
    }
  }

  /** 浏览器要求先有用户手势才允许出声：第一次点按 / 按键时把 AudioContext 建好并恢复。 */
  function armAudioUnlock() {
    if (typeof document === 'undefined' || document === null) return
    const unlock = () => {
      try {
        resumeAudio(ensureAudioContext())
      } catch {
        // 拿不到音频能力时静默降级：铃声不响不该影响别的功能。
      }
      document.removeEventListener?.('pointerdown', unlock, true)
      document.removeEventListener?.('keydown', unlock, true)
    }
    document.addEventListener?.('pointerdown', unlock, true)
    document.addEventListener?.('keydown', unlock, true)
  }

  // --- 系统通知（Notification API）------------------------------------------------
  //
  // 只用浏览器标准能力，不调 PowerShell / osascript：网页版与桌面版（Electron）因此走同一份
  // 代码，通知的身份由「哪个页面发出的」决定（桌面版里就是 Harness 自己）。
  // 浏览器要求请求权限必须由用户手势触发，所以权限请求只从设置页的开关 / 测试按钮发起；
  // 完成边沿这一侧只读 `Notification.permission`，绝不主动弹授权框。

  /** 系统通知的构造函数（拿不到就返回 null；Electron 里同样是这个全局）。 */
  function notificationCtor() {
    const Ctor = globalThis.Notification
    return typeof Ctor === 'function' ? Ctor : null
  }

  /** 当前通知权限：`granted` / `denied` / `default` / `unsupported`（环境根本没有通知能力）。 */
  function notificationPermission() {
    const Ctor = notificationCtor()
    if (Ctor === null) return 'unsupported'
    const permission = Ctor.permission
    return permission === 'granted' || permission === 'denied' ? permission : 'default'
  }

  /**
   * 请求通知权限；**只能从用户手势里调用**（浏览器会静默拒绝自动请求）。
   *
   * 已经 granted / denied 时直接返回现状：浏览器不会再次弹授权框，反复调用没有意义。
   */
  function requestNotificationPermission() {
    const Ctor = notificationCtor()
    if (Ctor === null) return Promise.resolve('unsupported')
    const current = notificationPermission()
    if (current !== 'default' || typeof Ctor.requestPermission !== 'function') return Promise.resolve(current)
    try {
      const pending = Ctor.requestPermission()
      if (pending === null || typeof pending !== 'object' || typeof pending.then !== 'function') {
        // 老实现只接回调、返回 undefined：那一次的结果无从得知，按现状再读一次。
        return Promise.resolve(notificationPermission())
      }
      // 有些环境（无头浏览器、被站点策略阻断的页面）会让这个 Promise **永远不落定**：
      // 授权框既不弹、也不 resolve。给它一个上限，超时按当前权限处理，
      // 否则按钮点下去会一直没有任何反馈——正是这个功能上一版被投诉的样子。
      return new Promise((resolve) => {
        let settled = false
        const finish = (value) => {
          if (settled) return
          settled = true
          resolve(value === 'granted' || value === 'denied' ? value : notificationPermission())
        }
        const timer = setTimeout(() => finish(notificationPermission()), NOTIFICATION_PERMISSION_TIMEOUT_MS)
        pending.then(
          (result) => { clearTimeout(timer); finish(result) },
          () => { clearTimeout(timer); finish(notificationPermission()) },
        )
      })
    } catch {
      return Promise.resolve(notificationPermission())
    }
  }

  /** 授权请求的最长等待：超时后按当前权限处理，保证调用方总能拿到一个结果。 */
  const NOTIFICATION_PERMISSION_TIMEOUT_MS = 6000

  /**
   * 系统通知相对铃声的延迟（毫秒）：**先响铃，再弹窗**。
   *
   * Windows 上的系统通知自己也会有一声提示音（由系统设置决定，网页的 `silent` 不一定压得住），
   * 与我们的铃声同时出现就成了两声响。先把铃声放出去、稍等再弹通知，两个声音自然错开。
   * 排障抓手可以把它临时改成 0（测试用）。
   */
  let notificationDelayMs = 600

  /** 已经真的弹出过的系统通知条数（排障与真机验证用）。 */
  let observeNotificationCount = 0

  /** 会话标题：拿不到就用空串（通知正文退回一句通用说明）。 */
  function sessionTitleOf(sessionId) {
    try {
      const item = sessionsService?.list?.getSnapshot?.()?.byId?.[sessionId]
      const title = item?.title ?? item?.displayTitle
      return typeof title === 'string' ? title.trim() : ''
    } catch {
      return ''
    }
  }

  /** 点通知回到对应会话：聚焦窗口 + 复用删除流程里同一个公开入口（拿不到就只聚焦）。 */
  function focusSession(sessionId) {
    try {
      globalThis.window?.focus?.()
    } catch {
      // 聚焦是体验加分项，失败不影响打开会话。
    }
    const ui = lookupUiWorkspace()
    if (ui === null || ui === undefined || typeof ui.openSession !== 'function') return false
    try {
      ui.openSession(sessionId)
      return true
    } catch {
      return false
    }
  }

  /**
   * 弹一条「任务完成」系统通知。返回是否真的弹出去。
   *
   * 默认 `silent: true`：声音由上面那条铃声负责，通知只负责视觉，避免同一次完成响两下。
   * `tag` 按会话固定：同一个会话连续完成时新通知替换旧的，不会在通知中心堆一串。
   * 手动「测试通知」会传 `{ silent: false, tag: … }`——用户在场且只想确认这条通知真的出现了。
   */
  function showCompletionNotification(sessionId, options) {
    const Ctor = notificationCtor()
    if (Ctor === null || Ctor.permission !== 'granted') return false
    const title = translate('notify.system.notificationTitle')
    const sessionTitle = sessionTitleOf(sessionId)
    const body = sessionTitle !== '' ? sessionTitle : translate('notify.system.notificationBody')
    try {
      const banner = new Ctor(title, {
        body,
        tag: options?.tag ?? `${PLUGIN_ID}:${sessionId}`,
        silent: options?.silent !== false,
      })
      if (banner !== null && typeof banner === 'object') {
        banner.onclick = () => {
          try {
            banner.close?.()
          } catch {
            // 关不掉的通知不影响跳转。
          }
          focusSession(sessionId)
        }
        banner.onerror = () => {}
      }
      observeNotificationCount += 1
      return true
    } catch {
      return false
    }
  }

  /**
   * 排一条完成通知：先让铃声响起，延迟后再弹系统通知。
   *
   * @param {string} sessionId - 会话 id（同时派生通知 tag）。
   * @param {{ silent?: boolean, tag?: string, delayMs?: number }} [options] - 透传给 `showCompletionNotification`。
   * @param {(sent: boolean) => void} [onDone] - 真正弹完之后回调（测试按钮用它更新结果文案）。
   */
  function scheduleCompletionNotification(sessionId, options, onDone) {
    const run = () => {
      const sent = showCompletionNotification(sessionId, options)
      if (typeof onDone === 'function') onDone(sent)
    }
    const delay = options?.delayMs ?? notificationDelayMs
    if (!(delay > 0)) {
      run()
      return
    }
    setTimeout(run, delay)
  }

  /** 这个会话是不是子代理会话（子代理完成不响铃：它们通常由另一个任务触发，响了反而吵）。 */
  function isSubagentSession(sessionId) {
    try {
      const list = sessionsService?.list?.getSnapshot?.()
      return list?.byId?.[sessionId]?.origin === 'subagent'
    } catch {
      return false
    }
  }

  /**
   * 从会话状态快照里找出「刚刚完成任务」的会话，按开关分别响铃 / 弹系统通知。
   *
   * 判据是 `running` 的 true → false 边沿：只有**之前确实在跑**的会话才算完成，
   * 首次快照（页面刚打开）不会被误当成完成。铃声一次快照最多响一声；
   * 系统通知按会话各弹一条（tag 相同，同一会话重复完成是替换而不是堆叠）。
   *
   * 两个开关互不影响：只开铃声就不弹通知，只开通知就只弹不响，都关就安静完成。
   */
  function notifyCompletedSessions(previous, next) {
    if (next === null || typeof next !== 'object' || typeof next.forEach !== 'function') return
    const prefs = getObservePrefs()
    const wantChime = prefs.chime === true && prefs.sound !== 'none'
    const wantBanner = prefs.systemNotify === true && notificationPermission() === 'granted'
    if (!wantChime && !wantBanner) return
    const completed = []
    next.forEach((status, sessionId) => {
      const before = typeof previous?.get === 'function' ? previous.get(sessionId) : undefined
      if (before?.running !== true || status?.running !== false) return
      if (prefs.scope === 'current' && !isMainViewSession(sessionId)) return
      if (isSubagentSession(sessionId)) return
      completed.push(sessionId)
    })
    if (completed.length === 0) return
    if (wantChime) playCompletionChime(prefs.sound, prefs.volume)
    if (wantBanner) {
      // 先响铃、再弹窗：系统通知自己也可能有一声提示音，错开就不会叠在一起。
      for (const sessionId of completed) scheduleCompletionNotification(sessionId)
    }
  }

  /**
   * 装提醒运行时：订阅 `uiSession.sessionStatus`，在完成边沿响铃。
   *
   * 服务可能在 apply 时还没就绪（客户端的装配顺序不保证），所以先 `get` 一次、拿不到再 `inject`。
   * 订阅挂在 `ctx.effect` 上，组件被关掉或页面卸载时自动注销。
   */
  function attachCompletionAlerts(ctx) {
    // 0.3.0-rc.3 起 Cordis 对跨服务属性读取做 inject 校验：读 `uiSession.sessionStatus`
    // 必须在插件的 inject 里同时声明 `uiSession` 与 `uiSession.sessionStatus`
    //（见 dsh-client-ui-session-status 的 README）。两者已经写进 factory 返回的 inject 列表，
    // 所以这里直接取；拿不到时安静地不订阅（不抛错、不影响别的功能——抛错会让整个插件
    // 的 fiber 失败，连已经注册好的槽位一起被拆掉）。
    let source
    try {
      source = ctx?.uiSession?.sessionStatus
    } catch {
      source = undefined
    }
    if (source === null || typeof source !== 'object') return
    if (typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') return
    let previous = source.getSnapshot()
    const onStatus = () => {
      const next = source.getSnapshot()
      try {
        notifyCompletedSessions(previous, next)
      } catch {
        // 提醒失败只影响提醒本身，绝不冒泡到会话状态订阅方。
      }
      previous = next
    }
    const unsubscribe = source.subscribe(onStatus)
    if (typeof unsubscribe === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { unsubscribe() }, `${PLUGIN_ID}: 完成提醒`)
    }
  }

  /** 读 Chat 发布到这一轮身上的 `turn-tail` 数据（拿不到就是 undefined，绝不抛）。 */
  function readTurnTail(turn) {
    try {
      return turn?.data?.get?.('turn-tail')
    } catch {
      return undefined
    }
  }

  /** 订阅 `turn-tail` 数据的身份稳定源；没有这个接口时返回 undefined（组件退化为只读一次）。 */
  function readTurnTailSource(turn) {
    try {
      return turn?.data?.source?.('turn-tail')
    } catch {
      return undefined
    }
  }

  /**
   * 重启进度态机的全部阶段（见 `nextRestartPhase`）。
   *
   * 时间线：`idle → confirming → requested → shutting-down → starting → reconnecting → done | failed`。
   * `starting` 与 `reconnecting` 都只由「状态请求失败」推出——重启期间 HTTP 本来就不通，
   * 那不是错误，只是「旧进程已经没了」与「还在等新进程」的区别（分界见 `RESTART_RECONNECT_AFTER_MS`）。
   */
  const RESTART_PHASES = [
    'idle', 'confirming', 'requested', 'shutting-down', 'starting', 'reconnecting', 'done', 'failed',
  ]
  /** 已经提交出去、还没落定的阶段：这些阶段里按钮禁用、不允许重复提交。 */
  const RESTART_BUSY_PHASES = ['requested', 'shutting-down', 'starting', 'reconnecting']
  /** 需要靠轮询 `status` 往前走的阶段（`requested` 由 POST 自己驱动，不轮询）。 */
  const RESTART_WATCH_PHASES = ['shutting-down', 'starting', 'reconnecting']
  /** 轮询间隔。 */
  const RESTART_POLL_INTERVAL_MS = 1000
  /**
   * 等待新进程的上限。
   *
   * 超了就进 `failed` 并给出人工入口——**不无限转圈**（验收清单第 11 条）。
   */
  const RESTART_TIMEOUT_MS = 120000
  /**
   * 「还在启动」与「在重新连接」的分界。
   *
   * 依据是实测（SPIKE S6）：旧进程 0.7 秒内退出，新进程约 6–7 秒后开始服务，
   * 其中 4 秒左右是 DSH 自身的启动耗时。所以断连后的头几秒说「正在启动」，
   * 之后说「正在等待重新连上」才符合用户看到的东西。
   */
  const RESTART_RECONNECT_AFTER_MS = 8000
  /**
   * 落定成 `done` 之后再补问一次状态的延迟。
   *
   * 等的是辅助进程写 `last.json`：客户端读到「新 bootId」的那一刻，往往正是辅助进程
   * 用它判断就绪的那一刻，此时结果文件还没落盘。
   */
  const RESTART_DONE_REFRESH_MS = 1500

  /**
   * 关闭流程的全部阶段（与重启共用**同一台态机与同一个状态对象**）。
   *
   * 时间线：`idle → shutdown-confirming → shutdown-requested → closing → closed | shutdown-failed`。
   * 「等你确认」刻意**不复用**重启的 `confirming`：一个阶段名对应一个弹窗，
   * 否则两个确认框会同时满足渲染条件。
   */
  const SHUTDOWN_PHASES = ['shutdown-confirming', 'shutdown-requested', 'closing', 'closed', 'shutdown-failed']
  /**
   * 关闭流程的忙碌阶段：已经提交出去、还没落定。
   *
   * `closed` 也算：实例已经退出，不再有任何可提交的动作。
   */
  const SHUTDOWN_BUSY_PHASES = ['shutdown-requested', 'closing', 'closed']
  /** 关闭流程占着界面的阶段（含「等你确认」）：此时重启按钮一律禁用。 */
  const SHUTDOWN_ACTIVE_PHASES = ['shutdown-confirming', ...SHUTDOWN_BUSY_PHASES]
  /** 重启流程占着界面的阶段（含「等你确认」）：此时关闭按钮一律禁用。 */
  const RESTART_ACTIVE_PHASES = ['confirming', ...RESTART_BUSY_PHASES]
  /**
   * 等宿主回答关闭请求的上限。
   *
   * 超了就进 `shutdown-failed` 并给出「重试 / 关闭弹窗」——**不无限转圈**。
   */
  const SHUTDOWN_REQUEST_TIMEOUT_MS = 8000
  /**
   * 202 之后再过多久说「实例已关闭」。
   *
   * 从 202 那一刻起页面就不再指望服务端了，所以这条线只能靠时间：等得够久就说
   * 「可以关掉这个页面」。**不自动刷新页面，也不调 `window.close()`**（浏览器多半不允许，
   * 而且那样会把「谁来关页面」这件事替用户决定掉）。
   */
  const SHUTDOWN_CLOSED_AFTER_MS = 6000
  /** 态机认得的全部阶段：重启 + 关闭（两者共用一台态机，相位互斥由它保证）。 */
  const CONTROL_PHASES = [...RESTART_PHASES, ...SHUTDOWN_PHASES]

  const ENTRY = {
    sessionMenu: 'besket-session-menu',
    turnButton: 'besket-turn-delete',
    turnMarker: 'besket-turn-marker',
    dialog: 'besket-dialog',
    restartSection: 'besket-restart',
    // 提醒与花费（notify / cost 两个独立组件）的三个条目：每轮花费徽章 + 设置页两节。
    turnCost: 'besket-turn-cost',
    notifySection: 'besket-notify',
    costSection: 'besket-cost',
    approveSection: 'besket-approve',
  }

  /**
   * 菜单项兜底用的类（仅在原生 `MenuItemButton` 拿不到时使用）。
   *
   * 度量逐条抄自原语库 `Menu.module.css`：`.item`（最小高度 34、内边距 6×8、13px/20px 字、
   * 间距 6、圆角 `--dsw-radius-md`、`.itemLabel` 省略号）、`.itemIcon`（14×14，色
   * `--dsw-alias-menu-icon`）与 `.danger`（文字与图标都换成 `--dsw-alias-state-error-primary`，
   * 悬停底用 `--dsw-alias-interactive-bg-hover-danger`）。悬停 / 聚焦是伪类，内联样式表达不了，
   * 所以走注入的样式表（见 `ensureStyles`）。
   * 正常路径不会用到它——原生行才是「与其它按钮同尺寸」的保证。
   */
  const MENU_ITEM_CLASS = 'dsh-plugin-besket-menu-item'
  const MENU_ITEM_ICON_CLASS = 'dsh-plugin-besket-menu-item-icon'
  const MENU_ITEM_LABEL_CLASS = 'dsh-plugin-besket-menu-item-label'
  const MENU_ITEM_DANGER_CLASS = 'dsh-plugin-besket-menu-item-danger'

  /**
   * 回复操作条里的图标按钮样式。
   *
   * 度量抄自 `dsh-client-ui-chat` 的 `MessageIconActions.module.css` 的 `.action`
   * （28×28、内边距 6、`--dsw-radius-sm`、tertiary 色，悬停换 `interactive-bg-hover` 与 secondary 色）。
   * 悬停与禁用态是伪类，内联样式表达不了，所以注入一段带本插件前缀的样式表，见 `ensureStyles`。
   */
  const ACTION_CLASS = 'dsh-plugin-besket-action'
  const STYLE_TAG_ID = 'dsh-plugin-besket/styles'
  /** 重启设置页、横幅与兜底按钮的类名（样式一律走 token，不写死颜色）。 */
  const SECTION_CLASS = 'dsh-plugin-besket-section'
  const HEADING_CLASS = 'dsh-plugin-besket-heading'
  const INTRO_CLASS = 'dsh-plugin-besket-intro'
  const ROW_CLASS = 'dsh-plugin-besket-row'
  const ROW_MAIN_CLASS = 'dsh-plugin-besket-row-main'
  const ROW_TITLE_CLASS = 'dsh-plugin-besket-row-title'
  const ROW_DESC_CLASS = 'dsh-plugin-besket-row-desc'
  const KV_CLASS = 'dsh-plugin-besket-kv'
  const KV_KEY_CLASS = 'dsh-plugin-besket-kv-key'
  const KV_VALUE_CLASS = 'dsh-plugin-besket-kv-value'
  const BLOCKER_CLASS = 'dsh-plugin-besket-blocker'
  const ACTIONS_CLASS = 'dsh-plugin-besket-actions'
  const ERROR_CLASS = 'dsh-plugin-besket-error'
  const HINT_CLASS = 'dsh-plugin-besket-hint'
  /** 危险态：就地改写原生 Button 的 primary token（见 STYLE_CSS）。 */
  const DANGER_CLASS = 'dsh-plugin-besket-danger'
  const FALLBACK_BUTTON_CLASS = 'dsh-plugin-besket-button'
  const FALLBACK_BUTTON_SM_CLASS = 'dsh-plugin-besket-button-sm'
  const FALLBACK_BUTTON_OUTLINE_CLASS = 'dsh-plugin-besket-button-outline'
  const FALLBACK_BUTTON_GHOST_CLASS = 'dsh-plugin-besket-button-ghost'
  const BANNER_CLASS = 'dsh-plugin-besket-banner'
  const BANNER_CARD_CLASS = 'dsh-plugin-besket-banner-card'
  const BANNER_TITLE_CLASS = 'dsh-plugin-besket-banner-title'
  const BANNER_DETAIL_CLASS = 'dsh-plugin-besket-banner-detail'
  /**
   * 信息型模态（关闭流程的「正在关闭 / 已关闭」）的内容块。
   *
   * 原生 `Modal` 走 `headless`（见 `renderShutdownInfo`），头 / 正文 / 页脚的内边距
   * 因此要自己给；度量逐条抄已装原生的 `Modal.module.css`，颜色一律走 token。
   */
  const INFO_CONTENT_CLASS = 'dsh-plugin-besket-modal-content'
  const INFO_HEAD_CLASS = 'dsh-plugin-besket-modal-head'
  const INFO_TITLE_CLASS = 'dsh-plugin-besket-modal-title'
  const INFO_BODY_CLASS = 'dsh-plugin-besket-modal-body'
  const INFO_FOOTER_CLASS = 'dsh-plugin-besket-modal-footer'
  /**
   * 下拉箭头。
   *
   * 逐字抄官方 `ModelsSection.module.css` 的 `.selectInput`：同一张 12px 的 chevron
   * （描边 `#81858C`，定位 `right 12px center`）。只把 SVG 里的引号写成 `%22`，
   * 这样整条规则仍是普通单引号字符串，不掺模板字符串。
   */
  const SELECT_CHEVRON_URL = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22'
    + ' width=%2212%22 height=%2212%22 viewBox=%220 0 12 12%22 fill=%22none%22%3E%3Cpath'
    + ' d=%22M3 4.5L6 7.5L9 4.5%22 stroke=%22%2381858C%22 stroke-width=%221.5%22'
    + ' stroke-linecap=%22round%22 stroke-linejoin=%22round%22/%3E%3C/svg%3E'

  const STYLE_CSS = [
    `.${ACTION_CLASS}{display:inline-flex;align-items:center;justify-content:center;flex:none;`
      + 'box-sizing:border-box;width:calc(28px + var(--dsh-content-font-delta,0px));'
      + 'height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;border:none;'
      + 'border-radius:var(--dsw-radius-sm);background:transparent;'
      + 'color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    // 图标常态 15px；只有「本轮最后一刻」的 actions 行（`[data-clock=end]`）才是 17px，
    // 照 MessageIconActions.module.css 的 `.action svg` 与 `.actions[data-clock=end] .action svg`。
    `.${ACTION_CLASS} svg{width:calc(15px + var(--dsh-content-font-delta,0px));`
      + 'height:calc(15px + var(--dsh-content-font-delta,0px))}',
    `[data-clock=end] .${ACTION_CLASS} svg{width:calc(17px + var(--dsh-content-font-delta,0px));`
      + 'height:calc(17px + var(--dsh-content-font-delta,0px))}',
    // 官方悬停只在真有指针的设备上生效（`@media (hover:hover)`），触屏上不留悬停色。
    '@media (hover:hover){'
      + `.${ACTION_CLASS}:hover{background:var(--dsw-alias-interactive-bg-hover);`
      + 'color:var(--dsw-alias-label-secondary)}}',
    `.${ACTION_CLASS}:focus-visible{outline:1.5px solid var(--dsw-focus-ring-color,`
      + 'var(--dsw-alias-state-business-primary));outline-offset:1px}',
    `.${ACTION_CLASS}[data-unavailable]{cursor:default;opacity:.4}`,
    `.${ACTION_CLASS}[data-unavailable]:hover{color:var(--dsw-alias-label-tertiary);background:none}`,
    // ---------------------------------------------------------------------
    // 热重启设置页。度量逐条抄自已装的原生设置页：
    //  · section/heading/intro ← ui-settings-plugins 的 PluginsSettingsSection.module.css
    //  · row/title/desc       ← ui-settings-general 的 DeveloperToolsRow.module.css
    //  · 页签内容列的左右 24px 内边距由宿主的 `.options` 给出，这里不再加水平内边距。
    // 只用 --dsw-alias-* / --dsw-radius-* / --dsw-focus-ring-* token，明暗两套主题自动成立。
    // ---------------------------------------------------------------------
    `.${SECTION_CLASS}{display:flex;flex-direction:column;gap:12px;max-width:760px;`
      + 'margin-bottom:8px;color:var(--dsw-alias-label-primary)}',
    // 逐字对齐原生 PluginsSettingsSection.module.css 的 .heading / .intro（连行高都不另设）。
    `.${HEADING_CLASS}{margin:0;font-size:18px;font-weight:600}`,
    `.${INTRO_CLASS}{margin:0;font-size:13px;color:var(--dsw-alias-label-tertiary)}`,
    // 逐条抄 PreferenceRow.module.css 的 .row / .rowText / .title / .desc：行本身只有 8px 间距，
    // 靠 rowText 的 flex:1 把控件推到右边；标题是 14/22 且**不加粗**（400），描述用 tertiary。
    // 每行都留着 border-bottom（官方就是这样），不靠 :last-child 抹掉最后一条。
    `.${ROW_CLASS}{display:flex;align-items:center;gap:8px;padding:16px 0;`
      + 'border-bottom:.5px solid var(--dsw-alias-border-l2)}',
    `.${ROW_MAIN_CLASS}{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;`
      + 'padding-right:48px}',
    // 窄窗口下官方把 48px 收成 16px（只在非 Windows 标题栏、非 macOS 的环境）。
    '@media (width<=767px){html:not([data-windows-titlebar]):not([data-platform=darwin]) '
      + `.${ROW_MAIN_CLASS}{padding-right:16px}}`,
    `.${ROW_TITLE_CLASS}{color:var(--dsw-alias-label-primary);font-size:14px;`
      + 'font-weight:400;line-height:22px}',
    `.${ROW_DESC_CLASS}{color:var(--dsw-alias-label-tertiary);font-size:12px;`
      + 'font-weight:400;line-height:18px;overflow-wrap:anywhere}',
    // ⚠️ 值列**必须封顶**（`minmax(0,320px)`），不能用 `max-content`：模型写的原因可以有 300 字、
    //    日志路径也很长，`max-content` 会让整个网格撑到内容那么宽（`flex:none` 更让它拒绝收缩），
    //    于是左边的标题被挤成一字一行、面板底部出现横向滚动条（真机截图踩到过）。
    //    `minmax(0,320px)` 在 shrink-to-fit 下等于 min(内容宽度, 320px)：短的照旧贴着，长的换行。
    `.${KV_CLASS}{display:grid;grid-template-columns:max-content minmax(0,320px);column-gap:12px;`
      + 'row-gap:2px;flex:none;font-size:12px;line-height:18px}',
    // 标签永不折行：竖排的「最/近/一/次/重/启」就是它被压窄的证据。
    `.${KV_KEY_CLASS}{color:var(--dsw-alias-label-tertiary);white-space:nowrap}`,
    `.${KV_VALUE_CLASS}{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;`
      + 'overflow-wrap:anywhere}',
    `.${BLOCKER_CLASS}{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);`
      + 'overflow-wrap:anywhere}',
    `.${ACTIONS_CLASS}{display:flex;align-items:center;gap:8px;flex:none}`,
    `.${ERROR_CLASS}{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);`
      + 'overflow-wrap:anywhere}',
    `.${HINT_CLASS}{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}`,
    // 危险态**不自造色值**：就地改写原生 Button 的 primary token 族，做法抄自已装的
    // ui-plugin-manager（`Button` + `.dangerButton{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary)}`）。
    `.${DANGER_CLASS}{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary);`
      + '--dsw-alias-button-primary-hover:var(--dsw-alias-state-error-primary)}',
    // 拿不到原生 Button 时的兜底按钮：度量抄 Button.module.css 的 .button/.md/.sm/.primary/.outline。
    `.${FALLBACK_BUTTON_CLASS}{box-sizing:border-box;display:inline-flex;align-items:center;`
      + 'justify-content:center;gap:4px;border:none;border-radius:var(--dsw-radius-md);'
      + 'cursor:pointer;font:inherit;font-size:14px;line-height:22px;height:36px;padding:0 14px;'
      + 'background:var(--dsw-alias-button-primary-fill);'
      + 'color:var(--dsw-alias-label-primary-foreground)}',
    `.${FALLBACK_BUTTON_CLASS}:hover:not(:disabled)`
      + '{background:var(--dsw-alias-button-primary-hover)}',
    `.${FALLBACK_BUTTON_CLASS}:disabled{cursor:not-allowed;opacity:.4}`,
    `.${FALLBACK_BUTTON_CLASS}:focus-visible{outline:var(--dsw-focus-ring-width) solid `
      + 'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
    `.${FALLBACK_BUTTON_SM_CLASS}{height:28px;font-size:12px;line-height:18px;padding:0 10px;`
      + 'border-radius:var(--dsw-radius-sm)}',
    `.${FALLBACK_BUTTON_OUTLINE_CLASS}{background:transparent;`
      + 'color:var(--dsw-alias-label-primary);border:0.5px solid var(--dsw-alias-border-l3)}',
    `.${FALLBACK_BUTTON_OUTLINE_CLASS}:hover:not(:disabled)`
      + '{background:var(--dsw-alias-interactive-bg-hover)}',
    `.${FALLBACK_BUTTON_GHOST_CLASS}{background:transparent;color:var(--dsw-alias-label-primary)}`,
    `.${FALLBACK_BUTTON_GHOST_CLASS}:hover:not(:disabled)`
      + '{background:var(--dsw-alias-interactive-bg-hover)}',
    // 会话菜单里的删除项兜底：结构、度量与伪类逐条抄原语库 Menu.module.css 的
    // `.item` / `.itemIcon` / `.itemLabel` / `.danger`（危险色与危险悬停底单独一类）。
    `.${MENU_ITEM_CLASS}{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;`
      + 'min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md);'
      + 'background:transparent;color:var(--dsw-alias-label-primary);font:inherit;'
      + 'font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
    '@media (hover:hover){'
      + `.${MENU_ITEM_CLASS}:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}`,
    `.${MENU_ITEM_CLASS}:focus-visible{background:var(--dsw-alias-interactive-bg-hover);`
      + 'outline:none}',
    `.${MENU_ITEM_CLASS}:disabled{opacity:.4;cursor:not-allowed}`,
    `.${MENU_ITEM_ICON_CLASS}{display:inline-flex;flex:none;width:14px;height:14px;`
      + 'align-items:center;justify-content:center;color:var(--dsw-alias-menu-icon)}',
    `.${MENU_ITEM_ICON_CLASS} svg{width:14px;height:14px}`,
    `.${MENU_ITEM_LABEL_CLASS}{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;`
      + 'white-space:nowrap}',
    `.${MENU_ITEM_DANGER_CLASS},.${MENU_ITEM_DANGER_CLASS} .${MENU_ITEM_ICON_CLASS}`
      + '{color:var(--dsw-alias-state-error-primary)}',
    '@media (hover:hover){'
      + `.${MENU_ITEM_DANGER_CLASS}:hover:not(:disabled)`
      + '{background:var(--dsw-alias-interactive-bg-hover-danger)}}',
    `.${MENU_ITEM_DANGER_CLASS}:focus-visible`
      + '{background:var(--dsw-alias-interactive-bg-hover-danger);outline:none}',
    // 浮层横幅：`shell.overlay` 整层是 click-through，但它的 `> *` 会把指针事件还给每个条目，
    // 所以外层显式关掉、只让卡片可点——横幅绝不能挡住整页。
    `.${BANNER_CLASS}{position:absolute;left:50%;bottom:24px;transform:translateX(-50%);`
      + 'max-width:calc(100vw - 48px);pointer-events:none}',
    `.${BANNER_CARD_CLASS}{pointer-events:auto;box-sizing:border-box;display:flex;align-items:center;`
      + 'flex-wrap:wrap;gap:8px 12px;padding:10px 14px;border:0.5px solid var(--dsw-alias-border-l3);'
      + 'border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);'
      + 'box-shadow:var(--dsw-elevation-prominent);font-size:13px;line-height:20px;'
      + 'color:var(--dsw-alias-label-primary)}',
    `.${BANNER_TITLE_CLASS}{font-weight:500}`,
    `.${BANNER_DETAIL_CLASS}{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}`,
    // 信息型模态的内容块。度量逐条抄 Modal.module.css：.content（flex column）、
    // .header（22 14 12 24，本插件没有关闭按钮，右边不留 14）、.title（16/24 500）、
    // .description（14/22）、.footer（右对齐、gap 8、左右 24）。卡片自己的
    // `padding:0 0 24px` 与 `gap:20px` 由原生 Modal 负责，这里不重复。
    `.${INFO_CONTENT_CLASS}{display:flex;flex-direction:column;width:100%}`,
    `.${INFO_HEAD_CLASS}{padding:22px 24px 12px}`,
    `.${INFO_TITLE_CLASS}{margin:0;font-size:16px;line-height:24px;font-weight:500;`
      + 'color:var(--dsw-alias-label-primary)}',
    `.${INFO_BODY_CLASS}{display:flex;flex-direction:column;gap:8px;padding:0 24px;`
      + 'font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
    `.${INFO_FOOTER_CLASS}{display:flex;align-items:center;justify-content:flex-end;gap:8px;`
      + 'padding:0 24px}',
    // ---------------------------------------------------------------------
    // 提醒与花费（observe 组件）。两个功能都只在浏览器里：花费徽章挂在轮次尾部，
    // 设置页那几行沿用本文件已有的 ROW/SECTION 类；颜色一律走 token，明暗主题自动成立。
    // ---------------------------------------------------------------------
    // 花费徽章：照官方「用量」按钮（TurnUsagePanel.module.css 的 .trigger）——28px 高、6×8 内边距、
    // 8px 圆角、tertiary 字、透明底，只在真有指针的设备上出悬停底色，悬停时文字色**不变**。
    // ⚠️ 它仍挂在 `turnTail` 槽位：那个槽位在 actions 行**之前**、容器是纵向 flex（gap 16px），
    //    所以用 `margin-top:4px;margin-left:-6px` 与 `.TS9iAW_actions` 同一套对齐，
    //    不再像以前那样是独占一行的大字。
    // `align-self:flex-start` 是这条规则唯一的「非官方」补充：官方按钮在横向的 actions 行里，
    // 而徽章落在纵向 flex 的 tail 槽位里——不加这一条它会被 stretch 成整行宽，悬停底色变成一条横杠。
    `.${COST_CLASS}{min-width:0;box-sizing:border-box;display:inline-flex;align-items:center;`
      + 'align-self:flex-start;gap:4px;height:calc(28px + var(--dsh-content-font-delta,0px));'
      + 'padding:6px 8px;'
      + 'margin-top:4px;margin-left:-6px;border:none;border-radius:var(--dsw-radius-sm);'
      + 'background:transparent;color:var(--dsw-alias-label-tertiary);'
      + 'font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);'
      + 'line-height:calc(24px + var(--dsh-content-font-delta,0px));'
      + 'font-variant-numeric:tabular-nums;white-space:nowrap}',
    '@media (hover:hover){'
      + `.${COST_CLASS}:hover{background:var(--dsw-alias-interactive-bg-hover);`
      + 'color:var(--dsw-alias-label-tertiary)}}',
    `.${COST_CLASS}[data-besket-turn-cost="unknown"]{opacity:.6}`,
    // 行尾控件容器：右对齐、可折行——窄面板里宁可换行，也不把左边的说明文字压成一列。
    `.${OBSERVE_CONTROL_CLASS}{display:flex;align-items:center;gap:8px;flex:none;`
      + 'flex-wrap:wrap;justify-content:flex-end}',
    `.${OBSERVE_VALUE_CLASS}{color:var(--dsw-alias-label-secondary);min-width:36px;`
      + 'text-align:right;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}',
    // 权限状态这类辅助文案：与原生 desc 同一套度量（12/18 tertiary），与开关分开摆。
    `.${OBSERVE_HINT_CLASS}{color:var(--dsw-alias-label-tertiary);font-size:12px;`
      + 'line-height:18px;white-space:nowrap}',
    // 下拉与文本域：逐条抄 ModelsSection.module.css 的 .input / select.input / .selectInput——
    // 0.5px border-l4、32px 高、layer-1 底色、10px 内边距，聚焦换 business-primary 且不留外圈。
    `.${OBSERVE_SELECT_CLASS}{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);`
      + 'border-radius:var(--dsw-radius-md);height:32px;background:var(--dsw-alias-bg-layer-1);'
      + 'color:var(--dsw-alias-label-primary);padding:0 10px;font:inherit;font-size:14px;'
      + 'line-height:22px;appearance:none;-webkit-appearance:none;cursor:pointer;max-width:240px;'
      + 'padding-right:32px;background-image:url("' + SELECT_CHEVRON_URL + '");'
      + 'background-position:right 12px center;background-repeat:no-repeat;'
      + 'background-size:12px 12px}',
    `.${OBSERVE_SELECT_CLASS}:focus{border-color:var(--dsw-alias-state-business-primary);`
      + 'outline:none}',
    `.${OBSERVE_SELECT_CLASS}:disabled{opacity:.6;cursor:default}`,
    `.${OBSERVE_PRICING_CLASS}{display:flex;flex-direction:column;gap:6px;flex:none;`
      + 'width:min(360px,100%)}',
    // 价目表块里的保存/重置靠右，与其它行的行尾控件对齐。
    `.${OBSERVE_PRICING_CLASS} .${ACTIONS_CLASS}{justify-content:flex-end}`,
    // 文本域走同一套输入度量，只把高度交给 rows / min-height，行高与字体换成等宽。
    `.${OBSERVE_TEXTAREA_CLASS}{box-sizing:border-box;width:100%;min-height:96px;resize:vertical;`
      + 'padding:6px 10px;border:.5px solid var(--dsw-alias-border-l4);'
      + 'border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);'
      + 'color:var(--dsw-alias-label-primary);'
      + 'font-family:var(--ds-font-family-code,ui-monospace,monospace);'
      + 'font-size:14px;line-height:18px}',
    `.${OBSERVE_TEXTAREA_CLASS}:focus{border-color:var(--dsw-alias-state-business-primary);`
      + 'outline:none}',
    `.${OBSERVE_TEXTAREA_CLASS}:disabled{opacity:.6;cursor:default}`,
    // 开关：结构与外观逐条抄原语库的 `_switch_1ik0f_5` / `_thumb_1ik0f_33`——button + span，
    // 36×20、999px 圆角、2px 内边距，由 aria-checked 决定轨道色与滑块位移。
    `.${SWITCH_CLASS}{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;`
      + 'height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;'
      + 'background:var(--dsw-alias-border-l3);cursor:pointer}',
    `.${SWITCH_CLASS}[aria-checked=true]{background:var(--dsw-alias-brand-primary)}`,
    `.${SWITCH_CLASS}:disabled{cursor:default;opacity:.5}`,
    `.${SWITCH_CLASS}:focus-visible{outline:var(--dsw-focus-ring-width) solid `
      + 'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    `.${SWITCH_THUMB_CLASS}{display:block;width:16px;height:16px;border-radius:50%;`
      + 'corner-shape:round;background:var(--dsw-alias-label-primary-foreground);'
      + 'transition:transform .12s ease}',
    `.${SWITCH_CLASS}[aria-checked=false] .${SWITCH_THUMB_CLASS}`
      + '{background:var(--dsw-alias-switch-thumb)}',
    `.${SWITCH_CLASS}[aria-checked=true] .${SWITCH_THUMB_CLASS}{transform:translate(16px)}`,
    // 系统要求减少动效时，滑块位移一起取消（官方原语没有这条；这是本项目既有的 a11y 兜底，
    // 只影响开了「减少动效」的用户，正常外观不变）。
    '@media (prefers-reduced-motion:reduce){'
      + `.${SWITCH_THUMB_CLASS}{transition:none}}`,
    // 音量滑块：官方没有对应控件，按官方 token 自绘（4px 轨道、14px 圆形 thumb、品牌色填充段）。
    // 已填充段的比例由 React 写进行内自定义属性 `--dsh-plugin-besket-range-fill`。
    `.${OBSERVE_RANGE_CLASS}{appearance:none;-webkit-appearance:none;box-sizing:border-box;`
      + 'width:140px;height:20px;margin:0;background:transparent;cursor:pointer}',
    `.${OBSERVE_RANGE_CLASS}:focus-visible{outline:var(--dsw-focus-ring-width) solid `
      + 'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    `.${OBSERVE_RANGE_CLASS}:disabled{opacity:.6;cursor:default}`,
    `.${OBSERVE_RANGE_CLASS}::-webkit-slider-runnable-track{height:4px;border-radius:999px;`
      + `background:linear-gradient(to right,var(--dsw-alias-brand-primary) 0 var(${RANGE_FILL_VAR},0%),`
      + `var(--dsw-alias-border-l3) var(${RANGE_FILL_VAR},0%) 100%)}`,
    `.${OBSERVE_RANGE_CLASS}::-webkit-slider-thumb{appearance:none;-webkit-appearance:none;`
      + 'width:14px;height:14px;margin-top:-5px;border:none;border-radius:50%;'
      + 'background:var(--dsw-alias-brand-primary)}',
    `.${OBSERVE_RANGE_CLASS}::-moz-range-track{height:4px;border-radius:999px;`
      + 'background:var(--dsw-alias-border-l3)}',
    `.${OBSERVE_RANGE_CLASS}::-moz-range-progress{height:4px;border-radius:999px;`
      + 'background:var(--dsw-alias-brand-primary)}',
    `.${OBSERVE_RANGE_CLASS}::-moz-range-thumb{width:14px;height:14px;border:none;`
      + 'border-radius:50%;background:var(--dsw-alias-brand-primary)}',
  ].join('')

  /** 注入一次样式表；没有 document（离线测试）或已注入时什么都不做。 */
  function ensureStyles() {
    if (typeof document === 'undefined' || document === null) return
    if (document.querySelector?.(`style[data-plugin-css="${STYLE_TAG_ID}"]`) != null) return
    const tag = document.createElement('style')
    tag.dataset.plugin = PLUGIN_ID
    tag.dataset.pluginCss = STYLE_TAG_ID
    tag.textContent = STYLE_CSS
    document.head?.appendChild(tag)
  }

  /** 原生图标拿不到时的垃圾桶（内联 SVG，不依赖任何包）。 */
  function FallbackTrashIcon(props) {
    const size = props?.size ?? 16
    return React.createElement(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
      },
      React.createElement('path', { d: 'M3 4.5h10' }),
      React.createElement('path', { d: 'M6.5 4.5V3h3v1.5' }),
      React.createElement('path', { d: 'M4.5 4.5 5.2 13h5.6l0.7-8.5' }),
      React.createElement('path', { d: 'M6.8 7v3.4M9.2 7v3.4' }),
    )
  }

  /**
   * 原生 `Button` 拿不到时的兜底按钮。
   *
   * 度量抄 `Button.module.css`（36 / 28 高、圆角 `--dsw-radius-md` / `-sm`），颜色一律走 token；
   * 它**不是**组件（没有 hooks，直接当函数调用），这样离线测试也能在元素树里找到真正的
   * `button` 节点。
   */
  function FallbackButton(props) {
    const options = props ?? {}
    const classes = [FALLBACK_BUTTON_CLASS]
    if (options.size === 'sm') classes.push(FALLBACK_BUTTON_SM_CLASS)
    if (options.variant === 'outline') classes.push(FALLBACK_BUTTON_OUTLINE_CLASS)
    else if (options.variant === 'ghost' || options.variant === 'toolbar') {
      classes.push(FALLBACK_BUTTON_GHOST_CLASS)
    }
    if (typeof options.className === 'string' && options.className !== '') classes.push(options.className)
    return React.createElement(
      'button',
      {
        type: options.type ?? 'button',
        className: classes.join(' '),
        disabled: options.disabled === true,
        onClick: options.onClick,
        title: options.title,
      },
      options.icon ?? null,
      options.children ?? null,
    )
  }

  /**
   * 原生 `Switch` 拿不到时的兜底开关。
   *
   * 结构与状态语义都照原语：`<button type="button" role="switch" aria-checked aria-label>`
   * 里套一个 `<span>` 滑块，`onChange` 交出**新值**（不是事件）。外观来自注入的样式表
   * （`.dsh-plugin-besket-switch*`，逐条抄官方的 `_switch_1ik0f_5` / `_thumb_1ik0f_33`）。
   */
  function FallbackSwitch(props) {
    const options = props ?? {}
    const checked = options.checked === true
    const classes = [SWITCH_CLASS]
    if (typeof options.className === 'string' && options.className !== '') classes.push(options.className)
    return React.createElement(
      'button',
      {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': options.label,
        title: options.title,
        disabled: options.disabled === true,
        className: classes.join(' '),
        onClick: () => options.onChange?.(!checked),
      },
      React.createElement('span', { className: SWITCH_THUMB_CLASS }),
    )
  }

  /** 原生刷新图标拿不到时的兜底（内联 SVG，不依赖任何包）。 */
  function FallbackRefreshIcon(props) {
    const size = props?.size ?? 16
    return React.createElement(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      React.createElement('path', { d: 'M12.9 8A4.9 4.9 0 1 0 8 3.1' }),
      React.createElement('path', { d: 'M10.6 1.5 8 3.1l2 2.4' }),
    )
  }

  /**
   * 原生 `Modal` 拿不到时的**信息型**模态（只说话，不给按钮）。
   *
   * 它保留的唯一契约是「盖住整页」：关闭流程里这个模态是页面唯一一定盖得住设置面板的
   * 表面（横幅会被设置面板挡住），拿不到原生原语也不能退化成页脚里一行没人看见的字。
   * 按钮一律由调用方作为 children 传进来（只有 `closed` 的「知道了」），所以这里不会
   * 凭空多出关闭 / 取消按钮——那正是真机上「看着能点、其实什么也不会发生」的来源。
   */
  function FallbackInfoModal(props) {
    if (props?.open !== true) return null
    const items = (Array.isArray(props?.children) ? props.children : [props?.children])
      .filter((child) => child !== null && child !== undefined)
    return React.createElement(
      'div',
      { style: FALLBACK_OVERLAY_STYLE, role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
      React.createElement('div', { style: FALLBACK_INFO_CARD_STYLE }, ...items),
    )
  }

  /**
   * 原生 `RiskConfirmation` 拿不到时的替代确认框。
   *
   * 保留最要紧的那条契约：**确认按钮在勾选之前不可用**。它不是原生控件的替代品
   * （没有 portal、没有焦点陷阱），但足以让破坏性操作仍然需要显式确认。
   */
  function FallbackRiskConfirmation(props) {
    if (props?.open !== true) return null
    const disabled = props.disabled === true || props.acknowledged !== true
    return React.createElement(
      'div',
      { style: FALLBACK_OVERLAY_STYLE, role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
      React.createElement(
        'div',
        { style: FALLBACK_CARD_STYLE },
        React.createElement('div', { style: { fontWeight: 600, marginBottom: 8 } }, props.title),
        React.createElement(
          'div',
          { style: FALLBACK_BODY_STYLE },
          String(props.description ?? '').split('\n\n').map((line, index) => React.createElement('p', { key: index, style: { margin: '0 0 8px' } }, line)),
        ),
        React.createElement(
          'label',
          { style: FALLBACK_ACK_STYLE },
          React.createElement('input', {
            type: 'checkbox',
            checked: props.acknowledged === true,
            disabled: props.disabled === true,
            onChange: (event) => props.onAcknowledgedChange?.(event.target.checked),
          }),
          props.acknowledgeLabel,
        ),
        React.createElement(
          'div',
          { style: FALLBACK_FOOTER_STYLE },
          React.createElement('button', { type: 'button', onClick: props.onCancel, disabled: props.disabled === true, style: FALLBACK_CANCEL_STYLE }, props.cancelLabel),
          React.createElement(
            'button',
            {
              type: 'button',
              onClick: props.onConfirm,
              disabled,
              'data-besket-confirm': '1',
              style: disabled ? { ...FALLBACK_CONFIRM_STYLE, opacity: 0.5, cursor: 'default' } : FALLBACK_CONFIRM_STYLE,
            },
            props.confirmLabel,
          ),
        ),
      ),
    )
  }

  const FALLBACK_OVERLAY_STYLE = {
    position: 'fixed',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'rgba(0,0,0,.45)',
    zIndex: 1000,
  }
  const FALLBACK_CARD_STYLE = {
    width: 'min(520px, calc(100vw - 48px))',
    padding: 20,
    borderRadius: 12,
    background: 'var(--dsw-alias-bg-elevated, #1f1f22)',
    color: 'var(--dsw-alias-label-primary, #f2f2f4)',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
    boxShadow: '0 12px 40px rgba(0,0,0,.35)',
  }
  const FALLBACK_BODY_STYLE = { fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #c6c6cc)' }
  const FALLBACK_ACK_STYLE = { display: 'flex', gap: 8, alignItems: 'flex-start', margin: '12px 0 16px', fontSize: 13, cursor: 'pointer' }
  const FALLBACK_FOOTER_STYLE = { display: 'flex', justifyContent: 'flex-end', gap: 8 }
  const FALLBACK_CANCEL_STYLE = { padding: '6px 14px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))', background: 'transparent', color: 'inherit', cursor: 'pointer' }
  const FALLBACK_CONFIRM_STYLE = { padding: '6px 14px', borderRadius: 8, border: 'none', background: 'var(--dsw-alias-state-error-primary, #e5484d)', color: '#fff', cursor: 'pointer' }
  /**
   * 信息型兜底卡片的度量。
   *
   * 横向内边距与底部留白交给卡片里的内容块自己给（它们抄的是原生 `Modal.module.css`），
   * 所以卡片本身只在**拿不到原生 Modal** 这条路上补一层壳：上下留白与圆角，
   * 内边距归零，避免和内容块自己的 22/24 内边距叠成双份。
   */
  const FALLBACK_INFO_CARD_STYLE = { ...FALLBACK_CARD_STYLE, padding: '0 0 20px' }

  const zh = {
    'menu.deleteSession': '删除会话…',
    'button.deleteTurn': '删除这一轮',
    'button.deleteTurnBusy': '任务运行中，无法删除',
    'dialog.sessionTitle': '删除这个会话？',
    'dialog.turnTitle': '删除这一轮对话？',
    'dialog.sessionBody': '将永久删除这个会话：日志目录、投影缓存、工作区记账，以及它派生的子代理会话会一起移除，无法恢复。',
    'dialog.turnBody': '将从模型的上下文中移除这一轮（问题、回复与该轮的工具记录），原位置只留下一句「这里有一轮对话已被删除」的提示。会话本身、其它轮次与日志都保留——被删内容仍留在日志与附件里，这不是彻底清除。',
    'dialog.ackSession': '我明白这个会话会被永久删除',
    'dialog.ackTurn': '我明白这一轮会从模型上下文中移除',
    'dialog.turnTarget': '选中的这条回复',
    'dialog.cancel': '取消',
    'dialog.close': '关闭',
    'dialog.confirm': '删除',
    'dialog.working': '正在删除…',
    'dialog.resolving': '正在确认目标…',
    'error.SESSION_LIVE': '这个会话在本次启动后打开过，仍驻留在内存里，现在删不了——切换到别的会话并不会释放它（DSH 没有卸载会话的公开接口）。请重启 dsh web，重启后不要点开它，直接从侧栏菜单删除。',
    'error.TURN_NOT_CLOSED': '这一轮还没有结束，现在删会破坏正在写入的内容。',
    'error.TURN_COMPACTED': '这一轮已被压缩或不再连续，无法单独删除。',
    'error.AGENT_BUSY': '会话正忙（任务正在运行或正在压缩上下文），这次什么都没有改动。请等它结束后再试。',
    'error.TARGET_NOT_FOUND': '目标已经不存在了。',
    'error.INVALID_REQUEST': '请求被拒绝：参数不合法。',
    'error.REQUEST_DENIED': '这次请求没有通过可信校验，请从已登录的界面发起',
    'error.DELETE_FAILED': '宿主拒绝了这次删除',
    'error.generic': '删除失败',
    // --- 热重启（docs/PLAN-hot-restart.md M4）---------------------------------------------
    'restart.sectionLabel': '热重启',
    'restart.title': '热重启',
    'restart.intro': '重启 DSH 进程，让需要重启才生效的改动（例如宿主插件代码）用上。重启期间页面会短暂不可用，恢复后会自动重新连上，不需要重新登录。',
    'restart.statusTitle': '运行状态',
    'restart.statusDesc': '本次启动的进程信息',
    'restart.statusLoading': '正在读取宿主状态…',
    'restart.field.version': '版本',
    'restart.field.pid': '进程号',
    'restart.field.uptime': '已运行',
    'restart.field.port': '端口',
    'restart.field.bootId': '启动标识',
    'restart.blockersTitle': '有正在运行的会话或后台任务',
    'restart.blockersDesc': '重启会中断它们，宿主会拒绝这次重启；等它们结束后再试。',
    'restart.blockersJobs': '后台任务',
    'restart.blockersChild': '（子代理）',
    'restart.action': '重启 DSH',
    'restart.actionBusy': '正在重启…',
    'restart.actionDesc': '重启会中断正在运行的任务与后台作业；重启期间页面会短暂不可用。',
    'restart.unsupported': '宿主报告这次部署不能重启。',
    'restart.doneNote': '重启完成，页面已经重新连上。',
    'restart.failedNote': '重启没有完成：120 秒内没能重新连上宿主。请手动启动 dsh web，或刷新页面重试。',
    'restart.refresh': '刷新页面',
    'restart.lastTitle': '最近一次重启',
    'restart.lastEmpty': '这个进程启动后还没有重启过。',
    'restart.lastTime': '时间',
    'restart.lastSource': '来源',
    'restart.lastReason': '原因',
    'restart.lastDuration': '耗时',
    'restart.lastResume': '续作',
    'restart.lastResult': '结果',
    'restart.lastError': '失败原因',
    'restart.lastLogFile': '日志',
    'restart.lastOk': '成功',
    'restart.lastFailed': '失败',
    'restart.sourceModel': '模型',
    'restart.sourceUser': '用户',
    'restart.resumeDelivered': '已自动续上',
    'restart.resumeFailed': '未能自动续上',
    'restart.resumeNone': '无需续作',
    'restart.phase.confirming': '等待你确认',
    'restart.phase.requested': '正在请求重启…',
    'restart.phase.shuttingDown': 'DSH 正在关闭…',
    'restart.phase.starting': '正在启动新的进程…',
    'restart.phase.reconnecting': '正在等待 DSH 重新连上…',
    'restart.phase.done': '重启完成',
    'restart.phase.failed': '重启失败',
    'restart.banner.title': 'DSH 正在重启…',
    'restart.banner.failedTitle': 'DSH 没有重启成功',
    'restart.banner.failedDetail': '120 秒内没能重新连上宿主。请手动启动 dsh web，或刷新页面重试。',
    'restart.banner.wait': '已等待',
    'restart.banner.logHint': '日志目录：<DSH_HOME>/logs/besket-restart-*.log',
    'restart.dialog.title': '重启 DSH？',
    'restart.dialog.body': '重启会中断正在运行的任务与后台作业（含终端与后台任务），重启期间页面会短暂不可用；恢复后页面会自己重新连上，不需要重新登录。',
    'restart.dialog.ack': '我明白重启会中断正在运行的任务',
    'restart.dialog.confirm': '重启',
    'restart.dialog.working': '正在重启…',
    'restart.uiReason': '用户在设置页点了「重启 DSH」',
    'restart.unit.hour': '小时',
    'restart.unit.minute': '分',
    'restart.unit.second': '秒',
    'error.RESTART_BLOCKED': '现在不能重启：还有会话或后台任务在运行。等它们结束后再试。',
    'error.RESTART_IN_PROGRESS': '已经有一个重启在进行中了，请等它结束。',
    'error.RESTART_RATE_LIMITED': '重启太频繁了，请稍后再试。',
    'error.RESTART_UNSUPPORTED': '这个部署不支持重启',
    'error.RESTART_DENIED': '这次重启被拒绝了',
    'error.RESTART_TIMEOUT': '重启超时：120 秒内没能重新连上宿主',
    'error.RESTART_REQUEST_FAILED': '重启请求没有发出去',
    // --- 关闭实例（热重启的收尾入口，见 docs/VERIFY-0.2.1-alpha.1-v1.1.0.md 6.10）-------------
    'shutdown.title': '关闭实例',
    'shutdown.action': '关闭 DSH',
    'shutdown.actionBusy': '正在关闭…',
    'shutdown.actionDesc': '停止整个 DSH 进程：正在运行的任务与会话都会被中断；关闭之后不会自动重启，要再启动得去启动器或终端。实例被启动器失去跟踪时（例如热重启之后），这里是唯一的收尾入口。',
    'shutdown.unsupported': '宿主报告这次部署关不掉实例。',
    'shutdown.busyHint': '关闭流程进行中，重启按钮暂时不可用。',
    'shutdown.phase.confirming': '等待你确认',
    'shutdown.phase.requested': '正在请求关闭…',
    'shutdown.phase.closing': 'DSH 正在关闭…',
    'shutdown.phase.closed': '实例已关闭，可以关掉这个页面。',
    'shutdown.phase.failed': '这次没能关掉实例',
    'shutdown.banner.title': 'DSH 正在关闭…',
    'shutdown.banner.detail': '实例正在退出，页面不会再收到它的状态。',
    'shutdown.banner.closedTitle': '实例已关闭',
    'shutdown.banner.closedDetail': '可以关掉这个页面了。要再启动，请到启动器或终端里重新启动 DSH。',
    'shutdown.banner.closedHint': '关掉这个浏览器标签页就行——浏览器不允许页面自己关掉自己。',
    'shutdown.dialog.title': '关闭 DSH？',
    'shutdown.dialog.body': '会停止整个 DSH 进程：正在运行的任务、会话以及它们的后台任务都会被中断。关闭之后不会自动重启，要再启动得去启动器或终端。实例被启动器失去跟踪时（例如热重启之后），这是唯一的收尾入口。',
    'shutdown.dialog.ack': '我明白关闭实例会中断正在运行的任务，而且不会自动重启',
    'shutdown.dialog.confirm': '关闭 DSH',
    'shutdown.dialog.failedTitle': '没能关掉这个实例',
    'shutdown.dialog.failedBody': '关闭请求没有成功，实例多半还在运行。可以重试，也可以先关掉这个弹窗。',
    'shutdown.dialog.retry': '重试',
    'shutdown.dialog.close': '关闭弹窗',
    // 信息型模态（请求已经交出去，界面上没有可做的决定）：只说清「现在是哪一步」。
    'shutdown.info.requestedBody': '正在把关闭请求交给宿主，等它接受。',
    'shutdown.info.closingBody': '进程马上就要退出，这个页面会失去连接，之后不会再收到它的状态。',
    'shutdown.info.dismiss': '知道了',
    'shutdown.blockers': '下面这些会被一起中断',
    'error.SHUTDOWN_DENIED': '这次关闭被拒绝了',
    'error.SHUTDOWN_UNSUPPORTED': '这个部署关不掉实例：宿主没有提供退出进程的能力（appExit）',
    'error.SHUTDOWN_IN_PROGRESS': '已经有一次重启或关闭在进行中了，等它结束再试',
    'error.SHUTDOWN_FAILED': '没能关掉这个实例',
    'error.SHUTDOWN_REQUEST_FAILED': '关闭请求没有发出去',
    'error.SHUTDOWN_REQUEST_TIMEOUT': '关闭请求没有得到回应',
    // --- 提醒与花费（observe 组件）------------------------------------------------------
    'notify.sectionLabel': '任务完成提醒',
    'notify.title': '任务完成提醒',
    'notify.intro': '说完一轮时用一声提示音（可选再加一条系统通知）告诉你。设置只存在这个浏览器里，不进 profile。',
    'cost.sectionLabel': '每轮花费',
    'cost.title': '每轮花费',
    'cost.intro': '在每轮回复下方标出这一轮大概花了多少钱（按 token 用量与价目表估算）。内置 DeepSeek 官方价与常见模型（OpenAI / Anthropic / Google / xAI 等）的公开美元价；设置只存在这个浏览器里，不进 profile。',
    'notify.chime.title': '任务完成时响铃',
    'notify.chime.desc': '一轮回复结束、会话从运行变为空闲时响一声；页面需要先被点过一次，浏览器才允许出声。',
    'notify.sound.title': '音效',
    'notify.sound.desc': '三种现场合成的提示音，不下载任何音频文件。',
    'notify.sound.chime': '三音',
    'notify.sound.ding': '单音',
    'notify.sound.bell': '钟声',
    'notify.sound.none': '不响',
    'notify.preview': '试听',
    'notify.volume.title': '音量',
    'notify.volume.desc': '0% 等于静音，但开关仍然保持打开。',
    'notify.scope.title': '提醒范围',
    'notify.scope.desc': '只提醒你正在看的那个会话，还是任何会话完成都提醒。',
    'notify.scope.all': '所有会话',
    'notify.scope.current': '仅当前会话',
    'notify.system.title': '系统通知',
    'notify.system.desc': '一轮结束时先响上面的铃声、再在系统通知中心弹一条，两个声音不会叠在一起。浏览器需要先授权；桌面版里通知以 Harness 自己的身份发出。',
    'notify.system.granted': '已授权',
    'notify.system.denied': '已被浏览器阻止：到浏览器设置里允许这个站点通知',
    'notify.system.default': '尚未授权',
    'notify.system.unsupported': '这个环境不支持系统通知',
    'notify.system.test': '测试通知',
    'notify.system.testRequesting': '正在申请通知权限…',
    'notify.system.testSent': '已发出；若没看到横幅，检查系统通知设置与专注助手',
    'notify.system.testFailed': '没能发出这条通知：浏览器拒绝了',
    'notify.system.testDenied': '浏览器没有授予通知权限',
    'notify.system.notificationTitle': '任务完成',
    'notify.system.notificationBody': '一轮回复已经结束',
    'cost.show.title': '每轮显示花费',
    'cost.show.desc': '按 token 用量与价目表估算，显示在每轮回复的下方；拿不到用量或价目时显示「—」。',
    'cost.unknownShort': '—',
    'cost.unknown': '这一轮没有可用的 token 用量，或者模型不在价目表里',
    'cost.mixedRoutes': '这一轮跨了多个模型，金额按第一个路由估算',
    'cost.pricingFrom': '按「{key}」的公开价估算（聚合 provider 可能加价）',
    'cost.usageLine': 'token（未命中 / 缓存读 / 缓存写 / 输出）',
    'cost.unknownHint': '在设置页给这个模型填一个价格，就能显示金额',
    'cost.uncachedInput': '输入（未命中缓存）',
    'cost.cacheRead': '输入（命中缓存）',
    'cost.cacheWrite': '输入（写缓存）',
    'cost.output': '输出',
    'cost.total': '合计（估算）',
    'cost.peak': '按高峰时段单价计算',
    'cost.offPeak': '按空闲时段单价计算',
    'cost.pricing.title': '价目表',
    'cost.pricing.desc': '内置 DeepSeek 官方价（人民币，区分高峰与空闲）与常见模型的公开美元价（按模型名匹配：自动去掉 provider 前缀、版本点号与日期后缀，所以 openrouter 的 anthropic/claude-opus-5.5 也能算）。可用 JSON 覆盖或补充，键可以是 provider/model 或模型名；未知模型显示「—」，悬停时给出 token 用量。',
    'cost.pricing.placeholder': '例如：{"openrouter/anthropic/claude-opus-5.5": {"currency": "USD", "peak": {"input": 4, "cacheRead": 0.2, "cacheWrite": 5, "output": 20}}}',
    'cost.pricing.save': '保存价目表',
    'cost.pricing.reset': '恢复内置价目表',
    'cost.pricing.saved': '已保存，下一次渲染就生效。',
    'cost.pricing.invalid': '这不是合法的 JSON 对象，没有保存。',
    'approve.sectionLabel': '自动审批',
    'approve.title': '自动审批',
    'approve.intro': '会话的权限预设选「自动审批」时，沙箱越界申请先交给判定模型评估：可回补的自动放行，删除 / 凭据 / 远程 / 系统 / 批量这五类永远转人工确认。人工确认过的同一操作会慢慢学会自动放行。',
    'approve.enabled.title': '启用自动审批门控',
    'approve.enabled.desc': '关掉后，即使会话选了「自动审批」预设，所有越界申请也都走人工审批。',
    'approve.preset.ok': '预设已就绪：可以在会话的权限下拉里选「自动审批」。',
    'approve.preset.missing': '预设还没生效：重启实例后，权限下拉里才会出现「自动审批」。',
    'approve.preset.unknown': '预设状态未知。',
    'approve.judge.label': '判定模型',
    'approve.judge.source.session-default': '跟随会话默认模型',
    'approve.judge.source.config.json': '配置钉死',
    'approve.judge.source.fallback': '兜底',
    'approve.threshold': '人工确认达到该次数后学习',
    'approve.rules': '规则（白名单 / 拒绝）',
    'approve.loadFailed': '读不到自动审批的状态',
    'approve.saveFailed': '没保存成功：',
    'approve.saved': '已保存',
  }

  const en = {
    'menu.deleteSession': 'Delete session…',
    'button.deleteTurn': 'Delete this turn',
    'button.deleteTurnBusy': 'Running — cannot delete',
    'dialog.sessionTitle': 'Delete this session?',
    'dialog.turnTitle': 'Delete this turn?',
    'dialog.sessionBody': 'The session is removed for good: its log directory, projection cache, workspace accounting, and the subagent sessions it spawned all go with it. This cannot be undone.',
    'dialog.turnBody': 'This removes the turn (question, reply, and its tool records) from the model context, leaving only a short "a turn was deleted here" note in its place. The session, other turns, and the log stay — the deleted content still exists in the log and attachments, so this is not a secure erase.',
    'dialog.ackSession': 'I understand this session will be permanently deleted',
    'dialog.ackTurn': 'I understand this turn will leave the model context',
    'dialog.turnTarget': 'The selected reply',
    'dialog.cancel': 'Cancel',
    'dialog.close': 'Close',
    'dialog.confirm': 'Delete',
    'dialog.working': 'Deleting…',
    'dialog.resolving': 'Resolving the target…',
    'error.SESSION_LIVE': 'This session has been opened since DSH started and is still resident in memory, so it cannot be deleted now. Switching away does not release it (DSH exposes no public way to unload a session). Restart dsh web, then delete it from the sidebar menu without opening it.',
    'error.TURN_NOT_CLOSED': 'This turn has not finished yet; deleting it would break content still being written.',
    'error.TURN_COMPACTED': 'This turn has been compacted or is no longer contiguous, so it cannot be deleted alone.',
    'error.AGENT_BUSY': 'The session is busy (a task is running or context is being compacted), so nothing was changed. Try again once it finishes.',
    'error.TARGET_NOT_FOUND': 'The target no longer exists.',
    'error.INVALID_REQUEST': 'The request was rejected: invalid arguments.',
    'error.REQUEST_DENIED': 'This request did not pass the trust check; please start it from the signed-in UI',
    'error.DELETE_FAILED': 'The host refused this deletion',
    'error.generic': 'Deletion failed',
    // --- Hot restart (docs/PLAN-hot-restart.md M4) ----------------------------------------
    'restart.sectionLabel': 'Hot restart',
    'restart.title': 'Hot restart',
    'restart.intro': 'Restart the DSH process so changes that need a restart (host plugin code, for example) take effect. The page is briefly unavailable during the restart and reconnects on its own afterwards — no need to sign in again.',
    'restart.statusTitle': 'Runtime',
    'restart.statusDesc': 'Process information for this boot',
    'restart.statusLoading': 'Reading host status…',
    'restart.field.version': 'Version',
    'restart.field.pid': 'PID',
    'restart.field.uptime': 'Uptime',
    'restart.field.port': 'Port',
    'restart.field.bootId': 'Boot ID',
    'restart.blockersTitle': 'Sessions or background jobs are running',
    'restart.blockersDesc': 'A restart would interrupt them, so the host refuses this one. Try again once they finish.',
    'restart.blockersJobs': 'Background jobs',
    'restart.blockersChild': ' (subagent)',
    'restart.action': 'Restart DSH',
    'restart.actionBusy': 'Restarting…',
    'restart.actionDesc': 'A restart interrupts running tasks and background jobs; the page is briefly unavailable while it happens.',
    'restart.unsupported': 'The host reports that this deployment cannot restart.',
    'restart.doneNote': 'Restart finished; the page reconnected.',
    'restart.failedNote': 'The restart did not finish: the host did not come back within 120 seconds. Start dsh web manually, or refresh the page to retry.',
    'restart.refresh': 'Refresh page',
    'restart.lastTitle': 'Last restart',
    'restart.lastEmpty': 'This process has not been restarted yet.',
    'restart.lastTime': 'Time',
    'restart.lastSource': 'Source',
    'restart.lastReason': 'Reason',
    'restart.lastDuration': 'Duration',
    'restart.lastResume': 'Resume',
    'restart.lastResult': 'Result',
    'restart.lastError': 'Failure',
    'restart.lastLogFile': 'Log',
    'restart.lastOk': 'Succeeded',
    'restart.lastFailed': 'Failed',
    'restart.sourceModel': 'Model',
    'restart.sourceUser': 'User',
    'restart.resumeDelivered': 'Resumed automatically',
    'restart.resumeFailed': 'Could not resume automatically',
    'restart.resumeNone': 'Nothing to resume',
    'restart.phase.confirming': 'Waiting for your confirmation',
    'restart.phase.requested': 'Requesting the restart…',
    'restart.phase.shuttingDown': 'DSH is shutting down…',
    'restart.phase.starting': 'Starting the new process…',
    'restart.phase.reconnecting': 'Waiting for DSH to come back…',
    'restart.phase.done': 'Restart finished',
    'restart.phase.failed': 'Restart failed',
    'restart.banner.title': 'DSH is restarting…',
    'restart.banner.failedTitle': 'DSH did not come back',
    'restart.banner.failedDetail': 'The host did not answer within 120 seconds. Start dsh web manually, or refresh the page to retry.',
    'restart.banner.wait': 'waited',
    'restart.banner.logHint': 'Log directory: <DSH_HOME>/logs/besket-restart-*.log',
    'restart.dialog.title': 'Restart DSH?',
    'restart.dialog.body': 'A restart interrupts running tasks and background jobs (terminals and background work). The page is briefly unavailable during the restart and reconnects on its own afterwards — no need to sign in again.',
    'restart.dialog.ack': 'I understand a restart interrupts running tasks',
    'restart.dialog.confirm': 'Restart',
    'restart.dialog.working': 'Restarting…',
    'restart.uiReason': 'User clicked "Restart DSH" in settings',
    'restart.unit.hour': 'h',
    'restart.unit.minute': 'min',
    'restart.unit.second': 's',
    'error.RESTART_BLOCKED': 'Cannot restart now: sessions or background jobs are running. Wait for them to finish.',
    'error.RESTART_IN_PROGRESS': 'A restart is already in progress; wait for it to finish.',
    'error.RESTART_RATE_LIMITED': 'Restarts are too frequent; try again later.',
    'error.RESTART_UNSUPPORTED': 'This deployment cannot restart',
    'error.RESTART_DENIED': 'This restart was refused',
    'error.RESTART_TIMEOUT': 'Restart timed out: the host did not come back within 120 seconds',
    'error.RESTART_REQUEST_FAILED': 'The restart request could not be sent',
    // --- Shut the instance down (the cleanup path for hot restart) --------------------------
    'shutdown.title': 'Shut down instance',
    'shutdown.action': 'Shut down DSH',
    'shutdown.actionBusy': 'Shutting down…',
    'shutdown.actionDesc': 'Stops the whole DSH process: running tasks and sessions are interrupted. It does not restart on its own — start it again from the launcher or a terminal. When the launcher has lost track of this instance (after a hot restart, for example), this is the only way to close it down.',
    'shutdown.unsupported': 'The host reports that this deployment cannot shut the instance down.',
    'shutdown.busyHint': 'A shutdown is in progress, so restart is unavailable for now.',
    'shutdown.phase.confirming': 'Waiting for your confirmation',
    'shutdown.phase.requested': 'Requesting the shutdown…',
    'shutdown.phase.closing': 'DSH is shutting down…',
    'shutdown.phase.closed': 'The instance is closed; you can close this page.',
    'shutdown.phase.failed': 'The instance could not be closed',
    'shutdown.banner.title': 'DSH is shutting down…',
    'shutdown.banner.detail': 'The instance is exiting; the page will not hear from it again.',
    'shutdown.banner.closedTitle': 'Instance closed',
    'shutdown.banner.closedDetail': 'You can close this page now. To start it again, launch DSH from the launcher or a terminal.',
    'shutdown.banner.closedHint': 'Just close this browser tab — browsers do not let a page close itself.',
    'shutdown.dialog.title': 'Shut down DSH?',
    'shutdown.dialog.body': 'This stops the whole DSH process: running tasks, sessions, and their background jobs are all interrupted. It does not restart on its own — start it again from the launcher or a terminal. When the launcher has lost track of this instance (after a hot restart, for example), this is the only way to close it down.',
    'shutdown.dialog.ack': 'I understand a shutdown interrupts running tasks and does not restart on its own',
    'shutdown.dialog.confirm': 'Shut down DSH',
    'shutdown.dialog.failedTitle': 'The instance could not be closed',
    'shutdown.dialog.failedBody': 'The shutdown request did not succeed, so the instance is most likely still running. You can retry, or close this dialog for now.',
    'shutdown.dialog.retry': 'Retry',
    'shutdown.dialog.close': 'Close dialog',
    // Informational modal (the request is already out; there is nothing left to decide).
    'shutdown.info.requestedBody': 'Handing the shutdown request to the host and waiting for it to accept.',
    'shutdown.info.closingBody': 'The process is about to exit; this page will lose its connection and will not hear from it again.',
    'shutdown.info.dismiss': 'Got it',
    'shutdown.blockers': 'These will be interrupted as well',
    'error.SHUTDOWN_DENIED': 'This shutdown was refused',
    'error.SHUTDOWN_UNSUPPORTED': 'This deployment cannot be shut down: the host provides no way to exit the process (appExit)',
    'error.SHUTDOWN_IN_PROGRESS': 'A restart or shutdown is already in progress; wait for it to finish',
    'error.SHUTDOWN_FAILED': 'The instance could not be closed',
    'error.SHUTDOWN_REQUEST_FAILED': 'The shutdown request could not be sent',
    'error.SHUTDOWN_REQUEST_TIMEOUT': 'The shutdown request got no answer',
    // --- Sounds and per-turn cost (observe component) --------------------------------------
    'notify.sectionLabel': 'Completion chime',
    'notify.title': 'Completion chime',
    'notify.intro': 'Play a short chime (and optionally a system notification) when a turn finishes. Settings live in this browser only; nothing is written to the profile.',
    'cost.sectionLabel': 'Per-turn cost',
    'cost.title': 'Per-turn cost',
    'cost.intro': 'Show roughly what each turn cost under its reply, estimated from token usage and a price table. DeepSeek list prices and public USD prices for common models (OpenAI / Anthropic / Google / xAI) are built in. Settings live in this browser only; nothing is written to the profile.',
    'notify.chime.title': 'Chime when a turn finishes',
    'notify.chime.desc': 'One short sound when a reply settles and the session goes from running to idle. The page must be clicked once before a browser lets it make any sound.',
    'notify.sound.title': 'Sound',
    'notify.sound.desc': 'Three synthesized cues; no audio files are downloaded.',
    'notify.sound.chime': 'Three tones',
    'notify.sound.ding': 'Single tone',
    'notify.sound.bell': 'Bell',
    'notify.sound.none': 'Silent',
    'notify.preview': 'Play',
    'notify.volume.title': 'Volume',
    'notify.volume.desc': '0% is silent while the switch stays on.',
    'notify.scope.title': 'Notify for',
    'notify.scope.desc': 'Only the session you are looking at, or any session that finishes.',
    'notify.scope.all': 'All sessions',
    'notify.scope.current': 'Current session only',
    'notify.system.title': 'Desktop notification',
    'notify.system.desc': 'When a turn finishes, play the chime above first and raise the system notification afterwards, so the two sounds do not overlap. The browser must grant permission first; in the desktop app the banner carries the Harness identity.',
    'notify.system.granted': 'Allowed',
    'notify.system.denied': 'Blocked by the browser: allow notifications for this site in the browser settings',
    'notify.system.default': 'Not requested yet',
    'notify.system.unsupported': 'This environment does not support notifications',
    'notify.system.test': 'Test notification',
    'notify.system.testRequesting': 'Requesting notification permission…',
    'notify.system.testSent': 'Sent; if no banner appears, check the system notification settings and Focus Assist',
    'notify.system.testFailed': 'The notification could not be raised: the browser rejected it',
    'notify.system.testDenied': 'The browser did not grant notification permission',
    'notify.system.notificationTitle': 'Turn finished',
    'notify.system.notificationBody': 'A reply has finished',
    'cost.show.title': 'Show per-turn cost',
    'cost.show.desc': 'Estimated from token usage and the price table, shown under each reply; shows a dash when usage or pricing is unavailable.',
    'cost.unknownShort': '—',
    'cost.unknown': 'No usable token usage for this turn, or the model is not in the price table',
    'cost.mixedRoutes': 'This turn used several models; the amount is estimated from the first route',
    'cost.pricingFrom': 'Estimated from the public price of "{key}" (aggregators may add a markup)',
    'cost.usageLine': 'tokens (uncached / cache read / cache write / output)',
    'cost.unknownHint': 'Add a price for this model in the settings section to show an amount',
    'cost.uncachedInput': 'Input (cache miss)',
    'cost.cacheRead': 'Input (cache hit)',
    'cost.cacheWrite': 'Input (cache write)',
    'cost.output': 'Output',
    'cost.total': 'Total (estimated)',
    'cost.peak': 'Priced at peak-hour rates',
    'cost.offPeak': 'Priced at off-peak rates',
    'cost.pricing.title': 'Price table',
    'cost.pricing.desc': 'Built in: DeepSeek list prices (CNY, peak/off-peak) and public USD prices for common models, matched by model name (provider prefixes, version dots and date suffixes are normalized away, so openrouter\'s anthropic/claude-opus-5.5 also resolves). Override or extend with JSON keyed by provider/model or model name; unknown models show a dash and list their token usage on hover.',
    'cost.pricing.placeholder': 'Example: {"openrouter/anthropic/claude-opus-5.5": {"currency": "USD", "peak": {"input": 4, "cacheRead": 0.2, "cacheWrite": 5, "output": 20}}}',
    'cost.pricing.save': 'Save price table',
    'cost.pricing.reset': 'Restore built-in prices',
    'cost.pricing.saved': 'Saved; it takes effect on the next render.',
    'cost.pricing.invalid': 'That is not a valid JSON object, so nothing was saved.',
    'approve.sectionLabel': 'Auto-approval',
    'approve.title': 'Auto-approval',
    'approve.intro': 'With the auto-approve preset selected, sandbox escalation requests go to the judge model first: recoverable ones are allowed, deletion / credential / remote / system / bulk always go to a human. Confirmed operations are learned over time.',
    'approve.enabled.title': 'Enable the auto-approval gate',
    'approve.enabled.desc': 'When off, every escalation request goes to a human even if the session uses the auto-approve preset.',
    'approve.preset.ok': 'Preset ready: pick “Auto-approval” in the session permission menu.',
    'approve.preset.missing': 'The preset is not active yet: restart the instance and “Auto-approval” will appear in the permission menu.',
    'approve.preset.unknown': 'Preset status unknown.',
    'approve.judge.label': 'Judge model',
    'approve.judge.source.session-default': 'follow session default',
    'approve.judge.source.config.json': 'pinned in config',
    'approve.judge.source.fallback': 'fallback',
    'approve.threshold': 'Confirmations before learning',
    'approve.rules': 'Rules (allow / deny)',
    'approve.loadFailed': 'Could not read the auto-approval status',
    'approve.saveFailed': 'Not saved: ',
    'approve.saved': 'Saved',
  }

  /** 运行时拿到的服务与依赖（factory 注入）。 */
  let React
  let IconTrashOutlineRegular
  let RiskConfirmation
  /**
   * 原生模态外壳（portal 到 body）；拿不到时为 undefined，退回 `FallbackInfoModal`。
   *
   * 关闭流程的**信息型**模态用它，因为它是这个页面上唯一一定盖得住设置面板的表面
   * （见 `renderShutdownInfo`）。
   */
  let Modal
  /** 原生菜单行 / 气泡提示；拿不到时为 undefined，组件退回自带样式。 */
  let MenuItemButton
  let Tooltip
  /** 原生按钮与刷新图标；拿不到时退回 `FallbackButton` / `FallbackRefreshIcon`。 */
  let Button
  let IconRefreshOutlineRegular
  /**
   * 原生开关（`button[role=switch]` + 一个 span 滑块）；拿不到时退回 `FallbackSwitch`。
   *
   * 结构与度量都照原语库：`Switch({checked, onChange, label, disabled, title, className})`，
   * `onChange` 收到的是**新值**（不是事件）。两者语义保持一致，调用方只写一份逻辑。
   */
  let Switch
  let localeService
  let sessionsService
/** 客户端 cordis 上下文：留一份，让不接收 ctx 的辅助函数也能问 uiWorkspace / workspaces。 */
let clientCtx

  /**
   * 这次探测到的组件开关：`true` / `false`，**还没探到是 `null`**（按「不可用」用）。
   *
   * 排障抓手 `window.__dshBesket.features()` 读的就是它的只读快照。
   */
  const featureAvailability = { session: null, turn: null, restart: null, notify: null, cost: null, approve: null }
  /** 五个探针的合集：只探一次，`apply` 与排障抓手读的是同一份结果。 */
  let featureProbePromise

  /** 这一次探测到的组件开关（只读快照，供排障；`null` = 还没探到）。 */
  function featureSnapshot() {
    return { ...featureAvailability }
  }

  /** 一个组件这次探测到可用吗（`null` 与 `false` 都算不可用）。 */
  function isFeatureAvailable(feature) {
    return featureAvailability[feature] === true
  }

  /**
   * 探测各组件是否可用：每个探针各拉一次（同源只读 GET，不带凭据、不改任何状态）。
   *
   * 任何异常（网络错误、非 2xx、超时、响应不是 JSON）都记成不可用。结果缓存在
   * `featureProbePromise` 里——`apply` 与排障抓手读的是同一次探测的结果。
   *
   * @returns {Promise<void>} 五个探针都落定（不会 reject）。
   */
  function probeFeatures() {
    if (featureProbePromise !== undefined) return featureProbePromise
    featureProbePromise = Promise.all(Object.entries(FEATURE_PROBES).map(async ([feature, url]) => {
      let available = false
      try {
        const response = await fetchWithTimeout(url)
        const payload = response.ok === true ? await response.json() : null
        available = payload?.ok === true
      } catch {
        // 探测失败 = 这个组件不可用：**不重试、不报错**——它只是「这次没探到」。
        available = false
      }
      featureAvailability[feature] = available
    }))
    return featureProbePromise
  }

  /** 带超时的 GET。超时/失败都往上抛，由 `probeFeatures` 记成「不可用」。 */
  async function fetchWithTimeout(url) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FEATURE_PROBE_TIMEOUT_MS)
    try {
      return await fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  /** 每个会话已删除的轮次：`sessionId -> Promise<number[] | null>`（读失败是 null，且不留在缓存里），避免每个标记各拉一次。 */
  const deletedTurnsCache = new Map()

  function fallbackText(key) {
    const lang = String(navigator.languages?.[0] ?? navigator.language ?? 'zh').toLowerCase()
    const dict = lang.startsWith('en') ? en : zh
    return dict[key] ?? key
  }

  function translate(key) {
    if (localeService !== undefined) {
      const text = localeService.translate(LOCALE_NS, key)
      if (typeof text === 'string' && text !== key) return text
    }
    return fallbackText(key)
  }

  /** host 的错误码 → 能读懂的一句话；没有码就带上原始信息，不吞。 */
  function describeError(error) {
    const code = error?.code
    if (typeof code === 'string') {
      const key = `error.${code}`
      const text = translate(key)
      if (text !== key) return error?.message ? `${text}（${error.message}）` : text
    }
    return error?.message ? `${translate('error.generic')}：${error.message}` : translate('error.generic')
  }

  /** 调 host 接口；非 2xx 或 `ok !== true` 一律抛错（带 host 给的 code）。 */
  async function callHost(url, options) {
    const response = await fetch(url, options)
    let payload
    try {
      payload = await response.json()
    } catch {
      throw Object.assign(new Error(`HTTP ${response.status}`), { code: 'DELETE_FAILED' })
    }
    if (!response.ok || payload?.ok !== true) {
      const info = payload?.error ?? {}
      throw Object.assign(new Error(info.message ?? `HTTP ${response.status}`), { code: info.code })
    }
    return payload
  }

  function requestDelete(target) {
    window.dispatchEvent(new CustomEvent(REQUEST_EVENT, { detail: target }))
  }

  /** 让人工确认弹窗起来（按钮只派发意图，弹窗由 `shell.overlay` 里那个唯一宿主渲染）。 */
  function requestRestartDialog() {
    window.dispatchEvent(new CustomEvent(RESTART_REQUEST_EVENT))
  }

  /** 同上，但叫起来的是「关闭 DSH」那个确认弹窗（同一个宿主、同一条 overlay 注册）。 */
  function requestShutdownDialog() {
    window.dispatchEvent(new CustomEvent(SHUTDOWN_REQUEST_EVENT))
  }

  // ---------------------------------------------------------------------------
  // 热重启：纯状态机 + 一份模块级状态
  // ---------------------------------------------------------------------------

  /** 态机初始态。 */
  function initialRestartState() {
    return {
      phase: 'idle',
      /** 页面认得的进程标识：变了就说明换成了重启后的新进程（成功信号）。 */
      bootId: null,
      /** 进程号的兜底判据：宿主万一没给 `bootId`，靠它也能看出「换了进程」。 */
      pid: null,
      /** 最近一次成功的 `/restart/status` 响应，界面靠它画运行状态与「最近一次重启」。 */
      status: null,
      /** 这次重启的 id（宿主 202 里给的，或从 `pending` 读到的）。 */
      restartId: null,
      /** 开始等新进程的时刻（毫秒）；null 表示还没提交过。 */
      acceptedAt: null,
      /** 已经等待的毫秒数（横幅上的「已等待 N 秒」）。 */
      waitMs: 0,
      /** 连续失败次数（只在诊断与测试里用，界面不显示）。 */
      failures: 0,
      /** `{ code, message }`；只有「提交被拒」「超时失败」会写它。 */
      error: null,
      /**
       * 关闭流程自己的失败原因。
       *
       * ⚠️ 与 `error` **分开**：两个流程共用一台态机，若共用一个字段，一次「关不掉」
       * 会被画到重启那一行下面——两行文案说的就不是同一件事了。
       */
      shutdownError: null,
      /** 关闭请求被接受（202）的时刻；`null` 表示还没被接受过。 */
      shutdownAcceptedAt: null,
    }
  }

  /** 是否处于「已经提交出去、还没落定」的重启阶段。 */
  function isRestartBusy(phase) {
    return RESTART_BUSY_PHASES.includes(phase)
  }

  /** 是否处于「靠轮询等新进程」的阶段。 */
  function isRestartWatching(phase) {
    return RESTART_WATCH_PHASES.includes(phase)
  }

  /** 是否是关闭流程的阶段（`idle` 两边共用，不算）。 */
  function isShutdownPhase(phase) {
    return SHUTDOWN_PHASES.includes(phase)
  }

  /** 关闭流程已经提交出去、还没落定（含 `closed`）。 */
  function isShutdownBusy(phase) {
    return SHUTDOWN_BUSY_PHASES.includes(phase)
  }

  /** 关闭流程占着界面（含「等你确认」）：此时不允许再发起重启。 */
  function isShutdownActive(phase) {
    return SHUTDOWN_ACTIVE_PHASES.includes(phase)
  }

  /** 重启流程占着界面（含「等你确认」）：此时不允许再发起关闭。 */
  function isRestartActive(phase) {
    return RESTART_ACTIVE_PHASES.includes(phase)
  }

  /**
   * 从 `from` 到 `at` 的毫秒数。
   *
   * `from` 拿不到时返回 **null**（而不是 0）：调用方要能区分「刚提交」和「不知道什么时候提交的」，
   * 后者不该被当成「等了 0 秒」（AGENTS 坑 ⑨：拿不到的信息不要编）。
   */
  function elapsedSince(from, at) {
    if (typeof from !== 'number' || !Number.isFinite(from)) return null
    if (typeof at !== 'number' || !Number.isFinite(at)) return null
    return Math.max(0, at - from)
  }

  /** 把宿主给的时间说成毫秒；认不出就返回 null。 */
  function parseTime(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value !== '') {
      const parsed = Date.parse(value)
      return Number.isNaN(parsed) ? null : parsed
    }
    return null
  }

  /** 事件自带的时刻（测试里显式给，真机上用当前时间）。 */
  function eventTime(event) {
    return typeof event?.at === 'number' && Number.isFinite(event.at) ? event.at : Date.now()
  }

  /** 兜住任何形状不对的状态：态机宁可从头开始，也不在坏数据上做判断。 */
  function normalizeRestartState(state) {
    if (state === null || typeof state !== 'object') return initialRestartState()
    if (!CONTROL_PHASES.includes(state.phase)) return initialRestartState()
    return state
  }

  /** 失败落定：进 `failed` 并给出可操作的原因（不假装成功）。 */
  function restartFailed(state, code, at) {
    return {
      ...state,
      phase: 'failed',
      waitMs: elapsedSince(state.acceptedAt, at) ?? state.waitMs,
      error: { code, message: '' },
    }
  }

  /**
   * `status` 事件：宿主回答了。
   *
   * 只有两个成功信号：`bootId`（或 `pid`）变了 ⇒ 页面已经连上重启后的新进程；
   * 宿主自报 `pending` ⇒ 有重启待办（可能是模型发起的，也可能是别的标签页），跟着进重启中。
   * 其余情况一律「保持当前阶段、刷新展示数据」——**不凭一次读到空 pending 就判失败**，
   * 失败线只有一条：`RESTART_TIMEOUT_MS`。
   */
  function restartAfterStatus(current, event) {
    const payload = event?.payload
    if (payload === null || typeof payload !== 'object') return current
    const at = eventTime(event)
    const bootId = typeof payload.bootId === 'string' && payload.bootId !== '' ? payload.bootId : current.bootId
    const pid = Number.isInteger(payload.pid) ? payload.pid : current.pid
    const next = { ...current, status: payload, bootId, pid }
    const bootChanged = current.bootId !== null && bootId !== null && bootId !== current.bootId
    const pidChanged = current.pid !== null && pid !== null && pid !== current.pid
    // 第三条成功信号：**新进程的启动时刻晚于这次重启被接受的时刻**。它不需要「重启前采过样」——
    // 上面两条都要求 `bootId` / `pid` 非 null（也就是本页在重启之前就读到过一次状态）；如果页面是在
    // 重启窗口里才加载的（用户刷新了页面、或重启是别的标签页 / 模型发起的），它俩永远不成立，界面只能
    // 干等到 120 秒超时——真机踩过：宿主 31 秒就回来了，界面却报「没能重新连上宿主」。
    const startedAfterAccept = typeof current.acceptedAt === 'number'
      && Number.isFinite(current.acceptedAt)
      && Number.isFinite(payload.startedAt)
      && payload.startedAt > current.acceptedAt
    if (bootChanged || pidChanged || startedAfterAccept) {
      return { ...next, phase: 'done', waitMs: elapsedSince(current.acceptedAt, at) ?? 0, failures: 0, error: null }
    }
    const pending = payload.pending
    if (pending !== null && typeof pending === 'object') {
      const startedAt = parseTime(pending.createdAt)
      const acceptedAt = current.acceptedAt ?? startedAt ?? at
      return {
        ...next,
        phase: 'shutting-down',
        restartId: typeof pending.restartId === 'string' ? pending.restartId : current.restartId,
        acceptedAt,
        waitMs: elapsedSince(acceptedAt, at) ?? 0,
        failures: 0,
        error: null,
      }
    }
    if (!isRestartBusy(current.phase)) return next
    const waitMs = elapsedSince(current.acceptedAt, at)
    if (waitMs !== null && waitMs >= RESTART_TIMEOUT_MS) return restartFailed(next, 'RESTART_TIMEOUT', at)
    return { ...next, waitMs: waitMs ?? current.waitMs, failures: 0 }
  }

  /**
   * `status-failed` 事件：状态请求没成功。
   *
   * 重启期间 HTTP 必然不通，**这不是错误**——正是「旧进程已经退出」的证据。
   * 头几秒说 `starting`（新进程正在启动），超过 `RESTART_RECONNECT_AFTER_MS` 说 `reconnecting`
   * （还在等它回来），满 `RESTART_TIMEOUT_MS` 才落 `failed`。
   */
  function restartAfterFailure(current, event) {
    if (!isRestartWatching(current.phase)) return current
    const at = eventTime(event)
    const waitMs = elapsedSince(current.acceptedAt, at)
    const failures = current.failures + 1
    if (waitMs !== null && waitMs >= RESTART_TIMEOUT_MS) {
      return restartFailed({ ...current, failures }, 'RESTART_TIMEOUT', at)
    }
    const phase = waitMs !== null && waitMs >= RESTART_RECONNECT_AFTER_MS ? 'reconnecting' : 'starting'
    return { ...current, phase, failures, waitMs: waitMs ?? current.waitMs, error: null }
  }

  /** 事件里的失败原因 → `{ code, message }`；没有宿主错误码就用调用方给的兜底码。 */
  function failureFromEvent(event, fallbackCode) {
    return {
      // 没有宿主错误码（请求根本没发出去 / 网络断开）时也必须给一个**本流程自己的**兜底码，
      // 否则 `describeError` 会落进 `error.generic`，把「关闭没发出去」说成「删除失败」。
      code: typeof event?.code === 'string' && event.code !== '' ? event.code : fallbackCode,
      message: typeof event?.message === 'string' ? event.message : '',
    }
  }

  /** 关闭流程的事件名：这一组事件走 `nextShutdownPhase`，不经过重启那一套。 */
  const SHUTDOWN_EVENTS = [
    'shutdown-confirm', 'shutdown-cancel', 'shutdown-submit', 'shutdown-accepted',
    'shutdown-rejected', 'shutdown-request-timeout', 'shutdown-retry', 'shutdown-elapsed',
    'shutdown-dismiss',
  ]

  /**
   * 关闭流程的状态迁移（与重启**共用同一个状态对象**，见 `nextRestartPhase`）。
   *
   * 与热重启刻意不同的四条语义：
   *  · 202 之后**不再指望服务端**：立刻进 `closing`，此后状态请求失败是预期，不写错误；
   *  · `closing → closed` 由时间推动（线上是 `SHUTDOWN_CLOSED_AFTER_MS` 定时器发来的
   *    `shutdown-elapsed`）——服务端已经不在，没有别的信号可用；
   *  · 被拒（403 / 409 / 500 / 501）**不进 closing**，原因留在弹窗里，用户可以再试；
   *  · 请求长时间没有回应 ⇒ `shutdown-failed`，弹窗改成「重试 / 关闭弹窗」，不无限转圈。
   *
   * 约定与重启一致：**无效事件返回原对象**（引用相等），调用方据此跳过广播与重渲染。
   *
   * @param {object} current 当前状态（`initialRestartState()` 的形状）。
   * @param {{ type: string, at?: number, code?: string, message?: string, payload?: object }} event 事件。
   * @returns {object} 下一个状态；无效事件原样返回。
   */
  function nextShutdownPhase(current, event) {
    const type = event?.type
    const at = eventTime(event)
    switch (type) {
      case 'reset':
        return initialRestartState()
      case 'shutdown-confirm':
        // 重启或关闭已经占着界面就不开新弹窗（按钮也会禁用，这里是第二道门）。
        if (isRestartActive(current.phase) || isShutdownActive(current.phase)) return current
        return { ...current, phase: 'shutdown-confirming', shutdownError: null, shutdownAcceptedAt: null }
      case 'shutdown-cancel':
        // 只有「等待确认」能取消：提交出去之后取消它等于对用户撒谎。
        if (current.phase !== 'shutdown-confirming') return current
        return { ...current, phase: 'idle', shutdownError: null }
      case 'shutdown-submit':
        // 只有「确认中」才能提交：重复提交（在飞 / 已接受）一律原样返回。
        if (current.phase !== 'shutdown-confirming') return current
        return { ...current, phase: 'shutdown-requested', shutdownAcceptedAt: null, shutdownError: null }
      case 'shutdown-accepted':
        // 202 ⇒ 立刻进 closing。迟到的 202（例如已经判过超时）不改阶段。
        if (current.phase !== 'shutdown-requested') return current
        return { ...current, phase: 'closing', shutdownAcceptedAt: at, shutdownError: null }
      case 'shutdown-rejected':
        // 被拒不等于「关掉了」：宿主还好好的，原因留在弹窗里，用户可以直接再试。
        if (current.phase !== 'shutdown-requested') return current
        return {
          ...current,
          phase: 'shutdown-confirming',
          shutdownAcceptedAt: null,
          shutdownError: failureFromEvent(event, 'SHUTDOWN_REQUEST_FAILED'),
        }
      case 'shutdown-request-timeout':
        // 长时间没有回应：落定成可重试的失败态（弹窗仍然在，给「重试」与「关闭弹窗」）。
        if (current.phase !== 'shutdown-requested') return current
        return {
          ...current,
          phase: 'shutdown-failed',
          shutdownError: {
            code: 'SHUTDOWN_REQUEST_TIMEOUT',
            message: `等了 ${SHUTDOWN_REQUEST_TIMEOUT_MS / 1000} 秒`,
          },
        }
      case 'shutdown-retry':
        // 「重试」直接再发一次：不让用户重新勾一遍确认（勾选状态还在弹窗里）。
        if (current.phase !== 'shutdown-failed') return current
        return { ...current, phase: 'shutdown-requested', shutdownError: null }
      case 'shutdown-elapsed':
        if (current.phase !== 'closing') return current
        return { ...current, phase: 'closed' }
      case 'shutdown-dismiss':
        // 只有「关不掉」能关掉弹窗；`closed` 的横幅不可关（那是页面仅剩的信息）。
        if (current.phase !== 'shutdown-failed') return current
        return { ...current, phase: 'idle', shutdownError: null }
      case 'status':
        // 关闭流程里只刷新展示数据：bootId 变了也不改阶段（那多半是别人重启的），
        // 「已关闭」这条线由时间说了算。
        if (event?.payload === null || typeof event?.payload !== 'object') return current
        return { ...current, status: event.payload }
      case 'status-failed':
        // ★ 预期之内：提交关闭之后 HTTP 必然不通，这不是错误，绝不渲染成红色失败。
        return current
      default:
        return current
    }
  }

  /**
   * 重启进度的纯状态机（唯一定义「现在处于哪个阶段」的地方）。
   *
   * 输入只有两类事实：`/restart/status` 的响应（`status`）与状态请求失败（`status-failed`）；
   * 其余事件来自界面（打开 / 取消 / 提交 / 关掉失败提示）与 POST 的结果（`accepted` / `rejected`）。
   * 放在组件外面，是为了能离线把每条迁移都测一遍——真机上「重启中」只有几秒，人眼测不出死角。
   *
   * 关闭实例走同一台机器的子态机（`nextShutdownPhase`），**共用同一个状态对象**：
   * 一个 `phase` 字段同时只能属于一条流程，「两个流程互斥」因此是结构上成立的，
   * 不靠额外的布尔标志位（那种标志位一旦忘了清就会互相压住）。
   *
   * 约定：**无效事件返回原对象**（引用相等），调用方据此跳过广播与重渲染。例如重启进行中
   * 再点一次提交，阶段不会倒退——这也是「不允许重复提交」的第二道门（第一道是按钮禁用）。
   *
   * @param {object} state 当前状态（`initialRestartState()` 的形状）。
   * @param {{ type: string }} event 事件。
   * @returns {object} 下一个状态；无效事件原样返回。
   */
  function nextRestartPhase(state, event) {
    const current = normalizeRestartState(state)
    const type = event?.type
    // 阶段在关闭流程里、或者事件本身就是关闭的（从 idle / 重启终态进入）：交给子态机。
    if (isShutdownPhase(current.phase) || SHUTDOWN_EVENTS.includes(type)) {
      return nextShutdownPhase(current, event)
    }
    const at = eventTime(event)
    switch (type) {
      case 'reset':
        return initialRestartState()
      case 'confirm':
        // 重启进行中再点按钮：拒绝（按钮也会禁用，这里是第二道门）。
        if (isRestartBusy(current.phase)) return current
        return { ...current, phase: 'confirming', error: null }
      case 'cancel':
        if (current.phase !== 'confirming') return current
        return { ...current, phase: 'idle', error: null }
      case 'dismiss':
        if (current.phase !== 'failed' && current.phase !== 'done') return current
        return { ...current, phase: 'idle', error: null }
      case 'submit':
        // 只有「确认中」才能提交：重复提交（在飞 / 已被接受）一律原样返回。
        if (current.phase !== 'confirming') return current
        return { ...current, phase: 'requested', restartId: null, acceptedAt: null, waitMs: 0, failures: 0, error: null }
      case 'accepted':
        if (current.phase !== 'requested') return current
        return {
          ...current,
          phase: 'shutting-down',
          restartId: typeof event?.restartId === 'string' && event.restartId !== '' ? event.restartId : null,
          acceptedAt: at,
          waitMs: 0,
          failures: 0,
          error: null,
        }
      case 'rejected':
        // 被拒不等于「重启失败」：宿主还好好的，原因要留在弹窗里，用户可以直接取消或再试。
        if (current.phase !== 'requested') return current
        return {
          ...current,
          phase: 'confirming',
          acceptedAt: null,
          waitMs: 0,
          failures: 0,
          // 兜底码是**重启自己的**：否则 `describeError` 会落进 `error.generic`，
          // 把「重启没发出去」说成「删除失败」。
          error: failureFromEvent(event, 'RESTART_REQUEST_FAILED'),
        }
      case 'status':
        return restartAfterStatus(current, event)
      case 'status-failed':
        return restartAfterFailure(current, event)
      default:
        return current
    }
  }

  /** 把毫秒说成「2 小时 13 分」；拿不到数就说 null（不编造）。 */
  function formatDuration(ms, t = translate) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
    const total = Math.floor(ms / 1000)
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const seconds = total % 60
    if (hours > 0) return `${hours} ${t('restart.unit.hour')} ${minutes} ${t('restart.unit.minute')}`
    if (minutes > 0) return `${minutes} ${t('restart.unit.minute')} ${seconds} ${t('restart.unit.second')}`
    return `${seconds} ${t('restart.unit.second')}`
  }

  /** 本地时间；认不出就返回 null。 */
  function formatTime(value) {
    const ms = parseTime(value)
    if (ms === null) return null
    try {
      return new Date(ms).toLocaleString()
    } catch {
      return new Date(ms).toISOString()
    }
  }

  /** bootId 只显示前 8 位：完整值对用户没用，但「换没换」看得出来。 */
  function shortenBootId(bootId) {
    const text = String(bootId)
    return text.length > 8 ? `${text.slice(0, 8)}…` : text
  }

  /**
   * 阶段 → 一句话（横幅与设置页共用）。
   *
   * `t` 可选：设置页与横幅各自可能拿到宿主给的取词函数，不传就用插件自己的词表。
   */
  function describeRestartPhase(state, t = translate) {
    switch (state?.phase) {
      case 'confirming': return t('restart.phase.confirming')
      case 'requested': return t('restart.phase.requested')
      case 'shutting-down': return t('restart.phase.shuttingDown')
      case 'starting': return t('restart.phase.starting')
      case 'reconnecting': return t('restart.phase.reconnecting')
      case 'done': return t('restart.phase.done')
      case 'failed': return t('restart.phase.failed')
      default: return ''
    }
  }

  /** 「已等待 N 秒」；只在等新进程时有意义。 */
  function describeRestartWait(state, t = translate) {
    const seconds = Math.floor((typeof state?.waitMs === 'number' ? state.waitMs : 0) / 1000)
    return `${t('restart.banner.wait')} ${seconds} ${t('restart.unit.second')}`
  }

  /** 关闭阶段 → 一句话（横幅与设置页共用）。`idle` 与重启阶段返回空串。 */
  function describeShutdownPhase(state, t = translate) {
    switch (state?.phase) {
      case 'shutdown-confirming': return t('shutdown.phase.confirming')
      case 'shutdown-requested': return t('shutdown.phase.requested')
      case 'closing': return t('shutdown.phase.closing')
      case 'closed': return t('shutdown.phase.closed')
      case 'shutdown-failed': return t('shutdown.phase.failed')
      default: return ''
    }
  }

  /**
   * 关闭流程的错误码 → 能读懂的一句话。
   *
   * 与 `describeError` 的两点不同，都是为了「不把关闭说成别的事」：
   *  · 宿主对「已经在关闭中 / 已经有一次重启在飞」复用 `RESTART_IN_PROGRESS`，
   *    在关闭流程里要说成「重启或关闭正在进行中」，不能说成「重启」；
   *  · 认不出的码一律落到**关闭自己的**兜底文案，绝不落进 `error.generic`（那句是「删除失败」）。
   */
  function describeShutdownError(error) {
    const code = error?.code
    if (typeof code === 'string' && code !== '') {
      const key = code === 'RESTART_IN_PROGRESS' ? 'error.SHUTDOWN_IN_PROGRESS' : `error.${code}`
      const text = translate(key)
      if (text !== key) return error?.message ? `${text}（${error.message}）` : text
    }
    const fallback = translate('error.SHUTDOWN_FAILED')
    return error?.message ? `${fallback}：${error.message}` : fallback
  }

  /** 设置页导航里的页签名（thunk：每次投影时现读，跟着语言走）。取不到也不让导航崩。 */
  function restartSectionLabel() {
    try {
      return translate('restart.sectionLabel')
    } catch {
      return '热重启'
    }
  }

  /** 「任务完成提醒」那一节的页签名（同一个 thunk 约定）。 */
  function notifySectionLabel() {
    try {
      return translate('notify.sectionLabel')
    } catch {
      return '任务完成提醒'
    }
  }

  /** 「每轮花费」那一节的页签名。 */
  function costSectionLabel() {
    try {
      return translate('cost.sectionLabel')
    } catch {
      return '每轮花费'
    }
  }

  /** 「自动审批」那一节的页签名（同一个 thunk 约定）。 */
  function approveSectionLabel() {
    try {
      return translate('approve.sectionLabel')
    } catch {
      return '自动审批'
    }
  }

  /**
   * 状态响应里的阻塞项 → 逐行文案（会话标题 / 子代理标注 / 后台任务数）。
   *
   * 拿不到标题就显示会话 id——那是真实信息，比「未知」有用（AGENTS 坑 ⑨）。没有阻塞项返回空数组。
   */
  function describeRestartBlockers(status, t = translate) {
    const lines = []
    const sessions = Array.isArray(status?.blockers?.sessions) ? status.blockers.sessions : []
    for (const row of sessions) {
      const name = typeof row?.title === 'string' && row.title !== '' ? row.title : String(row?.sessionId ?? '')
      if (name === '') continue
      lines.push(row?.descendant === true ? `${name}${t('restart.blockersChild')}` : name)
    }
    const jobs = Number.isInteger(status?.blockers?.jobs) ? status.blockers.jobs : 0
    if (jobs > 0) lines.push(`${t('restart.blockersJobs')}：${jobs}`)
    return lines
  }

  /** 阻塞项 → 确认弹窗里的一句话；没有阻塞项返回 null。 */
  function restartBlockerSummary(status, t = translate) {
    const lines = describeRestartBlockers(status, t)
    if (lines.length === 0) return null
    return `${t('restart.blockersDesc')}（${lines.join('；')}）`
  }

  /**
   * 阻塞项 → 关闭弹窗里的一句话；没有阻塞项返回 null。
   *
   * ⚠️ 与重启**刻意不同**：阻塞项不阻止关闭（那正是这个按钮存在的理由——实例还在跑着，
   * 但启动器已经失去跟踪、停不掉它），所以这里只说「这些会被一起中断」，不写成拒绝理由。
   */
  function shutdownBlockerSummary(status, t = translate) {
    const lines = describeRestartBlockers(status, t)
    if (lines.length === 0) return null
    return `${t('shutdown.blockers')}（${lines.join('；')}）`
  }

  /** 重启来源：模型 / 用户；未知值原样显示（不编造，AGENTS 坑 ⑨）。 */
  function describeRestartSource(source, t = translate) {
    if (typeof source !== 'string' || source === '') return null
    if (source === 'ui' || source === 'user') return t('restart.sourceUser')
    if (source === 'model' || source === 'agent' || source === 'tool') return t('restart.sourceModel')
    return source
  }

  /** 续作三态：delivered / failed / none；未知值原样显示。 */
  function describeRestartResume(resume, t = translate) {
    if (typeof resume !== 'string' || resume === '') return null
    if (resume === 'delivered') return t('restart.resumeDelivered')
    if (resume === 'failed') return t('restart.resumeFailed')
    if (resume === 'none') return t('restart.resumeNone')
    return resume
  }

  // ---- 模块级状态与轮询（设置页与浮层读同一份，避免两处各猜各的）--------------
  let restartState = initialRestartState()
  /** 轮询定时器句柄；离线测试的 window 替身没有定时器，所以就绪判定要容错。 */
  let restartPollTimer
  let restartStatusInFlight
  let lastRestartPollAt = -Infinity
  /** 首次播种只做一次：页面一加载就去问一次宿主，模型发起的重启也能被横幅看见。 */
  let restartStatusSeeded = false

  function restartSnapshot() {
    return restartState
  }

  function broadcastRestartState(state) {
    try {
      window.dispatchEvent(new CustomEvent(RESTART_CHANGED_EVENT, { detail: state }))
    } catch {
      // 没有可用的 window（极端环境）：状态本身仍然是权威的，界面下次挂载会读到。
    }
  }

  /**
   * 态机的唯一入口。
   *
   * 顺带管三件事：进入「等新进程」时开轮询、离开时关掉；关闭流程的定时器跟着阶段排 / 清；
   * 阶段变化时广播一次。
   */
  function dispatchRestart(event) {
    const previous = restartState
    const next = nextRestartPhase(previous, event)
    // 引用相等 = 无效事件（重复提交、非法迁移）：什么都不做，也就不会触发重渲染。
    if (next === previous) return previous
    restartState = next
    if (isRestartWatching(next.phase)) ensureRestartPolling()
    else stopRestartPolling()
    syncShutdownTimers(previous, next)
    broadcastRestartState(next)
    if (next.phase === 'done' && previous.phase !== 'done') {
      // 刚落定时再问一次：把新进程的 pid / bootId / 「最后一次重启」刷新到界面上。
      // 延迟一点点是为了等辅助进程写下 last.json——探测到 bootId 变化的那次请求，
      // 很可能就是辅助进程自己用来判断就绪的那一次，此刻 last.json 还没落盘。
      // 只在**进入** done 的那一次问：否则一个反复翻动 bootId 的宿主会让这里空转。
      if (typeof window.setTimeout === 'function') {
        window.setTimeout(() => { void pollRestartStatus({ force: true }) }, RESTART_DONE_REFRESH_MS)
      } else {
        void pollRestartStatus({ force: true })
      }
    }
    return next
  }

  function ensureRestartPolling() {
    if (restartPollTimer !== undefined) return
    if (typeof window.setInterval !== 'function') return
    restartPollTimer = window.setInterval(() => {
      void pollRestartStatus({ force: true })
    }, RESTART_POLL_INTERVAL_MS)
  }

  function stopRestartPolling() {
    if (restartPollTimer === undefined) return
    window.clearInterval?.(restartPollTimer)
    restartPollTimer = undefined
  }

  /**
   * 关闭流程的两个定时器句柄。
   *
   * 离线测试的 `window` 替身没有定时器（和 `restartPollTimer` 同一个约定），
   * 所以取不到就**不排**——状态停在那里等测试自己发事件，不会假装时间过去了。
   */
  let shutdownRequestTimer
  let shutdownCloseTimer

  function clearShutdownTimer(kind) {
    const timer = kind === 'request' ? shutdownRequestTimer : shutdownCloseTimer
    if (timer === undefined) return
    window.clearTimeout?.(timer)
    if (kind === 'request') shutdownRequestTimer = undefined
    else shutdownCloseTimer = undefined
  }

  /**
   * 按阶段排 / 清关闭流程的定时器。
   *
   * 只在**阶段变化**时动它们：同一阶段里的 `status` 事件只刷新展示数据，
   * 不能把「等宿主回答」或「等它退出」的计时重新开始。
   *
   * @param {object} previous 变化前的状态。
   * @param {object} next 变化后的状态。
   */
  function syncShutdownTimers(previous, next) {
    if (previous.phase === next.phase) return
    clearShutdownTimer('request')
    clearShutdownTimer('close')
    if (typeof window.setTimeout !== 'function') return
    if (next.phase === 'shutdown-requested') {
      // 宿主迟迟不回答也不能让人对着一个转圈的弹窗干等：到点落定成可重试的失败态。
      shutdownRequestTimer = window.setTimeout(() => {
        dispatchRestart({ type: 'shutdown-request-timeout', at: Date.now() })
      }, SHUTDOWN_REQUEST_TIMEOUT_MS)
    } else if (next.phase === 'closing') {
      // 202 之后服务端随时会消失，没有任何可用信号，只能靠等待时长说「已关闭」。
      shutdownCloseTimer = window.setTimeout(() => {
        dispatchRestart({ type: 'shutdown-elapsed', at: Date.now() })
      }, SHUTDOWN_CLOSED_AFTER_MS)
    }
  }

  /**
   * 拉一次重启状态并喂给态机。
   *
   * 重启期间这个请求**必然**失败（HTTP 不可达）——那正是 `starting` / `reconnecting` 的信号，
   * 所以失败只是「又试了一次」，绝不直接渲染成红色错误；真正的失败线是 120 秒超时。
   *
   * @param {{ force?: boolean }} [options] `force` 绕过节流（轮询与首次播种用）。
   */
  async function pollRestartStatus(options) {
    const force = options?.force === true
    const now = Date.now()
    // 节流 + 单飞：设置页挂载、浮层挂载、轮询定时器三处都会调它，不节流就会打出一串重复请求。
    if (!force && now - lastRestartPollAt < RESTART_POLL_INTERVAL_MS) return undefined
    if (restartStatusInFlight !== undefined) return restartStatusInFlight
    lastRestartPollAt = now
    const inFlight = (async () => {
      try {
        const payload = await callHost(API.restartStatus)
        dispatchRestart({ type: 'status', payload, at: Date.now() })
      } catch (failure) {
        dispatchRestart({ type: 'status-failed', at: Date.now(), code: failure?.code })
      }
    })()
    restartStatusInFlight = inFlight
    try {
      await inFlight
    } finally {
      if (restartStatusInFlight === inFlight) restartStatusInFlight = undefined
    }
    return undefined
  }

  /**
   * 提交重启请求（用户侧唯一入口）。
   *
   * 成功（202）⇒ 进「重启中」并开始等新进程；失败 ⇒ 把宿主给的原因留在确认弹窗里，
   * 阶段退回「确认中」——**绝不假装重启成功了**。
   */
  async function submitRestart() {
    // 第二道门：只有真的在「确认中」才发请求（按钮禁用是第一道）。
    if (restartSnapshot().phase !== 'confirming') return
    dispatchRestart({ type: 'submit' })
    try {
      const payload = await callHost(API.restart, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-plugin-besket': '1' },
        // 用户点按钮本身就是授权（计划 3.4），所以不带 force（强制重启属 M5，未做）。
        body: JSON.stringify({ reason: translate('restart.uiReason') }),
      })
      dispatchRestart({
        type: 'accepted',
        restartId: typeof payload?.restartId === 'string' ? payload.restartId : null,
        at: Date.now(),
      })
    } catch (failure) {
      dispatchRestart({
        type: 'rejected',
        // 没有宿主错误码（请求根本没发出去 / 网络断开）时给一个**重启自己的**兜底码：
        // 否则会落进 `error.generic`，把「重启没发出去」显示成「删除失败」。
        code: typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'RESTART_REQUEST_FAILED',
        message: failure?.message,
        at: Date.now(),
      })
    }
  }

  /** 超时失败后的手动入口：整页刷新是**用户点**的，不是我们偷偷做的（SPIKE S4 的结论）。 */
  function refreshPage() {
    try {
      window.location.reload()
    } catch {
      // 没有 location（离线替身）时什么都不做：横幅仍然给出「请手动启动」的提示。
    }
  }

  /**
   * 把关闭请求发给宿主（提交与重试共用）。
   *
   * 202 ⇒ **立刻**进 `closing`（从这一刻起页面不再指望服务端）。
   * 被拒（403 / 409 / 500 / 501）⇒ 带上宿主给的码与原因退回「确认中」，弹窗留着。
   * 请求根本没发出去 ⇒ 兜底码 `SHUTDOWN_REQUEST_FAILED`（绝不让它落进删除的文案）。
   */
  async function sendShutdownRequest() {
    try {
      await callHost(API.shutdown, {
        method: 'POST',
        // 与 POST /restart 同一道可信校验（`x-dsh-plugin-besket: 1` 是同源之外的第二种凭据）。
        headers: { 'content-type': 'application/json', 'x-dsh-plugin-besket': '1' },
        body: JSON.stringify({}),
      })
      dispatchRestart({ type: 'shutdown-accepted', at: Date.now() })
    } catch (failure) {
      dispatchRestart({
        type: 'shutdown-rejected',
        code: typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'SHUTDOWN_REQUEST_FAILED',
        message: failure?.message,
        at: Date.now(),
      })
    }
  }

  /**
   * 提交关闭请求（用户侧唯一入口）。
   *
   * 第二道门：只有真的在「确认中」才发请求（按钮禁用是第一道）。
   */
  async function submitShutdown() {
    if (restartSnapshot().phase !== 'shutdown-confirming') return
    dispatchRestart({ type: 'shutdown-submit' })
    await sendShutdownRequest()
  }

  /** 「重试」：从「关不掉」直接再发一次，不让用户重新勾一遍确认。 */
  async function retryShutdown() {
    if (restartSnapshot().phase !== 'shutdown-failed') return
    dispatchRestart({ type: 'shutdown-retry' })
    await sendShutdownRequest()
  }

  /**
   * 组件在本函数里创建。
   *
   * 这样模块初始化阶段**不碰任何 hooks**：`React.useState(...)` 在 IIFE 顶层求值会
   * 直接抛错，整个 bundle 加载失败（一次真实踩过的写法）。参数化之后组件依赖
   * `react` 而不是全局，也便于离线测试。
   */
  function components(react) {
    const useCallback = react.useCallback
    const useEffect = react.useEffect
    const useRef = react.useRef
    const useState = react.useState

    /**
     * 订阅模块级的重启状态。
     *
     * 设置页与浮层横幅是两个独立的 React 树，靠广播事件同步同一份状态；
     * 首次渲染直接读快照（挂载之前发生的变化也不会漏）。
     */
    const useRestartState = () => {
      const [state, setState] = useState(restartSnapshot())
      useEffect(() => {
        const onChange = (event) => setState(event?.detail ?? restartSnapshot())
        window.addEventListener(RESTART_CHANGED_EVENT, onChange)
        return () => window.removeEventListener(RESTART_CHANGED_EVENT, onChange)
      }, [])
      return state
    }

    /**
     * 原生 `Button` 或兜底按钮。
     *
     * 兜底是**直接调用**的函数（见 `FallbackButton`），所以它在元素树里就是一个真正的
     * `button` 节点——离线测试能断言到它，功能也不会因为拿不到原生原语而丢失。
     */
    const renderButton = (props) => {
      const { icon, children, ...rest } = props
      if (Button !== undefined) return react.createElement(Button, { ...rest, icon }, children)
      return FallbackButton({ ...rest, icon, children })
    }

    /** 主按钮上的刷新图标（原生或兜底；兜底永远存在，所以不会编造图标）。 */
    const restartIcon = () => react.createElement(IconRefreshOutlineRegular, { size: 16 })

    /** 键值网格（两列）：键 tertiary、值 primary，数字用 tabular-nums 对齐（见 STYLE_CSS）。 */
    const renderKeyValues = (pairs) => react.createElement(
      'div',
      { className: KV_CLASS },
      ...pairs.flatMap(([key, value], index) => [
        react.createElement('span', { className: KV_KEY_CLASS, key: `k${index}` }, key),
        react.createElement('span', { className: KV_VALUE_CLASS, key: `v${index}` }, value),
      ]),
    )

    /**
     * 设置页「热重启」。
     *
     * 自上而下：**运行状态 → 阻塞提示 → 主按钮 → 最近一次重启**。
     * 数据只来自 `GET /restart/status`；能不能重启、有没有阻塞项都由宿主判定，
     * 这里只把宿主给的答案画出来，**拿不到的字段一律不显示**（AGENTS 坑 ⑨）。
     */
    const RestartSection = () => {
      const state = useRestartState()
      const status = state.status
      const phase = state.phase
      const busy = isRestartBusy(phase)
      const canRestart = status?.canRestart !== false
      const unsupportedReason = typeof status?.unsupportedReason === 'string' && status.unsupportedReason !== ''
        ? status.unsupportedReason
        : null
      const t = translate

      useEffect(() => {
        // 打开设置页时刷新一次：既拿到运行状态，也能发现「模型刚发起的重启」（内部有节流）。
        void pollRestartStatus()
      }, [])

      const rows = []

      // ① 运行状态（版本 / 进程号 / 已运行 / 端口 / bootId 简写）
      const runtime = []
      if (typeof status?.version === 'string' && status.version !== '') {
        runtime.push([t('restart.field.version'), status.version])
      }
      if (Number.isInteger(status?.pid)) runtime.push([t('restart.field.pid'), String(status.pid)])
      const uptimeMs = elapsedSince(parseTime(status?.startedAt), Date.now())
      if (uptimeMs !== null) runtime.push([t('restart.field.uptime'), formatDuration(uptimeMs)])
      if (Number.isInteger(status?.port)) runtime.push([t('restart.field.port'), String(status.port)])
      if (typeof status?.bootId === 'string' && status.bootId !== '') {
        runtime.push([t('restart.field.bootId'), shortenBootId(status.bootId)])
      }
      rows.push(react.createElement(
        'div',
        { className: ROW_CLASS, key: 'runtime' },
        react.createElement(
          'div',
          { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, t('restart.statusTitle')),
          react.createElement('div', { className: ROW_DESC_CLASS }, t('restart.statusDesc')),
        ),
        runtime.length > 0
          ? renderKeyValues(runtime)
          : (status === null ? react.createElement('div', { className: HINT_CLASS }, t('restart.statusLoading')) : null),
      ))

      // ② 阻塞提示：有几个会话 / 后台任务在忙，列出标题与数量
      const blockerLines = describeRestartBlockers(status)
      if (blockerLines.length > 0) {
        rows.push(react.createElement(
          'div',
          { className: ROW_CLASS, key: 'blockers' },
          react.createElement(
            'div',
            { className: ROW_MAIN_CLASS },
            react.createElement('div', { className: ROW_TITLE_CLASS }, t('restart.blockersTitle')),
            react.createElement('div', { className: ROW_DESC_CLASS }, t('restart.blockersDesc')),
            ...blockerLines.map((line, index) => react.createElement(
              'div',
              { className: BLOCKER_CLASS, key: `blocker-${index}` },
              `· ${line}`,
            )),
          ),
        ))
      }

      // ③ 主按钮（危险态）：重启期间禁用并显示进度，不允许重复提交
      const shutdownActive = isShutdownActive(phase)
      const note = shutdownActive
        // 关闭流程占着界面时重启按钮是禁用的，这里说清为什么（否则是个没解释的灰按钮）。
        ? t('shutdown.busyHint')
        : busy
          ? `${describeRestartPhase(state)} · ${describeRestartWait(state)}`
          : phase === 'done'
            ? t('restart.doneNote')
            : phase === 'failed'
              ? t('restart.failedNote')
              : unsupportedReason ?? (canRestart ? t('restart.actionDesc') : t('restart.unsupported'))
      const actions = []
      if (phase === 'failed') {
        // 超时失败的人工入口（横幅在设置面板后面看不见，这里再给一个）。
        actions.push(renderButton({
          key: 'refresh',
          variant: 'outline',
          size: 'sm',
          onClick: refreshPage,
          children: t('restart.refresh'),
        }))
      }
      actions.push(renderButton({
        key: 'restart',
        variant: 'primary',
        className: DANGER_CLASS,
        // 与关闭流程互斥：任一流程占着界面时，另一个按钮禁用（第二道门在态机里）。
        disabled: busy || shutdownActive || !canRestart,
        onClick: requestRestartDialog,
        icon: restartIcon(),
        children: busy ? t('restart.actionBusy') : t('restart.action'),
      }))
      rows.push(react.createElement(
        'div',
        { className: ROW_CLASS, key: 'action' },
        react.createElement(
          'div',
          { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, t('restart.action')),
          react.createElement('div', { className: ROW_DESC_CLASS }, note),
          state.error !== null
            ? react.createElement('div', { className: ERROR_CLASS }, describeError(state.error))
            : null,
        ),
        react.createElement('div', { className: ACTIONS_CLASS }, ...actions),
      ))

      // ③′ 关闭实例（危险态）：整个 DSH 进程的收尾入口，就在「重启 DSH」下面一行，
      //     与它同结构同度量（ROW_CLASS 自带同一条分隔线）。
      const shutdownBusy = isShutdownBusy(phase)
      /**
       * 关闭请求已经提交、还没落定：只有这段时间按钮显示进度。
       *
       * `closed` 也在 `SHUTDOWN_BUSY_PHASES` 里（那里说的是「不能再提交」），但落定之后
       * 按钮不该继续说「正在关闭…」——横幅已经在说「实例已关闭」了。
       */
      const shutdownInFlight = phase === 'shutdown-requested' || phase === 'closing'
      const canShutdown = status?.canShutdown !== false
      // 宿主对「关不掉」只给布尔 `canShutdown`，没有关闭专用的原因字段。原因就用
      // `unsupportedReason`：`canShutdown === false` 只有一个来源——拿不到 `appExit`，
      // 而重启预检的第一条判据就是它，所以那句话说的正是这里缺的那个能力。
      const shutdownReason = typeof status?.unsupportedReason === 'string' && status.unsupportedReason !== ''
        ? status.unsupportedReason
        : null
      const shutdownNote = isShutdownPhase(phase)
        ? describeShutdownPhase(state)
        : canShutdown
          ? t('shutdown.actionDesc')
          : shutdownReason ?? t('shutdown.unsupported')
      rows.push(react.createElement(
        'div',
        { className: ROW_CLASS, key: 'shutdown' },
        react.createElement(
          'div',
          { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, t('shutdown.title')),
          react.createElement('div', { className: ROW_DESC_CLASS }, shutdownNote),
          isShutdownPhase(phase) && state.shutdownError !== null
            ? react.createElement('div', { className: ERROR_CLASS }, describeShutdownError(state.shutdownError))
            : null,
        ),
        react.createElement(
          'div',
          { className: ACTIONS_CLASS },
          renderButton({
            key: 'shutdown',
            variant: 'primary',
            className: DANGER_CLASS,
            // 与重启流程互斥；`canShutdown === false` 是宿主说了算（读不到时不预先禁用）。
            disabled: shutdownBusy || isRestartActive(phase) || !canShutdown,
            onClick: requestShutdownDialog,
            children: shutdownInFlight ? t('shutdown.actionBusy') : t('shutdown.action'),
          }),
        ),
      ))

      // ④ 最近一次重启：时间、来源、原因、耗时、续作结果
      const last = status?.last !== null && typeof status?.last === 'object' ? status.last : null
      const lastPairs = []
      if (last !== null) {
        const finishedAt = formatTime(last.finishedAt)
        if (finishedAt !== null) lastPairs.push([t('restart.lastTime'), finishedAt])
        const source = describeRestartSource(last.source)
        if (source !== null) lastPairs.push([t('restart.lastSource'), source])
        if (typeof last.reason === 'string' && last.reason !== '') {
          lastPairs.push([t('restart.lastReason'), last.reason])
        }
        const duration = formatDuration(typeof last.durationMs === 'number' ? last.durationMs : null)
        if (duration !== null) lastPairs.push([t('restart.lastDuration'), duration])
        // 成败只在宿主明确给了布尔值时才说：拿不到就整行不显示，不默认成「成功」（AGENTS 坑 ⑨）。
        if (typeof last.ok === 'boolean') {
          lastPairs.push([t('restart.lastResult'), last.ok ? t('restart.lastOk') : t('restart.lastFailed')])
        }
        const resume = describeRestartResume(last.resume)
        if (resume !== null) lastPairs.push([t('restart.lastResume'), resume])
        if (last.ok === false && typeof last.error === 'string' && last.error !== '') {
          lastPairs.push([t('restart.lastError'), last.error])
        }
        if (typeof last.logFile === 'string' && last.logFile !== '') {
          lastPairs.push([t('restart.lastLogFile'), last.logFile])
        }
      }
      rows.push(react.createElement(
        'div',
        { className: ROW_CLASS, key: 'last' },
        react.createElement(
          'div',
          { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, t('restart.lastTitle')),
          lastPairs.length === 0 ? react.createElement('div', { className: ROW_DESC_CLASS }, t('restart.lastEmpty')) : null,
        ),
        lastPairs.length > 0 ? renderKeyValues(lastPairs) : null,
      ))

      return react.createElement(
        'div',
        { className: SECTION_CLASS },
        react.createElement('h2', { className: HEADING_CLASS }, t('restart.title')),
        react.createElement('p', { className: INTRO_CLASS }, t('restart.intro')),
        ...rows,
      )
    }

    /** 已结束的 assistant 回复旁的删除按钮（运行中禁用，host 端也会再拦一次）。 */
    const TurnDeleteAction = (props) => {
      const t = props.t ?? translate
      const running = props.useSession?.((state) => state?.running) === true
      const { messageId, sessionId } = props
      const onClick = useCallback(() => {
        if (running || messageId === undefined || sessionId === undefined) return
        requestDelete({ kind: 'turn', sessionId, assistantMessageId: String(messageId) })
      }, [running, messageId, sessionId])
      const label = running ? t('button.deleteTurnBusy') : t('button.deleteTurn')
      // 与同一操作条里的「复制 / 分叉」同款：28×28 图标按钮 + 底部气泡提示（不用浏览器自带的 title）。
      const buttonProps = {
        type: 'button',
        className: ACTION_CLASS,
        'aria-label': label,
        'aria-disabled': running ? 'true' : undefined,
        'data-unavailable': running ? 'true' : undefined,
        onClick: running ? undefined : onClick,
      }
      const icon = react.createElement(IconTrashOutlineRegular, {})
      // 气泡提示拿不到时退回浏览器自带的 title。
      if (Tooltip === undefined) return react.createElement('button', { ...buttonProps, title: label }, icon)
      return react.createElement(Tooltip, { label, side: 'bottom' }, react.createElement('button', buttonProps, icon))
    }

    /**
     * 已删除轮次的隐藏标记。
     *
     * 删除的是「模型可见面」，而界面渲染的是 append-only 日志，所以那一轮在界面上
     * 仍然会画出来。这里用一个隐藏节点把整轮的行藏掉，让界面和模型看到的一致。
     */
    const DeletedTurnMarker = (props) => {
      const turn = props.turn?.turn
      const sessionId = props.sessionId
      const ref = useRef(null)

      useEffect(() => {
        if (turn === undefined || sessionId === undefined || ref.current === null) return undefined
        let cancelled = false
        let restore = () => {}
        let observer
        /** 跨多次同步复用：已经藏起来的行，避免反复播放淡出。 */
        const hiddenRows = new Set()
        /** 这一轮当前是否处于「已删」状态。 */
        let deleted = false
        /** 已经播过淡出的行，不再重复播放。 */
        let animated = false
        /**
         * 读取序号：每发起一次读取（挂载时的首次读取、每次广播触发的重读）就加一，
         * 只有**最近发起**的那一次的结果才允许落到状态上。
         *
         * ⚠️ 不这样做的话，请求返回的顺序一旦与发起的顺序颠倒，较早发起、较晚到达的旧快照
         * 会把 `deleted` 拨回「没删」，刚藏好的行随即被恢复（连着删两轮、或进会话时的首次读取
         * 还没回来就删了一轮时都会发生）。
         */
        let latestLoad = 0

        /**
         * 按最新结果同步一次。
         *
         * `animate` 只在「从没删到删除」的那一次为真；后续同步（例如 MutationObserver
         * 因为新内容插入而触发）不重播动画，否则每次渲染都会闪一次。
         */
        const sync = (animate) => {
          if (cancelled || ref.current === null) return
          restore = syncTurnRows(ref.current, turn, { deleted, animate, hidden: hiddenRows }).restoreAll
          if (deleted) animated = true
          // 只要处于「已删」就要盯着列表：后续重新渲染 / 滚动出来的行同样得藏。
          // ⚠️ 早期只在「页面加载时就已删」那条路径上装观察器，于是「刚删掉」的那一轮
          // 一旦被重新渲染就又露出来了。
          if (deleted) watchRows()
          else unwatchRows()
        }

        const watchRows = () => {
          if (observer !== undefined || cancelled || ref.current === null) return
          if (typeof MutationObserver !== 'function') return
          const list = ref.current.closest?.('[data-chat-flow]') ?? globalThis.document?.body
          if (list === undefined || list === null) return
          observer = new MutationObserver(() => sync(false))
          observer.observe(list, { childList: true, subtree: true })
        }

        const unwatchRows = () => {
          observer?.disconnect()
          observer = undefined
        }

        // 删除成功后弹窗会广播这个事件；标记靠它才知道要重新判断。
        const onTurnsChanged = (event) => {
          if (event?.detail?.sessionId !== undefined && event.detail.sessionId !== sessionId) return
          // 同一次广播会送到这个会话的**每一个**标记。只让第一个收到的让缓存失效，
          // 其余复用它刚发起的那次请求——否则每个标记都清掉前一个刚填好的缓存，
          // N 轮对话一次删除就是 N 次 GET /turns。
          invalidateOnce(event, sessionId)
          resync()
        }
        window.addEventListener(TURNS_CHANGED_EVENT, onTurnsChanged)

        const resync = async () => {
          if (cancelled) return
          latestLoad += 1
          const load = latestLoad
          const turns = await loadDeletedTurns(sessionId)
          if (cancelled || load !== latestLoad || ref.current === null) return
          // 读取失败：维持现状（已藏的继续藏着、没藏的不动），等下一次广播重试。
          if (turns === null) return
          const nextDeleted = turns.includes(turn)
          // 只有「本来没删、现在删了」才播动画。
          const shouldAnimate = nextDeleted && !deleted && !animated
          deleted = nextDeleted
          sync(shouldAnimate)
        }

        const conceal = async () => {
          latestLoad += 1
          const load = latestLoad
          const turns = await loadDeletedTurns(sessionId)
          if (cancelled || load !== latestLoad || ref.current === null) return
          // 首次读取失败：当作还没有已删信息，什么都不隐藏。
          if (turns === null) return
          deleted = turns.includes(turn)
          if (!deleted) return
          // 页面加载时就已经是删除状态：直接隐藏，不播动画（否则每次进会话都在动）。
          sync(false)
        }
        conceal()

        return () => {
          cancelled = true
          window.removeEventListener(TURNS_CHANGED_EVENT, onTurnsChanged)
          unwatchRows()
          restore()
        }
      }, [turn, sessionId])

      if (turn === undefined) return null
      return react.createElement('span', {
        ref,
        'data-besket-deleted-turn': String(turn),
        hidden: true,
      })
    }

    /**
     * `shell.overlay` 里**唯一**的弹窗宿主。
     *
     * 三类确认（删除 / 重启 / 关闭）走同一个事件模式、同一个宿主：按钮只派发 `…:request-*`，
     * 这里统一监听并渲染，所以永远不会出现两个弹窗同时响应，也没有第二个 overlay 槽位注册。
     * 重启与关闭期间的**非阻塞横幅**也挂在同一条注册上——它在设置面板关着时也得看得见。
     */
    const OverlayDialogs = (props) => {
      const t = props.t ?? translate
      const [target, setTarget] = useState(null)
      const [acknowledged, setAcknowledged] = useState(false)
      const [busy, setBusy] = useState(false)
      const [resolving, setResolving] = useState(false)
      const [error, setError] = useState(null)
      const [restartAcknowledged, setRestartAcknowledged] = useState(false)
      const [shutdownAcknowledged, setShutdownAcknowledged] = useState(false)
      /**
       * `closed` 的信息型模态被「知道了」收掉了吗。
       *
       * ⚠️ 只收**模态**，不改阶段：横幅（以及设置页那一行）继续说明「实例已关闭，可以关掉
       * 这个页面」。收掉不丢信息，是这个状态唯一的用途。
       */
      const [shutdownInfoDismissed, setShutdownInfoDismissed] = useState(false)
      const restart = useRestartState()
      const status = restart.status

      useEffect(() => {
        const onRequest = (event) => {
          setAcknowledged(false)
          setError(null)
          setBusy(false)
          setResolving(false)
          setTarget(event.detail ?? null)
        }
        const onRestartRequest = () => {
          // 勾选状态每次重新问（与删除弹窗同一个约定）；被拒后阶段仍然停在 confirming，
          // 所以原因看得见、勾选也不用重来。
          setRestartAcknowledged(false)
          dispatchRestart({ type: 'confirm' })
        }
        const onShutdownRequest = () => {
          // 同上：每次重新问一遍勾选；被拒或「关不掉」之后阶段还在关闭流程里，原因看得见。
          setShutdownAcknowledged(false)
          // 新的一次关闭：上一轮收掉的「知道了」不能在这一次里继续生效。
          setShutdownInfoDismissed(false)
          dispatchRestart({ type: 'shutdown-confirm' })
        }
        window.addEventListener(REQUEST_EVENT, onRequest)
        window.addEventListener(RESTART_REQUEST_EVENT, onRestartRequest)
        window.addEventListener(SHUTDOWN_REQUEST_EVENT, onShutdownRequest)
        // 播种一次状态：模型发起的重启不需要用户先打开设置页就能被横幅看见。
        // 重启组件被关掉时不做这件事——那条路由根本不存在，拉它只是白跑。
        if (isFeatureAvailable('restart') && !restartStatusSeeded) {
          restartStatusSeeded = true
          void pollRestartStatus({ force: true })
        }
        return () => {
          window.removeEventListener(REQUEST_EVENT, onRequest)
          window.removeEventListener(RESTART_REQUEST_EVENT, onRestartRequest)
          window.removeEventListener(SHUTDOWN_REQUEST_EVENT, onShutdownRequest)
        }
      }, [])

      const close = useCallback(() => {
        if (busy) return
        setTarget(null)
        setError(null)
      }, [busy])

      const confirm = useCallback(async () => {
        if (target === null || busy) return
        setBusy(true)
        setError(null)
        try {
          if (target.kind === 'session') {
            // ⚠️ 让开主视图要用的东西必须在**删除请求之前**全部算出来——删除会把它们全都改掉：
            //   · 主视图对它的引用会随列表更新一起放开（`mainView` 计数归零）→「删的是当前会话」漏判；
            //   · 它会被从工作区记账里摘掉 → 「它属于哪个工作区」「同工作区还有谁」当场就查不到了，
            //     于是新开一个「未分组」的空会话（真机踩过的第二种形态）。
            const switchPlan = planSwitchAway(target.sessionId)
            setResolving(true)
            await deleteSession(target)
            setResolving(false)
            switchAwayFromDeletedSession(switchPlan)
            refreshSessionList()
          } else {
            await callHost(API.turnDelete, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                sessionId: target.sessionId,
                assistantMessageId: target.assistantMessageId,
              }),
            })
            announceTurnsChanged(target.sessionId)
          }
          setTarget(null)
        } catch (failure) {
          // 轮次删除失败也可能已经改变了模型可见面（例如墓碑已追加、只是没落盘），
          // 让标记按服务端的真实答案重新判断一次，界面与模型才一致。
          if (target.kind !== 'session') announceTurnsChanged(target.sessionId)
          // 会话删除报「目标已经不存在了」时，**侧栏那一行才是过时的那个**：磁盘目录早没了，
          // 列表没跟上而已。这时候更要刷新一次——否则用户每点一次都只看到同一句失败，
          // 行却一直挂在那里（真机踩过：一个早已删掉的会话在「未分组」里赖着不走）。
          if (target.kind === 'session' && failure?.code === 'TARGET_NOT_FOUND') refreshSessionList()
          setError(describeError(failure))
        } finally {
          setBusy(false)
          setResolving(false)
        }
      }, [target, busy])

      /** 删除确认；确认前必须显式勾选。 */
      const renderDeleteConfirm = () => {
        if (target === null) return null
        const isSession = target.kind === 'session'
        const lines = [describeTarget(target, t)]
        lines.push(isSession ? t('dialog.sessionBody') : t('dialog.turnBody'))
        if (resolving) lines.push(t('dialog.resolving'))
        if (error !== null) lines.push(`⚠ ${error}`)

        return react.createElement(RiskConfirmation, {
          open: true,
          title: isSession ? t('dialog.sessionTitle') : t('dialog.turnTitle'),
          description: lines.join('\n\n'),
          acknowledgeLabel: isSession ? t('dialog.ackSession') : t('dialog.ackTurn'),
          cancelLabel: t('dialog.cancel'),
          closeLabel: t('dialog.close'),
          confirmLabel: busy ? t('dialog.working') : t('dialog.confirm'),
          acknowledged,
          disabled: busy,
          onAcknowledgedChange: setAcknowledged,
          onCancel: close,
          onConfirm: confirm,
        })
      }

      /**
       * 重启确认。
       *
       * `requested` 阶段弹窗**不关**：POST 还在飞，按钮要显示进度并保持禁用
       * （不允许重复提交）。被拒时阶段退回 `confirming`，宿主给的原因就显示在这里。
       */
      const renderRestartConfirm = () => {
        const submitting = restart.phase === 'requested'
        if (restart.phase !== 'confirming' && !submitting) return null
        const lines = [t('restart.dialog.body')]
        const blockers = restartBlockerSummary(status, t)
        if (blockers !== null) lines.push(blockers)
        if (restart.error !== null) lines.push(`⚠ ${describeError(restart.error)}`)
        return react.createElement(RiskConfirmation, {
          open: true,
          title: t('restart.dialog.title'),
          description: lines.join('\n\n'),
          acknowledgeLabel: t('restart.dialog.ack'),
          cancelLabel: t('dialog.cancel'),
          closeLabel: t('dialog.close'),
          confirmLabel: submitting ? t('restart.dialog.working') : t('restart.dialog.confirm'),
          acknowledged: restartAcknowledged,
          disabled: submitting,
          onAcknowledgedChange: setRestartAcknowledged,
          // 提交中不允许取消（态机里也拦一次，两道门）。
          onCancel: () => { dispatchRestart({ type: 'cancel' }) },
          onConfirm: () => { void submitRestart() },
        })
      }

      /**
       * 重启进度横幅（非阻塞）。
       *
       * 重启期间与**超时失败后**显示；`bootId` 一变（`done`）立刻收起——这是计划 2.3 要求的
       * 「不打断用户正在看的内容」，所以这里**不**做整页刷新（SPIKE S4）。
       */
      const renderRestartBanner = () => {
        const failed = restart.phase === 'failed'
        if (!failed && !isRestartWatching(restart.phase)) return null
        const detail = failed
          ? t('restart.banner.failedDetail')
          : `${describeRestartPhase(restart, t)} · ${describeRestartWait(restart, t)}`
        const children = [
          react.createElement('span', { className: BANNER_TITLE_CLASS, key: 'title' },
            failed ? t('restart.banner.failedTitle') : t('restart.banner.title')),
          react.createElement('span', { className: BANNER_DETAIL_CLASS, key: 'detail' }, detail),
        ]
        if (failed) {
          // 拿得到日志文件名就显示它，拿不到就说日志目录——不编一个文件名出来（AGENTS 坑 ⑨）。
          const logFile = typeof status?.last?.logFile === 'string' && status.last.logFile !== ''
            ? status.last.logFile
            : null
          children.push(react.createElement('span', { className: ERROR_CLASS, key: 'hint' },
            logFile === null ? t('restart.banner.logHint') : `${t('restart.lastLogFile')}：${logFile}`))
          children.push(renderButton({
            key: 'refresh',
            variant: 'outline',
            size: 'sm',
            onClick: refreshPage,
            children: t('restart.refresh'),
          }))
          children.push(renderButton({
            key: 'dismiss',
            variant: 'ghost',
            size: 'sm',
            onClick: () => { dispatchRestart({ type: 'dismiss' }) },
            children: t('dialog.close'),
          }))
        }
        return react.createElement(
          'div',
          { className: BANNER_CLASS, role: 'status', 'aria-live': 'polite' },
          react.createElement('div', { className: BANNER_CARD_CLASS }, ...children),
        )
      }

      /**
       * 关闭流程的弹窗（同一个宿主、同一份状态）。按「这一刻还需要用户做决定吗」分两种呈现：
       *
       *  · **确认型**（`shutdown-confirming` / `shutdown-failed`）：要勾选、要决定重试，
       *    用原生 `RiskConfirmation`（勾选之前确认不可用）；
       *  · **信息型**（`shutdown-requested` / `closing` / `closed`）：请求已经交出去，
       *    没有任何可做的决定，用原生 `Modal`（`headless`，portal 到 body）**只说话、不给按钮**。
       *
       * ⚠️ 这段注释记的是一次真机事故：早先这三个阶段共用 `RiskConfirmation`，于是 202 一到
       * （阶段切到 `closing`）弹窗**退回普通确认框的样子**——勾选框还在、「关闭 DSH」又变得可点，
       * 而真正说明「正在关闭」的文案只出现在被这个模态挡住的设置页与横幅里。用户看到的就成了
       * 「点了没反应、然后页面死了」，连一张「正在关闭」的截图都截不到。
       * 这个模态是 portal 到 body 的，是整个页面上**唯一一定盖得住设置面板**的表面，
       * 所以它必须自己把状态说清楚。
       */
      const renderShutdownConfirm = (phase) => {
        if (phase === 'shutdown-failed') {
          const failedLines = [t('shutdown.dialog.failedBody')]
          if (restart.shutdownError !== null) failedLines.push(`⚠ ${describeShutdownError(restart.shutdownError)}`)
          return react.createElement(RiskConfirmation, {
            open: true,
            title: t('shutdown.dialog.failedTitle'),
            description: failedLines.join('\n\n'),
            acknowledgeLabel: t('shutdown.dialog.ack'),
            cancelLabel: t('shutdown.dialog.close'),
            closeLabel: t('shutdown.dialog.close'),
            confirmLabel: t('shutdown.dialog.retry'),
            // 失败之前用户已经勾过一次；这里保持那次勾选，「重试」立刻可点。
            acknowledged: shutdownAcknowledged,
            onAcknowledgedChange: setShutdownAcknowledged,
            onCancel: () => { dispatchRestart({ type: 'shutdown-dismiss' }) },
            onConfirm: () => { void retryShutdown() },
          })
        }

        const lines = [t('shutdown.dialog.body')]
        const blockers = shutdownBlockerSummary(status, t)
        if (blockers !== null) lines.push(blockers)
        if (restart.shutdownError !== null) lines.push(`⚠ ${describeShutdownError(restart.shutdownError)}`)
        return react.createElement(RiskConfirmation, {
          open: true,
          title: t('shutdown.dialog.title'),
          description: lines.join('\n\n'),
          acknowledgeLabel: t('shutdown.dialog.ack'),
          cancelLabel: t('dialog.cancel'),
          closeLabel: t('dialog.close'),
          confirmLabel: t('shutdown.dialog.confirm'),
          acknowledged: shutdownAcknowledged,
          // 确认阶段本来就不在提交中（提交中已经换成信息型模态了），这里显式写明，
          // 免得以后有人把 `submitting` 又接回这个分支。
          disabled: false,
          onAcknowledgedChange: setShutdownAcknowledged,
          onCancel: () => { dispatchRestart({ type: 'shutdown-cancel' }) },
          onConfirm: () => { void submitShutdown() },
        })
      }

      /**
       * 信息型模态：请求已经交出去，界面上**没有可做的决定**。
       *
       * 因此一个按钮都不给（`closing` 里连遮罩点击与 Esc 都不收掉它）：这个模态存在的理由
       * 就是「它是唯一盖得住设置面板的反馈」，任何看起来能点、实际什么也不会发生的控件
       * 都会把用户带回「点了没反应」的观感里。
       *
       * 阶段文案直接复用 `describeShutdownPhase`（不另写一套词）；`closed` 用横幅那两句
       * 已有的文案，并允许一个真实的「知道了」把模态收掉——收掉之后横幅还在页面上。
       *
       * @param {string} phase `shutdown-requested` / `closing` / `closed`。
       * @returns {object|null} 元素树；`closed` 已被收掉时返回 null。
       */
      const renderShutdownInfo = (phase) => {
        const closed = phase === 'closed'
        if (closed && shutdownInfoDismissed) return null
        const title = closed ? t('shutdown.banner.closedTitle') : describeShutdownPhase(restart, t)
        const lines = closed
          ? [t('shutdown.banner.closedDetail'), t('shutdown.banner.closedHint')]
          : [phase === 'closing' ? t('shutdown.info.closingBody') : t('shutdown.info.requestedBody')]
        const content = react.createElement(
          'div',
          { className: INFO_CONTENT_CLASS, key: 'content' },
          react.createElement(
            'div',
            { className: INFO_HEAD_CLASS },
            react.createElement('h2', { className: INFO_TITLE_CLASS }, title),
          ),
          react.createElement(
            'div',
            { className: INFO_BODY_CLASS },
            ...lines.map((line, index) => react.createElement('p', { key: index, style: { margin: 0 } }, line)),
          ),
        )
        const footer = closed
          ? react.createElement(
            'div',
            { className: INFO_FOOTER_CLASS, key: 'footer' },
            renderButton({
              key: 'acknowledge',
              variant: 'outline',
              onClick: () => setShutdownInfoDismissed(true),
              children: t('shutdown.info.dismiss'),
            }),
          )
          : null
        // `closed` 的「知道了」与 `onClose` 是同一件事（遮罩点击 / Esc 也走它）；
        // 其余阶段给一个空函数：`Modal` 要求 `onClose` 必须是函数，而这里确实不该被收掉。
        const dismiss = closed ? () => setShutdownInfoDismissed(true) : () => {}
        return react.createElement(
          Modal ?? FallbackInfoModal,
          {
            open: true,
            key: 'shutdown-info',
            onClose: dismiss,
            // headless 下 title 只当无障碍名（模态里那个 h2 才是可见标题）；closeLabel 同理由
            // 于没有关闭按钮而只作为备用标签。
            title,
            closeLabel: t('shutdown.info.dismiss'),
            headless: true,
          },
          content,
          footer,
        )
      }

      /**
       * 关闭流程该画哪个弹窗（唯一定义「哪几个阶段画哪种」的地方）。
       *
       * `submitting` = **任何在飞的关闭阶段**（`shutdown-requested` 与 `closing`）：
       * 一旦请求交出去就不再给可点的确认 / 取消，避免真机上那种「看着能点、其实无效」的假象。
       */
      const renderShutdownDialog = () => {
        const phase = restart.phase
        if (!isShutdownPhase(phase)) return null
        const submitting = phase === 'shutdown-requested' || phase === 'closing'
        return submitting || phase === 'closed'
          ? renderShutdownInfo(phase)
          : renderShutdownConfirm(phase)
      }

      /**
       * 关闭进度横幅（非阻塞）。
       *
       * 202 之后页面就不再指望服务端，所以这里**什么都不做**，只如实说清现在到哪一步了：
       * 不自动刷新页面，也不调 `window.close()`（浏览器多半不允许，而且那会替用户决定
       * 「谁来关这个页面」）。到 `closed` 只给一句提示。
       */
      const renderShutdownBanner = () => {
        const phase = restart.phase
        if (phase !== 'closing' && phase !== 'closed') return null
        const closed = phase === 'closed'
        const children = [
          react.createElement('span', { className: BANNER_TITLE_CLASS, key: 'title' },
            closed ? t('shutdown.banner.closedTitle') : t('shutdown.banner.title')),
          react.createElement('span', { className: BANNER_DETAIL_CLASS, key: 'detail' },
            closed ? t('shutdown.banner.closedDetail') : t('shutdown.banner.detail')),
        ]
        if (closed) {
          children.push(react.createElement('span', { className: HINT_CLASS, key: 'hint' },
            t('shutdown.banner.closedHint')))
        }
        return react.createElement(
          'div',
          { className: BANNER_CLASS, role: 'status', 'aria-live': 'polite' },
          react.createElement('div', { className: BANNER_CARD_CLASS }, ...children),
        )
      }

      // 组件级开关：重启那一套（横幅 + 重启/关闭确认）只在「重启组件」可用时渲染；删除确认只在
      // 会话或轮次组件至少有一个可用时渲染。槽位层面已经按同一个判据注册过（见 registerSlots），
      // 这里是同一判据的第二道：事件被人用别的方式派发时也不会冒出点不通的界面。
      const restartAvailable = isFeatureAvailable('restart')
      const deleteAvailable = isFeatureAvailable('session') || isFeatureAvailable('turn')
      const banner = restartAvailable ? renderRestartBanner() : null
      const shutdownBanner = restartAvailable ? renderShutdownBanner() : null
      const restartConfirm = restartAvailable ? renderRestartConfirm() : null
      const shutdownDialog = restartAvailable ? renderShutdownDialog() : null
      const deleteConfirm = deleteAvailable ? renderDeleteConfirm() : null
      // 什么都没有时返回 null：槽位在「没事发生」时不该往页面上放节点。
      if (banner === null && shutdownBanner === null && restartConfirm === null
        && shutdownDialog === null && deleteConfirm === null) return null
      return react.createElement(
        react.Fragment,
        null,
        banner,
        shutdownBanner,
        restartConfirm,
        shutdownDialog,
        deleteConfirm,
      )
    }

    /**
     * 一轮回复下方的「这一轮花了多少钱」。
     *
     * 用量来自 Chat 发布在 `turn-tail` 上的精确统计（`deriveTurnTokenUsage`，含路由），
     * 这里只按价目表折算——拿不到用量就不显示，不猜数字。
     */
    const TurnCost = (props) => {
      const turn = props.turn
      // 设置直接读模块级快照（不在 state 里缓存一份）：假渲染与真实渲染都拿得到最新值；
      // 下面那个版本号只负责在设置变化时把真实 React 叫起来重渲染。
      const [, setPrefsVersion] = useState(0)
      const [tail, setTail] = useState(() => readTurnTail(turn))

      useEffect(() => {
        const onPrefs = () => setPrefsVersion((version) => version + 1)
        window.addEventListener(OBSERVE_PREFS_EVENT, onPrefs)
        return () => window.removeEventListener(OBSERVE_PREFS_EVENT, onPrefs)
      }, [])

      useEffect(() => {
        const source = readTurnTailSource(turn)
        if (source === undefined) return undefined
        // 先读一次当前值：挂载之前可能已经发布过，只靠订阅会漏掉这一次。
        setTail(source.getSnapshot())
        return typeof source.subscribe === 'function'
          ? source.subscribe(() => setTail(source.getSnapshot()))
          : undefined
      }, [turn])

      if (getObservePrefs().cost !== true) return null
      const result = computeTurnCost(tail?.tokenUsage)
      if (result === null) return null
      const detail = describeTurnCost(result)
      return react.createElement('span', {
        className: COST_CLASS,
        'data-besket-turn-cost': result.known ? 'known' : 'unknown',
        title: detail,
        'aria-label': detail,
      }, result.known ? formatCost(result.cost, result.currency) : translate('cost.unknownShort'))
    }

    /**
     * 设置页「任务完成提醒」：只在 notify 那一行可用时注册。
     *
     * 只放铃声相关的控件；花费开关与价目表在另一节（cost 行）——两个功能是两个独立开关，
     * 设置页也分开，关掉其中一行时另一行的设置照常可用。
     */
    const NotifySection = () => {
      const t = translate
      const [prefs, setPrefs] = useState(() => getObservePrefs())
      const [permission, setPermission] = useState(() => notificationPermission())
      // 「测试通知」点完之后的结果：null = 还没点过。没反馈是之前最大的问题——
      // 点了没反应时，用户分不清是按钮禁用、权限没给，还是系统把横幅吞了。
      const [testResult, setTestResult] = useState(null)

      useEffect(() => {
        const onPrefs = () => setPrefs(getObservePrefs())
        window.addEventListener(OBSERVE_PREFS_EVENT, onPrefs)
        return () => window.removeEventListener(OBSERVE_PREFS_EVENT, onPrefs)
      }, [])

      // 用户可能在页面外（浏览器地址栏 / 站点设置）授权：页面重新获得焦点时同步一次权限状态，
      // 否则这一行会一直停在挂载时读到的「尚未授权」。
      useEffect(() => {
        const sync = () => setPermission(notificationPermission())
        window.addEventListener('focus', sync)
        window.addEventListener('visibilitychange', sync)
        return () => {
          window.removeEventListener('focus', sync)
          window.removeEventListener('visibilitychange', sync)
        }
      }, [])

      const update = (patch) => setPrefs(saveObservePrefs(patch))
      const preview = () => playCompletionChime(prefs.sound === 'none' ? 'chime' : prefs.sound, prefs.volume)

      // 权限请求只能发生在用户手势里：拨开开关 / 点「测试通知」时申请，完成边沿只读现状。
      // 与原生 `Switch` 同一套语义：参数是**新值**，不是 DOM 事件。
      const toggleSystemNotify = (next) => {
        if (next !== true) {
          update({ systemNotify: false })
          return
        }
        void requestNotificationPermission().then((result) => {
          setPermission(result)
          update({ systemNotify: result === 'granted' })
        })
      }
      const testSystemNotify = () => {
        // 点击的瞬间就给反馈：授权框可能很久才回来，不能让人以为没点上。
        setTestResult('requesting')
        void requestNotificationPermission().then((result) => {
          setPermission(result)
          if (result !== 'granted') {
            setTestResult(result === 'unsupported' ? 'unsupported' : 'denied')
            return
          }
          // 与真实完成同一条路径：先响铃、再弹通知，确认两个声音不会叠在一起。
          playCompletionChime(prefs.sound === 'none' ? 'chime' : prefs.sound, prefs.volume)
          // 每次用一个唯一的会话 id：通知的 tag 由它派生，同一条测试连点两次也都会重新弹，
          // 不会被浏览器当成「同一会话的替换」而静默吞掉。
          scheduleCompletionNotification(`preview-${Date.now()}`, {}, (sent) => {
            setTestResult(sent ? 'sent' : 'failed')
            if (sent) update({ systemNotify: true })
          })
        })
      }
      const permissionText = permission === 'unsupported'
        ? t('notify.system.unsupported')
        : permission === 'denied'
          ? t('notify.system.denied')
          : permission === 'granted'
            ? t('notify.system.granted')
            : t('notify.system.default')
      const testResultText = testResult === 'requesting'
        ? t('notify.system.testRequesting')
        : testResult === 'sent'
          ? t('notify.system.testSent')
          : testResult === 'failed'
            ? t('notify.system.testFailed')
            : testResult === 'denied'
              ? t('notify.system.testDenied')
              : testResult === 'unsupported'
                ? t('notify.system.unsupported')
                : ''
      const testResultClass = testResult === 'sent' || testResult === 'requesting' ? HINT_CLASS : ERROR_CLASS

      const row = (key, title, description, control) => react.createElement('div', { className: ROW_CLASS, key },
        react.createElement('div', { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, title),
          react.createElement('div', { className: ROW_DESC_CLASS }, description)),
        control)

      const soundOptions = OBSERVE_SOUNDS.map((sound) => react.createElement(
        'option',
        { value: sound, key: sound },
        t('notify.sound.' + sound),
      ))

      const rows = [
        row('chime', t('notify.chime.title'), t('notify.chime.desc'),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            react.createElement(Switch, {
              checked: prefs.chime === true,
              label: t('notify.chime.title'),
              onChange: (next) => update({ chime: next === true }),
            }))),
        row('sound', t('notify.sound.title'), t('notify.sound.desc'),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            react.createElement('select', {
              className: OBSERVE_SELECT_CLASS,
              value: prefs.sound,
              disabled: prefs.chime !== true,
              onChange: (event) => update({ sound: event?.target?.value }),
            }, ...soundOptions),
            renderButton({
              key: 'preview',
              variant: 'outline',
              size: 'sm',
              disabled: prefs.chime !== true,
              onClick: preview,
              children: t('notify.preview'),
            }))),
        row('volume', t('notify.volume.title'), t('notify.volume.desc'),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            react.createElement('input', {
              className: OBSERVE_RANGE_CLASS,
              type: 'range',
              min: 0,
              max: 100,
              step: 5,
              value: String(Math.round(prefs.volume * 100)),
              disabled: prefs.chime !== true,
              // 已填充段的比例只能由行内自定义属性给：伪元素（轨道）读不到 value。
              style: { [RANGE_FILL_VAR]: Math.round(prefs.volume * 100) + '%' },
              onChange: (event) => update({ volume: Number(event?.target?.value) / 100 }),
            }),
            react.createElement('span', { className: OBSERVE_VALUE_CLASS },
              String(Math.round(prefs.volume * 100)) + '%'))),
        row('scope', t('notify.scope.title'), t('notify.scope.desc'),
          react.createElement('select', {
            className: OBSERVE_SELECT_CLASS,
            value: prefs.scope,
            onChange: (event) => update({ scope: event?.target?.value === 'current' ? 'current' : 'all' }),
          },
            react.createElement('option', { value: 'all' }, t('notify.scope.all')),
            react.createElement('option', { value: 'current' }, t('notify.scope.current')))),
        row('system', t('notify.system.title'), t('notify.system.desc'),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            // 权限状态是**辅助文案**，与开关分开：它不包在 label 里，也不跟着开关走。
            react.createElement(Switch, {
              checked: prefs.systemNotify === true,
              disabled: permission === 'unsupported',
              label: t('notify.system.title'),
              onChange: toggleSystemNotify,
            }),
            react.createElement('span', { className: OBSERVE_HINT_CLASS }, permissionText),
            renderButton({
              key: 'testSystemNotify',
              variant: 'outline',
              size: 'sm',
              // 只有「环境根本没有通知能力」才禁用：权限状态可能因为浏览器外的授权而滞后，
              // 让按钮始终可点、由点击时的实时检查决定结果，比一个灰按钮更容易排障。
              disabled: permission === 'unsupported',
              onClick: testSystemNotify,
              children: t('notify.system.test'),
            }),
            testResultText !== ''
              ? react.createElement('span', { className: testResultClass }, testResultText)
              : null)),
      ]

      return react.createElement('section', { className: SECTION_CLASS },
        react.createElement('h2', { className: HEADING_CLASS }, t('notify.title')),
        react.createElement('p', { className: INTRO_CLASS }, t('notify.intro')),
        ...rows)
    }

    /** 设置页「每轮花费」：只在 cost 那一行可用时注册。 */
    const CostSection = () => {
      const t = translate
      const [prefs, setPrefs] = useState(() => getObservePrefs())
      const [draft, setDraft] = useState(() => formatPricingDraft(getObservePrefs().pricing))
      const [pricingError, setPricingError] = useState(null)
      const [pricingSaved, setPricingSaved] = useState(false)

      useEffect(() => {
        const onPrefs = () => setPrefs(getObservePrefs())
        window.addEventListener(OBSERVE_PREFS_EVENT, onPrefs)
        return () => window.removeEventListener(OBSERVE_PREFS_EVENT, onPrefs)
      }, [])

      const update = (patch) => setPrefs(saveObservePrefs(patch))

      const savePricing = () => {
        const text = String(draft ?? '').trim()
        if (text === '') {
          update({ pricing: null })
          setPricingError(null)
          setPricingSaved(true)
          return
        }
        try {
          const parsed = JSON.parse(text)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('object required')
          }
          update({ pricing: parsed })
          setPricingError(null)
          setPricingSaved(true)
        } catch {
          setPricingSaved(false)
          setPricingError(t('cost.pricing.invalid'))
        }
      }

      const resetPricing = () => {
        setDraft('')
        setPricingError(null)
        setPricingSaved(false)
        update({ pricing: null })
      }

      const row = (key, title, description, control) => react.createElement('div', { className: ROW_CLASS, key },
        react.createElement('div', { className: ROW_MAIN_CLASS },
          react.createElement('div', { className: ROW_TITLE_CLASS }, title),
          react.createElement('div', { className: ROW_DESC_CLASS }, description)),
        control)

      const rows = [
        row('cost', t('cost.show.title'), t('cost.show.desc'),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            react.createElement(Switch, {
              checked: prefs.cost === true,
              label: t('cost.show.title'),
              onChange: (next) => update({ cost: next === true }),
            }))),
        row('pricing', t('cost.pricing.title'), t('cost.pricing.desc'),
          react.createElement('div', { className: OBSERVE_PRICING_CLASS },
            react.createElement('textarea', {
              className: OBSERVE_TEXTAREA_CLASS,
              rows: 6,
              spellCheck: false,
              value: draft,
              placeholder: t('cost.pricing.placeholder'),
              onChange: (event) => setDraft(event?.target?.value ?? ''),
            }),
            pricingError !== null ? react.createElement('div', { className: ERROR_CLASS }, pricingError) : null,
            pricingSaved ? react.createElement('div', { className: HINT_CLASS }, t('cost.pricing.saved')) : null,
            react.createElement('div', { className: ACTIONS_CLASS },
              renderButton({
                key: 'save',
                variant: 'primary',
                size: 'sm',
                onClick: savePricing,
                children: t('cost.pricing.save'),
              }),
              renderButton({
                key: 'reset',
                variant: 'outline',
                size: 'sm',
                onClick: resetPricing,
                children: t('cost.pricing.reset'),
              })))),
      ]

      return react.createElement('section', { className: SECTION_CLASS },
        react.createElement('h2', { className: HEADING_CLASS }, t('cost.title')),
        react.createElement('p', { className: INTRO_CLASS }, t('cost.intro')),
        ...rows)
    }

    /**
     * 设置页「自动审批」一节（approve 行）。
     *
     * 状态读 host 的 `GET /api/besket/approve/status`（同时也是这一行的可用性探针），
     * 总开关走 `POST /api/besket/approve/config`。其余规则（白名单 / 拒绝 / 阈值）在
     * `$DSH_HOME/besket/approval/config.json` 里热改。
     */
    const ApproveSection = () => {
      const t = translate
      const [gate, setGate] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        try {
          const response = await fetch('/api/besket/approve/status', { method: 'GET', cache: 'no-store' })
          const payload = await response.json()
          if (payload?.ok === true) {
            setGate(payload)
            setError(null)
          } else {
            setError(t('approve.loadFailed'))
          }
        } catch {
          setError(t('approve.loadFailed'))
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const toggle = async (next) => {
        setBusy(true)
        try {
          const response = await fetch('/api/besket/approve/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-plugin-besket': '1' },
            body: JSON.stringify({ enabled: next === true }),
          })
          const payload = await response.json()
          if (payload?.ok === true) {
            await load()
            setError(null)
          } else {
            setError(t('approve.saveFailed') + String(payload?.error?.message ?? ''))
          }
        } catch (failure) {
          setError(t('approve.saveFailed') + String(failure?.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const info = gate?.gate ?? null
      const line = (key, content) => react.createElement('div', { className: HINT_CLASS, key }, content)
      const rows = []
      if (info !== null) {
        rows.push(react.createElement('div', { className: ROW_CLASS, key: 'enabled' },
          react.createElement('div', { className: ROW_MAIN_CLASS },
            react.createElement('div', { className: ROW_TITLE_CLASS }, t('approve.enabled.title')),
            react.createElement('div', { className: ROW_DESC_CLASS }, t('approve.enabled.desc'))),
          react.createElement('div', { className: OBSERVE_CONTROL_CLASS },
            react.createElement(Switch, {
              checked: info.enabled === true,
              label: t('approve.enabled.title'),
              disabled: busy === true,
              onChange: (next) => { void toggle(next) },
            }))))
        rows.push(line('judge', t('approve.judge.label') + ': ' + String(info.judge?.provider ?? '') + ' / ' + String(info.judge?.model ?? '') + ' (' + String(info.judge?.source ?? '') + ')'))
        rows.push(line('threshold', t('approve.threshold') + ': ' + String(info.confirmThreshold ?? '')))
        rows.push(line('rules', t('approve.rules') + ': ' + String(info.allowRules ?? 0) + ' / ' + String(info.denyRules ?? 0)))
      }
      if (gate !== null) {
        rows.push(line('preset', gate.presetReady === true ? t('approve.preset.ok') : gate.presetReady === false ? t('approve.preset.missing') : t('approve.preset.unknown')))
      }
      if (error !== null) rows.push(react.createElement('div', { className: ERROR_CLASS, key: 'error' }, error))

      return react.createElement('section', { className: SECTION_CLASS },
        react.createElement('h2', { className: HEADING_CLASS }, t('approve.title')),
        react.createElement('p', { className: INTRO_CLASS }, t('approve.intro')),
        ...rows)
    }

    return { TurnDeleteAction, DeletedTurnMarker, TurnCost, RestartSection, NotifySection, CostSection, ApproveSection, OverlayDialogs }
  }

  /**
   * 弹窗正文里的目标描述。
   *
   * ⚠️ 别在这里编造轮次号。按钮所在的槽位（`conversation.chat.assistant-actions`）只给到
   * 消息 id，拿不到轮次——早期版本于是渲染成 `turn ?`，既难看又像是在说「第 ? 轮」。
   * 真正的轮次号由宿主在删除后返回（界面不显示），服务端也能用 `/turns` 查。
   * 目标本来就是靠「点了哪条回复」确定的，这里只要把删的是哪一条指认清楚。
   */
  function describeTarget(target, t = translate) {
    if (target.kind === 'session') {
      return target.title ? `${target.title}\n${target.sessionId}` : String(target.sessionId)
    }
    return `${t('dialog.turnTarget')}\n${target.assistantMessageId}`
  }

  /**
   * 让某会话的轮次缓存失效，并**广播**出去——标记组件靠这个事件才会重新判断。
   * 只清缓存不广播是不够的：没有任何组件会因此重跑（见 TURNS_CHANGED_EVENT 的说明）。
   */
  function announceTurnsChanged(sessionId) {
    deletedTurnsCache.delete(sessionId)
    window.dispatchEvent(new CustomEvent(TURNS_CHANGED_EVENT, { detail: { sessionId } }))
  }

  /** 已经让缓存失效过的广播事件（同一次广播只失效一次）。 */
  const invalidatedEvents = new WeakSet()

  function invalidateOnce(event, sessionId) {
    if (event !== null && typeof event === 'object') {
      if (invalidatedEvents.has(event)) return
      invalidatedEvents.add(event)
    }
    deletedTurnsCache.delete(sessionId)
  }

  /** 会话 id 的两种拼写（裸 id 与 `session-<id>`），与 `src/shared.mjs` 的 sessionDirNames 一致。 */
  function sessionIdVariants(sessionId) {
    const id = String(sessionId ?? '')
    return id.startsWith('session-') ? [id, id.slice('session-'.length)] : [id, `session-${id}`]
  }

  /**
   * 删除会话。
   *
   * 只先重新确认目标仍然存在——「找不到」在弹窗里说清楚，而不是让用户对着一个笼统的失败猜。
   * host 端仍会独立校验（不信任前端）。
   *
   * v1.2.0 起**不再拒绝活会话**：host 会先把它停掉再删目录（实测活着的会话同样删得掉、也不会被
   * 写回来）。界面这一侧的对应责任是删完把主视图让开，见 switchAwayFromDeletedSession。
   */
  async function deleteSession(target) {
    const listed = await callHost(API.sessions)
    // 两种拼写都认：列表里只剩磁盘目录的会话行用的是去掉前缀的 id，而侧栏给的可能带前缀。
    const variants = sessionIdVariants(target.sessionId)
    const known = (listed.sessions ?? []).find((row) => variants.includes(row.sessionId))
    if (known === undefined) {
      // message 留空：文案已经由错误码给出，不要再在括号里拼一句英文。
      throw Object.assign(new Error(''), { code: 'TARGET_NOT_FOUND' })
    }
    await callHost(API.sessionDelete, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: target.sessionId }),
    })
  }

  /** 删除会话后刷新侧栏列表；服务不可用时退回整页刷新（宁可重载，也不留过时列表）。 */
  function refreshSessionList() {
    const service = sessionsService
    if (service !== undefined && typeof service.refresh === 'function') {
      try {
        service.refresh()
        return
      } catch {
        // 落到整页刷新。
      }
    }
    window.location.reload()
  }

  /**
   * 这个会话是不是正被主视图持有（= 用户正在看它）。
   *
   * `sessions.retainInfo(id)` 是公开面（`ISessions`），`retainedBy.mainView` 就是主视图那一份引用；
   * 拿不到服务或抛错时一律当「不是」，绝不乱切。
   *
   * @param {string} sessionId - 目标会话 id。
   * @returns {boolean} 正被主视图持有时 true。
   */
  function isMainViewSession(sessionId) {
    try {
      const info = sessionsService?.retainInfo?.(sessionId)?.getSnapshot?.()
      return info?.retainedBy?.mainView > 0
    } catch {
      return false
    }
  }

  /**
   * 删掉的正是「当前正在看的那个会话」时，把主视图让开。
   *
   * 这是照抄 ui-workspace 归档的做法：它归档当前会话时会调 `clearMain()`（清掉持久化的当前会话选择），
   * 所以「切走之后就不会再回来」。我们没有 `clearMain`（private），但公开面等价：
   *   · `sessions.retainInfo(id)` 的 `mainView` 引用计数就是「它正被主视图持有」的公开判据；
   *   · `uiWorkspace.openSession(下一个)` 会连带把持久化的当前会话改成那一个——重启后界面不会
   *     再去打开已经被删掉的会话（这是「打开过的会话也能删」这条功能的关键一步）。
   *
   * 拿不到这些服务时**什么都不做**：宁可这一屏停着（刷新一次就对了），也不猜一个目标乱跳。
   *
   * ⚠️ **整个函数包在 try/catch 里**：它是体验补救，绝不能把一次**已经成功**的删除变成用户看到的
   * 「删除失败」（真机踩过：cordis 对没 `inject` 的服务做属性访问会抛 `cannot get property … without inject`，
   * 于是删除明明成功、弹窗却报错）。取 `uiWorkspace` 也必须走安全的 `ctx.get()`，属性访问只当兜底。
   *
   * ⚠️ 要用的东西**全部来自删除前算好的 `plan`**（见 `planSwitchAway`）：删除之后主视图的引用放开了、
   * 工作区记账里也没有它了，那时候再问什么都问不出来。
   *
   * @param {{ wasCurrent: boolean, nextSessionId?: string, workspaceId?: string }} plan - 删除前算好的方案。
   */
  function switchAwayFromDeletedSession(plan) {
    if (plan?.wasCurrent !== true) return
    try {
      const ui = lookupUiWorkspace()
      if (ui === undefined || ui === null) return
      openNextAfterDelete(ui, plan)
    } catch {
      // 让开失败只是体验降级：删除已经成功，绝不因此报错。
    }
  }

  /**
   * 删除**之前**把「删完该切到哪」整个算出来。
   *
   * 这三件事都必须在删除请求之前问，删除会把它们一一改掉：
   *   1. `isMainViewSession()`——删除之后主视图的引用会随列表更新一起放开，再问永远是 0；
   *   2. 同工作区的下一个会话——目标会被从工作区记账里摘掉，那时已经找不到它的工作区了；
   *   3. 它所属的工作区 id——同上，找不到就会退化成「新开一个未分组的空会话」（真机踩过）。
   *
   * @param {string} sessionId - 即将被删掉的会话 id。
   * @returns {{ wasCurrent: boolean, nextSessionId?: string, workspaceId?: string }} 删完照着做的方案。
   */
  function planSwitchAway(sessionId) {
    if (!isMainViewSession(sessionId)) return { wasCurrent: false }
    return {
      wasCurrent: true,
      nextSessionId: pickNextSessionId(sessionId),
      workspaceId: workspaceIdOfSession(sessionId),
    }
  }

  /**
   * 取客户端的 `uiWorkspace` 服务。
   *
   * 优先 `ctx.get()`——它在没声明依赖时只是返回 undefined；直接读 `ctx.uiWorkspace` 属性会被 cordis 拦下并
   * **抛错**（`cannot get property "uiWorkspace" without inject`），那次就是这样把一个成功的删除显示成失败的。
   *
   * @returns {any} 服务对象；拿不到时 undefined。
   */
  function lookupUiWorkspace() {
    const ctx = clientCtx
    if (ctx === undefined || ctx === null) return undefined
    try {
      const viaGet = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
      if (viaGet !== undefined && viaGet !== null) return viaGet
    } catch {
      // 落到属性访问。
    }
    try {
      return ctx.uiWorkspace
    } catch {
      return undefined
    }
  }

  /**
   * 真正把主视图挪到下一个会话上：优先同工作区里能打开的另一个会话，没有就开一个空白会话。
   *
   * @param {any} ui - 客户端 `uiWorkspace`。
   * @param {string} sessionId - 刚被删掉的会话 id。
   */
  function openNextAfterDelete(ui, plan) {
    if (plan.nextSessionId !== undefined && typeof ui.openSession === 'function') {
      try {
        ui.openSession(plan.nextSessionId)
        return
      } catch {
        // 落到 startSession。
      }
    }
    if (typeof ui.startSession === 'function') {
      try {
        ui.startSession(plan.workspaceId)
      } catch {
        // 让开失败就维持原样：这是体验降级，不是删除失败。
      }
    }
  }

  /**
   * 挑一个还能打开的会话顶上：优先同一工作区里的空白会话，其次是同工作区最后一个，
   * 最后退回全局列表最后一个。归档过的会话不挑（它在界面上本来就是藏起来的）。
   *
   * @param {string} sessionId - 被删掉的那个。
   * @returns {string | undefined} 下一个会话 id；一个都没有时 undefined。
   */
  function pickNextSessionId(sessionId) {
    const sessions = sessionsService?.list?.getSnapshot?.()
    const workspaces = clientCtx?.get?.('workspaces')?.list?.getSnapshot?.()
    const archived = new Set(workspaces?.archivedSessionIds ?? [])
    const variants = new Set(sessionIdVariants(sessionId))
    const usable = (id) => typeof id === 'string'
      && !variants.has(id)
      && !archived.has(id)
      && sessions?.byId?.[id] !== undefined
    const group = (workspaces?.items ?? []).find((item) => (item?.sessionIds ?? []).some((id) => variants.has(id)))
    const inGroup = (group?.sessionIds ?? []).filter(usable)
    const blank = inGroup.find((id) => sessions?.byId?.[id]?.blank === true)
    if (blank !== undefined) return blank
    if (inGroup.length > 0) return inGroup[inGroup.length - 1]
    const all = (sessions?.ids ?? []).filter(usable)
    return all.length > 0 ? all[all.length - 1] : undefined
  }

  /** 会话所属工作区 id（按记账里的成员关系找）；找不到时 undefined。 */
  function workspaceIdOfSession(sessionId) {
    const variants = new Set(sessionIdVariants(sessionId))
    const workspaces = clientCtx?.get?.('workspaces')?.list?.getSnapshot?.()
    const group = (workspaces?.items ?? []).find((item) => (item?.sessionIds ?? []).some((id) => variants.has(id)))
    return group?.workspaceId
  }

  /**
   * 拉取（并缓存）某会话已删除的轮次；失败时界面不报错，结果是 `null`（「没读到」）。
   *
   * ⚠️ 失败**不进缓存**：早期版本把 `.catch(() => [])` 的结果也缓存下来，一次临时的网络错误
   * 就让这个会话在整页刷新之前都不再隐藏任何已删轮次。
   *
   * ⚠️ 失败也**不能**当成空数组交出去：「读失败」不是「服务端说没有已删轮次」。
   * 调用方拿到 `null` 必须维持当前状态，否则重读时的一次网络错误会把已经藏好的轮次一起恢复可见。
   *
   * @returns {Promise<number[] | null>} 已删轮次；读取失败时 `null`。
   */
  function loadDeletedTurns(sessionId) {
    const cached = deletedTurnsCache.get(sessionId)
    if (cached !== undefined) return cached
    const pending = callHost(`${API.turns}?sessionId=${encodeURIComponent(sessionId)}`)
      .then((payload) => (Array.isArray(payload.turns) ? payload.turns : []))
      .catch(() => {
        if (deletedTurnsCache.get(sessionId) === pending) deletedTurnsCache.delete(sessionId)
        return null
      })
    deletedTurnsCache.set(sessionId, pending)
    return pending
  }

  /**
   * 把某一轮的行按「当前是否已删」同步一遍。
   *
   * ## 为什么按 `data-chat-turn` 找，而不是顺着兄弟节点爬
   *
   * DOM 是别人渲染的，我们只能读它给出的属性。已核对的真实契约（`dsh-client-ui-chat`
   * 的 `ChatNodeSeat`）：
   *
   * ```js
   * "data-chat-flow-kind": routedNode.kind,  // 'user' / 'turn-process' / 'turn-tail' / …
   * "data-chat-turn": turn,                  // ← 这一行**属于哪一轮**
   * "data-turn-tail": data.turn              // 只有该轮的尾巴行有
   * ```
   *
   * `data-chat-turn` 直接回答了「这一行属于哪一轮」，所以只需要在一个容器里取
   * **所有** `[data-chat-turn="N"]`，不需要推断边界。
   *
   * ⚠️ 这里踩过一个真机 bug（用户报「删第二句，第一句也没了」）：早期实现从尾巴行
   * 往前逐个 `previousElementSibling`，用 `cursor.querySelector('[data-chat-flow-kind="turn-tail"]')`
   * 判断「是否到了上一轮」。那个判断是错的——`cursor` 往上走到容器/分组时，其后代里
   * 当然有 turn-tail，于是循环一路吃到根部，**把更早的所有轮次一起隐藏**。
   * 兄弟遍历还依赖「同一层」这个没被保证过的前提，分组渲染一变就会越界。
   *
   * **找不到任何匹配行时什么都不隐藏**：宁可界面上留着（模型那边已经看不到了），
   * 也不能冒险多藏——多藏是用户看得见的错误，少藏只是界面滞后。
   *
   * ## 为什么不是「先恢复再隐藏」
   *
   * 早先的实现每次同步都先 `restore()` 再隐藏。于是同步一来（删除成功、
   * 或 MutationObserver 触发），已经藏好的行会先**重新显示一帧**再被藏回去——
   * 用户看到的就是「删掉之后页面闪一下」。
   *
   * 现在把「恢复」和「隐藏」收在一次遍历里：**只为「已不再被删的行」恢复可见**，
   * 其余保持原状。这样没有任何一帧会露出不该露的内容。
   *
   * ## 淡出
   *
   * `animate` 为真时，新藏起来的行会先做一段淡出再真正 `display: none`，看起来是
   * 「消失」而不是「瞬间跳走」。期间**立刻**带上 `hidden` 属性（无障碍语义即时生效），
   * 只是用内联样式把视觉收尾延后——`hidden` 的 `display: none` 会被内联样式盖住，
   * 所以那一帧不会闪。
   *
   * @param {Element} marker 本轮 `turnTail` 槽位里渲染出来的隐藏标记。
   * @param {number} turn 轮次号。
   * @param {{ deleted: boolean, animate?: boolean, hidden?: Set<Element> }} options
   *   `deleted`：这一轮当前是否处于「已删」状态。
   *   `animate`：是否播放淡出（只在真正删除的那一次为真）。
   *   `hidden`：跨多次同步复用的「已经藏起来了」集合。
   * @returns {{ restoreAll: () => void }} 把这一轮恢复可见。
   */
  function syncTurnRows(marker, turn, options) {
    const hidden = options.hidden ?? new Set()
    const restoreAll = () => {
      for (const element of [...hidden]) {
        // 归属已经被别人接管（或已经清掉）就交还给对方处理。
        if (element.dataset.besketTurn !== String(turn)) {
          hidden.delete(element)
          continue
        }
        cancelRowFade(element)
        element.hidden = false
        delete element.dataset.besketTurn
        hidden.delete(element)
      }
    }

    const scope = marker?.closest?.('[data-chat-flow]') ?? null
    // 认不出容器、或者这一轮已经不该藏了：恢复我们藏过的，绝不新增隐藏。
    if (scope === null || options.deleted !== true) {
      restoreAll()
      return { restoreAll }
    }

    const newlyHidden = []
    for (const element of scope.querySelectorAll(`[data-chat-turn="${turn}"]`)) {
      // 同一行可能同时属于别的记账，别抢别人的标记。
      if (element.dataset.besketTurn !== undefined) {
        hidden.add(element)
        continue
      }
      if (hidden.has(element)) continue
      element.dataset.besketTurn = String(turn)
      hidden.add(element)
      newlyHidden.push(element)
    }
    // 整轮**一起**折叠：逐行回调会各缩各的，看起来是一团乱；交给 startCollapse 统一排程。
    if (newlyHidden.length > 0) {
      if (options.animate === true) startCollapse(newlyHidden, turn)
      else for (const element of newlyHidden) hideRow(element)
    }
    return { restoreAll }
  }

  /** 每行在折叠动画里用到的内联样式，收尾与取消时都要清干净。 */
  const COLLAPSE_STYLE_KEYS = [
    'transition', 'overflow', 'height', 'paddingTop', 'paddingBottom',
    'marginTop', 'marginBottom', 'opacity', 'transform',
  ]

  /** 正在折叠的行 → 它的收尾定时器，取消时要一并清掉。 */
  const collapsingRows = new Map()

  /** 真正隐藏一行并清掉动画状态。 */
  function hideRow(element) {
    element.hidden = true
    for (const key of COLLAPSE_STYLE_KEYS) delete element.style[key]
    collapsingRows.delete(element)
  }

  /** 取消折叠：恢复可见时立刻回到原样（含清掉定时器，避免迟到的回调又把它藏回去）。 */
  function cancelRowFade(element) {
    for (const timer of collapsingRows.get(element) ?? []) window.clearTimeout?.(timer)
    collapsingRows.delete(element)
    element.removeAttribute?.('aria-hidden')
    for (const key of COLLAPSE_STYLE_KEYS) delete element.style[key]
  }

  /**
   * 让一批行**依次折叠收起**。
   *
   * ## 为什么不能只过渡 `height`
   *
   * 一是 CSS **无法对 `height: auto` 做过渡**，必须先 `getBoundingClientRect()` 量出像素高度，
   * 从确定值过渡到 `0`；二是只压 `height` 会留下**垂直内边距与行距**，收完还是一堆空隙、
   * 要等到最后 `display: none` 才「啪」地跳掉——所以这几个一起过渡。
   *
   * ## 为什么逐行错开
   *
   * 三行（问题 / 回复 / 操作条）同时收起会缩成一团；按顺序各延后 `TURN_FADE_STAGGER_MS`，
   * 看起来才是「自上而下卷起来」。最后一行收完才真正 `display: none`。
   *
   * ## 时序（和淡出一样，顺序错了就没有动画）
   *
   * 1. 本帧：量高度、写过渡声明、让 `hidden`/`aria-hidden` 立刻生效（无障碍不延迟），
   *    但**先不动几何属性**——此时元素还可见，过渡才有起点；
   * 2. 下一帧：才写 `height: 0` 等目标值；
   * 3. 每行按自己的延迟收尾；**被恢复时（`cancelRowFade`）定时器会被清掉**，
   *    所以迟到的回调不会把行又藏回去。
   *
   * @param {Element[]} rows 要收起的行，按文档顺序（决定错开次序）。
   * @param {number} turn 轮次号，用于每一步重新核对归属。
   */
  function startCollapse(rows, turn) {
    const usable = rows.filter((element) => element.dataset.besketTurn === String(turn))
    if (usable.length === 0) return
    const animated = !prefersReducedMotion()
      && typeof window.requestAnimationFrame === 'function'
      && typeof window.getComputedStyle === 'function'
      && typeof usable[0].getBoundingClientRect === 'function'

    if (!animated) {
      for (const element of usable) hideRow(element)
      return
    }

    // 只处理还没在折叠的行；已经在折叠的保持原样。
    const fresh = usable.filter((element) => !collapsingRows.has(element))
    if (fresh.length === 0) return

    const measured = []
    // 只遍历 fresh：对正在折叠的行再走一遍会把它的定时器记录覆盖成空，取消时就清不掉。
    for (const [index, element] of fresh.entries()) {
      const delay = index * TURN_FADE_STAGGER_MS
      const total = delay + TURN_FADE_MS
      const box = element.getBoundingClientRect()
      const computed = window.getComputedStyle(element)
      const height = box.height
      if (!(height > 0)) {
        // 没有布局（例如已经被隐藏）就没什么可收的，直接落定。
        hideRow(element)
        continue
      }
      // 第 1 步：过渡声明 + 无障碍语义，几何属性留到下一帧。
      element.style.overflow = 'hidden'
      element.style.transition = [
        `height ${TURN_FADE_MS}ms ease`,
        `opacity ${TURN_FADE_MS}ms ease`,
        `padding-top ${TURN_FADE_MS}ms ease`,
        `padding-bottom ${TURN_FADE_MS}ms ease`,
        `margin-top ${TURN_FADE_MS}ms ease`,
        `margin-bottom ${TURN_FADE_MS}ms ease`,
      ].join(', ')
      element.setAttribute?.('aria-hidden', 'true')
      measured.push({ element, delay, total, height, computed })
      collapsingRows.set(element, [])
    }
    if (measured.length === 0) return

    window.requestAnimationFrame(() => {
      for (const item of measured) {
        const { element, delay, total, height, computed } = item
        if (element.dataset.besketTurn !== String(turn)) continue
        // 第 2 步：写目标值，过渡由此触发。
        element.style.height = `${height}px`
        element.style.opacity = computed.opacity
        element.style.marginTop = computed.marginTop
        element.style.marginBottom = computed.marginBottom
        element.style.paddingTop = computed.paddingTop
        element.style.paddingBottom = computed.paddingBottom
        // 下一帧（过渡起点确立后）再压到 0。
        window.requestAnimationFrame(() => {
          if (!collapsingRows.has(element)) return
          if (element.dataset.besketTurn !== String(turn)) return
          element.style.height = '0px'
          element.style.opacity = '0'
          element.style.marginTop = '0px'
          element.style.marginBottom = '0px'
          element.style.paddingTop = '0px'
          element.style.paddingBottom = '0px'
        })
        const timer = window.setTimeout(() => {
          if (!collapsingRows.has(element)) return
          if (element.dataset.besketTurn !== String(turn)) return
          hideRow(element)
        }, total)
        collapsingRows.set(element, (collapsingRows.get(element) ?? []).concat(timer))
      }
    })
  }

  /** 尊重系统的「减少动态效果」设置。 */
  function prefersReducedMotion() {
    try {
      return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
    } catch {
      return false
    }
  }

  /**
   * 挂载：**先探测各组件是否可用，再按结果注册槽位**。
   *
   * 顺序是硬要求：槽位一旦注册就无法在运行中卸载，所以判据必须在注册之前拿到。探测失败/超时的
   * 方向是安全的那一侧——宁可不显示，也不要在组件已经关掉之后留下一个点了报错的按钮
   * （模型侧本来也有 host 闸门，少显示只是界面滞后）。
   *
   * 返回 Promise（宿主会等它）：探测完成前一个槽位都不注册。
   */
  async function apply(ctx) {
    adoptLocale(ctx)
    clientCtx = ctx
    sessionsService = ctx.get('sessions')
    if (sessionsService === undefined) {
      ctx.inject(['sessions'], (sub) => {
        sessionsService = sub.sessions
      })
    }

    await probeFeatures()
    registerSlots(ctx, components(React))
    if (isFeatureAvailable('session')) registerSessionMenu(ctx)
    // 铃声运行时只在 notify 组件可用时才装：那一行被关掉 = 不订阅、不响铃，与「关掉就什么都不做」
    // 这条语义一致（见 docs/CONTRACT.md 第 6 节）。音频解锁不注册任何东西，只是等第一次手势。
    // 花费那一行没有运行时：徽章由槽位渲染，探不到就不注册（见 registerSlots）。
    if (isFeatureAvailable('notify')) {
      armAudioUnlock()
      attachCompletionAlerts(ctx)
    }
  }

  /**
   * 会话行「…」菜单里的「删除会话…」：走 `ctx.contextMenus` 的贡献，不是槽位行。
   *
   * 0.3.0-rc.3 起官方的「归档会话」是 `afterContent` 的页脚项（order 600），而旧的
   * `sidebar.workspaces.session.menu.item` 槽位行全部渲染在页脚之前——slot 里 order 写多大
   * 都排不到归档下面。所以用官方同一套 `ctx.contextMenus.register` 注册：`afterContent: true`
   * 进页脚，order 700 排在归档之后。菜单打开时 resolve 现取当前语言（label 是本地化后的文本）。
   *
   * @param {any} ctx - cordis 上下文。
   * @returns {void}
   */
  function registerSessionMenu(ctx) {
    const menus = typeof ctx.get === 'function' ? ctx.get('contextMenus') : undefined
    if (menus === undefined || menus === null || typeof menus.register !== 'function') return
    ctx.effect(() => menus.register({
      id: 'besket.session-delete',
      target: 'session',
      order: 700,
      resolve: (target) => [{
        id: 'besket-delete-session',
        label: translate('menu.deleteSession'),
        icon: { key: 'besket.delete' },
        danger: true,
        separatorBefore: true,
        afterContent: true,
        run: () => requestDelete({
          kind: 'session',
          sessionId: target?.sessionId,
          title: target?.displayTitle || target?.sessionId,
        }),
      }],
    }), 'besket: 会话菜单删除项')
  }

  /**
   * 按这次探测到的组件开关注册槽位。
   *
   * 关掉哪个组件就不注册哪些槽位——界面上不会留下它的入口：
   *   - 会话 → 会话行「…」菜单里的删除项（走 ctx.contextMenus，见 registerSessionMenu）；
   *   - 轮次 → 回复旁的垃圾桶按钮 + 已删轮次的隐藏标记；
   *   - 重启 → 设置页那一节（横幅与重启/关闭确认框在弹窗宿主内部再按同一个判据过滤）。
   * 弹窗宿主（`shell.overlay`）只有一个、三个用途共用它，所以只要有**任意**一个组件可用就注册它，
   * 具体渲染哪几个用途在组件内部按 `isFeatureAvailable` 决定。
   *
   * @param {any} ctx - cordis 上下文。
   * @param {any} ui - `components(React)` 的结果。
   * @returns {void}
   */
  function registerSlots(ctx, ui) {
    if (isFeatureAvailable('session')) {
      // 「删除会话…」不再是 `sidebar.workspaces.session.menu.item` 的槽位行：0.3.0-rc.3 起官方的
      // 「归档会话」在菜单页脚（afterContent），槽位行都渲染在页脚之前，order 再大也排不到它下面。
      // 改由 ctx.contextMenus 贡献（见 registerSessionMenu）；这里只登记它用的垃圾桶图标——
      // contextMenu.icon 是 keyed 槽位，key 对应贡献里的 icon.key。
      ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon',
        key: 'besket.delete',
      }, IconTrashOutlineRegular))
    }

    if (isFeatureAvailable('turn')) {
      ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
        name: 'conversation.chat.assistant-actions',
        id: ENTRY.turnButton,
        order: 90,
        inject: (sessionId) => ({ sessionId }),
      }, ui.TurnDeleteAction))

      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: ENTRY.turnMarker,
        order: 90,
        inject: (sessionId) => ({ sessionId }),
      }, ui.DeletedTurnMarker))
    }

    if (isFeatureAvailable('session') || isFeatureAvailable('turn') || isFeatureAvailable('restart')) {
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: ENTRY.dialog,
        order: 100,
      }, ui.OverlayDialogs))
    }

    if (isFeatureAvailable('restart')) {
      // 设置页「热重启」。原生页签是 account -10 / general 0 / models 10 / plugins 15 /
      // agent-presets 20；本插件是附加页，排在最后。`label` 用 thunk 跟着语言走（宿主每次
      // 投影都会重新读它，见 dsh-client-ui-slots 的 resolveSlotLabel），不需要重新注册。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: ENTRY.restartSection,
        order: 500,
        label: () => restartSectionLabel(),
      }, ui.RestartSection))
    }

    if (isFeatureAvailable('notify')) {
      // 设置页「任务完成提醒」：紧跟热重启那一节（500）排，避免与别的插件的附加页抢位置。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: ENTRY.notifySection,
        order: 510,
        label: () => notifySectionLabel(),
      }, ui.NotifySection))
    }

    if (isFeatureAvailable('cost')) {
      // 每轮花费徽章：与「已删轮次」的隐藏标记同一个槽位，条目不冲突（id 不同、order 更大）。
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: ENTRY.turnCost,
        order: 100,
        inject: (sessionId) => ({ sessionId }),
      }, ui.TurnCost))

      // 设置页「每轮花费」：排在提醒那一节之后（520）。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: ENTRY.costSection,
        order: 520,
        label: () => costSectionLabel(),
      }, ui.CostSection))
    }

    if (isFeatureAvailable('approve')) {
      // 设置页「自动审批」：排在「每轮花费」那一节之后（530）。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: ENTRY.approveSection,
        order: 530,
        label: () => approveSectionLabel(),
      }, ui.ApproveSection))
    }
  }

  /** 接入 locale 服务并注册词典；失败就退回内置文案，功能不受影响。 */
  function adoptLocale(ctx) {
    const register = (service) => {
      if (service === undefined) return
      localeService = service
      try {
        ctx.effect(() => service.register(LOCALE_NS, { zh, en }), `${PLUGIN_ID}: dictionaries`)
      } catch {
        // 命名空间已注册：用现有的就好。
      }
    }
    const existing = ctx.get('locale')
    if (existing !== undefined) {
      register(existing)
      return
    }
    ctx.inject(['locale'], (sub) => register(sub.locale))
  }

  window.__ModuleLoader__.load({
    id: PLUGIN_ID,
    factory: (require) => {
      React = require('react')
      // 原生原语拿不到时**不能**让整个 bundle 挂掉：那样界面上只会「什么都不出现」，
      // 这属于典型的静默失败（界面上什么都不出现、也没有报错）。改成退回本文件自带的替代品——
      // 功能（确认勾选 + 明确文案）由 host 端与这里的兜底共同保证，
      // 丢掉的只是外观与原生控件。
      let primitives
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives')
      } catch {
        primitives = undefined
      }
      IconTrashOutlineRegular = typeof primitives?.IconTrashOutlineRegular === 'function'
        ? primitives.IconTrashOutlineRegular
        : FallbackTrashIcon
      RiskConfirmation = typeof primitives?.RiskConfirmation === 'function'
        ? primitives.RiskConfirmation
        : FallbackRiskConfirmation
      // 信息型模态的外壳：拿不到就退回自带的整页覆盖层（关闭流程里它是唯一还在说话的
      // 地方，绝不能因为拿不到原语就退化成看不见的一行字）。
      Modal = typeof primitives?.Modal === 'function' ? primitives.Modal : undefined
      MenuItemButton = typeof primitives?.MenuItemButton === 'function' ? primitives.MenuItemButton : undefined
      Tooltip = typeof primitives?.Tooltip === 'function' ? primitives.Tooltip : undefined
      // 原生 `Button` 拿不到就退回自带按钮（度量照抄，功能不丢）；图标同理。
      Button = typeof primitives?.Button === 'function' ? primitives.Button : undefined
      IconRefreshOutlineRegular = typeof primitives?.IconRefreshOutlineRegular === 'function'
        ? primitives.IconRefreshOutlineRegular
        : FallbackRefreshIcon
      // 原生 `Switch`（`button[role=switch]` + span 滑块）拿不到就退回同结构的兜底按钮：
      // 度量与状态语义都一样，调用方不需要分两套写法。
      Switch = typeof primitives?.Switch === 'function' ? primitives.Switch : FallbackSwitch
      ensureStyles()
      return { apply, inject: ['slots', 'uiSession', 'uiSession.sessionStatus'] }
    },
  })

  // 排障用抓手：出问题时可以在浏览器控制台确认「注册成功了吗、用的是原生原语还是兜底」；
  // `restart` 那组还能手动推进态机（离线测试也用它）。
  window.__dshBesket = {
    id: PLUGIN_ID,
    apply,
    fallbacks: {
      FallbackTrashIcon,
      FallbackRiskConfirmation,
      FallbackInfoModal,
      FallbackButton,
      FallbackRefreshIcon,
      FallbackSwitch,
    },
    syncTurnRows,
    usingNativePrimitives: () => RiskConfirmation === undefined
      ? null
      : RiskConfirmation !== FallbackRiskConfirmation,
    /** 开关这次用的是原生 `Switch` 还是自带兜底（排障与测试都靠它）。 */
    usingNativeSwitch: () => Switch !== undefined && Switch !== FallbackSwitch,
    /** 主按钮这次用的是原生 `Button` 还是自带兜底（排障与测试都靠它）。 */
    usingNativeButton: () => Button !== undefined,
    /**
     * 这次挂载探测到的组件开关（只读快照）：`{ session, turn, restart, notify, cost }`，每个是
     * `true` / `false` / `null`（`null` = 还没探到，按不可用处理）。
     * 排障用：界面上少了一个入口时，先看这里是不是 `false`。
     */
    features: featureSnapshot,
    /**
     * 提醒与花费的排障与测试入口。
     *
     * `prefs` / `save` 读写的是这份浏览器设置；`reset` 只给离线测试用（忘掉缓存，下次重新解析）；
     * `computeTurnCost` / `isPeakPricingTime` / `formatCost` 都是纯函数，可以直接拿真实用量核对金额。
     */
    observe: {
      prefs: () => getObservePrefs(),
      save: (patch) => saveObservePrefs(patch),
      reset: () => { observePrefsCache = undefined },
      computeTurnCost,
      isPeakPricingTime,
      formatCost,
      describeTurnCost,
      pricing: () => observePricingTable(),
      play: (sound, volume) => playCompletionChime(sound, volume),
      notify: notifyCompletedSessions,
      sounds: OBSERVE_SOUNDS,
      defaults: DEFAULT_OBSERVE_PREFS,
      builtinPricing: BUILTIN_PRICING,
      builtinModelPricing: BUILTIN_MODEL_PRICING,
      normalizeModelId,
      /** 系统通知（与铃声同一行）：权限、主动申请、手动弹一条，供排障与测试。 */
      systemNotify: {
        supported: () => notificationCtor() !== null,
        permission: () => notificationPermission(),
        request: () => requestNotificationPermission(),
        show: (sessionId) => showCompletionNotification(sessionId),
      },
      /** 排障用：改「先响铃、后弹通知」的延迟（0 = 立刻弹）。 */
      setNotificationDelay: (ms) => {
        notificationDelayMs = Number.isFinite(ms) ? Math.max(0, ms) : 600
        return notificationDelayMs
      },
      notificationDelay: () => notificationDelayMs,
      /** 测试用：丢掉已缓存的 AudioContext，让下一次播放重新探测环境。 */
      resetAudio: () => { observeAudioContext = undefined },
      /** 真机排障：已经真正发出声 / 弹出过通知的次数（完成边沿是否触发过）。 */
      stats: () => ({ chimes: observeChimeCount, notifications: observeNotificationCount }),
    },
    restart: {
      phases: RESTART_PHASES,
      constants: {
        pollIntervalMs: RESTART_POLL_INTERVAL_MS,
        timeoutMs: RESTART_TIMEOUT_MS,
        reconnectAfterMs: RESTART_RECONNECT_AFTER_MS,
      },
      initial: initialRestartState,
      next: nextRestartPhase,
      snapshot: restartSnapshot,
      dispatch: dispatchRestart,
      reset: () => dispatchRestart({ type: 'reset' }),
      poll: pollRestartStatus,
      submit: submitRestart,
      describeBlockerLines: (status) => describeRestartBlockers(status),
      // 关闭实例：同一台态机、同一个状态对象（阶段名与重启的不会撞）。
      shutdownPhases: SHUTDOWN_PHASES,
      shutdownConstants: {
        requestTimeoutMs: SHUTDOWN_REQUEST_TIMEOUT_MS,
        closedAfterMs: SHUTDOWN_CLOSED_AFTER_MS,
      },
      submitShutdown,
      retryShutdown,
      /** 关闭流程是否占着界面（含「等你确认」）；不传就看当前状态。 */
      isShutdownActive: (phase) => isShutdownActive(phase ?? restartState.phase),
      /** 重启流程是否占着界面（含「等你确认」）；不传就看当前状态。 */
      isRestartActive: (phase) => isRestartActive(phase ?? restartState.phase),
    },
  }
})()
