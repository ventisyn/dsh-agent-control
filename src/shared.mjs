/**
 * 本插件的共享常量与纯工具。
 *
 * host 与 client 各有一份自己的常量副本（浏览器 bundle 与 host 模块不共享模块图），
 * 两边的值必须一致——改动这里时同步 client.js 顶部的同名常量。
 */

/** 插件名：bundle patch 行 id、loader 注册 id、日志前缀都用它。 */
export const PLUGIN_NAME = 'dsh-agent-control'

/** HTTP 路由前缀。自建路由不经 harness 鉴权链路（见 AGENTS.md 3.5，细则 docs/CONTRACT.md 第 1 节）。 */
export const API_PREFIX = '/api/agent-control'

export const PATHS = {
  sessions: `${API_PREFIX}/sessions`,
  sessionDelete: `${API_PREFIX}/session/delete`,
  // 组件级只读探针：客户端在挂载时各拉一次，拿到 200 + `ok` 才注册对应的界面入口。
  // 组件关掉时这条路由根本不存在（404 / 落宿主的鉴权 fallback），客户端于是不注册入口——
  // 界面不会留下一个点了报错的按钮（见 client.js 的 probeFeatures）。
  sessionStatus: `${API_PREFIX}/session/status`,
  turns: `${API_PREFIX}/turns`,
  turnDelete: `${API_PREFIX}/turn/delete`,
  turnStatus: `${API_PREFIX}/turn/status`,
  // 「任务完成提醒」（notify）与「每轮花费」（cost）两个组件各一条只读探针。这两行在 host 端
  // 都只有这一条路由：铃声与花费都在浏览器里算，host 不注册 POST 路由、也不注册模型工具。
  notifyStatus: `${API_PREFIX}/notify/status`,
  costStatus: `${API_PREFIX}/cost/status`,
  // 热重启（见 docs/PLAN-hot-restart.md 3.2）。status 是新进程的「就绪探针」，
  // 辅助进程靠它判断新进程是否已经起来了。
  restartStatus: `${API_PREFIX}/restart/status`,
  restart: `${API_PREFIX}/restart`,
  // 关闭实例。**刻意没有对应的模型工具**：关掉实例会让所有会话一起死、而且不会自动恢复，
  // 这类操作只从界面触发（AGENTS.md 3.4）。它与热重启是两件事：关闭就是让进程退出，
  // 没有辅助进程、没有新进程、没有续作投递。
  shutdown: `${API_PREFIX}/shutdown`,
  // 自动审批门控（approve）：一条只读状态探针（同时也是组件探针）+ 一条配置路由。
  approveStatus: `${API_PREFIX}/approve/status`,
  approveConfig: `${API_PREFIX}/approve/config`,
  // 模型可见的工具名。client 侧也有一份同名常量（浏览器 bundle 与 host 模块不共享模块图），
  // 两边的值必须一致。
  restartToolName: 'restart_harness',
}

/**
 * 主行（core）提供给组件行的服务名。
 *
 * 组件行 `inject` 它：**依赖不满足时 cordis 不会调用组件的 `apply`**（fiber 停在 pending），
 * 所以关掉主行 = 五个组件一起下线。这是官方插件之间表达依赖的标准方式（例如
 * `dsh-skill-filesystem` 声明 `inject: ['skills']`、`dsh-storage-json` 声明 `inject: ['storage']`）。
 *
 * 名字刻意不带 `dsh-` 前缀：那个前缀是官方包名空间，这是本插件自己的服务。
 */
export const CORE_SERVICE = 'agentControlCore'

/**
 * 五个可以**单独开关**的组件：插件列表里各占一行（`cordis.patch.yml` 的 `insert:`），
 * 关掉某一行 = 关掉这个组件（那一行的 `apply` 也不会被调用）。
 *
 * `plugin` 是那一行的模块名（`name:`），主入口靠它在 loader 里认出「这个组件有没有自己那一行」
 * （见 host-wiring.mjs 的 `hasOwnRow`）；`probe` 是这个组件的只读可用性探针，客户端在挂载时各拉一次。
 * 热重启复用已有的 `GET /restart/status`（它本来就是辅助进程的就绪探针，只读、不改变状态），
 * 所以不再多开一条路由。
 *
 * notify 与 cost 是两件互相独立的事（说完一轮响一声、每轮回复下方显示花费），所以是两个组件行、
 * 各自一条只读探针：关掉其中一个不影响另一个。两行的功能都在浏览器里，host 端都不注册 POST 路由、
 * 也不注册模型工具。
 */
export const FEATURES = {
  session: { plugin: `${PLUGIN_NAME}/session`, probe: `${API_PREFIX}/session/status` },
  turn: { plugin: `${PLUGIN_NAME}/turn`, probe: `${API_PREFIX}/turn/status` },
  restart: { plugin: `${PLUGIN_NAME}/restart`, probe: `${API_PREFIX}/restart/status` },
  notify: { plugin: `${PLUGIN_NAME}/notify`, probe: PATHS.notifyStatus },
  cost: { plugin: `${PLUGIN_NAME}/cost`, probe: PATHS.costStatus },
  // 自动审批门控：挂在 `approval/request` 上的判定管道（只有 auto-approve 预设下才接管）。
  approve: { plugin: `${PLUGIN_NAME}/approve`, probe: PATHS.approveStatus },
}

