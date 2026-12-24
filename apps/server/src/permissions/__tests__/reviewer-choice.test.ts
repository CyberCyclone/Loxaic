import { describe, expect, it } from "vitest";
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
