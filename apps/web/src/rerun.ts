import { AD_HOC_SCENARIO_ID, type CaseRun, type Run } from "@gemma-e2e/core/schema";
import type { CreateRunRequest } from "./api.ts";

/**
 * What to post to run the same thing again, or null when that is not known.
 *
 * A scenario is asked for by id, so edits made to its file since are picked up.
 * A one-off prompt exists only in the run itself, and one cancelled before it
 * started recorded no case to take the prompt from.
 */
export function rerunRequest(
  run: Pick<Run, "scenarioId" | "title">,
  cases: readonly Pick<CaseRun, "prompt" | "model">[],
): CreateRunRequest | null {
  const isFromFile = run.scenarioId !== AD_HOC_SCENARIO_ID;
  if (isFromFile) {
    return { scenarioId: run.scenarioId };
  }

  const [only] = cases;
  const hasPrompt = only !== undefined && only.prompt !== "";
  return hasPrompt ? { prompt: only.prompt, title: run.title, model: only.model } : null;
}
