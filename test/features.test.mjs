/**
 * 组件级开关的离线测试：「一行一个组件」这套结构在**接线层面**成立。
 *
 * 覆盖四件事：
 *   1. 五个子插件行各自只注册自己那几条路由（可以单独存在，不依赖主入口）；
 *   2. 主入口（只有一行 `agent-control` 的旧 profile）把五个组件全装上，且每条路由 / 工具**只注册一次**；
 *   3. 六行都在的 profile（真实默认配置）里，主入口让开、子行自己装，**没有任何重复注册**；
 *   4. `config.enabled: false` ⇒ 这个子插件零注册、零订阅、不抛错。
 * 外加一条纯解析断言：`cordis.patch.yml` 的组件行 id 唯一、name 能在 `package.json` 的 exports 里解析。
 *
 * 用假 ctx 驱动真实的接线函数：假 webServer 对同一个 `(kind, path)` **像真宿主一样抛错**，
 * 所以「没有重复注册」不是靠数数，而是靠真会炸的那条路验证的。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { CORE_SERVICE, FEATURES, PATHS } from '../src/shared.mjs'
import { resetFeatureClaimsForTest } from '../src/host-wiring.mjs'

const main = await import('../src/index.mjs')
const sessionRow = await import('../src/session-plugin.mjs')
const turnRow = await import('../src/turn-plugin.mjs')
const restartRow = await import('../src/restart-plugin.mjs')
const notifyRow = await import('../src/notify-plugin.mjs')
const costRow = await import('../src/cost-plugin.mjs')
const approveRow = await import('../src/approve-plugin.mjs')

/**
 * 五个组件各自的路由清单（探针 + 原有路由）。
 *
 * notify 与 cost 都只有一条只读探针：两件事的开关是分开的，宿主端各有一条可用性探针，
 * 没有任何状态变更入口。
 */
const ROUTES = {
  session: [FEATURES.session.probe, PATHS.sessions, PATHS.sessionDelete],
  turn: [FEATURES.turn.probe, PATHS.turns, PATHS.turnDelete],
  restart: [FEATURES.restart.probe, PATHS.restart, PATHS.shutdown],
  notify: [FEATURES.notify.probe],
  cost: [FEATURES.cost.probe],
  approve: [FEATURES.approve.probe, PATHS.approveConfig],
}

/** webServer 注册用的键（`kind` 固定是 exact）。 */
const keyOf = (routePath) => `exact ${routePath}`

/**
 * 一个假「进程」：一个 webServer + 一个工具注册表。
 *
 * 同一个 `(kind, path)` 注册两次 → 像真宿主一样抛错；同一份工具注册两次也一样。
 * 这样「没有重复注册」只要 apply 不炸就算证到一半，另一半由下面的键集合断言补齐。
 */
function makeSystem() {
  const routes = new Map()
  const order = []
  const tools = []
  const webServer = {
    host: '127.0.0.1',
    port: 3080,
    register(route) {
      assert.equal(route.kind, 'exact', '本插件只注册 exact 路由')
      const key = keyOf(route.path)
      if (routes.has(key)) throw new Error(`重复注册同一路由：${route.path}`)
      routes.set(key, route.handler)
      order.push(route.path)
      return () => routes.delete(key)
    },
  }
  const toolsService = {
    register(definition) {
      if (tools.some((entry) => entry.name === definition.name)) {
        throw new Error(`重复注册同一工具：${definition.name}`)
      }
      tools.push(definition)
      return () => {}
    },
  }
  return { routes, order, tools, toolsService, webServer }
}

/**
 * 造一条「插件行」的 ctx：记账 `effect`（= 注册 / 订阅）与 `on`，其余服务按名字现查。
 *
 * `services` 里额外给的会在 `ctx.get(name)` 时返回（例如假 loader / 假 appReady）。
 */
