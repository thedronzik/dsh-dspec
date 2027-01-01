/**
 * S3 recheck: dspec создаёт только идентифицированные user-сообщения.
 * Валидатор DSH при переоткрытии требует непустой data.id; проверяем эту
 * форму, а не только факт вызова followup.
 */

import assert from 'node:assert/strict'

import { createDsUserMessage, deliver } from '../../lib/deliver.js'

function dshUserMessageShape(message) {
  assert.equal(typeof message?.id, 'string')
  assert.notEqual(message.id.trim(), '')
  assert.equal(message.role, 'user')
  assert.ok(Array.isArray(message.content) && message.content.length > 0)
  assert.equal(typeof message.source, 'object')
  assert.equal(typeof message.source.kind, 'string')
}

export async function run({ test }) {
  await test('S3: пользовательское сообщение dspec имеет id, роль, content и source', () => {
    const first = createDsUserMessage('этап build')
    const second = createDsUserMessage('этап build')
    dshUserMessageShape(first)
    dshUserMessageShape(second)
    assert.notEqual(first.id, second.id, 'id сообщений должны быть уникальными')
    assert.deepEqual(first.content, [{ type: 'text', text: 'этап build' }])
    assert.deepEqual(first.source, { kind: 'dspec', form: 'command' })
  })

  await test('S3: deliver передаёт то же идентифицированное сообщение в followup', async () => {
    const sent = []
    const ok = await deliver({ agent: { followup: async (message) => { sent.push(message); return true } } }, 'Текст')
    assert.equal(ok, true)
    assert.equal(sent.length, 1)
    dshUserMessageShape(sent[0])
    assert.equal(sent[0].content[0].text, 'Текст')
    assert.equal(await deliver({}, 'нет агента'), false)
  })
}
