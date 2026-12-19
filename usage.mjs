// Comate reports real token counts in a TOKEN_USAGE event, sent after its
// terminal ANSWER. When one arrives these counts are used; the estimates below
// describe the client-visible context and stay as the fallback for a stream
// that reports none. Keep provenance beside the OpenAI-compatible counters.
const METHOD = "unicode-density-v1"
const IMAGE_TOKENS = 1024
const UPSTREAM_SCOPE = "comate-cloud"

function units(text) {
  let count = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    // Four ASCII characters or one BMP non-ASCII character per token;
    // astral characters reserve two tokens. This is not a model tokenizer.
    count += code <= 0x7f ? 1 : code <= 0xffff ? 4 : 8
  }
  return count
}

// A count as Comate sends it: a non-negative safe integer or a numeric
// string. Anything else is unknown and contributes nothing.
function count(value) {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  return Number.isSafeInteger(number) && number >= 0 ? number : null
}

export function createUsageMeter(messages, tools, instructions, images = new Map()) {
  let reported = null
  let estimate = null
  let textUnits = 0, reasoningUnits = 0
  const imageCount = [...images.values()].reduce((sum, list) => sum + list.length, 0)
  function estimated() {
    if (estimate === null) {
      const transcript = messages.map(message => JSON.stringify(message)).join("\n")
      estimate = Math.ceil(units(instructions + "\n\nConversation transcript:\n" + transcript + "\n" + JSON.stringify(tools)) / 4) + imageCount * IMAGE_TOKENS
    }
    return estimate
  }
  return {
    text(value) { textUnits += units(value) },
    reasoning(value) { reasoningUnits += units(value) },
    tool(call) { textUnits += units(JSON.stringify({ name: call.name, arguments: call.input })) },
    // One client request can run several executes (initial, contract
    // correction, format regeneration), and Comate reports TOKEN_USAGE for each
    // one. Report the latest execute's prompt/cached counts as the context
    // snapshot so downstream clients (e.g. Claude Code) do not see doubled
    // context sizes and trigger premature compaction; keep the cumulative
    // billed totals in comate_usage when multiple executes occurred.
    upstream(raw) {
      if (!raw || typeof raw !== "object") return
      const input = count(raw.inputTokens), cached = count(raw.cachedInputTokens), output = count(raw.outputTokens)
      if (input === null && cached === null && output === null) return
      const nextInput = input ?? 0, nextCached = cached ?? 0, nextOutput = output ?? 0
      const prior = reported ?? { executes: 0, billedInput: 0, billedCached: 0, billedOutput: 0, lastInput: 0, lastCached: 0, lastOutput: 0 }
      reported = {
        executes: prior.executes + 1,
        billedInput: prior.billedInput + nextInput,
        billedCached: prior.billedCached + nextCached,
        billedOutput: prior.billedOutput + nextOutput,
        lastInput: nextInput,
        lastCached: nextCached,
        lastOutput: nextOutput,
      }
    },
    source() { return reported ? "upstream" : "estimated" },
    value() {
      if (reported) {
        // inputTokens is the uncached part and cachedInputTokens the cached
        // one; OpenAI's prompt_tokens counts the whole prompt.
        const prompt = reported.lastInput + reported.lastCached
        const completion = reported.billedOutput
        const billedPrompt = reported.billedInput + reported.billedCached
        return {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
          prompt_tokens_details: { cached_tokens: reported.lastCached, cache_write_tokens: 0 },
          comate_usage: {
            source: "upstream",
            scope: UPSTREAM_SCOPE,
            cached_tokens: reported.lastCached,
            ...(reported.executes > 1 ? {
              executes: reported.executes,
              billed_prompt_tokens: billedPrompt,
              billed_cached_tokens: reported.billedCached,
              billed_completion_tokens: reported.billedOutput,
            } : {}),
          },
        }
      }
      const reasoning = Math.ceil(reasoningUnits / 4)
      const completion = Math.ceil(textUnits / 4) + reasoning
      return {
        prompt_tokens: estimated(),
        completion_tokens: completion,
        total_tokens: estimated() + completion,
        completion_tokens_details: { reasoning_tokens: reasoning },
        comate_usage: { source: "estimated", method: METHOD, scope: "client-visible-context", image_tokens: imageCount * IMAGE_TOKENS },
      }
    },
  }
}
