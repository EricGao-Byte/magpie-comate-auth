// Cloud wire protocol informed by Liu-LingYu's MIT magpie-comate-auth 0.2.13.
// Only the calling client executes local tools. No desktop-service fallback.
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import * as discovery from "./discovery.mjs"
import { buildQuery, COMATE_QUOTA_ERROR, events, MAX_TOOL_TEXT_CHARS, INVALID_TOOL_MARKER, parseToolCalls, ToolTextParser } from "./protocol.mjs"
import { normalizeMessages, imagesFrom } from "./images.mjs"
import { clientToolCall, clientToolContract, UnofferedToolError, ToolContractError } from "./tool-adapter.mjs"
import { SESSION_HEADER, sessionKey, historyHash, catalogHash, continuation, nativeResults } from "./cloud-session.mjs"
import { createUsageMeter } from "./usage.mjs"
import { cookieIn, quotaOf } from "./web.mjs"

export const COMATE_PUBLIC_ORIGIN = "https://comate.baidu.com"
const API = "/api/aidevops/autocomate/rest/autowork/v2"
const FILE_API = "/api/aidevops/autocomate/rest/autowork/v1/file"
const VERSION = "1.8.0"
const str = value => typeof value === "string" ? value : ""
const frame = value => `data: ${JSON.stringify(value)}\n\n`
const MAX_SESSIONS = 64
// Comate sends TOKEN_USAGE right after the terminal ANSWER. Read a short way
// further for it; a vendor that sends none, or keeps the stream open, must
// not hold the reply.
const USAGE_DRAIN_MS = 2000
// The final argument recovery attempt accepts a complete JSON array at the
// terminal event so the model does not also have to emit a closing marker.
const MAX_FORMAT_REGENERATIONS = 1
const DEFAULT_EXECUTE_LIMIT = 3
const CORRECTION_CONNECT_RETRY_DELAY_MS = 250
const SMALL_NEXT_CALL = "Choose the smallest complete next call and return its entire JSON object before stopping. Prefer a small incremental operation supported by the offered schema instead of a large inline file body or batch. Never omit required arguments, invent append flags, or execute/split operations yourself."
const REQUIRED_TOOL_BLOCK_MISSING = "the model did not return the required tool call block"

function correctionConnectionFailure(error) {
  // Node fetch wraps Undici failures in cause. Bun reports the socket code and
  // a connection-specific message directly, without a syscall field.
  const failure = error?.cause ?? error
  if (failure?.code === "UND_ERR_CONNECT_TIMEOUT") return "connect_timeout"
  const code = failure?.code
  if (code !== "ETIMEDOUT" && code !== "ECONNREFUSED") return null
  const failedToConnect = failure.syscall === "connect" || (!failure.syscall &&
    /^(?:ETIMEDOUT: |ECONNREFUSED: )?Unable to connect\./.test(str(failure.message)))
  if (!failedToConnect) return null
  return code === "ETIMEDOUT" ? "connect_timeout" : "connection_refused"
}

export function enterpriseOrigin(value) {
  try {
    if (typeof value === "string") {
      const url = new URL(value)
      if ((url.protocol === "http:" || url.protocol === "https:") && url.href === url.origin + "/") return url.origin
    }
  } catch {}
  throw new Error("Comate privateOrigin must be an HTTP(S) origin without a path, credentials, query, or fragment")
}

function correctionFormat(spec, terminalJson = false) {
  if (!spec.enabled) return "\nDo not emit any tool-call markers. Return an ordinary answer using the information already available."
  // nativeInstructions already carries the original client names and schemas.
  // Do not duplicate them with a second, alias-only text adapter contract.
  const clientNames = clientToolContract(spec).functions.map(tool => tool.name)
  const exampleName = spec.choice === "named"
    ? spec.requiredName
    : clientNames.length === 1 ? clientNames[0] : ""
  const nameField = exampleName ? JSON.stringify(exampleName) : '"<exact offered client name>"'
  const nameRule = exampleName
    ? `Use the exact offered function name ${JSON.stringify(exampleName)}.`
    : "Replace the name placeholder with an exact offered client function name."
  const endTag = terminalJson ? "" : spec.endTag
  const example = `${spec.startTag}[{"name":${nameField},"arguments":<actual arguments matching schema>}]${endTag}`
  const count = spec.parallel ? "Prefer one next call." : "Return at most one call."
  const end = terminalJson ? "End immediately after the final JSON square bracket." : `Finish with the closing marker ${spec.endTag}.`
  const selection = spec.choice === "named"
    ? `Call exactly ${JSON.stringify(spec.requiredName)}.`
    : spec.choice === "required"
      ? "Choose the applicable offered client function. A tool call is mandatory."
      : "If a call is useful, choose an offered client function."
  const proseRule = spec.choice === "auto"
    ? "If no call is needed or possible, answer normally without markers."
    : "Do not answer in prose instead of making the required call."
  return `\nFor this correction, use only exact original client function names from Client tool contract (JSON), never a generated alias or Comate provider tool. Output only one complete block using this template: ${example} ${nameRule} Replace the arguments placeholder with a complete JSON object matching that function's schema. A rejected internal tool is unavailable unless the client later offers it. Do not invent a function name or marker. ${selection} ${end} ${SMALL_NEXT_CALL} Wait for actual client results. ${proseRule}`
}

function blockSummary(text, spec) {
  const count = marker => text.split(marker).length - 1
  const start = text.indexOf(spec.startTag)
  const closingAtEnd = text.trimEnd().endsWith(spec.endTag)
  const close = start < 0 || !closingAtEnd ? -1 : text.trimEnd().length - spec.endTag.length
  let syntax = "not_attempted"
  if (start >= 0) {
    try { JSON.parse(text.slice(start + spec.startTag.length, close < 0 ? undefined : close).trim()); syntax = "complete" }
    catch { syntax = "invalid_or_truncated" }
  }
  let closingPrefixChars = 0
  for (let length = 1; length < spec.endTag.length; length++) if (text.trimEnd().endsWith(spec.endTag.slice(0, length))) closingPrefixChars = length
  const otherClosingMarkers = [...text.matchAll(/<\|\/MAGPIE_TOOL_CALLS:[A-Za-z0-9_-]{1,64}\|>/g)].filter(match => match[0] !== spec.endTag).length
  return {start_markers:count(spec.startTag), closing_markers:count(spec.endTag), closing_at_end:closingAtEnd, other_closing_markers:otherClosingMarkers, closing_prefix_chars:closingPrefixChars, json_syntax:syntax}
}

function providerStop(detail) {
  // Report only recognized metadata values; never echo an arbitrary detail.
  const values = [detail.finish_reason, detail.finishReason, detail.stop_reason, detail.stopReason]
  if (values.some(value => ["length", "max_tokens", "max_output_tokens"].includes(value))) return "output_limit"
  if (values.includes("stop")) return "stop"
  if (values.includes("tool_calls")) return "tool_calls"
  return "not_reported"
}

