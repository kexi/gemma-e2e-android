import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action, Expectation } from "@gemma-e2e/core";
import { PersonaReviewSchema } from "@gemma-e2e/core";
import { createLogger, type LogEvent } from "@gemma-e2e/logger";
import { CANCELLED_REASON, runScenario, type RunEvent } from "./run.ts";
import type { Driver } from "./driver.ts";
import type { Recorder } from "./recorder.ts";
import { WebDriver } from "./drivers/web.ts";
import {
  FakeAdb,
  FakeCdp,
  FakeDriverFactory,
  FakeRecorder,
  FakeStore,
  HOME_XML,
  LAUNCHING_XML,
  LOGIN_XML,
  scenario,
  ScriptedLlmFactory,
  testCase,
} from "./fakes.ts";

let screenshotDir: string;

beforeEach(async () => {
  screenshotDir = await mkdtemp(join(tmpdir(), "gemma-shots-"));
});

afterEach(async () => {
  await rm(screenshotDir, { recursive: true, force: true });
});

const DEFAULT_MODEL = "env-model";

const VISUAL_PERSONAS = [
  { id: "near-text", label: "近くの文字", description: "小さな文字が読みづらい" },
];

describe("persona review", () => {
  test("a screen expiring during review cannot invalidate the action chosen for that screen", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);
    let screenExpired = false;
    const tap = h.adb.tap.bind(h.adb);
    h.adb.tap = async (x, y) => {
      if (screenExpired)
        throw new Error("the button moved while the screenshot was being reviewed");
      await tap(x, y);
    };
    const result = await runScenario(scenario({ personaReview: { personas: VISUAL_PERSONAS } }), {
      ...h.deps,
      reviewPersonas: async () => {
        screenExpired = true;
        return { reviews: [{ personaId: "near-text", findings: [] }] };
      },
    });
    expect(result.status).toBe("passed");
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.note).toBeNull();
    expect(h.adb.calls.filter((call) => call.method === "tap")).toHaveLength(1);
  });

  for (const platform of ["android", "web"] as const) {
    test(`${platform}: reviews pre-action evidence after acting, including initial and finish screens`, async () => {
      const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);
      const cdp = new FakeCdp();
      const calls = platform === "android" ? h.adb.calls : cdp.calls;
      const reviewedPaths: string[] = [];
      const result = await runScenario(scenario({ personaReview: { personas: VISUAL_PERSONAS } }), {
        ...h.deps,
        openDriver:
          platform === "android"
            ? h.drivers.open
            : async () => {
                const session = await cdp.openSession();
                return {
                  driver: new WebDriver(cdp, session, {
                    platform: "web",
                    url: "http://localhost/",
                  }),
                  close: () => cdp.closeSession(session),
                };
              },
        reviewPersonas: async ({ model, screenshotPath, personas }) => {
          expect(model).toBe(DEFAULT_MODEL);
          expect(personas).toEqual(VISUAL_PERSONAS);
          reviewedPaths.push(screenshotPath);
          expect(calls.filter((call) => call.method === "tap")).toHaveLength(1);
          const firstCapture = calls.findIndex((call) => call.method === "screencap");
          const firstTap = calls.findIndex((call) => call.method === "tap");
          expect(firstCapture).toBeLessThan(firstTap);
          expect(calls[firstCapture]?.args[0]).toEndWith("000-review.png");
          expect(calls.at(-1)?.args[0]).toEndWith(`00${reviewedPaths.length - 1}.png`);
          return {
            reviews: [
              {
                personaId: "near-text",
                findings: [
                  {
                    category: "text_size",
                    location: "画面下の補足",
                    reason: "文字が小さい可能性",
                    suggestion: "文字を大きくする",
                  },
                ],
              },
            ],
          };
        },
      });
      expect(result.status).toBe("passed");
      const steps = h.store.case("run-1", "logs-in")?.steps ?? [];
      expect(steps).toHaveLength(2);
      expect(reviewedPaths).toEqual(
        [0, 1].map((index) => join(screenshotDir, "run-1", "logs-in", `00${index}-review.png`)),
      );
      expect(steps[0]?.personaReview).toMatchObject({
        status: "completed",
        personas: VISUAL_PERSONAS,
      });
      expect(steps[0]?.screenshotPath).toEndWith("000.png");
      expect(h.events.filter((event) => event.type === "step_recorded")[0]).toMatchObject({
        step: { personaReview: { status: "completed" } },
      });
    });
  }

  test("case disable overrides scenario settings without extra captures or review requests", async () => {
    const h = harness([FINISH_PASSED]);
    await runScenario(
      scenario({
        personaReview: { personas: VISUAL_PERSONAS },
        cases: [testCase({ personaReview: { personas: [] } })],
      }),
      {
        ...h.deps,
        reviewPersonas: async () => {
          throw new Error("must not run");
        },
      },
    );
    expect(h.adb.calls.filter((call) => call.method === "screencap")).toHaveLength(1);
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.personaReview).toBeUndefined();
  });

  test("review errors are stored separately without changing the functional verdict", async () => {
    const h = harness([FINISH_PASSED]);
    const result = await runScenario(scenario({ personaReview: { personas: VISUAL_PERSONAS } }), {
      ...h.deps,
      reviewPersonas: async () => {
        throw new Error("model cannot accept images");
      },
    });
    expect(result.status).toBe("passed");
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.personaReview).toMatchObject({
      status: "error",
      error: "model cannot accept images",
      personas: VISUAL_PERSONAS,
    });
  });

  test.each(["あ".repeat(600_000), ""])(
    "keeps review errors persistable even for oversized or empty model error messages",
    async (message) => {
      const h = harness([FINISH_PASSED]);
      const result = await runScenario(scenario({ personaReview: { personas: VISUAL_PERSONAS } }), {
        ...h.deps,
        reviewPersonas: async () => {
          throw new Error(message);
        },
      });
      expect(result.status).toBe("passed");
      const review = h.store.case("run-1", "logs-in")?.steps[0]?.personaReview;
      expect(PersonaReviewSchema.safeParse(review).success).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(review), "utf8")).toBeLessThan(16_000);
    },
  );

  test("missing screenshot is an explicit review error, not an empty findings list", async () => {
    const h = harness([FINISH_PASSED]);
    const drivers = new FakeDriverFactory(new FakeAdb([LOGIN_XML], { screencap: true }));
    const result = await runScenario(scenario({ personaReview: { personas: VISUAL_PERSONAS } }), {
      ...h.deps,
      openDriver: drivers.open,
    });
    expect(result.status).toBe("passed");
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.personaReview).toMatchObject({
      status: "error",
      screenshotPath: null,
    });
  });
});

