// The failure vocabulary the tools and their hints share. The codes are the
// ones the plugin's messages already name (AUTH_EXPIRED, REVISION_CONFLICT,
// TIMEOUT …), so a caller reads one kind of failure whatever layer raised it.
export class OverleafError extends Error {
  constructor(code, message, { retryable = false, details } = {}) {
    super(message)
    this.name = "OverleafError"
    this.code = code
    this.retryable = retryable
    this.details = details
  }
}

export const authExpired = (why = "") =>
  new OverleafError(
    "AUTH_EXPIRED",
    why ? `Overleaf 说这份会话无效（${why}）。` : "Overleaf 说这份会话无效。",
    { retryable: false },
  )

// A read that failed for a passing reason is safe to repeat, and these are the
// reasons: a timeout, a dropped socket, a 5xx, a rate limit.
export const retryable = (code, message, details) => new OverleafError(code, message, { retryable: true, details })
