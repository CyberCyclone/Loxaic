/**
 * The decisions about devices as model providers (#371) that need no socket and
 * no database: who may use a device, what of a device's own model list the
 * host believes, and how one of its models looks in the picker.
 *
 * A device's model list is a claim. It comes from a desktop its owner controls,
 * and other users read every string in it once the device is shared, so
 * `sanitizeNodeModels` keeps only the fields the picker shows, each shape- and
 * length-checked, and drops whatever fails rather than trusting it.
 */
import {
  deviceProviderId,
  formatModelRef,
  isThinkingLevel,
  type DesktopView,
  type DeviceView,
  type ModelInfo,
  type ModelThinking,
  type ThinkingLevel,
} from "@loxaic/types";

/** The most models one device may offer; more are dropped, not refused. */
export const MAX_DEVICE_MODELS = 64;
const MAX_ID_LENGTH = 256;
const MAX_LABEL_LENGTH = 128;
const MAX_CONTEXT_TOKENS = 16 * 1024 * 1024;
const MAX_WIRE_LENGTH = 64;
/** The most requests a device may claim to serve at once, for one model or
 * the whole device; a larger claim is read as no claim. */
export const MAX_NODE_SLOTS = 64;

/** A model as a device offers it: the fields of its own listing the host
 * shows, under the device's bare id (`<repo>:<quant>`). */
export interface NodeModel {
  id: string;
  display_name: string;
  quant: string;
  format: string;
  context_tokens: number;
  max_context_tokens: number;
  loaded_context_tokens: number | null;
  context_source: ModelInfo["context_source"];
  loaded: boolean;
  loading: boolean;
  pinned: boolean;
  thinking: ModelThinking | null;
  /** Whether it can be shown an image (the device's `modelSupportsImages`). */
  vision: boolean;
  /** How many requests this model serves at once, as the device says
   * (`deviceModelSlots`). Absent: not told — an older device, or one that
   * cannot say — never 0. */
  slots?: number;
}

/** The parts of a `devices` row these decisions read. */
export interface DeviceAccess {
  userId: string;
  shared: boolean;
  adminDisabled: boolean;
}

/**
 * Whether `userId` may list and use a device's models. The owner always may —
 * unless an admin switched the device off, which stops it for everyone, its
 * owner included: an admin who disables a device is saying this host does not
 * send work there.
 */
export function canUseDevice(device: DeviceAccess, userId: string): boolean {
  if (device.adminDisabled) return false;
  return device.userId === userId || device.shared;
}

/**
 * Whether `userId` may manage a device's own models — download, delete, load,
 * change its settings — through the host. Its owner only, and an admin is no
 * exception: switching a device off is theirs, the files on someone's machine
 * are not.
 */
export function canManageDevice(device: Pick<DeviceAccess, "userId">, userId: string): boolean {
  return device.userId === userId;
}

/**
 * What another user must never be shown from a device: control characters
 * (C0 and C1), format characters (bidi overrides and isolates, zero-widths)
 * the line and paragraph separators, and lone surrogates (\p{Cs} under `u`),
 * which jsonb cannot store. A label is read in the picker and
 * frozen into prompts, where any of these could fake a line or reorder text.
 * Global, for `replace`; never `.test()` it (a `g` regex is stateful).
 */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;
const HAS_UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

/** The first `max` characters of `s`, never splitting a surrogate pair: a lone
 * half is text Postgres's jsonb refuses to store. */
export function capChars(s: string, max: number): string {
  if (s.length <= max) return s;
  return Array.from(s).slice(0, max).join("");
}

/** A display string: unsafe characters stripped, trimmed, capped; null when
 * nothing is left or it is not a string. */
export function cleanLabel(raw: unknown, max = MAX_LABEL_LENGTH): string | null {
  if (typeof raw !== "string") return null;
  const s = capChars(raw.replace(UNSAFE_RE, "").trim(), max).trim();
  return s.length > 0 ? s : null;
}

function cleanId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ID_LENGTH) return null;
  // An id is sent back to the device as the model to run and becomes part of
  // a stored reference: refuse rather than repair anything odd in it.
  return HAS_UNSAFE_RE.test(raw) ? null : raw;
}

/** A slot count a device claims, or null for none or nonsense. */
export function slotCount(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_NODE_SLOTS ? raw : null;
}

function tokenCount(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= MAX_CONTEXT_TOKENS ? raw : null;
}