/**
 * 删除类操作的失败原因。host 与 client 共用，client 按码给文案。
 *
 * `DELETE_FAILED` 与 `AGENT_BUSY` 分开是刻意的：把内部失败说成「任务正在运行」
 * 会让每一次兼容性故障都指向错误的方向（见 docs/PITFALLS.md 坑 ①）。
 */
export const ERROR_CODES = {
  invalidRequest: 'INVALID_REQUEST',
  // 删除类路由没通过可信校验（宿主鉴权 / Origin 同源 / 自定义头）。与 RESTART_DENIED / SHUTDOWN_DENIED 分开：
  // 那两个是「让进程消失」的闸门，这个是「删数据」的闸门，处置文案不同。
  requestDenied: 'REQUEST_DENIED',
  targetNotFound: 'TARGET_NOT_FOUND',
  turnNotClosed: 'TURN_NOT_CLOSED',
  turnCompacted: 'TURN_COMPACTED',
  sessionLive: 'SESSION_LIVE',
  agentBusy: 'AGENT_BUSY',
  deleteFailed: 'DELETE_FAILED',
  // 热重启。与删除类共用一个错误码空间：客户端只需要一处映射表。
  restartBlocked: 'RESTART_BLOCKED',
  restartInProgress: 'RESTART_IN_PROGRESS',
  restartRateLimited: 'RESTART_RATE_LIMITED',
  restartUnsupported: 'RESTART_UNSUPPORTED',
  restartDenied: 'RESTART_DENIED',
  // 子代理调用重启工具。与 RESTART_DENIED 分开：前者是「你不该发起这件事」（换谁来都没用），
  // 后者是「这次没被批准」（换一次审批可能就过了）。计划 3.1 要求子代理拒绝，3.2 的表漏了这一行。
  restartForbidden: 'RESTART_FORBIDDEN',
  // 关闭实例。与热重启的码分开：处置方式完全不同（请求不可信 / 这个部署没有 appExit /
  // 宿主退出时真的抛错了），合并进 RESTART_* 会让界面把「关不掉」说成「重启失败了」。
  shutdownDenied: 'SHUTDOWN_DENIED',
  shutdownUnsupported: 'SHUTDOWN_UNSUPPORTED',
  shutdownFailed: 'SHUTDOWN_FAILED',
}

/** 带错误码的失败。路由层按码决定 HTTP 状态。 */
export class ControlError extends Error {
  /**
   * @param {string} code - ERROR_CODES 里的值。
   * @param {string} message - 面向开发者与用户的原因说明（中文）。
   * @param {{ status?: number, detail?: Record<string, unknown> }} [options] - HTTP 状态与附加字段。
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'ControlError'
    this.code = code
    this.status = options.status ?? statusForCode(code)
    if (options.detail !== undefined) this.detail = options.detail
  }
}

/**
 * 错误码到 HTTP 状态的映射。
 *
 * 409 表示「目标状态不允许这次操作」，423 表示「宿主正忙」，两者对调用方的含义不同，
 * 不要合并。未知错误一律 500。
 *
 * @param {string} code - ERROR_CODES 里的值。
 * @returns {number} HTTP 状态码。
 */
export function statusForCode(code) {
  switch (code) {
    case ERROR_CODES.invalidRequest: return 400
    case ERROR_CODES.requestDenied: return 403
    case ERROR_CODES.targetNotFound: return 404
    case ERROR_CODES.turnNotClosed:
    case ERROR_CODES.turnCompacted:
    case ERROR_CODES.sessionLive: return 409
    case ERROR_CODES.agentBusy: return 423
    // 重启：403 是「不允许你重启」（审批被拒 / 子代理发起 / Origin 校验失败），
    // 409 是「现在不行」（有阻塞项 / 已经有一个在跑），429 是「太频繁」，
    // 501 是「这个部署根本做不到」——四者的处置方式完全不同，绝不能合并。
    case ERROR_CODES.restartDenied:
    case ERROR_CODES.restartForbidden: return 403
    case ERROR_CODES.restartBlocked:
    case ERROR_CODES.restartInProgress: return 409
    case ERROR_CODES.restartRateLimited: return 429
    case ERROR_CODES.restartUnsupported: return 501
    // 关闭实例：403 是「这次请求不可信」，501 是「这个部署没有 appExit，根本做不到」，
    // 500 是「宿主退出时抛错了」。三者对用户的下一步完全不同，绝不能合并。
    case ERROR_CODES.shutdownDenied: return 403
    case ERROR_CODES.shutdownUnsupported: return 501
    case ERROR_CODES.shutdownFailed: return 500
    default: return 500
  }
}

/**
 * 在事件流里定位一条已闭合轮次的区间。
 *
 * 轮次由 `turn/start` 与 `turn/end` 括起来，且必须以 `turn/end` 收尾才算「已闭合」——
 * 没闭合的轮次还在写入，删它等于删一个正在变的东西。
 *
 * @param {ReadonlyArray<{ type: string, seq: number, data?: { turn?: number } }>} events - 会话事件流，按 seq 升序。
 * @param {number} turn - 轮次号。
 * @returns {{ start: number, end: number } | undefined} 括起的 seq 区间；未闭合或缺失时 undefined。
 */
export function turnBracket(events, turn) {
  let start
  let end
  for (const event of events) {
    if (event.data?.turn !== turn) continue
    if (event.type === 'turn/start') start = event.seq
    else if (event.type === 'turn/end' && start !== undefined) {
      end = event.seq
      break
    }
  }
  return start === undefined || end === undefined ? undefined : { start, end }
}

/**
 * 会话 id 在磁盘上的两种拼写。
 *
 * DSH 的 store 自己铸造的 id 形如 `session-<n>`，而外部传入的常是裸 UUID；
 * `$DSH_HOME/sessions/<slug>/` 下两种目录名并存，只认一种就删不干净。
 *
 * @param {string} sessionId - 会话 id。
 * @returns {string[]} 该 id 的全部候选拼写（去重，原样在前）。
 */
export function sessionDirNames(sessionId) {
  const id = String(sessionId ?? '').trim()
  if (id === '') return []
  const names = [id]
  if (id.startsWith('session-')) names.push(id.slice('session-'.length))
  else names.push(`session-${id}`)
  // 第二道防线：去前缀后可能得到空串，`.` 与 `..` 拼进路径会指回 slug 目录本身或上一级，
  // 路径分隔符会让名字不再是单层目录名——这些都不是会话目录名，一律滤掉（见 findSessionDirs 的兜底校验）。
  return [...new Set(names)].filter(isSafeDirName)
}

/**
 * 候选名能不能当「单层目录名」用：非空、不是 `.` / `..`、不含路径分隔符。
 *
 * @param {string} name - 候选目录名。
 * @returns {boolean} 安全才为 true。
 */
function isSafeDirName(name) {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name)
}