/** One script shared by every case unless the caller passes several. */
function harness(
  scripts: (Action | Error)[] | (Action | Error)[][],
  screens = [LOGIN_XML, HOME_XML],
  recorder?: Recorder,
) {
  const perCase = Array.isArray(scripts[0])
    ? (scripts as (Action | Error)[][])
    : [scripts as (Action | Error)[]];
  const adb = new FakeAdb(screens);
  const drivers = new FakeDriverFactory(adb, recorder);
  const llm = new ScriptedLlmFactory(perCase);
  const store = new FakeStore();
  const events: RunEvent[] = [];

  return {
    adb,
    drivers,
    llm,
    store,
    events,
    deps: {
      openDriver: drivers.open,
      llm: llm.build,
      store,
      screenshotDir,
      defaultModel: DEFAULT_MODEL,
      runId: "run-1",
      onEvent: (event: RunEvent) => events.push(event),
      sleep: async () => {},
    },
  };
}

const FINISH_PASSED: Action = {
  type: "finish",
  verdict: "passed",
  reason: "greeting is visible",
};

const FINISH_FAILED: Action = {
  type: "finish",
  verdict: "failed",
  reason: "no greeting",
};

describe("happy path", () => {
  test("runs a single case to a passed verdict and records every step", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.status).toBe("passed");
    expect(result.cases).toHaveLength(1);
    expect(result.cases[0]?.status).toBe("passed");
    expect(result.cases[0]?.reason).toBe("greeting is visible");
    expect(result.cases[0]?.steps).toBe(2);

    const run = h.store.run("run-1");
    expect(run?.status).toBe("passed");
    expect(h.store.case("run-1", "logs-in")?.steps.map((s) => s.index)).toEqual([0, 1]);
  });

  test("stores the UI text the model actually saw", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    const uiText = h.store.case("run-1", "logs-in")?.steps[0]?.uiText ?? "";
    expect(uiText).toContain("Sign in");
    expect(uiText).toContain("[0]");
  });

  test("files screenshots under the run and the case", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    const paths = h.store.case("run-1", "logs-in")?.steps.map((s) => s.screenshotPath) ?? [];
    expect(paths[0]).toBe(join(screenshotDir, "run-1", "logs-in", "000.png"));
    expect(paths[1]).toBe(join(screenshotDir, "run-1", "logs-in", "001.png"));
  });

  test("feeds prior steps back as history", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[0]?.historySummary).toBe("");
    expect(h.llm.clients[0]?.inputs[1]?.historySummary).toContain("tap [1]");
  });

  test("prompts the model with the case's prompt, not the scenario title", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(
      scenario({ cases: [testCase({ prompt: "check the error message" })] }),
      h.deps,
    );

    expect(h.llm.clients[0]?.inputs[0]?.scenarioPrompt).toBe("check the error message");
  });
});

describe("multiple cases", () => {
  const twoCases = scenario({
    cases: [testCase({ id: "valid" }), testCase({ id: "invalid" })],
  });

  test("runs every case sequentially and reports one result each", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    const result = await runScenario(twoCases, h.deps);

    expect(result.cases.map((c) => c.caseId)).toEqual(["valid", "invalid"]);
    expect(result.status).toBe("passed");
  });

  test("passes the run only when every case passes", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_FAILED]]);

    const result = await runScenario(twoCases, h.deps);

    expect(result.status).toBe("failed");
    expect(result.reason).toContain("1 of 2");
    expect(result.reason).toContain("invalid");
  });

  test("keeps going after a case fails", async () => {
    const h = harness([[FINISH_FAILED], [FINISH_PASSED]]);

    const result = await runScenario(twoCases, h.deps);

    expect(result.cases.map((c) => c.status)).toEqual(["failed", "passed"]);
  });

  test("keeps going after a case errors outright", async () => {
    const h = harness([[new Error("device offline")], [FINISH_PASSED]]);

    const result = await runScenario(twoCases, h.deps);

    expect(result.cases[0]?.status).toBe("error");
    expect(result.cases[1]?.status).toBe("passed");
    expect(result.status).toBe("failed");
  });

  test("scopes each case's steps to its own case document", async () => {
    const h = harness([[{ type: "tap", ref: 1 }, FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(twoCases, h.deps);

    expect(h.store.case("run-1", "valid")?.steps).toHaveLength(2);
    expect(h.store.case("run-1", "invalid")?.steps).toHaveLength(1);
  });

  test("orders cases by their position in the scenario", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(twoCases, h.deps);

    expect(h.store.run("run-1")?.cases.map((c) => c.order)).toEqual([0, 1]);
  });
});

describe("model resolution", () => {
  test("falls back to the process default when nothing names a model", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    expect(h.llm.models).toEqual([DEFAULT_MODEL]);
    expect(h.store.case("run-1", "logs-in")?.model).toBe(DEFAULT_MODEL);
  });

  test("uses the scenario's model for every case that has none of its own", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(
      scenario({
        model: "scenario-model",
        cases: [testCase({ id: "a" }), testCase({ id: "b" })],
      }),
      h.deps,
    );

    expect(h.llm.models).toEqual(["scenario-model", "scenario-model"]);
  });

  test("a case's own model wins over the scenario's", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(
      scenario({
        model: "scenario-model",
        cases: [testCase({ id: "a", model: "case-model" }), testCase({ id: "b" })],
      }),
      h.deps,
    );

    expect(h.llm.models).toEqual(["case-model", "scenario-model"]);
  });

  test("records the resolved model on the case", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario({ cases: [testCase({ id: "a", model: "case-model" })] }), h.deps);

    expect(h.store.case("run-1", "a")?.model).toBe("case-model");
  });
});