const CONTEXT_SOURCES = new Set<ModelInfo["context_source"]>(["loaded", "max", "trained", "configured", "default"]);
const DIALECTS = new Set<ModelThinking["dialect"]>(["llama", "openai", "openrouter"]);

/** A device's thinking description, or null. The host builds request fields
 * from `wire` (thinkingFields), so every value is held to a short plain word. */
export function sanitizeThinking(raw: unknown): ModelThinking | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (!Array.isArray(t.levels) || typeof t.toggle !== "boolean") return null;
  if (typeof t.dialect !== "string" || !DIALECTS.has(t.dialect as ModelThinking["dialect"])) return null;
  const levels: ThinkingLevel[] = [];
  for (const level of t.levels) {
    if (!isThinkingLevel(level)) return null;
    if (!levels.includes(level)) levels.push(level);
  }
  if (levels.length === 0) return null;
  const wire: Partial<Record<ThinkingLevel, string>> = {};
  const labels: Partial<Record<ThinkingLevel, string>> = {};
  for (const table of [t.wire, t.labels]) {
    if (table === null || typeof table !== "object" || Array.isArray(table)) continue;
    const into = table === t.wire ? wire : labels;
    for (const [level, word] of Object.entries(table as Record<string, unknown>)) {
      if (!isThinkingLevel(level) || typeof word !== "string") continue;
      // A label only for a level the device offers, and never for None: the
      // picker shows None as "Off" whatever a device calls it, and a label on
      // a level not in `levels` names a row that cannot be picked. Other
      // users read these strings, so a shared device cannot relabel a row
      // into another effort than the level it sits on (e.g. "xhigh" on Off).
      // Wire words are not held to that: the host builds request fields from
      // them, and an offered level's word must survive even where a label may not.
      if (table === t.labels && (level === "None" || !levels.includes(level))) continue;
      if (word.length === 0 || word.length > MAX_WIRE_LENGTH || !/^[A-Za-z0-9_.-]+$/.test(word)) continue;
      into[level] = word;
    }
  }
  // Absent stays absent: an older device offers neither, and an empty object
  // would say the device was asked and had nothing to say.
  const out: ModelThinking = { levels, toggle: t.toggle, dialect: t.dialect as ModelThinking["dialect"], wire };
  if (Object.keys(labels).length > 0) out.labels = labels;
  if (t.takesToggle === true) out.takesToggle = true;
  return out;
}

function sanitizeNodeModel(raw: unknown): NodeModel | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const id = cleanId(m.id);
  if (!id) return null;
  const context = tokenCount(m.context_tokens);
  if (context === null) return null;
  const max = tokenCount(m.max_context_tokens) ?? context;
  const source = typeof m.context_source === "string" && CONTEXT_SOURCES.has(m.context_source as ModelInfo["context_source"])
    ? (m.context_source as ModelInfo["context_source"])
    : "default";
  const slots = slotCount(m.slots);
  return {
    id,
    display_name: cleanLabel(m.display_name) ?? capChars(id, MAX_LABEL_LENGTH),
    quant: cleanLabel(m.quant, 32) ?? "—",
    format: cleanLabel(m.format, 16) ?? "—",
    context_tokens: context,
    max_context_tokens: Math.max(max, context),
    loaded_context_tokens: tokenCount(m.loaded_context_tokens),
    context_source: source,
    loaded: m.loaded === true,
    loading: m.loading === true,
    pinned: m.pinned === true,
    thinking: sanitizeThinking(m.thinking),
    vision: m.vision === true,
    ...(slots !== null ? { slots } : {}),
  };
}

/**
 * What the host keeps of a device's model list: valid entries only, the first
 * of any repeated id, at most `MAX_DEVICE_MODELS`. Null when the list itself
 * is not a list — a protocol error, which the caller treats as such.
 */