function makeRow(system, services = {}) {
  const effects = []
  const events = []
  /** 这个假 ctx 被 `provide()` 登记过的服务（真宿主由 cordis 的 reflect 层维护）。 */
  const provided = { ...services }
  const ctx = {
    effect(fn, label) {
      effects.push(label ?? '')
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(name) {
      events.push(name)
    },
    get(name) {
      if (name === 'webServer') return system.webServer
      if (name === 'tools') return system.toolsService
      return provided[name]
    },
    /** 真 cordis 是 `ctx.provide(name, value)`；这里只登记，够组件行 `get` 到。 */
    async provide(name, value) {
      effects.push(`ctx.provide(${JSON.stringify(name)})`)
      provided[name] = value
    },
    webServer: system.webServer,
    logger: { error: () => {}, warn: () => {}, debug: () => {} },
  }
  return { ctx, effects, events }
}

/**
 * 模拟真宿主的装配：主行先 apply（提供本体服务），再 apply 组件行。
 *
 * 组件行 `inject` 本体服务，所以这个顺序在真进程里由 cordis 保证；离线测试里要自己摆。
 */
async function withCore(system, services = {}) {
  const core = makeRow(system, services)
  main.apply(core.ctx, { approval: 'ask' }, services)
  await Promise.resolve()
  return core
}

/** 调一次路由（默认 GET），返回 `{ status, body }`。 */
async function callRoute(system, routePath, { method = 'GET', body = '' } = {}) {
  const req = Readable.from(body === '' ? [] : [Buffer.from(body)])
  req.method = method
  req.url = routePath
  req.headers = {
    host: '127.0.0.1:3080',
    origin: 'http://127.0.0.1:3080',
    'content-type': 'application/json',
  }
  let status
  let text
  const res = { writeHead: (code) => { status = code }, end: (chunk) => { text = chunk } }
  await system.routes.get(keyOf(routePath))(req, res)
  return { status, body: JSON.parse(text) }
}

/** 造一个临时 DSH_HOME（热重启那部分要读状态目录，绝不能碰真实的）。 */
function tempHome(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-control-features-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/**
 * 假的「插件行环境」：热重启那一组要 `appReady` 才不落回定时器，`dshHome` 指向临时目录。
 *
 * 给一个 `onReady`（不回调）就等于「应用还没就绪」：不会真的去投递续作、也不会碰盘。
 *
 * `core: true`（缺省）时额外注入**本体服务**——真进程里那是主行 `provide` 出来的，组件行
 * `inject` 它；离线测试里由这里手给，`core: false` 用来模拟「主行被关掉」。
 */
function rowEnv(home, extra = {}) {
  const { core = true, ...rest } = extra
  return {
    dshHome: home,
    appReady: { onReady: () => {} },
    ...(core ? { [CORE_SERVICE]: { coreConfig: () => undefined } } : {}),
    ...rest,
  }
}

// ---------------------------------------------------------------------------
// 1. 五个子插件各自单独存在
// ---------------------------------------------------------------------------

test('只加载 session 子插件：只注册它自己那三条路由，别的路径一个都没有', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = rowEnv(tempHome(t))
  const row = makeRow(system, env)

  sessionRow.apply(row.ctx, undefined, env)

  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.session.map(keyOf).sort())
  assert.deepEqual(row.effects.map((label) => label.replace(/^dsh-agent-control: /, '')).sort(),
    [
      'claim session',
      `GET ${FEATURES.session.probe}`,
      `GET ${PATHS.sessions}`,
      `POST ${PATHS.sessionDelete}`,
    ].sort(),
    '三条路由各一条 effect（disposer 交给 ctx.effect）+ 一条认领释放（fiber 卸载时释放）')
  // 别的组件的路由与工具一个都没有：单独装一行不会顺手带出别的东西。
  for (const routePath of [...ROUTES.turn, ...ROUTES.restart, ...ROUTES.notify, ...ROUTES.cost, ...ROUTES.approve]) {
    assert.equal(system.routes.has(keyOf(routePath)), false, `不该有 ${routePath}`)
  }
  assert.deepEqual(system.tools, [])
  assert.deepEqual(row.events, [], '这一组不订阅任何宿主事件')
})

test('只加载 turn 子插件：只注册它自己那三条路由', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = rowEnv(tempHome(t))
  turnRow.apply(makeRow(system, env).ctx, undefined, env)
  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.turn.map(keyOf).sort())
  assert.deepEqual(system.tools, [])
})

test('只加载 restart 子插件：三条路由 + restart_harness 工具一次', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)

  restartRow.apply(makeRow(system, rowEnv(home)).ctx, undefined, rowEnv(home))

  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.restart.map(keyOf).sort())
  assert.deepEqual(system.tools.map((definition) => definition.name), ['restart_harness'])
  assert.equal(system.routes.has(keyOf(PATHS.turns)), false, 'turn 组件的路由不该出现')
})

