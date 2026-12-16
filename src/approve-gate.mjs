/**
 * 自动审批门控（`agent-control-approve` 行）的纯逻辑。
 *
 * 这里不 import cordis、不碰 IO：判定管道、规则匹配、指纹与学习状态都在这里，
 * 用假对象就能离线测。真正的接线在 host-wiring.mjs 的 applyApproveFeature，行入口是
 * approve-plugin.mjs。
 *
 * 语义和本插件其余部分同向（fail-safe）：拿不准、超时、模型输出解析不了、任何异常，
 * 一律交还下游（人工审批）。只有会话当前权限预设是 `auto-approve` 时才接管
 * `approval/request`；删除 / 凭据 / 远程 / 系统 / 批量五类硬风险永远转人工，不计数、
 * 不学习；学习只记「人工确认过的」——同一工具 + 同一模式 + 同一类别的同一操作
 * （理由文本指纹一致）确认满 N 次之后，才自动放行。
 */

/** 开关整条管道的权限预设名：会话选了它，`approval/request` 才会被我们接管。 */
export const APPROVE_PRESET = 'auto-approve'

/** 永远转人工的类别（不可回补 / 敏感）。默认不许放宽。 */
export const HARD_CATEGORIES = ['deletion', 'credential', 'remote', 'system', 'bulk']

/** DENY 层的默认危险词：命中即转人工，连判定模型都不调。 */
export const DEFAULT_DENY_KEYWORDS = [
  'rm -rf', 'rm -fr', 'rm -r -f', 'del /f', 'del /s', 'rmdir /s',
  'format ', 'mkfs', 'diskpart', 'bcdedit', 'reg delete',
  'takeown', 'icacls', 'shutdown', 'reboot', 'taskkill /f',
  'curl | sh', 'curl | bash', 'wget | sh', 'chmod 777', 'sudo ',
  'git push --force', 'git push -f',
]

/** 配置缺省值。`confirmThreshold` 是「同一操作人工确认到第几次才开始自动放行」。 */
export const DEFAULT_APPROVE_CONFIG = Object.freeze({
  enabled: true,
  judgeModel: '',
  learning: true,
  confirmThreshold: 3,
  judgeTimeoutMs: 8000,
  judgeMaxTokens: 200,
  denyKeywords: DEFAULT_DENY_KEYWORDS,
  allowRules: [],
  denyRules: [],
})

/** 只认字符串、去首尾空白；不是字符串就给空串。 */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 一条规则：`{ tool?, mode?, category?, contains?, note? }`。 */
function normalizeRule(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const rule = {}
  for (const key of ['tool', 'mode', 'category', 'contains', 'note']) {
    const value = textOf(raw[key])
    if (value !== '') rule[key] = value
  }
  if (rule.tool === undefined && rule.contains === undefined) return undefined
  return rule
}

/** 读到的配置可能有洞/脏值：合并默认值并丢掉认不出来的条目，永不抛错。 */
export function normalizeApproveConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_APPROVE_CONFIG, denyKeywords: [...DEFAULT_DENY_KEYWORDS], allowRules: [], denyRules: [] }
  if (typeof source.enabled === 'boolean') config.enabled = source.enabled
  if (typeof source.learning === 'boolean') config.learning = source.learning
  if (typeof source.judgeModel === 'string') config.judgeModel = source.judgeModel.trim()
  if (Number.isFinite(source.confirmThreshold) && source.confirmThreshold >= 1) {
    config.confirmThreshold = Math.floor(source.confirmThreshold)
  }
  if (Number.isFinite(source.judgeTimeoutMs) && source.judgeTimeoutMs >= 200) {
    config.judgeTimeoutMs = Math.floor(source.judgeTimeoutMs)
  }
  if (Number.isFinite(source.judgeMaxTokens) && source.judgeMaxTokens >= 16) {
    config.judgeMaxTokens = Math.floor(source.judgeMaxTokens)
  }
  if (Array.isArray(source.denyKeywords)) {
    // 关键词末尾的空格有意义（'format ' 不该命中 'information'）：只丢掉空条目，不 trim。
    config.denyKeywords = source.denyKeywords.filter((item) => typeof item === 'string' && item.trim() !== '')
  }
  for (const key of ['allowRules', 'denyRules']) {
    if (!Array.isArray(source[key])) continue
    config[key] = source[key].map(normalizeRule).filter((rule) => rule !== undefined)
  }
  return config
}

