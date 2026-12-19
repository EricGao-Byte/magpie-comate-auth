import test from 'node:test'
import assert from 'node:assert/strict'
import { ComateAuthPlugin } from './index.mjs'

const read = {
  type: 'function',
  function: {
    name: 'read',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
}
const end = { content: { type: 'ANSWER', detail: { end: true } } }
const user = [{ role: 'user', content: 'Inspect the synthetic fixture.' }]
const answer = delta => [{ content: { type: 'ANSWER', detail: { delta, end: true } } }]
const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
  headers: { 'content-type': 'text/event-stream' },
})

const native = (id, input, name = 'read') => ({
  content: { type: 'FUNCTION_CALL_END', detail: { toolUse: [{ id, name, input }] } },
})
const nativeStart = (id, call) => ({
  content: { type: 'FUNCTION_CALL_START', detail: { toolUse: [{ id, ...call }] } },
})
const nativeAppend = (id, call) => ({
  content: { type: 'FUNCTION_CALL_PARAMS_APPEND', detail: { toolUse: [{ id, ...call }] } },
})
const nativeEnd = (id, call) => ({
  content: { type: 'FUNCTION_CALL_END', detail: { toolUse: [{ id, ...call }] } },
})

async function fixture(outputs, { tools = [read] } = {}) {
  const executions = []
  const starts = { conversation: 0, task: 0 }
  const hooks = await ComateAuthPlugin({}, {
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.endsWith('/conversation')) { starts.conversation++; return Response.json({ code: 0, data: { id: 11 } }) }
      if (url.endsWith('/task')) { starts.task++; return Response.json({ code: 0, data: { taskId: 22 } }) }
      assert.ok(url.endsWith('/execute'), `unexpected fixture URL ${url}`)
      const output = outputs[executions.length]
      assert.ok(output, `unexpected extra execute #${executions.length + 1}`)
      executions.push(body)
      const events = typeof output === 'function' ? output(body) : output
      return events instanceof Response ? events : sse(events)
    },
  })
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'synthetic-license' }))
  const request = (messages = user, extra = {}) => loader.fetch('https://fixture.invalid/v1/chat/completions', {
    headers: { 'x-magpie-comate-session': 'cloud-correction-recovery' },
    body: JSON.stringify({ model: 'synthetic', messages, tools, stream: true, ...extra }),
  })
  return { executions, starts, request }
}

async function success(response, stream = true) {
  const raw = await response.text()
  assert.equal(response.status, 200, raw)
  if (!stream) {
    const body = JSON.parse(raw)
    assert.ok(!body.error, raw)
    return { content: body.choices[0].message.content ?? '', tool_calls: body.choices[0].message.tool_calls ?? [], body, raw }
  }
  const events = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).filter(value => value !== '[DONE]').map(JSON.parse)
  assert.ok(!events.some(event => event.error), raw)
  const calls = new Map()
  let content = ''
  for (const event of events) {
    const delta = event.choices?.[0]?.delta
    if (typeof delta?.content === 'string') content += delta.content
    for (const part of delta?.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      if (part.id) call.id = part.id
      if (part.type) call.type = part.type
      if (part.function?.name) call.function.name = part.function.name
      if (part.function?.arguments) call.function.arguments += part.function.arguments
      calls.set(part.index, call)
    }
  }
  return { content, tool_calls: [...calls.values()], events, raw }
}

async function failure(response, expected, stream = true) {
  assert.equal(response.status, stream ? 200 : 502)
  const raw = await response.text()
  if (!stream) {
    assert.ok(JSON.parse(raw).error, raw)
    if (expected) assert.match(raw, expected)
    return raw
  }
  const events = raw.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
  assert.ok(events.some(event => event.error), raw)
  assert.ok(!events.some(event => event.choices?.[0]?.delta?.tool_calls?.length), raw)
  assert.ok(!events.some(event => event.usage), raw)
  if (expected) assert.match(raw, expected)
  return raw
}

function markerFrom(body) {
  const marker = `${body.systemReminder}\n${body.query}`.match(/<\|MAGPIE_TOOL_CALLS:[A-Za-z0-9_-]+\|>/)?.[0]
  assert.ok(marker, 'correction must carry the current opening marker')
  return marker
}