const record = value => value !== null && typeof value === "object" && !Array.isArray(value)
const canonical = value => Array.isArray(value)
  ? value.map(canonical)
  : record(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    : value
const sameJson = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))

function nativeArgumentObject(value) {
  if (record(value)) return value
  if (typeof value !== "string" || value.length > MAX_TOOL_TEXT_CHARS) return null
  try {
    const parsed = JSON.parse(value)
    return record(parsed) ? parsed : null
  } catch { return null }
}

function nativeCarrierEqual(left, right) {
  if (left === right) return true
  const parsedLeft = nativeArgumentObject(left)
  const parsedRight = nativeArgumentObject(right)
  return Boolean(parsedLeft && parsedRight && sameJson(parsedLeft, parsedRight))
}

const sameNativeFrame = (left, right) => left.id === right.id && left.name === right.name && nativeCarrierEqual(left.input, right.input)

function nativeFrameEntry(tool, openAiEnvelope = false) {
  if (!record(tool)) throw new Error("Invalid Comate tool call frame")
  if (openAiEnvelope && tool.type !== undefined && tool.type !== "function") throw new Error("Comate returned a non-function tool frame")
  const idValues = [tool.id, tool.call_id, tool.callId].filter(value => value !== undefined && value !== null)
  if (!idValues.length || idValues.some(value => typeof value !== "string" || !value) || idValues.some(value => value !== idValues[0])) {
    throw new Error("Cloud tool call has no unambiguous id")
  }
  const fn = tool.function
  if (fn !== undefined && !record(fn)) throw new Error("Invalid Comate function frame")
  const nameValues = [tool.name, fn?.name].filter(value => typeof value === "string" && value)
  if (nameValues.some(value => value !== nameValues[0])) throw new Error("Conflicting Comate tool names")
  const carriers = []
  for (const [source, value] of [
    ["input", tool.input], ["arguments", tool.arguments], ["params", tool.params],
    ["function.arguments", fn?.arguments], ["function.input", fn?.input], ["function.params", fn?.params],
  ]) {
    if (value === undefined || value === null || value === "") continue
    if (typeof value !== "string" && !record(value)) throw new Error("Expected a Comate tool argument object or JSON string")
    if (typeof value === "string" && value.length > MAX_TOOL_TEXT_CHARS) throw new Error("Comate native arguments are too large")
    carriers.push({ source, value })
  }
  if (carriers.some(({ value }) => !nativeCarrierEqual(value, carriers[0].value))) {
    throw new Error("Conflicting Comate tool argument carriers")
  }
  return { id: idValues[0], name: nameValues[0] ?? "", input: carriers[0]?.value }
}

function nativeFrameEntries(detail) {
  const sources = ["toolUse", "tool_calls", "toolCalls"].filter(key => detail[key] !== undefined && detail[key] !== null)
  if (!sources.length) return []
  const lists = sources.map(key => {
    const value = detail[key]
    if (Array.isArray(value)) return value
    if (record(value)) return Object.values(value)
    throw new Error("Invalid Comate tool list")
  })
  const entries = lists.map((list, index) => list.map(item => nativeFrameEntry(item, sources[index] !== "toolUse")))
  const nonEmpty = entries.filter(list => list.length)
  if (!nonEmpty.length) return []
  if (nonEmpty.slice(1).some(list => list.length !== nonEmpty[0].length || list.some((entry, index) => !sameNativeFrame(entry, nonEmpty[0][index])))) {
    throw new Error("Conflicting Comate tool frame sources")
  }
  return nonEmpty[0]
}

function mergeNativeArguments(call, input, frameType) {
  if (input === undefined) return
  if (typeof input === "string") {
    const complete = nativeArgumentObject(input)
    if (frameType === "PARAMS_APPEND") {
      call.rawInput = (call.rawInput ?? "") + input
      if (call.rawInput.length > MAX_TOOL_TEXT_CHARS) throw new Error("Comate native arguments are too large")
      return
    }
    if (frameType === "END" && complete) {
      if (call.completeInput && !sameJson(call.completeInput, complete)) throw new Error("Conflicting Comate tool argument carriers")
      call.completeInput = complete
      return
    }
    if (frameType === "END" && call.rawInput !== undefined) {
      call.rawInput += input
      if (call.rawInput.length > MAX_TOOL_TEXT_CHARS) throw new Error("Comate native arguments are too large")
      return
    }
    if (call.rawInput !== undefined && call.rawInput !== input) {
      const previous = nativeArgumentObject(call.rawInput)
      if (complete && previous && sameJson(previous, complete)) return
      if (complete && !previous) {
        if (call.completeInput && !sameJson(call.completeInput, complete)) throw new Error("Conflicting Comate tool argument carriers")
        call.completeInput = complete
        return
      }
      throw new Error("Conflicting Comate tool argument carriers")
    }
    call.rawInput = input
    return
  }

  if (!record(input)) throw new Error("Expected a Comate tool argument object")
  if (Object.keys(input).length || frameType === "END") call.hasObjectInput = true
  const append = frameType === "PARAMS_APPEND" || frameType === "END"
  for (const [key, value] of Object.entries(input)) {
    const previous = call.input[key]
    if (append && typeof previous === "string" && typeof value === "string") call.input[key] = previous + value
    else call.input[key] = value
  }
}

function completedNativeCall(call) {
  const objectInput = call.input
  const hasObjectInput = call.hasObjectInput === true
  let input = objectInput
  if (call.rawInput !== undefined) {
    const parsed = nativeArgumentObject(call.rawInput)
    if (parsed) {
      if (call.completeInput && !sameJson(parsed, call.completeInput)) throw new Error("Conflicting Comate tool argument carriers")
      if (hasObjectInput && !sameJson(parsed, objectInput)) throw new Error("Conflicting Comate tool argument carriers")
      input = parsed
    } else {
      if (call.completeInput && hasObjectInput && !sameJson(call.completeInput, objectInput)) {
        throw new Error("Conflicting Comate tool argument carriers")
      }
      const candidate = call.completeInput ?? (hasObjectInput ? objectInput : undefined)
      const serialized = candidate === undefined ? "" : JSON.stringify(candidate)
      if (!serialized || !serialized.startsWith(call.rawInput)) {
        throw new Error("Comate ended with incomplete or conflicting native arguments")
      }
      input = candidate
    }
  }
  if (call.completeInput) {
    if (hasObjectInput && !sameJson(call.completeInput, objectInput)) throw new Error("Conflicting Comate tool argument carriers")
    if (call.rawInput === undefined && !hasObjectInput) input = call.completeInput
  }
  return { id: call.id, name: call.name, input }
}