/** 学习状态：`stats[学习键] = 已确认次数`，`samples[学习键] = 确认过的操作指纹`。 */
export function normalizeLearningState(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const state = { stats: {}, samples: {} }
  if (source.stats !== null && typeof source.stats === 'object') {
    for (const [key, value] of Object.entries(source.stats)) {
      if (Number.isFinite(value) && value > 0) state.stats[key] = Math.floor(value)
    }
  }
  if (source.samples !== null && typeof source.samples === 'object') {
    for (const [key, list] of Object.entries(source.samples)) {
      if (!Array.isArray(list)) continue
      const kept = list
        .filter((item) => item !== null && typeof item === 'object')
        .map((item) => ({ fingerprint: textOf(item.fingerprint), text: textOf(item.text) }))
        .filter((item) => item.fingerprint !== '')
      if (kept.length > 0) state.samples[key] = kept.slice(-10)
    }
  }
  return state
}

/**
 * 解析 DSH 的越界理由：`escalate sandbox to <mode>: <justification>`。
 * 解析不出模式时 `mode` 为空串（仍把整段当 justification 用）。
 */
export function parseEscalationReason(reason) {
  const text = typeof reason === 'string' ? reason : ''
  const match = /^escalate\s+sandbox\s+to\s+(\S+?)\s*:\s*([\s\S]*)$/i.exec(text.trim())
  if (match === null) return { mode: '', justification: text.trim() }
  return { mode: match[1].trim(), justification: match[2].trim() }
}

/** 危险词：整段文本里出现任意一个就算命中（小写比较）。 */
export function looksLikeHardDeny(text, denyKeywords) {
  const haystack = String(text ?? '').toLowerCase()
  const list = Array.isArray(denyKeywords) ? denyKeywords : DEFAULT_DENY_KEYWORDS
  for (const keyword of list) {
    const needle = typeof keyword === 'string' ? keyword.toLowerCase() : ''
    if (needle.trim() !== '' && haystack.includes(needle)) return true
  }
  return false
}

/** 规则匹配：给的每个字段都要对上（未给的字段不限制）；`contains` 不区分大小写。 */
export function ruleMatches(rule, event) {
  if (rule === null || typeof rule !== 'object') return false
  const { toolName = '', mode = '', category = '', justification = '' } = event ?? {}
  if (rule.tool !== undefined && rule.tool !== toolName) return false
  if (rule.mode !== undefined && rule.mode !== mode) return false
  if (rule.category !== undefined && rule.category !== category) return false
  if (rule.contains !== undefined) {
    if (!String(justification).toLowerCase().includes(String(rule.contains).toLowerCase())) return false
  }
  return true
}

/** 在规则表里找第一条命中的规则。 */
export function findRule(rules, event) {
  if (!Array.isArray(rules)) return undefined
  return rules.find((rule) => ruleMatches(rule, event))
}

/** 学习键：工具 + 模式 + 类别。 */
export function learnKey(toolName, mode, category) {
  return [textOf(toolName), textOf(mode) || '-', textOf(category) || 'neutral'].join('|')
}

/**
 * 操作指纹：把理由文本归一化（小写、压空白、去首尾标点）后的短串。
 * 用来判断「这次的操作和你确认过的是不是同一条」；看不到任何文本就没有指纹。
 */
export function operationFingerprint(text) {
  const normalized = String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  if (normalized === '') return ''
  return normalized.slice(0, 120)
}

