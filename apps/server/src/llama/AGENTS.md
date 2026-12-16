# apps/server/src/llama

The managed llama.cpp router: runtime install, preset file, HF downloads, GGUF parsing, fit, eviction, context stages, MTP, load failures. Fake router and env seams: `apps/server/test-fixtures/AGENTS.md`.

## Names and scope

- The UI says "Host models"; code keeps `local` (tables, routes, testIDs, error codes). Do not rename.
- `local_models` is keyed `(host_id, id)`; scope every query to `LOXAIC_INSTANCE_ID` (`""` when unset).
- `LLAMA_MODE`: `managed` (default), `attach` (sidecar at `LLAMA_ROUTER_URL`; models volume must be mounted at the same path, the preset names files absolutely), `off`.
- A bare ref is usable only for a `ready` + enabled row. Tests insert one via `__tests__/servable-model.ts`; never loosen the rule.
- Every name sent to the router goes through `routerModelName` (":" to "@"); read `/models` back with `modelIdFromRouterName`. The router rewrites ":" names.

## The preset file (admin input to process arguments)

- **The preset is the only place admin input becomes process arguments, and one unknown key stops the router from booting**. `load-settings.ts` is a typed, range-checked whitelist, re-validated at render; an invalid row falls back to defaults.
- `mlock`/`no-mmap` are not preset keys (`load-mode` is); `kv-offload` is a bool. Confirm new keys against a real router.

## Router process and logs

- Start the router with a random `LLAMA_API_KEY` in a from-scratch env (never argv), bound to loopback; the key rides as the built-in provider's `apiKey`.
- Start it with `--models-max 0` (also `infra/docker/llama-router.sh`): Loxaic unloads, not llama.cpp.
- `router-log.ts`: synchronous whole-line appends; file 0600 and `logs/` 0700 regardless of umask; open with `O_NOFOLLOW`; one rotation at 10 MB, and if rotation fails keep appending without retrying per write.
- `log-verbosity = 4` is written only in managed mode for the bundled build (`verifiedLogs`), the one checked to log no prompts. `carriesPrompt` drops prompt-carrying lines before anything keeps them.

## Hardware and fit

- Never pick the CPU automatically: `auto` resolves to Metal/CUDA/Vulkan or `needs-gpu`; a GPU build whose `--list-devices` finds no GPU is an error. CPU needs `cpuAcknowledged`.
- Fit labels are server-side only (`fit.ts`); `unknown` is never "will fit".
- Weight bytes come only from `weight-report.ts`, which asks the running build's `llama-fit-params`; never decide in Loxaic which tensors stay off the GPU. Until measured, the file size stands in and the fit says `weightsBasis: "estimate"`.
- Measure a quant not downloaded from a sparse stub (real header, grown to the real size), only after `sparseFilesWork()`; remove it after. Key results by `repo@revision:quant` and `fitToolContext()`; never show one context's result in another.
- A blank context length gets `fit-ctx = FIT_CTX_FLOOR` (`presetLines`) only for a build whose `--help` lists it, and only where `--fit` sizes the model (`fitSizes`); `defaultFitCtx` judges it the same way (the floor per sequence, never past the trained length; the trained length where `--fit` gives up). Keep the two in step.
- `ctxSize`, a stage's included, is per conversation. Windows, YaRN factors and stage order use it as it is; `ctx-size`, memory and `load_tokens` go through `loadContext` (× `kvSequences`), never the raw setting.
- Every consumer of "what this model loads with" (preset, `footprintBytes`, `fitFor`, listing window) goes through `settingsForStage`/`effectiveSettings`, never `loadSettings`.

## Pinning

- Only enabled models pin; disabling unpins; unpinning unloads nothing (`routes/admin-local-models.ts`).

## Loads under the room lock (`room.ts`)

- Wait for a load Loxaic asked for with `loadAndWait`/`waitForLoad`, never `waitForModelStatus(…, "loaded")`: the lock is held until the wait ends, and a load the router stopped, disabled or restarted never reads `loaded`.
- Cancel a load from outside the lock (`requestUnload` aborts its controller); one queued behind the lock is let go at once. Never cancel or unload one a request is waiting on (`inFlight`, `unloadCancelledLoad`).
- b12930 lists a load it killed as `failed`: tell the two apart by its own line (`killedWhileLoading`), never by the flag.

## Device loss and load failures

- Blame MTP only when the load actually drafted. Never refuse MTP ahead of time, nor for concurrency; explain failures instead (`load-failure.ts`).
- `gpu-job-limit.ts`: what a single `lockup_timeout` value covers comes from `modinfo -p amdgpu` (`parseModinfo`); with no answer it is unknown. The server decides `short`; report only for managed Vulkan. Device-loss chat text names neither GPU nor limit (viewers see it).

## Downloads and GGUF (untrusted input)

