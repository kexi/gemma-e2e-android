import { describe, expect, test } from "bun:test";
import type { CaseRun, Run } from "@gemma-e2e/core/schema";
import { renderJunit } from "./junit.ts";

function caseOf(overrides: Partial<CaseRun>): CaseRun {
  return {
    runId: "run-1",
    caseId: "valid",
    order: 0,
    title: "Logs in",
    prompt: "p",
    model: "m",
    status: "passed",
    verdictReason: null,
    startedAt: "2027-01-01T10:00:00.000Z",
    finishedAt: "2027-01-01T10:00:12.500Z",
    videoPath: null,
    steps: [],
    ...overrides,
  };
}

function runOf(overrides: Partial<Run>): Run {
  return {
    id: "run-1",
    scenarioId: "login",
    title: "Login",
    status: "passed",
    verdictReason: null,
    startedAt: "2027-01-01T10:00:00.000Z",
    finishedAt: "2027-01-01T10:01:00.000Z",
    cases: [],
    ...overrides,
  };
}

describe("renderJunit", () => {
  test("tells a failed case from one that reached no verdict", () => {
    const xml = renderJunit([
      runOf({
        status: "failed",
        cases: [
          caseOf({}),
          caseOf({ title: "Wrong password", status: "failed", verdictReason: "no message" }),
          caseOf({ title: "Sign out", status: "error", verdictReason: "no device" }),
        ],
      }),
    ]);

    expect(xml).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="Login" tests="3" failures="1" errors="1" time="60.000" timestamp="2027-01-01T10:00:00.000Z">
    <testcase classname="login" name="Logs in" time="12.500" />
    <testcase classname="login" name="Wrong password" time="12.500">
      <failure message="no message" />
    </testcase>
    <testcase classname="login" name="Sign out" time="12.500">
      <error message="no device" />
    </testcase>
  </testsuite>
</testsuites>
`);
  });

  test("reports a run that ended before any case could fail", () => {
    const xml = renderJunit([runOf({ status: "error", verdictReason: "cancelled" })]);

    expect(xml).toContain('tests="1" failures="0" errors="1"');
    expect(xml).toContain('<error message="cancelled" />');
  });

  test("escapes what the model wrote, control characters included", () => {
    const xml = renderJunit([
      runOf({
        status: "failed",
        cases: [caseOf({ status: "failed", verdictReason: 'saw <b> & "x"\n\u0007' })],
      }),
    ]);

    expect(xml).toContain('message="saw &lt;b&gt; &amp; &quot;x&quot;&#10;\uFFFD"');
  });

  test("gives each run a suite of its own", () => {
    const xml = renderJunit([
      runOf({ cases: [caseOf({})] }),
      runOf({ scenarioId: "shop", title: "Shop", cases: [caseOf({ title: "Buys" })] }),
    ]);

    expect(xml.match(/<testsuite name="[^"]*"/g)).toEqual([
      '<testsuite name="Login"',
      '<testsuite name="Shop"',
    ]);
    expect(xml.match(/<testsuites>/g)).toHaveLength(1);
  });
});
