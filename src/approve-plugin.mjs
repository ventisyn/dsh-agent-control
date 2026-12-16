/**
 * `agent-control-approve` 行：自动审批门控。
 *
 * 挂在 `approval/request` 瀑布的最前面：只有会话当前权限预设是 `auto-approve` 时才接管。
 * 管道：危险词 DENY → 白名单 allowRules → 判定模型（SAFE / RISKY:<类别>）→ 硬类别转人工
 * → denyRules → 学习（人工确认过的同一操作）。任何异常都返回 `next()`（fail-safe）。
 *
 * 这一行与其余组件一样依赖本体服务 `agentControlCore`；主行被关掉时它停在 pending。
 * host 端会用 `profileContext.patchPath` 把 `auto-approve` 预设补进 profile 的
 * `cordis.patch.yml`（只在还没有 `permission` 行时；写完要重启才生效）。
 */
import { CORE_SERVICE, FEATURES } from './shared.mjs'
import { applyApproveFeature, featureDisabled } from './host-wiring.mjs'

/** loader 里这一行的模块名（与 cordis.patch.yml 那一行的 name: 一致）。 */
export const name = FEATURES.approve.plugin

/** 依赖：webServer 用于注册路由；本体服务是「主行总闸」。 */
export const hostInject = ['webServer', CORE_SERVICE]

/** 兼容 cordis 的约定名。 */
export const inject = hostInject

/**
 * 插件入口。
 *
 * @param {any} ctx - cordis 上下文。
 * @param {{ enabled?: unknown }} [config] - 这一行的 `config:`；只有明确的 `false` 才算关掉。
 * @param {any} [host] - 副作用注入（离线测试：判定模型 / 数据目录）。
 * @returns {void}
 */
export function apply(ctx, config, host) {
  if (featureDisabled(config)) return
  applyApproveFeature(ctx, host)
}