describe("screen format resolution", () => {
  test("shows the compact text and records text when nothing names a format", async () => {
    const h = harness([FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario(), h.deps);

    expect(h.llm.uiFormats).toEqual(["text"]);
    expect(h.store.case("run-1", "logs-in")?.uiFormat).toBe("text");
    expect(h.llm.clients[0]?.inputs[0]?.uiText).toContain("[0]");
  });

  test("falls back to the server default, then lets the scenario and the case override it", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED], [FINISH_PASSED]], [LOGIN_XML]);

    await runScenario(
      scenario({
        uiFormat: "xml",
        cases: [
          testCase({ id: "a", uiFormat: "text" }),
          testCase({ id: "b" }),
          testCase({ id: "c", uiFormat: "xml" }),
        ],
      }),
      { ...h.deps, defaultUiFormat: "text" },
    );

    expect(h.llm.uiFormats).toEqual(["text", "xml", "xml"]);
    expect(h.store.run("run-1")?.cases.map((one) => one.uiFormat)).toEqual(["text", "xml", "xml"]);
  });

  test("uses the server default when neither the case nor the scenario names one", async () => {
    const h = harness([FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario(), { ...h.deps, defaultUiFormat: "xml" });

    expect(h.llm.uiFormats).toEqual(["xml"]);
    expect(h.store.case("run-1", "logs-in")?.uiFormat).toBe("xml");
  });

  test("shows the model XML and stores that same XML as the step's screen", async () => {
    const h = harness([FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario({ uiFormat: "xml" }), h.deps);

    const shown = h.llm.clients[0]?.inputs[0]?.uiText ?? "";
    expect(shown).toStartWith('<node ref="0"');
    expect(shown).toContain('resource-id="com.example.app:id/submit"');
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.uiText).toBe(shown);
  });

  test("resolves an XML ref against the node the XML numbered, not the text numbering", async () => {
    // In the XML the root layout is ref 0, so the Sign in button is ref 2 --
    // in the text format ref 2 does not exist at all.
    const h = harness([{ type: "tap", ref: 2 }, FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario({ uiFormat: "xml" }), h.deps);

    const tap = h.adb.calls.find((c) => c.method === "tap");
    // The Sign in button spans [60,1060][1020,1200].
    expect(tap?.args).toEqual([540, 1130]);
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.note).toBeNull();
  });

  test("can act on a node the text format would not number", async () => {
    // Ref 0 is the inert root layout: invisible to the text format, but every
    // node is addressable in XML.
    const h = harness([{ type: "tap", ref: 0 }, FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario({ uiFormat: "xml" }), h.deps);

    const tap = h.adb.calls.find((c) => c.method === "tap");
    expect(tap?.args).toEqual([540, 1200]);
  });
});

describe("ref resolution", () => {
  test("translates a tap ref into the element's centre coordinates", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    // The Sign in button spans [60,1060][1020,1200].
    const tap = h.adb.calls.find((c) => c.method === "tap");
    expect(tap?.args).toEqual([540, 1130]);
  });

  test("input_text taps the field before typing", async () => {
    const h = harness(
      [{ type: "input_text", ref: 0, text: "kei@example.com" }, FINISH_PASSED],
      [LOGIN_XML],
    );

    await runScenario(scenario(), h.deps);

    const methods = h.adb.methodNames();
    const tapIndex = methods.indexOf("tap");
    const typeIndex = methods.indexOf("typeText");
    expect(tapIndex).toBeGreaterThanOrEqual(0);
    expect(typeIndex).toBeGreaterThan(tapIndex);
    // The email field spans [60,500][1020,640].
    expect(h.adb.calls[tapIndex]?.args).toEqual([540, 570]);
    expect(h.adb.calls[typeIndex]?.args).toEqual(["kei@example.com"]);
  });

  test("records a note and keeps going when the model invents a ref", async () => {
    const h = harness([{ type: "tap", ref: 99 }, FINISH_PASSED], [LOGIN_XML]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.status).toBe("passed");
    const firstStep = h.store.case("run-1", "logs-in")?.steps[0];
    expect(firstStep?.note).toContain("no element [99]");
    expect(h.adb.methodNames()).not.toContain("tap");
  });

  test("surfaces the failure to the model through history", async () => {
    const h = harness([{ type: "tap", ref: 99 }, FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[1]?.historySummary).toContain("failed:");
  });
});

describe("action dispatch", () => {
  test("swipe and key_event reach adb", async () => {
    const h = harness(
      [{ type: "swipe", direction: "down" }, { type: "key_event", key: "back" }, FINISH_PASSED],
      [LOGIN_XML],
    );

    await runScenario(scenario(), h.deps);

    const swipe = h.adb.calls.find((c) => c.method === "swipe");
    const key = h.adb.calls.find((c) => c.method === "keyevent");
    expect(swipe?.args).toEqual(["down"]);
    expect(key?.args).toEqual(["back"]);
  });

  test("wait sleeps for the requested duration without touching adb", async () => {
    const slept: number[] = [];
    const h = harness([{ type: "wait", ms: 750 }, FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario(), {
      ...h.deps,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });

    expect(slept).toEqual([750]);
  });
});

describe("driver sessions", () => {
  test("opens one session per case, with that case's own target", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(
      scenario({
        target: { platform: "android", package: "com.example.app" },
        cases: [
          testCase({ id: "a" }),
          // A case naming its own target is what makes a scenario able to
          // span platforms; here it only overrides the package.
          testCase({ id: "b", target: { platform: "android", package: "com.other.app" } }),
        ],
      }),
      h.deps,
    );

    expect(h.drivers.targets).toEqual([
      { platform: "android", package: "com.example.app" },
      { platform: "android", package: "com.other.app" },
    ]);
  });

  test("closes every session it opens, so nothing leaks between cases", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(scenario({ cases: [testCase({ id: "a" }), testCase({ id: "b" })] }), h.deps);

    expect(h.drivers.closed).toBe(2);
  });

  test("closes the session of a case that errored", async () => {
    const h = harness([new Error("device offline")]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.status).toBe("error");
    expect(h.drivers.closed).toBe(1);
  });

  test("errors the case, not the run, when the driver will not open", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);
    let opened = 0;

    const result = await runScenario(
      scenario({ cases: [testCase({ id: "a" }), testCase({ id: "b" })] }),
      {
        ...h.deps,
        openDriver: async (target) => {
          opened += 1;
          const isFirst = opened === 1;
          if (isFirst) {
            throw new Error("chrome is not running");
          }
          return h.drivers.open(target);
        },
      },
    );

    expect(result.cases[0]?.status).toBe("error");
    expect(result.cases[0]?.reason).toBe("chrome is not running");
    expect(result.cases[1]?.status).toBe("passed");
  });
});

