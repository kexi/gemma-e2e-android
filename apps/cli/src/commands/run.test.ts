import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, RunStatus, Step } from "@gemma-e2e/core/schema";
import type { ExitCode } from "../exit-codes.ts";
import { runCommand, type RunTiming } from "./run.ts";
import {
  captureContext,
  rejection,
  sseFrame,
  sseResponse,
  withRefusedSseServer,
  withServer,
  withTruncatedSseServer,
} from "../testing.ts";
import { UsageError } from "../usage.ts";

/** Sleeps return immediately, so retry and poll loops run at full speed. */
const FAST: RunTiming = {
  appearDelayMs: 0,
  pollIntervalMs: 0,
  sleep: () => Promise.resolve(),
};

/** How many times `watch` looks for a run before giving up, per RUN_APPEAR_ATTEMPTS. */
const WATCH_APPEAR_LOOKUPS = 20;

function runDoc(overrides: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    scenarioId: "login",
    title: "Login",
    status: "passed",
    verdictReason: null,
    startedAt: "2026-08-02T10:00:00.000Z",
    finishedAt: "2026-08-02T10:01:00.000Z",
    cases: [],
    ...overrides,
  };
}

function stepDoc(overrides: Partial<Step> = {}): Step {
  return {
    runId: "run-1",
    caseId: "valid",
    index: 0,
    action: { type: "tap", ref: 0 },
    uiText: "",
    screenshotPath: null,
    note: null,
    createdAt: "2026-08-02T10:00:30.000Z",
    ...overrides,
  };
}

describe("run get", () => {
  test("exits 0 for a passed run, 1 for a failed one, and 2 for an errored one", async () => {
    const cases: [RunStatus, ExitCode][] = [
      ["passed", 0],
      ["failed", 1],
      ["error", 2],
      ["running", 2],
    ];

    for (const [status, expected] of cases) {
      await withServer(
        () => Response.json({ run: runDoc({ status }) }),
        async (client) => {
          const { context } = captureContext(client);

          expect(await runCommand(["run-1"], context, "get", FAST)).toBe(expected);
        },
      );
    }
  });

  test("retries the 404 a run start has not finished writing yet", async () => {
    let lookups = 0;
    await withServer(
      () => {
        lookups += 1;
        // POST /api/runs answers 202 before the document exists, so a get
        // issued right after it legitimately misses at first.
        const isReady = lookups > 2;
        return isReady
          ? Response.json({ run: runDoc() })
          : Response.json({ error: "no such run" }, { status: 404 });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "get", FAST)).toBe(0);
        expect(out.join("\n")).toContain("run-1");
      },
    );
  });

  test("gives up on a missing run far sooner than watch does, so a typo does not hang", async () => {
    let lookups = 0;
    await withServer(
      () => {
        lookups += 1;
        return Response.json({ error: "no such run" }, { status: 404 });
      },
      async (client) => {
        const { context } = captureContext(client);

        await expect(runCommand(["typo"], context, "get", FAST)).rejects.toThrow("no such run");
        expect(lookups).toBeLessThan(WATCH_APPEAR_LOOKUPS);
      },
    );
  });

  test("prints the run as JSON when --json is given", async () => {
    await withServer(
      () => Response.json({ run: runDoc() }),
      async (client) => {
        const { context, out } = captureContext(client, { json: true });

        await runCommand(["run-1", "--json"], context, "get", FAST);

        expect(JSON.parse(out[0] ?? "")).toMatchObject({ id: "run-1", status: "passed" });
      },
    );
  });
});

describe("run list", () => {
  test("lists the runs the server reports", async () => {
    await withServer(
      () => Response.json({ runs: [runDoc()] }),
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand([], context, "list", FAST)).toBe(0);
        expect(out.join("\n")).toContain("run-1");
      },
    );
  });
});

