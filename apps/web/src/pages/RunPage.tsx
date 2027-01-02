import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Avatar from "@mui/material/Avatar";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import LinearProgress from "@mui/material/LinearProgress";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ReplayIcon from "@mui/icons-material/Replay";
import type { CaseRun, CaseStatus, Check, Run, RunStatus, Step } from "@gemma-e2e/core/schema";
import {
  cancelRun,
  createRun,
  type CreateRunRequest,
  fetchRun,
  screenshotUrl,
  videoUrl,
} from "../api.ts";
import { actionIcon, describeAction, StatusChip } from "../status.tsx";
import { CheckList } from "../CheckList.tsx";
import { DeviceLiveView } from "../DeviceLiveView.tsx";
import { PersonaReviewDetails } from "../PersonaReviewDetails.tsx";
import { formatDateTime, formatTime } from "../i18n.ts";
import { useI18n } from "../I18nProvider.tsx";
import { rerunRequest } from "../rerun.ts";
import { nextRunStatus, type StatusSignal } from "../runStatus.ts";
import { useDevicePlatform } from "../useDevicePlatform.ts";
import { UiTreeDetails } from "../UiTreeDetails.tsx";
import { useDirectionalNavigate } from "../viewTransition.ts";

interface CaseStarted {
  type: "case_started";
  caseId: string;
  caseRun: CaseRun;
}

interface StepRecorded {
  type: "step_recorded";
  caseId: string;
  step: Step;
}

interface CaseFinished {
  type: "case_finished";
  caseId: string;
  /** A case never waits, so `queued` cannot arrive here and cannot be stored. */
  status: CaseStatus;
  reason: string | null;
  /** Absent on a replayed event from a case recorded before videos existed. */
  videoPath?: string | null;
  checks?: Check[];
}

interface RunFinished {
  type: "run_finished";
  status: RunStatus;
  reason: string | null;
}

type LiveEvent = CaseStarted | StepRecorded | CaseFinished | RunFinished | { type: string };

/** Cases keyed by id so replayed and live copies of one event are idempotent. */
type CaseMap = Map<string, CaseRun>;

function upsertCase(cases: CaseMap, caseRun: CaseRun): CaseMap {
  const next = new Map(cases);
  const existing = next.get(caseRun.caseId);
  // Steps already received are kept: case_started replays with an empty list,
  // and a live case_started can arrive after its own first steps.
  next.set(caseRun.caseId, { ...caseRun, steps: existing?.steps ?? caseRun.steps });
  return next;
}

function appendStep(cases: CaseMap, caseId: string, step: Step): CaseMap {
  const next = new Map(cases);
  const existing = next.get(caseId);
  const steps = (existing?.steps ?? []).filter((s) => s.index !== step.index);
  const merged = [...steps, step].sort((a, b) => a.index - b.index);

  next.set(
    caseId,
    existing === undefined ? placeholderCase(caseId, merged) : { ...existing, steps: merged },
  );
  return next;
}

/** A step can outrun its case_started; this keeps the timeline visible anyway. */
function placeholderCase(caseId: string, steps: Step[]): CaseRun {
  return {
    runId: "",
    caseId,
    order: Number.MAX_SAFE_INTEGER,
    title: caseId,
    prompt: "",
    model: "",
    status: "running",
    verdictReason: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    videoPath: null,
    steps,
  };
}

function finishCase(cases: CaseMap, event: CaseFinished): CaseMap {
  const next = new Map(cases);
  const existing = next.get(event.caseId) ?? placeholderCase(event.caseId, []);
  next.set(event.caseId, {
    ...existing,
    status: event.status,
    verdictReason: event.reason,
    // Kept when the event omits it, so a replay cannot erase a path the
    // initial fetch already supplied.
    videoPath: event.videoPath ?? existing.videoPath,
    ...(event.checks === undefined ? {} : { checks: event.checks }),
  });
  return next;
}

/**
 * Keeps the tail of a growing list in view while `active`, and stops the moment
 * the user scrolls up to read back.
 *
 * The returned ref goes on a zero-height sentinel at the end of the list. Its
 * visibility is what "the user is at the bottom" means -- not a scrollTop
 * arithmetic, which would have to know which ancestor actually scrolls and would
 * be wrong the moment the layout changes. `root: null` still works inside the
 * workbench's own scroller, because the observer intersects against every
 * clipping ancestor, not just the viewport.
 *
 * `revision` is any value that changes when content is appended; the effect
 * re-runs on it rather than on the list itself so a re-render that changed
 * nothing cannot yank the scroll.
 */
