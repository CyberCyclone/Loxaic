import { afterEach, describe, expect, it } from "vitest";
import { reportBackendSlots } from "../../inference/__tests__/fake-backend-slots.ts";
import { listLocalModelsWithSlots, modelSlotCount } from "../listing.ts";

/** What a device node tells its host each model serves at once (#371). */
describe("modelSlotCount", () => {
  it("is what llama.cpp reports while the model is loaded, whatever it was set to", () => {
    expect(modelSlotCount(2, {})).toBe(2);
    expect(modelSlotCount(4, { parallel: 2 })).toBe(4);
    expect(modelSlotCount(4, {}, { count: 2, parallel: undefined })).toBe(4);
  });

  it("is the parallel it loads with before then", () => {
    expect(modelSlotCount(null, { parallel: 2 })).toBe(2);
    expect(modelSlotCount(null, { parallel: 1 })).toBe(1);
  });

  it("is the count it had when last loaded, while its parallel is what it was then", () => {
    expect(modelSlotCount(null, {}, { count: 4, parallel: undefined })).toBe(4);
    expect(modelSlotCount(null, { parallel: 2 }, { count: 2, parallel: 2 })).toBe(2);
    // Set to something else since: the new setting, not the old count.
    expect(modelSlotCount(null, { parallel: 1 }, { count: 4, parallel: undefined })).toBe(1);
    expect(modelSlotCount(null, {}, { count: 2, parallel: 2 })).toBeNull();
  });

  it("is null, never 0, when neither says", () => {
    expect(modelSlotCount(null, {})).toBeNull();
    expect(modelSlotCount(0, {})).toBeNull();
    expect(modelSlotCount(null, { parallel: "2" })).toBeNull();
  });
});

describe("listLocalModelsWithSlots", () => {
  let undo: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await undo?.();
    undo = null;
  });
  const provider = { id: "default", name: "Host" };
  const slotsOf = async (id: string) => (await listLocalModelsWithSlots(provider)).find((m) => m.info.id === id)?.slots;

  it("keeps a model's loaded count once it unloads, so the figure the host admits by does not drop", async () => {
    const router = await reportBackendSlots([{ slots: null }, { slots: null }], { listModels: true });
    undo = router.undo;
    const [model, never] = router.ids;
    // Not loaded yet, nothing set: it cannot say.
    expect(await slotsOf(model)).toBeNull();
    router.setSlots(model, 4);
    expect(await slotsOf(model)).toBe(4);
    router.setSlots(model, null);
    expect(await slotsOf(model)).toBe(4);
    // A model never loaded has nothing to remember.
    expect(await slotsOf(never)).toBeNull();
  });
});