describe("run start", () => {
  test("prints the new run id and returns without waiting when --watch is absent", async () => {
    await withServer(
      () => Response.json({ runId: "run-9" }, { status: 202 }),
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["login"], context, "start", FAST)).toBe(0);
        expect(out).toEqual(["run-9"]);
      },
    );
  });

  test("sends the scenario id it was given", async () => {
    let body: unknown = null;
    await withServer(
      async (request) => {
        body = await request.json();
        return Response.json({ runId: "run-9" }, { status: 202 });
      },
      async (client) => {
        const { context } = captureContext(client);

        await runCommand(["login"], context, "start", FAST);

        expect(body).toEqual({ scenarioId: "login" });
      },
    );
  });

  test("sends an ad-hoc prompt with its title and model", async () => {
    let body: unknown = null;
    await withServer(
      async (request) => {
        body = await request.json();
        return Response.json({ runId: "run-9" }, { status: 202 });
      },
      async (client) => {
        const { context } = captureContext(client);

        await runCommand(
          ["--prompt", "buy a coffee", "--title", "Coffee", "--model", "gemma"],
          context,
          "start",
          FAST,
        );

        expect(body).toEqual({ prompt: "buy a coffee", title: "Coffee", model: "gemma" });
      },
    );
  });

  test("accepts the scenario id before or after its flags", async () => {
    await withServer(
      () => Response.json({ runId: "run-9" }, { status: 202 }),
      async (client) => {
        const { context, out } = captureContext(client);

        await runCommand(["--json", "login"], context, "start", FAST);
        await runCommand(["login", "--json"], context, "start", FAST);

        // Asserted against the id the stub returns rather than against the
        // first line: comparing the two outputs to each other passes just as
        // happily when both of them are empty. Printed bare rather than as
        // JSON because --json is a global flag, resolved by main into the
        // context -- here it is only along for the ride, as the operand whose
        // placement is under test.
        expect(out).toEqual(["run-9", "run-9"]);
      },
    );
  });

  test("refuses a start with neither a scenario id nor a prompt", async () => {
    await withServer(
      () => Response.json({ runId: "run-9" }, { status: 202 }),
      async (client) => {
        const { context } = captureContext(client);

        await expect(runCommand([], context, "start", FAST)).rejects.toBeInstanceOf(UsageError);
      },
    );
  });

  test("refuses a start that gives both a scenario id and a prompt", async () => {
    await withServer(
      () => Response.json({ runId: "run-9" }, { status: 202 }),
      async (client) => {
        const { context } = captureContext(client);

        await expect(
          runCommand(["login", "--prompt", "buy a coffee"], context, "start", FAST),
        ).rejects.toBeInstanceOf(UsageError);
      },
    );
  });

  test("refuses an empty --prompt instead of starting a run without one", async () => {
    let posted = false;
    await withServer(
      () => {
        posted = true;
        return Response.json({ runId: "run-9" }, { status: 202 });
      },
      async (client) => {
        const { context } = captureContext(client);

        const error = await rejection(runCommand(["--prompt", ""], context, "start", FAST));

        expect(error).toBeInstanceOf(UsageError);
        expect(error.message).toContain("--prompt cannot be empty");
        expect(posted).toBe(false);
      },
    );
  });

  test("treats an empty --prompt as a prompt for the conflict check, not as its absence", async () => {
    let posted = false;
    await withServer(
      () => {
        posted = true;
        return Response.json({ runId: "run-9" }, { status: 202 });
      },
      async (client) => {
        const { context } = captureContext(client);

        // The bug this pins: `--prompt ""` used to read as "no prompt", so the
        // scenario id took over and a run started under a flag the user had
        // typed but never got.
        const error = await rejection(
          runCommand(["login", "--prompt", ""], context, "start", FAST),
        );

        expect(error).toBeInstanceOf(UsageError);
        expect(error.message).toContain("not both");
        expect(posted).toBe(false);
      },
    );
  });

  test("refuses --title and --model on a scenario start instead of dropping them", async () => {
    const cases: [string[], string][] = [
      [["login", "--title", "Mine"], "--title"],
      [["login", "--model", "bogus"], "--model"],
      [["login", "--title", "Mine", "--model", "bogus"], "--title and --model"],
    ];

    for (const [argv, named] of cases) {
      let posted = false;
      await withServer(
        () => {
          posted = true;
          return Response.json({ runId: "run-9" }, { status: 202 });
        },
        async (client) => {
          const { context } = captureContext(client);

          const error = await rejection(runCommand(argv, context, "start", FAST));

          expect(error).toBeInstanceOf(UsageError);
          expect(error.message).toContain(named);
          // The server would have ignored these on the scenario branch, so the
          // run must not have been started at all.
          expect(posted).toBe(false);
        },
      );
    }
  });
});