export function sanitizeNodeModels(raw: unknown): NodeModel[] | null {
  if (!Array.isArray(raw)) return null;
  const out: NodeModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= MAX_DEVICE_MODELS) break;
    const model = sanitizeNodeModel(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

/** A connected node as the scheduler reads it (`devices/registry.ts` `liveNode`). */
export interface NodeSlots {
  models: Pick<NodeModel, "id" | "slots">[];
  /** The device-wide count an older node sends instead: what it serves at
   * once across all its models, null when it cannot say. */
  slots: number | null;
}

/**
 * How many runs one of a device's models may hold at once, or null when the
 * device does not say. The model's own count first; else the device-wide
 * count, which is all an older node sends (and which such a node only gives
 * when it serves one model, so it is that model's); else null.
 *
 * The scheduler reads null as 1 for admission (`resolveLimits`) and as "no
 * spare slot" for the review lane. Only one model's runs are on a device at a
 * time (`admissible`), so the device-wide count never has to be split.
 */
export function deviceModelSlots(node: NodeSlots | null, modelId: string | null): number | null {
  if (!node) return null;
  const own = modelId === null ? undefined : node.models.find((m) => m.id === modelId)?.slots;
  return own ?? node.slots;
}

/**
 * The highest count a node has told its host, for any one model or the whole
 * device; 1 when it told none (the host's floor). What the node holds its
 * total in flight to (node/service.ts `nodeAdmits`): only one model's runs are
 * on a device at a time, so an honest host never has more.
 */
export function highestSlots(node: NodeSlots): number {
  let high = node.slots ?? 1;
  for (const m of node.models) high = Math.max(high, m.slots ?? 1);
  return high;
}

/** The parts of a device a model's listing entry is stamped with. */
export interface DeviceStamp {
  id: string;
  userId: string;
  instanceId: string;
  name: string;
  slug: string;
  ownerName: string;
}

/**
 * One of a device's models as `GET /v1/models` lists it to `viewerId`.
 *
 * Its reference is `slug::<bare id>` and its provider is the device itself, so
 * the picker groups it under the machine's name. It never carries context
 * stages: those switch a model's load on the host's own router, and a device's
 * router is not the host's to switch (#371, v1). Owner-only facts (the
 * machine's `instanceId`) reach only the owner, and the owner's name only
 * everyone else — the owner knows whose device it is.
 */
export function stampDeviceModel(model: NodeModel, device: DeviceStamp, viewerId: string, online: boolean): ModelInfo {
  const mine = device.userId === viewerId;
  const info: ModelInfo = {
    id: formatModelRef(device.slug, model.id),
    display_name: model.display_name,
    quant: model.quant,
    format: model.format,
    context_tokens: model.context_tokens,
    max_context_tokens: model.max_context_tokens,
    loaded_context_tokens: model.loaded_context_tokens,
    context_source: model.context_source,
    location: "device",
    host_id: device.id,
    host_name: device.name,
    price: 0,
    loaded: online && model.loaded,
    provider_id: deviceProviderId(device.id),
    provider_name: device.name,
    upstream_id: model.id,
    device_id: device.id,
  };
  if (online && model.loading) info.loading = true;
  if (model.pinned) info.pinned = true;
  if (model.thinking) info.thinking = model.thinking;
  if (mine) info.device_instance_id = device.instanceId;
  else info.device_owner_name = device.ownerName;
  if (!online) info.offline = true;
  return info;
}

/** The parts of a `devices` row a `DeviceView` is built from. */
export interface DeviceRowLike extends DeviceAccess {
  id: string;
  instanceId: string;
  name: string;
  platform: string;
  slug: string;
  lastSeenAt: Date | null;
}

/** A device as its owner or an admin sees it in a list. */
export function toDeviceView(
  row: DeviceRowLike,
  ownerName: string,
  viewerId: string,
  live: { online: boolean; modelCount: number },
): DeviceView {
  const mine = row.userId === viewerId;
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    slug: row.slug,
    owner_id: row.userId,
    owner_name: ownerName,
    mine,
    shared: row.shared,
    admin_disabled: row.adminDisabled,
    online: live.online,
    last_seen_at: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    model_count: live.modelCount,
    ...(mine ? { instance_id: row.instanceId } : {}),
  };
}

/** A connected desktop as its executor describes it (#371). */
interface DesktopLike {
  executorId: string;
  name: string;
  platform: string;
  node: { available: boolean; enabled: boolean } | null;
}

/**
 * The owner's desktops that can take the remote "Run models on this device":
 * connected, and saying the switch works for this server (a client of this
 * very host). One that has not said, or is pointed elsewhere, is left out.
 */
export function toDesktopViews(executors: DesktopLike[]): DesktopView[] {
  return executors
    .filter((e) => e.node?.available === true)
    .map((e) => ({ id: e.executorId, name: e.name, platform: e.platform, run_models: e.node?.enabled === true }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
