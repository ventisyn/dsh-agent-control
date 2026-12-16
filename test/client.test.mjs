/**
 * 浏览器端 bundle 的离线测试。
 *
 * 目的不是渲染像素，而是抓住三类**上线后很难发现**的失败：
 *  1. factory 里 `require(...)` 解构出来的导出名不存在（真发生过：一个图标名不对，
 *     报错被槽位错误边界吞掉，界面上只是「什么都不出现」）；
 *  2. 组件在模块初始化阶段求值 hooks（`React.useState(...)` 写在 IIFE 顶层），
 *     整个 bundle 直接加载失败；
 *  3. 槽位注册形状不对（list 槽位缺 `id`），注册静默无效。
 *
 * ⚠️ `apply` 是 **async** 的：它要先把各组件可用性探针拉完才注册槽位（先探测、后注册——
 * 已经注册的槽位无法在运行中卸载）。所以每个用例都要 `await` 它，否则会看到「一个都没注册」。
 *
 * 这里**真的执行 client.js**：桩掉 `window` 与 `MutationObserver`，`react` 用一个
 * 会记账的替身——每个组件都被实际调用一次，所以「组件里引用了不存在的东西」
 * 会当场抛出来。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

/** 记录 primitives 被解构了哪些导出，用来断言图标名确实存在。 */
const primitivesAccess = []
const requireCalls = []
/** 组件渲染期间记录的 hook 调用。 */
const hookCalls = []
/** 最近一次 useEffect 返回的清理函数。 */
let lastCleanup
/** 渲染期间派发的删除请求。 */
const dispatched = []
/** 派发过的事件类型（`dispatched` 只记 detail，重启事件没有 detail）。 */
const dispatchedTypes = []

const loaded = { id: undefined, apply: undefined, inject: undefined }

/**
 * 取 bundle 暴露的 `syncTurnRows`。
 *
 * 必须在 `load()` **之后**才读：bundle 是先调用 `window.__ModuleLoader__.load(...)`，
 * 再把自己的排障抓手挂到 window 上的，所以 `load()` 内部读不到。
 */
function syncTurnRows() {
  const expose = globalThis.window.__dshBesket
  assert.ok(expose, 'bundle 必须暴露排障抓手 window.__dshBesket')
  assert.equal(typeof expose.syncTurnRows, 'function', '抓手要提供 syncTurnRows 供排障与测试使用')
  return expose.syncTurnRows
}

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded.id = spec.id
      const exports = spec.factory(makeRequire())
      loaded.apply = exports.apply
      loaded.inject = exports.inject
    },
  },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent(event) {
    dispatched.push(event.detail)
    dispatchedTypes.push(event.type)
  },
  location: { reload() {} },
}

Object.defineProperty(globalThis, 'navigator', {
  value: { languages: ['zh-CN'], language: 'zh-CN' },
  configurable: true,
  writable: true,
})

globalThis.MutationObserver = class {
  observe() {}

  disconnect() {}
}
globalThis.CustomEvent = class {
  constructor(type, init) {
    this.type = type
    this.detail = init?.detail
  }
}
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ ok: true, sessions: [], turns: [] }),
})

/** 记录每次 fetch 的 URL 与请求体，供「广播」「失效」这类测试断言。 */
const fetchLog = []

/** 记录 useRef 造出来的 ref 对象，测试可以往里塞假 DOM 节点。 */
const refRegistry = {
  created: [],
  /**
   * 在 `useRef` 返回**之前**调用的钩子。
   *
   * 组件里的隐藏逻辑是 `useEffect` 里读 `ref.current`，而 `useEffect` 紧接着 `useRef` 执行；
   * 等组件函数返回后再塞值就晚了（那次 effect 已经提前 return）。所以窗口就在这一刻。
   */
  onNext: null,
}

/** 把微任务队列跑干净——bundle 里的隐藏逻辑是异步的。 */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 按组件函数记忆 useState 的值。
 *
 * 不这么做的话 `setTarget(...)` 是个空操作，弹窗永远停在「没有目标」，
 * 「确认删除 → 广播」这条真实路径就根本测不到。
 */
const stateSlots = new Map()
const STATE_SETTER = Symbol('fake-state-setter')

/** 记账用的 React 替身：只实现组件真正用到的那部分。 */
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useCallback(fn, deps) {
    hookCalls.push('useCallback')
    return fn
  },
  useEffect(effect, deps) {
    hookCalls.push('useEffect')
    lastCleanup = effect()
    return lastCleanup
  },
  useMemo(fn, deps) {
    hookCalls.push('useMemo')
    return fn()
  },
  useRef(initial) {
    hookCalls.push('useRef')
    const ref = { current: initial }
    refRegistry.created.push(ref)
    if (typeof refRegistry.onNext === 'function') refRegistry.onNext(ref)
    return ref
  },
  useState(initial) {
    hookCalls.push('useState')
    // 按「组件函数 + **本次渲染内的**序号」记住值。
    // 序号必须每次渲染归零：用 slots.length 当索引的话，每次渲染都会新开一个槽，
    // setState 永远改不到「下一次渲染读的那个槽」，状态就永远不生效。
    const slots = stateSlots.get(currentComponent) ?? []
    const index = hookIndex
    hookIndex += 1
    // ⚠️ 判断「这个槽还没建过」必须用**下标是否越界**，不能用 `=== undefined`：
    // `useState()` 不传初始值时值本来就是 undefined，用后者会把已存在的槽反复重置，
    // setState 的效果下一轮渲染就被抹掉（这个坑真实踩过，排查花了不少时间）。
    if (index >= slots.length) {
      slots.push({ value: typeof initial === 'function' ? initial() : initial })
    }
    stateSlots.set(currentComponent, slots)
    // 真正写回状态槽（只有 flushUpdates 会调用它）。
    const commit = (next) => {
      slots[index].value = typeof next === 'function' ? next(slots[index].value) : next
    }
    const setter = (next) => {
      // 只挂起，不立刻写：同一批里对同一个槽的多次更新，只有最后一次生效。
      pendingUpdates.set(setter, { commit, next })
    }
    setter[STATE_SETTER] = true
    // 关键：在这里就登记 setter。
    // 组件返回 null（弹窗没有目标时就是这样）的话，setter 根本不在返回的树里，
    // 「从树里收集 setter」会一个都收不到。
    currentSetters.push(setter)
    return [slots[index].value, setter]
  },
}

const primitivesStub = {
  get IconTrashOutlineRegular() {
    // 记账一次即可：这个 getter 会被反复读取，重复记录会让断言变成「读了几次」而不是「用了什么」。
    if (!primitivesAccess.includes('IconTrashOutlineRegular')) primitivesAccess.push('IconTrashOutlineRegular')
    return function IconTrashOutlineRegular(props) {
      return { type: 'icon-trash', props }
    }
  },
  get MenuItemButton() {
    if (!primitivesAccess.includes('MenuItemButton')) primitivesAccess.push('MenuItemButton')
    return function MenuItemButton(props) {
      return { type: 'menu-item-button', props }
    }
  },
  get Tooltip() {
    if (!primitivesAccess.includes('Tooltip')) primitivesAccess.push('Tooltip')
    return function Tooltip(props) {
      return { type: 'tooltip', props }
    }
  },
  get RiskConfirmation() {
    if (!primitivesAccess.includes('RiskConfirmation')) primitivesAccess.push('RiskConfirmation')
    return function RiskConfirmation(props) {
      return { type: 'risk-confirmation', props }
    }
  },
  get Modal() {
    if (!primitivesAccess.includes('Modal')) primitivesAccess.push('Modal')
    return function Modal(props) {
      return { type: 'modal-primitive', props }
    }
  },
  get Button() {
    if (!primitivesAccess.includes('Button')) primitivesAccess.push('Button')
    return function Button(props) {
      return { type: 'button-primitive', props }
    }
  },
  get Switch() {
    if (!primitivesAccess.includes('Switch')) primitivesAccess.push('Switch')
    // 原生开关是普通函数组件（不是 forwardRef），签名 `{ checked, onChange, label, ... }`，
    // `onChange` 交出新值。替身保持同样的形状，调用方写一份逻辑就能两边通用。
    return function Switch(props) {
      return { type: 'switch-primitive', props }
    }
  },
  get IconRefreshOutlineRegular() {
    if (!primitivesAccess.includes('IconRefreshOutlineRegular')) primitivesAccess.push('IconRefreshOutlineRegular')
    return function IconRefreshOutlineRegular(props) {
      return { type: 'icon-refresh', props }
    }
  },
}

/** 记录注册进来的槽位条目。 */
const registrations = []
/** ctx.inject（服务延迟注入）声明的名字。 */
const serviceInjections = []
/** ctx.slots.inject（槽位延迟注入）声明的名字。 */
const slotInjections = []
/** ctx.contextMenus.register 收到的菜单贡献。 */
const menuContributions = []
/** 当前正在渲染的组件函数——假 React 靠它区分不同组件各自的 state。 */
let currentComponent = null
/** 本次渲染内已用掉的 useState 槽位数（每次渲染归零）。 */
let hookIndex = 0
/** 本次渲染创建的 setter（在 `useState` 里登记，不依赖返回的树）。 */
let currentSetters = []
/**
 * 待应用的更新队列，按 setter 去重，只保留**最后一次**的值。
 *
 * ⚠️ 这是这块测试替身最容易写错的地方。真实 React 里「事件 → setState → 重渲染」，
 * 组件每次渲染都会生成新的处理函数闭包，**旧闭包里的 setState 会读到它那一轮的快照**。
 * 早先的实现把所有 setter 无条件重放一遍，于是上一轮 `close()` 里的 `setTarget(null)`
 * 会把刚设好的目标又抹掉——测试里看到的现象是「弹窗拿到目标后又变回空」。
 * 按「最后一次写入生效」合并，才和真实行为一致。
 */
const pendingUpdates = new Map()

/** 把待应用的更新写回状态槽（模拟 React 提交一次渲染）。 */
function flushUpdates() {
  // 先用快照再清空：`commit` 不会重新入队，但保持这个习惯避免嵌套修改。
  const queued = [...pendingUpdates.values()]
  pendingUpdates.clear()
  for (const { commit, next } of queued) commit(next)
}

/** 渲染一个组件（假渲染：直接调用函数）。 */
function renderComponent(component, props) {
  currentComponent = component
  hookIndex = 0
  currentSetters = []
  try {
    return component(props)
  } finally {
    currentComponent = null
  }
}

/**
 * 反复渲染并把产生的 setter 作用一遍，直到连续两轮结果一致。
 *
 * 真实渲染里 `setState` 会触发重渲染，假 React 不会。这样处理后，测试才能看到
 * 「事件处理里 setState 之后」的界面——例如弹窗从「没有目标」变成「有确认按钮」。
 */
function renderUntilStable(component, props, maxRounds = 6) {
  flushUpdates()
  let tree = renderComponent(component, props)
  for (let round = 0; round < maxRounds; round += 1) {
    if (pendingUpdates.size === 0) return tree
    flushUpdates()
    const next = renderComponent(component, props)
    if (sameTree(next, tree)) return next
    tree = next
  }
  return tree
}

/**
 * 比较两棵假元素树是否「实质相同」。
 *
 * 不能用 `JSON.stringify`：函数值会被丢掉，于是「目标变了」这种差异看不见。
 */
function sameTree(left, right) {
  if (left === right) return true
  if (left === null || right === null || left === undefined || right === undefined) return false
  if (typeof left !== 'object' || typeof right !== 'object') return false
  if (left.type !== right.type) return false
  const leftKeys = Object.keys(left.props ?? {})
  const rightKeys = Object.keys(right.props ?? {})
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (typeof left.props[key] === 'function' || typeof right.props[key] === 'function') {
      if (typeof left.props[key] !== typeof right.props[key]) return false
      continue
    }
    if (JSON.stringify(left.props[key]) !== JSON.stringify(right.props[key])) return false
  }
  const leftChildren = Array.isArray(left.children) ? left.children : []
  const rightChildren = Array.isArray(right.children) ? right.children : []
  if (leftChildren.length !== rightChildren.length) return false
  return leftChildren.every((child, index) => sameTree(child, rightChildren[index]))
}

function makeRequire() {
  return (specifier) => {
    requireCalls.push(specifier)
    if (specifier === 'react') return fakeReact
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    throw new Error(`client.js 请求了未声明的模块：${specifier}`)
  }
}

// 记账 fetch：bundle 通过它读会话列表与已删轮次。
globalThis.fetch = async (url, init) => {
  fetchLog.push({ url: String(url), body: init?.body })
  return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [], turns: [] }) }
}

await import(pathToFileURL(path.join(process.cwd(), 'client.js')).href)

test('bundle 用插件 id 注册，并导出 apply / inject', () => {
  assert.equal(loaded.id, 'dsh-plugin-besket')
  assert.equal(typeof loaded.apply, 'function')
  assert.deepEqual(loaded.inject, ['slots', 'uiSession', 'uiSession.sessionStatus'])
})

test('factory 只 require 声明过的模块，且用到的导出名都取到了', () => {
  assert.deepEqual(requireCalls, ['react', '@deepseek-ai/dsh-client-ui-primitives'])
  assert.deepEqual(primitivesAccess.sort(), [
    'Button',
    'IconRefreshOutlineRegular',
    'IconTrashOutlineRegular',
    'MenuItemButton',
    'Modal',
    'RiskConfirmation',
    'Switch',
    'Tooltip',
  ])
})

test('apply 注册九条槽位条目（六个组件），且每个 list 槽位都带 id', async () => {
  await loaded.apply(makeContext())

  assert.deepEqual(slotInjections.sort(), [
    'contextMenu.icon',
    'conversation.chat.assistant-actions',
    // 轮次尾部两个条目：已删轮次的隐藏标记（turn）与每轮花费徽章（cost）。
    'conversation.chat.turnTail',
    'conversation.chat.turnTail',
    // 设置页四节：热重启（restart）、任务完成提醒（notify）、每轮花费（cost）与自动审批（approve）。
    'settings.section',
    'settings.section',
    'settings.section',
    'settings.section',
    'shell.overlay',
  ])
  assert.deepEqual(serviceInjections.sort(), ['locale', 'sessions'], '服务注入走 ctx.inject')

  assert.equal(registrations.length, 9)
  for (const entry of registrations) {
    assert.equal(entry.options.name, entry.name, 'register 的 name 必须与 inject 的槽位一致')
    if (entry.name === 'contextMenu.icon') {
      assert.equal(entry.options.key, 'besket.delete', 'keyed 槽位用 key')
    } else {
      assert.equal(typeof entry.options.id, 'string', `${entry.name} 是 list 槽位，必须有 id`)
      assert.ok(entry.options.id.length > 0)
    }
    assert.equal(typeof entry.component, 'function')
  }
  // 链式槽位才用 select；我们一个都不注册，避免注册形状错误。
  assert.equal(registrations.some((entry) => 'select' in entry.options), false)
})

test('两个轮次相关槽位都把 sessionId 注入给组件', async () => {
  await loaded.apply(makeContext())

  for (const name of ['conversation.chat.assistant-actions', 'conversation.chat.turnTail']) {
    const entry = registrations.find((item) => item.name === name)
    assert.equal(typeof entry.options.inject, 'function', `${name} 需要注入 sessionId`)
    assert.deepEqual(entry.options.inject('session-123'), { sessionId: 'session-123' })
  }
})

test('槽位条目 id 唯一且带插件前缀', async () => {
  await loaded.apply(makeContext())
  const ids = registrations
    .filter((entry) => entry.name !== 'contextMenu.icon')
    .map((entry) => entry.options.id)
  assert.equal(new Set(ids).size, ids.length, '条目 id 必须唯一')
  for (const id of ids) assert.match(id, /^besket-/, '条目 id 统一带插件前缀，便于排查冲突')
  const icon = registrations.find((entry) => entry.name === 'contextMenu.icon')
  assert.equal(icon.options.key, 'besket.delete', 'keyed 槽位的 key 也带插件前缀')
})

test('原生原语不可用时有兜底，且兜底仍要求显式勾选', () => {
  const exposes = globalThis.window.__dshBesket
  assert.ok(exposes, 'bundle 必须暴露排障抓手 window.__dshBesket')
  assert.equal(exposes.id, 'dsh-plugin-besket')

  const { FallbackTrashIcon, FallbackRiskConfirmation } = exposes.fallbacks
  assert.equal(typeof FallbackTrashIcon, 'function')
  assert.equal(typeof FallbackRiskConfirmation, 'function')

  // 图标：画出一个内联 svg，不依赖任何包。
  const icon = FallbackTrashIcon({ size: 16 })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 16)

  // 关闭时不渲染。
  assert.equal(FallbackRiskConfirmation({ open: false }), null)

  // 打开但未勾选：确认按钮必须禁用——这是这个兜底存在的唯一理由。
  const dialog = FallbackRiskConfirmation({
    open: true,
    title: '标题',
    description: '第一段\n\n第二段',
    acknowledgeLabel: '我明白',
    cancelLabel: '取消',
    confirmLabel: '删除',
    acknowledged: false,
    onAcknowledgedChange: () => {},
    onCancel: () => {},
    onConfirm: () => {},
  })
  const confirmButton = findElement(dialog, (element) => element.props?.['data-besket-confirm'] === '1')
  assert.ok(confirmButton, '兜底弹窗必须有一个确认按钮')
  assert.equal(confirmButton.props.disabled, true, '未勾选时确认按钮必须禁用')
  assert.deepEqual(confirmButton.children, ['删除'])

  // 勾选后可用。
  const ready = FallbackRiskConfirmation({
    open: true,
    title: '标题',
    description: '正文',
    acknowledgeLabel: '我明白',
    cancelLabel: '取消',
    confirmLabel: '删除',
    acknowledged: true,
    onAcknowledgedChange: () => {},
    onCancel: () => {},
    onConfirm: () => {},
  })
  const readyConfirm = findElement(ready, (element) => element.props?.['data-besket-confirm'] === '1')
  assert.equal(readyConfirm.props.disabled, false, '勾选后确认按钮应当可用')
})