test('只加载 notify 子插件：只有那一条只读探针，没有 POST 路由、没有工具', async (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = rowEnv(tempHome(t))
  const row = makeRow(system, env)

  notifyRow.apply(row.ctx, undefined, env)

  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.notify.map(keyOf).sort())
  assert.deepEqual(row.effects.map((label) => label.replace(/^dsh-agent-control: /, '')).sort(),
    ['claim notify', `GET ${FEATURES.notify.probe}`].sort(),
    '一条探针一条 effect（disposer 交给 ctx.effect）+ 一条认领释放')

  const probe = await callRoute(system, FEATURES.notify.probe)
  assert.equal(probe.status, 200)
  assert.deepEqual(probe.body, { ok: true, enabled: true })
  assert.equal((await callRoute(system, FEATURES.notify.probe, { method: 'POST' })).status, 405,
    '这一行没有任何状态变更入口，探针只读')
  assert.deepEqual(system.tools, [], '铃声在浏览器里合成，不需要模型工具')
  assert.deepEqual(row.events, [], '这一组不订阅任何宿主事件')
  assert.equal(system.routes.has(keyOf(FEATURES.cost.probe)), false, '★ 独立开关：notify 行不顺手带出 cost 行')
})

test('只加载 cost 子插件：只有那一条只读探针，没有 POST 路由、没有工具', async (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = rowEnv(tempHome(t))
  const row = makeRow(system, env)

  costRow.apply(row.ctx, undefined, env)

  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.cost.map(keyOf).sort())
  assert.deepEqual(row.effects.map((label) => label.replace(/^dsh-agent-control: /, '')).sort(),
    ['claim cost', `GET ${FEATURES.cost.probe}`].sort(),
    '一条探针一条 effect（disposer 交给 ctx.effect）+ 一条认领释放')

  const probe = await callRoute(system, FEATURES.cost.probe)
  assert.equal(probe.status, 200)
  assert.deepEqual(probe.body, { ok: true, enabled: true })
  assert.equal((await callRoute(system, FEATURES.cost.probe, { method: 'POST' })).status, 405,
    '这一行没有任何状态变更入口，探针只读')
  assert.deepEqual(system.tools, [], '花费在浏览器里算，不需要模型工具')
  assert.deepEqual(row.events, [], '这一组不订阅任何宿主事件')
  assert.equal(system.routes.has(keyOf(FEATURES.notify.probe)), false, '★ 独立开关：cost 行不顺手带出 notify 行')
})

test('组件的只读探针：只读、200、`{ ok: true, enabled: true }`，且不接受 POST', async (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = rowEnv(tempHome(t))
  sessionRow.apply(makeRow(system, env).ctx, undefined, env)

  const probe = await callRoute(system, FEATURES.session.probe)
  assert.equal(probe.status, 200)
  assert.deepEqual(probe.body, { ok: true, enabled: true })

  const wrongMethod = await callRoute(system, FEATURES.session.probe, { method: 'POST' })
  assert.equal(wrongMethod.status, 405, '探针只读：别的 405')
})

// ---------------------------------------------------------------------------
// 2. 主入口（只有一行 agent-control 的旧 profile）
// ---------------------------------------------------------------------------

test('主入口：六个组件共 13 条路由各一次（含六条探针），工具一次，没有重复注册', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)
  const host = rowEnv(home)

  main.apply(makeRow(system, host).ctx, { approval: 'ask' }, host)

  const expected = [
    ...ROUTES.session,
    ...ROUTES.turn,
    ...ROUTES.restart,
    ...ROUTES.notify,
    ...ROUTES.cost,
    ...ROUTES.approve,
  ].map(keyOf).sort()
  assert.deepEqual([...system.routes.keys()].sort(), expected)
  assert.equal(expected.length, 13)
  assert.deepEqual(system.tools.map((definition) => definition.name), ['restart_harness'])
})

test('主入口重复 apply（同一个 ctx）：认领表挡住第二次，不抛错也不重复注册', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)
  const host = rowEnv(home)
  const row = makeRow(system, host)

  main.apply(row.ctx, { approval: 'ask' }, host)
  const before = [...system.routes.keys()].sort()
  assert.doesNotThrow(() => main.apply(row.ctx, { approval: 'ask' }, host), '★ 重复 apply 不该撞上 register 的重复检查')
  assert.deepEqual([...system.routes.keys()].sort(), before)
  assert.equal(system.tools.length, 1)
})