- Verify HF's LFS sha256 before the rename, unconditionally; a GGUF with no oid is not offered (`groupQuants`) and refused again in `run()`.
- Paths carry the revision (`<repo>/<sha12>/<file>`); a size mismatch on an adopted file re-downloads. Rows sharing a file serialise on `inflightTargets`. A 200 to a `Range` request restarts from zero; cut off a transfer past its declared size in the stream.
- Move file bytes only through `hf-transfer.ts` (core `http`/`https`, never `fetch`). Send the HF token only to `hfEndpoint()`'s origin, never to the CDN it redirects to; follow a plain-http hop only when the endpoint itself is http.
- A parallel transfer writes `<part>.ranges` before any byte lands past the prefix, moves a range's `pos` only after its write completes, and syncs the `.part` before each later save of the record. Only a missing ranges file (ENOENT) makes a `.part` a prefix; an unreadable one starts over. Wherever a `.part` is removed, call `removeRecord()` too.
- Retry a range only on errors `transient()` names, counting only tries in a row that bring no bytes; a wrong or oversized answer, a 4xx and an abort fail the whole transfer at once.
- Read HF bodies with `hfFetchText` (capped, deadline covers the body), never `res.text()`.
- `gguf.ts` runs on the event loop: skip tokenizer arrays (`skipStrings`), bound every count and skip by `MAX_ARRAY` and file size, and read every key to the end of the key section (key order is not fixed).
- Read `HF_ENDPOINT`, `LLAMA_RELEASES_URL`, `LLAMA_RELEASES_FRESH_MS`, `LLAMA_DOWNLOAD_STALL_MS`, `LLAMA_DOWNLOAD_CONNECTIONS`, `LLAMA_DOWNLOAD_MIN_RANGE_BYTES` at call time.
- `backfillHeaderFacts` never re-reads a stored fact (null included), except `thinking` stamped with a `meta.thinkingVersion` older than `THINKING_PARSE_VERSION` (`staleThinking`): bump that constant whenever `thinkingFromTemplate` changes what it offers or labels, and the boot re-reads the files. A fix to `gguf.ts`/`shape.ts` parsing still needs a migration that clears the affected `meta` fact.

## MTP heads

- Refuse `shared-` heads (`isSharedMtpHead`) when listing, at queue time, and again from the downloaded header.
- A head's tensors are `blk.N.nextn.*` or, in a drafter model, top-level `nextn.*` (`NEXTN_TENSOR`); a head fits a model of its architecture or that model's drafter in `DRAFTER_ARCH`, which lists only pairings the pinned build knows (`headFitsModel`).
- Price a drafter head from its own shape (`MtpHead.drafterShape`), never as more layers of the model's.
- Look for a split model's own head in every part (`modelHead`): its keys are in the first part, its tensors usually in the last.

## Context stages

- Non-admin cooldown `CONTEXT_STAGE_COOLDOWN_MS`; admins, `whenFull` and new-conversation step-downs are exempt (`checkStageRequest`). Only the same person's request replaces a pending switch; Cancel: starter, admin, or the conversation's editor (`pendingSwitch`).

## Saved KV caches (`slot-cache.ts`, `slot-store.ts`)

- `slot-save-path` is Loxaic's (`slotSaveDir()`, managed mode only): keep it in `RESERVED`. The directory is chmod 0700 and every file 0600 after llama.cpp writes it.
- Save only before an unload whose `cacheIdentity` is unchanged; a new key is identity unless added to `CACHE_NEUTRAL_KEYS`. Never save on a crash or device loss, never restore across an identity change.
- Warm a slot (`warmer`, history ending in the reply) before saving it: hybrid models cannot reuse a restored slot the next turn does not extend exactly.
- Restore lazily, in the conversation's own turn (`StreamOptions.conversationId`), into an empty slot; use an entry once. Keep only counts from `/slots`; its prompt text is read to tell slots apart and dropped.
- Warm with `id_slot` and save that slot only if its size is the warm-up's; never pick "the slot that ran last". Every save pass has a deadline and the caller's signal; after it, check again that the model is idle before unloading or reloading it.
- Every manifest read-modify-write runs under `withModel`. A deleted conversation's files go in `conversations/delete.ts`, not at the next sweep.

## Runtime versions (`runtime.ts`, `releases.ts`)

- Every source installs through `installSource`. Never install an official build without GitHub's asset `digest` (`releaseBuild` refuses). Hold a custom build to the admin's SHA-256 when given; always record what it hashed to.
- Custom builds: https at every hop, enforced on stored rows too (`coerceCustomBuild` + `allowedBuildUrl`, and `fetchArchive` checks the first URL). Loopback http only under test-only `LOXAIC_TEST_HTTP_BUILDS=1`. `LLAMA_CUSTOM_RUNTIMES=off` disables them.
- Never return a custom build's URL to clients (host only; failures by error code).
- `assertContained` walks unpacked archives before running anything; judge symlinks by `linkDestination` (realpath, component by component), never by joining text. Run `tar` with `--no-same-owner --no-same-permissions`.
- Remove then write the install marker with `flag: "wx"`. `installedAt` trusts the directory: marker fields must match it and `bin` must resolve inside.
- `watchDisk` keeps 2 GB free: refuse up front, abort the download or kill `tar` at the margin.
- Match asset names only in `runtime-assets.ts`. Moving the pin: diff `common/arg.cpp`, `common/preset.*`, `tools/server/`; boot with every whitelisted key; recheck verbosity 4 logs no prompts.
- Every writer of the `localModels` settings row (`changeHostRuntime`, `updateLocalModelsSettings`) re-reads it first; drop a host's `runtimeByHost` entry once back on defaults.

## Extra options (`extra-options.ts`)

- Check keys against the running build's `--help` (`refreshOptions`). No option list: nothing can be set (409), except clearing or resending stored rows.
- `parseHelp` is one linear pass, no backtracking regex: help text is untrusted.
- `reservedReason` refuses, by any alias: every key Loxaic writes, router wiring, anything that downloads, serves or writes files, `log-*`/`verbose`, print-and-exit options, `chat-template*`, `lookup-cache-dynamic`. Never strip `no-` to find a reserved name.