/** 在假 React 元素树里找第一个满足条件的元素（避免在测试里写下标，那是脆的）。 */
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    const found = findElement(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

test('每个组件都能被构造出来（不依赖模块初始化阶段的 hooks）', async () => {
  await loaded.apply(makeContext())

  const props = {
    sessionId: 'session-1',
    displayTitle: '示例会话',
    messageId: 'msg-1',
    // 轮次尾部两个条目都要能构造：隐藏标记只用 turn 号，花费徽章还要读 turn-tail 的用量。
    turn: {
      turn: 2,
      data: {
        get: () => ({
          tokenUsage: {
            uncachedInputTokens: 1200,
            outputTokens: 400,
            routes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
          },
        }),
        source: () => undefined,
      },
    },
    useMenuOpenState: () => [true, () => {}],
    useSession: () => false,
  }

  for (const entry of registrations) {
    hookCalls.length = 0
    const tree = entry.component({ ...props, ...(entry.options.inject?.(props.sessionId) ?? {}) })
    // 弹窗没有激活的目标时返回 null，这是正常的；其余必须画出东西。
    if (entry.name === 'shell.overlay') {
      assert.equal(tree, null, '没有目标时弹窗不该渲染')
      continue
    }
    // contextMenu.icon 是原语图标组件（不依赖 hooks），只校验能画出来。
    if (entry.name === 'contextMenu.icon') {
      assert.notEqual(tree, null, '图标槽位应当渲染出内容')
      continue
    }
    // 花费徽章依赖 Chat 发布的精确用量；拿不到时按契约不渲染（这里给了用量，所以必须有东西）。
    if (entry.options.id === 'besket-turn-cost') {
      assert.notEqual(tree, null, '有 token 用量时应当渲染花费徽章')
      continue
    }
    assert.notEqual(tree, null, `${entry.name} 应当渲染出内容`)
    assert.ok(hookCalls.length > 0, `${entry.name} 应当调用 hooks`)
  }
})

test('弹窗监听删除请求事件，且在还没有目标时不渲染', async () => {
  const context = makeContext()
  await loaded.apply(context)

  // 监听必须在渲染之前装好，组件挂载时才收得到。
  const listeners = []
  globalThis.window.addEventListener = (type, handler) => listeners.push({ type, handler })
  globalThis.window.removeEventListener = () => {}

  const dialog = registrations.find((entry) => entry.name === 'shell.overlay')
  lastCleanup = undefined
  // 必须经由 renderComponent：假 React 靠它记录「现在在渲染谁」，
  // 直接 `dialog.component({})` 会让 useState 找不到状态槽。
  const tree = renderComponent(dialog.component, {})

  assert.equal(tree, null, '没有目标时弹窗不该渲染')
  assert.ok(listeners.length > 0, '弹窗必须监听删除请求事件')
  assert.equal(typeof lastCleanup, 'function', '监听必须在卸载时清理掉')
})

test('会话菜单删除项走 contextMenus 贡献：afterContent 页脚、排在归档（600）之后', async () => {
  await loaded.apply(makeContext())
  const contribution = menuContributions.find((item) => item.target === 'session')
  assert.ok(contribution, '必须往 session 目标贡献会话菜单项')
  assert.ok(contribution.order > 600, '官方归档项的 order 是 600；要排在归档下面就得更大')

  const actions = contribution.resolve({ sessionId: 'session-7', displayTitle: '要被删掉的会话' }, new AbortController().signal)
  assert.equal(actions.length, 1)
  const action = actions[0]
  assert.equal(action.afterContent, true, 'afterContent 才会进菜单页脚、落在归档下面')
  assert.equal(action.danger, true, '破坏性操作要用危险色')
  assert.equal(action.separatorBefore, true, '与普通操作之间要有分组细线')
  assert.deepEqual(action.icon, { key: 'besket.delete' })
  assert.equal(action.label, '删除会话…', '标签用当前语言的文案（mock 的 translate 没命中时退回内置中文）')

  dispatched.length = 0
  action.run()
  assert.deepEqual(dispatched.at(-1), {
    kind: 'session',
    sessionId: 'session-7',
    title: '要被删掉的会话',
  })
})

test('contextMenu.icon 槽位登记了删除项用的垃圾桶图标', async () => {
  await loaded.apply(makeContext())
  const icon = registrations.find((entry) => entry.name === 'contextMenu.icon')
  assert.ok(icon, '必须注册 contextMenu.icon 槽位')
  assert.equal(icon.options.key, 'besket.delete')
  assert.equal(typeof icon.component, 'function')
})

test('运行中的 assistant 按钮禁用且不派发请求', async () => {
  await loaded.apply(makeContext())

  dispatched.length = 0
  const entry = registrations.find((item) => item.name === 'conversation.chat.assistant-actions')

  // `useSession` 是**选择器**式 hook：组件会传一个 `(state) => ...` 进来。
  // 假实现必须把 selector 作用在假状态上，否则「运行中」这个分支永远测不到。
  const sessionWith = (running) => (selector) => selector({ running })

  const running = entry.component({ sessionId: 'session-9', messageId: 'msg-9', useSession: sessionWith(true) })
  // 这个按钮用 `aria-disabled` + 去掉 onClick 表达禁用（原生 button 的 disabled 会丢焦点行为）。
  const runningButton = findElement(running, (element) => element.props?.['aria-disabled'] === 'true')
  assert.ok(runningButton, '会话运行中时按钮应当标成 aria-disabled')
  assert.equal(runningButton.props.onClick, undefined, '禁用状态下不能挂点击处理')
  assert.equal(dispatched.length, 0, '禁用状态下不能派发删除请求')

  const idle = entry.component({ sessionId: 'session-9', messageId: 'msg-9', useSession: sessionWith(false) })
  const idleButton = findElement(idle, (element) => typeof element.props?.onClick === 'function')
  assert.ok(idleButton)
  idleButton.props.onClick()
  assert.deepEqual(dispatched.at(-1), {
    kind: 'turn',
    sessionId: 'session-9',
    assistantMessageId: 'msg-9',
  })
})

/**
 * 最近一次注入给 bundle 的假 sessions 服务。
 *
 * 「删除会话后是就地刷新还是整页重载」只能靠观察这个对象才知道：
 * 就地刷新 = 它的 `refresh()` 被调用，整页重载 = `window.location.reload()` 被调用。
 */
let lastSessionsService

/**
 * 造一个只实现 client.js 真正用到的那几个成员的假 ctx。
 *
 * @param {Record<string, unknown>} [services] - 要由 `ctx.get(name)` 直接给出的服务
 *   （例如 `uiWorkspace` / `workspaces`：删除后「切走」那一步要用）。
 * @param {{ throwing?: string[] }} [options] - `throwing` 里的名字会在**属性访问**时抛错，
 *   模拟 cordis 的 `cannot get property "…" without inject`（真机踩过一次）。
 */
function makeContext(services = {}, options = {}) {
  registrations.length = 0
  serviceInjections.length = 0
  slotInjections.length = 0
  menuContributions.length = 0
  stateSlots.clear()
  lastSessionsService = { refresh: () => { lastSessionsService.refreshed += 1 } }
  lastSessionsService.refreshed = 0
  const contextMenus = {
    register(input) {
      menuContributions.push(input)
      return () => {}
    },
  }
  const ctx = {
    get: (name) => (name === 'contextMenus' ? contextMenus : services[name]),
    inject(names, callback) {
      serviceInjections.push(...names)
      callback({
        locale: { register: () => () => {}, translate: (_ns, key) => key },
        sessions: lastSessionsService,
      })
    },
    effect: (fn) => {
      fn()
    },
    slots: {
      inject(name, callback) {
        slotInjections.push(name)
        callback()
      },
      register(options, component) {
        registrations.push({ name: options.name, options, component })
        return () => {}
      },
    },
  }
  for (const name of options.throwing ?? []) {
    Object.defineProperty(ctx, name, {
      get() {
        throw new Error(`cannot get property "${name}" without inject`)
      },
      configurable: true,
    })
  }
  return ctx
}

// ---------------------------------------------------------------------------
// 假 DOM：用于验证「隐藏已删轮次」的归属判定
// ---------------------------------------------------------------------------

/** 极简的 CSS 选择器匹配，只支持测试里用到的那种属性选择器。 */
function matchesSelector(node, selector) {
  const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector)
  if (attribute === null) return false
  const [, name, expected] = attribute
  const actual = node.attrs[name]
  if (actual === undefined) return false
  return expected === undefined || actual === expected
}

/** 造一个假元素；`querySelector(All)` 会走整棵子树，和真实 DOM 一致。 */
function makeElement(tag, attrs = {}) {
  const node = {
    tag,
    attrs: { ...attrs },
    children: [],
    parent: null,
    hidden: false,
    dataset: {},
    /** 假的行内样式表：淡出会往这里写 opacity / transition / transform。 */
    style: {},
    /** 假的属性表：淡出会写 aria-hidden。 */
    attrs: { ...attrs },
    setAttribute(name, value) {
      node.attrs[name] = value
    },
    removeAttribute(name) {
      delete node.attrs[name]
    },
    append(child) {
      child.parent = node
      node.children.push(child)
      return child
    },
    descendants() {
      const all = []
      for (const child of node.children) all.push(child, ...child.descendants())
      return all
    },
    matches(selector) {
      return matchesSelector(node, selector)
    },
    closest(selector) {
      let current = node
      while (current !== null) {
        if (matchesSelector(current, selector)) return current
        current = current.parent
      }
      return null
    },
    querySelector(selector) {
      return node.descendants().find((element) => matchesSelector(element, selector)) ?? null
    },
    querySelectorAll(selector) {
      return node.descendants().filter((element) => matchesSelector(element, selector))
    },
    get previousElementSibling() {
      if (node.parent === null) return null
      const siblings = node.parent.children
      const index = siblings.indexOf(node)
      return index > 0 ? siblings[index - 1] : null
    },
  }
  return node
}

/**
 * 造一个三轮会话的假列表，**按已核对的真实 DOM 契约**（`dsh-client-ui-chat` 的 `ChatNodeSeat`）：
 * 每个节点行都在一个 `[data-chat-flow]` 容器里，各自带 `data-chat-turn`（属于哪一轮）
 * 与 `data-chat-flow-kind`；只有该轮的尾巴行带 `data-turn-tail`。
 */
function makeTurnList() {
  const scope = makeElement('div', { 'data-chat-flow': '' })
  const turns = []
  for (const turn of [1, 2, 3]) {
    const question = scope.append(makeElement('div', {
      'data-chat-flow-kind': 'user',
      'data-chat-turn': String(turn),
      class: 'question',
    }))
    const answer = scope.append(makeElement('div', {
      'data-chat-flow-kind': 'turn-process',
      'data-chat-turn': String(turn),
      class: 'answer',
    }))
    const tail = scope.append(makeElement('div', {
      'data-chat-flow-kind': 'turn-tail',
      'data-chat-turn': String(turn),
      'data-turn-tail': String(turn),
      class: 'tail',
    }))
    const marker = tail.append(makeElement('span', { 'data-besket-deleted-turn': String(turn) }))
    turns.push({ turn, scope, question, answer, tail, marker })
  }
  return { scope, turns }
}

test('隐藏已删轮次：只隐藏该轮，更早的轮次必须完好（真机踩过的 bug）', () => {
  // 真机现象：只删了第二句，第一句也从界面上消失了。
  // 早期实现顺着兄弟节点往前爬，用「后代里有没有 turn-tail」判断是否到了上一轮——
  // 但爬到容器时容器后代里当然有，于是把更早的轮次一起隐藏了。
  const { scope, turns } = makeTurnList()
  const [first, second, third] = turns

  const { restoreAll } = syncTurnRows()(second.marker, second.turn, { deleted: true })

  assert.equal(second.question.hidden, true, '目标轮次的问题行应当被隐藏')
  assert.equal(second.answer.hidden, true, '目标轮次的回复行应当被隐藏')
  assert.equal(second.tail.hidden, true, '目标轮次的尾巴行应当被隐藏')
  assert.equal(first.question.hidden, false, '★ 更早轮次的问题行绝不能被隐藏')
  assert.equal(first.answer.hidden, false, '★ 更早轮次的回复行绝不能被隐藏')
  assert.equal(first.tail.hidden, false, '★ 更早轮次的尾巴行绝不能被隐藏')
  assert.equal(third.question.hidden, false, '更晚的轮次不受影响')
  assert.equal(third.answer.hidden, false, '更晚的轮次不受影响')
  assert.equal(third.tail.hidden, false, '更晚的轮次不受影响')
  assert.notEqual(scope.hidden, true, '容器本身绝不能被隐藏')

  restoreAll()
  assert.equal(second.question.hidden, false, '恢复后目标轮次应当重新可见')
  assert.equal(second.tail.hidden, false, '恢复后目标轮次的尾巴行也应当可见')
  assert.equal(second.question.dataset.besketTurn, undefined, '恢复后要清掉记账标记')
})

test('重复同步不会重新显示已藏的行（真机踩过的「闪一下」）', () => {
  // 早先每次同步都先 restore() 再隐藏，于是已经藏好的行会先露一帧再被藏回去。
  // 现在恢复与隐藏收在一次遍历里，重复同步对已藏的行必须是「无动作」。
  const { turns } = makeTurnList()
  const [, second] = turns
  const hidden = new Set()
  const sync = syncTurnRows()

  sync(second.marker, second.turn, { deleted: true, hidden })
  assert.equal(second.question.hidden, true)

  // 模拟 MutationObserver 因为新内容插入而反复触发。
  for (let i = 0; i < 5; i += 1) {
    sync(second.marker, second.turn, { deleted: true, hidden })
    assert.equal(second.question.hidden, true, '★ 重复同步期间不能被重新显示')
  }

  // 只有明确不再「已删」时才恢复。
  sync(second.marker, second.turn, { deleted: false, hidden })
  assert.equal(second.question.hidden, false, '不再已删时应当恢复可见')
})

/**
 * 接管动画相关的浏览器 API，方便逐帧、逐定时器地断言。
 *
 * 折叠动画严格分两帧：先量高度写过渡，再写目标值。测试必须能停在这两步之间，
 * 否则「没有动画、直接消失」这类时序错误会被掩盖过去。
 */
function stubAnimationApis() {
  const originals = {
    getComputedStyle: globalThis.window.getComputedStyle,
    requestAnimationFrame: globalThis.window.requestAnimationFrame,
    setTimeout: globalThis.window.setTimeout,
    clearTimeout: globalThis.window.clearTimeout,
  }
  const frames = []
  const timers = []
  globalThis.window.getComputedStyle = () => ({
    display: 'block',
    opacity: '1',
    marginTop: '8px',
    marginBottom: '8px',
    paddingTop: '4px',
    paddingBottom: '4px',
  })
  globalThis.window.requestAnimationFrame = (callback) => {
    frames.push(callback)
    return frames.length
  }
  globalThis.window.setTimeout = (callback, delay) => {
    timers.push({ callback, delay })
    return timers.length
  }
  globalThis.window.clearTimeout = () => {}

  return {
    frames,
    timers,
    /** 取出并清空当前排队的帧回调（新产生的会留到下一轮）。 */
    takeFrames() {
      return frames.splice(0, frames.length)
    },
    /** 跑完接下来 count 轮帧（每轮可能又安排新的帧）。 */
    runFrames(count = 1) {
      for (let round = 0; round < count; round += 1) {
        for (const frame of frames.splice(0, frames.length)) frame()
      }
    },
    runTimers() {
      for (const timer of timers.splice(0, timers.length)) timer.callback()
    },
    restore() {
      for (const [key, value] of Object.entries(originals)) globalThis.window[key] = value
    },
  }
}

test('删除时收起折叠：量高度 → 下一帧过渡 → 收尾才 display:none', () => {
  const { turns } = makeTurnList()
  const [, second] = turns
  // 假的行没有真实布局，给个固定高度让折叠有确定起点。
  second.question.getBoundingClientRect = () => ({ height: 80 })
  second.answer.getBoundingClientRect = () => ({ height: 40 })
  second.tail.getBoundingClientRect = () => ({ height: 20 })

  const api = stubAnimationApis()
  try {
    syncTurnRows()(second.marker, second.turn, { deleted: true, animate: true })

    // 第 1 帧之前：只写过渡声明与无障碍语义，几何属性一个字都不能动。
    assert.equal(second.question.attrs['aria-hidden'], 'true', '无障碍语义要立刻生效')
    assert.equal(second.question.style.overflow, 'hidden', '折叠期间要裁掉溢出')
    assert.match(second.question.style.transition, /height/, '要声明 height 过渡')
    assert.match(second.question.style.transition, /margin-top/, '行距也要一起收，否则会留下空隙')
    assert.equal(second.question.style.height, undefined, '★ 第一帧不能写 height，否则没有过渡')
    assert.equal(second.question.hidden, false, '折叠期间元素必须参与布局')
    // 整组只排**一个**帧：所有行在同一个起点开始，错开交给各自的定时器。
    assert.equal(api.frames.length, 1, '整组共用一个起始帧')

    // 第 2 帧：写当前值作为过渡起点（height 用刚量到的像素）。
    api.runFrames(1)
    assert.equal(second.question.style.height, '80px', '起点是量出来的像素高度')
    assert.equal(second.answer.style.height, '40px')
    assert.equal(second.tail.style.height, '20px')
    assert.equal(second.question.style.marginTop, '8px', '行距起点也是当前计算值')
    assert.equal(api.frames.length, 3, '每行各安排一次「压到 0」的帧')

    // 第 3 帧：压到 0，过渡这才真的跑起来。
    api.runFrames(1)
    assert.equal(second.question.style.height, '0px')
    assert.equal(second.answer.style.height, '0px', '其余行也要一起收到 0')
    assert.equal(second.question.style.marginTop, '0px')
    assert.equal(second.question.style.paddingTop, '0px')
    assert.equal(second.question.style.opacity, '0')

    // 三行依次错开：0ms / 50ms / 100ms，各加一个时长。
    assert.deepEqual(api.timers.map((timer) => timer.delay), [240, 290, 340], '逐行错开收起')

    api.runTimers()
    assert.equal(second.question.hidden, true, '收尾之后才 display:none')
    assert.equal(second.answer.hidden, true)
    assert.equal(second.tail.hidden, true)
    assert.equal(second.question.style.height, undefined, '收尾要清掉内联样式')
  } finally {
    api.restore()
  }
})

test('恢复可见会取消进行中的折叠', () => {
  const { turns } = makeTurnList()
  const [, second] = turns
  second.question.getBoundingClientRect = () => ({ height: 80 })
  second.answer.getBoundingClientRect = () => ({ height: 40 })
  second.tail.getBoundingClientRect = () => ({ height: 20 })

  const api = stubAnimationApis()
  try {
    const hidden = new Set()
    const sync = syncTurnRows()
    sync(second.marker, second.turn, { deleted: true, animate: true, hidden })
    api.runFrames(2)
    assert.equal(second.question.style.height, '0px', '折叠已经开始')

    // 动画还没跑完就被恢复（例如宿主把这一轮又变成未删状态）。
    sync(second.marker, second.turn, { deleted: false, hidden })
    assert.equal(second.question.hidden, false, '恢复后要立刻可见')
    assert.equal(second.question.style.height, undefined, '★ 内联几何样式要清干净，否则高度还停在 0')
    assert.equal(second.question.attrs['aria-hidden'], undefined, '无障碍属性也要撤掉')

    // 迟到的收尾回调不能再把行藏回去。
    api.runTimers()
    assert.equal(second.question.hidden, false, '★ 迟到的动画回调不能重新隐藏它')
  } finally {
    api.restore()
  }
})

test('宿主改用别的 DOM 契约、量不到高度时直接隐藏（不卡在半折叠）', () => {
  const { turns } = makeTurnList()
  const [, second] = turns
  // 没有 getBoundingClientRect → 折叠动画不可用。
  second.question.getBoundingClientRect = undefined
  second.answer.getBoundingClientRect = undefined
  second.tail.getBoundingClientRect = undefined

  const api = stubAnimationApis()
  try {
    syncTurnRows()(second.marker, second.turn, { deleted: true, animate: true })
    assert.equal(second.question.hidden, true, '仍然要隐藏')
    assert.equal(second.question.style.height, undefined, '不该留下半折叠的内联样式')
  } finally {
    api.restore()
  }
})

test('不动画时直接隐藏（页面加载时就已删的轮次不该再动一次）', () => {
  const { turns } = makeTurnList()
  const [, second] = turns
  syncTurnRows()(second.marker, second.turn, { deleted: true })
  assert.equal(second.question.hidden, true)
  assert.ok(!second.question.style.opacity, '没有动画就不该写内联样式')
})

test('系统开启「减少动态效果」时不播放动画', () => {
  const { turns } = makeTurnList()
  const [, second] = turns
  const originalMatchMedia = globalThis.window.matchMedia
  globalThis.window.matchMedia = () => ({ matches: true })
  try {
    syncTurnRows()(second.marker, second.turn, { deleted: true, animate: true })
    assert.equal(second.question.hidden, true, '仍然要隐藏')
    assert.ok(!second.question.style.opacity, '但不该写动画样式')
  } finally {
    globalThis.window.matchMedia = originalMatchMedia
  }
})

test('认不出行归属时什么都不隐藏（宁可少藏，不可多藏）', () => {
  // DOM 契约变了时，界面上留着那一轮只是「滞后」；错误地多藏会让用户以为内容丢了。
  const scope = makeElement('div', { 'data-chat-flow': '' })
  const tail = scope.append(makeElement('div', { 'data-chat-flow-kind': 'turn-tail' }))
  const marker = tail.append(makeElement('span', {}))

  const { restoreAll } = syncTurnRows()(marker, 7, { deleted: true })

  assert.equal(tail.hidden, false, '认不出归属时不能隐藏任何东西')
  assert.equal(marker.hidden, false, '认不出归属时不能隐藏任何东西')
  assert.equal(typeof restoreAll, 'function', '仍要返回可调用的恢复函数')
  restoreAll()
})

test('标记不在任何 chat-flow 容器里时安全返回', () => {
  const { restoreAll } = syncTurnRows()(makeElement('span', {}), 3, { deleted: true })
  assert.equal(typeof restoreAll, 'function')
  restoreAll()
})

// ---------------------------------------------------------------------------
// 删除成功后的广播：真机踩过的坑——服务端删掉了，界面刷新前还显示着
// ---------------------------------------------------------------------------

/** 用一个假 DOM 节点充当 ref.current，并让标记组件把它放进 useRef 里。 */
function makeRefNode() {
  const scope = makeElement('div', { 'data-chat-flow': '' })
  const row = scope.append(makeElement('div', { 'data-chat-turn': '7', 'data-chat-flow-kind': 'turn-process' }))
  const anchor = row.append(makeElement('span', { id: 'marker-anchor' }))
  return { scope, row, anchor }
}

test('删除成功后弹窗会广播 turns-changed（否则标记不会重新判断）', async () => {
  // 真机现象：删除成功后界面还显示着那一轮，刷新页面才对。
  // 根因是只清了缓存却没有广播——没有任何组件会因此重跑。
  await loaded.apply(makeContext())

  // 1) 先把监听器接管过来，**再**碰任何组件。
  //    顺序很重要：测试里渲染组件必须让假 React 知道「现在在渲染谁」，
  //    直接 `entry.component(...)` 调用会把状态记到 null 这个键上，后续渲染读不到。
  const listeners = []
  const dispatchedEvents = []
  const originalAdd = globalThis.window.addEventListener
  const originalDispatch = globalThis.window.dispatchEvent
  globalThis.window.addEventListener = (type, handler) => listeners.push({ type, handler })
  globalThis.window.removeEventListener = () => {}
  globalThis.window.dispatchEvent = (event) => dispatchedEvents.push(event)

  await loaded.apply(makeContext())
  const dialog = registrations.find((entry) => entry.name === 'shell.overlay')

  // 2) 挂载弹窗 → 捕捉 request-delete 监听器
  renderComponent(dialog.component, { t: (key) => key })
  const onRequest = listeners.find((item) => item.type === 'dsh-plugin-besket:request-delete')?.handler
  assert.equal(typeof onRequest, 'function', '弹窗必须监听 request-delete')

  // 3) 收到删除请求 → 弹窗进入「有目标」状态，再渲染出确认框
  onRequest({ detail: { kind: 'turn', sessionId: 'session-77', assistantMessageId: 'msg-77' } })
  const tree = renderUntilStable(dialog.component, { t: (key) => key })
  // 有目标时弹窗渲染的是**原生** RiskConfirmation（primitivesStub 返回的那个函数），
  // 所以元素类型是函数本身，而不是自带兜底弹窗里的 `'risk-confirmation'` 字符串。
  const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '有目标时应当渲染确认框')
  assert.equal(confirmBox.props.open, true)
  assert.equal(confirmBox.props.disabled, false, '未在提交中，确认按钮不该被禁用')

  // 4) 确认 → 打到宿主 → 必须广播
  const before = fetchLog.length
  await confirmBox.props.onConfirm()
  assert.ok(fetchLog.length > before, '确认后应当至少发一次请求')

  const broadcast = dispatchedEvents.find((event) => event.type === 'dsh-plugin-besket:turns-changed')
  assert.ok(broadcast, '★ 删除成功后必须广播 turns-changed')
  assert.deepEqual(broadcast.detail, { sessionId: 'session-77' })

  globalThis.window.addEventListener = originalAdd
  globalThis.window.dispatchEvent = originalDispatch
})