describe("app reset between cases", () => {
  const withApp = {
    platform: "android",
    package: "com.example.app",
    activity: ".MainActivity",
  } as const;

  test("force-stops before launching so a case starts clean", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario({ target: withApp }), h.deps);

    expect(h.adb.calls[0]).toEqual({ method: "stopApp", args: ["com.example.app"] });
    expect(h.adb.calls[1]).toEqual({
      method: "launchApp",
      args: ["com.example.app", ".MainActivity"],
    });
  });

  test("resets once per case, not once per run", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(
      scenario({ target: withApp, cases: [testCase({ id: "a" }), testCase({ id: "b" })] }),
      h.deps,
    );

    expect(h.adb.methodNames().filter((m) => m === "stopApp")).toHaveLength(2);
    expect(h.adb.methodNames().filter((m) => m === "launchApp")).toHaveLength(2);
  });

  test("skips the reset when the scenario has no app block", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    expect(h.adb.methodNames()).not.toContain("launchApp");
    expect(h.adb.methodNames()).not.toContain("stopApp");
  });
});

describe("waiting for the app's first screen", () => {
  const withApp = {
    platform: "android",
    package: "com.example.app",
    activity: ".MainActivity",
  } as const;

  /** A cold start that shows nothing actionable until the second dump. */
  function launching(scripts: (Action | Error)[]) {
    const h = harness(scripts, [LAUNCHING_XML, LOGIN_XML]);
    h.adb.advanceOnDump = true;
    return h;
  }

  test("gives the model the drawn screen, not the empty one the launch dumped", async () => {
    const h = launching([FINISH_PASSED]);

    await runScenario(scenario({ target: withApp }), h.deps);

    const uiText = h.llm.clients[0]?.inputs[0]?.uiText ?? "";
    expect(uiText).toContain("Sign in");
  });

  test("spends no step on the wait", async () => {
    const h = launching([FINISH_PASSED]);

    const result = await runScenario(scenario({ target: withApp }), h.deps);

    expect(result.cases[0]?.steps).toBe(1);
    expect(h.store.case("run-1", "logs-in")?.steps).toHaveLength(1);
  });

  test("polls rather than sleeping a fixed span, so a ready app is not waited on", async () => {
    const slept: number[] = [];
    const h = harness([FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario({ target: withApp }), {
      ...h.deps,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });

    expect(slept).toEqual([]);
  });

  test("proceeds after the timeout when the screen never fills in", async () => {
    const h = harness([FINISH_PASSED], [LAUNCHING_XML]);

    const result = await runScenario(scenario({ target: withApp }), h.deps);

    expect(result.status).toBe("passed");
    expect(h.llm.clients[0]?.inputs[0]?.uiText).toBe("");
  });
});

describe("step budget", () => {
  test("fails the case when maxSteps is reached without a verdict", async () => {
    const h = harness([{ type: "swipe", direction: "up" }], [LOGIN_XML]);

    const result = await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    expect(result.status).toBe("failed");
    expect(result.cases[0]?.steps).toBe(3);
    expect(result.cases[0]?.reason).toContain("step budget exhausted");
    expect(h.store.case("run-1", "logs-in")?.steps).toHaveLength(3);
  });

  test("stops immediately when maxSteps allows a single step", async () => {
    const h = harness([{ type: "swipe", direction: "up" }], [LOGIN_XML]);

    const result = await runScenario(scenario({ cases: [testCase({ maxSteps: 1 })] }), h.deps);

    expect(result.cases[0]?.steps).toBe(1);
    expect(result.cases[0]?.status).toBe("failed");
  });
});

describe("verdicts and errors", () => {
  test("a failed verdict from the model ends the case as failed", async () => {
    const h = harness([
      { type: "finish", verdict: "failed", reason: "login button never enabled" },
    ]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.status).toBe("failed");
    expect(result.cases[0]?.reason).toBe("login button never enabled");
  });

  test("an LLM that never returns a valid action ends the case as error", async () => {
    const h = harness([new Error("model failed to produce a valid action after 3 attempts")]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.status).toBe("error");
    expect(result.cases[0]?.reason).toContain("after 3 attempts");
    expect(h.store.case("run-1", "logs-in")?.status).toBe("error");
  });

  test("an adb failure during capture ends the case as error", async () => {
    const h = harness([FINISH_PASSED], [LOGIN_XML]);
    h.adb.dumpUi = async () => {
      throw new Error("device offline");
    };

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.status).toBe("error");
    expect(result.cases[0]?.reason).toBe("device offline");
  });

  test("a screenshot failure is tolerated and leaves the path null", async () => {
    const adb = new FakeAdb([LOGIN_XML], { screencap: true });
    const drivers = new FakeDriverFactory(adb);
    const llm = new ScriptedLlmFactory([[FINISH_PASSED]]);
    const store = new FakeStore();

    const result = await runScenario(scenario(), {
      openDriver: drivers.open,
      llm: llm.build,
      store,
      screenshotDir,
      defaultModel: DEFAULT_MODEL,
      runId: "run-1",
      sleep: async () => {},
    });

    expect(result.status).toBe("passed");
    expect(store.case("run-1", "logs-in")?.steps[0]?.screenshotPath).toBeNull();
  });
});