function markerPair(body, calls) {
  const open = markerFrom(body)
  const nonce = open.match(/MAGPIE_TOOL_CALLS:([A-Za-z0-9_-]+)/)[1]
  return `${open}${JSON.stringify(calls)}<|/MAGPIE_TOOL_CALLS:${nonce}|>`
}

function textBlock(body, calls) {
  return answer(markerPair(body, calls))
}

test('string function.arguments fragments are assembled before schema validation and retain native result correlation', async () => {
  const id = 'native-fragment-call'
  const path = 'scratch/keep.txt'
  const f = await fixture([
    [
      nativeStart(id, { function: { name: 'read', arguments: '{"path":"scratch/' } }),
      nativeAppend(id, { function: { arguments: 'keep.txt"}' } }),
      nativeEnd(id, { function: { name: 'read' } }),
      end,
    ],
    answer('The actual client result arrived.'),
  ])

  const messages = [...user]
  const first = await success(await f.request(messages))
  assert.equal(first.tool_calls.length, 1)
  const call = first.tool_calls[0]
  assert.equal(call.function.name, 'read')
  assert.deepEqual(JSON.parse(call.function.arguments), { path })
  assert.equal(f.executions.length, 1)

  messages.push(
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'ACTUAL_CLIENT_RESULT' },
  )
  const continued = await success(await f.request(messages))
  assert.match(continued.content, /actual client result arrived/)
  assert.deepEqual(f.executions[1].toolUseResults, [{
    id,
    name: 'read',
    params: { path },
    success: true,
    message: 'ACTUAL_CLIENT_RESULT',
  }])
})

test('an empty START input placeholder does not mask later serialized arguments', async () => {
  const id = 'empty-start-input-placeholder'
  const path = 'scratch/from-later-fragment.txt'
  const f = await fixture([[
    nativeStart(id, { name: 'read', input: {} }),
    nativeAppend(id, { function: { name: 'read', arguments: JSON.stringify({ path }) } }),
    nativeEnd(id, { name: 'read' }),
    end,
  ]])

  const result = await success(await f.request())
  assert.equal(result.tool_calls.length, 1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path })
})

test('OpenAI-like native function.arguments fragments reconcile with a complete END object', async () => {
  const id = 'native-openai-carrier'
  const path = 'scratch/openai.txt'
  const f = await fixture([[
    { content: { type: 'FUNCTION_CALL_START', detail: { toolUse: [{ id, function: { name: 'read', arguments: '{"path":"scratch/' } }] } } },
    { content: { type: 'FUNCTION_CALL_PARAMS_APPEND', detail: { toolUse: [{ id, function: { arguments: 'openai.txt"}' } }] } } },
    { content: { type: 'FUNCTION_CALL_END', detail: { tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path }) } }] } } },
    end,
  ]])

  const result = await success(await f.request())
  assert.equal(result.tool_calls.length, 1)
  assert.equal(result.tool_calls[0].function.name, 'read')
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path })
})

test('conflicting raw fragments and a complete END object fail before client dispatch', async () => {
  const id = 'conflicting-native-carriers'
  const f = await fixture([[
    nativeStart(id, { name: 'read', input: '{"path":"scratch/first.txt"}' }),
    nativeEnd(id, { name: 'read', input: { path: 'scratch/second.txt' } }),
    end,
  ]])

  await failure(await f.request(), /conflict|ambiguous/i)
  assert.equal(f.executions.length, 1)
})

test('a full END JSON carrier cannot override conflicting object fields from another frame', async () => {
  const id = 'conflicting-end-json-carrier'
  const f = await fixture([[
    nativeStart(id, { name: 'read', input: { path: 'scratch/object-value.txt' } }),
    nativeAppend(id, { function: { name: 'read', arguments: '{"path":' } }),
    nativeEnd(id, { function: { name: 'read', arguments: JSON.stringify({ path: 'scratch/json-value.txt' }) } }),
    end,
  ]])

  await failure(await f.request(), /conflict|ambiguous/i)
  assert.equal(f.executions.length, 1)
})

