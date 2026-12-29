/**
 * Публичный протокол для внешних оркестраторов: канонический манифест,
 * сервис установленной версии, документация и отсутствие чужих имён.
 */

import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../../lib/index.js'
import { PLANNING_ARTIFACTS, PROJECT_CONTEXT_FILES } from '../../lib/plan-guard.js'
import { createProtocolService, protocolFile, readProtocolManifest } from '../../lib/protocol.js'
import { CAPABILITIES, CONTRACT_VERSION } from '../../lib/status-contract.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export async function run({ test }) {
  await test('dspecProtocol: канонический манифест имеет версию, команды и правила', async () => {
    const manifest = await readProtocolManifest()
    assert.deepEqual(await readProtocolManifest(protocolFile()), manifest)
    assert.match(manifest.protocolVersion, /^\d+\.\d+$/u)
    assert.equal(manifest.statusContract.version, CONTRACT_VERSION)
    for (const capability of manifest.statusContract.requiredCapabilities) {
      assert.ok(CAPABILITIES.includes(capability), capability)
    }
    assert.deepEqual(Object.keys(manifest.commands).sort(), ['accept', 'build', 'continue', 'detach', 'new', 'plan'])
    assert.equal('switch' in manifest.commands, false)
    assert.equal(manifest.commands.continue.startsModelTurn, false)
    assert.equal(manifest.commands.build.startsModelTurn, true)
    for (const rule of ['commands-only-for-state-changes', 'raw-text-grants-no-write', 'no-switch-in-integration', 'preserve-request-md']) {
      assert.ok(manifest.rules.includes(rule), rule)
    }
    assert.deepEqual(manifest.writePolicy.planningArtifacts, [...PLANNING_ARTIFACTS])
    assert.deepEqual(manifest.writePolicy.projectContextRefresh, [...PROJECT_CONTEXT_FILES])
    assert.equal(manifest.writePolicy.projectDocumentsRequireBuild, true)
    assert.ok(manifest.capabilities.includes('stage-write-boundaries'))
  })

  await test('dspecProtocol: сервис отдаёт независимую копию манифеста', async () => {
    const manifest = await readProtocolManifest()
    const service = createProtocolService(manifest)
    assert.equal(service.protocolVersion, manifest.protocolVersion)
    assert.ok(Object.isFrozen(service))
    assert.ok(Object.isFrozen(service.capabilities))
    assert.deepEqual(service.describe(), manifest)
    const copy = service.describe()
    copy.commands.new.startsModelTurn = false
    copy.capabilities.length = 0
    assert.deepEqual(service.describe(), manifest, 'изменение копии не меняет сервис')
  })

  await test('dspecProtocol: документация и пакет содержат публичный контракт', async () => {
    const manifest = await readProtocolManifest()
    const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    assert.ok(packageJson.files.includes('contract'), 'пакет не содержит contract/')
    assert.ok(packageJson.files.includes('docs/integration-protocol.md'), 'пакет не содержит документацию протокола')
    const doc = await readFile(path.join(root, 'docs', 'integration-protocol.md'), 'utf8')
    for (const command of Object.keys(manifest.commands)) assert.match(doc, new RegExp(`/dspec ${command}\\b`, 'u'), command)
    assert.match(doc, /dspecProtocol/u)
    assert.match(doc, /dspecStatus/u)
    assert.match(doc, new RegExp(manifest.protocolVersion.replace('.', '\\.'), 'u'))
    assert.doesNotMatch(doc, /dplan/iu)
  })

  await test('dspecProtocol: apply публикует сервис только как аддитивную возможность', async () => {
    const provided = new Map()
    apply({
      get: () => undefined,
      effect: () => () => {},
      on: () => {},
      inject: () => {},
      systemPrompt: { section: () => {} },
      commands: { register: () => {} },
      provide: (name, value) => { provided.set(name, value) },
    }, {})
    assert.ok(provided.has('dspecStatus'), 'старый dspecStatus должен остаться')
    const service = provided.get('dspecProtocol')
    assert.equal(service?.protocolVersion, (await readProtocolManifest()).protocolVersion)
    assert.deepEqual(service.describe(), await readProtocolManifest())
  })

  await test('dspecProtocol: новые файлы не знают об оркестраторе по имени', async () => {
    const names = [
      'lib/protocol.js',
      'lib/plan-guard.js',
      'contract/dspec-protocol.json',
      'docs/integration-protocol.md',
    ]
    for (const name of names) {
      const text = await readFile(path.join(root, name), 'utf8')
      assert.doesNotMatch(text, /dplan/iu, name)
    }
    const contractFiles = await readdir(path.join(root, 'contract'))
    assert.deepEqual(contractFiles, ['dspec-protocol.json'])
  })
}