/** 把判定模型的回复解析成 `{ verdict, category }`；解析不了返回 undefined（调用方按失败转人工）。 */
export function parseJudgeReply(text) {
  const upper = String(text ?? '').toUpperCase()
  const risky = /RISKY\s*[:：]\s*([A-Z_]+)/.exec(upper)
  if (risky !== null) return { verdict: 'risky', category: risky[1].toLowerCase() }
  if (/(^|[^A-Z])SAFE([^A-Z]|$)/.test(upper)) return { verdict: 'safe', category: '' }
  if (/(^|[^A-Z])RISKY([^A-Z]|$)/.test(upper)) return { verdict: 'risky', category: 'neutral' }
  return undefined
}

/** 判定模型的系统提示词。要求只回一行结论。 */
export const JUDGE_SYSTEM_PROMPT = [
  '你是 DeepSeek Harness 的操作风险评估器。',
  '用户开着自动审批：一个工具请求要越过当前沙箱边界。请判断它是否可以被自动放行。',
  '',
  '只输出一行结论，格式二选一：',
  'SAFE',
  'RISKY:<类别>',
  '',
  '类别只能从下列词里选一个：',
  '- deletion：删除、覆盖或清空数据',
  '- credential：密钥、令牌、凭据、账户',
  '- remote：远程主机、生产环境、网络发布',
  '- system：系统目录、注册表、服务、启动项',
  '- bulk：批量、递归地作用于大量对象',
  '- neutral：以上都不是的普通越界（例如在工作区外写一个临时文件、跑一条常规命令）',
  '',
  '拿不准就输出 RISKY:neutral。不要解释，不要输出别的文字。',
].join('\n')

/** 拼一次判定的 user 文本。 */
export function buildJudgePrompt({ toolName, mode, justification }) {
  return [
    '工具：' + (textOf(toolName) || 'unknown'),
    '目标沙箱模式：' + (textOf(mode) || '(未知)'),
    '操作理由：' + (textOf(justification) || '(没有说明)'),
  ].join('\n')
}

/**
 * 一次 `approval/request` 的完整裁决（纯逻辑 + 注入的回调）。
 *
 * @param {object} input
 * @param {string} input.toolName - 工具名。
 * @param {string} input.reason - DSH 给的越界理由。
 * @param {object} input.config - normalizeApproveConfig 的结果。
 * @param {object} input.state - normalizeLearningState 的结果（会被就地修改）。
 * @param {(payload: {toolName: string, mode: string, justification: string}) => Promise<{verdict: 'safe'|'risky', category: string}|undefined>} input.judge - 判定模型调用；失败返回 undefined。
 * @param {() => Promise<string>} input.next - 交下游（人工审批）并拿 outcome。
 * @param {() => void} [input.persistState] - 学习状态变了：落盘。
 * @param {() => void} [input.persistConfig] - 规则表变了：落盘。
 * @param {(line: string) => void} [input.audit] - 追加一行审计流水。
 * @returns {Promise<{outcome: string, how: string}>}
 */