test('an identical text block accompanying a native call emits once and keeps the native ID', async () => {
  const id = 'native-and-text-duplicate'
  const rejectedId = 'native-call-before-duplicate'
  const path = 'scratch/duplicate.txt'
  const f = await fixture([
    [native(rejectedId, {}), end],
    body => [
      native(id, { path }),
      ...answer(markerPair(body, [{ name: 'read', arguments: { path } } ])),
    ],
    answer('The actual client result arrived once.'),
  ])

  const messages = [...user]
  const first = await success(await f.request(messages))
  assert.equal(first.tool_calls.length, 1)
  const call = first.tool_calls[0]
  assert.deepEqual(JSON.parse(call.function.arguments), { path })
  assert.equal(f.executions.length, 2)
  assert.equal(f.executions[1].toolUseResults[0].id, rejectedId)
  assert.equal(f.executions[1].toolUseResults[0].success, false)
  messages.push(
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'ACTUAL_DUPLICATE_RESULT' },
  )
  await success(await f.request(messages))
  assert.deepEqual(f.executions[2].toolUseResults, [{
    id,
    name: 'read',
    params: { path },
    success: true,
    message: 'ACTUAL_DUPLICATE_RESULT',
  }])
})

for (const stream of [false, true]) test(`a missing native argument, foreign close, and delimited LF JSON recover in three executes (stream=${stream})`, async () => {
  const id = 'missing-native-path'
  const path = 'scratch/corrected.txt'
  const f = await fixture([
    [native(id, {}), end],
    () => answer('I need one more attempt. <|/MAGPIE_TOOL_CALLS:stale-request|>'),
    body => {
      const open = markerFrom(body)
      const nonce = open.match(/MAGPIE_TOOL_CALLS:([A-Za-z0-9_-]+)/)[1]
      return answer(`${open}[\n{"name":"read","arguments":{"path":${JSON.stringify(path)},\n}}\n]<|/MAGPIE_TOOL_CALLS:${nonce}|>`)
    },
    answer('The actual client result arrived.'),
  ])

  const messages = [...user]
  const first = await success(await f.request(messages, { stream }), stream)
  assert.equal(first.tool_calls.length, 1)
  const call = first.tool_calls[0]
  assert.equal(call.function.name, 'read')
  assert.deepEqual(JSON.parse(call.function.arguments), { path })
  assert.equal(f.executions.length, 3, 'initial call, correction, and one format regeneration')
  assert.equal(f.executions[1].toolUseResults.length, 1)
  assert.equal(f.executions[1].toolUseResults[0].id, id)
  assert.equal(f.executions[1].toolUseResults[0].success, false)
  assert.deepEqual(f.executions[2].toolUseResults, [], 'format regeneration must not replay prior results')
  assert.deepEqual(f.executions[2].contexts, [])

  messages.push(
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'ACTUAL_CLIENT_RESULT' },
  )
  const continued = await success(await f.request(messages, { stream }), stream)
  assert.match(continued.content, /actual client result arrived/)
  assert.equal(f.executions.length, 4)
  assert.deepEqual(f.executions[3].toolUseResults, [])
  assert.match(f.executions[3].query, new RegExp(call.id))
  assert.match(f.executions[3].query, /ACTUAL_CLIENT_RESULT/)
})

test('a closed malformed correction gets one bounded regeneration for a valid call', async () => {
  const id = 'missing-native-path-json'
  const path = 'scratch/retried-json.txt'
  const f = await fixture([
    [native(id, {}), end],
    body => answer(`${markerFrom(body)}[{"name":"read","arguments":{"path":}}]${body.systemReminder.match(/<\|\/MAGPIE_TOOL_CALLS:[A-Za-z0-9_-]+\|>/)?.[0] ?? '<|/MAGPIE_TOOL_CALLS:bad|>'}`),
    body => textBlock(body, [{ name: 'read', arguments: { path } }]),
  ])

  const result = await success(await f.request())
  assert.equal(result.tool_calls.length, 1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path })
  assert.equal(f.executions.length, 3)
  assert.deepEqual(f.executions[2].toolUseResults, [], 'JSON repair must not replay a rejected native call')
})