test('标记收到广播后重新判断，把刚删的那一轮隐藏掉', async () => {
  await loaded.apply(makeContext())
  await flush()

  const { row, anchor } = makeRefNode()
  // 这个会话的「已删轮次」在广播之后才出现——模拟服务端刚写入墓碑。
  const answer = { turns: [] }
  globalThis.fetch = async (url, init) => {
    fetchLog.push({ url: String(url), body: init?.body })
    return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [], turns: answer.turns }) }
  }

  const listeners = []
  const originalAdd = globalThis.window.addEventListener
  globalThis.window.addEventListener = (type, handler) => listeners.push({ type, handler })
  globalThis.window.removeEventListener = () => {}

  // 挂载前就把 ref 指向假 DOM 节点：组件在 effect 里立刻读 ref.current，
  // 挂载之后再塞值就晚了（见 refRegistry.onNext 的说明）。
  refRegistry.onNext = (ref) => {
    ref.current = anchor
  }
  try {
    const marker = registrations.find((entry) => entry.name === 'conversation.chat.turnTail')
    marker.component({ sessionId: 'session-broadcast', turn: { turn: 7 } })
    await flush()

    const onTurnsChanged = listeners.find((item) => item.type === 'dsh-plugin-besket:turns-changed')?.handler
    assert.equal(typeof onTurnsChanged, 'function', '标记必须监听 turns-changed')
    assert.equal(row.hidden, false, '还没删过，不该隐藏')

    // 服务端写入墓碑 → 广播到达 → 标记必须重新判断并隐藏该轮。
    answer.turns = [7]
    onTurnsChanged({ detail: { sessionId: 'session-broadcast' } })
    await flush()

    assert.equal(row.hidden, true, '★ 收到广播后必须把该轮隐藏掉（刷新前也要生效）')
  } finally {
    refRegistry.onNext = null
    globalThis.window.addEventListener = originalAdd
  }
})

// ---------------------------------------------------------------------------
// 标记的后续同步：观察器、缓存失效次数、失败不缓存
// ---------------------------------------------------------------------------

/**
 * 挂一个标记组件，返回它的 turns-changed 监听器。
 *
 * 调用前要先接管 window.addEventListener（listeners 由调用方提供）。
 */
async function mountMarker(listeners, anchor, sessionId, turn = 7) {
  await loaded.apply(makeContext())
  const before = listeners.length
  refRegistry.onNext = (ref) => {
    ref.current = anchor
  }
  try {
    const marker = registrations.find((entry) => entry.name === 'conversation.chat.turnTail')
    marker.component({ sessionId, turn: { turn } })
  } finally {
    refRegistry.onNext = null
  }
  await flush()
  return listeners.slice(before).find((item) => item.type === 'dsh-plugin-besket:turns-changed')?.handler
}

/** 接管 addEventListener / fetch / MutationObserver，测试结束后还原。 */
function captureBrowser(t, respond) {
  const listeners = []
  const observers = []
  const turnFetches = []
  const original = {
    add: globalThis.window.addEventListener,
    remove: globalThis.window.removeEventListener,
    fetch: globalThis.fetch,
    observer: globalThis.MutationObserver,
  }
  globalThis.window.addEventListener = (type, handler) => listeners.push({ type, handler })
  globalThis.window.removeEventListener = () => {}
  globalThis.fetch = async (url, init) => {
    fetchLog.push({ url: String(url), body: init?.body })
    if (String(url).includes('/turns?')) turnFetches.push(String(url))
    return respond(String(url))
  }
  globalThis.MutationObserver = class {
    constructor(callback) {
      this.callback = callback
      observers.push(this)
    }

    observe(target) {
      this.target = target
    }

    disconnect() {
      this.disconnected = true
    }
  }
  t.after(() => {
    globalThis.window.addEventListener = original.add
    globalThis.window.removeEventListener = original.remove
    globalThis.fetch = original.fetch
    globalThis.MutationObserver = original.observer
  })
  return { listeners, observers, turnFetches }
}

const okTurns = (turns) => ({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [], turns }) })

test('刚删掉的那一轮之后被重新渲染也继续隐藏（广播删除后也要装观察器）', async (t) => {
  // 早期只在「页面加载时就已删」的路径上装 MutationObserver，于是刚删掉的那一轮
  // 一旦被重新渲染（新行插进来）就又露出来了。
  const answer = { turns: [] }
  const browser = captureBrowser(t, () => okTurns(answer.turns))
  const { scope, row, anchor } = makeRefNode()

  const onTurnsChanged = await mountMarker(browser.listeners, anchor, 'session-observe')
  assert.equal(row.hidden, false)
  assert.equal(browser.observers.length, 0, '没删过时不必盯着列表')

  answer.turns = [7]
  onTurnsChanged({ detail: { sessionId: 'session-observe' } })
  await flush()
  assert.equal(row.hidden, true)
  assert.equal(browser.observers.length, 1, '★ 变成「已删」后必须开始观察列表')
  assert.equal(browser.observers[0].target, scope)

  // 宿主重新渲染出这一轮的新行 → 观察器触发 → 新行同样要藏起来。
  const rerendered = scope.append(makeElement('div', { 'data-chat-turn': '7', 'data-chat-flow-kind': 'user' }))
  browser.observers[0].callback()
  assert.equal(rerendered.hidden, true, '★ 重新渲染出来的行也要隐藏')
})

test('一次广播只让缓存失效一次：N 个标记只发一次 GET /turns', async (t) => {
  // 早期每个标记收到广播都各自清缓存，后一个清掉前一个刚填好的，N 轮就是 N 次请求。
  const browser = captureBrowser(t, () => okTurns([]))
  const handlers = []
  for (let index = 0; index < 3; index += 1) {
    handlers.push(await mountMarker(browser.listeners, makeRefNode().anchor, 'session-many'))
  }
  assert.equal(browser.turnFetches.length, 1, '挂载时共用一次请求')

  const event = { detail: { sessionId: 'session-many' } }
  for (const handler of handlers) handler(event)
  await flush()
  assert.equal(browser.turnFetches.length, 2, '★ 同一次广播只应再请求一次')

  // 下一次广播（新的事件对象）仍然会让缓存失效。
  const next = { detail: { sessionId: 'session-many' } }
  for (const handler of handlers) handler(next)
  await flush()
  assert.equal(browser.turnFetches.length, 3)
})

test('读已删轮次失败时不缓存失败结果，下一次还会重试', async (t) => {
  // 早期把 .catch(() => []) 的结果也缓存了：一次临时错误，整页刷新前都不再隐藏。
  let calls = 0
  const browser = captureBrowser(t, () => {
    calls += 1
    if (calls === 1) throw new Error('网络抖了一下')
    return okTurns([7])
  })

  const first = makeRefNode()
  await mountMarker(browser.listeners, first.anchor, 'session-flaky')
  assert.equal(first.row.hidden, false, '失败时当作没删，不报错')

  const second = makeRefNode()
  await mountMarker(browser.listeners, second.anchor, 'session-flaky')
  assert.equal(browser.turnFetches.length, 2, '★ 失败不能被缓存')
  assert.equal(second.row.hidden, true, '重试成功后应当隐藏')
})

/** 造一个由测试手动放行的响应：用来摆出「先发后到」的乱序。 */
function deferredResponse() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

test('旧的 GET /turns 响应迟到时不能覆盖新结果（先后两次广播，返回顺序颠倒）', async (t) => {
  // 连着两次删除 → 两次广播 → 两个在飞的请求。较新的那个先回来（已删）、较旧的后到（还没删）时，
  // 后到的旧快照不能把刚藏好的行又露出来。
  const slots = []
  let calls = 0
  const browser = captureBrowser(t, () => {
    calls += 1
    if (calls === 1) return okTurns([])
    const slot = deferredResponse()
    slots.push(slot)
    return slot.promise
  })
  const { row, anchor } = makeRefNode()
  const onTurnsChanged = await mountMarker(browser.listeners, anchor, 'session-race-a')
  assert.equal(row.hidden, false)

  onTurnsChanged({ detail: { sessionId: 'session-race-a' } })
  await flush()
  onTurnsChanged({ detail: { sessionId: 'session-race-a' } })
  await flush()
  assert.equal(slots.length, 2, '两次广播应当各发一次请求')

  slots[1].release(okTurns([7]))
  await flush()
  assert.equal(row.hidden, true, '新响应说已删，应当隐藏')

  slots[0].release(okTurns([]))
  await flush()
  assert.equal(row.hidden, true, '★ 迟到的旧响应不能把已经藏好的行又露出来')
})

test('挂载时那次读取迟到，不能覆盖之后广播带来的新结果', async (t) => {
  // 进会话时的首次读取（conceal）还没回来，用户就删了一轮 → 广播触发的读取先回来并隐藏；
  // 首次读取随后才到，它是删除之前的快照，不能把状态拨回「没删」。
  const slots = []
  const browser = captureBrowser(t, () => {
    const slot = deferredResponse()
    slots.push(slot)
    return slot.promise
  })
  const { scope, row, anchor } = makeRefNode()
  const onTurnsChanged = await mountMarker(browser.listeners, anchor, 'session-race-b')
  assert.equal(slots.length, 1, '挂载时发出首次读取，且还没回来')

  onTurnsChanged({ detail: { sessionId: 'session-race-b' } })
  await flush()
  assert.equal(slots.length, 2)
  slots[1].release(okTurns([7]))
  await flush()
  assert.equal(row.hidden, true)
  assert.equal(browser.observers.length, 1, '已删就要盯着列表')

  slots[0].release(okTurns([]))
  await flush()
  // 宿主重新渲染 → 观察器触发同步：状态若被旧快照拨回「没删」，这里会把整轮恢复可见。
  scope.append(makeElement('div', { 'data-chat-turn': '7', 'data-chat-flow-kind': 'user' }))
  browser.observers[0].callback()
  assert.equal(row.hidden, true, '★ 首次读取迟到后，已删的轮次仍然隐藏')
})

test('重读已删轮次时请求失败：已经藏好的行保持隐藏，不能因为一次网络错误又露出来', async (t) => {
  // 失败的读取不是「服务端说没有已删轮次」：把它当成空列表，之前已删的轮次会一起被恢复。
  let calls = 0
  const browser = captureBrowser(t, () => {
    calls += 1
    if (calls === 1) return okTurns([7])
    if (calls === 2) throw new Error('网络抖了一下')
    return okTurns([7])
  })
  const { row, anchor } = makeRefNode()
  const onTurnsChanged = await mountMarker(browser.listeners, anchor, 'session-refresh-fail')
  assert.equal(row.hidden, true, '页面加载时就已删：直接隐藏')

  onTurnsChanged({ detail: { sessionId: 'session-refresh-fail' } })
  await flush()
  assert.equal(browser.turnFetches.length, 2, '广播应当触发一次重读')
  assert.equal(row.hidden, true, '★ 重读失败不等于「没有已删轮次」，已藏的行不能被恢复')

  // 失败不进缓存：下一次广播照常重读，并且仍然是隐藏的。
  onTurnsChanged({ detail: { sessionId: 'session-refresh-fail' } })
  await flush()
  assert.equal(browser.turnFetches.length, 3)
  assert.equal(row.hidden, true)
})

test('轮次删除弹窗里指认目标的那一句也走词表（英文界面不能冒出中文）', async (t) => {
  // describeTarget 曾把「选中的这条回复」写死在代码里，词表里没有对应的键。
  const browser = captureBrowser(t, () => okTurns([]))
  const originalNavigator = globalThis.navigator
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true, writable: true })
  })
  await loaded.apply(makeContext())
  const dialog = registrations.find((entry) => entry.name === 'shell.overlay')

  /** 渲染一次轮次删除确认框，返回正文。 */
  const describeWith = (language, props) => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { languages: [language], language },
      configurable: true,
      writable: true,
    })
    renderComponent(dialog.component, props)
    const onRequest = browser.listeners
      .filter((item) => item.type === 'dsh-plugin-besket:request-delete')
      .at(-1)?.handler
    assert.equal(typeof onRequest, 'function', '弹窗必须监听 request-delete')
    onRequest({ detail: { kind: 'turn', sessionId: 'session-i18n', assistantMessageId: 'msg-i18n' } })
    const tree = renderUntilStable(dialog.component, props)
    const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
    assert.ok(confirmBox, '有目标时应当渲染确认框')
    return confirmBox.props.description
  }

  const english = describeWith('en-US', {})
  assert.ok(english.includes('msg-i18n'), '要指认到那条回复的 id')
  assert.doesNotMatch(english, /[\u4e00-\u9fff]/, '★ 英文界面的弹窗正文不该有中文')

  const chinese = describeWith('zh-CN', {})
  assert.ok(chinese.includes('选中的这条回复'), '中文界面保持原文案')

  // 宿主给了取词函数时，这一句也要经它取词。
  const viaHost = describeWith('en-US', { t: (key) => key })
  assert.ok(viaHost.includes('dialog.turnTarget'), '★ 指认目标的文案应当通过 t() 取词')
})

// ---------------------------------------------------------------------------
// 发布前的两条待验证项：就地刷新 vs 整页重载、DELETE_FAILED 的界面文案
// ---------------------------------------------------------------------------

/** 会话列表接口的成功响应。 */
const okSessions = (sessions) => ({ ok: true, status: 200, json: async () => ({ ok: true, sessions }) })

/** 把 window.location 换成记账版本，返回读数与还原函数。 */
function captureReload(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis.window, 'location')
  const state = { reloads: 0 }
  Object.defineProperty(globalThis.window, 'location', {
    value: { reload: () => { state.reloads += 1 } },
    configurable: true,
    writable: true,
  })
  t.after(() => {
    if (original === undefined) delete globalThis.window.location
    else Object.defineProperty(globalThis.window, 'location', original)
  })
  return state
}

/**
 * 把弹窗挂到「确认删除某个会话」这一步，返回确认框。
 *
 * 走的是真实链路：先 GET /sessions 复核目标存在，再 POST /session/delete，
 * 所以 `respond` 只需要按 URL 分流。
 *
 * @param {Record<string, unknown>} [services] - 直接交给 `ctx.get(name)` 的服务。
 * @param {{ throwing?: string[] }} [options] - 转给 `makeContext`：属性访问会抛错的服务名。
 */
async function mountSessionDeleteDialog(t, respond, sessionId = 'session-77', services = {}, options = {}) {
  const browser = captureBrowser(t, respond)
  await loaded.apply(makeContext(services, options))
  const dialog = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(dialog.component, { t: (key) => key })
  const onRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-delete')?.handler
  assert.equal(typeof onRequest, 'function', '弹窗必须监听 request-delete')
  onRequest({ detail: { kind: 'session', sessionId, title: '测试会话' } })
  const tree = renderUntilStable(dialog.component, { t: (key) => key })
  const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '有目标时应当渲染确认框')
  return { dialog, confirmBox }
}

test('删除会话后就地刷新列表：调用 sessions.refresh()，不做整页重载', async (t) => {
  // 真机只观察到「会话消失了」，没有证据区分就地刷新与整页重载。两者的差别是用户可见的：
  // 整页重载会丢掉滚动位置、正在看的对话与界面状态，所以「能就地刷新就必须就地刷新」。
  const reload = captureReload(t)
  const { dialog, confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    return okSessions([{ sessionId: 'session-77', live: false }])
  })
  assert.ok(serviceInjections.includes('sessions'), 'bundle 必须注入 sessions 服务')

  await confirmBox.props.onConfirm()
  await flush()

  assert.equal(lastSessionsService.refreshed, 1, '★ 删除成功后必须让侧栏就地刷新一次')
  assert.equal(reload.reloads, 0, '★ 能就地刷新时不该整页重载')
  const settled = findElement(renderUntilStable(dialog.component, { t: (key) => key }), (element) => element.type?.name === 'RiskConfirmation')
  assert.equal(settled, undefined, '成功后弹窗应当关闭')
})

test('活会话不再被前端拦住：live=true 也照发 POST', async (t) => {
  // v1.2.0 起「本次启动后打开过」不再是拒绝理由（host 会先停 agent 再删目录）。
  // 前端若还留着那道闸门，用户会看到一个已经不该出现的失败。
  let posted = 0
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) {
      posted += 1
      return { ok: true, status: 200, json: async () => ({ ok: true, wasLive: true }) }
    }
    return okSessions([{ sessionId: 'session-77', live: true }])
  })

  await confirmBox.props.onConfirm()
  await flush()

  assert.equal(posted, 1, '★ 活会话也要真的发出删除请求')
})

test('删掉的正是当前会话时，界面切到同工作区里的另一个会话（照抄归档的让开）', async (t) => {
  const opened = []
  const sessions = {
    refresh: () => {},
    retainInfo: () => ({ getSnapshot: () => ({ referenceCount: 1, retainedBy: { mainView: 1 } }) }),
    list: {
      getSnapshot: () => ({
        ids: ['session-77', 'session-88', 'session-99'],
        byId: {
          'session-77': { id: 'session-77' },
          'session-88': { id: 'session-88' },
          'session-99': { id: 'session-99' },
        },
      }),
    },
  }
  const workspaces = {
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-1', sessionIds: ['session-77', 'session-88'] }], archivedSessionIds: [] }) },
  }
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    return okSessions([{ sessionId: 'session-77', live: false }])
  }, 'session-77', { sessions, workspaces, uiWorkspace: { openSession: (id) => opened.push(id) } })

  await confirmBox.props.onConfirm()
  await flush()

  // 同工作区的 session-88 顶上；session-99 属于别的工作区，不该被挑中。
  // 这一步同时会把持久化的「当前会话」改掉——归档之所以「切走就不会再回来」靠的就是它，
  // 也是「打开过的会话也能删」在重启后不会再被打开的关键。
  assert.deepEqual(opened, ['session-88'], '★ 必须让开到同工作区的另一个会话')
})

test('主视图的引用在删除之后才放开时（真机就是这样），仍然要切走', async (t) => {
  // 真机踩过：删除请求发出后，列表更新会让主视图放开对它的引用；等删完再问 `mainView` 计数就是 0，
  // 于是「删的是当前会话」被漏判，用户停在一片「选择一个工作区开始」上。判断必须在删除之前做。
  const opened = []
  let deleted = false
  const sessions = {
    refresh: () => {},
    retainInfo: () => ({
      getSnapshot: () => (deleted
        ? { referenceCount: 0, retainedBy: {} }
        : { referenceCount: 1, retainedBy: { mainView: 1 } }),
    }),
    list: { getSnapshot: () => ({ ids: ['session-88'], byId: { 'session-88': { id: 'session-88' } } }) },
  }
  const workspaces = { list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-1', sessionIds: ['session-88'] }], archivedSessionIds: [] }) } }
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) {
      deleted = true
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    return okSessions([{ sessionId: 'session-77', live: false }])
  }, 'session-77', { sessions, workspaces, uiWorkspace: { openSession: (id) => opened.push(id) } })

  await confirmBox.props.onConfirm()
  await flush()

  assert.deepEqual(opened, ['session-88'], '★ 判断要在删除前做，否则会漏判、停在空白页')
})

test('删的会话其实早就没了（TARGET_NOT_FOUND）时，仍然刷新列表——那一行才是过时的', async (t) => {
  // 真机踩过：一个早已删掉的会话在「未分组」里赖着不走，点删除只看到「目标已经不存在了」，
  // 而行一直在——因为失败路径没有刷新列表，用户每点一次都只是再看一遍同一句话。
  const failure = {
    ok: false,
    status: 404,
    json: async () => ({ ok: false, error: { code: 'TARGET_NOT_FOUND', message: '找不到会话 session-77' } }),
  }
  const { dialog, confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return failure
    return okSessions([{ sessionId: 'session-77', live: false }])
  })

  await confirmBox.props.onConfirm()
  await flush()

  assert.equal(lastSessionsService.refreshed, 1, '★ 目标已经不存在时更要刷新列表')
  const after = renderUntilStable(dialog.component, { t: (key) => key })
  const still = findElement(after, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(still, '失败仍然要说清楚（弹窗保持打开）')
})

test('uiWorkspace 取不到（cordis 的 without inject 会抛错）时，删除仍然算成功', async (t) => {
  // 真机踩过：cordis 对没 inject 的服务做**属性访问**会抛 `cannot get property "uiWorkspace" without inject`，
  // 那个异常一路冒进弹窗，于是「删除明明已经成功」被显示成「删除失败」。让开主视图只是体验补救，
  // 绝不能反过来毁掉删除的结果——这条用例把「绝不因此报错」钉住。
  const sessions = {
    refresh: () => {},
    retainInfo: () => ({ getSnapshot: () => ({ referenceCount: 1, retainedBy: { mainView: 1 } }) }),
    list: { getSnapshot: () => ({ ids: [], byId: {} }) },
  }
  const { dialog, confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    return okSessions([{ sessionId: 'session-77', live: false }])
  }, 'session-77', { sessions }, { throwing: ['uiWorkspace'] })

  await confirmBox.props.onConfirm()
  await flush()

  const after = renderUntilStable(dialog.component, { t: (key) => key })
  const still = findElement(after, (element) => element.type?.name === 'RiskConfirmation')
  assert.equal(still, undefined, '★ 取不到 uiWorkspace 不该把成功的删除显示成失败')
})

test('删除会顺手把目标从工作区记账里摘掉——切走的目标必须删前就定好', async (t) => {
  // 真机踩过：删完再算「同工作区的下一个」，账里已经没有它了 → 找不到工作区 → 退化成
  // `startSession(undefined)`，用户落在一个「未分组」的新空会话里。方案必须在删除前算完。
  const opened = []
  const started = []
  let deleted = false
  const sessions = {
    refresh: () => {},
    retainInfo: () => ({ getSnapshot: () => ({ referenceCount: 1, retainedBy: { mainView: 1 } }) }),
    list: {
      getSnapshot: () => ({
        ids: deleted ? ['session-88'] : ['session-77', 'session-88'],
        byId: deleted
          ? { 'session-88': { id: 'session-88' } }
          : { 'session-77': { id: 'session-77' }, 'session-88': { id: 'session-88' } },
      }),
    },
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: [{ workspaceId: 'ws-1', sessionIds: deleted ? [] : ['session-77', 'session-88'] }],
        archivedSessionIds: [],
      }),
    },
  }
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) {
      deleted = true
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    return okSessions([{ sessionId: 'session-77', live: false }])
  }, 'session-77', {
    sessions,
    workspaces,
    uiWorkspace: { openSession: (id) => opened.push(id), startSession: (id) => started.push(id) },
  })

  await confirmBox.props.onConfirm()
  await flush()

  assert.deepEqual(opened, ['session-88'], '★ 记账被摘掉之后也算得出同工作区的下一个')
  assert.deepEqual(started, [], '★ 不该退化成「新开一个未分组的空会话」')
})

