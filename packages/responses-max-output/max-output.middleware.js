// Give a Responses request that names no max_output_tokens one, for the
// vendors whose Responses API falls back to a small default when the field
// is absent.
//
// friday (chat.sankuai.com's agentic/v1) is the case this was written for:
// with no max_output_tokens, glm-5.2, glm-5.3, glm-5.3-flash, kimi-k2.6,
// kimi-k3, kimi-k2.7-code-highspeed and gemini-3.6-flash all stop at 1024
// tokens with incomplete_details.reason "max_output_tokens", while the same
// model asked for 4096 answers past 2800. magpie forwards a Responses
// request that names no limit as it is — only Anthropic's Messages API gets
// a filled default — so the vendor's own fallback is what applies.
//
// The hook is onProvider, not onRequest: the provider is known there, and
// every try starts again from the body onRequest left, so a group whose
// members have sane defaults keeps their own bodies.

var DEFAULT_PROVIDERS = ["friday"]
var DEFAULT_LIMIT = 8192

function positive(v) {
  if (typeof v !== "number" || v !== v || v === Infinity || v === -Infinity || v <= 0) return 0
  return Math.floor(v)
}

function configuredLimit(options, providerID, model) {
  options = options || {}
  var limits = options.limits
  if (limits && typeof limits === "object") {
    var full = model ? providerID + "/" + model : ""
    var n = full ? positive(limits[full]) : 0
    if (!n && model) n = positive(limits[model])
    if (n) return n
  }
  return positive(options.maxOutputTokens) || positive(options.max_output_tokens) || DEFAULT_LIMIT
}

function appliesTo(options, providerID) {
  options = options || {}
  var ids = options.providers
  if (ids === undefined || ids === null) ids = DEFAULT_PROVIDERS
  if (!Array.isArray(ids)) return false
  return ids.indexOf(providerID) >= 0
}

// onProvider is given each request as it is about to go to one provider,
// with ctx.provider.id and ctx.provider.model naming where. It fills only a
// limit that is absent or not positive: a client's own max_output_tokens is
// left as it is, however small.
export function onProvider(body, ctx) {
  if (!body || typeof body !== "object") return
  if (!ctx || ctx.protocol !== "responses") return
  var provider = ctx.provider || {}
  var id = typeof provider.id === "string" ? provider.id : ""
  if (!id || !appliesTo(ctx.options, id)) return
  var asked = body.max_output_tokens
  if (typeof asked === "number" && asked > 0) return
  var model = typeof provider.model === "string" ? provider.model : ""
  body.max_output_tokens = configuredLimit(ctx.options, id, model)
  return body
}