export async function evaluateApproval(input) {
  const { toolName, reason, config, state, judge, next } = input
  const audit = typeof input.audit === 'function' ? input.audit : () => {}
  const persistState = typeof input.persistState === 'function' ? input.persistState : () => {}
  const persistConfig = typeof input.persistConfig === 'function' ? input.persistConfig : () => {}
  const name = textOf(toolName) || 'unknown'
  const { mode, justification } = parseEscalationReason(reason)
  const brief = justification.slice(0, 120)

  /** 转人工：交下游，记 outcome，原样返回。 */
  const toHuman = async (why, category) => {
    audit(`HUMAN   ${name} mode=${mode || '-'} why=${why}${category ? ' category=' + category : ''} | ${brief}`)
    const outcome = await next()
    audit(`OUTCOME ${name} outcome=${outcome} why=${why}`)
    return outcome
  }

  if (looksLikeHardDeny(`${name} ${reason ?? ''}`, config.denyKeywords)) {
    return { outcome: await toHuman('deny-keyword'), how: 'deny-keyword' }
  }

  const allowRule = findRule(config.allowRules, { toolName: name, mode, justification })
  if (allowRule !== undefined) {
    audit(`ALLOW   ${name} mode=${mode || '-'} how=rule | ${brief}`)
    return { outcome: 'allowed-once', how: 'rule' }
  }

  // 用户拒绝过的操作：在白名单之后、判定之前就挡住（「我明确说过不行」优先于判定模型说 SAFE）。
  if (findRule(config.denyRules, { toolName: name, mode, category: 'neutral', justification }) !== undefined) {
    return { outcome: await toHuman('deny-rule', 'neutral'), how: 'deny-rule' }
  }

  let judged
  try {
    judged = await judge({ toolName: name, mode, justification })
  } catch {
    judged = undefined
  }
  if (judged === undefined || judged === null) {
    return { outcome: await toHuman('judge-failed'), how: 'judge-failed' }
  }
  if (judged.verdict === 'safe') {
    audit(`ALLOW   ${name} mode=${mode || '-'} how=judge-safe | ${brief}`)
    return { outcome: 'allowed-once', how: 'judge-safe' }
  }

  const category = textOf(judged.category) || 'neutral'
  if (HARD_CATEGORIES.includes(category)) {
    return { outcome: await toHuman('hard-category', category), how: 'hard-category' }
  }
  if (category !== 'neutral') {
    return { outcome: await toHuman('unknown-category', category), how: 'unknown-category' }
  }

  const key = learnKey(name, mode, category)
  const count = Number.isFinite(state.stats[key]) ? state.stats[key] : 0
  const threshold = config.confirmThreshold
  const fingerprint = operationFingerprint(justification)
  const samples = Array.isArray(state.samples[key]) ? state.samples[key] : []
  const sameOperation = fingerprint !== '' && samples.some((sample) => sample.fingerprint === fingerprint)

  if (config.learning === true && count >= threshold && sameOperation) {
    audit(`ALLOW   ${name} mode=${mode || '-'} how=learned confirm=${count}/${threshold} | ${brief}`)
    const exists = config.allowRules.some((rule) => rule.tool === name && rule.mode === mode
      && rule.category === category && rule.contains === fingerprint)
    if (!exists) {
      config.allowRules.push({ tool: name, mode, category, contains: fingerprint, note: '人工确认 ' + count + ' 次后自动放行' })
      persistConfig()
    }
    delete state.stats[key]
    delete state.samples[key]
    persistState()
    return { outcome: 'allowed-once', how: 'learned' }
  }

  audit(`RISKY   ${name} mode=${mode || '-'} category=${category} confirm=${count + 1}/${threshold} -> human | ${brief}`)
  const outcome = await next()
  audit(`OUTCOME ${name} outcome=${outcome} why=neutral-confirm`)

  if (outcome === 'allowed-once' && config.learning === true) {
    state.stats[key] = count + 1
    if (fingerprint !== '' && !sameOperation) {
      state.samples[key] = [...samples, { fingerprint, text: brief }].slice(-10)
    }
    persistState()
  } else if (outcome === 'rejected') {
    const blocked = config.denyRules.some((rule) => rule.tool === name && (rule.mode ?? mode) === mode
      && (rule.category ?? category) === category && (fingerprint === '' || rule.contains === fingerprint))
    if (!blocked) {
      const rule = { tool: name, mode, category }
      if (fingerprint !== '') rule.contains = fingerprint
      config.denyRules.push(rule)
      persistConfig()
    }
    delete state.stats[key]
    delete state.samples[key]
    persistState()
  }
  return { outcome, how: 'neutral-confirm' }
}

/** 把判定模型可能带回来的类别词归一：去非字母数字、转小写；空值给空串。 */
export function normalizeCategory(value) {
  const text = String(value ?? '').toLowerCase().replace(/[^a-z_]/g, '')
  return text
}
