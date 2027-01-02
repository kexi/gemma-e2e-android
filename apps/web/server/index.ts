import { join } from "node:path";
import { AdbClient } from "@gemma-e2e/adb";
import { CdpClient, type CdpSession, DEFAULT_DEBUGGING_PORT, endpointOf } from "@gemma-e2e/cdp";
import {
  CANCELLED_REASON,
  CdpRecorder,
  createDriverResolver,
  createGenkitLlmFactory,
  createPersonaReviewer,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  runScenario,
  ScrcpyRecorder,
} from "@gemma-e2e/agent";
import { parseUiFormat } from "@gemma-e2e/core";
import { createLogger, errorFields, parseLogLevel } from "@gemma-e2e/logger";
import { Store } from "@gemma-e2e/store";
import { createApp, serverOptions, type StartRunInput } from "./app.ts";
import { CdpDeviceSource } from "./cdp-device.ts";
import { DEFAULT_EMULATOR_GRPC_TARGET, EmulatorClient } from "./device-stream.ts";
import { listModels } from "./models.ts";
import { RunQueue } from "./queue.ts";

const DEFAULT_PORT = 5175;

const repoRoot = join(import.meta.dir, "..", "..", "..");
const port = Number(process.env["PORT"] ?? DEFAULT_PORT);
const scenariosDir = process.env["SCENARIOS_DIR"] ?? join(repoRoot, "scenarios");
const varDir = process.env["VAR_DIR"] ?? join(repoRoot, "var");
const screenshotsDir = join(varDir, "screenshots");
const videosDir = join(varDir, "videos");
const clientDir = join(import.meta.dir, "..", "dist");
const llmBaseURL = process.env["LLM_BASE_URL"] ?? DEFAULT_BASE_URL;
const chromePort = Number(process.env["CHROME_PORT"] ?? DEFAULT_DEBUGGING_PORT);
// Last resort in the case → scenario → env chain; a scenario that names no
// model anywhere still has to run on something.
const defaultModel = process.env["LLM_MODEL"] ?? DEFAULT_MODEL;
// Same chain, same last-resort role. Unset or unrecognised means `text`, the
// format every run used before the switch existed.
const uiFormatSetting = process.env["UI_FORMAT"];
const defaultUiFormat = parseUiFormat(uiFormatSetting);

// The one place a logger is actually wired to stderr: every package defaults to
// a no-op, so the process entrypoint decides that this run writes NDJSON.
const logger = createLogger({
  level: parseLogLevel(process.env["LOG_LEVEL"]),
  bindings: { service: "web" },
});

// Warned rather than fatal, like the other env reads: a typo must not keep the
// dashboard from booting, but a silent fallback would leave someone comparing
// two runs that both used `text` without knowing it.
const isUnrecognisedUiFormat =
  uiFormatSetting !== undefined &&
  uiFormatSetting.trim() !== "" &&
  uiFormatSetting.trim().toLowerCase() !== defaultUiFormat;
if (isUnrecognisedUiFormat) {
  logger.warn("server.ui_format_unrecognised", { value: uiFormatSetting, using: defaultUiFormat });
}

const store = Store.open();

/** What an abandoned run's document says, so the reader knows why it has no verdict. */
const ORPHAN_REASON = "the server restarted before this run finished";

// Awaited before the app is built, so no request can observe the leftovers.
//
// *Why the sweep exists at all:* the queue is in memory (see `queue.ts`), so a
// restart drops every pending job while its document stays at `queued`, and the
// run that was on the device stays at `running`. Nothing would ever move them
// again -- yet the dashboard renders both as work still coming and the CLI's
// poll waits on them forever. `--watch` makes this the common case, not the
// rare one: every edit to a server file strands whatever was in flight.
//
// *Why not resume them instead:* a queued job is only a scenario id; the device
// it was going to drive is now in whatever state the killed run left it, and
// under `--watch` a resume would relaunch the same batch on every save.
//
// *Why a failure here is logged rather than fatal:* the sweep is bookkeeping
// about runs that are already over. A Firestore that cannot answer it is a
// Firestore the dashboard will report on every request anyway, and refusing to
// boot would take away the page that shows the reader what is wrong.
try {
  const settled = await store.settleOrphanedRuns(ORPHAN_REASON);
  const hasOrphans = settled.length > 0;
  if (hasOrphans) {
    logger.warn("runs.orphans_settled", { count: settled.length, runIds: settled });
  }
} catch (error: unknown) {
  logger.error("runs.orphan_sweep_failed", errorFields(error));
}

