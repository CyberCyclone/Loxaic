import { describe, expect, it } from "vitest";
import { parseModelRef } from "@loxaic/types";
import {
  canManageDevice,
  canUseDevice,
  cleanLabel,
  deviceModelSlots,
  highestSlots,
  MAX_DEVICE_MODELS,
  MAX_NODE_SLOTS,
  sanitizeNodeModels,
  sanitizeThinking,
  stampDeviceModel,
  toDesktopViews,
  toDeviceView,
  type DeviceStamp,
  type NodeModel,
} from "../policy.ts";

const OWNER = "user-owner";
const OTHER = "user-other";

describe("canUseDevice", () => {
  const cases: [string, { shared: boolean; adminDisabled: boolean }, string, boolean][] = [
    ["owner, private", { shared: false, adminDisabled: false }, OWNER, true],
    ["other user, private", { shared: false, adminDisabled: false }, OTHER, false],
    ["other user, shared", { shared: true, adminDisabled: false }, OTHER, true],
    ["owner, shared", { shared: true, adminDisabled: false }, OWNER, true],
    // An admin's switch stops the device for everyone, its owner included.
    ["owner, disabled", { shared: false, adminDisabled: true }, OWNER, false],
    ["other user, shared but disabled", { shared: true, adminDisabled: true }, OTHER, false],
  ];
  for (const [name, flags, viewer, expected] of cases) {
    it(name, () => {
      expect(canUseDevice({ userId: OWNER, ...flags }, viewer)).toBe(expected);
    });
  }
});

describe("canManageDevice", () => {
  it("is its owner's alone, shared or not — an admin is no exception", () => {
    expect(canManageDevice({ userId: OWNER }, OWNER)).toBe(true);
    expect(canManageDevice({ userId: OWNER }, OTHER)).toBe(false);
  });
});

const validModel = {
  id: "unsloth/Qwen3-8B-GGUF:Q4_K_M",
  display_name: "Qwen3 8B",
  quant: "Q4_K_M",
  format: "gguf",
  context_tokens: 32_768,
  max_context_tokens: 131_072,
  loaded_context_tokens: null,
  context_source: "max",
  loaded: true,
  loading: false,
  pinned: false,
  thinking: { levels: ["None", "Medium"], toggle: true, dialect: "llama", wire: { Medium: "true" } },
  vision: false,
};

describe("sanitizeNodeModels", () => {
  it("keeps a valid model as it was offered", () => {
    expect(sanitizeNodeModels([validModel])).toEqual([validModel]);
  });

  it("refuses anything that is not a list", () => {
    expect(sanitizeNodeModels({ 0: validModel })).toBeNull();
    expect(sanitizeNodeModels(null)).toBeNull();
    expect(sanitizeNodeModels("[]")).toBeNull();
  });

  it("drops entries without a usable id or context size, keeping the rest", () => {
    const out = sanitizeNodeModels([
      { ...validModel, id: "" },
      { ...validModel, id: 42 },
      { ...validModel, id: "a\nb" },
      { ...validModel, id: "x".repeat(257) },
      { ...validModel, context_tokens: 0 },
      { ...validModel, context_tokens: 1.5 },
      { ...validModel, context_tokens: 1e12 },
      null,
      "model",
      validModel,
    ]);
    expect(out?.map((m) => m.id)).toEqual([validModel.id]);
  });

  it("keeps a model's own slot count, and leaves it absent rather than 0 when it is not one", () => {
    expect(sanitizeNodeModels([{ ...validModel, slots: 2 }])?.[0].slots).toBe(2);
    expect(sanitizeNodeModels([{ ...validModel, slots: MAX_NODE_SLOTS }])?.[0].slots).toBe(MAX_NODE_SLOTS);
    for (const slots of [0, -1, 1.5, MAX_NODE_SLOTS + 1, "2", null, Number.NaN]) {
      const [m] = sanitizeNodeModels([{ ...validModel, slots }]) ?? [];
      expect(m.id).toBe(validModel.id);
      expect(m).not.toHaveProperty("slots");
    }
    // An older device sends none: the entry is as it always was.
    expect(sanitizeNodeModels([validModel])?.[0]).not.toHaveProperty("slots");
  });

  it("keeps the first of a repeated id", () => {
    const out = sanitizeNodeModels([validModel, { ...validModel, display_name: "Second" }]);
    expect(out).toHaveLength(1);
    expect(out?.[0].display_name).toBe("Qwen3 8B");
  });

  it("caps the list", () => {
    const many = Array.from({ length: MAX_DEVICE_MODELS + 10 }, (_, i) => ({ ...validModel, id: `m${String(i)}` }));
    expect(sanitizeNodeModels(many)).toHaveLength(MAX_DEVICE_MODELS);
  });

  it("cleans labels other users will read, and fills what is missing", () => {
    const [m] = sanitizeNodeModels([
      {
        id: "repo:Q8_0",
        display_name: `  Evil\u0007\nName${"!".repeat(300)}`,
        quant: 7,
        context_tokens: 4096,
        max_context_tokens: 1024,
        context_source: "made-up",
        loaded: "yes",
        thinking: "lots",
      },
    ]) ?? [];
    expect(m.display_name.startsWith("EvilName")).toBe(true);
    expect(m.display_name.length).toBe(128);
    expect(m.quant).toBe("—");
    expect(m.format).toBe("—");
    // Never smaller than the window in force.
    expect(m.max_context_tokens).toBe(4096);
    expect(m.context_source).toBe("default");
    expect(m.loaded).toBe(false);
    expect(m.thinking).toBeNull();
    expect(m.vision).toBe(false);
  });
});

