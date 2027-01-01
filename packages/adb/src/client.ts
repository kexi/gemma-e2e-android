import type { KeyName, SwipeDirection, UiNode } from "@gemma-e2e/core";
import { errorFields, type Logger, noopLogger } from "@gemma-e2e/logger";
import { parseUiDump } from "./parse.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * A command whose stdout is arbitrary bytes. Kept separate from
 * {@link CommandResult} rather than widening `stdout` to a union, so every
 * text-oriented caller keeps a plain `string` and cannot accidentally receive
 * bytes it would have to narrow.
 */
export interface BinaryCommandResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: string;
}

/** Injection seam: tests substitute a recorder, production uses Bun.spawn. */
export type CommandRunner = (
  argv: readonly string[],
  options: { timeoutMs: number },
) => Promise<CommandResult>;

/** The {@link CommandRunner} seam for commands that emit binary stdout. */
export type BinaryCommandRunner = (
  argv: readonly string[],
  options: { timeoutMs: number },
) => Promise<BinaryCommandResult>;

export interface AdbClientOptions {
  serial?: string | undefined;
  adbPath?: string | undefined;
  timeoutMs?: number | undefined;
  run?: CommandRunner | undefined;
  /** Binary-stdout seam, used by `screencap`; defaults alongside `run`. */
  runBinary?: BinaryCommandRunner | undefined;
  /**
   * Puts text on the device's clipboard, which is how text `input text` has no
   * keys for (Japanese, emoji) is entered. Omitted, typing such text fails.
   */
  setClipboard?: ((text: string) => Promise<void>) | undefined;
  /** How long the clipboard may take to reach the device; tests pass 0. */
  clipboardSettleMs?: number | undefined;
  /** Defaults to a no-op, so importing the client never writes on its own. */
  logger?: Logger | undefined;
}

export class AdbError extends Error {
  override readonly name = "AdbError";

