// 插件启动时该做什么：迁移清单 → 认模型 → 处理页面发来的重建请求 →
// 模型不一致就切换 → 否则只刷新页面状态。
//
// 页面只能通过 options 下发动作（沙箱里没有网络，也没有调用插件的 API），
// 所以「重建索引」在页面上就是：存一份参数 + 一个更新的 buildRequest 号。
// 宿主因 options 变化重启，这里看到新号就开工；号记在清单 lastBuild 里，
// 重启多少次都只会做一次。

import { ensureStore, updateManifest } from "./manifest.mjs"
import { embedConfig } from "./embed.mjs"
import { isoOf } from "./util.mjs"
import { publishStore } from "./status.mjs"
import { autoSwitch as startSwitchJob, isBusy } from "./switch.mjs"
import { rebuildRunning } from "./rebuild.mjs"
import { spawnRebuild as spawnRebuildJob } from "./rebuild-spawn.mjs"

export function boot(options = {}, deps = {}) {
  const autoSwitch = deps.autoSwitch || startSwitchJob
  const spawnRebuild = deps.spawnRebuild || spawnRebuildJob

  // 一个重建进程已经在跑：状态归它写，这里既不要覆盖也不要再开一份。
  if (rebuildRunning()) return { action: "rebuild-running" }

  let store = ensureStore()
  const cfg = embedConfig()

  // 空库：先认下配置里的模型，免得第一次建索引前被当成「要切换」。
  if (!store.active.model && !(store.active.sessions > 0)) {
    publishStore(
      updateManifest((mf) => {
        mf.active.model = cfg.gatewayModel
        mf.active.url = cfg.gateway
      }),
    )
    store = ensureStore()
  }

  const request = Number((options || {}).buildRequest) || 0
  const handled = Number(store.lastBuild) || 0
  if (request > handled) {
    updateManifest((mf) => {
      mf.lastBuild = request
    })
    // 模型正在切换（或有别的切换占着锁）时，先把切换跑完；重建留到之后。
    if (store.pending || isBusy() || store.active.model !== cfg.gatewayModel) {
      autoSwitch()
      // 别让请求悄悄消失：记一条「上次失败」，页面在切换结束后会看到原因。
      try {
        updateManifest((mf) => {
          mf.lastBuildResult = {
            at: isoOf(Date.now()),
            ok: false,
            failed: 0,
            error: "模型切换进行中，这次重建没有开始；等切换完成后再点一次。",
            sessions: 0,
            chunks: 0,
          }
        })
        publishStore(ensureStore())
      } catch {}
      return { action: "switch" }
    }
    spawnRebuild()
    return { action: "rebuild" }
  }

  autoSwitch()
  return { action: "switch" }
}
