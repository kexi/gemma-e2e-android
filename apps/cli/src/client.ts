import type { Run, Scenario } from "@gemma-e2e/core/schema";

export const DEFAULT_SERVER = "http://127.0.0.1:5175";

export interface ModelInfo {
  id: string;
}

/** A scenario file the server could not load, and why. */
export interface ScenarioFileError {
  file: string;
  message: string;
}

export interface ScenarioList {
  scenarios: Scenario[];
  /** Absent from a server older than this field. */
  errors?: ScenarioFileError[];
}

export interface DeviceStatus {
  uptimeMs: number | null;
  booted: boolean;
  hardwareConfig: Record<string, string>;
}

export interface CreateRunRequest {
  scenarioId?: string;
  prompt?: string;
  title?: string;
  model?: string;
}

/** An HTTP answer the CLI has to branch on -- 409 drives the apply upsert, 404 the watch retry. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A server that is not listening. Separated from ApiError because there is no
 * status to report and the remedy is different: start the dashboard.
 */
export class ConnectionError extends Error {
  override readonly name = "ConnectionError";

  constructor(
    readonly server: string,
    options?: { cause?: unknown },
  ) {
    super(
      `cannot reach the server at ${server}. Is it running? Start it with \`just launch-web\`.`,
      options,
    );
  }
}

/**
 * A --server / GEMMA_E2E_SERVER value that is not a URL at all. Separated from
 * ConnectionError because no amount of starting the dashboard fixes it, and the
 * request is refused before it is attempted.
 */
export class InvalidServerError extends Error {
  override readonly name = "InvalidServerError";

  constructor(readonly server: string) {
    // Why not UsageError: that class appends "Try '<command path>' --help",
    // and the path it carries is the subcommand that happened to be typed
    // ("run list"). --server is a global flag, so that hint would point at a
    // help page which does not document it -- misdirection on top of the
    // mistake. main's fallback branch already prints "gemma-e2e: <msg>" and
    // exits 2, which is the GNU shape this needs without the wrong hint.
    super(
      `invalid --server value ${JSON.stringify(server)}: not a URL. ` +
        `Give an absolute URL with a scheme, e.g. \`--server=${DEFAULT_SERVER}\`.`,
    );
  }
}

export class ApiClient {
  readonly #server: string;

  constructor(server: string) {
    // Trailing slashes are stripped once here so every path below can be
    // written as an absolute "/api/..." without doubling the separator.
    this.#server = server.replace(/\/+$/, "");
  }

  get server(): string {
    return this.#server;
  }

  url(path: string): string {
    return `${this.#server}${path}`;
  }

  /**
   * Bare fetch with only the connection failure translated. Callers that need
   * the raw Response (SSE, 204, 409 probing) use this; the rest use #json.
   */
  async fetch(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(this.url(path), init);
    } catch (cause) {
      throw new ConnectionError(this.#server, { cause });
    }
  }

  /**
   * A 2xx is not a promise of JSON: a proxy or a wrong port answers 200 with an
   * HTML login page, and `res.json()` then throws a bare SyntaxError that main's
   * report() prints as "gemma-e2e: Unexpected token '<'" -- a parser's complaint
   * where the user needs to be told the address is answering with something
   * other than the API. Wrapped in ApiError so it reads like every other server
   * failure and carries the status that names the culprit.
   *
   * *Why not tolerate an empty body here too:* the one endpoint that answers 204
   * is DELETE /api/scenarios/:id, and deleteScenario reads its status directly
   * rather than coming through here. Every path below expects a document, so a
   * 2xx with nothing in it is as broken as a 2xx with HTML in it.
   */
  async #json<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? "GET";
    const res = await this.fetch(path, init);
    if (!res.ok) {
      throw await toApiError(res, method, path);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new ApiError(
        res.status,
        `${method} ${path} answered ${res.status} but not JSON. ` +
          `Is ${this.#server} the dashboard, and not a proxy in front of it?`,
      );
    }
  }

  listScenarios(): Promise<ScenarioList> {
    return this.#json("/api/scenarios");
  }

  createScenario(scenario: Scenario): Promise<{ scenario: Scenario; path: string }> {
    return this.#json("/api/scenarios", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(scenario),
    });
  }

  updateScenario(scenario: Scenario): Promise<{ scenario: Scenario; path: string }> {
    return this.#json(`/api/scenarios/${encodeURIComponent(scenario.id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(scenario),
    });
  }

  /** Answers 204 with no body, so the status is read directly rather than parsed. */
  async deleteScenario(id: string): Promise<void> {
    const path = `/api/scenarios/${encodeURIComponent(id)}`;
    const res = await this.fetch(path, { method: "DELETE" });
    if (!res.ok) {
      throw await toApiError(res, "DELETE", path);
    }
  }

  listRuns(): Promise<{ runs: Run[] }> {
    return this.#json("/api/runs");
  }

  getRun(id: string): Promise<{ run: Run }> {
    return this.#json(`/api/runs/${encodeURIComponent(id)}`);
  }

  createRun(body: CreateRunRequest): Promise<{ runId: string }> {
    return this.#json("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** One run per id, queued in the order given; an unknown id starts none of them. */
  createRunBatch(scenarioIds: string[]): Promise<{ runIds: string[] }> {
    return this.#json("/api/runs/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioIds }),
    });
  }

  cancelRun(id: string): Promise<{ runId: string }> {
    return this.#json(`/api/runs/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  }

  listModels(): Promise<{ models: ModelInfo[] }> {
    return this.#json("/api/models");
  }

  getDevice(): Promise<{ device: DeviceStatus }> {
    return this.#json("/api/device/status");
  }
}

/**
 * The API reports failures as `{ error }`, so the body is preferred over a
 * synthesized message. Falls back when the body is absent or not JSON, which
 * is what a proxy or a wrong port returns.
 */
async function toApiError(res: Response, method: string, path: string): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown; runIds?: unknown };
  const detail = typeof body.error === "string" ? body.error : null;
  // A batch can fail partway. The runs it did accept will still happen, and
  // these ids are the only way to follow or cancel them.
  const accepted = Array.isArray(body.runIds) ? body.runIds : [];
  const started = accepted.length === 0 ? "" : ` (already started: ${accepted.join(", ")})`;
  return new ApiError(
    res.status,
    `${detail ?? `${method} ${path} failed (${res.status})`}${started}`,
  );
}

/**
 * Resolution order: flag, then environment, then the dashboard's default port.
 * The chosen value is checked here rather than at request time so a typo is
 * reported as the mistake it is, instead of surfacing as "is the server
 * running?" from the fetch that could never have been addressed.
 */
export function resolveServer(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.GEMMA_E2E_SERVER;
  const hasEnv = fromEnv !== undefined && fromEnv !== "";
  const server = flag ?? (hasEnv ? fromEnv : DEFAULT_SERVER);

  // Why not URL.parse: it is a recent addition, and the repository pins bun
  // through the flake without any package declaring an engines floor. The
  // constructor plus a catch has been there since forever, needs no version
  // claim, and rejects exactly the same set of values.
  let parsed: URL;
  try {
    parsed = new URL(server);
  } catch {
    throw new InvalidServerError(server);
  }

  // Why not accept any parseable URL: "mailto:x" and "ftp://host" parse
  // cleanly but fetch cannot address them, so they would fail later with a
  // message about the server being down. Kept to a scheme check rather than
  // host/port rules, so private hostnames, default ports, and trailing
  // slashes all pass untouched.
  const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!isHttp) {
    throw new InvalidServerError(server);
  }

  return server;
}