describe("run start with several scenarios", () => {
  const SCENARIOS = [
    { id: "login", title: "Login", tags: ["web", "smoke"], cases: [] },
    { id: "shop", title: "Shop", tags: ["web"], cases: [] },
    { id: "signup", title: "Sign up", tags: ["android"], cases: [] },
  ];

  /** Gives each scenario asked for a run named after it, ending as `statuses` says. */
  function dashboard(
    statuses: Record<string, RunStatus>,
    posted: unknown[] = [],
    errors: unknown[] = [],
  ) {
    return async (request: Request): Promise<Response> => {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/scenarios") {
        return Response.json({ scenarios: SCENARIOS, errors });
      }
      if (request.method === "POST") {
        const body = (await request.json()) as { scenarioId?: string; scenarioIds?: string[] };
        posted.push(body);
        const runIds = (body.scenarioIds ?? [body.scenarioId]).map((id) => `run-${id}`);
        return Response.json(pathname.endsWith("/batch") ? { runIds } : { runId: runIds[0] }, {
          status: 202,
        });
      }

      const runId = pathname.split("/")[3] ?? "";
      const status = statuses[runId] ?? "passed";
      return pathname.endsWith("/events")
        ? sseResponse([
            sseFrame("run_finished", { type: "run_finished", runId, status, reason: null }),
          ])
        : Response.json({ run: runDoc({ id: runId, title: runId, status }) });
    };
  }

  test("starts one run per scenario, in the order given", async () => {
    const posted: unknown[] = [];
    await withServer(dashboard({}, posted), async (client) => {
      const { context, out } = captureContext(client);

      expect(await runCommand(["shop", "login"], context, "start", FAST)).toBe(0);
      expect(out).toEqual(["run-shop", "run-login"]);
    });
    expect(posted).toEqual([{ scenarioIds: ["shop", "login"] }]);
  });

  test.each([
    [
      ["--tag", "web"],
      ["run-login", "run-shop"],
    ],
    [["-t", "web", "-t", "smoke"], ["run-login"]],
  ])("picks the scenarios that carry every tag in %p", async (argv, runIds) => {
    await withServer(dashboard({}), async (client) => {
      const { context, out } = captureContext(client);

      expect(await runCommand(argv, context, "start", FAST)).toBe(0);
      expect(out).toEqual(runIds);
    });
  });

  test.each<[RunStatus, RunStatus, ExitCode, string]>([
    ["passed", "passed", 0, "2 of 2 runs passed"],
    ["failed", "passed", 1, "1 of 2 runs passed"],
    ["error", "failed", 2, "0 of 2 runs passed"],
  ])("follows every run: %s then %s exits %d", async (login, shop, code, summary) => {
    const statuses = { "run-login": login, "run-shop": shop };
    await withServer(dashboard(statuses), async (client) => {
      const { context, out } = captureContext(client);

      expect(await runCommand(["--tag", "web", "--watch"], context, "start", FAST)).toBe(code);
      expect(out).toEqual([`${login}  run run-login`, `${shop}  run run-shop`, summary]);
    });
  });

  test("writes one report covering every run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gemma-junit-"));
    const path = join(dir, "report.xml");
    try {
      await withServer(dashboard({}), async (client) => {
        const { context } = captureContext(client);
        await runCommand(["login", "shop", "-w", `--junit=${path}`], context, "start", FAST);
      });
      const xml = await Bun.file(path).text();
      expect(xml).toContain('name="run-login"');
      expect(xml).toContain('name="run-shop"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each<[string, unknown[], string]>([
    ["typo", [], "no scenario is tagged typo"],
    ["web", [{ file: "broken.yaml", message: "is not valid YAML" }], "broken.yaml"],
  ])("starts nothing for --tag %s with broken files %p", async (tag, errors, message) => {
    const posted: unknown[] = [];
    await withServer(dashboard({}, posted, errors), async (client) => {
      const { context } = captureContext(client);

      const error = await rejection(runCommand(["--tag", tag], context, "start", FAST));

      expect(error.message).toContain(message);
    });
    expect(posted).toEqual([]);
  });

  test("names the runs a batch had accepted before it failed", async () => {
    await withServer(
      () => Response.json({ error: "store is down", runIds: ["run-login"] }, { status: 500 }),
      async (client) => {
        const { context } = captureContext(client);

        const error = await rejection(runCommand(["login", "shop"], context, "start", FAST));

        expect(error.message).toBe("store is down (already started: run-login)");
      },
    );
  });

  test.each([
    [["login", "--tag", "web"], "cannot be combined"],
    [["--prompt", "buy", "--tag", "web"], "cannot be combined"],
    [["--tag="], "--tag cannot be empty"],
    [["--tag", "web", "--model", "gemma"], "--model"],
  ])("refuses %p", async (argv, message) => {
    await withServer(dashboard({}), async (client) => {
      const { context } = captureContext(client);

      const error = await rejection(runCommand(argv, context, "start", FAST));

      expect(error).toBeInstanceOf(UsageError);
      expect(error.message).toContain(message);
    });
  });
});

