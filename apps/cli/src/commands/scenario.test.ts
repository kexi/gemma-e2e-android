import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scenarioCommand } from "./scenario.ts";
import { ApiClient, ConnectionError } from "../client.ts";
import { captureContext, rejection, withServer } from "../testing.ts";
import { UsageError } from "../usage.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gemma-cli-scenario-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const VALID = ["title: Login", "cases:", "  - id: valid", "    prompt: log in"].join("\n");

async function write(name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, body, "utf8");
  return path;
}

// `tags` is spelled out although the schema defaults it, because this stub
// answers the network directly and the client does not re-parse what it gets:
// a fixture that omits the key hands the renderers a Scenario the real server
// would never send.
const SCENARIOS = [
  {
    id: "login",
    title: "Login",
    tags: ["smoke"],
    cases: [{ id: "valid", prompt: "log in", maxSteps: 20 }],
  },
];

describe("scenario list", () => {
  test("lists every scenario the server reports", async () => {
    await withServer(
      () => Response.json({ scenarios: SCENARIOS }),
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await scenarioCommand([], context, "list")).toBe(0);
        expect(out.join("\n")).toContain("login  Login  smoke  1");
      },
    );
  });

  test("prints the raw listing when --json is given", async () => {
    await withServer(
      () => Response.json({ scenarios: SCENARIOS }),
      async (client) => {
        const { context, out } = captureContext(client, { json: true });

        await scenarioCommand(["--json"], context, "list");

        expect(JSON.parse(out[0] ?? "")).toEqual(SCENARIOS);
      },
    );
  });
});

describe("scenario files the server could not load", () => {
  const LISTING = {
    scenarios: SCENARIOS,
    errors: [{ file: "broken.yaml", message: "is not valid YAML: bad indent" }],
  };
  const WARNING = "not loaded: broken.yaml: is not valid YAML: bad indent";

  test("are named on stderr beside the listing", async () => {
    await withServer(
      () => Response.json(LISTING),
      async (client) => {
        const { context, out, err } = captureContext(client, { json: true });

        expect(await scenarioCommand(["--json"], context, "list")).toBe(0);
        expect(JSON.parse(out.join("\n"))).toEqual(SCENARIOS);
        expect(err).toEqual([WARNING]);
      },
    );
  });

  test("are named when the scenario asked for is missing", async () => {
    await withServer(
      () => Response.json(LISTING),
      async (client) => {
        const { context, err } = captureContext(client);

        expect(await scenarioCommand(["broken"], context, "get")).toBe(2);
        expect(err).toEqual(["no such scenario: broken", WARNING]);
      },
    );
  });
});

describe("scenario get", () => {
  test("shows the requested scenario and its cases", async () => {
    await withServer(
      () => Response.json({ scenarios: SCENARIOS }),
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await scenarioCommand(["login"], context, "get")).toBe(0);
        expect(out.join("\n")).toContain("id     login");
        expect(out.join("\n")).toContain("valid  log in");
      },
    );
  });

  test("exits 2 with a message when the id is not in the listing", async () => {
    await withServer(
      () => Response.json({ scenarios: SCENARIOS }),
      async (client) => {
        const { context, err } = captureContext(client);

        expect(await scenarioCommand(["ghost"], context, "get")).toBe(2);
        expect(err).toEqual(["no such scenario: ghost"]);
      },
    );
  });

  test("requires an id", async () => {
    await withServer(
      () => Response.json({ scenarios: SCENARIOS }),
      async (client) => {
        const { context } = captureContext(client);

        await expect(scenarioCommand([], context, "get")).rejects.toBeInstanceOf(UsageError);
      },
    );
  });
});

