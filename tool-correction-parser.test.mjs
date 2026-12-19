import test from "node:test"
import assert from "node:assert/strict"
import { buildQuery, parseToolCalls } from "./protocol.mjs"

const tools = [
  { type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
]

function specFor(choice = "auto", nonce = "correction-42") {
  return buildQuery({ tools, tool_choice: choice, messages: [] }, nonce).toolSpec
}

function rawQuotedString(value) {
  let result = '"'
  for (const character of value) {
    if (character === "\\") result += "\\\\"
    else if (character === '"') result += '\\"'
    else result += character
  }
  return result + '"'
}

test("correction-only normalization preserves multiline command bytes and JSON string content", () => {
  const spec = specFor()
  const alias = spec.tools[1].function.name
  const command = `printf 'left, right: {x} \\\\ and "quoted"'\ncat <<'EOF'\r\ninside\tvalue\rEOF\n${spec.startTag}`
  const body = `[{"name":${JSON.stringify(alias)},"arguments":{"command":${rawQuotedString(command)},},}]`
  const block = `${spec.startTag}${body}${spec.endTag}`

  assert.match(parseToolCalls(block, spec).invalid, /invalid tool call JSON/)
  const result = parseToolCalls(block, spec, { correctionOnly: true })
  assert.equal(result.invalid, "")
  assert.equal(JSON.parse(result.calls[0].arguments).command, command)
})

test("correction-only accepts a fenced complete block and same-nonce alternate marker spelling", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const body = `[{"name":"${alias}","arguments":{"path":"scratch/keep.txt"}}]`
  const open = `<|MAGPIE_TOOL_CALLS = correction-42 |>`
  const close = `<|/MAGPIE_TOOL_CALLS = correction-42 |>`
  const fenced = `\`\`\`json\n${open}\n${body}\n${close}\n\`\`\``

  const result = parseToolCalls(fenced, spec, { correctionOnly: true })
  assert.equal(result.invalid, "")
  assert.deepEqual(result.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
})

test("correction-only accepts a standalone raw OpenAI tool_calls envelope, including an exact fence", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const envelope = JSON.stringify({
    id: "chatcmpl-synthetic",
    choices: [{
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call-synthetic", type: "function", function: { name: alias, arguments: '{"path":"scratch/keep.txt"}' } }],
      },
      finish_reason: "tool_calls",
    }],
  })

  assert.deepEqual(parseToolCalls(envelope, spec).calls, [])
  const raw = parseToolCalls(envelope, spec, { correctionOnly: true })
  assert.equal(raw.invalid, "")
  assert.deepEqual(raw.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
  const result = parseToolCalls(`\`\`\`json\n${envelope}\n\`\`\``, spec, { correctionOnly: true })
  assert.equal(result.invalid, "")
  assert.deepEqual(result.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
})

test("marker-free correction prose and examples are text, never calls", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const example = `For example, this is not a call:\n\`\`\`json\n[{"name":"${alias}","arguments":{"path":"scratch/example.txt"}}]\n\`\`\``
  const result = parseToolCalls(example, spec, { correctionOnly: true })

  assert.deepEqual(result.calls, [])
  assert.equal(result.content, example)
  assert.equal(result.invalid, "")
})

test("a prose-wrapped alternate marker example is not dispatched", () => {
  const spec = specFor()
  const open = `<|MAGPIE_TOOL_CALLS = correction-42 |>`
  const close = `<|/MAGPIE_TOOL_CALLS = correction-42 |>`
  const example = `Example: ${open}[{"name":"${spec.tools[0].function.name}","arguments":{"path":"scratch/example.txt"}}]${close}`
  const result = parseToolCalls(example, spec, { correctionOnly: true })

  assert.deepEqual(result.calls, [])
  assert.notEqual(result.invalid, "")
})