describe("screen recording", () => {
  const twoCases = scenario({
    cases: [testCase({ id: "valid" }), testCase({ id: "invalid" })],
  });

  test("films every case start to finish, one recording at a time", async () => {
    const recorder = new FakeRecorder();
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]], undefined, recorder);

    await runScenario(twoCases, h.deps);

    expect(recorder.calls).toEqual(["start:valid", "stop:valid", "start:invalid", "stop:invalid"]);
  });

  test("starts recording before the app reset, so the clip covers the whole case", async () => {
    const recorder = new FakeRecorder();
    const h = harness([FINISH_PASSED], undefined, recorder);
    const order: string[] = [];
    const stopApp = h.adb.stopApp.bind(h.adb);
    h.adb.stopApp = async (pkg: string) => {
      order.push(...recorder.calls, "stopApp");
      await stopApp(pkg);
    };

    await runScenario(
      scenario({ target: { platform: "android", package: "com.example.app" } }),
      h.deps,
    );

    expect(order).toEqual(["start:logs-in", "stopApp"]);
  });

  test("stores the recording path on the case", async () => {
    const h = harness([FINISH_PASSED], undefined, new FakeRecorder());

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.videoPath).toBe("/videos/run-1/logs-in.mp4");
    expect(h.store.case("run-1", "logs-in")?.videoPath).toBe("/videos/run-1/logs-in.mp4");
  });

  test("leaves videoPath null when no recorder is injected", async () => {
    const h = harness([FINISH_PASSED]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.videoPath).toBeNull();
    expect(h.store.case("run-1", "logs-in")?.videoPath).toBeNull();
  });

  test("passes the case even when the recorder never starts", async () => {
    const h = harness([FINISH_PASSED], undefined, new FakeRecorder({ start: true }));

    const result = await runScenario(scenario(), h.deps);

    expect(result.status).toBe("passed");
    expect(result.cases[0]?.videoPath).toBeNull();
  });

  test("passes the case even when the recording cannot be finalised", async () => {
    const h = harness([FINISH_PASSED], undefined, new FakeRecorder({ stop: true }));

    const result = await runScenario(scenario(), h.deps);

    expect(result.status).toBe("passed");
    expect(h.store.case("run-1", "logs-in")?.videoPath).toBeNull();
  });

  test("keeps the recording of a case that errored", async () => {
    const recorder = new FakeRecorder();
    const h = harness([[new Error("device offline")], [FINISH_PASSED]], undefined, recorder);

    const result = await runScenario(twoCases, h.deps);

    expect(result.cases[0]?.status).toBe("error");
    expect(result.cases[0]?.videoPath).toBe("/videos/run-1/valid.mp4");
    expect(recorder.calls).toContain("stop:valid");
  });

  test("carries the recording path on case_finished", async () => {
    const h = harness([FINISH_PASSED], undefined, new FakeRecorder());

    await runScenario(scenario(), h.deps);

    expect(h.events.find((e) => e.type === "case_finished")).toMatchObject({
      videoPath: "/videos/run-1/logs-in.mp4",
    });
  });
});

describe("remembered facts", () => {
  const REMEMBER: Action = { type: "remember", text: "confirmation code 4821" };

  test("records the fact as a step without touching the device", async () => {
    const h = harness([REMEMBER, FINISH_PASSED], [LOGIN_XML]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.cases[0]?.steps).toBe(2);
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.action).toEqual(REMEMBER);
    expect(h.adb.methodNames()).not.toContain("tap");
    expect(h.adb.methodNames()).not.toContain("typeText");
  });

  test("puts the fact in every later prompt", async () => {
    const h = harness(
      [REMEMBER, { type: "swipe", direction: "up" }, { type: "swipe", direction: "down" }],
      [LOGIN_XML],
    );

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    const facts = h.llm.clients[0]?.inputs.map((input) => input.rememberedFacts ?? []) ?? [];
    expect(facts[0]).toEqual([]);
    expect(facts[1]).toEqual(["confirmation code 4821"]);
    expect(facts[2]).toEqual(["confirmation code 4821"]);
  });

  test("keeps facts in order as they accumulate", async () => {
    const h = harness(
      [REMEMBER, { type: "remember", text: "total is 4200 JPY" }, FINISH_PASSED],
      [LOGIN_XML],
    );

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[2]?.rememberedFacts).toEqual([
      "confirmation code 4821",
      "total is 4200 JPY",
    ]);
  });

  /**
   * The whole reason facts travel outside the history: a run deeper than the
   * window would otherwise lose the value it went to the trouble of recording.
   */
  test("survives a history long enough to push the remembering step out of the window", async () => {
    const filler: Action[] = Array.from({ length: 40 }, (_, step) => ({
      type: "swipe",
      direction: step % 2 === 0 ? "up" : "down",
    }));
    const h = harness([REMEMBER, ...filler], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 41 })] }), h.deps);

    const last = h.llm.clients[0]?.inputs.at(-1);
    expect(last?.historySummary).not.toContain("confirmation code 4821");
    expect(last?.rememberedFacts).toEqual(["confirmation code 4821"]);
  });

  test("does not leak facts from one case into the next", async () => {
    const h = harness([[REMEMBER, FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(scenario({ cases: [testCase({ id: "a" }), testCase({ id: "b" })] }), h.deps);

    expect(h.llm.clients[1]?.inputs[0]?.rememberedFacts).toEqual([]);
  });
});

describe("history window", () => {
  test("carries the last 30 steps, not the whole run", async () => {
    // Alternating directions keep every step distinct, so the window holds
    // steps rather than the loop guard's warnings.
    const script: Action[] = Array.from({ length: 40 }, (_, step) => ({
      type: "swipe",
      direction: step % 2 === 0 ? "up" : "down",
    }));
    const h = harness(script, [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 40 })] }), h.deps);

    const last = h.llm.clients[0]?.inputs.at(-1)?.historySummary ?? "";
    const numbered = last.split("\n").filter((line) => /^\d+\. /.test(line));
    expect(numbered).toHaveLength(30);
    // History numbers steps from 1, so line 39 is the zero-based index 38 —
    // even, hence "up". Line 9 has just aged out of the window.
    expect(numbered.at(-1)).toBe("39. swipe up");
    expect(numbered.at(0)).toBe("10. swipe down");
  });
});