describe("scenario validate", () => {
  /** Nothing listens here, so an answer proves that no server was asked. */
  const offline = () => captureContext(new ApiClient("http://127.0.0.1:1"));

  test("checks every file, reporting the bad ones and the good ones alike", async () => {
    const { context, out, err } = offline();
    const bad = await write("bad.yaml", "title: No cases");
    const good = await write("login.yaml", VALID);

    expect(await scenarioCommand([bad, good], context, "validate")).toBe(2);
    expect(err.join("\n")).toContain(`${bad}: is not a valid scenario`);
    expect(out).toEqual([`valid login  ${good}`]);
  });

  test("passes when every file is valid", async () => {
    const { context, err } = offline();

    expect(await scenarioCommand([await write("a.yaml", VALID)], context, "validate")).toBe(0);
    expect(err).toEqual([]);
  });

  test("reports two files that share an id, which keeps the dashboard from listing any", async () => {
    const { context, err } = offline();
    const first = await write("login.yaml", VALID);
    const second = await write("copy.yaml", `id: login\n${VALID}`);

    expect(await scenarioCommand([first, second], context, "validate")).toBe(2);
    expect(err).toEqual([`${second}: has the same id as ${first} ("login")`]);
  });

  test("needs at least one file", async () => {
    const error = await rejection(scenarioCommand([], offline().context, "validate"));

    expect(error).toBeInstanceOf(UsageError);
  });
});

describe("scenario apply", () => {
  test("creates a scenario the server does not have yet", async () => {
    const path = await write("login.yaml", VALID);
    const methods: string[] = [];

    await withServer(
      (request) => {
        methods.push(request.method);
        return Response.json(
          { scenario: SCENARIOS[0], path: "scenarios/login.yaml" },
          {
            status: 201,
          },
        );
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await scenarioCommand([path], context, "apply")).toBe(0);
        expect(methods).toEqual(["POST"]);
        expect(out.join("\n")).toContain("created login");
      },
    );
  });

  test("updates through PUT when the POST reports the scenario already exists", async () => {
    const path = await write("login.yaml", VALID);
    const methods: string[] = [];

    await withServer(
      (request) => {
        methods.push(request.method);
        const isCreate = request.method === "POST";
        // The server refuses to overwrite through POST because the files are
        // git-managed, so 409 is the signal to edit instead.
        return isCreate
          ? Response.json({ error: 'scenario "login" already exists' }, { status: 409 })
          : Response.json({ scenario: SCENARIOS[0], path: "scenarios/login.yaml" });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await scenarioCommand([path], context, "apply")).toBe(0);
        expect(methods).toEqual(["POST", "PUT"]);
        expect(out.join("\n")).toContain("updated login");
      },
    );
  });

  test("exits 2 without contacting the server when a file is not a valid scenario", async () => {
    const path = await write("broken.yaml", "title: Login\ncases: []");
    let requests = 0;

    await withServer(
      () => {
        requests += 1;
        return Response.json({});
      },
      async (client) => {
        const { context, err } = captureContext(client);

        expect(await scenarioCommand([path], context, "apply")).toBe(2);
        expect(requests).toBe(0);
        expect(err.join("\n")).toContain("at least one case");
      },
    );
  });

  test("exits 2 when the server rejects the scenario", async () => {
    const path = await write("login.yaml", VALID);

    await withServer(
      () => Response.json({ error: "id must be a lowercase slug" }, { status: 400 }),
      async (client) => {
        const { context, err } = captureContext(client);

        expect(await scenarioCommand([path], context, "apply")).toBe(2);
        expect(err.join("\n")).toContain("id must be a lowercase slug");
      },
    );
  });

  test("attempts every file even after one fails, and fails the command overall", async () => {
    const broken = await write("broken.yaml", "not: a scenario");
    const good = await write("login.yaml", VALID);
    let applied = 0;

    await withServer(
      () => {
        applied += 1;
        return Response.json(
          { scenario: SCENARIOS[0], path: "scenarios/login.yaml" },
          {
            status: 201,
          },
        );
      },
      async (client) => {
        const { context, out, err } = captureContext(client);

        expect(await scenarioCommand([broken, good], context, "apply")).toBe(2);
        expect(applied).toBe(1);
        expect(out.join("\n")).toContain("created login");
        expect(err.length).toBe(1);
      },
    );
  });

  /**
   * The counterpart to the invocation-wide rethrow: a verdict the server
   * reached about one scenario is that scenario's problem, so the files after
   * it are still applied and the failure is reported per file rather than
   * ending the run.
   */
  test("keeps a per-file server rejection from stopping the remaining files", async () => {
    const rejected = await write("rejected.yaml", VALID);
    const good = await write("login.yaml", VALID);
    const seen: string[] = [];

    await withServer(
      async (request) => {
        const body = (await request.json()) as { id: string };
        seen.push(body.id);
        const isRejected = body.id === "rejected";
        return isRejected
          ? Response.json({ error: "id must be a lowercase slug" }, { status: 400 })
          : Response.json(
              { scenario: SCENARIOS[0], path: "scenarios/login.yaml" },
              { status: 201 },
            );
      },
      async (client) => {
        const { context, out, err } = captureContext(client);

        expect(await scenarioCommand([rejected, good], context, "apply")).toBe(2);
        expect(seen).toEqual(["rejected", "login"]);
        expect(out.join("\n")).toContain("created login");
        expect(err).toEqual(["id must be a lowercase slug"]);
      },
    );
  });

  /**
   * A server that is not listening is a fact about the invocation, not about
   * the file being applied, so it ends the run instead of being repeated once
   * per file. Thrown rather than printed so main() gives it the same
   * "gemma-e2e:" prefix every other command's failure carries.
   */
  test("stops at the first file when the server cannot be reached at all", async () => {
    const first = await write("login.yaml", VALID);
    const second = await write("shop.yaml", VALID);
    // Port 1 is privileged and unbound, so the connection is refused at once.
    const { context, err } = captureContext(new ApiClient("http://127.0.0.1:1"));

    const error = await rejection(scenarioCommand([first, second], context, "apply"));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(err).toEqual([]);
  });

  test("requires at least one file", async () => {
    await withServer(
      () => Response.json({}),
      async (client) => {
        const { context } = captureContext(client);

        await expect(scenarioCommand([], context, "apply")).rejects.toBeInstanceOf(UsageError);
      },
    );
  });
});