test("auto correction keeps ordinary leading commentary before a complete marked call", () => {
  const spec = specFor()
  const prefix = "I will use the offered reader now.\n"
  const block = `${spec.startTag}[{"name":"${spec.tools[0].function.name}","arguments":{"path":"scratch/keep.txt"}}]${spec.endTag}`
  const result = parseToolCalls(`${prefix}${block} \n`, spec, { correctionOnly: true })

  assert.equal(result.invalid, "")
  assert.deepEqual(result.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
  assert.equal(result.content, `${prefix} \n`)
})

test("terminal JSON and correction-only options combine for a complete block without its closing marker", () => {
  const spec = specFor()
  const block = `${spec.startTag}[{"name":"${spec.tools[0].function.name}","arguments":{"path":"scratch/keep.txt"}}]`
  assert.match(parseToolCalls(block, spec, { correctionOnly: true }).invalid, /incomplete/)

  const result = parseToolCalls(block, spec, { correctionOnly: true, terminalJson: true })
  assert.equal(result.invalid, "")
  assert.deepEqual(result.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
})

test("marker-free raw tool arrays are accepted only as a complete structured response", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const response = JSON.stringify([{ name: alias, arguments: { path: "scratch/keep.txt" } }])
  const result = parseToolCalls(response, spec, { correctionOnly: true })

  assert.equal(result.invalid, "")
  assert.deepEqual(result.calls, [{ name: "read", arguments: '{"path":"scratch/keep.txt"}' }])
  assert.deepEqual(parseToolCalls(`For example: ${response}`, spec, { correctionOnly: true }).calls, [])
})

test("a close-only foreign marker never becomes a call and only plain prose is exposed as safeContent", () => {
  const spec = specFor()
  const prose = "That operation is unavailable from the offered client tools."
  const response = `${prose} <|/MAGPIE_TOOL_CALLS:stale-request|>`
  const result = parseToolCalls(response, spec, { correctionOnly: true })

  assert.deepEqual(result.calls, [])
  assert.equal(result.content, "")
  assert.notEqual(result.invalid, "")
  assert.equal(result.safeContent, prose)

  const example = `Example: [{"name":"${spec.tools[0].function.name}","arguments":{"path":"x"}}] <|/MAGPIE_TOOL_CALLS:stale-request|>`
  const unsafe = parseToolCalls(example, spec, { correctionOnly: true })
  assert.deepEqual(unsafe.calls, [])
  assert.equal(unsafe.safeContent, undefined)
})

test("disabled tools still quarantine canonical and alternate marker-like blocks", () => {
  const spec = specFor("none")
  const block = `${spec.startTag}[]${spec.endTag}`
  const alternate = `<|MAGPIE_TOOL_CALLS = correction-42 |>[]<|/MAGPIE_TOOL_CALLS = correction-42 |>`

  for (const source of [block, alternate]) {
    const result = parseToolCalls(source, spec, { correctionOnly: true })
    assert.deepEqual(result.calls, [])
    assert.notEqual(result.invalid, "")
    assert.equal(result.content, "")
  }
  assert.equal(parseToolCalls("ordinary answer", spec, { correctionOnly: true }).content, "ordinary answer")
})

test("foreign nonce blocks and genuinely truncated arguments fail closed without guessing values", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const stale = `<|MAGPIE_TOOL_CALLS:stale-request|>[{"name":"${alias}","arguments":{"path":"scratch/stale.txt"}}]<|/MAGPIE_TOOL_CALLS:stale-request|>`
  const truncated = `${spec.startTag}[{"name":"${alias}","arguments":{"path":"scratch/unclosed`

  for (const source of [stale, truncated]) {
    const result = parseToolCalls(source, spec, { correctionOnly: true })
    assert.deepEqual(result.calls, [])
    assert.notEqual(result.invalid, "")
  }
  assert.match(parseToolCalls(truncated, spec, { correctionOnly: true }).invalid, /incomplete/)
})

test("invalid tool arguments are never filled in from the schema", () => {
  const spec = specFor()
  const alias = spec.tools[0].function.name
  const incomplete = `${spec.startTag}[{"name":"${alias}","arguments":{}}]${spec.endTag}`
  const result = parseToolCalls(incomplete, spec, { correctionOnly: true })

  assert.deepEqual(result.calls, [])
  assert.notEqual(result.invalid, "")
})

test("empty JSON holes are not repaired into executable empty objects", () => {
  const offered = [...tools, { type: "function", function: { name: "empty", parameters: { type: "object" } } }]
  const spec = buildQuery({ tools: offered, tool_choice: "auto", messages: [] }, "correction-42").toolSpec
  const alias = spec.tools.find(tool => tool.function.description.includes('"empty"')).function.name
  const block = `${spec.startTag}[{"name":"${alias}","arguments":{,}}]${spec.endTag}`
  const result = parseToolCalls(block, spec, { correctionOnly: true })

  assert.deepEqual(result.calls, [])
  assert.notEqual(result.invalid, "")
})

test("raw OpenAI envelopes must be assistant function calls without conflicting fields", () => {
  const spec = specFor()
  const readAlias = spec.tools[0].function.name
  const bashAlias = spec.tools[1].function.name
  const validCall = { id: "call-synthetic", type: "function", function: { name: readAlias, arguments: '{"path":"scratch/keep.txt"}' } }
  const invalidEnvelopes = [
    { role: "user", tool_calls: [validCall] },
    { role: "tool", tool_calls: [validCall] },
    { choices: [{ message: { role: "user", tool_calls: [validCall] }, finish_reason: "tool_calls" }] },
    { tool_calls: [{ name: readAlias, arguments: { path: "scratch/keep.txt" }, function: { name: bashAlias, arguments: "{}" } }] },
    { tool_calls: [{ ...validCall, type: "built_in" }] },
  ]

  for (const value of invalidEnvelopes) {
    const result = parseToolCalls(JSON.stringify(value), spec, { correctionOnly: true })
    assert.deepEqual(result.calls, [])
    assert.notEqual(result.invalid, "")
  }
})