describe("deviceModelSlots", () => {
  const node = { models: [{ id: "a", slots: 2 }, { id: "b" }], slots: null };

  it("is the model's own count", () => {
    expect(deviceModelSlots(node, "a")).toBe(2);
    // Its own count wins over the device-wide one.
    expect(deviceModelSlots({ ...node, slots: 5 }, "a")).toBe(2);
  });

  it("falls back to the device-wide count an older node sends, for a model with none of its own", () => {
    expect(deviceModelSlots({ ...node, slots: 3 }, "b")).toBe(3);
    expect(deviceModelSlots({ models: [{ id: "a" }], slots: 4 }, "a")).toBe(4);
    expect(deviceModelSlots({ ...node, slots: 3 }, null)).toBe(3);
    expect(deviceModelSlots({ ...node, slots: 3 }, "not-listed")).toBe(3);
  });

  it("is null, never 0, when nothing says: offline, or no count at all", () => {
    expect(deviceModelSlots(null, "a")).toBeNull();
    expect(deviceModelSlots(node, "b")).toBeNull();
    expect(deviceModelSlots(node, null)).toBeNull();
  });
});

describe("highestSlots", () => {
  it("is the highest count told, for one model or the whole device", () => {
    expect(highestSlots({ models: [{ id: "a", slots: 2 }, { id: "b", slots: 4 }], slots: null })).toBe(4);
    expect(highestSlots({ models: [{ id: "a", slots: 2 }], slots: 3 })).toBe(3);
  });

  it("is the host's floor of one when nothing was told", () => {
    expect(highestSlots({ models: [{ id: "a" }, { id: "b" }], slots: null })).toBe(1);
    expect(highestSlots({ models: [], slots: null })).toBe(1);
  });
});