// Constructed once and shared: both hold only configuration, and a device or
// model that is missing surfaces as a run with status=error rather than as a
// startup crash, so the dashboard stays usable without hardware attached.
const androidSerial = process.env["ANDROID_SERIAL"];

// grpc-js connects lazily, so an emulator that is absent (or started without
// -grpc) costs nothing here and instead surfaces as a 503 on
// /api/device/status, which the Device page renders as guidance.
const emulatorGrpcTarget = process.env["EMULATOR_GRPC"] ?? DEFAULT_EMULATOR_GRPC_TARGET;
const emulator = new EmulatorClient(emulatorGrpcTarget, { logger });

// The gRPC bridge belongs to the emulator, so a physical device named by its
// serial must not be typed into through it: the text would land on the
// emulator's clipboard and the device would paste whatever it held before.
const isPhysicalDevice = androidSerial !== undefined && !androidSerial.startsWith("emulator-");
const adb = new AdbClient({
  serial: androidSerial,
  ...(isPhysicalDevice ? {} : { setClipboard: (text) => emulator.setClipboard(text) }),
  logger,
});

// On unless explicitly switched off: a recording is the artifact that explains
// a failure nobody watched live, so the useful default is to always have one.
const isRecording = process.env["RECORD_RUNS"] !== "0";
// The same serial adb targets, so both halves follow one device when several
// are attached.
const recorder = isRecording
  ? new ScrcpyRecorder({ videoDir: videosDir, serial: androidSerial, logger })
  : undefined;
// A factory rather than a client: the model is chosen per case, and one Genkit
// instance underneath serves every model a run touches.
const decisionTimeout = process.env["LLM_TIMEOUT_MS"];
const llm = createGenkitLlmFactory({
  baseURL: llmBaseURL,
  timeoutMs: decisionTimeout === undefined ? undefined : Number(decisionTimeout),
  logger,
});
// Unset keeps the reviewer's default. The value bounds how long one review may
// hold a step, so a slower model or more personas per case may need it raised.
//
// ACCESSIBILITY_REVIEW_TIMEOUT_MS is the name from before the feature became
// persona review. It is still read, behind the new name, so an existing .env
// keeps its deadline instead of silently falling back to the default -- the
// failure would only show up as reviews timing out on a slow model.
const personaReviewTimeout =
  process.env["PERSONA_REVIEW_TIMEOUT_MS"] ?? process.env["ACCESSIBILITY_REVIEW_TIMEOUT_MS"];
const reviewPersonas = createPersonaReviewer({
  baseURL: llmBaseURL,
  timeoutMs: personaReviewTimeout === undefined ? undefined : Number(personaReviewTimeout),
});

// Constructed unconditionally and connected lazily, like `adb` above: a
// machine with no Chrome running still boots the dashboard, and a web case
// then fails with a message naming the flag to start it with.
const cdp = new CdpClient({
  endpoint: process.env["CHROME_ENDPOINT"] ?? endpointOf(chromePort),
  logger,
});

// Stated here rather than left to the client's default because the recorder
// needs the same numbers: a container declaring one size while the frames are
// another produces a video that plays stretched or not at all. A scenario's
// own `viewport` overrides the page but not this, so a case that resizes gets
// a letterboxed recording rather than a broken one.
const CHROME_VIEWPORT = { width: 1280, height: 900 } as const;

// Built per session rather than shared like scrcpy's: a screencast belongs to
// one page, so each case's recorder is bound to the page that case opened.
const webRecorder = isRecording
  ? (session: CdpSession) =>
      new CdpRecorder({
        videoDir: videosDir,
        subscribe: (handler) => cdp.onFrames(session, handler),
        ...CHROME_VIEWPORT,
        logger,
      })
  : undefined;

// Resolved per case rather than fixed here, so one scenario may name a
// different platform on each of its cases. The platform halves above are
// long-lived and shared; only the per-case driver is new each time.
const openDriver = createDriverResolver({
  android: { adb, ...(recorder === undefined ? {} : { recorder }) },
  web: { cdp, ...(webRecorder === undefined ? {} : { recorder: webRecorder }) },
});

