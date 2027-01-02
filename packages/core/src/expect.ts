import type { Check, Expectation, UiNode } from "./schema.ts";
import { hasZeroArea, shortResourceId } from "./serialize.ts";

/** Layout may break a label across lines; an author writes it on one. */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The nodes the text format would show, so a check never sees more than a reader can. */
function visibleNodes(tree: UiNode): UiNode[] {
  return hasZeroArea(tree) ? [] : [tree, ...tree.children.flatMap(visibleNodes)];
}

function matches(node: UiNode, { text, pattern, id }: Expectation): boolean {
  const labels = [normalize(node.text), normalize(node.contentDesc)];

  const hasId =
    id === undefined || id === node.resourceId || id === shortResourceId(node.resourceId);
  const hasText = text === undefined || labels.some((label) => label.includes(normalize(text)));
  // Empty labels are skipped: a pattern such as `^\d*$` would match every
  // element that has no text at all.
  const regExp = pattern === undefined ? null : new RegExp(pattern);
  const hasPattern = regExp === null || labels.some((label) => label !== "" && regExp.test(label));

  return hasId && hasText && hasPattern;
}

/** Decides each expectation against one screen, in the order given. */
export function checkExpectations(tree: UiNode, expectations: readonly Expectation[]): Check[] {
  const nodes = visibleNodes(tree);
  return expectations.map((expectation) => {
    const isPresent = nodes.some((node) => matches(node, expectation));
    return { expectation, met: isPresent !== (expectation.absent === true) };
  });
}
