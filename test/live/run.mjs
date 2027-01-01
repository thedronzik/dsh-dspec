/**
 * Opt-in live-проверки. Требуют JSON с реальными артефактами DSH в
 * DSPEC_LIVE_RESULT. Без него скрипт явно завершается «NOT TESTED».
 */

import { readFile } from 'node:fs/promises'

import {
  assertAcceptScenario, assertContinueScenario, assertReopenScenario, assertWarningScenario,
} from './assertions.mjs'

const file = process.env.DSPEC_LIVE_RESULT ?? ''
if (file === '') {
  console.error('NOT TESTED (live DSH): задайте DSPEC_LIVE_RESULT с артефактами warning/continue/reopen/accept.')
  process.exit(2)
}
let result
try {
  result = JSON.parse(await readFile(file, 'utf8'))
  assertWarningScenario(result.warning)
  assertContinueScenario(result.continue)
  assertReopenScenario(result.reopen)
  assertAcceptScenario(result.accept)
} catch (error) {
  console.error(`FAILED live: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
console.log('OK: live DSH scenarios (warning-only, fresh-chat continue, restart+reopen, accept)')