describe("scenario delete", () => {
  test("deletes the named scenario", async () => {
    await withServer(
      (request) => {
        const isDelete = request.method === "DELETE";
        return isDelete
          ? new Response(null, { status: 204 })
          : Response.json({ error: "unexpected" }, { status: 500 });
      },
      async (client) => {
        const { context, out } = captureContext(client);

        expect(await scenarioCommand(["login"], context, "delete")).toBe(0);
        expect(out).toEqual(["deleted login"]);
      },
    );
  });

  test("surfaces the server's error for a scenario that is not there", async () => {
    await withServer(
      () => Response.json({ error: "no such scenario: ghost" }, { status: 404 }),
      async (client) => {
        const { context } = captureContext(client);

        await expect(scenarioCommand(["ghost"], context, "delete")).rejects.toThrow(
          "no such scenario: ghost",
        );
      },
    );
  });
});

describe("scenario", () => {
  test("rejects an unknown subcommand and a missing one", async () => {
    const { context } = captureContext(undefined as never);

    await expect(scenarioCommand([], context, "bogus")).rejects.toBeInstanceOf(UsageError);
    await expect(scenarioCommand([], context, null)).rejects.toBeInstanceOf(UsageError);
  });

  test("answers --help for a subcommand without contacting the server", async () => {
    const { context } = captureContext(undefined as never);

    const error = await scenarioCommand(["--help"], context, "apply").catch((e: unknown) => e);

    expect((error as { output: string }).output).toContain("Usage: gemma-e2e scenario apply");
  });
});