describe("screen signature", () => {
  test("labels each history line with the activity the step acted on", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED], [LOGIN_XML, HOME_XML]);
    h.adb.activities = [".LoginActivity", ".HomeActivity"];

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[1]?.historySummary).toBe("1. [.LoginActivity] tap [1]");
  });

  test("names the screen the decision was made on, not the one it navigated to", async () => {
    const h = harness(
      [{ type: "tap", ref: 1 }, { type: "tap", ref: 1 }, FINISH_PASSED],
      [LOGIN_XML, HOME_XML],
    );
    h.adb.activities = [".LoginActivity", ".HomeActivity"];

    await runScenario(scenario(), h.deps);

    const history = h.llm.clients[0]?.inputs[2]?.historySummary ?? "";
    expect(history).toContain("1. [.LoginActivity] tap [1]");
    expect(history).toContain("2. [.HomeActivity] tap [1]");
  });

  test("falls back to the unlabelled format when the device cannot report one", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED], [LOGIN_XML, HOME_XML]);
    h.adb.activities = [""];

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[1]?.historySummary).toBe("1. tap [1]");
  });

  test("falls back when the driver cannot report a screen label at all", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED], [LOGIN_XML, HOME_XML]);
    // A driver that omits the optional method entirely, rather than one that
    // implements it and returns "".
    const driver: Driver = {
      dumpUi: () => h.adb.dumpUi(),
      tap: (x, y) => h.adb.tap(x, y),
      typeText: (text) => h.adb.typeText(text),
      swipe: (direction) => h.adb.swipe(direction),
      keyevent: (key) => h.adb.keyevent(key),
      screencap: (destPath) => h.adb.screencap(destPath),
      reset: async () => {},
    };

    await runScenario(scenario(), {
      ...h.deps,
      openDriver: async () => ({ driver, close: async () => {} }),
    });

    expect(h.llm.clients[0]?.inputs[1]?.historySummary).toBe("1. tap [1]");
  });

  test("keeps the failure note alongside the signature", async () => {
    const h = harness([{ type: "tap", ref: 99 }, FINISH_PASSED], [LOGIN_XML]);
    h.adb.activities = [".LoginActivity"];

    await runScenario(scenario(), h.deps);

    const history = h.llm.clients[0]?.inputs[1]?.historySummary ?? "";
    expect(history).toContain("[.LoginActivity] tap [99] (failed:");
  });
});

describe("loop guard", () => {
  /** The same swipe on a screen that never changes: the classic stall. */
  const STUCK: Action = { type: "swipe", direction: "up" };

  test("stays quiet while the agent is still making progress", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED], [LOGIN_XML, HOME_XML]);

    await runScenario(scenario(), h.deps);

    expect(h.llm.clients[0]?.inputs[1]?.historySummary).not.toContain("WARNING");
  });

  test("warns in the prompt once an action repeats on an identical screen", async () => {
    const h = harness([STUCK], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    const inputs = h.llm.clients[0]?.inputs ?? [];
    // Step 1 is the first sighting; the warning appears only after step 2
    // repeats it.
    expect(inputs[1]?.historySummary).not.toContain("WARNING");
    expect(inputs[2]?.historySummary).toContain("repeated on an identical screen");
  });

  test("does not warn when the same action lands on a different screen", async () => {
    const h = harness(
      [
        { type: "tap", ref: 1 },
        { type: "tap", ref: 1 },
      ],
      [LOGIN_XML, HOME_XML],
    );

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    expect(h.llm.clients[0]?.inputs[2]?.historySummary).not.toContain("WARNING");
  });

  test("does not warn when a different action follows on the same screen", async () => {
    const h = harness([STUCK, { type: "swipe", direction: "down" }], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    expect(h.llm.clients[0]?.inputs[2]?.historySummary).not.toContain("WARNING");
  });

  test("writes the repetition to the step's note only on the third occurrence", async () => {
    const h = harness([STUCK], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    const notes = h.store.case("run-1", "logs-in")?.steps.map((step) => step.note) ?? [];
    expect(notes[0]).toBeNull();
    expect(notes[1]).toBeNull();
    expect(notes[2]).toContain("repeated on an identical screen");
  });

  test("keeps an executor failure in the note alongside the repetition", async () => {
    const h = harness([{ type: "tap", ref: 99 }], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), h.deps);

    const third = h.store.case("run-1", "logs-in")?.steps[2]?.note ?? "";
    expect(third).toContain("no element [99]");
    expect(third).toContain("repeated on an identical screen");
  });

  test("lets the step budget end the case rather than stopping it early", async () => {
    const h = harness([STUCK], [LOGIN_XML]);

    const result = await runScenario(scenario({ cases: [testCase({ maxSteps: 6 })] }), h.deps);

    expect(result.cases[0]?.steps).toBe(6);
    expect(result.cases[0]?.reason).toContain("step budget exhausted");
  });

  test("logs the stall so a stuck run is visible without reading the steps", async () => {
    const lines: string[] = [];
    const h = harness([STUCK], [LOGIN_XML]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 3 })] }), {
      ...h.deps,
      logger: createLogger({ sink: (line) => lines.push(line), level: "debug" }),
    });

    const stall = lines
      .map((line) => JSON.parse(line) as LogEvent)
      .find((event) => event.event === "case.loop_detected");
    expect(stall).toMatchObject({ level: "warn", repeats: 3 });
  });
});