describe("sanitizeThinking", () => {
  it("drops levels it does not know, and refuses an empty set", () => {
    expect(sanitizeThinking({ levels: ["Turbo"], toggle: false, dialect: "llama", wire: {} })).toBeNull();
    expect(sanitizeThinking({ levels: [], toggle: false, dialect: "llama", wire: {} })).toBeNull();
  });

  it("refuses an unknown dialect", () => {
    expect(sanitizeThinking({ levels: ["Low"], toggle: false, dialect: "anthropic", wire: {} })).toBeNull();
  });

  it("keeps only plain wire words, which become request fields", () => {
    const t = sanitizeThinking({
      levels: ["Low", "High", "Low"],
      toggle: false,
      dialect: "openai",
      wire: { Low: "low", High: "high\"; drop", Medium: "medium", Bogus: "x" },
    });
    expect(t).toEqual({ levels: ["Low", "High"], toggle: false, dialect: "openai", wire: { Low: "low", Medium: "medium" } });
  });

  it("keeps the model's own labels, and takesToggle, and drops an empty one", () => {
    const t = sanitizeThinking({
      levels: ["None", "Low", "High", "Xhigh"],
      toggle: false,
      dialect: "llama",
      wire: { None: "off", Low: "low", High: "high", Xhigh: "xhigh" },
      labels: { Low: "low", High: "high", Xhigh: "xhigh" },
      takesToggle: true,
    });
    expect(t).toEqual({
      levels: ["None", "Low", "High", "Xhigh"],
      toggle: false,
      dialect: "llama",
      wire: { None: "off", Low: "low", High: "high", Xhigh: "xhigh" },
      labels: { Low: "low", High: "high", Xhigh: "xhigh" },
      takesToggle: true,
    });
    // An older device offers neither: absent stays absent.
    const plain = sanitizeThinking({ levels: ["Low"], toggle: false, dialect: "openai", wire: { Low: "low" } });
    expect(plain).toEqual({ levels: ["Low"], toggle: false, dialect: "openai", wire: { Low: "low" } });
    expect(plain?.labels).toBeUndefined();
  });

  it("keeps a label only for a level the device offers, never for None", () => {
    // A shared device's labels are read by its other users: labelling the Off
    // row "xhigh" (or a level the device does not even offer) would show a
    // row that is not what it is. The host's own parse never labels None.
    const t = sanitizeThinking({
      levels: ["None", "Low", "High"],
      toggle: false,
      dialect: "llama",
      wire: { None: "off", Low: "low", High: "high" },
      labels: { None: "xhigh", Low: "low", High: "high", Medium: "medium" },
    });
    expect(t?.labels).toEqual({ Low: "low", High: "high" });
  });
});

describe("cleanLabel", () => {
  it("strips control characters and refuses what is left empty", () => {
    expect(cleanLabel(" \u0000My Mac\u001b ")).toBe("My Mac");
    expect(cleanLabel("\n\t")).toBeNull();
    expect(cleanLabel(5)).toBeNull();
  });

  it("strips what could fake a line or reorder text for another reader", () => {
    // C1 controls, line and paragraph separators, bidi overrides and isolates,
    // zero-width characters.
    expect(cleanLabel("Qwen\u0085\u2028SYSTEM\u2029: x")).toBe("QwenSYSTEM: x");
    expect(cleanLabel("\u202eevil\u202c \u2066a\u2069\u200b\u200d\ufeff")).toBe("evil a");
  });

  it("caps on characters, never leaving half a surrogate pair", () => {
    const label = cleanLabel(`${"x".repeat(127)}\u{1F600}`, 128);
    expect(label).toBe(`${"x".repeat(127)}\u{1F600}`);
    expect(cleanLabel(`${"x".repeat(128)}\u{1F600}`, 128)).toBe("x".repeat(128));
    expect(cleanLabel(`${"x".repeat(127)}\u{1F600}\u{1F600}`, 128)).toBe(`${"x".repeat(127)}\u{1F600}`);
    // A lone half sent on purpose is stripped.
    expect(cleanLabel("a\ud83d")).toBe("a");
  });
});

describe("a device's model ids", () => {
  it("refuses an id with a format character or a lone surrogate rather than repairing it", () => {
    const models = sanitizeNodeModels([
      { ...validModel, id: "a/b\u202e:Q4" },
      { ...validModel, id: "a/b\u2028:Q4" },
      { ...validModel, id: "a/b\ud83d:Q4" },
      { ...validModel, id: "a/b:Q4\u{1F600}" },
    ]);
    expect(models?.map((m) => m.id)).toEqual(["a/b:Q4\u{1F600}"]);
  });

  it("falls back to the id as the label without splitting a pair", () => {
    const id = `${"r".repeat(127)}\u{1F600}x`;
    const [m] = sanitizeNodeModels([{ ...validModel, id, display_name: "\u200b" }]) ?? [];
    expect(m.display_name).toBe(`${"r".repeat(127)}\u{1F600}`);
  });
});