test('主入口 + 五个子插件行（六行都在的真实配置）：每条路由仍只注册一次', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)
  // 假 loader：六行都在。主入口见到某个组件行存在时让开，由那一行自己装。
  const loader = {
    entries: () => [
      { options: { name: 'dsh-agent-control' } },
      { options: { name: FEATURES.session.plugin } },
      { options: { name: FEATURES.turn.plugin } },
      { options: { name: FEATURES.restart.plugin } },
      { options: { name: FEATURES.notify.plugin } },
      { options: { name: FEATURES.cost.plugin } },
      { options: { name: FEATURES.approve.plugin } },
    ],
  }
  const env = rowEnv(home, { loader })

  main.apply(makeRow(system, env).ctx, { approval: 'ask' }, env)
  sessionRow.apply(makeRow(system, env).ctx, undefined, undefined)
  turnRow.apply(makeRow(system, env).ctx, undefined, undefined)
  restartRow.apply(makeRow(system, env).ctx, undefined, env)
  notifyRow.apply(makeRow(system, env).ctx, undefined, env)
  costRow.apply(makeRow(system, env).ctx, undefined, env)
  approveRow.apply(makeRow(system, env).ctx, undefined, env)

  const expected = [
    ...ROUTES.session,
    ...ROUTES.turn,
    ...ROUTES.restart,
    ...ROUTES.notify,
    ...ROUTES.cost,
    ...ROUTES.approve,
  ].map(keyOf).sort()
  assert.deepEqual([...system.routes.keys()].sort(), expected, '★ 13 条路由，一条不多一条不少')
  assert.deepEqual(system.tools.map((definition) => definition.name), ['restart_harness'], '★ 工具也只注册一次')
})

test('审批策略的来源：以自己那一行为准，没写则回退主行的配置（旧配置写在主行上）', async (t) => {
  // 组件拆行之后 `approval` 多了个去处：热重启那一行。旧 profile 里它写在主行上，所以
  // 「子行没写 → 回退主行」这条链必须真的通到 deps 里，否则用户升级后 `approval: auto`
  // 会被静默忽略、每次重启都弹审批（配置漂移且不报错）。
  const readApproval = async ({ rowConfig, coreConfig, applyCore = false } = {}) => {
    resetFeatureClaimsForTest()
    const system = makeSystem()
    // 「主行 + 热重启行」都在的真实部署：loader 里必须真的能看到那一行，主入口才会让开
    // （它是按「行在不在」让开的，见 host-wiring 的 hasOwnRow）。
    const env = rowEnv(tempHome(t), applyCore ? { loader: { entries: () => [{ options: { name: FEATURES.restart.plugin } }] } } : {})
    if (applyCore) {
      // 走**真实装配顺序**：主入口先 apply（此刻 loader 里已有热重启那一行 → 它让开），再由那一行 apply。
      main.apply(makeRow(system, env).ctx, coreConfig, env)
      restartRow.apply(makeRow(system, env).ctx, rowConfig, env)
    } else {
      // 只有那一行（它的 apply 里没有主行记录可用，缺省值必须仍然是对的）。
      restartRow.apply(makeRow(system, env).ctx, rowConfig, env)
    }
    const status = await callRoute(system, PATHS.restartStatus)
    assert.equal(status.status, 200)
    return status.body.approvalMode
  }

  assert.equal(await readApproval(), 'ask', '两边都没写 → 缺省走审批')
  assert.equal(await readApproval({ rowConfig: { approval: 'auto' } }), 'auto', '这一行自己写的说了算')
  assert.equal(await readApproval({ rowConfig: { approval: 'ask' } }), 'ask')
  assert.equal(await readApproval({ rowConfig: { approval: 'never' } }), 'ask', '写坏的词回退缺省')
  assert.equal(await readApproval({ coreConfig: { approval: 'auto' }, applyCore: true }), 'auto', '★ 主行代装时用主行那份')
  assert.equal(await readApproval({ coreConfig: { approval: 'never' }, applyCore: true }), 'ask', '主行写坏了 → 缺省 ask')
  // ⚠️ 真实装配顺序里主入口先 apply，所以「主行与子行都写了」的情形必须在这里对照：
  // 拿不到 loader 的部署（= 主入口代装全部）与六行都在的部署，行为都要说得通。
  assert.equal(
    await readApproval({ rowConfig: { approval: 'ask' }, coreConfig: { approval: 'auto' } }),
    'ask',
    '★ 只有子行时以子行为准',
  )
  assert.equal(
    await readApproval({ rowConfig: { approval: 'ask' }, coreConfig: { approval: 'auto' }, applyCore: true }),
    'ask',
    '★ 六行都在（主入口让开、子行做主）同样以子行为准——不能让主行的旧值把它盖掉',
  )
})

