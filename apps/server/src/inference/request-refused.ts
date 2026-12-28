/**
 * A backend that answered a request by refusing it, before reading its prompt:
 * the request itself is what it will not take. Told apart from every other
 * failure because it may be sent again in another form (forced-tool.ts), and
 * nothing else may: a dropped connection or a busy server would be asked to
 * read, and a hosted one to bill, the same prompt twice.
 */
export class RequestRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestRefusedError";
  }
}

/** Whether an error response is one. By status, or by naming the field: with no
 * template llama.cpp answers a `tool_choice` with a 500, and OpenRouter has a
 * 404 for a model none of whose providers takes it. */
export function isRefusal(status: number, message: string): boolean {
  return status === 400 || status === 422 || /\btool_choice\b/i.test(message);
}
