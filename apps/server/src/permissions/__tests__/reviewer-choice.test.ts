import { describe, expect, it } from "vitest";
import { checkMaxTokens } from "../check.ts";
import { chooseReviewer, NO_PICK, reviewerPick } from "../reviewer-choice.ts";

const runModel = "run-model";
const server = { model: "server-model", effort: "High" as const };

describe("chooseReviewer", () => {
  it("is the run's own model at the least effort when nobody chose anything", () => {
    expect(chooseReviewer({ runModel, mine: NO_PICK })).toEqual({ model: runModel, effort: "None" });
    expect(chooseReviewer({ runModel, mine: NO_PICK, server: NO_PICK })).toEqual({ model: runModel, effort: "None" });
  });

  it("takes the server's default, with the effort set for it", () => {
    expect(chooseReviewer({ runModel, mine: NO_PICK, server })).toEqual({ model: "server-model", effort: "High" });
    expect(chooseReviewer({ runModel, mine: NO_PICK, server: { model: null, effort: "Low" } })).toEqual({ model: runModel, effort: "Low" });
  });

  it("puts the person's own model first, never with the effort the server set for another", () => {
    expect(chooseReviewer({ runModel, mine: { model: "mine", effort: null }, server })).toEqual({ model: "mine", effort: "None" });
    expect(chooseReviewer({ runModel, mine: { model: "mine", effort: "Medium" }, server })).toEqual({ model: "mine", effort: "Medium" });
  });

  it("puts what was chosen for this chat before everything, each layer's effort with its own model", () => {
    const mine = { model: "mine", effort: "High" as const };
    expect(chooseReviewer({ runModel, chat: { model: "chat", effort: null }, mine, server })).toEqual({ model: "chat", effort: "None" });
    expect(chooseReviewer({ runModel, chat: { model: "chat", effort: "Low" }, mine, server })).toEqual({ model: "chat", effort: "Low" });
    // An effort alone says how hard whatever model is used should think.
    expect(chooseReviewer({ runModel, chat: { model: null, effort: "Low" }, mine, server })).toEqual({ model: "mine", effort: "Low" });
    expect(chooseReviewer({ runModel, chat: { model: null, effort: "Low" }, mine: NO_PICK, server })).toEqual({ model: "server-model", effort: "Low" });
    expect(chooseReviewer({ runModel, chat: NO_PICK, mine, server })).toEqual(mine);
  });

  it("applies an effort chosen without a model to whichever model is used", () => {
    expect(chooseReviewer({ runModel, mine: { model: null, effort: "Max" } })).toEqual({ model: runModel, effort: "Max" });
    expect(chooseReviewer({ runModel, mine: { model: null, effort: "Max" }, server })).toEqual({ model: "server-model", effort: "Max" });
  });
});

describe("reviewerPick", () => {
  it("reads anything it does not know as no pick", () => {
    expect(reviewerPick("", "low")).toEqual(NO_PICK);
    expect(reviewerPick(undefined, undefined)).toEqual(NO_PICK);
    expect(reviewerPick("m", "Low")).toEqual({ model: "m", effort: "Low" });
  });
});

describe("checkMaxTokens", () => {
  const hosted = { hostModel: false, thinks: false, windowTokens: null };

  it("leaves room to think first, on a model known to and on llama.cpp, which refuses no limit", () => {
    expect(checkMaxTokens({ ...hosted, thinks: true }, 9_000)).toBe(8_192);
    expect(checkMaxTokens({ hostModel: true, thinks: false, windowTokens: 4_096 }, 9_000)).toBe(8_192);
  });

  it("asks a hosted model not known to think for no more than the smaller ones allow", () => {
    expect(checkMaxTokens(hosted, 9_000)).toBe(4_096);
  });

  it("never asks for more than is left of the window beside the prompt, and always for a verdict's worth", () => {
    expect(checkMaxTokens({ hostModel: false, thinks: true, windowTokens: 8_192 }, 9_000)).toBe(5_192);
    expect(checkMaxTokens({ hostModel: false, thinks: true, windowTokens: 200_000 }, 9_000)).toBe(8_192);
    expect(checkMaxTokens({ hostModel: false, thinks: true, windowTokens: 3_100 }, 9_000)).toBe(400);
  });
});
