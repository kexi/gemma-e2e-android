import { describe, expect, test } from "bun:test";
import { rerunRequest } from "./rerun.ts";

describe("rerunRequest", () => {
  test("asks for a scenario by id", () => {
    expect(
      rerunRequest({ scenarioId: "login", title: "Login" }, [{ prompt: "log in", model: "gemma" }]),
    ).toEqual({ scenarioId: "login" });
  });

  test("repeats a one-off prompt on the model it ran on", () => {
    expect(
      rerunRequest({ scenarioId: "ad-hoc", title: "Coffee" }, [{ prompt: "buy", model: "gemma" }]),
    ).toEqual({ prompt: "buy", title: "Coffee", model: "gemma" });
  });

  test("has nothing to repeat when a one-off run ended before its case began", () => {
    expect(rerunRequest({ scenarioId: "ad-hoc", title: "Coffee" }, [])).toBeNull();
  });
});
