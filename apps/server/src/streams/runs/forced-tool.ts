import { streamCompletion, type ChatMessage, type StreamEvent, type StreamOptions } from "../../inference/provider.ts";
import { RequestRefusedError } from "../../inference/request-refused.ts";

/**
 * One request that has to call the tool `name`, and is sent again without that
 * when the backend will not take it: some know only the words "auto", "none"
 * and "required", an older app on a device refuses the request, and a hosted
 * model may not allow it while it thinks. Being made to update a list is never
 * worth failing the run over, so `onRefused` tells the caller not to ask again.
 *
 * Only a refusal is sent again (`RequestRefusedError`). Whether anything has
 * arrived says nothing: the call is written a fragment at a time, and none of
 * it is an event until all of it is here.
 */
export async function* streamForcingTool(
  model: string,
  messages: ChatMessage[],
  options: StreamOptions,
  name: string,
  onRefused: (reason: string) => void,
): AsyncGenerator<StreamEvent, void, unknown> {
  try {
    yield* streamCompletion(model, messages, { ...options, toolChoice: { name } });
    return;
  } catch (err) {
    if (!(err instanceof RequestRefusedError) || options.signal?.aborted) throw err;
    onRefused(err.message);
  }
  yield* streamCompletion(model, messages, options);
}
