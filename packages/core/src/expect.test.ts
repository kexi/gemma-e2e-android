import { describe, expect, test } from "bun:test";
import { checkExpectations } from "./expect.ts";
import { type Expectation, ExpectationSchema, type UiNode } from "./schema.ts";

function node(overrides: Partial<UiNode> = {}): UiNode {
  return {
    text: "",
    resourceId: "",
    className: "",
    contentDesc: "",
    bounds: { x1: 0, y1: 0, x2: 100, y2: 40 },
    clickable: false,
    enabled: true,
    focused: false,
    children: [],
    ...overrides,
  };
}

const HIDDEN = { x1: 0, y1: 0, x2: 0, y2: 0 };

const CART = node({
  children: [
    node({ text: "Your cart", resourceId: "com.example:id/title" }),
    node({ text: "Qty 1 - $18.00", resourceId: "line" }),
    node({ text: "Total:\n  $36.00", contentDesc: "Cart total", resourceId: "total" }),
    node({ bounds: HIDDEN, text: "Loading", children: [node({ text: "Please wait" })] }),
  ],
});

function isMet(expectation: Expectation): boolean | undefined {
  return checkExpectations(CART, [expectation])[0]?.met;
}

describe("checkExpectations", () => {
  test.each<[string, Expectation, boolean]>([
    ["part of a text", { text: "cart" }, true],
    ["a text in another case", { text: "YOUR CART" }, false],
    ["a text broken over lines on screen", { text: "Total: $36.00" }, true],
    ["a content description", { text: "Cart total" }, true],
    ["a pattern", { pattern: "^Total: \\$\\d+\\.00$" }, true],
    ["a pattern nothing matches", { pattern: "^\\$36" }, false],
    ["a pattern that only an empty text would match", { pattern: "^$" }, false],
    ["an id without its package", { id: "title" }, true],
    ["an id with its package", { id: "com.example:id/title" }, true],
    ["part of an id", { id: "tit" }, false],
    ["a text and an id on one element", { id: "total", text: "$36.00" }, true],
    ["a text and an id on different elements", { id: "total", text: "$18.00" }, false],
    ["a text inside something with no area", { text: "Please wait" }, false],
    ["the absence of a missing text", { text: "Error", absent: true }, true],
    ["the absence of a shown text", { text: "Your cart", absent: true }, false],
    ["absent: false, which asks for presence", { text: "Your cart", absent: false }, true],
  ])("%s", (_name, expectation, met) => {
    expect(isMet(expectation)).toBe(met);
  });

  test("answers every expectation, in order", () => {
    const expectations = [{ text: "nowhere" }, { id: "total" }];
    expect(checkExpectations(CART, expectations)).toEqual([
      { expectation: { text: "nowhere" }, met: false },
      { expectation: { id: "total" }, met: true },
    ]);
  });
});

describe("ExpectationSchema", () => {
  test.each([
    ["nothing to look for", { absent: true }],
    ["a blank text, which every element contains", { text: "  " }],
    ["a pattern that does not compile", { pattern: "(" }],
    ["a misspelt key", { text: "Total", abscent: true }],
  ])("refuses %s", (_name, input) => {
    expect(ExpectationSchema.safeParse(input).success).toBe(false);
  });
});