// One queue for the whole process, because there is one adb device and one CDP
// browser behind it. Two runs in flight would tap the same screen and neither
// verdict would mean anything, so single and batch requests both go through
// here rather than the batch path getting its own serialisation.
const queue = new RunQueue({
  execute: async ({ runId, scenario, onEvent }, signal) => {
    try {
      await runScenario(scenario, {
        openDriver,
        llm,
        reviewPersonas,
        store,
        screenshotDir: screenshotsDir,
        defaultModel,
        defaultUiFormat,
        runId,
        onEvent,
        logger,
        signal,
      });
    } catch (error: unknown) {
      logger.error("run.crashed", { runId, ...errorFields(error) });

      const reason = error instanceof Error ? error.message : String(error);
      // The document is closed out here because `runScenario` did not get to:
      // a crash that escapes it leaves the run at `running` forever, and the
      // history would show it as still in progress long after the process
      // moved on.
      try {
        await store.finishRun(runId, { status: "error", verdictReason: reason });
      } catch (writeError: unknown) {
        logger.error("run.finish_failed", { runId, ...errorFields(writeError) });
      }

      // *Why the emit matters as much as the write:* an SSE client watching
      // this run ends its stream on `run_finished` and on nothing else, so
      // without this it holds the connection open forever waiting for a run
      // that is already dead. It is also what puts the run into
      // `bus.hasFinished`, which is how a client that attaches AFTER the crash
      // learns not to wait either.
      onEvent({ type: "run_finished", runId, status: "error", reason });
    }
  },
  logger,
});

/**
 * Writes the run down, then hands it to the queue.
 *
 * Awaited to the point of durability and no further: the id this run was given
 * has already been promised to a client in a 202, and that id is only useful
 * once `getRun` answers on it. The run's own execution is the queue's problem.
 */
async function startRun({ runId, scenario, onEvent }: StartRunInput): Promise<void> {
  await store.enqueueRun({ id: runId, scenarioId: scenario.id, title: scenario.title });
  queue.enqueue({ runId, scenario, onEvent });
}

/**
 * Cancels a run through the queue.
 *
 * A run taken out before it started has nobody left to close it, so that is
 * done here; one that was running reports its own end.
 */
async function cancelRun(runId: string): Promise<boolean> {
  const outcome = queue.cancel(runId);
  if (outcome === null) {
    return false;
  }

  if (outcome.kind === "removed") {
    await store.finishRun(runId, { status: "error", verdictReason: CANCELLED_REASON });
    outcome.job.onEvent({
      type: "run_finished",
      runId,
      status: "error",
      reason: CANCELLED_REASON,
    });
  }
  return true;
}

const isProduction = await Bun.file(join(clientDir, "index.html")).exists();

// Both are attached, and the page picks. Neither costs anything until it is
// asked for -- grpc-js connects lazily and the browser page opens on first
// use -- so making this a choice at startup would only mean a run on one
// platform could not be watched while the server was configured for the other.
const devices = {
  android: emulator,
  web: new CdpDeviceSource(cdp, {
    ...(process.env["LIVE_VIEW_URL"] === undefined ? {} : { url: process.env["LIVE_VIEW_URL"] }),
    viewport: CHROME_VIEWPORT,
    logger,
  }),
};

const app = createApp({
  store,
  scenariosDir,
  startRun,
  cancelRun,
  screenshotsDir,
  videosDir,
  logger,
  devices,
  listModels: () => listModels({ baseURL: llmBaseURL, logger }),
  ...(isProduction ? { clientDir } : {}),
});

const server = serverOptions(port, app, process.env["SERVER_HOST"]);

logger.info("server.started", {
  port,
  hostname: server.hostname,
  scenariosDir,
  varDir,
  emulatorGrpcTarget,
  chromePort,
  liveViewUrl: process.env["LIVE_VIEW_URL"] ?? null,
  defaultModel,
  defaultUiFormat,
  recording: isRecording,
  firestoreEmulator: process.env["FIRESTORE_EMULATOR_HOST"] ?? null,
  mode: isProduction ? "prod" : "dev",
});

/** Long enough for a healthy teardown, short enough that Ctrl-C still feels like one. */
const SHUTDOWN_TIMEOUT_MS = 3000;

/**
 * Releases what outlives a request before the process goes.
 *
 * The web live view holds a browser context open across the whole session, and
 * `--watch` restarts this file on every edit. Without a teardown each restart
 * strands another context, and a morning's work leaves a browser full of
 * orphaned pages. Only that source owns anything worth releasing -- grpc-js
 * drops its channel with the process -- and a failure is logged rather than
 * raised, since the process is leaving either way.
 */
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // Guarded because a second Ctrl-C while the first teardown is in flight
    // would otherwise close the same context twice.
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    void (async () => {
      try {
        // Bounded: a wedged browser or a gRPC channel that never answers would
        // otherwise hold the process open until something sends SIGKILL, and
        // the point of this handler is that Ctrl-C works.
        await Promise.race([
          devices.web.close(),
          new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
        ]);
      } catch (error) {
        logger.warn("server.shutdown_failed", errorFields(error));
      }
      cdp.close();
      logger.info("server.stopped", { signal });
      process.exit(0);
    })();
  });
}

export default server;