function retryableCorrectionFormat(invalid) {
  return invalid === INVALID_TOOL_MARKER
    || invalid === "the model returned an incomplete tool call block"
    || invalid === "the model returned invalid tool call JSON"
    || invalid === "the model returned trailing text after the tool call block"
}

function actionTodoSchema(spec) {
  if (!spec.enabled || spec.choice === "named" && spec.requiredName !== "todo_write") return
  const tool = spec.tools.find(entry => spec.byName.get(entry.function.name) === "todo_write")
  const schema = tool?.function.parameters
  if (schema?.required?.includes("action") && !schema.properties?.todos && !schema.properties?.plan) return schema
}

function nativeInstructions(spec, textCorrection = false) {
  const choice = spec.choice === "required" ? "You must return at least one offered function call." : spec.choice === "named" ? `You must call only ${JSON.stringify(spec.requiredName)}.` : spec.choice === "none" ? "Do not call any function." : "Call an offered function when needed."
  const contract = clientToolContract(spec)
  const names = contract.functions.map(tool => tool.name)
  const capabilityRule = spec.choice === "required" || spec.choice === "named"
    ? "A mandatory tool call cannot be replaced with an explanation of a limitation; never invent a function or unsupported arguments."
    : "If no offered function or listed equivalent can express the operation, explain the limitation."
  const functionNamesRule = textCorrection
    ? "Only the exact original client names below are valid in this text correction; do not use aliases."
    : "The client schemas and supported native function aliases are explicit below. Prefer the client name when available; otherwise a listed native alias may request the same client capability using its native arguments, which the adapter maps and validates."
  const todo = actionTodoSchema(spec) ? " Client todo_write takes one action at a time. The native todos array has different semantics. When the adapter supplies a correction marker, follow that correction format." : ""
  const format = textCorrection ? "For this correction, use the client text-call format below and return a complete block; never simulate results." : "Use structured native function requests, not textual tool markers or simulated results."
  return `You are serving a remote client. Interpret the JSON-lines transcript by its roles and answer its latest turn. ${format} The client alone executes tools after validation; wait for its actual results. Available client function names: ${JSON.stringify(names)}. ${functionNamesRule} Never use provider-side TOOL execution. Do not invent functions, undeclared fields or capabilities. ${capabilityRule} ${choice} ${spec.parallel ? "" : "Call at most one function."}${todo}\nClient tool contract (JSON): ${JSON.stringify(contract)}`
}

// Continuation turns reuse the upstream task whose history already holds the
// full client tool contract from the first turn. Re-sending the whole schema
// JSON in systemReminder on every user turn bloats context by ~10k+ tokens per
// turn; keep a compact reminder here and reserve the full contract for turn 1
// and correction retries.
function continuationReminder(spec) {
  const choice = spec.choice === "required" ? "You must return at least one offered function call." : spec.choice === "named" ? `You must call only ${JSON.stringify(spec.requiredName)}.` : spec.choice === "none" ? "Do not call any function." : "Call an offered function when needed."
  const names = clientToolContract(spec).functions.map(tool => tool.name)
  return `Continue serving the remote client using the client tool contract already provided in this conversation. Use structured native function requests, not textual tool markers or simulated results. The client alone executes tools after validation; wait for its actual results. Available client function names: ${JSON.stringify(names)}. Never use provider-side TOOL execution. ${choice} ${spec.parallel ? "" : "Call at most one function."}`
}
const textContent = content => typeof content === "string" ? content : Array.isArray(content) ? content.map(part => str(part?.text)).join("") : str(content?.text)

