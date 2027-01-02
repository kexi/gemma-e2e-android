import { describe, expect, test } from "bun:test";
import { type Expectation, ScenarioSchema } from "@gemma-e2e/core/schema";
import { draftOfExpectation, expectFieldOf } from "./expectationDraft.ts";
import { draftOf } from "./ScenarioBuilder.tsx";

describe("expectations through the builder", () => {
  test("come back unchanged from a scenario nobody edited", () => {
    const expectations: Expectation[] = [
      { text: "$18.00", id: "cartTotal" },
      { pattern: "^KCS-\\d+ $" },
      { id: "errorMessage", absent: true },
    ];
    const scenario = ScenarioSchema.parse({
      id: "shop",
      title: "Shop",
      cases: [{ id: "buys", prompt: "Buy something", expect: expectations }],
    });
    const draft = draftOf(scenario).cases[0];
    expect(expectFieldOf(draft?.expect ?? [])).toEqual({ expect: expectations });
  });

  test("leave the key out when no check says anything", () => {
    const blank = { ...draftOfExpectation(), text: "  ", absent: true };
    expect(expectFieldOf([])).toEqual({});
    expect(expectFieldOf([blank])).toEqual({});
  });
});