describe("wait", () => {
  test("is cut to 30 seconds, and recorded as it took place", async () => {
    const waits: number[] = [];
    const h = harness([{ type: "wait", ms: 600_000 }, { type: "wait", ms: 1_500 }, FINISH_PASSED]);

    await runScenario(scenario(), {
      ...h.deps,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(waits).toEqual([30_000, 1_500]);
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.action).toEqual({
      type: "wait",
      ms: 30_000,
    });
  });
});

describe("events", () => {
  test("fires in a stable order for a two-step case", async () => {
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    expect(h.events.map((e) => e.type)).toEqual([
      "run_started",
      "case_started",
      "step_started",
      "ui_captured",
      "action_decided",
      "action_executed",
      "step_recorded",
      "step_started",
      "ui_captured",
      "action_decided",
      // A finish action executes nothing, so no action_executed here.
      "step_recorded",
      "case_finished",
      "run_finished",
    ]);
  });

  test("carries the decision's duration on action_decided", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    const decided = h.events.find((e) => e.type === "action_decided");
    expect(decided).toBeDefined();
    expect(
      (decided as Extract<RunEvent, { type: "action_decided" }>).llmDurationMs,
    ).toBeGreaterThanOrEqual(0);
  });

  test("tags every per-case event with its caseId", async () => {
    const h = harness([[FINISH_PASSED], [FINISH_PASSED]]);

    await runScenario(scenario({ cases: [testCase({ id: "a" }), testCase({ id: "b" })] }), h.deps);

    const stepEvents = h.events.filter((e) => e.type === "step_recorded");
    expect(stepEvents.map((e) => (e as { caseId: string }).caseId)).toEqual(["a", "b"]);
  });

  test("omits action_executed when the action could not run", async () => {
    const h = harness([{ type: "tap", ref: 99 }, FINISH_PASSED], [LOGIN_XML]);

    await runScenario(scenario(), h.deps);

    expect(h.events.filter((e) => e.type === "action_executed")).toHaveLength(0);
  });

  test("carries the verdict on case_finished and run_finished", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), h.deps);

    expect(h.events.find((e) => e.type === "case_finished")).toMatchObject({
      caseId: "logs-in",
      status: "passed",
      reason: "greeting is visible",
    });
    expect(h.events.at(-1)).toMatchObject({ type: "run_finished", status: "passed" });
  });

  test("still emits run_finished when a case errors", async () => {
    const h = harness([new Error("boom")]);

    await runScenario(scenario(), h.deps);

    expect(h.events.at(-1)).toMatchObject({ type: "run_finished", status: "failed" });
  });
});