test('only final auto recovery may expose parser-certified prose from a close-only marker', async () => {
  const prose = 'Please provide a path before I can read the file.'
  const f = await fixture([
    [native('missing-path-for-prose', {}), end],
    body => answer(`${markerFrom(body)}[{"name":"read","arguments":{"path":"scratch`),
    () => answer(`${prose} <|/MAGPIE_TOOL_CALLS:stale-request|>`),
  ])

  const result = await success(await f.request())
  assert.equal(result.content, prose)
  assert.deepEqual(result.tool_calls, [])
  assert.equal(f.executions.length, 3)
  assert.deepEqual(f.executions[2].toolUseResults, [])
})

for (const stream of [false, true]) test(`an irretrievably truncated final correction fails without a client call (stream=${stream})`, async () => {
  const f = await fixture([
    [native('missing-path-final-invalid', {}), end],
    body => answer(`${markerFrom(body)}[{"name":"read","arguments":{"path":"scratch`),
    body => answer(`${markerFrom(body)}[{"name":"read","arguments":{"path":"scratch/final`),
  ])

  await failure(await f.request(user, { stream }), /incomplete|invalid/i, stream)
  assert.equal(f.executions.length, 3)
  assert.deepEqual(f.executions[2].toolUseResults, [])
})

for (const toolChoice of ['required', { type: 'function', function: { name: 'read' } }]) {
  test(`final close-only prose cannot downgrade ${typeof toolChoice === 'string' ? toolChoice : 'named'} tool_choice`, async () => {
    const f = await fixture([
      [native(`missing-path-${typeof toolChoice === 'string' ? 'required' : 'named'}`, {}), end],
      body => answer(`${markerFrom(body)}[{"name":"read","arguments":{"path":"scratch`),
      () => answer('Please provide a path. <|/MAGPIE_TOOL_CALLS:stale-request|>'),
    ])

    await failure(await f.request(user, { tool_choice: toolChoice }), /required|invalid|tool call/i)
    assert.equal(f.executions.length, 3)
    assert.deepEqual(f.executions[2].toolUseResults, [])
  })
}

const namedRead = { type: 'function', function: { name: 'read' } }
const write = {
  type: 'function',
  function: {
    name: 'write',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
  },
}

for (const stream of [false, true]) for (const toolChoice of ['required', namedRead]) {
  test(`first-turn missing block gets one same-task text-only correction (${typeof toolChoice === 'string' ? toolChoice : 'named'}, stream=${stream})`, async () => {
    const prose = ('The selected operation can proceed when the caller supplies the requested file path. ').repeat(12).slice(0, 986)
    const fragments = Array.from({ length: 199 }, (_, index) => prose.slice(
      Math.floor(index * prose.length / 199), Math.floor((index + 1) * prose.length / 199),
    ))
    assert.equal(fragments.length, 199)
    assert.equal(fragments.join('').length, 986)
    const outputs = [
      fragments.map((delta, index) => ({ content: { type: 'ANSWER', detail: { delta, end: index === fragments.length - 1 } } })),
      body => textBlock(body, [{ name: 'read', arguments: { path: 'scratch/corrected.txt' } }]),
    ]
    const f = await fixture(outputs)

    const result = await success(await f.request(user, { stream, tool_choice: toolChoice }), stream)
    assert.equal(result.tool_calls.length, 1)
    assert.equal(result.tool_calls[0].function.name, 'read')
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path: 'scratch/corrected.txt' })
    assert.equal(f.executions.length, 2)
    assert.deepEqual(f.starts, { conversation: 1, task: 1 })
    assert.equal(f.executions[1].conversationId, f.executions[0].conversationId)
    assert.equal(f.executions[1].taskId, f.executions[0].taskId)
    assert.deepEqual(f.executions[1].tools, [], 'the retry must be text-only')
    assert.deepEqual(f.executions[1].contexts, [], 'the retry must not replay user input contexts')
    assert.deepEqual(f.executions[1].toolUseResults, [], 'the retry must not replay tool results')
    assert.doesNotMatch(f.executions[1].query, /Inspect the synthetic fixture/)
    assert.match(f.executions[1].systemReminder, /MAGPIE_TOOL_CALLS/)
    assert.match(f.executions[1].systemReminder, /"name":"read"/)
    assert.doesNotMatch(f.executions[1].systemReminder, /comate_client_|native alias may|supported native function aliases|explain the limitation|answer normally without markers/i)
  })
}