function plainCommentary(value) {
  const text = str(value).trim()
  if (!text || /^[\[{`]/.test(text) || /<\|\/?MAGPIE_TOOL_CALLS\b|MAGPIE_TOOL_CALLS/i.test(text)) return false
  try { JSON.parse(text); return false } catch {}
  return true
}

export function cloudHooks(hooks, options = {}, shared) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const origin = options.privateOrigin !== undefined
    ? enterpriseOrigin(options.privateOrigin)
    : options.cloudOrigin && options.fetchImpl ? new URL(options.cloudOrigin).origin : COMATE_PUBLIC_ORIGIN
  const aliases = new Map(), sessions = new Map(), busy = new Map()
  const originOf = auth => {
    const connection = auth?.metadata?.connection
    if (connection === "public") return COMATE_PUBLIC_ORIGIN
    if (connection === "enterprise") return enterpriseOrigin(auth.metadata.serviceOrigin)
    if (connection !== undefined) throw new Error("Select a valid Comate service address.")
    return origin
  }
  const credential = async getAuth => {
    const auth = await getAuth()
    const account = await discovery.credential(() => auth, { ...(options.discoveryOptions ?? options), port: 8741 })
    if (!account) return null
    const accountOrigin = originOf(auth)
    return { ...account, origin: accountOrigin, scope: JSON.stringify([accountOrigin, account.license]) }
  }
  const redact = (message, license) => String(message).split(license).join("[redacted]").split(encodeURIComponent(license)).join("[redacted]")
  const failure = (status, message, license = "") => new Response(JSON.stringify({ error: { type: "comate_error", message: license ? redact(message, license) : String(message), code: status } }), {
    status, headers: { "content-type": "application/json", "X-Magpie-Sign-In": status === 401 ? "expired" : "kept" },
  })
  function remember(key, value) {
    if (!key) return
    sessions.delete(key)
    sessions.set(key, value)
    for (const old of sessions.keys()) {
      if (sessions.size <= MAX_SESSIONS) break
      if (!busy.has(old)) sessions.delete(old)
    }
  }
  async function post(path, body, { origin, license }, signal, sse = false) {
    const deadline = new AbortController()
    const ms = path.includes("/file/") ? options.uploadTimeoutMs ?? 30_000 : sse ? options.headerTimeoutMs ?? 300_000 : options.metadataTimeoutMs ?? 15_000
    const timer = setTimeout(() => deadline.abort(new DOMException("Comate cloud did not respond within this phase's deadline", "TimeoutError")), ms)
    try {
      const response = await fetchImpl(origin + path, {
        method: "POST", redirect: "error", signal: AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])]),
        headers: { "content-type": "application/json", accept: sse ? "text/event-stream" : "application/json", "login-name": encodeURIComponent(license), "Uuap-login-name": encodeURIComponent(license), "X-Source": "COMATE", "plugin-version": VERSION, "X-Trace-Id": randomUUID() },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw Object.assign(new Error(`Comate cloud HTTP ${response.status}`), { status: response.status })
      }
      if (sse) {
        if (!response.headers.get("content-type")?.includes("text/event-stream")) {
          await response.body?.cancel()
          throw new Error("Comate cloud returned a non-SSE response")
        }
        return response
      }
      const value = await response.json()
      if (value.code != null && ![0, 200].includes(Number(value.code))) throw new Error("Comate cloud rejected the request")
      return value.data
    } finally { clearTimeout(timer) }
  }
  async function upload(images, account, signal) {
    const { origin, license } = account
    const uploaded = []
    for (const image of images) {
      const data = await post(FILE_API + "/upload", { ...image, scene: "Composer", fileData: image.data, data: undefined }, account, signal)
      const id = typeof data?.id === "number" ? data.id : typeof data?.id === "string" && /^\d+$/.test(data.id) ? Number(data.id) : NaN
      if (!Number.isSafeInteger(id) || id < 0) throw new Error("Comate image upload returned no valid id")
      const url = str(data.url) || `${origin}${FILE_API}/stream/${data.id}?authorization=${Buffer.from(license).toString("base64")}`
      uploaded.push({ id: Number(data.id), name: image.fileName, url })
    }
    return uploaded.length ? [{ type: "IMAGE", imageIds: uploaded.map(image => image.id), images: uploaded }] : []
  }
  hooks.config = async config => {
    config.provider ??= {}
    config.provider.comate ??= {}
    Object.assign(config.provider.comate, { name: "Comate", npm: "@ai-sdk/openai-compatible", api: origin + "/v1" })
    config.provider.comate.models ??= {}
  }
  hooks["chat.headers"] = async (input, output) => {
    if ((input?.model?.providerID ?? input?.provider?.info?.id) === "comate" && input.sessionID) output.headers[SESSION_HEADER] = String(input.sessionID).slice(0, 128)
  }
  hooks.provider.models = async (provider, { auth } = {}) => {
    if (!discovery.isComate(auth)) return provider.models
    let a
    try {
      a = await credential(async () => auth)
      const data = await post("/api/v2/api/models/available", { username: a.license, type: "ZULU", rootRepo: "", submodules: [], zuluVersion: VERSION, source: "plugin", ideType: "zulucli" }, a)
      const list = (Array.isArray(data) ? data : data?.models ?? []).filter(model => str(model?.modelId))
      if (!list.length) throw new Error("No live models")
      const names = new Map()
      for (const model of list) for (const name of [model.modelType, model.displayName]) if (str(name)) names.set(name, model.modelId)
      for (const model of list) names.set(model.modelId, model.modelId)
      aliases.set(a.scope, names)
      while (aliases.size > MAX_SESSIONS) aliases.delete(aliases.keys().next().value)
      return Object.fromEntries(list.map(model => [model.modelId, shared.modelOf(provider, { ...model, thinking: model.thinking ?? model.supportThinking === true }, a.origin)]))
    } catch {
      if (a) aliases.delete(a.scope)
      return provider.models
    }
  }
  hooks.auth.loader = async getAuth => {
    const auth = await getAuth()
    if (!discovery.isComate(auth)) return {}
    return { baseURL: originOf(auth) + "/v1", apiKey: "", async fetch(input, init = {}) {
      let a, controller, key = "", lease, acquired = false, handedOff = false
      const releaseBusy = () => { if (acquired && busy.get(key) === lease) busy.delete(key) }
      try {
        let chat
        try { chat = JSON.parse(await shared.bodyText(input, init)) } catch { return failure(400, "Invalid chat request JSON") }
        const normalized = normalizeMessages(chat?.messages)
        if (!shared.hasTextContent(normalized.messages)) return failure(400, "The request needs text or an inline image")
        const request = buildQuery({ ...chat, messages: normalized.messages }, randomUUID().replaceAll("-", ""))
        a = await credential(getAuth)
        if (!a) return failure(401, "Comate is not signed in")
        const want = str(chat.model).replace(/^comate\//, "")
        const model = aliases.get(a.scope)?.get(want) ?? want
        if (!model) return failure(400, "The request names no model")
        const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : {}))
        key = sessionKey(a.scope, model, (headers.get(SESSION_HEADER) ?? "").slice(0, 128), chat.messages)
        if (key && busy.has(key)) return failure(409, "This Comate session already has an active request", a.license)
        if (busy.size >= MAX_SESSIONS) return failure(429, "Too many concurrent Comate sessions", a.license)
        if (key) { lease = Symbol("comate-session-request"); busy.set(key, lease); acquired = true }
        const catalog = catalogHash(chat)
        const previous = continuation(sessions.get(key), chat.messages, catalog)
        const from = previous?.count ?? 0
        const native = previous ? nativeResults(previous, normalized.messages, normalized.images, textContent) : { results: [], indices: new Set() }
        const newMessages = normalized.messages.slice(from).flatMap((message, offset) => {
          if (native.indices.has(from + offset)) return []
          if (message.role !== "assistant") return [message]
          if (previous?.textCalls?.length) return [{ role: "assistant", content: null, tool_calls: previous.textCalls }]
          return []
        })
        const instructions = nativeInstructions(request.toolSpec)
        // Meter the full visible history, even when native continuation sends
        // only a delta. Never count the image's base64 transport as text.
        const usage = createUsageMeter(normalized.messages, request.toolSpec.tools, instructions, normalized.images)
        const transcript = () => "\n\nConversation transcript:\n" + normalized.messages.map(message => JSON.stringify(message)).join("\n")
        // Send the full client tool contract once (in systemReminder on turn 1)
        // instead of duplicating it in both query and systemReminder.
        const query = previous ? newMessages.map(message => JSON.stringify(message)).join("\n") : "Follow the client tool contract in systemReminder." + transcript()
        if (!query && !native.results.length) throw new Error("The continuation contains no new input or tool results")
        const requestImages = imagesFrom(normalized.images, from, native.indices)
        const outer = init.signal ?? (input instanceof Request ? input.signal : undefined)
        controller = new AbortController()
        // No turn-wide timer. Headers, uploads and an idle stream have separate
        // deadlines; a continuously producing task can run for any duration.
        const signal = AbortSignal.any([controller.signal, ...(outer ? [outer] : [])])
        signal.throwIfAborted()
        const client = { username: a.license, ide: "zulucli", ideVersion: VERSION, pluginVersion: VERSION }
        const common = { ...client, agentInfo: { agentName: "magpie", isProjectAgent: false } }
        const startTask = async () => {
          const conversation = await post(API + "/conversation", common, a, signal)
          const conversationId = conversation?.id ?? conversation?.data?.id
          if (conversationId == null) throw new Error("Comate returned no conversation id")
          const task = await post(API + "/task", { ...common, conversationId }, a, signal)
          const taskId = task?.taskId ?? task?.data?.taskId
          if (taskId == null) throw new Error("Comate returned no task id")
          return { conversationId, taskId }
        }
        let target = previous ? { conversationId: previous.conversationId, taskId: previous.taskId } : await startTask()
        const contexts = await upload(requestImages, a, signal)
        // Mutating POSTs are never retried silently: an ambiguous network error
        // must not submit the same user query or tool result twice.
        const executeInput = {
          ...common, ...target, query, modelKey: model, modelProvider: "Auto",
          tools: request.toolSpec.enabled ? request.toolSpec.tools.map(tool => ({ ...tool, function: { ...tool.function, name: request.toolSpec.byName.get(tool.function.name) } })) : [],
          uploadBaseInfo: { os: process.platform === "win32" ? "windows" : process.platform, ideType: "zulucli", ideName: "zulucli", ideVersion: VERSION, extName: "zulucli", extVersion: VERSION, license: a.license, username: a.who ?? "", pluginVersion: VERSION, triggerSource: "API" },
          sysInfo: {}, skillInfos: [], hasMcp: false, isUserQuery: !native.results.length || newMessages.some(message => message.role === "user"), isMockQuery: false, localIndex: 0,
          contexts, toolUseResults: native.results, subAgents: [], subAgentsChanged: false,
          systemReminder: previous ? continuationReminder(request.toolSpec) : instructions,
          extendUserQueryInfo: { commands: [], skills: [], subagents: [], rules: [] }, extend: { isMultiWorkspace: false, useWorkflow: false }, sendMode: "normal", isFirstQuery: !previous, enableMemory: false,
        }
        const response = await post(API + "/execute", executeInput, a, signal, true)
        // New validation feedback, never a replay of a user query or actual
        // client result. Text formatting failures have no native result ID.
        const correctContract = async (results, correctionFormat, formatFeedback, preferText) => {
          signal.throwIfAborted()
          const corrected = await post(API + "/execute", {
            ...executeInput, query: formatFeedback, contexts: [], toolUseResults: results,
            tools: preferText ? [] : executeInput.tools,
            systemReminder: nativeInstructions(request.toolSpec, request.toolSpec.enabled) + correctionFormat,
            isFirstQuery: false, isUserQuery: Boolean(formatFeedback),
          }, a, signal, true)
          return corrected.body
        }
        // A fresh task cannot refer to the old task's attached images or native result IDs.
        // For text transcripts, keep earlier client results as history and send no receipts.
        const restartCorrection = normalized.images.size ? null : async (format, emittedAnswerText) => {
          signal.throwIfAborted()
          const systemReminder = nativeInstructions(request.toolSpec, true) + format +
            "\nReuse actual tool results in the transcript where they answer the latest turn. Do not repeat actions just to reproduce an already returned result." +
            (emittedAnswerText ? " The client already received introductory assistant text. Continue directly with the next complete tool call, or with new information if no tool call is possible." : "")
          const fresh = await startTask()
          const response = await post(API + "/execute", {
            ...executeInput, ...fresh, query: "Follow the client tool contract in systemReminder." + transcript(), systemReminder,
            tools: [], contexts: [], toolUseResults: [], isFirstQuery: true, isUserQuery: true,
          }, a, signal, true)
          target = fresh
          return response.body
        }
        const nativeCalls = []
        const adapted = new Response(cloudBody(response.body, request.toolSpec, nativeCalls, controller, signal, options.streamIdle, usage, correctContract, chat, restartCorrection, options.usageDrainMs), { headers: { "content-type": "text/event-stream" } })
        let committed = false
        let abortListener
        const cleanup = () => {
          if (!committed && key && busy.get(key) === lease) sessions.delete(key)
          releaseBusy()
          if (outer && abortListener) outer.removeEventListener("abort", abortListener)
        }
        const taskControl = {
          controller, cancelled: false, cleanup,
          usage: () => usage.value(),
          source: () => usage.source(),
          finish() { controller.abort() },
          async cancel() { this.cancelled = true; cleanup(); controller.abort(); await adapted.body.cancel().catch(() => {}) },
          succeed(calls) {
            const remaining = [...nativeCalls]
            const pending = [], textCalls = []
            for (const call of calls) {
              const index = remaining.findIndex(native => (native.clientName ?? request.toolSpec.byName.get(native.name)) === call.function.name && JSON.stringify(native.clientInput ?? native.input) === call.function.arguments)
              if (index >= 0) pending.push({ ...remaining.splice(index, 1)[0], clientId: call.id })
              else textCalls.push(call)
            }
            if (remaining.length) throw new Error("Cloud/client tool correlation failed")
            // Return text-originated results through the query transcript on
            // this same task. Only native calls have upstream result IDs.
            remember(key, { ...target, pending, textCalls, catalog, count: chat.messages.length, hash: historyHash(chat.messages) })
            committed = true
            cleanup()
          },
        }
        abortListener = () => { void taskControl.cancel().catch(() => {}) }
        if (outer) {
          if (outer.aborted) abortListener()
          else outer.addEventListener("abort", abortListener, { once: true })
        }
        const result = chat.stream === true
          ? shared.streamed(chat, adapted, taskControl, request.toolSpec, randomUUID, a.license)
          : await shared.finished(chat, adapted, taskControl, request.toolSpec, randomUUID, a.license)
        handedOff = true
        return result
      } catch (error) {
        controller?.abort()
        if (acquired && busy.get(key) === lease) sessions.delete(key)
        releaseBusy()
        if (error.name === "AbortError") throw error
        return failure(error.status === 401 || error.status === 403 || error.signIn === "expired" ? 401 : error.name === "ProtocolRequestError" || error.status === 400 ? 400 : 502, error.message, a?.license)
      } finally {
        if (!handedOff) releaseBusy()
      }
    } }
  }
  // The IDE's own quota is empty for a personal account, so this reads the
  // points on Comate's website with the cookie the account was signed in
  // with (web.mjs). A read that fails is no sign-in's: the license, which
  // every request spends, is untouched, so nothing is rested here.
  hooks.auth.usage = async (getAuth, provider, call = {}) => {
    const auth = await getAuth()
    if (!discovery.isComate(auth)) return {}
    const cookie = cookieIn(auth)
    if (!cookie) return { windows: [], error: "Comate reports its allowance only on comate.baidu.com: add its web cookie method to see it here." }
    const quota = await quotaOf(cookie, { fetchImpl, signal: call?.signal, ...(options.now !== undefined ? { now: options.now } : {}) })
    const user = str(auth?.metadata?.username)
    return user ? { ...quota, user } : quota
  }
  return hooks
}

async function* timedBytes(body, controller, signal, { firstMs = 300_000, idleMs = 180_000 } = {}, tail) {
  // A usage drain that gives up aborts this body alone: closing the event
  // stream then must not wait on a read the vendor never answers.
  const stop = tail ? AbortSignal.any([signal, tail]) : signal
  const reader = body.getReader()
  let received = false
  try {
    for (;;) {
      stop.throwIfAborted()
      const budget = received ? idleMs : firstMs
      let timer, onAbort
      const stalled = new Promise((_, reject) => {
        onAbort = () => reject(stop.reason ?? new DOMException("Aborted", "AbortError"))
        stop.addEventListener("abort", onAbort, { once: true })
        if (budget > 0) timer = setTimeout(() => {
          const error = new Error(`Comate stream was idle for ${budget}ms; retry the turn`)
          reject(error)
          controller.abort(error)
        }, budget)
      })
      let result
      try { result = await Promise.race([reader.read(), stalled]) }
      finally { clearTimeout(timer); stop.removeEventListener("abort", onAbort) }
      if (result.done) return
      received = true
      yield result.value
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Comate reports token counts in a TOKEN_USAGE event after its terminal
// ANSWER. Read that tail so the meter gets the real numbers, but never hold
// the reply for a vendor that sends none or keeps the connection open.
async function drainUsage(stream, usage, ms = USAGE_DRAIN_MS, cancel) {
  let timer
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms, null) })
  try {
    for (;;) {
      const result = await Promise.race([stream.next(), timeout])
      if (result === null) { cancel?.(); return }
      if (result.done) return
      const content = result.value?.content
      if (content?.type === "TOKEN_USAGE") { usage.upstream(content.detail?.usage); return }
    }
  } finally {
    clearTimeout(timer)
  }
}

function cloudBody(body, spec, nativeCalls, controller, signal, idle, usage, correctContract, chat, restartCorrection, usageDrainMs = USAGE_DRAIN_MS) {
  const encoder = new TextEncoder()
  async function* convert() {
    const requested = value => Number.isSafeInteger(value) && value > 0 ? value : null
    // Counts and fixed enums only. No text, arguments, IDs, markers, tool
    // names, reasoning, credentials or arbitrary upstream fields are retained.
    let executeLimit = DEFAULT_EXECUTE_LIMIT
    const diagnostics = {version:1, execute_attempts:1, max_executes:executeLimit, format_regenerations:0, client_max_tokens:requested(chat.max_tokens), client_max_completion_tokens:requested(chat.max_completion_tokens), client_output_limit_forwarded:false, turns:[]}
    try {
      let format = "", formatRegenerations = 0, preferText = false, lastArgumentAttempt = false, terminalJson = false, missingBlockRecovery = false, restarted = false
      let missingArgumentBatches = 0, emittedAnswerText = false
      for (let correction = 0; ; correction++) {
        const phase = correction === 0 ? "initial" : restarted ? "fresh_task_recovery" : terminalJson ? "terminal_json_recovery" : formatRegenerations ? "format_regeneration" : lastArgumentAttempt ? "argument_retry" : "contract_correction"
        const turn = {phase, events:0, answer_chars:0, answer_bytes:0, reasoning_chars:0, native_calls:0, rejected_calls:0, pending_native_calls:0, native_input_fields:0, native_command_frames:0, missing_argument_calls:0, terminal_answer:false, provider_stop:"not_reported", outcome:"stream_open"}
        diagnostics.turns.push(turn)
        const live = new Map(), completed = [], rejected = [], batch = []
        const nativeStart = nativeCalls.length
        const initialText = correction ? null : new ToolTextParser(spec)
        let hasText = false, results, correctionText = "", formatFeedback = "", nextTerminalJson = false, restart = false
        const tail = new AbortController()
        const stream = events(timedBytes(body, controller, signal, idle, tail.signal))
        for await (const event of stream) {
          turn.events++
          const content = event?.content
          if (!content || typeof content.type !== "string") throw new Error("Unexpected Comate cloud event envelope")
          const detail = content.detail ?? {}
          if (content.type === "QUOTA_EXCEED") {
            const message = detail.userType === "TRIAL_ENTERPRISE"
              ? "Comate enterprise trial quota is exhausted (QUOTA_EXCEED). Contact your organization administrator."
              : "Comate cloud stopped: QUOTA_EXCEED"
            throw Object.assign(new Error(message), { code: COMATE_QUOTA_ERROR })
          }
          if (content.type === "EXCEPTION" || content.type === "TOOL") throw new Error(`Comate cloud stopped: ${content.type}`)
          if (content.type === "TOKEN_USAGE") { usage.upstream(detail.usage); continue }
          const frameType = /^(?:FUNCTION|TOOL)_CALL_(START|PARAMS_APPEND|PARAMS_MERGE|END)$/.exec(content.type)?.[1]
          if (frameType) {
            for (const tool of nativeFrameEntries(detail)) {
              const call = live.get(tool.id) ?? { id: tool.id, name: tool.name, input: Object.create(null) }
              if (tool.name) {
                if (call.name && call.name !== tool.name) throw new Error("Conflicting Comate tool names")
                call.name = tool.name
              }
              const input = tool.input
              const inputObject = record(input) ? input : nativeArgumentObject(input)
              const fieldCount = inputObject ? Object.keys(inputObject).length : input === undefined ? 0 : 1
              turn.native_input_fields += fieldCount
              if (inputObject && Object.entries(inputObject).some(([key, value]) => (key === "command" || key === "cmd") && str(value).trim())) turn.native_command_frames++
              mergeNativeArguments(call, input, frameType)
              live.set(tool.id, call)
              turn.pending_native_calls = live.size
              if (frameType === "END") {
                if (batch.some(previous => previous.id === call.id)) throw new Error("Cloud reused a tool call id")
                const completedCall = completedNativeCall(call)
                batch.push(completedCall)
                turn.native_calls++
                try {
                  const clientCall = clientToolCall(completedCall, spec)
                  nativeCalls.push({ ...completedCall, clientName: spec.byName.get(clientCall.name) ?? clientCall.name, clientInput: clientCall.input })
                  completed.push({ name: clientCall.name, arguments: clientCall.input })
                } catch (error) {
                  if (!(error instanceof UnofferedToolError || error instanceof ToolContractError)) throw error
                  rejected.push({ call: completedCall, error })
                  turn.rejected_calls++
                  if (error.missingArgument === true) turn.missing_argument_calls++
                }
                usage.tool(completedCall)
                live.delete(tool.id)
                turn.pending_native_calls = live.size
                if (completed.length + rejected.length > 64) throw new Error("Too many cloud tool calls")
              }
            }
          }
          if (content.type === "ANSWER") {
            turn.answer_chars += str(detail.delta).length
            turn.answer_bytes += Buffer.byteLength(str(detail.delta), "utf8")
            turn.reasoning_chars += str(detail.reasoningDelta).length
            const stop = providerStop(detail)
            if (stop !== "not_reported") turn.provider_stop = stop
            if (str(detail.reasoningDelta)) { usage.reasoning(detail.reasoningDelta); yield frame({ kind: "thinking-delta", delta: detail.reasoningDelta }) }
            if (str(detail.delta)) {
              usage.text(detail.delta)
              hasText = true
              if (correction) {
                correctionText += detail.delta
                if (correctionText.length > MAX_TOOL_TEXT_CHARS) throw new Error("Correction text is too large")
              } else {
                for (const part of initialText.push(detail.delta)) {
                  emittedAnswerText = true
                  yield frame({ kind: "text-delta", delta: part.text })
                }
              }
            }
            if (detail.end === true) {
              turn.terminal_answer = true
              if (live.size) throw new Error("Comate ended with incomplete tool arguments")
              // TOKEN_USAGE follows the terminal ANSWER, so read the tail
              // before completing this round.
              await drainUsage(stream, usage, usageDrainMs, () => tail.abort())
              if (rejected.length) {
                turn.outcome = "native_contract_rejected"
                const missingArgument = rejected.every(({error}) => error.missingArgument === true)
                if (!spec.parallel && batch.length > 1) throw rejected[0].error
                if (missingArgument) missingArgumentBatches++
                // A format regeneration can fall back to native calls with missing
                // arguments. Count those failures across the request, not only adjacent turns.
                nextTerminalJson = !missingBlockRecovery && correction === DEFAULT_EXECUTE_LIMIT - 1
                  && missingArgument && missingArgumentBatches >= 2
                // A correction can turn a different contract error into a missing-argument
                // error. Base this retry on the calls just rejected, even after a mixed batch.
                lastArgumentAttempt = !missingBlockRecovery && correction === 1 && missingArgument
                if (correction && !lastArgumentAttempt && !nextTerminalJson) throw rejected[0].error
                if (lastArgumentAttempt || nextTerminalJson) {
                  executeLimit = DEFAULT_EXECUTE_LIMIT + MAX_FORMAT_REGENERATIONS
                  diagnostics.max_executes = executeLimit
                }
                // No native call has reached the client. Reject the entire
                // pending batch truthfully before asking for a corrected plan.
                nativeCalls.length = nativeStart
                preferText = missingArgument
                format = correctionFormat(spec, nextTerminalJson)
                if (nextTerminalJson && restartCorrection && !restarted) {
                  // The old task still emits incomplete native calls with tools disabled.
                  // Leave those undispatched calls behind and use the remaining execute
                  // for a text correction with the client transcript in a fresh task.
                  restart = true
                  results = []
                  break
                }
                if (preferText) format += spec.choice === "required" || spec.choice === "named"
                  ? "\nThe previous tool call omitted required arguments. Use the client schema and supply all values needed for the requested operation."
                  : "\nThe previous tool call omitted required arguments. Use the client schema and supply all values needed for the requested operation, or explain what information is missing."
                if (lastArgumentAttempt) {
                  formatFeedback = JSON.stringify({
                    role: "system",
                    content: "Adapter validation feedback: the last call was missing required arguments. No client tool ran. Return one complete client tool block using the exact markers and arguments in the current systemReminder. If you cannot determine the required values, explain the limitation when tool_choice permits. Wait for real client results.",
                  })
                }
                if (nextTerminalJson) {
                  formatFeedback = JSON.stringify({
                    role: "system",
                    content: "Adapter validation feedback: the last call still lacked required arguments. No client tool ran. Continue the existing task with the smallest complete call that makes progress, using the opening marker and complete JSON array specified in systemReminder.",
                  })
                }
                const names = clientToolContract(spec).functions.map(tool => tool.name)
                results = batch.map(call => {
                  const failure = rejected.find(item => item.call.id === call.id)
                  const reason = failure
                    ? `${failure.error.message}. Validation rejected this call before execution; no client tool ran.`
                    : "Batch withheld this call before execution because another call failed validation; no client tool ran."
                  return {
                    id: call.id, name: call.name, params: call.input, success: false,
                    message: `${reason} Available client function names: ${JSON.stringify(names)}. Follow the current systemReminder client contract and complete text-call format; wait for actual client results.`,
                  }
                })
                break
              }
              const hasAnswer = correction ? Boolean(correctionText.trim()) : hasText
              if (!hasAnswer && !completed.length && lastArgumentAttempt && !terminalJson && diagnostics.execute_attempts < executeLimit) {
                // The preceding native attempts were rejected. A terminal reasoning-only
                // reply carries no call or result to send back with the final correction.
                nextTerminalJson = true
                format = correctionFormat(spec, true)
                formatFeedback = JSON.stringify({
                  role: "system",
                  content: "Adapter validation feedback: the previous response ended without an answer or tool call. No client tool ran. Continue the existing task using the smallest complete next call and the opening marker and JSON array in systemReminder. If tool_choice permits and a required value is unavailable, explain what is missing in ordinary text.",
                })
                results = []
                turn.outcome = "empty_answer_recovery"
                break
              }
              if (hasAnswer) {
                let parsed = initialText
                  ? initialText.finish()
                  : parseToolCalls(correctionText, spec, { terminalJson, correctionOnly: true })
                let discardNativeCommentary = false
                const forcedChoice = spec.choice === "required" || spec.choice === "named"
                const source = initialText ? parsed.original ?? "" : correctionText
                if (initialText && forcedChoice && parsed.invalid === REQUIRED_TOOL_BLOCK_MISSING) {
                  const recovered = parseToolCalls(source, spec, { correctionOnly: true })
                  if (!recovered.invalid) {
                    parsed = recovered
                  } else if (recovered.invalid === REQUIRED_TOOL_BLOCK_MISSING && completed.length && plainCommentary(source)) {
                    // A validated native call already satisfies forced choice. Drop its incidental
                    // prose so downstream strict parsing receives the canonical call block.
                    parsed = { ...recovered, calls: [], text: source, content: source, invalid: "" }
                    discardNativeCommentary = true
                  } else if (recovered.invalid === REQUIRED_TOOL_BLOCK_MISSING && !completed.length) {
                    // The first response contained no complete offered call. Ask once on this
                    // existing task, with no replayed user query, contexts, or tool results.
                    missingBlockRecovery = true
                    preferText = true
                    format = correctionFormat(spec)
                    formatFeedback = JSON.stringify({
                      role: "system",
                      content: `Adapter validation feedback: the first response did not contain a complete offered tool call, so no client tool ran. Continue this same task and return one complete client text-call block using the exact name and schema below. ${spec.choice === "named" ? `Call exactly ${JSON.stringify(spec.requiredName)}.` : "Choose one applicable offered client function."} Do not answer with prose, invent an alias or marker, or claim that a client tool ran.`,
                    })
                    results = []
                    turn.outcome = "missing_required_block_recovery"
                    break
                  } else {
                    // Keep schema, name, marker, and envelope conflicts fail closed.
                    parsed = recovered
                  }
                } else if (!initialText && forcedChoice && parsed.invalid === REQUIRED_TOOL_BLOCK_MISSING && completed.length && plainCommentary(source)) {
                  parsed = { ...parsed, calls: [], content: source, invalid: "" }
                  discardNativeCommentary = true
                }
                if (correction || parsed.original) turn.block = blockSummary(parsed.original ?? correctionText, spec)
                if (parsed.invalid) turn.outcome = "invalid_text"
                const invalidMarker = parsed.invalid === INVALID_TOOL_MARKER
                const retryableFormat = initialText
                  ? invalidMarker || parsed.invalid === "the model returned an incomplete tool call block"
                  : retryableCorrectionFormat(parsed.invalid)
                const canRegenerateFormat = retryableFormat
                  && !batch.length && diagnostics.execute_attempts < executeLimit && formatRegenerations < MAX_FORMAT_REGENERATIONS
                  && !missingBlockRecovery
                if (canRegenerateFormat) {
                  // Only a terminal ANSWER with no pending native calls is
                  // eligible. Do not guess missing JSON, replay results, or
                  // fabricate a native ID for rejected text. The entire text
                  // response was withheld; ask for a complete replacement.
                  formatRegenerations++
                  diagnostics.format_regenerations = formatRegenerations
                  nextTerminalJson = lastArgumentAttempt
                  results = []
                  if (nextTerminalJson) {
                    format = correctionFormat(spec, true)
                    formatFeedback = JSON.stringify({
                      role: "system",
                      content: "Adapter validation feedback: the previous output contained an incomplete tool-call block. No client tool ran. Continue the existing task. Regenerate the smallest complete next call with the opening marker and JSON array specified in systemReminder, ending at the final square bracket.",
                    })
                    break
                  }
                  if (!format) format = correctionFormat(spec)
                  if (invalidMarker) {
                    preferText = true
                    format = correctionFormat(spec)
                    formatFeedback = JSON.stringify({
                      role: "system",
                      content: `Adapter validation feedback: the previous output used an invalid request marker and was rejected in full. No client tool ran. Do not copy markers or repeat preceding prose. Continue using the current tool contract and exact markers in systemReminder. ${SMALL_NEXT_CALL} If tool_choice permits and no call is needed or possible, answer normally without markers.`,
                    })
                    break
                  }
                  const issue = parsed.invalid === "the model returned invalid tool call JSON"
                    ? "invalid JSON"
                    : parsed.invalid === "the model returned trailing text after the tool call block"
                      ? "text after the closing marker"
                      : "an incomplete tool-call block"
                  formatFeedback = JSON.stringify({role:"system", content:`Adapter validation feedback: the previous response contained ${issue} and was rejected in full before dispatch. No client tool ran from that response. This is the final formatting attempt for this request. Regenerate a complete response from the beginning using the exact markers and schema in systemReminder. ${SMALL_NEXT_CALL} Do not continue malformed text, replay previous tool results, or claim execution. If no offered tool can express the operation, explain the limitation when tool_choice permits.`})
                  break
                }
                if (parsed.invalid) {
                  const canReturnSafeAutoProse = !initialText && spec.choice === "auto" && !completed.length && !batch.length && parsed.safeContent
                    && (formatRegenerations >= MAX_FORMAT_REGENERATIONS || diagnostics.execute_attempts >= executeLimit)
                  if (canReturnSafeAutoProse) {
                    const prefix = restarted && emittedAnswerText ? "\n\n" : ""
                    yield frame({ kind: "text-delta", delta: prefix + parsed.safeContent })
                    turn.outcome = "completed"
                    yield frame({ type: "task_done", status: "completed" })
                    return
                  }
                  const exhausted = formatRegenerations && retryableCorrectionFormat(parsed.invalid) ? " (format regeneration budget exhausted)" : ""
                  throw new Error(`Invalid ${correction ? "correction " : ""}tool block: ${parsed.invalid}${exhausted}`)
                }
                const actionTodo = actionTodoSchema(spec) && parsed.calls.some(call => call.name === "todo_write")
                if (actionTodo && parsed.calls.length !== 1) {
                  throw new Error("Invalid correction tool block")
                }
                const validated = parsed.calls.map(call => ({name:call.name, arguments:JSON.parse(call.arguments)}))
                if (validated.length && completed.length) {
                  const unmatched = [...completed]
                  for (const textCall of validated) {
                    const index = unmatched.findIndex(nativeCall => nativeCall.name === textCall.name && sameJson(nativeCall.arguments, textCall.arguments))
                    if (index < 0) throw new Error("Conflicting native and text tool calls")
                    unmatched.splice(index, 1)
                  }
                  if (unmatched.length) throw new Error("Conflicting native and text tool calls")
                } else completed.push(...validated)
                const text = initialText ? parsed.text : parsed.content
                const resumesVisibleText = restarted && emittedAnswerText
                // A restarted task may emit a second introduction before the tool call.
                // The first introduction already reached the client, so retain it alone.
                if (text && !discardNativeCommentary && !(resumesVisibleText && completed.length)) {
                  yield frame({ kind: "text-delta", delta: resumesVisibleText ? "\n\n" + text : text })
                }
              }
              if (!hasAnswer && !completed.length) throw new Error("Comate completed without an answer or tool call")
              if (completed.length) yield frame({ kind: "text-delta", delta: spec.startTag + JSON.stringify(completed) + spec.endTag })
              turn.outcome = "completed"
              yield frame({ type: "task_done", status: "completed" })
              return
            }
          }
        }
        if (!results) throw new Error("Comate stream ended before its completion event")
        if (diagnostics.execute_attempts >= executeLimit) throw new Error("Comate correction execute budget exhausted")
        terminalJson = nextTerminalJson
        if (restart) {
          restarted = true
          diagnostics.execute_attempts++
          body = await restartCorrection(format, emittedAnswerText)
          continue
        }
        for (;;) {
          diagnostics.execute_attempts++
          try {
            body = await correctContract(results, format, formatFeedback, preferText)
            break
          } catch (error) {
            signal.throwIfAborted()
            const failure = correctionConnectionFailure(error)
            if (!failure) throw error
            const transport = diagnostics.correction_transport ??= {failure, retries:0}
            transport.failure = failure
            if (transport.retries || diagnostics.execute_attempts >= executeLimit) {
              const reason = failure === "connect_timeout" ? "connection timed out" : "connection refused"
              throw new Error(`Comate could not connect during tool correction (${reason})`)
            }
            // Retry only before an HTTP connection was established. This request
            // contains validation feedback, never a real client tool result.
            await delay(CORRECTION_CONNECT_RETRY_DELAY_MS, undefined, { signal })
            transport.retries++
          }
        }
      }
    } catch (error) {
      const last = diagnostics.turns.at(-1)
      if (last?.outcome === "stream_open") last.outcome = "failed"
      const errorCode = error.code === COMATE_QUOTA_ERROR ? COMATE_QUOTA_ERROR : undefined
      yield frame({ type: "task_failed", errorCode, errorMessage: `${error.message} [comate_diagnostics=${JSON.stringify(diagnostics)}]` })
    }
  }
  const iterator = convert()
  return new ReadableStream({
    async pull(stream) { const next = await iterator.next(); if (next.done) stream.close(); else stream.enqueue(encoder.encode(next.value)) },
    async cancel() { controller.abort(); await iterator.return() },
  }, { highWaterMark: 0 })
}