test('删的不是当前会话时，界面一动不动（别把用户正在看的会话拽走）', async (t) => {
  const opened = []
  const sessions = { refresh: () => {}, retainInfo: () => ({ getSnapshot: () => ({ referenceCount: 0, retainedBy: {} }) }) }
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    return okSessions([{ sessionId: 'session-77', live: false }])
  }, 'session-77', { sessions, uiWorkspace: { openSession: (id) => opened.push(id) } })

  await confirmBox.props.onConfirm()
  await flush()

  assert.deepEqual(opened, [], '★ 不是当前会话就不许乱跳')
})
test('列表刷新拿不到服务时退回整页重载（宁可重载，也不留过时列表）', async (t) => {
  // 服务不在、或 refresh() 抛错时只 catch 不重载，侧栏会一直显示一个已经不存在的会话。
  const reload = captureReload(t)
  const { confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    return okSessions([{ sessionId: 'session-77', live: false }])
  })
  // 注入之后再把服务弄坏：模拟「服务存在但刷新失败」。
  lastSessionsService.refresh = () => { throw new Error('服务挂了') }

  await confirmBox.props.onConfirm()
  await flush()

  assert.equal(reload.reloads, 1, '★ 刷新失败必须退回整页重载')
})

test('DELETE_FAILED 原样显示宿主的原因，绝不说成「任务正在运行」', async (t) => {
  // 如果把所有未知异常都归成 AGENT_BUSY，真实的兼容性失败就会被显示成
  // 「任务正在运行，请结束后再删除」——最误导的一种静默降级。这条用例把
  // 「错误码 → 文案 → 宿主原文」整条链路钉住。
  const failure = {
    ok: false,
    status: 500,
    json: async () => ({
      ok: false,
      error: {
        code: 'DELETE_FAILED',
        message: '会话 session-77 的目录没有删净，工作区记账与投影缓存已保留：C:\\tmp\\sessions\\session-77',
      },
    }),
  }
  const { dialog, confirmBox } = await mountSessionDeleteDialog(t, (url) => {
    if (url.includes('/session/delete')) return failure
    return okSessions([{ sessionId: 'session-77', live: false }])
  })

  await confirmBox.props.onConfirm()
  await flush()

  const after = renderUntilStable(dialog.component, { t: (key) => key })
  const still = findElement(after, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(still, '失败时弹窗必须保持打开')
  const description = String(still.props.description ?? '')
  assert.ok(description.includes('宿主拒绝了这次删除'), '★ 必须用 error.DELETE_FAILED 的文案')
  assert.ok(description.includes('的目录没有删净'), '★ 必须带上宿主给的原始原因，不能吞成笼统失败')
  assert.ok(!description.includes('任务正在运行'), '★ 绝不能显示成「任务正在运行」')
})

// ---------------------------------------------------------------------------
// 热重启（M4）：槽位注册形状、态机纯函数、组件构造、非阻塞横幅
// ---------------------------------------------------------------------------

/** 取 bundle 暴露的重启排障抓手（和 `syncTurnRows` 一样，必须在 `load()` 之后读）。 */
function restartApi() {
  const expose = globalThis.window.__dshBesket
  assert.ok(expose?.restart, 'bundle 必须暴露 window.__dshBesket.restart')
  return expose.restart
}

/** 成功的 host 响应。 */
const okPayload = (payload) => ({ ok: true, status: 200, json: async () => payload })

/** 按类名找元素（重启用的是注入样式表的类名，断言它们比断言下标稳）。 */
function findByClass(node, className) {
  // 按 CSS 的语义匹配单个类：兜底按钮会把「自己的类名」和传进来的类名拼在一起
  // （`dsh-plugin-besket-button dsh-plugin-besket-danger`），整体字符串比对会漏掉它。
  return findElement(node, (element) => String(element.props?.className ?? '').split(/\s+/).includes(className))
}

/** 收集假元素树里的全部文本。 */
function collectText(node, out = []) {
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (node === null || node === undefined || typeof node !== 'object') return out
  for (const child of Array.isArray(node.children) ? node.children : []) collectText(child, out)
  return out
}

/**
 * 把模块级重启状态的变化推给已挂载的组件。
 *
 * 真机里这条链路是「dispatchRestart → 广播事件 → 订阅者 setState」；假 React 不会自己
 * 跑订阅回调，所以测试要手动喂一次——顺带也钉住了事件名与「组件必须订阅」这件事。
 */
function broadcastRestartChanged(listeners) {
  const handlers = listeners
    .filter((item) => item.type === 'dsh-plugin-besket:restart-changed')
    .map((item) => item.handler)
  assert.ok(handlers.length > 0, '组件必须订阅 dsh-plugin-besket:restart-changed')
  // 真机里一次广播会送到**每一个**订阅者（设置页与浮层各一份），这里照做，
  // 否则「只喂了最后注册的那个」会让另一棵树停在旧状态，测出来的东西是假的。
  for (const handler of handlers) handler({ detail: restartApi().snapshot() })
}

test('设置页注册成 settings.section（list 槽位：id 必填、order 排在原生页之后、label 是 thunk）', async () => {
  await loaded.apply(makeContext())
  const entry = registrations.find((item) => item.name === 'settings.section')
  assert.ok(entry, '必须注册设置页槽位')
  assert.equal(entry.options.id, 'besket-restart', '槽位 id 用独立的一格，绝不顶掉原生页')
  assert.equal(entry.options.name, 'settings.section')
  // 原生页签顺序：account -10 / general 0 / models 10 / plugins 15 / agent-presets 20。
  assert.ok(entry.options.order > 20, '附加页要排在原生页之后')
  assert.equal('select' in entry.options, false, 'list 槽位不能用 select')
  assert.equal(typeof entry.options.label, 'function', 'label 用 thunk：宿主每次投影都重读，跟得上语言')
  const label = entry.options.label()
  assert.equal(typeof label, 'string')
  assert.ok(label.length > 0, '页签名不能是空串（导航上会是一行空白）')
  assert.equal(entry.options.label(), label, 'thunk 必须可以重复读取')
  assert.equal(typeof entry.component, 'function')
})

test('重启态机：idle → confirming → requested → shutting-down → starting → reconnecting → done', () => {
  const { initial, next, constants } = restartApi()
  assert.deepEqual(constants, { pollIntervalMs: 1000, timeoutMs: 120000, reconnectAfterMs: 8000 })

  let state = initial()
  assert.equal(state.phase, 'idle')

  state = next(state, { type: 'confirm' })
  assert.equal(state.phase, 'confirming')
  state = next(state, { type: 'submit' })
  assert.equal(state.phase, 'requested')
  state = next(state, { type: 'accepted', restartId: 'r-1', at: 100000 })
  assert.equal(state.phase, 'shutting-down')
  assert.equal(state.restartId, 'r-1')

  // 宿主还在应答，pending 里就是这次重启 ⇒ 仍然说「正在关闭」
  state = next(state, {
    type: 'status',
    at: 101000,
    payload: {
      ok: true,
      bootId: 'boot-old',
      pid: 100,
      pending: { restartId: 'r-1', createdAt: new Date(100000).toISOString() },
    },
  })
  assert.equal(state.phase, 'shutting-down')
  assert.equal(state.waitMs, 1000)

  // 连不上了：先 starting，久一点 reconnecting；全程没有错误
  state = next(state, { type: 'status-failed', at: 102000 })
  assert.equal(state.phase, 'starting')
  assert.equal(state.error, null, '★ 重启期间网络不通不是错误，不能渲染成红色失败')
  state = next(state, { type: 'status-failed', at: 105000 })
  assert.equal(state.phase, 'starting', '还没到分界点仍然说「正在启动」')
  assert.equal(state.failures, 2)
  state = next(state, { type: 'status-failed', at: 110000 })
  assert.equal(state.phase, 'reconnecting', '断连超过分界点改说「正在等待重新连上」')

  // 新进程回来了：bootId 变了 ⇒ done，等待时长定格
  state = next(state, {
    type: 'status',
    at: 111000,
    payload: { ok: true, bootId: 'boot-new', pid: 200, pending: null },
  })
  assert.equal(state.phase, 'done')
  assert.equal(state.bootId, 'boot-new')
  assert.equal(state.waitMs, 11000)
  assert.equal(state.error, null)
})

test('重启态机：120 秒还等不到新进程就进 failed（不无限转圈，也不假装成功）', () => {
  const { initial, next } = restartApi()
  let state = initial()
  for (const event of [
    { type: 'confirm' },
    { type: 'submit' },
    { type: 'accepted', restartId: 'r-2', at: 1000 },
  ]) {
    state = next(state, event)
  }

  state = next(state, { type: 'status-failed', at: 5000 })
  assert.equal(state.phase, 'starting', '等了 4 秒：还在启动')

  state = next(state, { type: 'status-failed', at: 121000 })
  assert.equal(state.phase, 'failed', '★ 满 120 秒必须落定成失败态')
  assert.equal(state.error?.code, 'RESTART_TIMEOUT')
  assert.equal(state.waitMs, 120000)
  // 落定之后再失败也不会乱跳（阶段已经是终态）
  assert.equal(next(state, { type: 'status-failed', at: 200000 }).phase, 'failed')
})

test('重启态机：重启进行中重复提交 / 重复点主按钮都被拒（引用相等 = 无动作、不重渲染）', () => {
  const { initial, next } = restartApi()
  let state = next(initial(), { type: 'confirm' })
  state = next(state, { type: 'submit' })
  const accepted = next(state, { type: 'accepted', restartId: 'r-3', at: 1000 })
  for (const event of [
    { type: 'submit' },
    { type: 'confirm' },
    { type: 'accepted', restartId: 'r-4', at: 2000 },
  ]) {
    assert.equal(next(accepted, event), accepted, `★ 重启进行中的 ${event.type} 必须原样返回`)
  }
  const watching = next(accepted, { type: 'status-failed', at: 3000 })
  assert.equal(next(watching, { type: 'submit' }), watching)
  assert.equal(next(watching, { type: 'cancel' }), watching, '等新进程期间不能被取消掉')
})

test('重启态机：被拒退回确认态并带上原因；取消 / 关掉提示 / 重置都回到 idle', () => {
  const { initial, next } = restartApi()
  let state = next(initial(), { type: 'confirm' })
  state = next(state, { type: 'submit' })
  state = next(state, { type: 'rejected', code: 'RESTART_BLOCKED', message: '另有 2 个会话在运行', at: 1000 })
  assert.equal(state.phase, 'confirming', '被拒不是「重启失败」：宿主还好好的，原因留在弹窗里')
  assert.equal(state.error?.code, 'RESTART_BLOCKED')
  assert.equal(state.error?.message, '另有 2 个会话在运行')

  const cancelled = next(state, { type: 'cancel' })
  assert.equal(cancelled.phase, 'idle')
  assert.equal(cancelled.error, null)

  // 连错误码都没有（请求根本没发出去）：也必须给重启自己的兜底码，不能落进删除的文案
  const noCode = next(next(next(initial(), { type: 'confirm' }), { type: 'submit' }), { type: 'rejected', at: 1 })
  assert.equal(noCode.error?.code, 'RESTART_REQUEST_FAILED')

  const failed = { ...initial(), phase: 'failed', error: { code: 'RESTART_TIMEOUT', message: '' } }
  assert.equal(next(failed, { type: 'dismiss' }).phase, 'idle', '失败提示要能关掉')
  const done = { ...initial(), phase: 'done' }
  assert.equal(next(done, { type: 'dismiss' }).phase, 'idle')
  assert.deepEqual(next(done, { type: 'reset' }), initial())
  // 认不出的事件原样返回（引用相等 ⇒ 不广播、不重渲染）
  assert.equal(next(state, { type: 'nonsense' }), state)
})

test('重启态机：本页在重启窗口里才加载（没有重启前的样本）也要认出新进程', () => {
  // 真机踩过：宿主 31 秒就回来了，界面却报「120 秒内没能重新连上宿主」。原因是成功判据要求
  // `bootId` / `pid` **与重启前那次采样相比变了**，而本页是在重启窗口里才加载的（刷新、或重启由
  // 别的标签页 / 模型发起），压根没有旧样本 —— 两条判据都永远不成立。
  const { initial, next } = restartApi()
  let state = initial()
  state = next(state, {
    type: 'status',
    at: 200000,
    payload: { ok: true, bootId: 'boot-x', pid: 7, pending: { restartId: 'r-2', createdAt: new Date(199000).toISOString() } },
  })
  assert.equal(state.phase, 'shutting-down')

  state = next(state, {
    type: 'status',
    at: 240000,
    payload: { ok: true, bootId: 'boot-new', pid: 9, startedAt: 230000, pending: null },
  })

  assert.equal(state.phase, 'done', '★ 没得比的时候，新进程的启动时刻就是判据')
  assert.equal(state.waitMs, 41000)
})

test('重启态机：第一次读到 bootId 只是「记下」；pending 一出现就跟着进重启中（模型发起的重启）', () => {
  const { initial, next } = restartApi()
  let state = next(initial(), {
    type: 'status',
    at: 1000,
    payload: { ok: true, bootId: 'boot-a', pid: 10, pending: null },
  })
  assert.equal(state.phase, 'idle', '第一次读到 bootId 不能被误判成「换了新进程」')
  assert.equal(state.bootId, 'boot-a')
  assert.equal(state.pid, 10)

  state = next(state, {
    type: 'status',
    at: 2000,
    payload: {
      ok: true,
      bootId: 'boot-a',
      pid: 10,
      pending: { restartId: 'r-9', state: 'scheduled', source: 'model', createdAt: new Date(1000).toISOString() },
    },
  })
  assert.equal(state.phase, 'shutting-down', '★ 别人的重启也要看得见（横幅靠这条）')
  assert.equal(state.restartId, 'r-9')
  assert.equal(state.acceptedAt, 1000, '用 pending.createdAt 当起点，等待秒数才不是编的')

  // 宿主万一没给 bootId：pid 变了同样能判出「换了进程」
  const legacy = next(
    { ...initial(), phase: 'reconnecting', pid: 10, acceptedAt: 1000 },
    { type: 'status', at: 3000, payload: { ok: true, pid: 11, pending: null } },
  )
  assert.equal(legacy.phase, 'done')
})

test('重启设置页：画出运行状态、阻塞项、危险态主按钮与「最近一次重启」', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    version: '0.2.1-alpha.1-v1.1.0',
    bootId: 'boot1234567890',
    pid: 4242,
    startedAt: new Date(Date.now() - 125000).toISOString(),
    port: 3080,
    canRestart: true,
    blockers: { sessions: [{ sessionId: 'session-1', title: '正在跑长任务的会话', descendant: true }], jobs: 2 },
    pending: null,
    last: {
      restartId: 'r-1',
      ok: true,
      finishedAt: Date.now() - 60000,
      durationMs: 6200,
      source: 'ui',
      reason: '用户在设置页点了「重启 DSH」',
      resume: 'delivered',
    },
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const section = registrations.find((entry) => entry.name === 'settings.section')

  // 首帧：状态还没回来也必须画得出来（不能整页空白），并给一句「正在读取」
  const first = renderComponent(section.component, {})
  assert.notEqual(first, null, '拿不到状态也必须渲染')
  assert.ok(findByClass(first, 'dsh-plugin-besket-hint'), '没拿到状态时给一句提示')
  const main = findByClass(first, 'dsh-plugin-besket-danger')
  assert.ok(main, '主按钮必须画出来')
  assert.equal(main.type.name, 'Button', '用原生 Button（危险态靠 token 改写，不自造色值）')
  assert.equal(main.props.icon?.type?.name, 'IconRefreshOutlineRegular', '拿到原生图标就必须用上')
  assert.equal(main.props.disabled, false, '读不到 canRestart 时不预先禁用：让宿主裁决')

  // 挂载时那次请求会被节流跳过，这里强制拉一次并广播（模拟真机里的重渲染）
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(section.component, {})
  const text = collectText(tree).join('\n')
  assert.ok(text.includes('0.2.1-alpha.1-v1.1.0'), '要显示版本')
  assert.ok(text.includes('4242'), '要显示进程号')
  assert.ok(text.includes('3080'), '要显示端口')
  assert.ok(text.includes('2 分 5 秒'), '要显示已运行时长')
  assert.ok(text.includes('boot1234…'), '★ bootId 只显示简写')
  assert.ok(text.includes('正在跑长任务的会话'), '★ 阻塞项要列出会话标题')
  assert.ok(text.includes('（子代理）'), '子代理会话要标出来')
  assert.ok(text.includes('后台任务：2'), '后台任务要给数量')
  assert.ok(text.includes('用户'), '最近一次重启要显示来源')
  assert.ok(text.includes('6 秒'), '要显示耗时')
  assert.ok(text.includes('已自动续上'), '要显示续作结果（三态之一）')
  assert.equal(findByClass(tree, 'dsh-plugin-besket-danger').props.disabled, false)
  restartApi().reset()
})

test('宿主说不能重启时：主按钮禁用，并原样显示它给出的原因', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canRestart: false,
    unsupportedReason: '取不到启动规格：拿不到 dsh 的入口脚本',
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const section = registrations.find((entry) => entry.name === 'settings.section')
  renderComponent(section.component, {})
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(section.component, {})
  assert.equal(findByClass(tree, 'dsh-plugin-besket-danger').props.disabled, true, '★ 不能重启时按钮必须禁用')
  assert.ok(
    collectText(tree).join('\n').includes('取不到启动规格：拿不到 dsh 的入口脚本'),
    '★ 必须原样显示宿主给的原因，不能自己编一句',
  )
  restartApi().reset()
})

test('主按钮只派发 request-restart，确认框由同一个 overlay 宿主渲染（不新开槽位）', async (t) => {
  const browser = captureBrowser(t, () => okPayload({ ok: true, bootId: 'boot-a', pid: 1, pending: null }))
  restartApi().reset()
  await loaded.apply(makeContext())
  assert.equal(
    registrations.filter((entry) => entry.name === 'shell.overlay').length,
    1,
    '★ overlay 只能有一条注册：删除与重启共用同一个弹窗宿主',
  )
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  assert.equal(renderComponent(overlay.component, { t: (key) => key }), null, '闲着的时候什么都不渲染')
  const onRestartRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-restart')?.handler
  assert.equal(typeof onRestartRequest, 'function', '宿主必须监听 request-restart')

  // 设置页的主按钮：只派发意图，不改状态
  const section = registrations.find((entry) => entry.name === 'settings.section')
  const main = findByClass(renderComponent(section.component, {}), 'dsh-plugin-besket-danger')
  assert.ok(main, '设置页必须有危险态主按钮')
  dispatchedTypes.length = 0
  main.props.onClick()
  assert.deepEqual(dispatchedTypes, ['dsh-plugin-besket:request-restart'], '★ 按钮只派发重启请求')
  assert.equal(restartApi().snapshot().phase, 'idle', '派发本身不改状态')

  // 宿主收到请求 → 渲染确认框
  onRestartRequest()
  broadcastRestartChanged(browser.listeners)
  const opened = renderUntilStable(overlay.component, { t: (key) => key })
  const confirmBox = findElement(opened, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '★ 确认框必须由同一个 overlay 宿主渲染')
  assert.equal(confirmBox.props.open, true)
  assert.equal(confirmBox.props.title, 'restart.dialog.title')
  const description = String(confirmBox.props.description ?? '')
  assert.ok(description.includes('restart.dialog.body'), '正文要写清会中断任务、页面会短暂不可用')
  assert.equal(confirmBox.props.disabled, false)
  assert.equal(restartApi().snapshot().phase, 'confirming')

  // 提交中：按钮显示进度并禁用（不允许重复提交），也不能取消掉
  restartApi().dispatch({ type: 'submit' })
  broadcastRestartChanged(browser.listeners)
  const submitting = renderUntilStable(overlay.component, { t: (key) => key })
  const submittingBox = findElement(submitting, (element) => element.type?.name === 'RiskConfirmation')
  assert.equal(submittingBox.props.disabled, true, '★ 提交中必须禁用确认按钮')
  assert.equal(submittingBox.props.confirmLabel, 'restart.dialog.working', '提交中要显示进度')
  submittingBox.props.onCancel()
  assert.equal(restartApi().snapshot().phase, 'requested', '★ 提交中不允许取消把阶段拉回去')
  restartApi().reset()
})

test('提交被拒：宿主的原因留在弹窗里，阶段退回确认态（绝不假装重启已经成功）', async (t) => {
  const browser = captureBrowser(t, (url) => {
    // ⚠️ `/restart/status` 也含 `/restart`，先判 status。
    if (!url.includes('/restart/status') && url.includes('/restart')) {
      return {
        ok: false,
        status: 409,
        json: async () => ({ ok: false, error: { code: 'RESTART_BLOCKED', message: '另有 2 个会话在运行' } }),
      }
    }
    return okPayload({
      ok: true,
      bootId: 'boot-a',
      pid: 1,
      canRestart: true,
      blockers: { sessions: [{ sessionId: 'session-2', title: '长任务会话' }], jobs: 0 },
      pending: null,
    })
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, { t: (key) => key })
  await restartApi().poll({ force: true })
  await flush()

  const onRestartRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-restart')?.handler
  onRestartRequest()
  await restartApi().submit()
  await flush()

  const state = restartApi().snapshot()
  assert.equal(state.phase, 'confirming', '★ 被拒不是「重启失败」：宿主还好好的，弹窗留着')
  assert.equal(state.error?.code, 'RESTART_BLOCKED')

  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(overlay.component, { t: (key) => key })
  const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '被拒后弹窗必须还在')
  const description = String(confirmBox.props.description ?? '')
  assert.ok(description.includes('现在不能重启'), '★ 必须用 error.RESTART_BLOCKED 的文案（错误提示走插件自己的词表）')
  assert.ok(description.includes('另有 2 个会话在运行'), '★ 必须带上宿主给的原始原因')
  assert.ok(description.includes('长任务会话'), '弹窗里要带上阻塞项明细')
  restartApi().reset()
})