for (const stream of [false, true]) for (const toolChoice of ['required', namedRead]) {
  test(`first-turn standalone offered tool envelope is accepted without a correction (${typeof toolChoice === 'string' ? toolChoice : 'named'}, stream=${stream})`, async () => {
    const envelope = {
      role: 'assistant',
      content: null,
      tool_calls: [{ type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'scratch/standalone.txt' }) } }],
    }
    const f = await fixture([answer(JSON.stringify(envelope))])

    const result = await success(await f.request(user, { stream, tool_choice: toolChoice }), stream)
    assert.equal(result.tool_calls.length, 1)
    assert.equal(result.tool_calls[0].function.name, 'read')
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path: 'scratch/standalone.txt' })
    assert.equal(f.executions.length, 1)
  })
}

for (const stream of [false, true]) for (const toolChoice of ['required', namedRead]) {
  test(`a validated native call may accompany ordinary commentary (${typeof toolChoice === 'string' ? toolChoice : 'named'}, stream=${stream})`, async () => {
    const f = await fixture([
      [native('native-with-commentary', { path: 'scratch/native.txt' }), ...answer('Reading the requested file now.')],
    ])

    const result = await success(await f.request(user, { stream, tool_choice: toolChoice }), stream)
    assert.equal(result.tool_calls.length, 1)
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path: 'scratch/native.txt' })
    assert.equal(result.content, '', 'forced choice emits the validated call without incidental prose')
    assert.equal(f.executions.length, 1)
  })
}

for (const stream of [false, true]) for (const toolChoice of ['required', namedRead]) {
  test(`repeated ordinary prose still fails after one bounded correction (${typeof toolChoice === 'string' ? toolChoice : 'named'}, stream=${stream})`, async () => {
    const f = await fixture([
      answer('I cannot perform that operation without a path.'),
      answer('I still cannot perform that operation without a path.'),
    ])

    await failure(await f.request(user, { stream, tool_choice: toolChoice }), /required tool call/i, stream)
    assert.equal(f.executions.length, 2)
    assert.deepEqual(f.starts, { conversation: 1, task: 1 })
    assert.equal(f.executions[1].conversationId, f.executions[0].conversationId)
    assert.equal(f.executions[1].taskId, f.executions[0].taskId)
    assert.deepEqual(f.executions[1].tools, [])
    assert.deepEqual(f.executions[1].contexts, [])
    assert.deepEqual(f.executions[1].toolUseResults, [])
  })
}

for (const stream of [false, true]) test(`named recovery rejects a different offered function (${stream})`, async () => {
  const f = await fixture([
    answer('Use the named function.'),
    body => textBlock(body, [{ name: 'write', arguments: { path: 'scratch/no.txt', content: 'no' } }]),
  ], { tools: [read, write] })

  await failure(await f.request(user, { stream, tool_choice: namedRead }), /does not match tool_choice/i, stream)
  assert.equal(f.executions.length, 2)
  assert.deepEqual(f.executions[1].toolUseResults, [])
})

for (const stream of [false, true]) test(`required recovery rejects an unoffered function name (${stream})`, async () => {
  const f = await fixture([
    answer('Use one of the available client functions.'),
    body => textBlock(body, [{ name: 'delete_file', arguments: { path: 'scratch/no.txt' } }]),
  ])

  await failure(await f.request(user, { stream, tool_choice: 'required' }), /tool name was not offered/i, stream)
  assert.equal(f.executions.length, 2)
  assert.deepEqual(f.executions[1].toolUseResults, [])
})

for (const stream of [false, true]) test(`text and native calls with different arguments remain a conflict (${stream})`, async () => {
  const f = await fixture([[
    native('native-text-conflict', { path: 'scratch/native.txt' }),
    ...answer(JSON.stringify([{ name: 'read', arguments: { path: 'scratch/text.txt' } }])),
  ]])

  await failure(await f.request(user, { stream, tool_choice: 'required' }), /conflicting native and text tool calls/i, stream)
  assert.equal(f.executions.length, 1)
})