// ---------------------------------------------------------------------------
// 3. 「按行构建」：主入口见到某个组件行存在时让开（否则插件列表里的开关不起作用）
// ---------------------------------------------------------------------------

test('主入口：某个组件行存在时让开——那一行被关掉时它也不会被主入口偷偷装回来', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)
  // 会话那一行存在且**已被关掉**（插件列表里的开关就是往 patch 里写 disabled: true）。
  const loader = {
    entries: () => [{ options: { name: FEATURES.session.plugin, disabled: true } }],
  }
  const env = rowEnv(home, { loader })

  main.apply(makeRow(system, env).ctx, { approval: 'ask' }, env)

  for (const routePath of ROUTES.session) {
    assert.equal(system.routes.has(keyOf(routePath)), false, `★ 会话组件由那一行负责，主入口不该代装 ${routePath}`)
  }
  const expected = [...ROUTES.turn, ...ROUTES.restart, ...ROUTES.notify, ...ROUTES.cost, ...ROUTES.approve].map(keyOf).sort()
  assert.deepEqual([...system.routes.keys()].sort(), expected, '其余五个组件照常装上')
})

test('主入口：loader 服务拿不到时按「没有自己那一行」处理（旧行为，不静默丢功能）', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)

  // 不给 loader 服务（terminal-only / 别的部署）：保守的一侧是「照旧全装」——
  // 查不到行的信息不该让全部功能消失，重复注册由认领表挡住。
  main.apply(makeRow(system, rowEnv(home)).ctx, { approval: 'ask' }, rowEnv(home))

  assert.equal(system.routes.size, 13)
})

// ---------------------------------------------------------------------------
// 3.5 总闸：本体服务不在（= 主行被关掉）时，组件一个路由都不注册
// ---------------------------------------------------------------------------

test('主行不在（本体服务拿不到）⇒ 组件行零注册、零订阅', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)

  for (const [name, row] of [
    ['session', sessionRow],
    ['turn', turnRow],
    ['restart', restartRow],
    ['notify', notifyRow],
    ['cost', costRow],
    ['approve', approveRow],
  ]) {
    const env = rowEnv(home, { core: false })   // 主行被关掉：本体服务不存在
    const target = makeRow(system, env)
    row.apply(target.ctx, undefined, env)
    assert.deepEqual(target.effects, [], `${name}：本体不在时不该注册任何东西`)
    assert.deepEqual(target.events, [], `${name}：本体不在时不该订阅任何事件`)
  }
  assert.equal(system.routes.size, 0, '★ 一个路由都不该有')
  assert.deepEqual(system.tools, [], '重启工具也不该注册')
})

test('五个组件行都声明了 inject 本体服务（真进程里靠这条停在 pending）', () => {
  for (const [name, row] of [
    ['session', sessionRow],
    ['turn', turnRow],
    ['restart', restartRow],
    ['notify', notifyRow],
    ['cost', costRow],
  ]) {
    assert.ok(Array.isArray(row.inject), `${name} 没有 inject 声明`)
    assert.ok(row.inject.includes(CORE_SERVICE), `${name} 的 inject 缺少 ${CORE_SERVICE}`)
    assert.ok(row.inject.includes('webServer'), `${name} 的 inject 缺少 webServer`)
  }
})

// ---------------------------------------------------------------------------
// 4. config.enabled: false
// ---------------------------------------------------------------------------

test('config.enabled: false ⇒ 那个子插件零注册、零订阅、也不抛错', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const home = tempHome(t)

  for (const row of [sessionRow, turnRow, restartRow, notifyRow, costRow, approveRow]) {
    const target = makeRow(system)
    assert.doesNotThrow(() => row.apply(target.ctx, { enabled: false }, rowEnv(home)))
    assert.deepEqual(target.effects, [], `${row.name} 关掉时不该注册任何东西`)
    assert.deepEqual(target.events, [], `${row.name} 关掉时不该订阅任何事件`)
  }
  assert.equal(system.routes.size, 0)
  assert.deepEqual(system.tools, [])
})