describe("run cancel", () => {
  test("asks the server to stop the run", async () => {
    const asked: string[] = [];
    await withServer(
      (request) => {
        asked.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json({ runId: "run-1" }, { status: 202 });
      },
      async (client) => {
        const captured = captureContext(client);
        expect(await runCommand(["run-1"], captured.context, "cancel", FAST)).toBe(0);
        expect(captured.out).toEqual(["cancelling run-1"]);
      },
    );
    expect(asked).toEqual(["POST /api/runs/run-1/cancel"]);
  });

  test("reports a run that has already finished", async () => {
    await withServer(
      () => Response.json({ error: "the run has already finished" }, { status: 409 }),
      async (client) => {
        const captured = captureContext(client);
        const error = await rejection(runCommand(["run-1"], captured.context, "cancel", FAST));
        expect(error.message).toBe("the run has already finished");
      },
    );
  });
});

describe("--junit", () => {
  const finished = (request: Request) => {
    const isEvents = new URL(request.url).pathname.endsWith("/events");
    if (isEvents) {
      return sseResponse([
        sseFrame("run_finished", {
          type: "run_finished",
          runId: "run-1",
          status: "failed",
          reason: "no",
        }),
      ]);
    }
    return request.method === "POST"
      ? Response.json({ runId: "run-1" }, { status: 202 })
      : Response.json({ run: runDoc({ status: "failed", verdictReason: "no" }) });
  };

  test.each([
    ["watch", ["run-1"]],
    ["start", ["login", "--watch"]],
  ])("run %s writes the report and keeps the run's own exit status", async (command, argv) => {
    const dir = await mkdtemp(join(tmpdir(), "gemma-junit-"));
    const path = join(dir, "report.xml");
    try {
      await withServer(finished, async (client) => {
        const { context } = captureContext(client);
        const code = await runCommand([...argv, `--junit=${path}`], context, command, FAST);
        expect(code).toBe(1);
      });
      expect(await Bun.file(path).text()).toContain('<failure message="no" />');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [["login", "--junit=report.xml"], "use --junit with --watch"],
    [["login", "--watch", "--junit="], "--junit needs a file name"],
  ])("refuses %p before starting anything", async (argv, message) => {
    let requests = 0;
    await withServer(
      () => {
        requests += 1;
        return Response.json({});
      },
      async (client) => {
        const { context } = captureContext(client);
        const error = await rejection(runCommand(argv, context, "start", FAST));
        expect(error).toBeInstanceOf(UsageError);
        expect(error.message).toContain(message);
      },
    );
    expect(requests).toBe(0);
  });
});

describe("run watch", () => {
  test("retries while the run has not been written yet, then follows it", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          return sseResponse([
            sseFrame("run_finished", {
              type: "run_finished",
              runId: "run-1",
              status: "passed",
              reason: null,
            }),
          ]);
        }
        lookups += 1;
        // 202 answers before the run document exists, so the first few
        // lookups legitimately miss.
        const isReady = lookups > 3;
        return isReady
          ? Response.json({ run: runDoc() })
          : Response.json({ error: "no such run" }, { status: 404 });
      },
      async (client) => {
        const { context } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(0);
        expect(lookups).toBe(4);
      },
    );
  });

  test("gives up on a run that never appears", async () => {
    let lookups = 0;
    await withServer(
      () => {
        lookups += 1;
        return Response.json({ error: "no such run" }, { status: 404 });
      },
      async (client) => {
        const { context } = captureContext(client);

        await expect(runCommand(["ghost"], context, "watch", FAST)).rejects.toThrow("no such run");
        expect(lookups).toBe(WATCH_APPEAR_LOOKUPS);
      },
    );
  });

  test("prints the timeline and exits with the run's verdict", async () => {
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (!isEvents) {
          return Response.json({ run: runDoc({ status: "running" }) });
        }
        return sseResponse([
          sseFrame("case_started", {
            type: "case_started",
            runId: "run-1",
            caseId: "valid",
            caseRun: { title: "Logs in" },
          }),
          sseFrame("step_recorded", {
            type: "step_recorded",
            runId: "run-1",
            caseId: "valid",
            step: stepDoc({ index: 0, action: { type: "tap", ref: 3 } }),
          }),
          sseFrame("run_finished", {
            type: "run_finished",
            runId: "run-1",
            status: "failed",
            reason: "no login button",
          }),
        ]);
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(1);
        expect(out.join("\n")).toContain("case  valid  Logs in");
        expect(out.join("\n")).toContain("  0  tap [3]");
        expect(out.join("\n")).toContain("failed  run run-1  no login button");
      },
    );
  });

  test("prints every step of a finished run, whose timeline replays as step_recorded alone", async () => {
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (!isEvents) {
          return Response.json({ run: runDoc({ status: "failed" }) });
        }
        // What apps/web/server/app.ts replays for a run that is already over:
        // stored steps arrive as step_recorded, and action_decided -- which
        // only ever exists live -- is nowhere in the stream.
        return sseResponse([
          sseFrame("case_started", {
            type: "case_started",
            runId: "run-1",
            caseId: "valid",
            caseRun: { title: "Logs in" },
          }),
          sseFrame("step_recorded", {
            type: "step_recorded",
            runId: "run-1",
            caseId: "valid",
            step: stepDoc({ index: 0, action: { type: "input_text", ref: 1, text: "demo" } }),
          }),
          sseFrame("step_recorded", {
            type: "step_recorded",
            runId: "run-1",
            caseId: "valid",
            step: stepDoc({ index: 1, action: { type: "tap", ref: 2 } }),
          }),
          sseFrame("run_finished", {
            type: "run_finished",
            runId: "run-1",
            status: "failed",
            reason: "the login failed",
          }),
        ]);
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(1);
        const lines = out.join("\n");
        expect(lines).toContain('  0  input_text [1] "demo"');
        expect(lines).toContain("  1  tap [2]");
      },
    );
  });

  test("prints a live step once even though action_decided and step_recorded both arrive", async () => {
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (!isEvents) {
          return Response.json({ run: runDoc({ status: "running" }) });
        }
        // The order packages/agent/src/run.ts emits for one live step: the
        // decision, then the record of it. Both describe the same action, so
        // exactly one line may reach the terminal.
        return sseResponse([
          sseFrame("action_decided", {
            type: "action_decided",
            runId: "run-1",
            caseId: "valid",
            index: 0,
            action: { type: "tap", ref: 3 },
            llmDurationMs: 500,
          }),
          sseFrame("step_recorded", {
            type: "step_recorded",
            runId: "run-1",
            caseId: "valid",
            step: stepDoc({ index: 0, action: { type: "tap", ref: 3 } }),
          }),
          sseFrame("run_finished", {
            type: "run_finished",
            runId: "run-1",
            status: "passed",
            reason: null,
          }),
        ]);
      },
      async (client) => {
        const { context, out } = captureContext(client);

        await runCommand(["run-1"], context, "watch", FAST);

        const stepLines = out.filter((line) => line.includes("tap [3]"));
        expect(stepLines).toEqual(["    0  tap [3]"]);
      },
    );
  });

  test("suppresses the UI dumps that would flood the terminal", async () => {
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (!isEvents) {
          return Response.json({ run: runDoc({ status: "running" }) });
        }
        return sseResponse([
          sseFrame("ui_captured", {
            type: "ui_captured",
            runId: "run-1",
            caseId: "valid",
            index: 0,
            uiText: "<a very large tree>",
          }),
          sseFrame("run_finished", {
            type: "run_finished",
            runId: "run-1",
            status: "passed",
            reason: null,
          }),
        ]);
      },
      async (client) => {
        const { context, out } = captureContext(client);

        await runCommand(["run-1"], context, "watch", FAST);

        expect(out.join("\n")).not.toContain("a very large tree");
      },
    );
  });

  test("emits one JSON document per event when --json is given", async () => {
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (!isEvents) {
          return Response.json({ run: runDoc({ status: "running" }) });
        }
        return sseResponse([
          sseFrame("ui_captured", { type: "ui_captured", runId: "run-1", uiText: "tree" }),
          sseFrame("run_finished", {
            type: "run_finished",
            runId: "run-1",
            status: "passed",
            reason: null,
          }),
        ]);
      },
      async (client) => {
        const { context, out } = captureContext(client, { json: true });

        await runCommand(["run-1"], context, "watch", FAST);

        // Every event is machine-readable output, including the ones the
        // human-facing renderer suppresses.
        expect(out.map((line) => JSON.parse(line).type)).toEqual(["ui_captured", "run_finished"]);
      },
    );
  });

  test("falls back to polling when the stream ends without a verdict", async () => {
    let polls = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          // Closes after a case, never sending run_finished -- what a server
          // restart mid-run looks like to the client.
          return sseResponse([
            sseFrame("case_started", {
              type: "case_started",
              runId: "run-1",
              caseId: "valid",
              caseRun: { title: "Logs in" },
            }),
          ]);
        }
        polls += 1;
        const isOver = polls > 2;
        return Response.json({
          run: runDoc(
            isOver ? { status: "failed", verdictReason: "timed out" } : { status: "running" },
          ),
        });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(1);
        expect(out.join("\n")).toContain("failed  run run-1  timed out");
      },
    );
  });

  test("falls back to polling when the stream is cut off rather than closed", async () => {
    let lookups = 0;
    await withTruncatedSseServer(
      [
        sseFrame("case_started", {
          type: "case_started",
          runId: "run-1",
          caseId: "valid",
          caseRun: { title: "Logs in" },
        }),
      ],
      () => {
        lookups += 1;
        return Response.json({ run: runDoc({ status: "passed" }) });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        // The stream throws rather than ending, which used to escape watch
        // altogether: the verdict was never reported and the exit status came
        // from the exception instead of from the run.
        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(0);
        expect(out.join("\n")).toContain("case  valid  Logs in");
        expect(out.join("\n")).toContain("passed  run run-1");
        // One lookup for waitForRun, one poll that resolved it.
        expect(lookups).toBe(2);
      },
    );
  });

  test("polls through a server that is still restarting instead of giving up on it", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          return sseResponse([]);
        }
        lookups += 1;
        // The first lookup is watch's own "does this run exist"; the ones
        // after it are the polls. The weather this fallback runs in: the
        // stream dropped because the dashboard was going down, so the first
        // polls hit it on the way back up. A 503 says nothing about the run,
        // so it must not end the loop.
        const isFirst = lookups === 1;
        if (isFirst) {
          return Response.json({ run: runDoc({ status: "running" }) });
        }
        const isBackUp = lookups > 4;
        return isBackUp
          ? Response.json({ run: runDoc({ status: "failed", verdictReason: "one case failed" }) })
          : Response.json({ error: "restarting" }, { status: 503 });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(1);
        expect(out.join("\n")).toContain("failed  run run-1  one case failed");
        // Three polls were 503s and were survived; the fourth answered.
        expect(lookups).toBe(5);
      },
    );
  });

  test("gives up at once when polling says the run is gone, rather than retrying a 404", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          return sseResponse([]);
        }
        lookups += 1;
        // The run existed when watch looked for it and was deleted while the
        // stream was up. Retrying cannot bring it back, so the poll budget --
        // POLL_MAX_ATTEMPTS, half an hour of a held terminal -- must not be
        // spent discovering that repeatedly.
        const isGone = lookups > 1;
        return isGone
          ? Response.json({ error: "no such run" }, { status: 404 })
          : Response.json({ run: runDoc({ status: "running" }) });
      },
      async (client) => {
        const { context } = captureContext(client);

        await expect(runCommand(["run-1"], context, "watch", FAST)).rejects.toThrow("no such run");
        // One lookup for waitForRun, then the single poll whose 404 ended it.
        expect(lookups).toBe(2);
      },
    );
  });

  test("falls back to polling when the stream cannot be opened at all", async () => {
    let lookups = 0;
    await withRefusedSseServer(
      () => {
        lookups += 1;
        // The connection for /events is refused while the run itself is
        // answered: the same restart the other fallbacks cover, arriving a
        // moment earlier. The run is fine, so its verdict must still be
        // reported rather than the refusal escaping as the command's failure.
        const isFirst = lookups === 1;
        return Response.json({
          run: runDoc(isFirst ? { status: "running" } : { status: "passed" }),
        });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(0);
        expect(out.join("\n")).toContain("passed  run run-1");
        // One lookup for waitForRun, one poll that resolved it.
        expect(lookups).toBe(2);
      },
    );
  });

  test("falls back to polling when the stream is refused with a 503", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          // A proxy answering for a dashboard that is on its way back up. It
          // says nothing about the run, so it must not end the watch.
          return Response.json({ error: "restarting" }, { status: 503 });
        }
        lookups += 1;
        const isFirst = lookups === 1;
        return Response.json({
          run: runDoc(
            isFirst
              ? { status: "running" }
              : { status: "failed", verdictReason: "one case failed" },
          ),
        });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(1);
        expect(out.join("\n")).toContain("failed  run run-1  one case failed");
        // One lookup for waitForRun, one poll that resolved it.
        expect(lookups).toBe(2);
      },
    );
  });

  test("keeps polling a queued run instead of reporting a verdict it has not reached", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          return Response.json({ error: "restarting" }, { status: 503 });
        }
        lookups += 1;
        // A batch queued this run behind another, so it sits with an id, a
        // document and no device. Treating that as resolved returned on the
        // first poll and printed a verdict for a run that had not started.
        const isWaiting = lookups <= 2;
        return Response.json({
          run: runDoc(isWaiting ? { status: "queued" } : { status: "passed" }),
        });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(0);
        expect(out.join("\n")).toContain("passed  run run-1");
        // One lookup for waitForRun, one poll still queued, one that resolved
        // it: the middle poll is the one the bug used to end on.
        expect(lookups).toBe(3);
      },
    );
  });

  test("gives up at once when the stream is refused with a 404", async () => {
    let lookups = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          // The run was deleted between watch finding it and asking for its
          // timeline. Polling cannot bring it back, so the fallback must not
          // swallow this the way it swallows a restart.
          return Response.json({ error: "no such run" }, { status: 404 });
        }
        lookups += 1;
        return Response.json({ run: runDoc({ status: "running" }) });
      },
      async (client) => {
        const { context } = captureContext(client);

        // Raised rather than polled through, which main reports as exit 2. The
        // guard against a fallback so eager it swallows every failure.
        await expect(runCommand(["run-1"], context, "watch", FAST)).rejects.toThrow(
          "cannot watch run run-1 (404)",
        );
        // Only waitForRun's lookup: the 404 ended it before any poll.
        expect(lookups).toBe(1);
      },
    );
  });

  test("stops polling a run wedged in running and reports it as unresolved", async () => {
    let polls = 0;
    await withServer(
      (request) => {
        const isEvents = new URL(request.url).pathname.endsWith("/events");
        if (isEvents) {
          // Drops without a verdict, and the run never leaves "running" --
          // an executor killed before it could write one.
          return sseResponse([]);
        }
        polls += 1;
        return Response.json({ run: runDoc({ status: "running" }) });
      },
      async (client) => {
        const { context, err } = captureContext(client);

        expect(await runCommand(["run-1"], context, "watch", FAST)).toBe(2);
        expect(err.join("\n")).toContain("gave up waiting for a verdict");
        // Bounded rather than endless: the exact ceiling is a tuning choice,
        // that it exists at all is the guarantee.
        expect(polls).toBeGreaterThan(1);
        expect(polls).toBeLessThan(10_000);
      },
    );
  });
});

describe("run", () => {
  test("rejects an unknown subcommand and a missing one", async () => {
    const { context } = captureContext(undefined as never);

    await expect(runCommand([], context, "bogus", FAST)).rejects.toBeInstanceOf(UsageError);
    await expect(runCommand([], context, null, FAST)).rejects.toBeInstanceOf(UsageError);
  });

  test("answers --help for a subcommand without contacting the server", async () => {
    const { context } = captureContext(undefined as never);

    const error = await runCommand(["--help"], context, "start", FAST).catch((e: unknown) => e);

    expect((error as { output: string }).output).toContain("Usage: gemma-e2e run start");
  });
});