/**
 * 会话 id 的形状校验。
 *
 * 刻意收得宽：store 会铸造 `session-<n>` 形式，硬要求 UUID 会把这类会话挡在门外
 * （只认 UUID 的实现就是这么漏掉它们的）。这里只挡明显不是 id 的输入（路径分隔符、空白、超长）。
 *
 * @param {unknown} value - 待校验的值。
 * @returns {string} 规范化后的 id（已 trim）。
 * @throws {ControlError} 形状非法时抛 INVALID_REQUEST。
 */
export function assertSessionId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (id === '') {
    throw new ControlError(ERROR_CODES.invalidRequest, '缺少 sessionId')
  }
  if (id.length > 200) {
    throw new ControlError(ERROR_CODES.invalidRequest, 'sessionId 过长')
  }
  // 只允许 id 该有的字符：路径分隔符、空白、`..` 一律拒绝，避免拼出目录穿越。
  // 首字符必须是字母或数字：`.` 这类 id 拼进路径会指回 slug 目录本身，被当成会话目录整个删掉。
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id) || id.includes('..')) {
    throw new ControlError(ERROR_CODES.invalidRequest, `sessionId 形状非法：${id}`)
  }
  // 去掉 `session-` 前缀后的部分才是磁盘上的另一种拼写，它同样必须以字母或数字开头
  // （`session-`、`session-.` 去前缀后是空串与 `.`，同样会指回 slug 目录）。
  if (id.startsWith('session-') && !/^[A-Za-z0-9]/.test(id.slice('session-'.length))) {
    throw new ControlError(ERROR_CODES.invalidRequest, `sessionId 形状非法：${id}`)
  }
  return id
}

/**
 * 消息 id 的形状校验。
 *
 * @param {unknown} value - 待校验的值。
 * @returns {string} 规范化后的消息 id。
 * @throws {ControlError} 形状非法时抛 INVALID_REQUEST。
 */
export function assertMessageId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (id === '') {
    throw new ControlError(ERROR_CODES.invalidRequest, '缺少 assistantMessageId')
  }
  if (id.length > 200) {
    throw new ControlError(ERROR_CODES.invalidRequest, 'assistantMessageId 过长')
  }
  if (!/^[A-Za-z0-9._:@-]+$/.test(id)) {
    throw new ControlError(ERROR_CODES.invalidRequest, `assistantMessageId 形状非法：${id}`)
  }
  return id
}

/**
 * 把任意抛出物收敛成 ControlError。
 *
 * 没有错误码的异常一律归 `DELETE_FAILED` 并保留原始信息——绝不吞掉原因，
 * 也绝不改写成「任务正在运行」。
 *
 * @param {unknown} error - 捕获到的异常。
 * @param {string} fallbackMessage - 原始信息为空时的兜底说明。
 * @returns {ControlError} 带码的失败。
 */
export function toControlError(error, fallbackMessage) {
  if (error instanceof ControlError) return error
  const message = error instanceof Error && error.message
    ? error.message
    : (typeof error === 'string' && error ? error : fallbackMessage)
  return new ControlError(ERROR_CODES.deleteFailed, message)
}
