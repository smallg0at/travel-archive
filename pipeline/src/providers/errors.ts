/**
 * Error classification shared by the OpenAI-compatible provider and the jobs
 * that call it.
 *
 * A caption batch can fail in two very different ways:
 *  - one request is malformed or carries an image the endpoint rejects
 *    (400/413/422), which is worth retrying image by image;
 *  - the endpoint itself is unusable (wrong key, no model loaded, server down,
 *    rate limited), where retrying every image only multiplies the failure.
 *
 * Keeping the status and body on the error is what lets callers tell those
 * apart instead of parsing a formatted message.
 */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly body: string;
  /** True when every subsequent request would fail the same way. */
  readonly systemic: boolean;

  constructor(label: string, status: number, body: string) {
    super(`${label} ${status}: ${body.slice(0, 300)}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.body = body;
    this.systemic = isSystemicStatus(status, body);
  }
}

/** Unsloth Desktop's "nothing is resident" rejection, which a load can fix. */
export function isModelNotLoadedBody(body: string): boolean {
  return /no model loaded|model[_ ]not[_ ]loaded/i.test(body);
}

/**
 * A 4xx whose body blames the requested structured-output mode itself.
 *
 * That is not one awkward batch: every single-photo retry would send the same
 * `response_format` and fail the same way. Classifying it as systemic keeps
 * the batch fallback from degrading into N identical rejected calls (and
 * reporting the photos as skipped rather than failed).
 */
function isResponseFormatRejection(body: string): boolean {
  return /response_format|json_schema|json_object|structured[ -]?outputs?|unsupported.{0,40}(?:response[_ ]?format|schema)/i.test(body);
}

function isSystemicStatus(status: number, body: string): boolean {
  if (isModelNotLoadedBody(body)) return true;
  // These three are the request-level rejections a batch can provoke (too
  // many images, one image rejected, a payload too large) while single photos
  // still succeed.
  if (status === 400 || status === 413 || status === 422) return isResponseFormatRejection(body);
  return true;
}

/**
 * Whether an error describes a provider-wide failure rather than one photo.
 *
 * Network failures (`fetch failed`, refused connections, timeouts) surface as
 * TypeError or plain Error from fetch after the provider's own retry budget;
 * they are systemic. Parse errors and arbitrary thrown Errors from tests are
 * not, unless they clearly name one of those network conditions.
 */
export function isSystemicProviderError(error: unknown): boolean {
  if (error instanceof ProviderHttpError) return error.systemic;
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError") return false;
  if (error instanceof SyntaxError) return false;
  const text = error instanceof Error ? `${name}: ${error.message}` : String(error);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|UND_ERR_|timed? ?out/i.test(text);
}
