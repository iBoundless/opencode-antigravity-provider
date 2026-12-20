import test from 'node:test'
import assert from 'node:assert/strict'
import * as history from '../history.ts'
const { turnContext } = history

test('replays screenshots in order across model switches without counting bytes as chat text', () => {
  const first = Buffer.alloc(250000, 3)
  const second = Buffer.from('second')
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'file', mediaType: 'image/png', data: first },
        { type: 'file', mediaType: 'image/jpeg', data: second.toString('base64') },
      ],
    },
    { role: 'assistant', content: 'Claude replied' },
    { role: 'user', content: 'Compare them' },
  ]
  const [text, ...images] = history.turnPrompt(messages)
  assert.equal(images.length, 2)
  assert.equal(images[0].data, first.toString('base64'))
  assert.equal(images[1].data, second.toString('base64'))
  assert.ok(text.text.length < 2000)
  assert.match(text.text, /image 1.*image 2.*Claude replied.*Compare them/)
})

test('accepts inline webp and gif, rejects paths, links and non-images', () => {
  const prompt = (mediaType: string, data: unknown) =>
    history.turnPrompt([{ role: 'user', content: [{ type: 'file', mediaType, data }] }])
  for (const mime of ['image/gif', 'image/webp']) {
    assert.deepEqual(prompt(mime, `data:${mime};base64,YWJj`)[1], {
      type: 'image',
      mimeType: mime,
      data: 'YWJj',
    })
  }
  for (const data of ['file:///etc/passwd', new URL('https://example.com/a.png'), 'not base64!'])
    assert.throws(() => prompt('image/png', data), /image/i)
  assert.throws(() => prompt('application/pdf', 'YWJj'), /unsupported/i)
})

test('replays active messages with tool results but not reasoning or reverted turns', () => {
  const messages = [
    { role: 'user', content: 'lime-792' },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'secret' },
        { type: 'text', text: 'fern-263' },
      ],
    },
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolName: 'write', output: { type: 'error-text', value: 'denied' } }],
    },
  ]
  turnContext([...messages, { role: 'user', content: 'reverted-517' }])
  const context = turnContext([...messages, { role: 'user', content: 'continue' }])
  assert.match(context, /fern-263/)
  assert.match(context, /denied/)
  assert.doesNotMatch(context, /reverted-517|secret/)
  assert.throws(() => turnContext([{ role: 'user', content: 'x'.repeat(300000) }]), /context/i)
})

test('long history keeps rules, the first request and the newest turns within the agy prompt cap', () => {
  const messages = [
    { role: 'system', content: 'rules-311' },
    { role: 'user', content: 'original-task-902' },
    ...Array.from({ length: 400 }, (_, i) => ({
      role: i % 2 ? 'user' : 'assistant',
      content: `turn ${i} ` + 'слово '.repeat(150),
    })),
    { role: 'user', content: 'latest-request-645' },
  ]
  const head = 'hint '.repeat(100)
  const [text] = history.turnPrompt(messages, head)
  assert.ok(text.text.startsWith(head))
  assert.ok(Buffer.byteLength(text.text) <= history.PROMPT_LIMIT)
  for (const part of ['rules-311', 'original-task-902', 'turn 399 ', 'latest-request-645'])
    assert.ok(text.text.includes(part), part)
  assert.ok(!text.text.includes('turn 0 '))
  assert.match(text.text, /earlier messages omitted/)
})

test('prompt cap stays below what agy delivers to the model', () => {
  // agy 1.6.1 keeps 191586 bytes of prompt text and silently truncates the rest.
  assert.ok(history.PROMPT_LIMIT <= 186000)
})
