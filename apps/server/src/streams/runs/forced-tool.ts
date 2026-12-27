import { ContextOverflowError } from "../../inference/context-overflow.ts";
import { streamCompletion, type ChatMessage, type StreamEvent, type StreamOptions } from "../../inference/provider.ts";

/**
 * One request that has to call the tool `name`, and is sent again without that
 * when the backend will not take it: some know only the words "auto", "none"
 * and "required", an older app on a device refuses the request, and a hosted
 * model may not allow it while it thinks. Being made to update a list is never
 * worth failing the run over, so `onRefused` tells the caller not to ask again.
 *
 * Only a request that had not begun is sent again. Once the prompt is being
 * read the choice was accepted, and a failure is the request's own.
 */
export async function* streamForcingTool(
  model: string,
  messages: ChatMessage[],
  options: StreamOptions,
  name: string,
  onRefused: (reason: string) => void,
): AsyncGenerator<StreamEvent, void, unknown> {
  let began = false;
  try {
    for await (const event of streamCompletion(model, messages, { ...options, toolChoice: { name } })) {
      // A saved cache is restored before the request is sent.
      if (event.type !== "cache") began = true;
      yield event;
    }
    return;
  } catch (err) {
    if (began || options.signal?.aborted || err instanceof ContextOverflowError) throw err;
    onRefused((err as Error).message);
  }
  yield* streamCompletion(model, messages, options);
}
