import { describe, expect, it } from "vitest";
import { modelSlotCount } from "../listing.ts";

/** What a device node tells its host each model serves at once (#371). */
describe("modelSlotCount", () => {
  it("is what llama.cpp reports while the model is loaded, whatever it was set to", () => {
    expect(modelSlotCount(2, {})).toBe(2);
    expect(modelSlotCount(4, { parallel: 2 })).toBe(4);
  });

  it("is the parallel it loads with before then", () => {
    expect(modelSlotCount(null, { parallel: 2 })).toBe(2);
    expect(modelSlotCount(null, { parallel: 1 })).toBe(1);
  });

  it("is null, never 0, when neither says", () => {
    expect(modelSlotCount(null, {})).toBeNull();
    expect(modelSlotCount(0, {})).toBeNull();
    expect(modelSlotCount(null, { parallel: "2" })).toBeNull();
  });
});