test('只有明确的 false 才算关：写成字符串 "false" 之类照旧启用（宁可多装一个组件）', (t) => {
  resetFeatureClaimsForTest()
  const system = makeSystem()
  const env = { ...rowEnv(tempHome(t)), core: true }

  sessionRow.apply(makeRow(system, env).ctx, { enabled: 'false' }, env)

  assert.deepEqual([...system.routes.keys()].sort(), ROUTES.session.map(keyOf).sort())
})

// ---------------------------------------------------------------------------
// 5. cordis.patch.yml 与 package.json 的 exports（纯解析，不起真实 loader）
// ---------------------------------------------------------------------------

/**
 * 极简解析：本仓库的 patch 只用到「`- id: x` 后面跟 `name: y`」这一种形状，
 * 所以这里不引 YAML 解析器（本仓库没有依赖，也不该为一条测试引入）。
 */
function parseRows(text) {
  const rows = []
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const idMatch = /^\s*-\s*id:\s*([^\s#]+)\s*$/.exec(raw)
    if (idMatch !== null) {
      current = { id: idMatch[1], name: undefined, config: {} }
      rows.push(current)
      continue
    }
    const nameMatch = /^\s*name:\s*['"]?([^\s'"#]+)['"]?\s*$/.exec(raw)
    if (nameMatch !== null && current !== null && current.name === undefined) {
      current.name = nameMatch[1]
      continue
    }
    const approvalMatch = /^\s*approval:\s*([^\s#]+)\s*$/.exec(raw)
    if (approvalMatch !== null && current !== null) current.config.approval = approvalMatch[1]
  }
  return rows.filter((row) => row.name !== undefined)
}

test('cordis.patch.yml：七行的 id 唯一、name 能在 package.json 的 exports 里解析', async () => {
  const root = process.cwd()
  const rows = parseRows(readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8'))
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

  assert.deepEqual(rows.map((row) => row.id), [
    'agent-control',
    'agent-control-session',
    'agent-control-turn',
    'agent-control-restart',
    'agent-control-notify',
    'agent-control-cost',
    'agent-control-approve',
  ], '七行的顺序与 id')
  assert.equal(new Set(rows.map((row) => row.id)).size, 7, '行 id 必须唯一')
  assert.equal(new Set(rows.map((row) => row.name)).size, 7, '行 name 必须唯一')

  // 主行不许改名：升级时 profile 里那条同 id 的行会失配（见 AGENTS.md 3.10）。
  assert.equal(rows[0].name, 'dsh-agent-control')
  assert.equal(rows[0].config.approval, 'ask')
  assert.deepEqual(rows.slice(1).map((row) => row.name), [
    'dsh-agent-control/session',
    'dsh-agent-control/turn',
    'dsh-agent-control/restart',
    'dsh-agent-control/notify',
    'dsh-agent-control/cost',
    'dsh-agent-control/approve',
  ])

  /** 把插件行的模块名解析到本包 exports 里的文件。 */
  const resolveSpecifier = (spec) => {
    if (spec === pkg.name) return pkg.exports['.']
    if (!spec.startsWith(`${pkg.name}/`)) return undefined
    return pkg.exports[`./${spec.slice(pkg.name.length + 1)}`]
  }

  for (const row of rows) {
    const target = resolveSpecifier(row.name)
    assert.ok(typeof target === 'string', `package.json 的 exports 要让 ${row.name} 可解析`)
    const file = path.resolve(root, target)
    assert.equal(existsSync(file), true, `${row.name} 指向的文件要真的存在：${target}`)
    // 行名与该模块自己导出的 `name` 必须一致（与 cordis 行 id / loader id 同一套约定）。
    const mod = await import(pathToFileURL(file).href)
    assert.equal(mod.name, row.name, `${target} 导出的 name 要与行名一致`)
    assert.equal(typeof mod.apply, 'function', `${target} 要导出 apply`)
    assert.equal(fileURLToPath(pathToFileURL(file)) !== '', true)
  }
})

test('六个子插件导出的 name 就是 patch 行里的模块名（供 loader 认行）', () => {
  assert.equal(sessionRow.name, FEATURES.session.plugin)
  assert.equal(turnRow.name, FEATURES.turn.plugin)
  assert.equal(restartRow.name, FEATURES.restart.plugin)
  assert.equal(notifyRow.name, FEATURES.notify.plugin)
  assert.equal(costRow.name, FEATURES.cost.plugin)
  assert.equal(approveRow.name, FEATURES.approve.plugin)
  assert.equal(main.name, 'dsh-agent-control')
})
