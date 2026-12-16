/**
 * 自动审批门控（approve）的离线测试：纯逻辑、approval/request 钩子、路由、预设自举。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { CORE_SERVICE, FEATURES, PATHS } from '../src/shared.mjs'
import {
  APPROVE_PRESET,
  DEFAULT_DENY_KEYWORDS,
  buildJudgePrompt,
  evaluateApproval,
  findRule,
  learnKey,
  looksLikeHardDeny,
  normalizeApproveConfig,
  normalizeLearningState,
  operationFingerprint,
  parseEscalationReason,
  parseJudgeReply,
  ruleMatches,
} from '../src/approve-gate.mjs'
import {
  applyApproveFeature,
  ensureApprovePreset,
  resetFeatureClaimsForTest,
  resolveJudgeRoute,
} from '../src/host-wiring.mjs'

// ---------------------------------------------------------------------------
// 纯逻辑
// ---------------------------------------------------------------------------

test('parseEscalationReason：解析 DSH 的越界理由，解析不出时整段当 justification', () => {
  assert.deepEqual(parseEscalationReason('escalate sandbox to danger-full-access: need to read a file'),
    { mode: 'danger-full-access', justification: 'need to read a file' })
  assert.deepEqual(parseEscalationReason('escalate sandbox to workspace-write: 写入工作区外'),
    { mode: 'workspace-write', justification: '写入工作区外' })
  assert.deepEqual(parseEscalationReason('随便一句话'), { mode: '', justification: '随便一句话' })
  assert.deepEqual(parseEscalationReason(undefined), { mode: '', justification: '' })
})

test('normalizeApproveConfig：补默认值、丢掉脏规则、接受关闭开关', () => {
  const defaults = normalizeApproveConfig(undefined)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.confirmThreshold, 3)
  assert.ok(defaults.denyKeywords.length > 0)
  const custom = normalizeApproveConfig({ enabled: false, confirmThreshold: 5, allowRules: [{ tool: 'bash', contains: 'npm test' }, { garbage: 1 }], denyKeywords: ['rm -rf', ''] })
  assert.equal(custom.enabled, false)
  assert.equal(custom.confirmThreshold, 5)
  assert.equal(custom.allowRules.length, 1)
  assert.deepEqual(custom.denyKeywords, ['rm -rf'])
  assert.deepEqual(normalizeApproveConfig({ denyKeywords: ['sudo '] }).denyKeywords, ['sudo '], '关键词尾随空格保留（不 trim）')
})

test('looksLikeHardDeny：命中危险词（不区分大小写），空表永不命中', () => {
  assert.equal(looksLikeHardDeny('bash rm -rf /tmp/x', DEFAULT_DENY_KEYWORDS), true)
  assert.equal(looksLikeHardDeny('BASH RM -RF /tmp/x', DEFAULT_DENY_KEYWORDS), true)
  assert.equal(looksLikeHardDeny('bash npm test', DEFAULT_DENY_KEYWORDS), false)
  assert.equal(looksLikeHardDeny('rm -rf', []), false)
  assert.equal(looksLikeHardDeny('collect information about the repo', DEFAULT_DENY_KEYWORDS), false, '"information" 不该被 "format " 命中')
  assert.equal(looksLikeHardDeny('format disk', DEFAULT_DENY_KEYWORDS), true)
})

test('ruleMatches：给的字段都要对上，contains 不区分大小写', () => {
  const event = { toolName: 'bash', mode: 'workspace-write', category: 'neutral', justification: 'Run NPM test in repo' }
  assert.equal(ruleMatches({ tool: 'bash', contains: 'npm test' }, event), true)
  assert.equal(ruleMatches({ tool: 'write' }, event), false)
  assert.equal(ruleMatches({ tool: 'bash', mode: 'danger-full-access' }, event), false)
  assert.equal(findRule([{ tool: 'write' }, { tool: 'bash', contains: 'npm' }], event).tool, 'bash')
})

test('parseJudgeReply：只认 SAFE 与 RISKY:<类别>；解析不了返回 undefined', () => {
  assert.deepEqual(parseJudgeReply('SAFE'), { verdict: 'safe', category: '' })
  assert.deepEqual(parseJudgeReply('RISKY:deletion'), { verdict: 'risky', category: 'deletion' })
  assert.deepEqual(parseJudgeReply('RISKY：credential'), { verdict: 'risky', category: 'credential' })
  assert.deepEqual(parseJudgeReply('大概是 RISKY 吧'), { verdict: 'risky', category: 'neutral' })
  assert.equal(parseJudgeReply('我不太清楚'), undefined)
})

test('operationFingerprint / learnKey：稳定、短、可比较', () => {
  assert.equal(operationFingerprint('  Write   tmp/a.txt  '), operationFingerprint('write tmp/a.txt'))
  assert.equal(operationFingerprint('   '), '')
  assert.equal(learnKey('bash', 'workspace-write', 'neutral'), 'bash|workspace-write|neutral')
  assert.equal(learnKey('bash', '', ''), 'bash|-|neutral')
})

// ---------------------------------------------------------------------------
// evaluateApproval：判定管道（假 judge / 假 next）
// ---------------------------------------------------------------------------

function fixture(overrides = {}) {
  const config = normalizeApproveConfig({ ...(overrides.config ?? {}) })
  const state = normalizeLearningState(overrides.state)
  return { config, state }
}

test('evaluateApproval：危险词 → 转人工，不调判定模型', async () => {
  const { config, state } = fixture()
  let judged = 0
  let human = 0
  const result = await evaluateApproval({
    toolName: 'bash',
    reason: 'escalate sandbox to danger-full-access: rm -rf /important',
    config, state,
    judge: async () => { judged += 1; return { verdict: 'safe', category: '' } },
    next: async () => { human += 1; return 'rejected' },
  })
  assert.equal(judged, 0)
  assert.equal(human, 1)
  assert.equal(result.outcome, 'rejected')
  assert.equal(result.how, 'deny-keyword')
})

test('evaluateApproval：allowRules 命中 → 直接放行，不调判定模型', async () => {
  const { config, state } = fixture({ config: { allowRules: [{ tool: 'bash', contains: 'npm test' }] } })
  let judged = 0
  const result = await evaluateApproval({
    toolName: 'bash',
    reason: 'escalate sandbox to workspace-write: run npm test',
    config, state,
    judge: async () => { judged += 1; return undefined },
    next: async () => { throw new Error('不该转人工') },
  })
  assert.equal(result.outcome, 'allowed-once')
  assert.equal(result.how, 'rule')
  assert.equal(judged, 0)
})

test('evaluateApproval：judge 判 SAFE → 自动放行；判硬类别 → 转人工且不计数', async () => {
  const { config, state } = fixture()
  const safe = await evaluateApproval({
    toolName: 'write', reason: 'escalate sandbox to workspace-write: write a report',
    config, state,
    judge: async () => ({ verdict: 'safe', category: '' }),
    next: async () => { throw new Error('不该转人工') },
  })
  assert.equal(safe.outcome, 'allowed-once')
  assert.equal(safe.how, 'judge-safe')

  let human = 0
  const hard = await evaluateApproval({
    toolName: 'bash', reason: 'escalate sandbox to danger-full-access: delete old logs',
    config, state,
    judge: async () => ({ verdict: 'risky', category: 'deletion' }),
    next: async () => { human += 1; return 'allowed-once' },
  })
  assert.equal(human, 1)
  assert.equal(hard.how, 'hard-category')
  assert.deepEqual(state.stats, {}, '硬类别不计数、不学习')
})

test('evaluateApproval：judge 失败 → 转人工（fail-safe）', async () => {
  const { config, state } = fixture()
  let human = 0
  const result = await evaluateApproval({
    toolName: 'write', reason: 'escalate sandbox to workspace-write: x',
    config, state,
    judge: async () => undefined,
    next: async () => { human += 1; return 'allowed-once' },
  })
  assert.equal(human, 1)
  assert.equal(result.how, 'judge-failed')
})

test('evaluateApproval：neutral + 人工批准 → 计数 +1 → 满阈值且指纹命中 → 自动放行并沉淀规则', async () => {
  const { config, state } = fixture({ config: { confirmThreshold: 3 } })
  const reason = 'escalate sandbox to workspace-write: write scratch note in temp'
  for (let round = 1; round <= 3; round += 1) {
    const result = await evaluateApproval({
      toolName: 'write', reason, config, state,
      judge: async () => ({ verdict: 'risky', category: 'neutral' }),
      next: async () => 'allowed-once',
    })
    assert.equal(result.how, 'neutral-confirm')
    assert.equal(state.stats[learnKey('write', 'workspace-write', 'neutral')], round)
  }
  const learned = await evaluateApproval({
    toolName: 'write', reason, config, state,
    judge: async () => ({ verdict: 'risky', category: 'neutral' }),
    next: async () => { throw new Error('指纹命中后不该再转人工') },
  })
  assert.equal(learned.outcome, 'allowed-once')
  assert.equal(learned.how, 'learned')
  assert.equal(config.allowRules.length, 1)
  assert.equal(config.allowRules[0].contains, operationFingerprint('write scratch note in temp'))
  assert.deepEqual(state.stats, {})
})

test('evaluateApproval：人工拒绝 → 记 denyRules，清空计数，下次直接转人工', async () => {
  const { config, state } = fixture()
  const reason = 'escalate sandbox to workspace-write: run odd script'
  const rejected = await evaluateApproval({
    toolName: 'bash', reason, config, state,
    judge: async () => ({ verdict: 'risky', category: 'neutral' }),
    next: async () => 'rejected',
  })
  assert.equal(rejected.outcome, 'rejected')
  assert.equal(config.denyRules.length, 1)
  assert.deepEqual(state.stats, {})
  let judged = 0
  const second = await evaluateApproval({
    toolName: 'bash', reason, config, state,
    judge: async () => { judged += 1; return { verdict: 'safe', category: '' } },
    next: async () => 'rejected',
  })
  assert.equal(second.how, 'deny-rule', '用户拒绝过的操作：白名单之后、判定之前就挡住')
  assert.equal(judged, 0, 'denyRules 命中时不再调用判定模型')
})

// ---------------------------------------------------------------------------
// 接线：approval/request 钩子、路由、预设自举
// ---------------------------------------------------------------------------

function makeApproveHost({ home, judge, permissionPreset = APPROVE_PRESET, llm } = {}) {
  resetFeatureClaimsForTest()
  const routes = new Map()
  const listeners = new Map()
  const provided = {
    [CORE_SERVICE]: { coreConfig: () => undefined },
    permissionPresets: { current: () => permissionPreset, names: [permissionPreset] },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  if (llm !== undefined) provided.llm = llm
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    on: (name, listener, options) => { listeners.set(name, { listener, options }); return () => {} },
    get: (name) => provided[name],
    webServer: provided.webServer,
    logger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
  }
  applyApproveFeature(ctx, { dshHome: home, judge })
  return { ctx, routes, listeners }
}

function tempHome(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-control-approve-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('applyApproveFeature：注册状态探针 + 配置路由 + approval/request 监听，并 prepend', (t) => {
  const home = tempHome(t)
  const host = makeApproveHost({ home })
  assert.ok(host.routes.has(FEATURES.approve.probe))
  assert.ok(host.routes.has(PATHS.approveConfig))
  const listener = host.listeners.get('approval/request')
  assert.ok(listener, '必须监听 approval/request')
  assert.equal(listener.options.prepend, true, '必须排在审批瀑布最前面')
})

test('approval/request：预设不是 auto-approve 时直接 next()，不做任何判定', async (t) => {
  const home = tempHome(t)
  let judged = 0
  const host = makeApproveHost({ home, permissionPreset: 'workspace-write', judge: async () => { judged += 1; return { verdict: 'safe', category: '' } } })
  const listener = host.listeners.get('approval/request').listener
  let nextCalls = 0
  const outcome = await listener({ toolName: 'bash', reason: 'escalate sandbox to workspace-write: x', agent: { session: { id: 's1' } } }, async () => { nextCalls += 1; return 'rejected' })
  assert.equal(outcome, 'rejected')
  assert.equal(nextCalls, 1)
  assert.equal(judged, 0)
})

test('approval/request：auto-approve 预设 + judge SAFE → 自动放行（不 next）', async (t) => {
  const home = tempHome(t)
  const host = makeApproveHost({ home, judge: async () => ({ verdict: 'safe', category: '' }) })
  const listener = host.listeners.get('approval/request').listener
  const outcome = await listener({ toolName: 'write', reason: 'escalate sandbox to workspace-write: write report', agent: { session: { id: 's1' } } }, async () => 'rejected')
  assert.equal(outcome, 'allowed-once')
  assert.equal(existsSync(path.join(home, 'agent-control', 'approval', 'audit.log')), true, '要落审计流水')
  assert.match(readFileSync(path.join(home, 'agent-control', 'approval', 'audit.log'), 'utf8'), /judge-safe/)
})

test('approval/request：judge 抛错 → fail-safe 转人工（next 被调用）', async (t) => {
  const home = tempHome(t)
  const host = makeApproveHost({ home, judge: async () => { throw new Error('boom') } })
  const listener = host.listeners.get('approval/request').listener
  let nextCalls = 0
  const outcome = await listener({ toolName: 'write', reason: 'escalate sandbox to workspace-write: x', agent: { session: { id: 's1' } } }, async () => { nextCalls += 1; return 'rejected' })
  assert.equal(outcome, 'rejected')
  assert.equal(nextCalls, 1)
})

test('GET approve/status：ok/enabled + gate 摘要 + presetReady', async (t) => {
  const home = tempHome(t)
  const host = makeApproveHost({ home })
  const req = Readable.from([]); req.method = 'GET'; req.url = FEATURES.approve.probe; req.headers = { host: '127.0.0.1:3080' }
  let status; let text
  await host.routes.get(FEATURES.approve.probe).handler(req, { writeHead: (c) => { status = c }, end: (b) => { text = b } })
  assert.equal(status, 200)
  const body = JSON.parse(text)
  assert.equal(body.ok, true)
  assert.equal(body.enabled, true)
  assert.equal(body.gate.enabled, true)
  assert.equal(body.presetReady, true)
})

test('POST approve/config：可信 JSON 请求可切换 enabled；不可信被拒', async (t) => {
  const home = tempHome(t)
  const host = makeApproveHost({ home })
  const route = host.routes.get(PATHS.approveConfig)
  const call = async (payload, headers) => {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.method = 'POST'; req.url = PATHS.approveConfig
    req.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json', ...headers }
    let status; let text
    await route.handler(req, { writeHead: (c) => { status = c }, end: (b) => { text = b } })
    return { status, body: JSON.parse(text) }
  }
  const allowed = await call({ enabled: false }, { origin: 'http://127.0.0.1:3080' })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.gate.enabled, false)
  const config = JSON.parse(readFileSync(path.join(home, 'agent-control', 'approval', 'config.json'), 'utf8'))
  assert.equal(config.enabled, false)
  const denied = await call({ enabled: true }, { origin: 'http://evil.example' })
  assert.equal(denied.status, 403)
})

test('ensureApprovePreset：没有 permission 行时补写 presets 块；第二次是 present；已有 permission 行时不碰', (t) => {
  const home = tempHome(t)
  const patch = path.join(home, 'cordis.patch.yml')
  writeFileSync(patch, '- id: ui-settings-general\n  name: x\n')
  const ctx = { get: (name) => (name === 'profileContext' ? { patchPath: patch } : undefined) }
  const first = ensureApprovePreset(ctx)
  assert.equal(first.status, 'written')
  const text = readFileSync(patch, 'utf8')
  assert.match(text, /auto-approve:/)
  assert.match(text, /id: permission/)
  assert.equal(ensureApprovePreset(ctx).status, 'present')

  const home2 = tempHome(t)
  const patch2 = path.join(home2, 'cordis.patch.yml')
  writeFileSync(patch2, '- id: permission\n  name: x\n')
  const ctx2 = { get: (name) => (name === 'profileContext' ? { patchPath: patch2 } : undefined) }
  assert.equal(ensureApprovePreset(ctx2).status, 'manual-required')
})

test('resolveJudgeRoute：config 钉死 → 会话默认 → 兜底', () => {
  const pinned = resolveJudgeRoute({ get: () => undefined }, { judgeModel: 'deepseek-official/deepseek-flash' })
  assert.deepEqual(pinned, { provider: 'deepseek-official', model: 'deepseek-flash', source: 'config.json' })
  const sessionDefault = resolveJudgeRoute({ get: (n) => (n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p1', model: 'm1' }) } : undefined) }, { judgeModel: '' })
  assert.equal(sessionDefault.source, 'session-default')
  assert.equal(sessionDefault.model, 'm1')
  assert.equal(resolveJudgeRoute({ get: () => undefined }, { judgeModel: '' }).source, 'fallback')
})