function useFollowTail(active: boolean, revision: number) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  // A ref, not state: nothing renders differently when the user leaves the
  // tail, so a setState here would only cost a render per scroll.
  const isFollowingRef = useRef(true);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (sentinel === null) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        // The last entry is the current state; a burst of appended steps can
        // coalesce several crossings into one callback.
        const latest = entries.at(-1);
        if (latest === undefined) {
          return;
        }
        isFollowingRef.current = latest.isIntersecting;
      },
      // Bottom margin, so the tail is still "in view" just after it scrolls off
      // and a step that lands mid-animation does not drop the follow.
      { rootMargin: "0px 0px 160px 0px" },
    );
    observer.observe(sentinel);

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const shouldFollow = active && isFollowingRef.current && sentinel !== null;
    if (!shouldFollow) {
      return;
    }

    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    sentinel.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "end" });
  }, [active, revision]);

  return sentinelRef;
}

export function RunPage() {
  const { id } = useParams<{ id: string }>();
  const [run, setRun] = useState<Run | null>(null);
  const [cases, setCases] = useState<CaseMap>(new Map());
  const [status, setStatus] = useState<RunStatus | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const navigate = useDirectionalNavigate();
  const { t, locale } = useI18n();
  // The same choice the Device page holds, so switching there is still in
  // effect when a run is opened. No picker here: beside a running case the
  // interesting screen is the one it is driving, and the Device page is one
  // click away for anything else.
  const [livePlatform] = useDevicePlatform();

  useEffect(() => {
    if (id === undefined) {
      return;
    }

    // A different run means a different timeline; without this the previous
    // run's cases would linger until the new stream replayed over them.
    setRun(null);
    setCases(new Map());
    setStatus(null);
    setReason(null);
    setError(null);
    setIsCancelling(false);
    setCancelError(null);
    setIsStarting(false);
    setStartError(null);

    let cancelled = false;

    fetchRun(id)
      .then((body) => {
        if (cancelled) {
          return;
        }
        setRun(body.run);
        setStatus(body.run.status);
        setReason(body.run.verdictReason);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });

    // The stream replays every case and step already recorded before switching
    // to live delivery, so it is the single source of the timeline.
    const source = new EventSource(`/api/runs/${encodeURIComponent(id)}/events`);

    const handle = (message: MessageEvent<string>) => {
      const event = JSON.parse(message.data) as LiveEvent;

      // Applied for every event, before the per-type handling below, so a
      // queued run leaves the "Waiting for the device" state on the first sign
      // of work rather than only when the verdict lands.
      setStatus((current) => nextRunStatus(current, event as StatusSignal) ?? current);

      if (event.type === "case_started") {
        const { caseRun } = event as CaseStarted;
        setCases((current) => upsertCase(current, caseRun));
      }

      if (event.type === "step_recorded") {
        const { caseId, step } = event as StepRecorded;
        setCases((current) => appendStep(current, caseId, step));
      }

      if (event.type === "case_finished") {
        const finished = event as CaseFinished;
        setCases((current) => finishCase(current, finished));
      }

      if (event.type === "run_finished") {
        const finished = event as RunFinished;
        // The status itself came from `nextRunStatus` above; only the verdict
        // text and the close are left to do here.
        setReason(finished.reason);
        source.close();
      }
    };

    // Every frame the server sends carries an `event:` name, so the default
    // "message" listener never fires; each name is registered explicitly.
    // `run_started` is registered even though it carries nothing this page
    // renders: it is what tells a page opened on a queued run that its turn has
    // come, and without it the rail would show `running` while this pane still
    // said the run was waiting.
    source.addEventListener("run_started", handle);
    source.addEventListener("case_started", handle);
    source.addEventListener("step_recorded", handle);
    source.addEventListener("case_finished", handle);
    source.addEventListener("run_finished", handle);
    // No `onerror` handler: EventSource reconnects by itself after a dropped
    // connection, and the server replays the whole timeline to whoever attaches,
    // which the keyed upserts above absorb. Closing here would freeze the page
    // on the first network blip.

    return () => {
      cancelled = true;
      source.close();
    };
  }, [id]);

  // The view transition swaps the pane's contents but does not move focus, so
  // the rail button the user clicked would keep it and a screen reader would
  // never announce the run.
  useEffect(() => {
    headingRef.current?.focus();
  }, [run?.id]);

  // Stays in the cancelling state once the server has taken the request: the
  // run ends a moment later, and its event is what removes the button.
  async function cancel(runId: string) {
    setIsCancelling(true);
    setCancelError(null);
    try {
      await cancelRun(runId);
    } catch (cause) {
      setIsCancelling(false);
      setCancelError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function runAgain(request: CreateRunRequest) {
    setIsStarting(true);
    setStartError(null);
    try {
      const { runId } = await createRun(request);
      navigate(`/runs/${runId}`, "forward");
    } catch (cause) {
      setIsStarting(false);
      setStartError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const isRunning = status === "running";
  const isQueued = status === "queued";
  const ordered = [...cases.values()].sort((a, b) => a.order - b.order);
  // Counts rather than the map itself: this is exactly the "something was
  // appended" signal, so a case merely changing status cannot trigger a scroll.
  const appendCount = ordered.reduce(
    (total, caseRun) => total + caseRun.steps.length,
    ordered.length,
  );
  // Above the early returns below, so the hook order holds across the loading,
  // error, and loaded renders.
  const tailRef = useFollowTail(isRunning, appendCount);

  if (error !== null) {
    return <Alert severity="error">{error}</Alert>;
  }
  if (run === null) {
    return <CircularProgress size={24} />;
  }

  const isOver = !isRunning && !isQueued;
  const again = isOver ? rerunRequest(run, ordered) : null;

  return (
    <Stack spacing={3}>
      <Box>
        <Button
          size="small"
          startIcon={<ArrowBackIcon />}
          onClick={() => navigate("/", "backward")}
          sx={{ mb: 1, ml: -1 }}
        >
          {t.run.back}
        </Button>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
          <Typography variant="h5" component="h1" ref={headingRef} tabIndex={-1}>
            {run.title}
          </Typography>
          {status !== null && <StatusChip status={status} />}
          {(isRunning || isQueued) && (
            <Button
              size="small"
              color="error"
              disabled={isCancelling}
              onClick={() => void cancel(run.id)}
            >
              {isCancelling ? t.run.cancelling : t.run.cancel}
            </Button>
          )}
          {again !== null && (
            <Button
              size="small"
              startIcon={<ReplayIcon />}
              disabled={isStarting}
              onClick={() => void runAgain(again)}
            >
              {t.run.runAgain}
            </Button>
          )}
        </Stack>
        <Typography variant="caption" color="text.secondary">
          {run.scenarioId} · {t.common.caseCount(ordered.length)} ·{" "}
          {t.run.started(formatDateTime(run.startedAt, locale))}
        </Typography>
        {cancelError !== null && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {t.run.cancelFailed(cancelError)}
          </Alert>
        )}
        {startError !== null && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {t.run.runAgainFailed(startError)}
          </Alert>
        )}
        {reason !== null && (
          <Alert severity={status === "passed" ? "success" : "warning"} sx={{ mt: 2 }}>
            {reason}
          </Alert>
        )}
      </Box>

      {/* Why not a LinearProgress here too: an indeterminate bar says work is
          under way, and a queued run has not been given a device yet. The bar
          would be indistinguishable from a run that is genuinely stepping,
          which is the one thing the reader is trying to tell apart. `polite`
          because the run switching to running is worth hearing without
          interrupting whatever is being read. */}
      {isQueued && (
        <Typography color="text.secondary" aria-live="polite">
          {t.run.waitingForDevice}
        </Typography>
      )}

      {isRunning && <LinearProgress />}

      <Stack direction={{ xs: "column", lg: "row" }} spacing={3} sx={{ alignItems: "flex-start" }}>
        <Stack spacing={1} sx={{ flexGrow: 1, minWidth: 0, width: "100%" }}>
          {ordered.map((caseRun, position) => (
            // The first case is above the fold, where deferring rendering costs
            // more than it saves: the browser would evaluate its visibility
            // boundary before it could paint anything at all.
            <CaseAccordion key={caseRun.caseId} caseRun={caseRun} deferred={position > 0} />
          ))}
          {/* Queued is excluded as well as running: a run that has not started
              has recorded nothing yet, and "No cases were recorded" reads as a
              finished run that produced nothing. */}
          {ordered.length === 0 && !isRunning && !isQueued && (
            <Typography color="text.secondary">{t.run.noCases}</Typography>
          )}
          {/* The follow-tail sentinel. A plain div outside any `.deferred-case`,
              so its position is real geometry the observer can trust rather than
              a `contain-intrinsic-size` estimate. */}
          <div ref={tailRef} aria-hidden="true" />
        </Stack>

        {/* Unmounted the moment the run ends, which is what closes the socket
            and releases the emulator-side encoder. The finished timeline keeps
            each step's stored screenshot, so nothing is lost by dropping it. */}
        {isRunning && (
          <Box
            sx={{
              width: { xs: "100%", lg: 320 },
              flexShrink: 0,
              position: { lg: "sticky" },
              top: { lg: 0 },
            }}
          >
            <Typography variant="subtitle2" gutterBottom>
              {t.run.liveScreen}
            </Typography>
            <DeviceLiveView platform={livePlatform} maxHeight="60vh" showHint={false} />
          </Box>
        )}
      </Stack>
    </Stack>
  );
}

function CaseAccordion({ caseRun, deferred }: { caseRun: CaseRun; deferred: boolean }) {
  // Open while it is the case being worked on, and after a failure, which are
  // the two moments the steps are worth reading.
  const startsOpen = caseRun.status !== "passed";
  const { t, locale } = useI18n();

  return (
    <Accordion
      className={deferred ? "deferred-case" : undefined}
      defaultExpanded={startsOpen}
      variant="outlined"
      disableGutters
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: "center", flexWrap: "wrap", width: "100%" }}
        >
          <StatusChip status={caseRun.status} />
          <Typography variant="subtitle1">{caseRun.title}</Typography>
          {caseRun.model !== "" && <Chip size="small" variant="outlined" label={caseRun.model} />}
          {/* Absent on runs recorded before the switch, which all ran on text;
              labelling them would claim a choice nobody made. */}
          {caseRun.uiFormat !== undefined && (
            <Chip size="small" variant="outlined" label={t.run.uiFormat[caseRun.uiFormat]} />
          )}
          <Typography variant="caption" color="text.secondary">
            {t.run.stepCount(caseRun.steps.length)}
          </Typography>
        </Stack>
      </AccordionSummary>

      <AccordionDetails>
        <Stack spacing={2}>
          {caseRun.prompt !== "" && <Typography variant="body2">{caseRun.prompt}</Typography>}
          {caseRun.verdictReason !== null && (
            <Alert severity={caseRun.status === "passed" ? "success" : "warning"}>
              {caseRun.verdictReason}
            </Alert>
          )}
          {caseRun.checks !== undefined && <CheckList checks={caseRun.checks} />}

          {/* Only once the case is over: scrcpy finalises the mp4 on stop, so a
              player pointed at the file mid-case would find no index to seek by. */}
          {caseRun.videoPath !== null && caseRun.status !== "running" && (
            <Box>
              <Typography variant="subtitle2" gutterBottom>
                {t.run.recording}
              </Typography>
              <Box
                component="video"
                controls
                preload="metadata"
                src={videoUrl(caseRun.videoPath)}
                sx={{ width: "100%", maxWidth: 360, borderRadius: 1, display: "block" }}
              />
            </Box>
          )}

          {caseRun.steps.map((step, position) => (
            // Same reasoning as the case list: only the steps that cannot be in
            // the opening viewport are worth deferring.
            <Card
              key={step.index}
              className={position > 0 ? "deferred-step" : undefined}
              variant="outlined"
            >
              <CardContent>
                <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start" }}>
                  <Avatar sx={{ bgcolor: step.note === null ? "primary.main" : "error.main" }}>
                    {actionIcon(step.action)}
                  </Avatar>
                  <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                    <Typography variant="subtitle1">
                      {step.index + 1}. {describeAction(step.action, t)}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {formatTime(step.createdAt, locale)}
                      {step.llmDurationMs !== undefined &&
                        ` · ${t.run.decidedIn((step.llmDurationMs / 1000).toFixed(1))}`}
                    </Typography>
                    {step.note !== null && (
                      <Alert severity="warning" sx={{ mt: 1 }}>
                        {step.note}
                      </Alert>
                    )}
                    {step.uiText !== "" && (
                      <Box sx={{ mt: 1 }}>
                        <UiTreeDetails uiText={step.uiText} />
                      </Box>
                    )}
                    <PersonaReviewDetails review={step.personaReview} />
                  </Box>
                  {step.screenshotPath !== null && (
                    <Link
                      href={screenshotUrl(step.screenshotPath)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Box
                        component="img"
                        src={screenshotUrl(step.screenshotPath)}
                        alt={t.run.stepScreenshotAlt(step.index + 1)}
                        sx={{ width: 96, borderRadius: 1, display: "block" }}
                      />
                    </Link>
                  )}
                </Stack>
              </CardContent>
            </Card>
          ))}

          {caseRun.steps.length === 0 && (
            <Typography color="text.secondary">{t.run.noSteps}</Typography>
          )}
        </Stack>
      </AccordionDetails>
    </Accordion>
  );
}