  constructor(
    readonly argv: readonly string[],
    readonly result: CommandResult | BinaryCommandResult,
  ) {
    // A binary command that failed prints a diagnostic rather than the payload,
    // so decoding its stdout for the message is safe; the bytes are only kept
    // undecoded on the success path, where they are the file being written.
    const stdout =
      typeof result.stdout === "string" ? result.stdout : new TextDecoder().decode(result.stdout);
    // argv[0] is already the adb binary, so no "adb " prefix is added here --
    // doing so produced messages reading "adb adb shell ...".
    super(
      `${argv.join(" ")} failed (exit ${result.exitCode}): ${
        result.stderr.trim() || stdout.trim()
      }`,
    );
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEVICE_UI_DUMP_PATH = "/sdcard/window_dump.xml";
/**
 * Two, because an animation often ends while the first attempt waits for it.
 * Each failed attempt already costs uiautomator's own ten-second idle wait, so
 * more would stall a run on a screen that never stops moving.
 */
const DUMP_ATTEMPTS = 2;

const KEYCODES: Record<KeyName, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  enter: "KEYCODE_ENTER",
};

/** Swipe as a fraction of screen size, so it works on any display. */
const SWIPE_VECTORS: Record<SwipeDirection, { x1: number; y1: number; x2: number; y2: number }> = {
  // A swipe "up" moves content up, so the finger travels from low on the
  // screen toward the top.
  up: { x1: 0.5, y1: 0.7, x2: 0.5, y2: 0.3 },
  down: { x1: 0.5, y1: 0.3, x2: 0.5, y2: 0.7 },
  left: { x1: 0.8, y1: 0.5, x2: 0.2, y2: 0.5 },
  right: { x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5 },
};

const DEFAULT_SCREEN = { width: 1080, height: 2400 };

/**
 * `adb shell input text` runs through a shell word-splitter: spaces separate
 * arguments unless sent as %s, and the listed metacharacters would otherwise be
 * interpreted. Escaping here rather than quoting the whole string is what the
 * platform's own input command expects.
 */
export function escapeInputText(text: string): string {
  return text.replace(/([\\()<>|;&*~"'`$\][?{}#])/g, "\\$1").replace(/ /g, "%s");
}

/** What the device's virtual keyboard has keys for. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * The emulator answers before the clipboard has reached Android, and nothing
 * reports the arrival, so the paste waits rather than inserting the old text.
 */
const CLIPBOARD_SETTLE_MS = 500;

/** A `%` directly before an `s`, which `input text` would read as a space. */
const LITERAL_PERCENT_S = /(?<=%)(?=s)/;

/**
 * Pulls the activity out of a `dumpsys window` focus line. Both lines name a
 * window as `… pkg/pkg.SomeActivity}`, sometimes with a hash and a session id
 * around it, so the component is matched rather than the whole line split.
 */
const FOCUS_COMPONENT = /\b([A-Za-z][\w.]*)\/([\w.$]+)/;

/**
 * Reduces a `pkg/pkg.MainActivity` component to `.MainActivity`.
 *
 * Why shortened: this string is stamped onto every history line, and the full
 * component would repeat the package on every one of them — tens of tokens per
 * step buying nothing, since a case drives a single app.
 */
export function shortenActivity(pkg: string, activity: string): string {
  const isInPackage = activity.startsWith(`${pkg}.`);
  return isInPackage ? activity.slice(pkg.length) : activity;
}

/**
 * Finds the focused activity in `dumpsys window` output.
 *
 * mCurrentFocus is the window actually taking input and is what changes when a
 * dialog opens over an activity; mFocusedApp is the fallback because
 * mCurrentFocus reads `null` while a transition is in flight, which is common
 * right after a tap. Anything unparseable yields "" — the caller treats the
 * signature as a nicety, not a fact worth failing a step over.
 */
export function parseFocusedActivity(dumpsys: string): string {
  const lines = dumpsys.split("\n");

  for (const key of ["mCurrentFocus", "mFocusedApp"]) {
    // Every matching line is tried, not just the first: a device with more than
    // one display prints one focus line per display, and the secondary ones
    // read `null` while the display the user is looking at names the activity.
    for (const line of lines.filter((candidate) => candidate.includes(key))) {
      const match = FOCUS_COMPONENT.exec(line);
      const isComponent = match !== null && match[1] !== undefined && match[2] !== undefined;
      if (isComponent) {
        return shortenActivity(match[1] as string, match[2] as string);
      }
    }
  }

  return "";
}

/**
 * Builds the `pkg/activity` component `am start -n` expects. A leading dot is
 * the platform's shorthand for "relative to the package", which is expanded
 * here so callers may write either form.
 */
function componentName(pkg: string, activity: string): string {
  const isRelative = activity.startsWith(".");
  return isRelative ? `${pkg}/${pkg}${activity}` : `${pkg}/${activity}`;
}

/**
 * Spawns `argv`, killing it after `timeoutMs`, and hands stdout to `collect`.
 * `stdout: "pipe"` guarantees a stream, but Bun's overload-free signature types
 * it as the union of every mode, so the cast states what the options already
 * fix.
 */
async function spawnAndCollect<T>(
  argv: readonly string[],
  timeoutMs: number,
  collect: (stdout: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<{ exitCode: number; stdout: T; stderr: string }> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });

  const timer = setTimeout(() => {
    proc.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(proc.stdout as ReadableStream<Uint8Array>),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

const defaultRunner: CommandRunner = async (argv, { timeoutMs }) =>
  await spawnAndCollect(argv, timeoutMs, async (stdout) => await new Response(stdout).text());

/**
 * Reads stdout as raw bytes. `.text()` would decode as UTF-8 and replace every
 * byte that is not valid UTF-8 with U+FFFD — which silently corrupts a PNG,
 * starting with its own `89 50 4E 47` magic.
 */
const defaultBinaryRunner: BinaryCommandRunner = async (argv, { timeoutMs }) =>
  await spawnAndCollect(
    argv,
    timeoutMs,
    async (stdout) => new Uint8Array(await new Response(stdout).arrayBuffer()),
  );

export class AdbClient {
  readonly #serial: string | undefined;
  readonly #adbPath: string;
  readonly #timeoutMs: number;
  readonly #run: CommandRunner;
  readonly #runBinary: BinaryCommandRunner;
  readonly #setClipboard: ((text: string) => Promise<void>) | undefined;
  readonly #clipboardSettleMs: number;
  readonly #log: Logger;

  constructor(options: AdbClientOptions = {}) {
    this.#serial = options.serial;
    this.#adbPath = options.adbPath ?? "adb";
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#run = options.run ?? defaultRunner;
    this.#runBinary = options.runBinary ?? defaultBinaryRunner;
    this.#setClipboard = options.setClipboard;
    this.#clipboardSettleMs = options.clipboardSettleMs ?? CLIPBOARD_SETTLE_MS;
    this.#log = options.logger ?? noopLogger;
  }

  /**
   * Logs a failed command and returns the error to throw. Only failures are
   * logged: a run issues an adb call per step per action, and recording the
   * successful ones would bury the one line that explains a broken run.
   */
  #fail(argv: readonly string[], result: CommandResult | BinaryCommandResult): AdbError {
    const error = new AdbError(argv, result);
    this.#log.error("adb.exec_failed", {
      argv: [...argv],
      exitCode: result.exitCode,
      stderr: result.stderr.trim(),
      ...errorFields(error),
    });
    return error;
  }

  /** Full argv for a command, with `-s <serial>` inserted when targeting one device. */
  buildArgv(args: readonly string[]): string[] {
    const serialFlag = this.#serial === undefined ? [] : ["-s", this.#serial];
    return [this.#adbPath, ...serialFlag, ...args];
  }

  async exec(args: readonly string[]): Promise<string> {
    const argv = this.buildArgv(args);
    const result = await this.#run(argv, { timeoutMs: this.#timeoutMs });

    const failed = result.exitCode !== 0;
    if (failed) {
      throw this.#fail(argv, result);
    }

    return result.stdout;
  }

  /** Serials of devices in the `device` state; offline/unauthorized are skipped. */
  async devices(): Promise<string[]> {
    const stdout = await this.exec(["devices"]);

    return stdout
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => line.split(/\s+/))
      .filter((columns) => columns[1] === "device")
      .map((columns) => columns[0] as string);
  }

  /**
   * Dumps the UI tree. uiautomator writes to the device filesystem and prints
   * only a status line, so the XML comes back via a second `cat`.
   */
  async dumpUi(): Promise<UiNode> {
    return parseUiDump(await this.dumpUiXml());
  }

  async dumpUiXml(): Promise<string> {
    const argv = this.buildArgv(["shell", "uiautomator", "dump", DEVICE_UI_DUMP_PATH]);

    for (let attempt = 1; ; attempt++) {
      const result = await this.#run(argv, { timeoutMs: this.#timeoutMs });

      // The exit code alone cannot be trusted: uiautomator exits 0 even when a
      // screen that never goes idle stopped it from dumping, and the file is
      // then still the one from an earlier step. Reading it would hand the
      // model a screen that is no longer there, so only the line printed after
      // a completed write counts.
      const isWritten = result.exitCode === 0 && result.stdout.includes("dumped to:");
      if (isWritten) {
        return await this.exec(["shell", "cat", DEVICE_UI_DUMP_PATH]);
      }

      const isLastAttempt = attempt === DUMP_ATTEMPTS;
      if (isLastAttempt) {
        throw this.#fail(argv, result);
      }
    }
  }

  /**
   * Names the activity currently holding focus, e.g. `.MainActivity`, or `""`
   * when it cannot be determined.
   *
   * Best-effort by design: this is a label on a history line, and an OEM whose
   * dumpsys prints something unexpected — or a device that hiccups on the call
   * — should cost the run a nicer log, not a step. Errors are swallowed here
   * rather than at the call site so every caller gets the same guarantee.
   */
  async focusedActivity(): Promise<string> {
    try {
      // `displays` rather than a bare `dumpsys window`: both carry the focus
      // lines, but the bare dump is the whole window-manager state (~55KB on
      // the project's emulator against ~20KB) pulled over adb once per step.
      // Why not `windows`, which sounds narrower still: on API 35 that
      // subcommand lists the window records without either focus line.
      return parseFocusedActivity(await this.exec(["shell", "dumpsys", "window", "displays"]));
    } catch {
      return "";
    }
  }

  /**
   * Writes a PNG screenshot to `destPath`, byte for byte.
   *
   * Why not `adb shell screencap -p`: the shell allocates a pty on some
   * transports and translates LF into CRLF, which rewrites any 0x0A inside the
   * compressed image data. `exec-out` is a raw stream with no such translation.
   *
   * Why the bytes are never turned into a string: PNG is not text, and any
   * decode step — even a round trip through UTF-8 — destroys it.
   */
  async screencap(destPath: string): Promise<string> {
    const argv = this.buildArgv(["exec-out", "screencap", "-p"]);
    const result = await this.#runBinary(argv, { timeoutMs: this.#timeoutMs });

    const failed = result.exitCode !== 0;
    if (failed) {
      throw this.#fail(argv, result);
    }

    await Bun.write(destPath, result.stdout);
    return destPath;
  }

  async tap(x: number, y: number): Promise<void> {
    await this.exec(["shell", "input", "tap", String(Math.round(x)), String(Math.round(y))]);
  }

  async swipe(
    direction: SwipeDirection,
    given?: { width: number; height: number },
    durationMs = 300,
  ): Promise<void> {
    // Asked on every swipe rather than cached: a rotation swaps the two.
    const screen = given ?? (await this.screenSize());
    const vector = SWIPE_VECTORS[direction];
    await this.exec([
      "shell",
      "input",
      "swipe",
      String(Math.round(vector.x1 * screen.width)),
      String(Math.round(vector.y1 * screen.height)),
      String(Math.round(vector.x2 * screen.width)),
      String(Math.round(vector.y2 * screen.height)),
      String(durationMs),
    ]);
  }

  /**
   * Types into whatever holds focus.
   *
   * A line break is pressed as Enter, never sent inside the text: `adb shell`
   * hands its arguments to a shell on the device, which would run everything
   * after the break as a command of its own.
   */
  async typeText(text: string): Promise<void> {
    const lines = text.split(/\r\n|\r|\n/);
    for (const [index, line] of lines.entries()) {
      const isAfterBreak = index > 0;
      if (isAfterBreak) {
        await this.keyevent("enter");
      }

      // An empty line has nothing to type; an entirely empty text still goes
      // through, so the device reports it as the mistake it is.
      const isBlankLine = line === "" && lines.length > 1;
      if (!isBlankLine) {
        await this.#typeLine(line);
      }
    }
  }

  async #typeLine(line: string): Promise<void> {
    const isTypable = PRINTABLE_ASCII.test(line);
    if (!isTypable) {
      await this.#pasteLine(line);
      return;
    }

    // Sent in pieces that split each "%s", since the device offers no escape
    // for it: "50%sale" would otherwise arrive as "50 ale".
    for (const piece of line.split(LITERAL_PERCENT_S)) {
      await this.exec(["shell", "input", "text", escapeInputText(piece)]);
    }
  }

  /**
   * Enters text through the clipboard.
   *
   * *Why not an input method such as ADBKeyBoard:* it has to be installed and
   * selected on every device, and this project puts no code there.
   */
  async #pasteLine(line: string): Promise<void> {
    const setClipboard = this.#setClipboard;
    if (setClipboard === undefined) {
      throw new Error(
        `cannot type ${JSON.stringify(line)}: adb has no keys for it, and entering it ` +
          "through the clipboard needs an emulator started with -grpc",
      );
    }

    await setClipboard(line);
    await Bun.sleep(this.#clipboardSettleMs);
    await this.exec(["shell", "input", "keyevent", "KEYCODE_PASTE"]);
  }

  async keyevent(key: KeyName): Promise<void> {
    await this.exec(["shell", "input", "keyevent", KEYCODES[key]]);
  }

  /**
   * Launches by explicit component, resolving the LAUNCHER activity first when
   * the caller does not name one.
   *
   * Why not `monkey -c android.intent.category.LAUNCHER`: it drives the app
   * through the event injector, which refuses to run on devices whose keypad
   * profile has no physical keys ("SYS_KEYS has no physical keys but with
   * factor 2.0%", exit 251) — the case on the project's own emulator. Resolving
   * the component and using `am start` reaches the same activity with no
   * dependency on monkey being usable.
   */
  async launchApp(pkg: string, activity?: string): Promise<void> {
    const component =
      activity === undefined ? await this.#resolveLauncher(pkg) : componentName(pkg, activity);
    await this.exec(["shell", "am", "start", "-n", component]);
  }

  /**
   * Asks the package manager for the component an app launches with.
   *
   * `resolve-activity` exits 0 whether or not it found anything, printing
   * "No activity found" on the miss, so the output — not the exit code — is
   * what decides. With `--brief` a hit prints a metadata line followed by the
   * `pkg/activity` component on its own line, which is the last non-empty line.
   */
  async #resolveLauncher(pkg: string): Promise<string> {
    const args = ["shell", "cmd", "package", "resolve-activity", "--brief", pkg];
    const stdout = await this.exec(args);

    const component = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .at(-1);

    const resolved = component !== undefined && component.startsWith(`${pkg}/`);
    if (!resolved) {
      throw this.#fail(this.buildArgv(args), {
        exitCode: 0,
        stdout,
        stderr: `no launcher activity found for ${pkg}`,
      });
    }

    return component;
  }

  async stopApp(pkg: string): Promise<void> {
    await this.exec(["shell", "am", "force-stop", pkg]);
  }

  /**
   * Screen size in pixels, for turning fractional swipe vectors into coordinates.
   *
   * `cur=` in `dumpsys window displays` rather than `wm size`: input
   * coordinates follow the current rotation, and `wm size` keeps reporting the
   * portrait size on a device held sideways. `cur` also reflects a size
   * override, which `wm size` prints on a second line.
   */
  async screenSize(): Promise<{ width: number; height: number }> {
    const stdout = await this.exec(["shell", "dumpsys", "window", "displays"]);
    const match = /\bcur=(\d+)x(\d+)/.exec(stdout);
    if (!match) {
      return DEFAULT_SCREEN;
    }
    return { width: Number(match[1]), height: Number(match[2]) };
  }
}