describe("structured logging", () => {
  /** Captures NDJSON lines the way a stderr consumer would read them back. */
  function capture() {
    const lines: string[] = [];
    return {
      logger: createLogger({ sink: (line) => lines.push(line), level: "debug" }),
      events: () => lines.map((line) => JSON.parse(line) as LogEvent),
    };
  }

  test("reports a run from start to verdict, every line tagged with the runId", async () => {
    const log = capture();
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    const events = log.events();
    expect(events.map((e) => e.event)).toContain("run.started");
    expect(events.map((e) => e.event)).toContain("run.finished");
    expect(events.every((e) => e["runId"] === "run-1")).toBe(true);
  });

  test("tags every case line with its caseId", async () => {
    const log = capture();
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    const caseLines = log.events().filter((e) => String(e.event).startsWith("case."));
    expect(caseLines.length).toBeGreaterThan(0);
    expect(caseLines.every((e) => e["caseId"] === "logs-in")).toBe(true);
  });

  test("records the resolved model on case.started", async () => {
    const log = capture();
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario({ cases: [testCase({ model: "case-model" })] }), {
      ...h.deps,
      logger: log.logger,
    });

    expect(log.events().find((e) => e.event === "case.started")).toMatchObject({
      model: "case-model",
    });
  });

  test("records the verdict on case.finished", async () => {
    const log = capture();
    const h = harness([FINISH_PASSED]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    expect(log.events().find((e) => e.event === "case.finished")).toMatchObject({
      level: "info",
      status: "passed",
      reason: "greeting is visible",
    });
  });

  test("warns when an action fails without ending the case", async () => {
    const log = capture();
    const h = harness([{ type: "tap", ref: 99 }, FINISH_PASSED]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    const failure = log.events().find((e) => e.event === "case.action_failed");
    expect(failure).toMatchObject({ level: "warn", index: 0 });
    expect(String(failure?.["error"])).toContain("no element [99]");
  });

  test("logs an errored case at error level", async () => {
    const log = capture();
    const h = harness([new Error("boom")]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    expect(log.events().find((e) => e.event === "case.errored")).toMatchObject({
      level: "error",
      error: "boom",
    });
  });

  test("warns when the step budget runs out", async () => {
    const log = capture();
    const h = harness([{ type: "swipe", direction: "up" }]);

    await runScenario(scenario({ cases: [testCase({ maxSteps: 2 })] }), {
      ...h.deps,
      logger: log.logger,
    });

    expect(log.events().find((e) => e.event === "case.budget_exhausted")).toMatchObject({
      level: "warn",
      maxSteps: 2,
    });
  });

  test("records how long the model took to decide each step", async () => {
    const log = capture();
    const h = harness([{ type: "tap", ref: 1 }, FINISH_PASSED]);

    await runScenario(scenario(), { ...h.deps, logger: log.logger });

    const decisions = log.events().filter((e) => e.event === "case.action_decided");
    expect(decisions).toHaveLength(2);
    for (const decision of decisions) {
      expect(typeof decision["llmDurationMs"]).toBe("number");
      expect(decision["llmDurationMs"] as number).toBeGreaterThanOrEqual(0);
    }
  });

  test("times a decision from its own start, retries included", async () => {
    const log = capture();
    const h = harness([FINISH_PASSED]);
    // Every clock read costs 2s, so one decision spans exactly one interval.
    let ticks = 0;
    const clock = () => {
      const value = ticks * 2_000;
      ticks++;
      return value;
    };

    await runScenario(scenario(), { ...h.deps, logger: log.logger, clock });

    expect(log.events().find((e) => e.event === "case.action_decided")).toMatchObject({
      llmDurationMs: 2_000,
    });
    expect(h.store.case("run-1", "logs-in")?.steps[0]?.llmDurationMs).toBe(2_000);
  });

  test("stays silent when no logger is injected", async () => {
    const h = harness([FINISH_PASSED]);

    const result = await runScenario(scenario(), h.deps);

    expect(result.status).toBe("passed");
  });
});

describe("cancelling a run", () => {
  const twoCases = scenario({
    cases: [testCase({ id: "first" }), testCase({ id: "second" })],
  });

  test("lets go of a decision under way, and starts no further case", async () => {
    const h = harness([FINISH_PASSED]);
    const abort = new AbortController();

    const result = await runScenario(twoCases, {
      ...h.deps,
      signal: abort.signal,
      llm: () => ({
        decide: () => {
          queueMicrotask(() => abort.abort());
          return new Promise((_, reject) => {
            abort.signal.addEventListener("abort", () => reject(new Error("socket closed")));
          });
        },
      }),
    });

    expect(result).toMatchObject({ status: "error", reason: CANCELLED_REASON });
    expect(result.cases.map((one) => one.caseId)).toEqual(["first"]);
    expect(h.store.case("run-1", "first")).toMatchObject({
      status: "error",
      verdictReason: CANCELLED_REASON,
    });
    expect(h.store.runs.get("run-1")?.cases.map((one) => one.caseId)).toEqual(["first"]);
    expect(h.events.at(-1)).toMatchObject({ type: "run_finished", reason: CANCELLED_REASON });
  });

  test("cuts a wait short", async () => {
    const h = harness([{ type: "wait", ms: 60_000 }]);
    const abort = new AbortController();

    const result = await runScenario(scenario(), {
      ...h.deps,
      signal: abort.signal,
      sleep: () => {
        queueMicrotask(() => abort.abort());
        return new Promise(() => {});
      },
    });

    expect(result.reason).toBe(CANCELLED_REASON);
  });

  test("still finishes the recording and closes the session", async () => {
    const recorder = new FakeRecorder();
    const h = harness([FINISH_PASSED], undefined, recorder);
    const abort = new AbortController();
    abort.abort();

    // Cancelled before the first case, so there is nothing to record or close.
    const before = await runScenario(twoCases, { ...h.deps, signal: abort.signal });
    expect(before).toMatchObject({ status: "error", cases: [] });

    const during = new AbortController();
    const result = await runScenario(scenario(), {
      ...h.deps,
      runId: "run-2",
      signal: during.signal,
      llm: () => ({
        decide: async () => {
          during.abort();
          return { type: "tap", ref: 1 };
        },
      }),
    });

    expect(result.cases[0]?.videoPath).not.toBeNull();
  });

  test("keeps a verdict that was already in when the cancellation arrived", async () => {
    const h = harness([FINISH_PASSED]);
    const abort = new AbortController();

    const result = await runScenario(scenario(), {
      ...h.deps,
      signal: abort.signal,
      onEvent: (event) => {
        if (event.type === "case_finished") {
          abort.abort();
        }
      },
    });

    expect(result.status).toBe("passed");
  });
});

describe("expectations", () => {
  const GREETING = { text: "Welcome, Kei" };
  const TAP: Action = { type: "tap", ref: 1 };
  const expecting = (...expectations: Expectation[]) =>
    scenario({ cases: [testCase({ expect: expectations })] });

  test("passes when the model and the screen agree, and records the checks", async () => {
    const h = harness([TAP, FINISH_PASSED]);

    const result = await runScenario(expecting(GREETING), h.deps);

    const checks = [{ expectation: GREETING, met: true }];
    expect(result.cases[0]).toMatchObject({ status: "passed", reason: "greeting is visible" });
    expect(h.store.case("run-1", "logs-in")?.checks).toEqual(checks);
    expect(h.events.find((event) => event.type === "case_finished")).toMatchObject({ checks });
  });

  test("fails a case the model passed on a screen that does not meet them", async () => {
    const h = harness([FINISH_PASSED]);

    const result = await runScenario(expecting(GREETING, { text: "Sign in" }), h.deps);

    expect(result.status).toBe("failed");
    expect(result.cases[0]?.status).toBe("failed");
    expect(result.cases[0]?.reason).toBe(
      'the final screen did not meet: text "Welcome, Kei" (the model reported passed: greeting is visible)',
    );
    expect(h.store.case("run-1", "logs-in")?.checks?.map((check) => check.met)).toEqual([
      false,
      true,
    ]);
  });

  test("does not overturn a model that reported failed", async () => {
    const h = harness([TAP, FINISH_FAILED]);

    const result = await runScenario(expecting(GREETING), h.deps);

    expect(result.cases[0]).toMatchObject({ status: "failed", reason: "no greeting" });
    expect(h.store.case("run-1", "logs-in")?.checks?.[0]?.met).toBe(true);
  });

  test("judges the screen the model finished on, not one that came after", async () => {
    // Dump 1 is the readiness poll and dump 2 the step; a third would be home.
    const h = harness([FINISH_PASSED], [LOGIN_XML, LOGIN_XML, HOME_XML]);
    h.adb.advanceOnDump = true;

    const result = await runScenario(expecting({ text: "Sign in" }), h.deps);

    expect(result.status).toBe("passed");
  });

  test("records nothing when the case ends without a verdict to check", async () => {
    const h = harness([TAP]);

    const result = await runScenario(
      scenario({ cases: [testCase({ expect: [GREETING], maxSteps: 1 })] }),
      h.deps,
    );

    expect(result.cases[0]?.reason).toContain("step budget exhausted");
    expect(h.store.case("run-1", "logs-in")?.checks).toBeUndefined();
  });

  test("keeps them from the model", async () => {
    const h = harness([FINISH_PASSED]);

    await runScenario(expecting({ id: "secret-check" }), h.deps);

    expect(JSON.stringify(h.llm.clients[0]?.inputs)).not.toContain("secret-check");
  });
});
