import type { CaseRun, Run } from "@gemma-e2e/core/schema";

/**
 * Characters XML 1.0 has no spelling for. Reasons come from a model and from
 * error messages, either of which may carry one, and a single one makes the
 * whole report unreadable to a CI system.
 */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point.
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "\t": "&#9;",
  "\n": "&#10;",
  "\r": "&#13;",
};

function attribute(value: string): string {
  return value
    .replace(ILLEGAL, "\uFFFD")
    .replace(/[&<>"\t\n\r]/g, (character) => ESCAPES[character] ?? character);
}

function seconds(startedAt: string, finishedAt: string | null): string {
  const isOpen = finishedAt === null;
  return isOpen ? "0.000" : ((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000).toFixed(3);
}

/** `failure` is a test that failed; `error` is one that reached no verdict. */
function problemOf(status: CaseRun["status"]): "failure" | "error" | null {
  switch (status) {
    case "passed":
      return null;
    case "failed":
      return "failure";
    case "running":
    case "error":
      return "error";
  }
}

interface Entry {
  name: string;
  time: string;
  problem: "failure" | "error" | null;
  reason: string;
}

/** Renders runs as the JUnit XML that CI systems read test results from. */
export function renderJunit(runs: Run[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<testsuites>",
    ...runs.flatMap(suiteLines),
    "</testsuites>",
    "",
  ].join("\n");
}

function suiteLines(run: Run): string[] {
  const entries: Entry[] = run.cases.map((one) => ({
    name: one.title,
    time: seconds(one.startedAt, one.finishedAt),
    problem: problemOf(one.status),
    reason: one.verdictReason ?? "",
  }));

  // A run can end without any case to blame, as when it is cancelled while it
  // waits. Left out, the report would show nothing wrong.
  const isUnexplained = run.status !== "passed" && entries.every((one) => one.problem === null);
  if (isUnexplained) {
    entries.push({
      name: "run",
      time: "0.000",
      problem: run.status === "failed" ? "failure" : "error",
      reason: run.verdictReason ?? `the run is ${run.status}`,
    });
  }

  const count = (problem: Entry["problem"]) =>
    entries.filter((one) => one.problem === problem).length;
  const suite = [
    `name="${attribute(run.title)}"`,
    `tests="${entries.length}"`,
    `failures="${count("failure")}"`,
    `errors="${count("error")}"`,
    `time="${seconds(run.startedAt, run.finishedAt)}"`,
    `timestamp="${attribute(run.startedAt)}"`,
  ].join(" ");

  const cases = entries.map((one) => {
    const head = `    <testcase classname="${attribute(run.scenarioId)}" name="${attribute(one.name)}" time="${one.time}"`;
    return one.problem === null
      ? `${head} />`
      : `${head}>\n      <${one.problem} message="${attribute(one.reason)}" />\n    </testcase>`;
  });

  return [`  <testsuite ${suite}>`, ...cases, "  </testsuite>"];
}