test('提交时网络就不通：说「重启请求没有发出去」，不能说成「删除失败」', async (t) => {
  const browser = captureBrowser(t, () => {
    throw new Error('Failed to fetch')
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  // 不传 t：走插件自己的词表（中文），断言的才是用户真看到的文案。
  renderComponent(overlay.component, {})
  const onRestartRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-restart')?.handler
  assert.equal(typeof onRestartRequest, 'function', '宿主必须监听 request-restart')
  onRestartRequest()
  await restartApi().submit()
  await flush()
  const state = restartApi().snapshot()
  assert.equal(state.phase, 'confirming')
  assert.equal(state.error?.code, 'RESTART_REQUEST_FAILED', '★ 没有宿主错误码时用重启自己的兜底码')

  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(overlay.component, {})
  const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
  const description = String(confirmBox.props.description ?? '')
  assert.ok(description.includes('重启请求没有发出去'), '★ 文案必须是「重启」，不能落进删除的兜底文案')
  assert.ok(description.includes('Failed to fetch'), '原始信息不能吞掉')
  assert.ok(!description.includes('删除失败'), '★ 绝不能说成「删除失败」')
  restartApi().reset()
})

test('重启横幅：非阻塞卡片在重启期间显示，bootId 一变就收起并进 done（绝不自动刷新页面）', async (t) => {
  const reload = captureReload(t)
  const browser = captureBrowser(t, () => okPayload({ ok: true, bootId: 'boot-old', pid: 100, pending: null }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, { t: (key) => key })
  // 先让页面认下旧进程（否则第一次读到的 bootId 会被当成「就是它」）
  await restartApi().poll({ force: true })
  await flush()
  assert.equal(restartApi().snapshot().bootId, 'boot-old')

  restartApi().dispatch({ type: 'confirm' })
  restartApi().dispatch({ type: 'submit' })
  restartApi().dispatch({ type: 'accepted', restartId: 'r-1', at: Date.now() })
  restartApi().dispatch({ type: 'status-failed', at: Date.now() + 1000 })
  broadcastRestartChanged(browser.listeners)
  const running = renderUntilStable(overlay.component, { t: (key) => key })
  const banner = findByClass(running, 'dsh-plugin-besket-banner')
  assert.ok(banner, '★ 重启期间必须有横幅')
  assert.equal(banner.props.role, 'status')
  const card = findByClass(banner, 'dsh-plugin-besket-banner-card')
  assert.ok(card, '横幅是一张卡片（不是盖住整页的层）')
  assert.ok(
    collectText(card).join('\n').includes('restart.banner.wait'),
    '横幅要显示已等待秒数',
  )
  assert.equal(reload.reloads, 0, '★ 重启期间绝不自动刷新页面（SPIKE S4：页面会自己恢复）')

  // 新进程回来了：bootId 变了 ⇒ done，横幅收起
  restartApi().dispatch({
    type: 'status',
    at: Date.now() + 9000,
    payload: { ok: true, bootId: 'boot-new', pid: 200, pending: null },
  })
  assert.equal(restartApi().snapshot().phase, 'done')
  broadcastRestartChanged(browser.listeners)
  const settled = renderUntilStable(overlay.component, { t: (key) => key })
  assert.equal(findByClass(settled, 'dsh-plugin-besket-banner'), undefined, '★ bootId 变化后横幅必须收起')
  assert.equal(reload.reloads, 0, '★ 恢复靠页面自己重连，我们不刷它')
  restartApi().reset()
})

test('超时失败：横幅给失败态与手动刷新入口（刷新只由用户点）', async (t) => {
  const reload = captureReload(t)
  const browser = captureBrowser(t, () => {
    throw new Error('ECONNREFUSED')
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, { t: (key) => key })
  restartApi().dispatch({ type: 'confirm' })
  restartApi().dispatch({ type: 'submit' })
  restartApi().dispatch({ type: 'accepted', restartId: 'r-5', at: 1000 })
  restartApi().dispatch({ type: 'status-failed', at: 2000 })
  assert.equal(restartApi().snapshot().phase, 'starting', '断连只是「正在启动」，不是错误')

  restartApi().dispatch({ type: 'status-failed', at: 121000 })
  assert.equal(restartApi().snapshot().phase, 'failed')
  broadcastRestartChanged(browser.listeners)
  const failed = renderUntilStable(overlay.component, { t: (key) => key })
  const card = findByClass(failed, 'dsh-plugin-besket-banner-card')
  assert.ok(card, '失败后横幅仍然可见（否则用户看不到失败与入口）')
  assert.ok(
    collectText(card).join('\n').includes('restart.banner.failedDetail'),
    '失败态要写清「连不上」与「怎么办」',
  )
  const refreshButton = findElement(
    failed,
    (element) => element.type?.name === 'Button' && element.children?.[0] === 'restart.refresh',
  )
  assert.ok(refreshButton, '★ 失败态必须给手动刷新入口')
  assert.equal(reload.reloads, 0, '给入口不等于自己刷新')
  refreshButton.props.onClick()
  assert.equal(reload.reloads, 1, '用户点了才刷新')
  restartApi().reset()
})

test('原生 Button / 刷新图标拿不到时有兜底，且兜底按钮仍然可点、可禁用', () => {
  const exposes = globalThis.window.__dshBesket
  assert.equal(exposes.usingNativeButton(), true, 'primitives 在的时候主按钮走原生 Button')
  const { FallbackButton, FallbackRefreshIcon } = exposes.fallbacks
  assert.equal(typeof FallbackButton, 'function')
  assert.equal(typeof FallbackRefreshIcon, 'function')

  const icon = FallbackRefreshIcon({ size: 16 })
  assert.equal(icon.type, 'svg', '兜底图标是内联 svg，不依赖任何包')
  assert.equal(icon.props.width, 16)

  let clicks = 0
  const button = FallbackButton({
    variant: 'primary',
    className: 'dsh-plugin-besket-danger',
    icon,
    onClick: () => { clicks += 1 },
    children: '重启 DSH',
  })
  assert.equal(button.type, 'button', '兜底必须是一个真正的 button，不是装作按钮的 div')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.disabled, false)
  assert.match(button.props.className, /dsh-plugin-besket-button/, '兜底按钮带自己的类名（度量照抄原生）')
  assert.match(button.props.className, /dsh-plugin-besket-danger/, '危险态类名照旧传下去（token 改写在那里）')
  button.props.onClick()
  assert.equal(clicks, 1, '功能不能因为拿不到原生原语就丢')
  assert.equal(button.children[0], icon)
  assert.equal(button.children[1], '重启 DSH')

  const disabled = FallbackButton({ disabled: true, children: '正在重启…' })
  assert.equal(disabled.props.disabled, true, '禁用态要落到原生 disabled 上，不只是样式')
})

test('整段 bundle 在拿不到原生原语时仍然加载得起来，主按钮退回自带按钮（AGENTS 3.7）', async () => {
  // 这是「新增的每一处 require 解构」里最要紧的一条：`require` 失败不能让整个插件消失
  // （真发生过：界面上什么都不出现、也没有报错）。所以真的重新加载一次 bundle，
  // 让 primitives 直接抛错，再看注册与渲染是不是照常。
  const originalLoader = globalThis.window.__ModuleLoader__
  const originalExpose = globalThis.window.__dshBesket
  let fallbackApply
  globalThis.window.__ModuleLoader__ = {
    load(spec) {
      const exports = spec.factory((id) => {
        if (id === 'react') return fakeReact
        throw new Error(`拿不到模块：${id}`)
      })
      fallbackApply = exports.apply
    },
  }
  try {
    const url = `${pathToFileURL(path.join(process.cwd(), 'client.js')).href}?no-primitives`
    await import(url)
    assert.equal(typeof fallbackApply, 'function', '拿不到原生原语也必须加载得起来')

    await fallbackApply(makeContext())
    const section = registrations.find((entry) => entry.name === 'settings.section')
    assert.ok(section, '设置页照常注册')
    const tree = renderComponent(section.component, {})
    assert.notEqual(tree, null, '照常渲染')
    const main = findByClass(tree, 'dsh-plugin-besket-danger')
    assert.ok(main, '主按钮照常画出来')
    assert.equal(main.type, 'button', '★ 退回自带 button（不是崩掉，也不是空白）')
    assert.equal(
      globalThis.window.__dshBesket.usingNativeButton(),
      false,
      '排障抓手要如实报告这次用的是兜底按钮',
    )
    assert.match(main.props.className, /dsh-plugin-besket-button/, '兜底按钮带自己的类名（度量照抄原生）')
    assert.equal(main.children[0].type?.name, 'FallbackRefreshIcon', '图标也退回自带的那个（内联 SVG）')
    assert.equal(main.children[1], '重启 DSH', '文案照旧')
  } finally {
    globalThis.window.__ModuleLoader__ = originalLoader
    globalThis.window.__dshBesket = originalExpose
  }
})

// ---------------------------------------------------------------------------
// 关闭实例：设置页那一行、同一个 overlay 宿主、关闭态机、以及「关不掉」的出口
//
// 动机见 docs/VERIFY-0.2.1-alpha.1-v1.1.0.md 6.10：热重启在 DSHL 托管的用法下会交出
// 一个**孤儿进程**——它还服务着页面，但启动器里看不到也停不掉。这个按钮是它唯一的收尾入口。
// ---------------------------------------------------------------------------

/** 收集假元素树里所有满足条件的元素（顺序 = 文档顺序）。 */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of Array.isArray(node.children) ? node.children : []) findAll(child, predicate, out)
  return out
}

/** 按类名收集元素（`findByClass` 的复数版：设置页有两个危险态按钮）。 */
function findAllByClass(node, className) {
  return findAll(node, (element) => String(element.props?.className ?? '').split(/\s+/).includes(className))
}

/**
 * 数一棵假元素树里「看起来能点」的控件。
 *
 * 关闭流程的信息型模态里必须一个都没有：真机上「看着能点、其实什么也不会发生」的控件
 * 正是那次事故的观感来源（勾选框还在、「关闭 DSH」又可点）。
 */
function countClickables(node) {
  return findAll(
    node,
    (element) => element.type === 'button' || element.type === 'input' || element.type?.name === 'Button',
  ).length
}

/** 设置页里的重启主按钮（危险态）。 */
const restartButtonIn = (tree) => findByClass(tree, 'dsh-plugin-besket-danger')

/** 设置页里的「关闭实例」那一行（按标题认，按钮文案会随阶段变）。 */
const shutdownRowIn = (tree) => findAllByClass(tree, 'dsh-plugin-besket-row')
  .find((row) => collectText(row).join('\n').includes('关闭实例'))

/**
 * 设置页里的「关闭 DSH」按钮。
 *
 * 两个危险态按钮类名相同，所以先认行、再认行里的按钮：按文案找会在「正在关闭…」
 * 那种阶段漏掉（那正是这个按钮自己的进度文案）。
 */
const shutdownButtonIn = (tree) => {
  const row = shutdownRowIn(tree)
  return row === undefined ? undefined : findByClass(row, 'dsh-plugin-besket-danger')
}

/**
 * 只接管 `window` 的定时器（关闭流程的两个定时器靠它推进）。
 *
 * 与 `stubAnimationApis` 分开：这里不碰 getComputedStyle / requestAnimationFrame，
 * 免得顺带改变折叠动画的路径（那会让别的用例测到不一样的东西）。
 */
function stubTimers() {
  const originals = {
    setTimeout: globalThis.window.setTimeout,
    clearTimeout: globalThis.window.clearTimeout,
  }
  const timers = []
  globalThis.window.setTimeout = (callback, delay) => {
    timers.push({ callback, delay })
    return timers.length
  }
  globalThis.window.clearTimeout = (id) => {
    const timer = timers[id - 1]
    if (timer !== undefined) timer.cancelled = true
  }
  return {
    timers,
    /** 跑完尚未被取消的定时器（被 clearTimeout 取消的不能触发，否则会改已经落定的阶段）。 */
    runTimers() {
      for (const timer of timers.splice(0, timers.length)) {
        if (timer.cancelled !== true) timer.callback()
      }
    },
    restore() {
      for (const [key, value] of Object.entries(originals)) globalThis.window[key] = value
    },
  }
}

test('设置页新增「关闭实例」行：就在「重启 DSH」下面，同结构同度量，说明如实', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canRestart: true,
    canShutdown: true,
    blockers: { sessions: [], jobs: 0 },
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const section = registrations.find((entry) => entry.name === 'settings.section')

  // 首帧（状态还没回来）就该画出来：读不到 canShutdown 时不预先禁用，让宿主裁决。
  const first = renderComponent(section.component, {})
  const firstButton = shutdownButtonIn(first)
  assert.ok(firstButton, '★ 必须画出「关闭 DSH」按钮')
  assert.equal(firstButton.type.name, 'Button', '用原生 Button（危险态靠 token 改写，不自造色值）')
  assert.equal(firstButton.props.disabled, false, '读不到 canShutdown 时不预先禁用')
  assert.equal(shutdownRowIn(first) !== undefined, true, '★ 必须有「关闭实例」这一行')

  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(section.component, {})

  const rows = findAllByClass(tree, 'dsh-plugin-besket-row')
  const shutdownRow = shutdownRowIn(tree)
  const restartRow = rows.find((row) => collectText(row).join('\n').includes('重启 DSH'))
  assert.ok(restartRow, '重启那一行仍然在')
  assert.equal(
    rows.indexOf(shutdownRow),
    rows.indexOf(restartRow) + 1,
    '★ 关闭行必须紧跟在「重启 DSH」那一行下面（同一套行结构与分隔线）',
  )

  const description = collectText(findByClass(shutdownRow, 'dsh-plugin-besket-row-desc')).join('\n')
  assert.ok(description.includes('整个 DSH 进程'), '★ 说明要如实说清它会停掉整个 DSH 进程')
  assert.ok(description.includes('正在运行的任务与会话都会被中断'), '★ 要点明正在运行的任务与会话会中断')
  assert.ok(description.includes('不会自动重启'), '★ 要点明不会自动重启')
  assert.ok(description.includes('启动器或终端'), '★ 要说清要再启动得去启动器 / 终端')
  assert.ok(description.includes('失去跟踪'), '★ 要点明适用场景：启动器已经失去跟踪的实例')
  assert.ok(description.includes('唯一的收尾入口'), '★ 要说清这是那种情况下唯一的收尾入口')

  assert.equal(shutdownButtonIn(tree).props.disabled, false)
  assert.equal(restartButtonIn(tree).props.disabled, false, '空闲时重启按钮照常可用')
  restartApi().reset()
})

test('宿主说关不掉时：关闭按钮禁用，并原样显示它给出的原因', async (t) => {
  // 宿主对「关不掉」只给布尔 canShutdown，没有关闭专用的原因字段；能显示的原因就是
  // `unsupportedReason`（canShutdown:false 时它必然是「拿不到 appExit」那一条）。
  const answer = { canShutdown: false, unsupportedReason: '宿主没有提供 appExit，无法在后台安全退出旧进程' }
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canRestart: true,
    ...answer,
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const section = registrations.find((entry) => entry.name === 'settings.section')
  renderComponent(section.component, {})
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(section.component, {})

  assert.equal(shutdownButtonIn(tree).props.disabled, true, '★ canShutdown:false 时按钮必须禁用')
  assert.ok(
    collectText(shutdownRowIn(tree)).join('\n').includes('宿主没有提供 appExit，无法在后台安全退出旧进程'),
    '★ 必须原样显示宿主给的原因，不能自己编一句',
  )
  assert.equal(restartButtonIn(tree).props.disabled, false, '关不掉实例不影响重启按钮')

  // 宿主连原因都没给：说一句「宿主报告关不掉」，不编一个具体原因出来（AGENTS 坑 ⑨）。
  answer.unsupportedReason = undefined
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const bare = renderUntilStable(section.component, {})
  assert.equal(shutdownButtonIn(bare).props.disabled, true)
  assert.ok(
    collectText(shutdownRowIn(bare)).join('\n').includes('宿主报告这次部署关不掉实例。'),
    '拿不到原因时给一句如实的兜底，不留空白也不编原因',
  )
  restartApi().reset()
})

test('关闭按钮只派发 request-shutdown，确认框由同一个 overlay 宿主渲染（overlay 注册仍是 1）', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canShutdown: true,
    blockers: { sessions: [{ sessionId: 'session-1', title: '正在跑长任务的会话', descendant: true }], jobs: 2 },
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  assert.equal(
    registrations.filter((entry) => entry.name === 'shell.overlay').length,
    1,
    '★ overlay 只能有一条注册：删除 / 重启 / 关闭共用同一个弹窗宿主',
  )
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  assert.equal(renderComponent(overlay.component, {}), null, '闲着的时候什么都不渲染')
  const onShutdownRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-shutdown')?.handler
  assert.equal(typeof onShutdownRequest, 'function', '宿主必须监听 request-shutdown')

  // 设置页按钮：只派发意图，不改状态
  const section = registrations.find((entry) => entry.name === 'settings.section')
  renderComponent(section.component, {})
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const button = shutdownButtonIn(renderUntilStable(section.component, {}))
  dispatchedTypes.length = 0
  button.props.onClick()
  assert.deepEqual(dispatchedTypes, ['dsh-plugin-besket:request-shutdown'], '★ 按钮只派发关闭请求')
  assert.equal(restartApi().snapshot().phase, 'idle', '派发本身不改状态')

  // 宿主收到请求 → 同一个宿主渲染确认框
  onShutdownRequest()
  broadcastRestartChanged(browser.listeners)
  const opened = renderUntilStable(overlay.component, {})
  const confirmBox = findElement(opened, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '★ 确认框必须由同一个 overlay 宿主渲染')
  assert.equal(confirmBox.props.open, true)
  assert.equal(confirmBox.props.acknowledged, false, '必须仍然要求显式勾选')
  assert.equal(confirmBox.props.disabled, false, '还没提交，弹窗自己不该禁用')
  const description = String(confirmBox.props.description ?? '')
  assert.ok(description.includes('整个 DSH 进程'), '正文要写清会停止整个进程')
  assert.ok(description.includes('不会自动重启'), '正文要写清不会自动重启')
  assert.ok(description.includes('正在跑长任务的会话'), '★ 弹窗要列出会被一起中断的会话')
  assert.ok(description.includes('后台任务：2'), '★ 后台任务数也要列出来')
  assert.equal(restartApi().snapshot().phase, 'shutdown-confirming')

  // 提交出去之后：换成**信息型模态**，一个可点的控件都没有。
  // 真机踩过：这里曾经退回确认框的样子（勾选框还在、「关闭 DSH」又可点），而真正说明
  // 「正在关闭」的文案只在被它挡住的设置页与横幅里 —— 用户看到的是「点了没反应、然后页面死了」。
  restartApi().dispatch({ type: 'shutdown-submit' })
  broadcastRestartChanged(browser.listeners)
  const submitting = renderUntilStable(overlay.component, {})
  assert.equal(
    findElement(submitting, (element) => element.type?.name === 'RiskConfirmation'),
    undefined,
    '★ 请求在飞时不能再画确认框',
  )
  const pendingModal = findElement(submitting, (element) => element.type?.name === 'Modal')
  assert.ok(pendingModal, '★ 改用信息型模态（portal 到 body，盖得住设置面板）')
  assert.ok(collectText(pendingModal).join('\n').includes('正在请求关闭…'), '说清正在请求关闭')
  assert.equal(countClickables(pendingModal), 0, '★ 一个可点的控件都不给')
  assert.equal(restartApi().snapshot().phase, 'shutdown-requested', '没有任何控件能把阶段拉回去')
  restartApi().reset()
})

test('关闭态机：idle → shutdown-confirming → shutdown-requested → closing → closed', () => {
  const { initial, next, shutdownPhases, shutdownConstants } = restartApi()
  assert.deepEqual(shutdownConstants, { requestTimeoutMs: 8000, closedAfterMs: 6000 })
  assert.deepEqual(shutdownPhases, ['shutdown-confirming', 'shutdown-requested', 'closing', 'closed', 'shutdown-failed'])

  let state = initial()
  state = next(state, { type: 'shutdown-confirm' })
  assert.equal(state.phase, 'shutdown-confirming')
  // 关闭流程里的重启事件一律无动作（引用相等 ⇒ 不广播、不重渲染）
  assert.equal(next(state, { type: 'confirm' }), state, '★ 关闭确认中不能被重启流程插进来')
  assert.equal(next(state, { type: 'submit' }), state)

  state = next(state, { type: 'shutdown-submit' })
  assert.equal(state.phase, 'shutdown-requested')
  assert.equal(next(state, { type: 'shutdown-submit' }), state, '★ 重复提交必须原样返回')

  state = next(state, { type: 'shutdown-accepted', at: 1000 })
  assert.equal(state.phase, 'closing', '★ 202 之后立刻进 closing')
  assert.equal(state.shutdownAcceptedAt, 1000)
  assert.equal(state.shutdownError, null)

  // 提交关闭之后 HTTP 必然不通：状态请求失败是**预期**，既不改阶段也不写错误。
  assert.equal(next(state, { type: 'status-failed', at: 2000 }), state, '★ 状态请求失败必须原样返回')
  assert.equal(next(state, { type: 'shutdown-cancel' }), state, '提交出去之后不能被取消掉')

  // 宿主还在应答也只刷新展示数据：不改阶段（「已关闭」这条线由时间说了算）。
  const answered = next(state, { type: 'status', at: 3000, payload: { ok: true, bootId: 'boot-b', pid: 9 } })
  assert.equal(answered.phase, 'closing', '★ bootId 变了也不能把关闭流程改成「重启完成」')
  assert.equal(answered.status.bootId, 'boot-b')

  const closed = next(state, { type: 'shutdown-elapsed', at: 7000 })
  assert.equal(closed.phase, 'closed')
  // 终态：重启与关闭事件都不再受理，横幅也关不掉（它是页面仅剩的信息）。
  assert.equal(next(closed, { type: 'confirm' }), closed)
  assert.equal(next(closed, { type: 'shutdown-confirm' }), closed)
  assert.equal(next(closed, { type: 'shutdown-dismiss' }), closed)
  assert.deepEqual(next(closed, { type: 'reset' }), initial())
})

