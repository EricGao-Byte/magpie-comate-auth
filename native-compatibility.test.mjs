import test from 'node:test'
import assert from 'node:assert/strict'
import { buildQuery } from './protocol.mjs'
import { clientToolCall, clientToolContract } from './tool-adapter.mjs'

const functionTool = (name, properties, required = Object.keys(properties), extra = {}) => ({
  type: 'function',
  function: {
    name,
    parameters: { type: 'object', properties, required, additionalProperties: false, ...extra },
  },
})

const toolSpec = (tools, extra = {}) => buildQuery({
  messages: [{ role: 'user', content: 'Use the declared client tool.' }],
  tools,
  ...extra,
}, 'native-compatibility').toolSpec

const lookup = functionTool('lookup_ticket_42', {
  ticket: { type: 'string' },
  limit: { type: 'integer' },
}, ['ticket', 'limit'])

test('dynamic request aliases accept object, JSON, and explicit carrier argument shapes without dropping fields', () => {
  const spec = toolSpec([lookup])
  const dynamicName = spec.tools[0].function.name
  const canonical = { ticket: 'T-42', limit: 2 }
  const shapes = [
    { ticket: 'T-42', limit: '2' },
    '{"ticket":"T-42","limit":"2"}',
    { arguments: { ticket: 'T-42', limit: '2', current_parameter_status: { limit: 'complete' } } },
    { input: '{"ticket":"T-42","limit":"2"}' },
    { params: { ticket: 'T-42', limit: '2' } },
  ]

  for (const input of shapes) {
    const original = typeof input === 'string' ? input : JSON.parse(JSON.stringify(input))
    const call = clientToolCall({ name: dynamicName, input }, spec)
    assert.deepEqual(call, { name: 'lookup_ticket_42', input: canonical })
    assert.deepEqual(input, original)
  }
  assert.deepEqual(clientToolContract(spec).functions.map(tool => tool.name), ['lookup_ticket_42'])
})

test('raw JSON shell arguments are parsed before checking a required command', () => {
  const bash = functionTool('bash', { command: { type: 'string' }, description: { type: 'string' } })
  const spec = toolSpec([bash])
  assert.deepEqual(clientToolCall({
    name: spec.tools[0].function.name,
    input: '{"command":"printf ok","description":"read as JSON"}',
  }, spec), {
    name: 'bash', input: { command: 'printf ok', description: 'read as JSON' },
  })
})

test('JSON-looking strings remain strings when the client schema allows string arguments', () => {
  const flexible = {
    type: 'function',
    function: { name: 'flexible', parameters: { type: ['object', 'string'], properties: {}, additionalProperties: false } },
  }
  const spec = toolSpec([flexible])
  const raw = '{"caller":"string value"}'
  assert.deepEqual(clientToolCall({ name: spec.tools[0].function.name, input: raw }, spec), {
    name: 'flexible', input: raw,
  })
})

test('native shell and search aliases decode raw JSON object inputs before mapping', () => {
  const bash = functionTool('bash', { command: { type: 'string' }, description: { type: 'string' } })
  const bashSpec = toolSpec([bash])
  assert.deepEqual(clientToolCall({ name: 'run_command', input: '{"command":"printf ok"}' }, bashSpec), {
    name: 'bash', input: { command: 'printf ok', description: 'Run the requested command in the client' },
  })

  const search = functionTool('WebSearch', { query: { type: 'string' }, maxResults: { type: 'integer' } })
  assert.deepEqual(clientToolCall({ name: 'web_search', input: '{"query":"Comate docs","max_results":"4"}' }, toolSpec([search])), {
    name: 'WebSearch', input: { query: 'Comate docs', maxResults: 4 },
  })
})

test('declared input and arguments fields stay client data, and a carrier with siblings is not unwrapped', () => {
  const echo = functionTool('echo_payload', {
    input: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    arguments: { type: 'string' },
    context: { type: 'string' },
  })
  const spec = toolSpec([echo])
  const input = { input: { value: 'preserved' }, arguments: 'literal caller value', context: 'caller context' }
  const call = clientToolCall({ name: spec.tools[0].function.name, input }, spec)
  assert.deepEqual(call.input, input)

  assert.throws(() => clientToolCall({
    name: spec.tools[0].function.name,
    input: { arguments: { input: { value: 'not a carrier because siblings exist' } }, context: 'must not disappear' },
  }, spec), /Tool arguments \$\.input: required field is missing/)
})

test('ambiguous open-object arguments remain intact instead of guessing that input is a carrier', () => {
  const open = functionTool('open_payload', {}, [], { additionalProperties: true })
  const spec = toolSpec([open])
  const input = { input: { arbitrary: 'caller data' } }
  const call = clientToolCall({ name: spec.tools[0].function.name, input }, spec)
  assert.deepEqual(call.input, input)
})

test('incomplete carrier arguments fail validation without inventing required values', () => {
  const spec = toolSpec([lookup])
  assert.throws(() => clientToolCall({
    name: spec.tools[0].function.name,
    input: { arguments: { ticket: 'T-42' } },
  }, spec), error => error.missingArgument === true && /required field is missing/.test(error.message))
})

test('schemas that can declare their own carrier fields are never guessed as envelopes', () => {
  const refTool = {
    type: 'function',
    function: {
      name: 'ref_payload',
      parameters: {
        $defs: { payload: {
          type: 'object',
          properties: {
            arguments: { type: 'object', properties: { inner: { type: 'string' } }, required: ['inner'], additionalProperties: false },
            query: { type: 'string' },
          },
          required: ['arguments', 'query'],
          additionalProperties: false,
        } },
        $ref: '#/$defs/payload',
      },
    },
  }
  const spec = toolSpec([refTool])
  assert.throws(() => clientToolCall({
    name: spec.tools[0].function.name,
    input: { arguments: { arguments: { inner: 'caller field' }, query: 'nested query' } },
  }, spec))
})

test('native calls respect a named client tool choice, including capability aliases', () => {
  const read = functionTool('read_file', { path: { type: 'string' } }, ['path'])
  const bash = functionTool('bash', { command: { type: 'string' }, description: { type: 'string' } }, ['command', 'description'])
  const spec = toolSpec([read, bash], { tool_choice: { type: 'function', function: { name: 'read_file' } } })
  const selectedAlias = spec.tools.find(tool => spec.byName.get(tool.function.name) === 'read_file').function.name
  const otherAlias = spec.tools.find(tool => spec.byName.get(tool.function.name) === 'bash').function.name

  assert.deepEqual(clientToolCall({ name: selectedAlias, input: { path: 'notes.txt' } }, spec), {
    name: 'read_file', input: { path: 'notes.txt' },
  })
  assert.throws(() => clientToolCall({ name: otherAlias, input: { command: 'printf no' } }, spec), /tool_choice/)
  assert.throws(() => clientToolCall({ name: 'run_command', input: { command: 'printf no' } }, spec))
  assert.deepEqual(clientToolContract(spec).functions.map(tool => tool.name), ['read_file'])
})

test('named choices still permit a native alias that adapts to the selected declared function', () => {
  const read = functionTool('read_file', { path: { type: 'string' }, offset: { type: 'integer' } }, ['path'])
  const spec = toolSpec([read], { tool_choice: { type: 'function', function: { name: 'read_file' } } })
  assert.deepEqual(clientToolCall({ name: 'read', input: { file_path: 'notes.txt', offset: '3' } }, spec), {
    name: 'read_file', input: { path: 'notes.txt', offset: 3 },
  })
})
