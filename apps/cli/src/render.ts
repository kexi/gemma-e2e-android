import { describeExpectation, describeTarget } from "@gemma-e2e/core/schema";
import type { Action, Check, Run, RunStatus, Scenario, Step } from "@gemma-e2e/core/schema";
import type { DeviceStatus, ModelInfo } from "./client.ts";
import type { RunEvent } from "./sse.ts";

const RESET = "[0m";
const CODES = {
  green: "[32m",
  red: "[31m",
  yellow: "[33m",
  cyan: "[36m",
  dim: "[2m",
} as const;

export type Color = keyof typeof CODES;

export interface Style {
  (text: string, color: Color): string;
}

export const plain: Style = (text) => text;

export const colored: Style = (text, color) => `${CODES[color]}${text}${RESET}`;

/**
 * Colour is off unless every signal says otherwise. `NO_COLOR` is honoured for
 * any value including the empty string, as no-color.org specifies.
 */
export function styleFor(options: {
  noColor: boolean;
  isTty: boolean;
  env: NodeJS.ProcessEnv;
}): Style {
  const isSuppressed = options.noColor || !options.isTty || options.env.NO_COLOR !== undefined;
  return isSuppressed ? plain : colored;
}

export function statusColor(status: RunStatus): Color {
  const isPassed = status === "passed";
  if (isPassed) {
    return "green";
  }
  const isFailed = status === "failed";
  if (isFailed) {
    return "red";
  }
  const isRunning = status === "running";
  return isRunning ? "cyan" : "yellow";
}

/**
 * SGR sequences as this module emits them: ESC [ digits m. Kept to that shape
 * rather than the full CSI grammar because these are the only escapes `table`
 * can receive -- every cell it is handed was decorated by `colored` above.
 */
const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** The width a cell occupies on screen, which its `.length` overstates once it carries colour. */
function visibleWidth(cell: string): number {
  return cell.replace(SGR, "").length;
}

/**
 * Left-aligned columns padded to the widest cell, with a two-space gutter.
 * Trailing whitespace is trimmed so the output diffs cleanly and copies without
 * invisible padding.
 *
 * Cells arrive already decorated -- renderRunList colours a status, both list
 * renderers dim their header -- so widths are measured with the escapes removed
 * and the padding is computed from that. Measuring `.length` instead inflated
 * every coloured cell by the nine or so bytes of its SGR pair, which padded the
 * *undecorated* cells in the same column to a phantom width and left every
 * coloured table misaligned.
 *
 * *Why not count East Asian wide characters as two columns:* almost every cell
 * here is an id, a status, an ISO timestamp, or an emulator config key -- ASCII
 * by construction. The exception is the scenario title, which stopped being the
 * last column when `renderScenarioList` gained TAGS, so a CJK title now pads
 * short and the columns after it sit a few cells left of true. That is a
 * cosmetic misalignment in one table rather than lost or wrong output, and the
 * fix is a Unicode width table -- a data file larger than this module -- for
 * text no scenario in this repo contains. Revisit when a title with wide
 * characters actually shows up.
 */