test('关闭态机：被拒退回确认态带原因；长时间无回应落成可重试的失败态', () => {
  const { initial, next } = restartApi()

  let state = next(initial(), { type: 'shutdown-confirm' })
  state = next(state, { type: 'shutdown-submit' })
  state = next(state, { type: 'shutdown-rejected', code: 'SHUTDOWN_DENIED', message: '可信校验没过', at: 1000 })
  assert.equal(state.phase, 'shutdown-confirming', '★ 被拒不是「已经关掉了」：宿主还好好的，弹窗留着')
  assert.equal(state.shutdownError?.code, 'SHUTDOWN_DENIED')
  assert.equal(state.shutdownError?.message, '可信校验没过')
  assert.equal(next(state, { type: 'shutdown-cancel' }).phase, 'idle')

  // 连错误码都没有（请求根本没发出去）：也必须给关闭自己的兜底码，不能落进删除的文案。
  const noCode = next(next(next(initial(), { type: 'shutdown-confirm' }), { type: 'shutdown-submit' }), { type: 'shutdown-rejected' })
  assert.equal(noCode.phase, 'shutdown-confirming')
  assert.equal(noCode.shutdownError?.code, 'SHUTDOWN_REQUEST_FAILED')

  // 一直在飞、宿主不回答：到点落成 shutdown-failed，不做无限等待。
  // （「到点」由界面排的定时器决定，时长见 shutdownConstants.requestTimeoutMs。）
  const pending = next(next(initial(), { type: 'shutdown-confirm' }), { type: 'shutdown-submit' })
  const timedOut = next(pending, { type: 'shutdown-request-timeout', at: 9000 })
  assert.equal(timedOut.phase, 'shutdown-failed')
  assert.equal(timedOut.shutdownError?.code, 'SHUTDOWN_REQUEST_TIMEOUT')
  assert.equal(next(timedOut, { type: 'shutdown-accepted', at: 9500 }), timedOut, '★ 判过超时之后迟到的 202 不能改阶段')

  // 「重试」直接回到「请求在飞」，勾选状态不清（由弹窗那边保留）。
  const retried = next(timedOut, { type: 'shutdown-retry' })
  assert.equal(retried.phase, 'shutdown-requested')
  assert.equal(retried.shutdownError, null)
  // 「关闭弹窗」回 idle；认不出的事件原样返回。
  assert.equal(next(timedOut, { type: 'shutdown-dismiss' }).phase, 'idle')
  assert.equal(next(timedOut, { type: 'nonsense' }), timedOut)
  // 空闲时也能被叫起来（重启的 done / failed 是终态，不算「占着界面」）。
  assert.equal(next({ ...initial(), phase: 'done' }, { type: 'shutdown-confirm' }).phase, 'shutdown-confirming')
  assert.equal(next({ ...initial(), phase: 'confirming' }, { type: 'shutdown-confirm' }).phase, 'confirming', '★ 重启确认中不许再开一个关闭弹窗')
})

test('关闭被接受后立刻进 closing：横幅说明、状态请求失败不算错误，随后落定 closed（绝不自动刷新）', async (t) => {
  const reload = captureReload(t)
  let windowCloseCalls = 0
  globalThis.window.close = () => { windowCloseCalls += 1 }
  t.after(() => { delete globalThis.window.close })

  const browser = captureBrowser(t, (url) => {
    // 关闭请求本身会得到 202；202 之后服务端就没了，任何状态请求都只会失败——那正是预期。
    if (url.includes('/shutdown')) return { ok: true, status: 202, json: async () => ({ ok: true }) }
    throw new Error('ECONNREFUSED')
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, {})
  const onShutdownRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-shutdown')?.handler
  assert.equal(typeof onShutdownRequest, 'function', '宿主必须监听 request-shutdown')

  const timers = stubTimers()
  try {
    onShutdownRequest()
    assert.equal(restartApi().snapshot().phase, 'shutdown-confirming')
    await restartApi().submitShutdown()
    await flush()

    assert.equal(restartApi().snapshot().phase, 'closing', '★ 202 之后立刻进 closing')
    assert.deepEqual(
      timers.timers.map((timer) => ({ delay: timer.delay, cancelled: timer.cancelled === true })),
      [{ delay: 8000, cancelled: true }, { delay: 6000, cancelled: false }],
      '进入 closing 要清掉「等宿主回答」的超时，改排「等它退出」的定时器（5–10 秒）',
    )
    assert.equal(reload.reloads, 0, '★ 关闭进行中绝不自动刷新页面')

    // 状态请求失败是预期：阶段不变、错误不写。
    await restartApi().poll({ force: true })
    await flush()
    assert.equal(restartApi().snapshot().phase, 'closing', '★ 状态请求失败不能把关闭流程打回失败')
    assert.equal(restartApi().snapshot().shutdownError, null, '★ 更不能渲染成红色错误')

    broadcastRestartChanged(browser.listeners)
    const closing = renderUntilStable(overlay.component, {})
    const card = findByClass(closing, 'dsh-plugin-besket-banner-card')
    assert.ok(card, '★ 关闭期间必须有非阻塞横幅')
    assert.ok(collectText(card).join('\n').includes('DSH 正在关闭…'), '横幅要说清正在关闭')

    // ★ 真机事故的钉子：模态必须自己说清「正在关闭」。横幅会被设置面板挡住，
    //   而这个模态是 portal 到 body 的、页面上唯一一定盖得住设置面板的表面。
    const closingModal = findElement(closing, (element) => element.type?.name === 'Modal')
    assert.ok(closingModal, '★ 关闭进行中必须有盖住整页的信息型模态')
    const closingText = collectText(closingModal).join('\n')
    assert.ok(closingText.includes('DSH 正在关闭…'), '模态标题要复用阶段文案')
    assert.ok(closingText.includes('进程马上就要退出'), '模态要说清进程马上退出')
    assert.ok(closingText.includes('页面会失去连接'), '模态要说清这个页面会失去连接')
    assert.equal(
      findElement(closing, (element) => element.type?.name === 'RiskConfirmation'),
      undefined,
      '★ 关闭进行中不能再出现确认框（勾选框 + 可点的「关闭 DSH」就是那次事故的样子）',
    )
    assert.equal(countClickables(closingModal), 0, '★ 关闭进行中的模态里一个可点的控件都没有')

    // 设置页那一行跟着同一份状态走：关闭中显示进度。
    const section = registrations.find((entry) => entry.name === 'settings.section')
    renderComponent(section.component, {})
    broadcastRestartChanged(browser.listeners)
    assert.equal(
      shutdownButtonIn(renderUntilStable(section.component, {})).children[0],
      '正在关闭…',
      '关闭进行中：按钮按进度改文案',
    )

    // 再等一小段：落定 closed，横幅与模态都改成「可以关掉这个页面」并给提示。
    timers.runTimers()
    assert.equal(restartApi().snapshot().phase, 'closed')
    broadcastRestartChanged(browser.listeners)
    const closed = renderUntilStable(overlay.component, {})
    const closedCard = findByClass(closed, 'dsh-plugin-besket-banner-card')
    assert.ok(closedCard, '落定之后横幅仍然在（面板关掉时看得见）')
    const closedText = collectText(closedCard).join('\n')
    assert.ok(closedText.includes('实例已关闭'), '★ 横幅要改说「实例已关闭」')
    assert.ok(closedText.includes('可以关掉这个页面'), '★ 要告诉用户可以关掉这个页面')
    assert.ok(closedText.includes('标签页'), '★ 给「关掉本页」的提示（而不是替用户关）')
    const closedModal = findElement(closed, (element) => element.type?.name === 'Modal')
    assert.ok(closedModal, '★ 落定后模态还在，并改说「已关闭」')
    const closedModalText = collectText(closedModal).join('\n')
    assert.ok(closedModalText.includes('实例已关闭'), '模态要说「实例已关闭」')
    assert.ok(closedModalText.includes('可以关掉这个页面'), '模态要说「可以关掉这个页面」')
    const closedButtons = findAll(
      closedModal,
      (element) => element.type === 'button' || element.type?.name === 'Button',
    )
    assert.equal(closedButtons.length, 1, '★ 落定后只给一个真实出口')
    assert.equal(closedButtons[0].children?.[0], '知道了', '★ 是「知道了」，不是「重新加载」')

    // 落定之后设置页那一行也不再说「正在关闭…」（那会和「实例已关闭」自相矛盾）。
    broadcastRestartChanged(browser.listeners)
    const settledSection = renderUntilStable(section.component, {})
    assert.equal(shutdownButtonIn(settledSection).children[0], '关闭 DSH', '落定之后按钮回到正常文案')
    assert.equal(shutdownButtonIn(settledSection).props.disabled, true, '实例已经关了，不该还能再提交一次')
    assert.ok(
      collectText(shutdownRowIn(settledSection)).join('\n').includes('实例已关闭'),
      '行内说明要说「实例已关闭，可以关掉这个页面」',
    )

    assert.equal(reload.reloads, 0, '★ 全程零自动刷新')
    assert.equal(windowCloseCalls, 0, '★ 不调 window.close() 硬关页面')
  } finally {
    timers.restore()
    restartApi().reset()
  }
})

test('关闭被拒：宿主的原因留在弹窗里，阶段退回确认态（绝不假装已经在关）', async (t) => {
  const browser = captureBrowser(t, (url) => {
    if (url.includes('/shutdown')) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          ok: false,
          error: { code: 'RESTART_IN_PROGRESS', message: '已经有一次重启在进行中（r-1，状态 running）' },
        }),
      }
    }
    return okPayload({
      ok: true,
      bootId: 'boot-a',
      pid: 1,
      canShutdown: true,
      blockers: { sessions: [{ sessionId: 'session-2', title: '长任务会话' }], jobs: 0 },
    })
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, {})
  await restartApi().poll({ force: true })
  await flush()
  browser.listeners.find((item) => item.type === 'dsh-plugin-besket:request-shutdown')?.handler()
  await restartApi().submitShutdown()
  await flush()

  const state = restartApi().snapshot()
  assert.equal(state.phase, 'shutdown-confirming', '★ 被拒不是「关掉了」：宿主还好好的，弹窗留着')
  assert.equal(state.shutdownError?.code, 'RESTART_IN_PROGRESS')

  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(overlay.component, {})
  const confirmBox = findElement(tree, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '被拒后弹窗必须还在')
  const description = String(confirmBox.props.description ?? '')
  assert.ok(
    description.includes('已经有一次重启或关闭在进行中'),
    '★ 409 这个码在关闭流程里要说成「重启或关闭」，不能照抄重启的文案',
  )
  assert.ok(description.includes('r-1，状态 running'), '★ 必须带上宿主给的原始原因')
  assert.ok(description.includes('长任务会话'), '弹窗里要带上会被一起中断的阻塞项明细')
  assert.ok(!description.includes('删除失败'), '★ 绝不能落进删除的兜底文案')
  restartApi().reset()
})

test('关不掉（请求一直没有回应）：弹窗给「重试」与「关闭弹窗」，不无限转圈', async (t) => {
  const reload = captureReload(t)
  let mode = 'hang'
  const browser = captureBrowser(t, () => {
    // 「没回应」= 请求发出去之后既没有成功也没有失败；重试时才让它成功。
    if (mode === 'hang') return new Promise(() => {})
    return okPayload({ ok: true })
  })
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, {})
  const onShutdownRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-shutdown')?.handler

  const timers = stubTimers()
  const openFailedDialog = async () => {
    onShutdownRequest()
    // 不能 await：这个请求永远不会回来（真实浏览器里就是「点了没反应」）。
    void restartApi().submitShutdown()
    await flush()
    assert.equal(restartApi().snapshot().phase, 'shutdown-requested')
    timers.runTimers()
    assert.equal(restartApi().snapshot().phase, 'shutdown-failed', '★ 长时间没回应必须落定，不无限转圈')
    assert.equal(restartApi().snapshot().shutdownError?.code, 'SHUTDOWN_REQUEST_TIMEOUT')
    broadcastRestartChanged(browser.listeners)
    return findElement(renderUntilStable(overlay.component, {}), (element) => element.type?.name === 'RiskConfirmation')
  }
  try {
    assert.deepEqual(timers.timers.map((timer) => timer.delay), [], '还没提交，不该有定时器')

    const failed = await openFailedDialog()
    assert.ok(failed, '★ 「关不掉」时弹窗必须留着，给用户出口')
    assert.equal(failed.props.confirmLabel, '重试', '★ 给「重试」')
    assert.equal(failed.props.cancelLabel, '关闭弹窗', '★ 给「关闭弹窗」')
    assert.ok(String(failed.props.description ?? '').includes('没有得到回应'), '要把「没回应」说清楚')
    assert.equal(reload.reloads, 0, '关不掉也不许偷偷刷新页面')

    // ①「关闭弹窗」：回到 idle，弹窗消失。
    failed.props.onCancel()
    broadcastRestartChanged(browser.listeners)
    assert.equal(restartApi().snapshot().phase, 'idle')
    assert.equal(
      findElement(renderUntilStable(overlay.component, {}), (element) => element.type?.name === 'RiskConfirmation'),
      undefined,
      '关掉弹窗之后不该再挂着确认框',
    )

    // ②「重试」：这次宿主回答了 202 ⇒ 照样进 closing。
    const failedAgain = await openFailedDialog()
    mode = 'ok'
    await failedAgain.props.onConfirm()
    await flush()
    assert.equal(restartApi().snapshot().phase, 'closing', '★ 重试成功后照样立刻进 closing')
    assert.equal(restartApi().snapshot().shutdownError, null)
    assert.equal(reload.reloads, 0)
  } finally {
    timers.restore()
    restartApi().reset()
  }
})

test('两个按钮互斥：任一流程占着界面时，另一个按钮禁用', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canRestart: true,
    canShutdown: true,
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const section = registrations.find((entry) => entry.name === 'settings.section')
  renderComponent(section.component, {})
  await restartApi().poll({ force: true })
  await flush()
  broadcastRestartChanged(browser.listeners)
  const idle = renderUntilStable(section.component, {})
  assert.equal(restartButtonIn(idle).props.disabled, false, '空闲时重启可用')
  assert.equal(shutdownButtonIn(idle).props.disabled, false, '空闲时关闭可用')
  assert.equal(restartApi().isRestartActive(), false)
  assert.equal(restartApi().isShutdownActive(), false)

  // 重启确认框打开（还没提交）：关闭按钮也得禁用，否则两个弹窗会同时起来。
  restartApi().dispatch({ type: 'confirm' })
  assert.equal(restartApi().isRestartActive(), true)
  broadcastRestartChanged(browser.listeners)
  assert.equal(shutdownButtonIn(renderUntilStable(section.component, {})).props.disabled, true, '★ 重启确认中关闭按钮禁用')

  // 关闭流程：确认中 / 提交中 / 关闭中，重启按钮一律禁用。
  restartApi().reset()
  restartApi().dispatch({ type: 'shutdown-confirm' })
  assert.equal(restartApi().isShutdownActive(), true)
  assert.equal(restartApi().isRestartActive(), false)
  broadcastRestartChanged(browser.listeners)
  const confirming = renderUntilStable(section.component, {})
  assert.equal(restartButtonIn(confirming).props.disabled, true, '★ 关闭确认中重启按钮禁用')
  assert.ok(
    collectText(confirming).join('\n').includes('关闭流程进行中'),
    '禁用要说明原因，不能是一个没解释的灰按钮',
  )

  restartApi().dispatch({ type: 'shutdown-submit' })
  restartApi().dispatch({ type: 'shutdown-accepted', at: Date.now() })
  broadcastRestartChanged(browser.listeners)
  const closing = renderUntilStable(section.component, {})
  assert.equal(restartButtonIn(closing).props.disabled, true, '★ 关闭进行中重启按钮禁用')
  assert.equal(shutdownButtonIn(closing).props.disabled, true, '★ 关闭进行中关闭按钮也禁用（不允许重复提交）')
  assert.equal(shutdownButtonIn(closing).children[0], '正在关闭…', '按进度改文案')
  restartApi().reset()
})

test('拿不到原生原语时关闭行照常工作：两个危险按钮都退回自带 button（AGENTS 3.7 不回归）', async () => {
  const originalLoader = globalThis.window.__ModuleLoader__
  const originalExpose = globalThis.window.__dshBesket
  let fallbackApply
  globalThis.window.__ModuleLoader__ = {
    load(spec) {
      const exports = spec.factory((id) => {
        if (id === 'react') return fakeReact
        throw new Error(`拿不到模块：${id}`)
      })
      fallbackApply = exports.apply
    },
  }
  try {
    const url = `${pathToFileURL(path.join(process.cwd(), 'client.js')).href}?no-primitives-shutdown`
    await import(url)
    assert.equal(typeof fallbackApply, 'function', '拿不到原生原语也必须加载得起来')
    await fallbackApply(makeContext())
    const section = registrations.find((entry) => entry.name === 'settings.section')
    const tree = renderComponent(section.component, {})

    const danger = findAllByClass(tree, 'dsh-plugin-besket-danger')
    assert.equal(danger.length, 2, '★ 重启与关闭两个按钮都要画出来')
    for (const button of danger) {
      assert.equal(button.type, 'button', '★ 都退回自带 button（不是崩掉，也不是空白）')
      assert.match(button.props.className, /dsh-plugin-besket-button/, '兜底按钮带自己的类名（度量照抄原生）')
    }
    assert.deepEqual(danger.map((button) => button.children[1]), ['重启 DSH', '关闭 DSH'], '两个按钮的文案')

    // 关闭按钮的功能不因兜底而丢：照样只派发意图。
    dispatchedTypes.length = 0
    danger[1].props.onClick()
    assert.deepEqual(dispatchedTypes, ['dsh-plugin-besket:request-shutdown'])
  } finally {
    globalThis.window.__ModuleLoader__ = originalLoader
    globalThis.window.__dshBesket = originalExpose
  }
})

test('键值网格的值列必须封顶、标签不许折行（长原因会撑爆版式）', () => {
  // 这条是**源码钉子**，不是渲染测试：真机截图暴露过一次——模型写的「原因」可以有 300 字，
  // `grid-template-columns:max-content max-content` + `flex:none` 会让网格撑到内容那么宽，
  // 于是左侧标题被压成一字一行、面板底部出现横向滚动条。谁改回 max-content 都要先看到这条。
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  assert.match(
    source,
    /grid-template-columns:max-content minmax\(0,320px\)/,
    '★ 值列要封顶：minmax(0,320px) 在 shrink-to-fit 下等于 min(内容宽度, 320px)',
  )
  // 注意：类名在源码里是模板表达式（`${KV_KEY_CLASS}`），不是字面量——针要扎在源码形状上。
  assert.match(
    source,
    /KV_KEY_CLASS\}\{[^}]*white-space:nowrap/,
    '★ 标签永不折行——竖排的「最/近/一/次/重/启」就是它被压窄的证据',
  )
  assert.doesNotMatch(
    source,
    /grid-template-columns:max-content max-content/,
    '★ 不许退回两个 max-content（真机踩过）',
  )
})

// ---------------------------------------------------------------------------
// 关闭流程的模态形态（真机事故回归）
//
// 事故：点「关闭 DSH」→ 勾选 → 确认之后，弹窗退回普通确认框的样子（勾选框还在、
// 「关闭 DSH」又可点），而真正说明「正在关闭」的文案只在被它挡住的设置页与横幅里；
// 300 毫秒后进程退出，页面变死，用户看到的是「点了没反应、然后页面死了」。
// 这个模态是 portal 到 body 的，是页面上唯一一定盖得住设置面板的表面，所以它必须自己说清状态。
// ---------------------------------------------------------------------------

