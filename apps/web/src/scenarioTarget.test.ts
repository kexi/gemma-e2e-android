import { describe, expect, test } from "bun:test";
import { ScenarioSchema, type Target } from "@gemma-e2e/core/schema";
import { buildTarget, draftOf } from "./ScenarioBuilder.tsx";

/** What the form would send back for a scenario nobody edited. */
function roundTrip(target: Target): Target | undefined {
  const scenario = ScenarioSchema.parse({
    id: "shop",
    title: "Shop",
    target,
    cases: [{ id: "buys", prompt: "Buy something" }],
  });
  return buildTarget(draftOf(scenario));
}

describe("target through the builder", () => {
  test("keeps a viewport the form does not show", () => {
    const target: Target = {
      platform: "web",
      url: "http://localhost:5174",
      viewport: { width: 390, height: 844 },
    };
    expect(roundTrip(target)).toEqual(target);
  });

  test("adds no viewport to a target without one", () => {
    const target: Target = { platform: "web", url: "http://localhost:5174" };
    expect(roundTrip(target)).toEqual(target);
  });
});