const device: DeviceStamp = {
  id: "11111111-1111-1111-1111-111111111111",
  userId: OWNER,
  instanceId: "instance-abc",
  name: "Casey's MacBook",
  slug: "caseys-macbook",
  ownerName: "Casey",
};
const model: NodeModel = (sanitizeNodeModels([{ ...validModel, pinned: true, loading: true }]) ?? [])[0];

describe("stampDeviceModel", () => {
  it("references the model through the device's slug and groups it under the device", () => {
    const info = stampDeviceModel(model, device, OWNER, true);
    expect(info.id).toBe(`caseys-macbook::${validModel.id}`);
    expect(parseModelRef(info.id)).toEqual({ providerSlug: "caseys-macbook", upstreamModel: validModel.id });
    expect(info.upstream_id).toBe(validModel.id);
    expect(info.provider_id).toBe(`device:${device.id}`);
    expect(info.provider_name).toBe("Casey's MacBook");
    expect(info.host_name).toBe("Casey's MacBook");
    expect(info.location).toBe("device");
    expect(info.device_id).toBe(device.id);
    expect(info.thinking?.levels).toEqual(["None", "Medium"]);
    expect(info.context_stage).toBeUndefined();
    expect(info.offline).toBeUndefined();
  });

  it("tells the owner which machine it is, and everyone else whose it is", () => {
    const mine = stampDeviceModel(model, device, OWNER, true);
    expect(mine.device_instance_id).toBe("instance-abc");
    expect(mine.device_owner_name).toBeUndefined();
    const theirs = stampDeviceModel(model, device, OTHER, true);
    expect(theirs.device_instance_id).toBeUndefined();
    expect(theirs.device_owner_name).toBe("Casey");
  });

  it("marks an offline device's model, and never as loaded or loading", () => {
    const info = stampDeviceModel(model, device, OWNER, false);
    expect(info.offline).toBe(true);
    expect(info.loaded).toBe(false);
    expect(info.loading).toBeUndefined();
    const online = stampDeviceModel(model, device, OWNER, true);
    expect(online.loaded).toBe(true);
    expect(online.loading).toBe(true);
  });
});

describe("toDeviceView", () => {
  const row = {
    id: device.id,
    userId: OWNER,
    instanceId: "instance-abc",
    name: "Casey's MacBook",
    platform: "darwin",
    slug: "caseys-macbook",
    shared: true,
    adminDisabled: false,
    lastSeenAt: new Date("2026-11-29T00:00:00Z"),
  };

  it("gives the machine's instance id to its owner only", () => {
    const own = toDeviceView(row, "Casey", OWNER, { online: true, modelCount: 2 });
    expect(own.mine).toBe(true);
    expect(own.instance_id).toBe("instance-abc");
    const admin = toDeviceView(row, "Casey", OTHER, { online: false, modelCount: 0 });
    expect(admin.mine).toBe(false);
    expect(admin.instance_id).toBeUndefined();
    expect(admin).toMatchObject({ shared: true, online: false, model_count: 0, last_seen_at: "2026-11-29T00:00:00.000Z" });
  });
});

describe("toDesktopViews", () => {
  const desktop = (executorId: string, name: string, node: { available: boolean; enabled: boolean } | null) => ({
    executorId,
    name,
    platform: "win32",
    node,
  });

  it("lists only desktops that say the switch works for this server, by name", () => {
    expect(
      toDesktopViews([
        desktop("d-3", "Workstation", { available: true, enabled: true }),
        desktop("d-1", "Laptop", { available: true, enabled: false }),
        desktop("d-2", "Elsewhere", { available: false, enabled: true }),
        desktop("d-4", "Old app", null),
      ]),
    ).toEqual([
      { id: "d-1", name: "Laptop", platform: "win32", run_models: false },
      { id: "d-3", name: "Workstation", platform: "win32", run_models: true },
    ]);
  });

  it("orders two desktops of the same name by id, so the list never reshuffles", () => {
    const views = toDesktopViews([
      desktop("b", "PC", { available: true, enabled: false }),
      desktop("a", "PC", { available: true, enabled: false }),
    ]);
    expect(views.map((v) => v.id)).toEqual(["a", "b"]);
  });
});