export function table(rows: string[][]): string {
  const isEmpty = rows.length === 0;
  if (isEmpty) {
    return "";
  }

  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, visibleWidth(cell));
    });
  }

  return rows
    .map((row) =>
      row
        .map((cell, index) => {
          const isLast = index === row.length - 1;
          if (isLast) {
            return cell;
          }
          const padding = (widths[index] ?? 0) - visibleWidth(cell);
          return cell + " ".repeat(padding);
        })
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

export function renderScenarioList(scenarios: Scenario[], style: Style): string {
  const isEmpty = scenarios.length === 0;
  if (isEmpty) {
    return "No scenarios.";
  }

  const header = ["ID", "TITLE", "TAGS", "CASES", "MODEL"].map((cell) => style(cell, "dim"));
  const rows = scenarios.map((scenario) => [
    scenario.id,
    scenario.title,
    // Comma-joined rather than one row per tag: this is a list of scenarios,
    // and repeating a scenario once per tag would make the row count stop
    // matching the number of scenarios the user can run.
    scenario.tags.length === 0 ? "-" : scenario.tags.join(","),
    String(scenario.cases.length),
    scenario.model ?? "-",
  ]);
  return table([header, ...rows]);
}

export function renderScenario(scenario: Scenario, style: Style): string {
  const lines = [
    `${style("id", "dim")}     ${scenario.id}`,
    `${style("title", "dim")}  ${scenario.title}`,
  ];

  const { target } = scenario;
  const hasTarget = target !== undefined;
  if (hasTarget) {
    lines.push(`${style("target", "dim")} ${target.platform} ${describeTarget(target)}`);
  }

  const hasModel = scenario.model !== undefined;
  if (hasModel) {
    lines.push(`${style("model", "dim")}  ${scenario.model}`);
  }

  lines.push("", style(`cases (${scenario.cases.length})`, "dim"));
  for (const testCase of scenario.cases) {
    lines.push(`  ${testCase.id}  ${testCase.title ?? testCase.prompt}`);
  }
  return lines.join("\n");
}

export function renderRunList(runs: Run[], style: Style): string {
  const isEmpty = runs.length === 0;
  if (isEmpty) {
    return "No runs.";
  }

  const header = ["RUN ID", "SCENARIO", "STATUS", "STARTED"].map((cell) => style(cell, "dim"));
  const rows = runs.map((run) => [
    run.id,
    run.scenarioId,
    style(run.status, statusColor(run.status)),
    run.startedAt,
  ]);
  return table([header, ...rows]);
}

export function renderRun(run: Run, style: Style): string {
  const lines = [
    `${style("run", "dim")}       ${run.id}`,
    `${style("scenario", "dim")}  ${run.scenarioId}`,
    `${style("title", "dim")}     ${run.title}`,
    `${style("status", "dim")}    ${style(run.status, statusColor(run.status))}`,
    `${style("started", "dim")}   ${run.startedAt}`,
  ];

  const hasFinished = run.finishedAt !== null;
  if (hasFinished) {
    lines.push(`${style("finished", "dim")}  ${run.finishedAt}`);
  }
  const hasReason = run.verdictReason !== null;
  if (hasReason) {
    lines.push(`${style("reason", "dim")}    ${run.verdictReason}`);
  }

  for (const caseRun of run.cases) {
    const badge = style(caseRun.status, statusColor(caseRun.status));
    lines.push("", `${badge}  ${caseRun.caseId}  ${caseRun.title}`);
    const hasCaseReason = caseRun.verdictReason !== null;
    if (hasCaseReason) {
      lines.push(`  ${style("reason", "dim")}  ${caseRun.verdictReason}`);
    }
    lines.push(...checkLines(caseRun.checks, style));
    for (const step of caseRun.steps) {
      lines.push(stepLine(step, style));
    }
  }

  return lines.join("\n");
}

/** The action, then how long the model took to choose it where that is known. */
function stepLine({ index, action, llmDurationMs }: Step, style: Style): string {
  const line = `  ${String(index).padStart(3)}  ${describeAction(action)}`;
  const isTimed = llmDurationMs !== undefined;
  return isTimed ? `${line}  ${style(`(${(llmDurationMs / 1000).toFixed(1)}s)`, "dim")}` : line;
}

/** One line per expectation the case was held to; none when it had none. */
function checkLines(checks: Check[] | undefined, style: Style): string[] {
  return (checks ?? []).map(({ expectation, met }) => {
    const mark = met ? style("met", "green") : style("not met", "red");
    return `  ${style("expect", "dim")}  ${mark}  ${describeExpectation(expectation)}`;
  });
}

export function describeAction(action: Action): string {
  switch (action.type) {
    case "tap":
      return `tap [${action.ref}]`;
    case "input_text":
      return `input_text [${action.ref}] ${JSON.stringify(action.text)}`;
    case "swipe":
      return `swipe ${action.direction}`;
    case "key_event":
      return `key_event ${action.key}`;
    case "wait":
      return `wait ${action.ms}ms`;
    case "remember":
      return `remember ${JSON.stringify(action.text)}`;
    case "finish":
      return `finish ${action.verdict}: ${action.reason}`;
  }
}

/**
 * One line per interesting event, or null for the ones the terminal should not
 * show. `ui_captured` carries a whole serialized UI tree, and `step_started` /
 * `action_executed` / `action_decided` restate what `step_recorded` already
 * said.
 *
 * *Why not render `action_decided` instead, or as well:* the server replays a
 * stored timeline as `step_recorded` frames alone (apps/web/server/app.ts), and
 * a live run emits both for every step. Rendering `action_decided` leaves
 * `run watch` on a finished run printing no steps at all; rendering both prints
 * every live step twice. `step_recorded` is the one frame present on both paths,
 * so it is the one drawn. The dashboard resolves the same conflict the same way (apps/web/src/pages/RunPage.tsx).
 */
export function renderEvent(event: RunEvent, style: Style): string | null {
  switch (event.type) {
    case "run_started":
      return `${style("run", "cyan")}  ${event.scenario.title} (${event.scenario.cases.length} cases)`;
    case "case_started":
      return `${style("case", "cyan")}  ${event.caseId}  ${event.caseRun.title}`;
    case "step_recorded":
      return stepLine(event.step, style);
    case "case_finished": {
      const reason = event.reason === null ? "" : `  ${event.reason}`;
      const head = `${style(event.status, statusColor(event.status))}  ${event.caseId}${reason}`;
      return [head, ...checkLines(event.checks, style)].join("\n");
    }
    case "run_finished": {
      const reason = event.reason === null ? "" : `  ${event.reason}`;
      return `${style(event.status, statusColor(event.status))}  run ${event.runId}${reason}`;
    }
    default:
      return null;
  }
}

export function renderModels(models: ModelInfo[]): string {
  const isEmpty = models.length === 0;
  return isEmpty ? "No models." : models.map((model) => model.id).join("\n");
}

export function renderDevice(device: DeviceStatus, style: Style): string {
  const lines = [
    `${style("booted", "dim")}  ${style(String(device.booted), device.booted ? "green" : "yellow")}`,
    `${style("uptime", "dim")}  ${device.uptimeMs === null ? "-" : `${Math.round(device.uptimeMs / 1000)}s`}`,
  ];

  const entries = Object.entries(device.hardwareConfig).sort(([a], [b]) => a.localeCompare(b));
  const hasConfig = entries.length > 0;
  if (hasConfig) {
    lines.push("", style("hardware", "dim"));
    lines.push(table(entries.map(([key, value]) => [`  ${key}`, value])));
  }
  return lines.join("\n");
}