test('关闭弹窗三种形状：确认型要勾选，requested / closing 是信息型（一个可点的控件都没有）', async (t) => {
  const browser = captureBrowser(t, () => okPayload({
    ok: true,
    bootId: 'boot-a',
    pid: 1,
    canShutdown: true,
    blockers: { sessions: [], jobs: 0 },
  }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, {})
  const onShutdownRequest = browser.listeners
    .find((item) => item.type === 'dsh-plugin-besket:request-shutdown')?.handler
  assert.equal(typeof onShutdownRequest, 'function', '宿主必须监听 request-shutdown')

  // ① shutdown-confirming：确认型（原生 RiskConfirmation），勾选之前确认不可用。
  onShutdownRequest()
  broadcastRestartChanged(browser.listeners)
  const confirming = renderUntilStable(overlay.component, {})
  const confirmBox = findElement(confirming, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(confirmBox, '① 确认中：用原生 RiskConfirmation')
  assert.equal(confirmBox.props.confirmLabel, '关闭 DSH', '① 确认按钮的文案')
  assert.equal(confirmBox.props.disabled, false, '① 还没提交，弹窗自己不禁用')
  assert.equal(confirmBox.props.acknowledged, false, '① ★ 勾选之前确认按钮不可用')
  assert.equal(
    findElement(confirming, (element) => element.type?.name === 'Modal'),
    undefined,
    '① 确认阶段不画信息型模态（两个模态会同时出现）',
  )

  // ② shutdown-requested：请求已经在飞 —— 信息型，没有勾选框、没有任何可点的控件。
  restartApi().dispatch({ type: 'shutdown-submit' })
  broadcastRestartChanged(browser.listeners)
  const requested = renderUntilStable(overlay.component, {})
  assert.equal(
    findElement(requested, (element) => element.type?.name === 'RiskConfirmation'),
    undefined,
    '② ★ 在飞：不能再画确认框（勾选框 + 可点的按钮都是假象）',
  )
  const requestedModal = findElement(requested, (element) => element.type?.name === 'Modal')
  assert.ok(requestedModal, '② 在飞：改用信息型模态（portal 到 body）')
  assert.equal(requestedModal.props.headless, true, '② headless：连原生那个关闭按钮都不要（它会是空动作）')
  assert.equal(requestedModal.props.open, true)
  assert.ok(collectText(requestedModal).join('\n').includes('正在请求关闭…'), '② 复用阶段文案')
  assert.equal(countClickables(requestedModal), 0, '② ★ 一个可点的控件都没有')

  // ③ closing：202 已经回来 —— 仍然是信息型，绝不能退回「可点的关闭按钮」。
  restartApi().dispatch({ type: 'shutdown-accepted', at: Date.now() })
  broadcastRestartChanged(browser.listeners)
  const closing = renderUntilStable(overlay.component, {})
  assert.equal(
    findElement(closing, (element) => element.type?.name === 'RiskConfirmation'),
    undefined,
    '③ ★ closing 里不许再出现确认按钮（真机事故就是这里退回的）',
  )
  const closingModal = findElement(closing, (element) => element.type?.name === 'Modal')
  assert.ok(closingModal, '③ closing：信息型模态')
  const text = collectText(closingModal).join('\n')
  assert.ok(text.includes('DSH 正在关闭…'), '③ 标题复用 describeShutdownPhase 的文案')
  assert.ok(text.includes('进程马上就要退出'), '③ 说清进程马上退出')
  assert.ok(text.includes('页面会失去连接'), '③ 说清这个页面会失去连接')
  assert.equal(countClickables(closingModal), 0, '③ ★ 没有可点的确认 / 取消')
  assert.equal(
    findElement(closingModal, (element) => element.type === 'input'),
    undefined,
    '③ ★ 没有勾选框',
  )
  // 遮罩点击与 Esc 都走 onClose：在 closing 里它必须是空动作，否则这个模态会被点掉。
  closingModal.props.onClose()
  assert.equal(restartApi().snapshot().phase, 'closing', '③ ★ Esc / 遮罩不能把「正在关闭」收掉')

  // ④ 关不掉：回到确认型 —— 仍然是「重试 / 关闭弹窗」那一套（语义没变）。
  //（`shutdown-request-timeout` 只在「等宿主回答」时有效，所以要重跑一遍 提交 → 超时。）
  restartApi().reset()
  restartApi().dispatch({ type: 'shutdown-confirm' })
  restartApi().dispatch({ type: 'shutdown-submit' })
  restartApi().dispatch({ type: 'shutdown-request-timeout', at: Date.now() })
  broadcastRestartChanged(browser.listeners)
  const failed = renderUntilStable(overlay.component, {})
  const failedBox = findElement(failed, (element) => element.type?.name === 'RiskConfirmation')
  assert.ok(failedBox, '④ 关不掉：回到原生 RiskConfirmation')
  assert.equal(failedBox.props.confirmLabel, '重试')
  assert.equal(failedBox.props.cancelLabel, '关闭弹窗')
  assert.equal(failedBox.props.disabled, undefined, '④ 走原生默认（勾选状态决定可用性）')
  restartApi().reset()
})

test('关闭落定（closed）：模态说「实例已关闭，可以关掉这个页面」，只有一个「知道了」能收掉它', async (t) => {
  const browser = captureBrowser(t, () => okPayload({ ok: true, bootId: 'boot-a', pid: 1, canShutdown: true }))
  restartApi().reset()
  await loaded.apply(makeContext())
  const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
  renderComponent(overlay.component, {})
  for (const event of [
    { type: 'shutdown-confirm' },
    { type: 'shutdown-submit' },
    { type: 'shutdown-accepted', at: Date.now() },
    { type: 'shutdown-elapsed' },
  ]) {
    restartApi().dispatch(event)
  }
  broadcastRestartChanged(browser.listeners)
  const tree = renderUntilStable(overlay.component, {})

  const modal = findElement(tree, (element) => element.type?.name === 'Modal')
  assert.ok(modal, '★ 落定之后模态还要在：横幅会被设置面板挡住，模态才是那个可靠的表面')
  const text = collectText(modal).join('\n')
  assert.ok(text.includes('实例已关闭'), '★ 标题说「实例已关闭」')
  assert.ok(text.includes('可以关掉这个页面'), '★ 正文说「可以关掉这个页面」')
  assert.ok(text.includes('重新启动 DSH'), '要说清要再启动得去启动器 / 终端')
  assert.ok(text.includes('标签页'), '要给「关掉本页」的提示（而不是替用户关）')
  const buttons = findAll(modal, (element) => element.type === 'button' || element.type?.name === 'Button')
  assert.equal(buttons.length, 1, '★ 只给一个出口')
  assert.equal(buttons[0].children?.[0], '知道了', '★ 是「知道了」，不是「重新加载」也不是「重试」')
  assert.equal(typeof buttons[0].props.onClick, 'function', '它是真能点的：点了就是把模态收掉')

  // 点「知道了」：只收模态，状态与横幅都不动（收掉不丢信息）。
  buttons[0].props.onClick()
  const dismissed = renderUntilStable(overlay.component, {})
  assert.equal(
    findElement(dismissed, (element) => element.type?.name === 'Modal'),
    undefined,
    '★ 收掉之后模态不再出现',
  )
  assert.equal(restartApi().snapshot().phase, 'closed', '收掉的是模态，不是状态')
  assert.ok(findByClass(dismissed, 'dsh-plugin-besket-banner-card'), '★ 横幅还在页面上：收掉模态不丢信息')
  restartApi().reset()
})

test('原生 Modal 拿不到时，信息型模态仍然退回自带的整页覆盖层（AGENTS 3.7 不回归）', async () => {
  const originalLoader = globalThis.window.__ModuleLoader__
  const originalExpose = globalThis.window.__dshBesket
  let fallbackApply
  globalThis.window.__ModuleLoader__ = {
    load(spec) {
      const exports = spec.factory((id) => {
        if (id === 'react') return fakeReact
        throw new Error(`拿不到模块：${id}`)
      })
      fallbackApply = exports.apply
    },
  }
  try {
    const url = `${pathToFileURL(path.join(process.cwd(), 'client.js')).href}?no-primitives-info`
    await import(url)
    assert.equal(typeof fallbackApply, 'function', '拿不到原生原语也必须加载得起来')
    await fallbackApply(makeContext())

    // 推进到 closing：这个 bundle 副本有自己的模块级态机（抓手也换成了它自己的）。
    const api = restartApi()
    api.dispatch({ type: 'shutdown-confirm' })
    api.dispatch({ type: 'shutdown-submit' })
    api.dispatch({ type: 'shutdown-accepted', at: Date.now() })
    const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
    const tree = renderComponent(overlay.component, {})
    assert.notEqual(tree, null, '★ 拿不到原生 Modal 也必须画得出来（绝不能什么都不出现）')

    const infoModal = findElement(tree, (element) => element.type?.name === 'FallbackInfoModal')
    assert.ok(infoModal, '★ 退回自带的整页覆盖层')
    assert.equal(infoModal.props.open, true)
    assert.equal(
      findElement(tree, (element) => element.type?.name === 'Modal'),
      undefined,
      '这条路本来就没有原生 Modal',
    )
    assert.ok(collectText(infoModal).join('\n').includes('DSH 正在关闭…'), '内容照旧（复用同一套内容块）')
    assert.equal(countClickables(infoModal), 0, '★ 兜底里也不给按钮')

    // 兜底控件自己的契约：只说话；按钮一律由调用方作为 children 传进来。
    const { FallbackInfoModal } = globalThis.window.__dshBesket.fallbacks
    assert.equal(typeof FallbackInfoModal, 'function')
    assert.equal(FallbackInfoModal({ open: false }), null, '关着的时候什么都不渲染')
    const manual = FallbackInfoModal({
      open: true,
      title: '实例已关闭，可以关掉这个页面',
      children: [fakeReact.createElement('p', { key: 'x' }, '实例已关闭，可以关掉这个页面')],
    })
    assert.equal(manual.props.role, 'dialog')
    assert.equal(manual.props['aria-modal'], 'true')
    assert.ok(collectText(manual).join('\n').includes('实例已关闭'))
    assert.equal(countClickables(manual), 0, '★ 兜底卡片不会凭空多出一个关闭按钮')
  } finally {
    globalThis.window.__ModuleLoader__ = originalLoader
    globalThis.window.__dshBesket = originalExpose
  }
})


// ---------------------------------------------------------------------------
// 组件级开关：客户端在挂载时探测各组件是否可用，再决定注册哪些槽位
//
// 「关掉一个组件」在 host 上是「那条路由根本不存在」，所以客户端唯一的判据就是探针。
// 方向上选的是**安全的那一侧**：探不到就不显示入口，而不是留一个点了报错的按钮。
// 这两个用例各自重新加载一份 bundle（探针结果按模块实例缓存，必须用新实例）。
// ---------------------------------------------------------------------------

/** 把 bundle 重新加载一份（新的模块实例 = 新的探针状态），返回它的 apply。 */
async function loadBundleCopy(tag, fetchImpl) {
  const originalLoader = globalThis.window.__ModuleLoader__
  const originalExpose = globalThis.window.__dshBesket
  const originalFetch = globalThis.fetch
  let probeApply
  globalThis.window.__ModuleLoader__ = {
    load(spec) {
      probeApply = spec.factory(makeRequire()).apply
    },
  }
  globalThis.fetch = fetchImpl
  await import(`${pathToFileURL(path.join(process.cwd(), 'client.js')).href}?${tag}`)
  return {
    apply: probeApply,
    restore() {
      globalThis.window.__ModuleLoader__ = originalLoader
      globalThis.fetch = originalFetch
      globalThis.window.__dshBesket = originalExpose
    },
  }
}

test('组件探针：只关掉重启时，设置页不注册、重启界面不渲染，排障抓手如实报告', async () => {
  const probed = []
  const copy = await loadBundleCopy('probe-restart-off', async (url) => {
    probed.push(String(url))
    // 关掉的组件把那一条路由整个摘掉 ⇒ 探针 404（这里模拟的就是它）。
    if (String(url).includes('/restart/status')) {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'TARGET_NOT_FOUND' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true }) }
  })
  try {
    await copy.apply(makeContext())

    assert.deepEqual(probed.sort(), [
      '/api/besket/approve/status',
      '/api/besket/cost/status',
      '/api/besket/notify/status',
      '/api/besket/restart/status',
      '/api/besket/session/status',
      '/api/besket/turn/status',
    ], '六个组件各探一次（同源只读 GET）')
    assert.deepEqual(slotInjections.sort(), [
      'contextMenu.icon',
      'conversation.chat.assistant-actions',
      'conversation.chat.turnTail',
      'conversation.chat.turnTail',
      'settings.section',
      'settings.section',
      'settings.section',
      'shell.overlay',
    ], '★ 关掉重启后设置页只剩提醒、花费与自动审批三节')
    assert.equal(registrations.filter((entry) => entry.name === 'settings.section').length, 3,
      '关掉重启就只剩提醒、花费与自动审批三节')
    assert.equal(registrations.some((entry) => entry.options.id === 'besket-restart'), false,
      '★ 关掉重启就不该注册热重启那一节')
    assert.deepEqual(globalThis.window.__dshBesket.features(), {
      session: true,
      turn: true,
      restart: false,
      notify: true,
      cost: true,
      approve: true,
    }, '排障抓手要如实报告这次探测到的开关')

    // 弹窗宿主里不再有重启/关闭那一套：剩下的删除用途没有目标时什么都不渲染。
    const overlay = registrations.find((entry) => entry.name === 'shell.overlay')
    assert.ok(overlay, '只要还有组件可用，弹窗宿主就得在')
    assert.equal(renderComponent(overlay.component, {}), null, '★ 重启界面不该再冒出来')
  } finally {
    copy.restore()
  }
})

test('组件探针：全部探不到（网络错误）时一个槽位都不注册，方向是「少显示」', async () => {
  const copy = await loadBundleCopy('probe-all-off', async () => {
    throw new Error('探针请求失败')
  })
  try {
    await copy.apply(makeContext())

    assert.deepEqual(slotInjections, [], '★ 一个组件都探不到时不该注册任何槽位')
    assert.deepEqual(registrations, [])
    assert.deepEqual(globalThis.window.__dshBesket.features(), {
      session: false,
      turn: false,
      restart: false,
      notify: false,
      cost: false,
      approve: false,
    })
  } finally {
    copy.restore()
  }
})

// ---------------------------------------------------------------------------
// 提醒与花费（notify / cost 两个独立组件行）：金额折算、峰谷判定、设置存取、完成铃声
// ---------------------------------------------------------------------------

/** bundle 暴露的提醒与花费排障抓手（两行共用的纯函数与设置都在它上面）。 */
function observeApi() {
  const expose = globalThis.window.__dshBesket
  assert.ok(expose?.observe, 'bundle 要暴露 observe 排障抓手')
  return expose.observe
}

test('完成铃声：没有音频能力时安静地返回 false，不抛也不缓存失败', () => {
  const api = observeApi()
  api.resetAudio()
  const original = globalThis.AudioContext
  delete globalThis.AudioContext
  try {
    assert.equal(api.play('chime', 0.5), false, '拿不到 AudioContext 时只放弃播放')
  } finally {
    globalThis.AudioContext = original
    api.resetAudio()
  }
})

test('每轮花费：按路由与峰谷单价折算，缓存命中比未命中便宜得多', () => {
  const api = observeApi()
  const usage = {
    uncachedInputTokens: 1000,
    cacheReadTokens: 2000,
    outputTokens: 500,
    routes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  }
  const peak = api.computeTurnCost(usage, { peak: true })
  assert.equal(peak.known, true)
  // 1000 × 2 + 2000 × 0.04 + 500 × 8 = 6080 / 1e6
  assert.ok(Math.abs(peak.cost - 0.00608) < 1e-9, `高峰金额不对：${peak.cost}`)
  assert.equal(peak.currency, 'CNY')
  assert.equal(api.formatCost(peak.cost, peak.currency), '¥0.0061')

  const offPeak = api.computeTurnCost(usage, { peak: false })
  assert.ok(Math.abs(offPeak.cost - 0.00304) < 1e-9, `空闲金额不对：${offPeak.cost}`)
  assert.equal(api.formatCost(offPeak.cost), '¥0.0030')
})

test('每轮花费：openrouter 的 provider/model 前缀按模型名归一化后命中内置价', () => {
  const api = observeApi()
  const usage = {
    uncachedInputTokens: 2,
    cacheReadTokens: 85410,
    cacheWriteTokens: 1717,
    outputTokens: 266,
    routes: [{ provider: 'openrouter', model: 'anthropic/claude-opus-5.5' }],
  }
  const result = api.computeTurnCost(usage, { peak: true })
  assert.equal(result.known, true, 'openrouter 的 anthropic/claude-opus-5.5 要能查到价')
  assert.equal(result.currency, 'USD')
  assert.equal(result.pricingKey, 'claude-opus-5-5', '点号版本号要归一化成横线')
  assert.equal(result.matched, 'model')
  // (2×4 + 85410×0.2 + 1717×5 + 266×20) / 1e6 = 0.030995
  assert.ok(Math.abs(result.cost - 0.030995) < 1e-9, `金额不对：${result.cost}`)
  assert.equal(api.formatCost(result.cost, result.currency), '$0.0310')
})

test('每轮花费：模型名归一化覆盖版本点号、日期后缀与 -latest', () => {
  const api = observeApi()
  const costOf = (model) => {
    const result = api.computeTurnCost({
      uncachedInputTokens: 1_000_000,
      outputTokens: 0,
      routes: [{ provider: 'openrouter', model }],
    }, { peak: true })
    return result.known ? result : null
  }
  const dated = costOf('openai/gpt-5.1-2025-11-13')
  assert.ok(dated, '带日期的 gpt-5.1 要能命中')
  assert.equal(dated.pricingKey, 'gpt-5-1')
  assert.ok(Math.abs(dated.cost - 1.25) < 1e-9)

  const latest = costOf('x-ai/grok-4.7-latest')
  assert.ok(latest, '带 -latest 的 grok-4.7 要能命中')
  assert.equal(latest.pricingKey, 'grok-4-7')

  const prefix = costOf('openai/gpt-5-chat-latest')
  assert.ok(prefix, 'gpt-5 家族的变体按前缀落到 gpt-5')
  assert.equal(prefix.pricingKey, 'gpt-5')
  assert.equal(prefix.matched, 'prefix')
})

test('每轮花费：未知模型只报「—」，拿不到用量时返回 null，不猜价格', () => {
  const api = observeApi()
  const result = api.computeTurnCost({
    uncachedInputTokens: 10,
    outputTokens: 5,
    routes: [{ provider: 'openrouter', model: 'some/unknown-model' }],
  }, { peak: true })
  assert.equal(result.known, false)
  assert.equal(result.route.provider, 'openrouter')
  assert.equal(api.formatCost(0), '¥0')
  assert.equal(api.formatCost(0.00001), '<¥0.0001')
  assert.equal(api.formatCost(1.5), '¥1.50')
  assert.equal(api.formatCost(0.5, 'USD'), '$0.5000')
  assert.equal(api.computeTurnCost(undefined), null)
})

test('每轮花费：高峰时段按北京时间工作日 9–12 与 14–18 判定', () => {
  const api = observeApi()
  // 2026-11-09 是周一、2026-11-07 是周六（北京时间）。
  assert.equal(api.isPeakPricingTime(Date.UTC(2026, 10, 9, 2, 0)), true, '周一 10:00 是高峰')
  assert.equal(api.isPeakPricingTime(Date.UTC(2026, 10, 9, 4, 30)), false, '周一 12:30 不是高峰')
  assert.equal(api.isPeakPricingTime(Date.UTC(2026, 10, 9, 6, 30)), true, '周一 14:30 是高峰')
  assert.equal(api.isPeakPricingTime(Date.UTC(2026, 10, 7, 2, 0)), false, '周六 10:00 不是高峰')
})

test('每轮花费：自定义价目表可以覆盖内置表，恢复后回到内置价', () => {
  const api = observeApi()
  try {
    api.save({ pricing: {
      'openrouter/anthropic/claude-sonnet-5.5': {
        currency: 'USD',
        peak: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
      },
    } })
    const usage = {
      uncachedInputTokens: 1_000_000,
      outputTokens: 0,
      routes: [{ provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' }],
    }
    const custom = api.computeTurnCost(usage, { peak: true })
    assert.equal(custom.known, true)
    assert.equal(custom.currency, 'USD')
    assert.ok(Math.abs(custom.cost - 3) < 1e-9, `自定义金额不对：${custom.cost}`)

    api.save({ pricing: null })
    const restored = api.computeTurnCost(usage, { peak: true })
    assert.equal(restored.known, true, '恢复内置表后这个模型按内置的模型级价目估算')
    assert.equal(restored.currency, 'USD')
    assert.equal(restored.pricingKey, 'claude-sonnet-5-5')
    assert.ok(Math.abs(restored.cost - 2) < 1e-9, `内置金额不对：${restored.cost}`)
  } finally {
    api.save({ pricing: null })
  }
})

test('设置：保存 / 读取 / 恢复默认，读写的是浏览器本地存储', () => {
  const api = observeApi()
  const store = new Map()
  globalThis.window.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }
  try {
    api.reset()
    const defaults = api.prefs()
    assert.equal(defaults.chime, true)
    assert.equal(defaults.sound, 'chime')
    assert.equal(defaults.volume, 0.6)
    assert.equal(defaults.cost, true)
    assert.equal(defaults.scope, 'all')

    api.save({ sound: 'bell', volume: 0.25, scope: 'current' })
    assert.equal(store.size, 1, '保存后要写进 localStorage')
    api.reset()
    const restored = api.prefs()
    assert.equal(restored.sound, 'bell')
    assert.equal(restored.volume, 0.25)
    assert.equal(restored.scope, 'current')
  } finally {
    delete globalThis.window.localStorage
    api.save({ sound: 'chime', volume: 0.6, scope: 'all', pricing: null, chime: true, cost: true })
    api.reset()
  }
})

test('改名兼容：新键读不到时退回旧键 dsh-agent-control:observe，保存后写新键', () => {
  const api = observeApi()
  const store = new Map([['dsh-agent-control:observe', JSON.stringify({ chime: false, cost: false, sound: 'bell' })]])
  globalThis.window.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }
  try {
    api.reset()
    const restored = api.prefs()
    assert.equal(restored.chime, false, '旧键里的 chime 要读出来')
    assert.equal(restored.cost, false, '旧键里的 cost 要读出来')
    assert.equal(restored.sound, 'bell')
    api.save({ volume: 0.4 })
    assert.ok(store.has('dsh-plugin-besket:observe'), '保存后写到新键')
  } finally {
    delete globalThis.window.localStorage
    api.reset()
  }
})

test('完成铃声：只在 running 由真变假的边沿响一次，首次快照与重复快照都不响', () => {
  const api = observeApi()
  const started = []
  const originalAudio = globalThis.AudioContext
  globalThis.AudioContext = class {
    constructor() {
      this.state = 'running'
      this.currentTime = 0
      this.destination = {}
    }

    createGain() {
      return {
        gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      }
    }

    createOscillator() {
      return {
        type: 'sine',
        frequency: { value: 0 },
        connect() {},
        start() { started.push('start') },
        stop() {},
      }
    }

    resume() { return Promise.resolve() }
  }
  try {
    api.resetAudio()
    api.reset()
    api.save({ chime: true, sound: 'chime', scope: 'all' })

    // 1) 页面刚打开：之前没有任何 running=true 的记录，不能把「现在在跑」当成「刚完成」。
    api.notify(new Map(), new Map([['s1', { running: true }]]))
    assert.equal(started.length, 0, '首次快照不响')

    // 2) 真边沿：true → false，三音各起一次振荡器。
    const before = api.stats().chimes
    api.notify(new Map([['s1', { running: true }]]), new Map([['s1', { running: false }]]))
    assert.equal(started.length, 3, '完成时响一次（三音）')
    assert.equal(api.stats().chimes, before + 1, '排障抓手要如实记下响过几次')

    // 3) 同一份 false 快照再来一次，不该再响。
    api.notify(new Map([['s1', { running: false }]]), new Map([['s1', { running: false }]]))
    assert.equal(started.length, 3, '重复快照不响')

    // 4) 关掉开关就不响。
    api.save({ chime: false })
    api.notify(new Map([['s2', { running: true }]]), new Map([['s2', { running: false }]]))
    assert.equal(started.length, 3, '关掉开关后不响')
  } finally {
    globalThis.AudioContext = originalAudio
    api.resetAudio()
    api.save({ chime: true })
    api.reset()
  }
})

