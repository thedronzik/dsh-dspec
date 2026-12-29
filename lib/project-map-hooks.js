/**
 * Хук обновления проектной карты после проверенной работы: на turn/end,
 * когда вычисленная стадия спеки стала review. Ошибки только диагностика.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { deriveStage, readConfig, readSessionState } from './state.js'
import { ensureProjectMap } from './project-map-sync.js'

function workspaceOfSession(session) {
  const header = session?.header
  for (const candidate of [header?.cwd, header?.workspace, header?.directory]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return ''
}

export function attachProjectMapRefresh(ctx, commandContext) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const id = String(session?.header?.id ?? session?.id ?? '')
    const workspace = workspaceOfSession(session)
    if (id === '' || workspace === '') return
    void (async () => {
      try {
        const { config } = commandContext
        const state = await readSessionState(workspace, config, id)
        if (typeof state.spec !== 'string' || state.spec === '') return
        const specDir = path.resolve(workspace, config.specsDir, state.spec)
        if (!existsSync(specDir)) return
        const stage = deriveStage(specDir, state)
        if (stage !== 'review') return
        const localConfig = await readConfig(workspace, config.configFile, config)
        const quick = state.mode === 'quick'
        ensureProjectMap(workspace, { config: localConfig, quick })
      } catch {
        // Обновление карты после работы — диагностика, не гейт.
      }
    })()
  })
}
