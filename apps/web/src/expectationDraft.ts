import type { Expectation } from "@gemma-e2e/core/schema";

/** One check as the form holds it: every condition is a string, blank when unused. */
export interface ExpectationDraft {
  /** Stable across removals, unlike an array index. */
  key: number;
  text: string;
  pattern: string;
  id: string;
  absent: boolean;
}

let nextKey = 0;

export function draftOfExpectation(expectation: Expectation = {}): ExpectationDraft {
  nextKey += 1;
  return {
    key: nextKey,
    text: expectation.text ?? "",
    pattern: expectation.pattern ?? "",
    id: expectation.id ?? "",
    absent: expectation.absent === true,
  };
}

/**
 * The request field the drafts become. A check with nothing filled in is left
 * out, and with none left so is the key: the schema refuses an empty list.
 */
export function expectFieldOf(drafts: readonly ExpectationDraft[]): { expect?: Expectation[] } {
  const expectations = drafts
    .map(({ text, pattern, id, absent }) => ({
      ...(text.trim() === "" ? {} : { text: text.trim() }),
      // Not trimmed: a space is a character like any other in a pattern.
      ...(pattern === "" ? {} : { pattern }),
      ...(id.trim() === "" ? {} : { id: id.trim() }),
      ...(absent ? { absent } : {}),
    }))
    .filter((one) => "text" in one || "pattern" in one || "id" in one);
  return expectations.length === 0 ? {} : { expect: expectations };
}