test('每轮花费徽章：有精确用量时显示金额，设置里关掉后不渲染', async () => {
  await loaded.apply(makeContext())
  const entry = registrations.find((item) => item.options.id === 'besket-turn-cost')
  assert.ok(entry, 'observe 可用时要注册花费徽章')
  const turn = {
    turn: 3,
    data: {
      get: () => ({
        tokenUsage: {
          uncachedInputTokens: 1_000_000,
          outputTokens: 0,
          routes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
        },
      }),
      source: () => undefined,
    },
  }
  const api = observeApi()
  try {
    api.save({ cost: true, pricing: null })
    const tree = renderComponent(entry.component, { turn })
    assert.ok(tree, '应当渲染花费徽章')
    assert.equal(tree.props['data-besket-turn-cost'], 'known')
    assert.match(String(tree.children?.[0] ?? ''), /^¥/, '徽章上显示的是一行金额')

    api.save({ cost: false })
    assert.equal(renderComponent(entry.component, { turn }), null, '关掉每轮花费后不渲染')
  } finally {
    api.save({ cost: true, pricing: null })
    api.reset()
  }
})

test('组件探针：只关掉提醒时，铃声设置节不注册，但花费徽章与花费设置节照常', async () => {
  const copy = await loadBundleCopy('probe-notify-off', async (url) => {
    if (String(url).includes('/notify/status')) {
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true }) }
  })
  try {
    await copy.apply(makeContext())
    assert.equal(registrations.some((item) => item.options.id === 'besket-notify'), false,
      '★ 关掉提醒后不该注册铃声设置节')
    assert.equal(registrations.some((item) => item.options.id === 'besket-turn-cost'), true,
      '花费徽章属于另一行，不受影响')
    assert.equal(registrations.some((item) => item.options.id === 'besket-cost'), true,
      '花费设置节同样不受影响')
    assert.equal(globalThis.window.__dshBesket.features().notify, false)
    assert.equal(globalThis.window.__dshBesket.features().cost, true)
  } finally {
    copy.restore()
  }
})

test('组件探针：只关掉花费时，徽章与花费设置节都不注册，但铃声设置节照常', async () => {
  const copy = await loadBundleCopy('probe-cost-off', async (url) => {
    if (String(url).includes('/cost/status')) {
      return { ok: false, status: 404, json: async () => ({ ok: false }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true }) }
  })
  try {
    await copy.apply(makeContext())
    assert.equal(registrations.some((item) => item.options.id === 'besket-turn-cost'), false,
      '★ 关掉花费后不该注册花费徽章')
    assert.equal(registrations.some((item) => item.options.id === 'besket-cost'), false,
      '★ 关掉花费后不该注册花费设置节')
    assert.equal(registrations.some((item) => item.options.id === 'besket-notify'), true,
      '铃声设置节属于另一行，不受影响')
    assert.equal(globalThis.window.__dshBesket.features().cost, false)
    assert.equal(globalThis.window.__dshBesket.features().notify, true)
  } finally {
    copy.restore()
  }
})

// ---------------------------------------------------------------------------
// 系统通知（notify 行里的第二个子开关）：完成边沿、权限、点击跳转
// ---------------------------------------------------------------------------

/** 一个够用的 Notification 替身：记下每条通知与它的构造参数，并可按测试扭转权限。 */
function installFakeNotification(permission, shown, requests) {
  const original = globalThis.Notification
  class FakeNotification {
    constructor(title, options) {
      this.title = title
      this.options = options
      shown.push(this)
    }

    close() {
      this.closed = true
    }
  }
  FakeNotification.permission = permission
  FakeNotification.requestPermission = async () => {
    requests.push(FakeNotification.permission)
    if (FakeNotification.permission === 'default') FakeNotification.permission = 'granted'
    return FakeNotification.permission
  }
  globalThis.Notification = FakeNotification
  return { Fake: FakeNotification, restore: () => { globalThis.Notification = original } }
}

test('系统通知：完成边沿按会话弹一条，标题是会话名，点击跳回该会话', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const opened = []
  const fake = installFakeNotification('granted', shown, requests)
  try {
    await loaded.apply(makeContext({
      sessions: { list: { getSnapshot: () => ({ byId: { s1: { title: '修一个长任务' } } }) } },
      uiWorkspace: { openSession: (id) => opened.push(id) },
    }))
    api.reset()
    api.save({ systemNotify: true, chime: false, scope: 'all' })
    // 把「先响铃、后弹窗」的延迟调成 0：这个用例只关心弹了什么，不关心时序。
    api.setNotificationDelay(0)

    // 页面刚打开：之前没有任何 running=true 的记录，不能把「现在在跑」当成「刚完成」。
    api.notify(new Map(), new Map([['s1', { running: true }]]))
    assert.equal(shown.length, 0, '首次快照不弹')

    const before = api.stats().notifications
    api.notify(new Map([['s1', { running: true }]]), new Map([['s1', { running: false }]]))
    assert.equal(shown.length, 1, '完成时弹一条')
    assert.equal(shown[0].title, '任务完成')
    assert.equal(shown[0].options.body, '修一个长任务', '正文优先用会话标题')
    assert.equal(shown[0].options.silent, true, '声音归铃声，通知不重复响')
    assert.match(String(shown[0].options.tag), /s1$/, 'tag 按会话固定，重复完成是替换而不是堆叠')
    assert.equal(api.stats().notifications, before + 1, '排障抓手要如实记下弹过几条')

    shown[0].onclick()
    assert.deepEqual(opened, ['s1'], '点通知要回到对应会话')
    assert.equal(shown[0].closed, true, '点完关掉这条通知')
    assert.equal(requests.length, 0, '★ 完成边沿绝不主动请求权限')
  } finally {
    fake.restore()
    api.save({ systemNotify: false, chime: true })
    api.reset()
  }
})

test('系统通知：未授权或开关关掉时安静跳过，show() 如实返回 false', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('default', shown, requests)
  try {
    api.reset()
    api.save({ systemNotify: true, chime: false })
    api.setNotificationDelay(0)

    api.notify(new Map([['s2', { running: true }]]), new Map([['s2', { running: false }]]))
    assert.equal(shown.length, 0, '没授权就不弹')
    assert.equal(api.systemNotify.show('s2'), false, 'show() 在未授权时返回 false')

    fake.Fake.permission = 'denied'
    api.notify(new Map([['s2', { running: true }]]), new Map([['s2', { running: false }]]))
    assert.equal(shown.length, 0, '被拒后也不弹')

    fake.Fake.permission = 'granted'
    api.save({ systemNotify: false })
    api.notify(new Map([['s2', { running: true }]]), new Map([['s2', { running: false }]]))
    assert.equal(shown.length, 0, '开关关掉就不弹')

    api.save({ systemNotify: true })
    api.notify(new Map([['s2', { running: true }]]), new Map([['s2', { running: false }]]))
    assert.equal(shown.length, 1, '开关打开且已授权才弹')
  } finally {
    fake.restore()
    api.save({ systemNotify: false, chime: true })
    api.reset()
  }
})

test('系统通知：requestPermission 永不落定时，超时后仍返回一个结果（不能让按钮永远没反馈）', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('default', shown, requests)
  try {
    // 无头浏览器 / 被策略阻断的页面会返回一个永不 resolve 的 Promise：
    // 旧实现直接 .then，于是按钮点下去没有任何反馈。
    fake.Fake.requestPermission = () => new Promise(() => {})
    const started = Date.now()
    const result = await api.systemNotify.request()
    const elapsed = Date.now() - started
    assert.equal(result, 'default', '超时后按当前权限返回')
    assert.ok(elapsed >= 5500, '应当等满超时窗口再放弃，实际 ' + elapsed + 'ms')
  } finally {
    fake.restore()
    api.reset()
  }
})

test('系统通知：权限只在主动调用时申请，已授权后不再反复请求', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('default', shown, requests)
  try {
    api.reset()
    assert.equal(api.systemNotify.supported(), true)
    assert.equal(api.systemNotify.permission(), 'default')

    const result = await api.systemNotify.request()
    assert.equal(result, 'granted')
    assert.equal(requests.length, 1, '第一次请求走浏览器授权')

    assert.equal(await api.systemNotify.request(), 'granted')
    assert.equal(requests.length, 1, '已授权后不再重复调用 requestPermission')
  } finally {
    fake.restore()
    api.reset()
  }
})

test('系统通知：先响铃、再弹窗，两者之间留出延迟窗口', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('granted', shown, requests)
  try {
    await loaded.apply(makeContext())
    api.reset()
    api.save({ systemNotify: true, chime: false, scope: 'all' })
    api.setNotificationDelay(60)

    api.notify(new Map([['s9', { running: true }]]), new Map([['s9', { running: false }]]))
    assert.equal(shown.length, 0, '延迟窗口内还不能弹——要让铃声先响')

    await new Promise((resolve) => setTimeout(resolve, 140))
    assert.equal(shown.length, 1, '延迟结束后弹出系统通知')
  } finally {
    fake.restore()
    api.setNotificationDelay(600)
    api.save({ systemNotify: false, chime: true })
    api.reset()
  }
})

test('系统通知：设置节里能渲染开关与权限状态，未授权时也如实说明', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('default', shown, requests)
  try {
    await loaded.apply(makeContext())
    const entry = registrations.find((item) => item.options.id === 'besket-notify')
    assert.ok(entry, 'notify 行可用时要注册设置节')
    const tree = renderComponent(entry.component, {})
    const text = JSON.stringify(tree)
    assert.match(text, /系统通知/, '要有系统通知这一行')
    assert.match(text, /尚未授权/, '权限状态要如实显示')
    assert.match(text, /测试通知/, '要有一个可以手动验证的按钮')
  } finally {
    fake.restore()
    api.save({ systemNotify: false })
    api.reset()
  }
})

test('设置页的开关是 role=switch 的按钮（不再是 checkbox），权限状态是独立的辅助文案', async () => {
  const api = observeApi()
  const fake = installFakeNotification('default', [], [])
  try {
    api.save({ chime: true, volume: 0.6, systemNotify: false, cost: true })
    await loaded.apply(makeContext())

    const notify = registrations.find((item) => item.options.id === 'besket-notify')
    const tree = renderComponent(notify.component, {})

    // 原生 Switch 在场时，树里留下的是「函数组件 + props」这一层（假 React 不展开函数组件），
    // 所以按组件名认，而不是按它渲染出来的节点类型认。
    assert.equal(globalThis.window.__dshBesket.usingNativeSwitch(), true, '这次用的是原生 Switch')
    const isSwitch = (element) => typeof element.type === 'function'
      && element.type.name === 'Switch'
      && element.props !== null && typeof element.props === 'object'
      && Object.prototype.hasOwnProperty.call(element.props, 'checked')
    const switches = findAll(tree, isSwitch)
    assert.equal(switches.length, 2, '提醒这一节有铃声与系统通知两个开关')
    assert.deepEqual(
      switches.map((element) => element.props.label),
      ['任务完成时响铃', '系统通知'],
      '开关的 aria-label 用行标题（不是空标签）',
    )
    assert.equal(switches[0].props.checked, true, '铃声默认开着')
    assert.equal(switches[1].props.checked, false, '系统通知默认关着')
    assert.equal(switches[1].props.disabled, false, '权限未定时开关仍可拨（点击时才申请权限）')

    // ★ 一个 checkbox 都不该再有：开关换成了 button[role=switch]。
    assert.equal(
      findAll(tree, (element) => element.type === 'input' && element.props?.type === 'checkbox').length,
      0,
      '★ 开关不再是 input[type=checkbox]',
    )
    // ★ 也不再有任何 label：开关的文案靠 aria-label，权限文字不再被包进 label 里。
    assert.equal(findAll(tree, (element) => element.type === 'label').length, 0, '★ 不再用 label 包控件')

    // 权限状态是独立的辅助文案（12/18 tertiary）。
    const hints = findAll(tree, (element) => element.props?.className === 'dsh-plugin-besket-observe-hint')
    assert.equal(hints.length, 1, '权限状态要有自己的一行辅助文案')
    assert.equal(collectText(hints[0]).join(''), '尚未授权')

    // 滑块仍是原生 range（无障碍与键盘行为都来自它），已填充比例走行内自定义属性。
    const ranges = findAll(tree, (element) => element.type === 'input' && element.props?.type === 'range')
    assert.equal(ranges.length, 1)
    assert.equal(String(ranges[0].props.style['--dsh-plugin-besket-range-fill']), '60%')

    // 花费那一节的开关同样是原生 Switch。
    const cost = registrations.find((item) => item.options.id === 'besket-cost')
    const costTree = renderComponent(cost.component, {})
    const costSwitches = findAll(costTree, isSwitch)
    assert.equal(costSwitches.length, 1, '每轮花费只有一个开关')
    assert.equal(costSwitches[0].props.label, '每轮显示花费')
    assert.equal(costSwitches[0].props.checked, true)
  } finally {
    fake.restore()
    api.save({ chime: true, volume: 0.6, systemNotify: false, cost: true })
    api.reset()
  }
})

test('开关：拿不到原生 Switch 时，兜底仍是 button[role=switch]，onChange 交出的是新值', () => {
  const { FallbackSwitch } = globalThis.window.__dshBesket.fallbacks
  assert.equal(typeof FallbackSwitch, 'function', '兜底开关要挂在排障抓手上')

  const changes = []
  const off = FallbackSwitch({ checked: false, label: '任务完成提醒', onChange: (next) => changes.push(next) })
  assert.equal(off.type, 'button', '兜底是真正的 button（键盘可达）')
  assert.equal(off.props.type, 'button')
  assert.equal(off.props.role, 'switch')
  assert.equal(off.props['aria-checked'], false, '关着时 aria-checked=false')
  assert.equal(off.props['aria-label'], '任务完成提醒', '没有可见文案的开关必须带 aria-label')
  assert.match(String(off.props.className), /dsh-plugin-besket-switch/)
  // 结构照官方原语：一个 span 滑块，而不是 ::after 伪元素。
  assert.equal(off.children.length, 1)
  assert.equal(off.children[0].type, 'span')
  assert.equal(off.children[0].props.className, 'dsh-plugin-besket-switch-thumb')
  off.props.onClick()
  assert.deepEqual(changes, [true], '★ 点一下交出新值 true（与原生 Switch 同一套语义）')

  const on = FallbackSwitch({ checked: true, label: 'x', disabled: true, onChange: () => {} })
  assert.equal(on.props['aria-checked'], true)
  assert.equal(on.props.disabled, true)
})

/** 在假元素树里找符合条件的节点（测试里的树是普通对象，没有 DOM）。 */
function findNodes(tree, predicate, out = []) {
  if (tree === null || typeof tree !== 'object') return out
  if (predicate(tree)) out.push(tree)
  for (const child of tree.children ?? []) findNodes(child, predicate, out)
  return out
}

/**
 * 取「测试通知」按钮。
 *
 * 原生 Button 存在时，树里留下的是「函数组件 + props」这一层（假 React 不展开函数组件），
 * 所以按文案 + onClick 认，而不是按节点类型认。
 */
function findTestNotifyButton(tree) {
  const nodes = findNodes(tree, (node) => node.children?.[0] === '测试通知' && typeof node.props?.onClick === 'function')
  return nodes[0]
}

test('系统通知：点「测试通知」会真的发出一条并给出结果；没权限时说明原因', async () => {
  const api = observeApi()
  const shown = []
  const requests = []
  const fake = installFakeNotification('granted', shown, requests)
  try {
    await loaded.apply(makeContext())
    const entry = registrations.find((item) => item.options.id === 'besket-notify')
    assert.ok(entry, 'notify 行可用时要注册设置节')

    // 已授权：按钮可点，点一次弹一条，并显示「已发出」。
    api.save({ systemNotify: false })
    api.setNotificationDelay(0)
    let tree = renderUntilStable(entry.component, {})
    let button = findTestNotifyButton(tree)
    assert.ok(button, '要有测试通知按钮')
    assert.equal(button.props.disabled, false, '已授权时按钮可点（不再依赖滞后的 state）')
    const before = shown.length
    const beforeCount = api.stats().notifications
    button.props.onClick()
    await flush()
    flushUpdates()
    tree = renderComponent(entry.component, {})
    assert.equal(shown.length, before + 1, '点一次要真的弹一条')
    assert.match(JSON.stringify(tree), /已发出/, '要点明结果，不能默默无反应')
    assert.equal(api.stats().notifications, beforeCount + 1, '计数要与真实弹出次数一致')

    // 没权限：按钮仍可点（只有 unsupported 才禁用），点击后说明「没有授予」。
    fake.Fake.permission = 'default'
    fake.Fake.requestPermission = async () => 'default'
    tree = renderComponent(entry.component, {})
    button = findTestNotifyButton(tree)
    assert.equal(button.props.disabled, false, '权限未定时按钮仍可点，点击时再申请')
    button.props.onClick()
    await flush()
    flushUpdates()
    tree = renderComponent(entry.component, {})
    const text = JSON.stringify(tree)
    assert.match(text, /没有授予通知权限/, '没权限时要说明原因')
    assert.equal(shown.length, before + 1, '没权限时不能假装发过')
  } finally {
    fake.restore()
    api.save({ systemNotify: false })
    api.reset()
  }
})

// ---------------------------------------------------------------------------
// 注入的样式表：模板字符串必须真的插值
// ---------------------------------------------------------------------------

test('注入的样式表里没有未插值的模板尾巴，关键控件规则都在场', async () => {
  // ensureStyles 只在 factory 求值时跑一次，模块级 style 标签也就注入一次：
  // 必须换一份新实例（新模块实例 = 再注入一次）才拿得到 textContent。
  const injected = []
  const originalDocument = globalThis.document
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: (tag) => injected.push(tag) },
  }
  const copy = await loadBundleCopy('styles-interpolation', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, enabled: true }),
  }))
  try {
    assert.equal(injected.length, 1, '有 document 时应当恰好注入一次样式表')
    const css = String(injected[0].textContent)
    assert.ok(css.length > 2000, '样式表要真的拼出来，实际 ' + css.length + ' 字符')
    // 单引号包着的 `模板` 不会插值：整条规则失效，还会把 ${ 与反引号原样写进样式表。
    assert.equal(css.includes('${'), false, '★ 注入的 CSS 里不能残留未插值的 ${')
    assert.equal(css.includes('`'), false, '★ 注入的 CSS 里不能残留 JS 模板字符串的反引号')
    // 类名改了却漏拼一段，会静默变成「没有样式」——所以逐条点名关键规则。
    // 每条都注明抄的是哪个官方组件的哪条规则（数值来自运行中的页面里的样式表）。
    for (const selector of [
      // 花费徽章 = 官方「用量」按钮（TurnUsagePanel.module.css 的 .trigger）。
      '.dsh-plugin-besket-cost{min-width:0;box-sizing:border-box;display:inline-flex;',
      '.dsh-plugin-besket-cost:hover{background:var(--dsw-alias-interactive-bg-hover);',
      '.dsh-plugin-besket-cost[data-besket-turn-cost="unknown"]{',
      // 设置行 = PreferenceRow.module.css（8px 间距、标题 400 14/22、描述 tertiary 12/18）。
      '.dsh-plugin-besket-row{display:flex;align-items:center;gap:8px;padding:16px 0;',
      '.dsh-plugin-besket-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;padding-right:48px}',
      '.dsh-plugin-besket-row-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}',
      '.dsh-plugin-besket-row-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;',
      // 输入类 = ModelsSection.module.css 的 .input / select.input / .selectInput。
      '.dsh-plugin-besket-observe-select{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);',
      'background-image:url("data:image/svg+xml,',
      '.dsh-plugin-besket-observe-select:focus{border-color:var(--dsw-alias-state-business-primary);outline:none}',
      '.dsh-plugin-besket-observe-textarea:focus{',
      // 开关 = 原语库的 _switch_1ik0f_5 / _thumb_1ik0f_33。
      '.dsh-plugin-besket-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;',
      '.dsh-plugin-besket-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}',
      '.dsh-plugin-besket-switch[aria-checked=true] .dsh-plugin-besket-switch-thumb{transform:translate(16px)}',
      '.dsh-plugin-besket-switch:focus-visible{',
      '.dsh-plugin-besket-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;',
      // 自绘滑块（官方没有对应控件，按官方 token 画）。
      '.dsh-plugin-besket-observe-range{appearance:none;-webkit-appearance:none;box-sizing:border-box;',
      '.dsh-plugin-besket-observe-range::-webkit-slider-thumb{',
      // 会话菜单兜底项 = 原语库 Menu.module.css 的 .item / .itemIcon / .itemLabel / .danger。
      '.dsh-plugin-besket-menu-item{display:flex;align-items:center;gap:6px;',
      '.dsh-plugin-besket-menu-item-icon{display:inline-flex;flex:none;width:14px;height:14px;',
      '.dsh-plugin-besket-menu-item-danger,.dsh-plugin-besket-menu-item-danger .dsh-plugin-besket-menu-item-icon{color:var(--dsw-alias-state-error-primary)}',
    ]) {
      assert.ok(css.includes(selector), '样式表里缺少规则：' + selector)
    }
    // 官方没有的东西不许出现在样式表里：没有光晕、没有第二层底色、没有 checkbox 仿制、
    // 没有浏览器原生的滑块彩色，也没有「最后一行不要分割线」这种与官方不同的做法。
    assert.equal(css.includes('color-mix'), false, '官方输入控件没有柔和光晕')
    assert.equal(css.includes(':checked'), false, '开关是 button[role=switch]，不再用 checkbox 的 :checked')
    assert.equal(css.includes('accent-color'), false, '滑块不再用浏览器原生彩色')
    assert.equal(css.includes('row:last-child'), false, '每行都留分割线（官方 PreferenceRow 就是这样）')
    // 官方悬停只在真有指针的设备上生效。
    assert.ok(css.includes('@media (hover:hover)'), '悬停要包在 @media (hover:hover) 里')
    assert.ok(css.includes('@media (prefers-reduced-motion:reduce)'), '开关动画要尊重减少动效偏好')
  } finally {
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
    copy.restore()
  }
})
