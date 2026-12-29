/**
 * Временные права guard: refresh PROJECT.md, read-only ход opinion и узкий
 * grant shell для внутренних утверждённых проверок. Живут в памяти плагина.
 */

export const PROJECT_REFRESH_TTL_MS = 15 * 60 * 1000

const refreshGrants = new Map()
const readOnlyTurns = new Map()
const checkGrants = new Map()

export function grantProjectRefresh(sessionId, now = Date.now()) {
  const key = String(sessionId ?? '')
  if (key === '') return false
  refreshGrants.set(key, now + PROJECT_REFRESH_TTL_MS)
  return true
}

export function clearProjectRefresh(sessionId) {
  const key = String(sessionId ?? '')
  if (key === '') refreshGrants.clear()
  else refreshGrants.delete(key)
}

export function projectRefreshGranted(sessionId, now = Date.now()) {
  const key = String(sessionId ?? '')
  const until = refreshGrants.get(key)
  if (until === undefined) return false
  if (until <= now) {
    refreshGrants.delete(key)
    return false
  }
  return true
}

export function setReadOnlyTurn(sessionId, now = Date.now()) {
  const key = String(sessionId ?? '')
  if (key === '') return false
  readOnlyTurns.set(key, now + PROJECT_REFRESH_TTL_MS)
  return true
}

export function clearReadOnlyTurn(sessionId) {
  const key = String(sessionId ?? '')
  if (key === '') readOnlyTurns.clear()
  else readOnlyTurns.delete(key)
}

export function readOnlyTurnActive(sessionId, now = Date.now()) {
  const key = String(sessionId ?? '')
  const until = readOnlyTurns.get(key)
  if (until === undefined) return false
  if (until <= now) {
    readOnlyTurns.delete(key)
    return false
  }
  return true
}

export function grantCheckExecution(sessionId, { prefix = '', now = Date.now() } = {}) {
  const key = String(sessionId ?? '')
  if (key === '') return () => {}
  const entry = { prefix: String(prefix ?? ''), until: now + PROJECT_REFRESH_TTL_MS }
  const list = checkGrants.get(key) ?? []
  list.push(entry)
  checkGrants.set(key, list)
  let released = false
  return () => {
    if (released) return
    released = true
    const current = checkGrants.get(key) ?? []
    const next = current.filter((item) => item !== entry)
    if (next.length === 0) checkGrants.delete(key)
    else checkGrants.set(key, next)
  }
}

export function checkGrantActive(sessionId, callId, now = Date.now()) {
  const key = String(sessionId ?? '')
  const list = checkGrants.get(key)
  if (list === undefined) return false
  const live = list.filter((entry) => entry.until > now)
  if (live.length === 0) {
    checkGrants.delete(key)
    return false
  }
  if (live.length !== list.length) checkGrants.set(key, live)
  const id = String(callId ?? '')
  return live.some((entry) => entry.prefix === '' || (entry.prefix !== '' && id.startsWith(entry.prefix)))
}

export function clearAllGrants(sessionId) {
  clearProjectRefresh(sessionId)
  clearReadOnlyTurn(sessionId)
  const key = String(sessionId ?? '')
  if (key === '') checkGrants.clear()
  else checkGrants.delete(key)
}
