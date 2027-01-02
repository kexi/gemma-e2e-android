import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import EditIcon from "@mui/icons-material/Edit";
import type {
  PersonaReviewSettings,
  Platform,
  Target,
  UiFormat,
  WebTarget,
} from "@gemma-e2e/core/schema";
import { ExpectationEditor } from "./ExpectationEditor.tsx";
import { draftOfExpectation, expectFieldOf, type ExpectationDraft } from "./expectationDraft.ts";
import { PersonaReviewSettingsEditor } from "./PersonaReviewSettingsEditor.tsx";
import {
  createScenario,
  type CreateScenarioRequest,
  type ModelInfo,
  type Scenario,
  updateScenario,
} from "./api.ts";
import { code, useI18n } from "./I18nProvider.tsx";

/** Sentinel for "let the server decide", which is not a model id. */
const SERVER_DEFAULT = "";

/**
 * The screen-format select's value: a format, or {@link SERVER_DEFAULT} for
 * "inherit". Kept as a string in the draft, like the model, because a
 * `<select>` has no way to hold `undefined`.
 */
export function uiFormatChoiceOf(uiFormat: UiFormat | undefined): string {
  return uiFormat ?? SERVER_DEFAULT;
}

/**
 * The request field a screen-format choice becomes. Inheriting is an absent
 * key rather than an explicit value, so a scenario saved on "server default"
 * keeps following `UI_FORMAT` instead of freezing whatever it was that day.
 */
export function uiFormatFieldOf(choice: string): { uiFormat?: UiFormat } {
  const isFormat = choice === "text" || choice === "xml";
  return isFormat ? { uiFormat: choice } : {};
}

/**
 * Mirror the server's rules so the browser can refuse a value first. The hyphen
 * is escaped because browsers compile `pattern` with the `v` flag, which rejects
 * a bare one in a character class -- and then ignore the attribute altogether.
 */
const SLUG_PATTERN = "[a-z0-9][a-z0-9\\-]*";
const SCENARIO_ID_PATTERN = `${SLUG_PATTERN}(\\.${SLUG_PATTERN})*`;

let nextCaseKey = 0;

interface CaseDraft {
  personaReview?: PersonaReviewSettings | undefined;
  /** Stable across reorders and removals, unlike an array index. */
  key: number;
  id: string;
  title: string;
  prompt: string;
  model: string;
  uiFormat: string;
  /**
   * Carried through untouched, and not editable in this form.
   *
   * A case may override the scenario's platform, which is what lets one
   * scenario span both. Nothing here edits that, but a draft that dropped it
   * would delete it on save -- silently, since the form never showed it.
   */
  target?: Target | undefined;
  expect: ExpectationDraft[];
  maxSteps: string;
}

function emptyCase(): CaseDraft {
  nextCaseKey += 1;
  return {
    key: nextCaseKey,
    id: "",
    title: "",
    prompt: "",
    model: SERVER_DEFAULT,
    uiFormat: SERVER_DEFAULT,
    expect: [],
    maxSteps: "20",
  };
}

/**
 * Every editable value, so one object can be swapped in as a unit.
 *
 * The android and web fields are held side by side rather than in a union: a
 * user toggling the platform to look at the other form and back would
 * otherwise lose what they had typed.
 */
interface Draft {
  personaReview?: PersonaReviewSettings | undefined;
  id: string;
  title: string;
  /**
   * The raw comma-separated text, not the parsed list.
   *
   * Parsing on every keystroke would make "smoke," collapse to "smoke" the
   * instant the comma is typed, so the separator the user needs to type the
   * next tag would be eaten as they type it. The split happens once, on submit.
   */
  tags: string;
  platform: Platform;
  appPackage: string;
  appActivity: string;
  url: string;
  /**
   * Carried through untouched, like a case's `target`: the form does not show
   * it, and a draft that dropped it would delete it from the file on save.
   */
  viewport?: WebTarget["viewport"];
  model: string;
  uiFormat: string;
  cases: CaseDraft[];
}

function emptyDraft(): Draft {
  return {
    id: "",
    title: "",
    tags: "",
    platform: "android",
    appPackage: "",
    appActivity: "",
    url: "",
    model: SERVER_DEFAULT,
    uiFormat: SERVER_DEFAULT,
    cases: [emptyCase()],
  };
}

/**
 * Turns a saved scenario back into form state. Fresh case keys each time, so a
 * reopened dialog never reuses a key React has already seen for other values.
 */
export function draftOf(scenario: Scenario): Draft {
  return {
    personaReview: scenario.personaReview,
    id: scenario.id,
    title: scenario.title,
    tags: scenario.tags.join(", "),
    platform: scenario.target?.platform ?? "android",
    appPackage: scenario.target?.platform === "android" ? scenario.target.package : "",
    appActivity: scenario.target?.platform === "android" ? (scenario.target.activity ?? "") : "",
    url: scenario.target?.platform === "web" ? scenario.target.url : "",
    viewport: scenario.target?.platform === "web" ? scenario.target.viewport : undefined,
    model: scenario.model ?? SERVER_DEFAULT,
    uiFormat: uiFormatChoiceOf(scenario.uiFormat),
    cases: scenario.cases.map((one) => {
      nextCaseKey += 1;
      return {
        personaReview: one.personaReview,
        key: nextCaseKey,
        id: one.id,
        title: one.title ?? "",
        prompt: one.prompt,
        model: one.model ?? SERVER_DEFAULT,
        uiFormat: uiFormatChoiceOf(one.uiFormat),
        ...(one.target === undefined ? {} : { target: one.target }),
        expect: (one.expect ?? []).map((each) => draftOfExpectation(each)),
        maxSteps: String(one.maxSteps),
      };
    }),
  };
}

/**
 * Builds the target from whichever platform's fields are showing. Returns
 * undefined when the chosen platform's required field is blank, which is how a
 * scenario says "drive whatever is already on screen".
 */
export function buildTarget(
  draft: Pick<Draft, "platform" | "appPackage" | "appActivity" | "url" | "viewport">,
): Target | undefined {
  switch (draft.platform) {
    case "android": {
      const pkg = draft.appPackage.trim();
      const activity = draft.appActivity.trim();
      const isBlank = pkg === "";
      if (isBlank) {
        return undefined;
      }
      return {
        platform: "android",
        package: pkg,
        ...(activity === "" ? {} : { activity }),
      };
    }
    case "web": {
      const url = draft.url.trim();
      const isBlank = url === "";
      if (isBlank) {
        return undefined;
      }
      return {
        platform: "web",
        url,
        ...(draft.viewport === undefined ? {} : { viewport: draft.viewport }),
      };
    }
  }
}

/**
 * Splits the comma-separated tags field into the list the API takes.
 *
 * Empties are dropped rather than sent: a trailing comma, or a double one, is
 * how a list gets typed, and an empty string would fail the server's slug rule
 * for a tag the user never meant to write. Nothing here lowercases or
 * de-hyphenates -- the server's slug rule is the one that has to be obeyed, and
 * quietly rewriting "Smoke" into a tag that then does not match what the YAML
 * says would be worse than being told it is invalid.
 */
export function parseTags(text: string): string[] {
  return text
    .split(",")
    .map((one) => one.trim())
    .filter((one) => one !== "");
}

/**
 * Derives a slug from a title so the id field starts filled in. Kept
 * deliberately dumb: the user can always overwrite it, and the field carries
 * the same `pattern` the server enforces.
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface ScenarioBuilderProps {
  /** Fills the two model dropdowns; empty while `/api/models` is unavailable. */
  models: ModelInfo[];
  /**
   * Omitted, the dialog creates a new scenario; supplied, it edits that one in
   * place. The same form serves both because a scenario has no fields that
   * exist only at creation -- only the id stops being editable.
   */
  scenario?: Scenario;
  /** Lets the rail re-read `/api/scenarios` so the change shows up at once. */
  onSaved: () => void;
}

/**
 * The scenario form and the dialog behind it, in create and edit flavours.
 * Native `<dialog>` rather than MUI's: the platform already gives the top
 * layer, the focus trap, Esc handling, and -- with `closedby="any"` -- light
 * dismiss, none of which need re-implementing. MUI is used only for the
 * surrounding rail, so this component styles itself.
 */
export function ScenarioBuilder({ models, scenario, onSaved }: ScenarioBuilderProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dialogId = useId();
  const isEditing = scenario !== undefined;
  const { t } = useI18n();

  // The list refetch can arrive after the dialog closes or reopens. Keep the
  // save response until its source prop is replaced so a quick second edit
  // cannot restore and then overwrite the previous version.
  const savedScenarioRef = useRef<{ source: Scenario; saved: Scenario } | null>(null);
  const currentScenarioRef = useRef(scenario);
  currentScenarioRef.current = scenario;
  const initial = () => {
    const saved = savedScenarioRef.current;
    const hasPendingSave = saved !== null && saved.source === scenario;
    const latest = hasPendingSave ? saved.saved : scenario;
    return latest === undefined ? emptyDraft() : draftOf(latest);
  };

  const [id, setId] = useState(() => initial().id);
  // Tracks whether the user has taken the id over, so typing a title stops
  // overwriting an id they chose on purpose. An existing id is always the
  // user's, so editing never re-slugs it.
  const [idIsCustom, setIdIsCustom] = useState(isEditing);
  const [title, setTitle] = useState(() => initial().title);
  const [tags, setTags] = useState(() => initial().tags);
  const [platform, setPlatform] = useState<Platform>(() => initial().platform);
  const [appPackage, setAppPackage] = useState(() => initial().appPackage);
  const [appActivity, setAppActivity] = useState(() => initial().appActivity);
  const [url, setUrl] = useState(() => initial().url);
  const [viewport, setViewport] = useState(() => initial().viewport);
  const [model, setModel] = useState(() => initial().model);
  const [uiFormat, setUiFormat] = useState(() => initial().uiFormat);
  const [personaReview, setPersonaReview] = useState<PersonaReviewSettings | undefined>(
    () => initial().personaReview,
  );
  const [cases, setCases] = useState<CaseDraft[]>(() => initial().cases);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Invoker commands (command/commandfor) drive the button declaratively where
  // they exist -- Baseline Newly available, and Chrome is what this dashboard
  // targets. Elsewhere the click handler below opens the same dialog, so the
  // fallback costs one showModal() call rather than a polyfill.
  const hasInvokerCommands =
    typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;

  // `closedby` is not in Safari yet. Without it a backdrop click does nothing,
  // which is a lesser dialog rather than a broken one; Esc still closes.
  const hasClosedBy =
    typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype;

  // "Reset" is back to the values this dialog opens with, not back to blank:
  // an abandoned edit has to reopen showing the saved scenario again, and an
  // abandoned draft has to reopen empty.
  function reset() {
    const start = initial();
    setId(start.id);
    setIdIsCustom(isEditing);
    setTitle(start.title);
    setTags(start.tags);
    setPlatform(start.platform);
    setAppPackage(start.appPackage);
    setAppActivity(start.appActivity);
    setUrl(start.url);
    setViewport(start.viewport);
    setModel(start.model);
    setUiFormat(start.uiFormat);
    setPersonaReview(start.personaReview);
    setCases(start.cases);
    setError(null);
  }

  // The listener below is attached once, so it must not close over the `reset`
  // from the render that attached it -- that one would restore the scenario as
  // it looked before the last save.
  const resetRef = useRef(reset);
  resetRef.current = reset;

  // A dialog dismissed by Esc or the backdrop never runs the submit path, so
  // the reset hangs off `close` rather than off any one button.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) {
      return;
    }
    const onClose = () => resetRef.current();
    dialog.addEventListener("close", onClose);
    return () => dialog.removeEventListener("close", onClose);
  }, []);

  function updateCase(key: number, patch: Partial<CaseDraft>) {
    setCases((current) => current.map((one) => (one.key === key ? { ...one, ...patch } : one)));
  }

  function changeTitle(value: string) {
    setTitle(value);
    if (!idIsCustom) {
      setId(slugify(value));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);

    const target = buildTarget({ platform, appPackage, appActivity, url, viewport });

    const parsedTags = parseTags(tags);

    const body: CreateScenarioRequest = {
      ...(personaReview === undefined ? {} : { personaReview }),
      id,
      title,
      // Always sent, even empty. Omitting it on an edit would leave the server
      // reading whatever the request last carried rather than what the field
      // now shows, so clearing the box could never clear the file's tags.
      tags: parsedTags,
      ...(target === undefined ? {} : { target }),
      ...(model === SERVER_DEFAULT ? {} : { model }),
      ...uiFormatFieldOf(uiFormat),
      cases: cases.map((one) => ({
        ...(one.personaReview === undefined ? {} : { personaReview: one.personaReview }),
        id: one.id,
        ...(one.title.trim() === "" ? {} : { title: one.title.trim() }),
        prompt: one.prompt.trim(),
        ...(one.model === SERVER_DEFAULT ? {} : { model: one.model }),
        ...uiFormatFieldOf(one.uiFormat),
        // Sent back as it arrived: this form cannot edit a case's target, so
        // omitting it would delete an override the user never saw.
        ...(one.target === undefined ? {} : { target: one.target }),
        ...expectFieldOf(one.expect),
        ...(one.maxSteps.trim() === "" ? {} : { maxSteps: Number(one.maxSteps) }),
      })),
    };

    try {
      const result = await (isEditing ? updateScenario(body) : createScenario(body));
      if (isEditing) {
        savedScenarioRef.current = {
          source: currentScenarioRef.current ?? scenario,
          saved: result.scenario,
        };
      }
      // The save response is available now; the rail refresh is asynchronous.
      onSaved();
      dialogRef.current?.close();
    } catch (cause) {
      // A 409 from a name already on disk belongs next to the field that
      // caused it, not in the rail behind a dialog the user is still looking at.
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  const onlyOneCase = cases.length === 1;

  // Shared by both triggers: the invoker attributes where they exist, and the
  // showModal() fallback where they do not.
  const openProps = {
    ...(hasInvokerCommands ? { command: "show-modal", commandfor: dialogId } : {}),
    onClick: () => {
      reset();
      if (!hasInvokerCommands) {
        dialogRef.current?.showModal();
      }
    },
  };

  return (
    <>
      {isEditing ? (
        <Tooltip title={t.builder.editTooltip(scenario.id)}>
          <IconButton size="small" aria-label={t.builder.editLabel(scenario.title)} {...openProps}>
            <EditIcon />
          </IconButton>
        </Tooltip>
      ) : (
        <button type="button" className="builder-open" {...openProps}>
          {t.builder.newScenario}
        </button>
      )}

      <dialog
        id={dialogId}
        ref={dialogRef}
        className="builder-dialog builder-dialog-wide"
        aria-labelledby={`${dialogId}-heading`}
        {...(hasClosedBy ? { closedby: "any" } : {})}
      >
        <form className="builder-form" method="dialog" onSubmit={submit} noValidate={false}>
          <h2 id={`${dialogId}-heading`} className="builder-heading">
            {isEditing ? t.builder.editHeading : t.builder.newScenario}
          </h2>
          <p className="builder-lede">
            {isEditing ? t.builder.ledeEdit(code, id) : t.builder.ledeNew(code)}
          </p>

          {error !== null && (
            <p className="builder-error" role="alert">
              <span aria-hidden="true">❌</span> {error}
            </p>
          )}

          <fieldset className="builder-fieldset">
            <legend>{t.builder.scenarioLegend}</legend>

            <div className="builder-field">
              <label htmlFor={`${dialogId}-title`}>{t.builder.title}</label>
              <input
                id={`${dialogId}-title`}
                name="title"
                value={title}
                onChange={(e) => changeTitle(e.target.value)}
                required
                autoComplete="off"
                enterKeyHint="next"
              />
              <p className="builder-error-msg">
                <span aria-hidden="true">❌</span> {t.builder.titleRequired}
              </p>
            </div>

            <div className="builder-field">
              <label htmlFor={`${dialogId}-tags`}>{t.builder.tags}</label>
              <span id={`${dialogId}-tags-hint`} className="builder-hint">
                {t.builder.tagsHint}
              </span>
              {/* No `pattern` here: the attribute matches the whole value, so it
                  would have to describe the comma-separated list rather than one
                  tag, and a single unreadable regex reporting "wrong format" for
                  a stray space is a worse error than the server's, which names
                  the tag it rejected. */}
              <input
                id={`${dialogId}-tags`}
                name="tags"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="smoke, auth"
                autoComplete="off"
                enterKeyHint="next"
                aria-describedby={`${dialogId}-tags-hint`}
              />
              <p className="builder-error-msg">
                <span aria-hidden="true">❌</span> {t.builder.tagsInvalid}
              </p>
            </div>

            <div className="builder-field">
              <label htmlFor={`${dialogId}-id`}>
                {t.builder.fileName}
                {isEditing ? "" : " *"}
              </label>
              <span id={`${dialogId}-id-hint`} className="builder-hint">
                {isEditing ? t.builder.fileNameFixed : t.builder.fileNameHint}
              </span>
              {/* readOnly, not disabled: the value stays selectable and
                  copyable, and a read-only field is still announced with its
                  content rather than skipped as unavailable. */}
              <input
                id={`${dialogId}-id`}
                name="id"
                value={id}
                onChange={(e) => {
                  setId(e.target.value);
                  setIdIsCustom(true);
                }}
                required
                pattern={SCENARIO_ID_PATTERN}
                autoComplete="off"
                aria-describedby={`${dialogId}-id-hint`}
                readOnly={isEditing}
              />
              <p className="builder-error-msg">
                <span aria-hidden="true">❌</span> {t.builder.fileNameInvalid}
              </p>
            </div>

            <div className="builder-field">
              <label htmlFor={`${dialogId}-platform`}>{t.builder.platform}</label>
              <select
                id={`${dialogId}-platform`}
                name="platform"
                value={platform}
                onChange={(e) => setPlatform(e.target.value as Platform)}
              >
                <option value="android">Android</option>
                <option value="web">Web</option>
              </select>
            </div>

            {platform === "android" ? (
              <div className="builder-row">
                <div className="builder-field">
                  <label htmlFor={`${dialogId}-package`}>{t.builder.appPackage}</label>
                  <input
                    id={`${dialogId}-package`}
                    name="appPackage"
                    value={appPackage}
                    onChange={(e) => setAppPackage(e.target.value)}
                    placeholder="dev.kexi.gemmae2e.example"
                    autoComplete="off"
                  />
                </div>

                <div className="builder-field">
                  <label htmlFor={`${dialogId}-activity`}>{t.builder.activity}</label>
                  <input
                    id={`${dialogId}-activity`}
                    name="appActivity"
                    value={appActivity}
                    onChange={(e) => setAppActivity(e.target.value)}
                    placeholder=".MainActivity"
                    autoComplete="off"
                    // Only meaningful alongside a package, so it follows it.
                    disabled={appPackage.trim() === ""}
                  />
                </div>
              </div>
            ) : (
              <div className="builder-field">
                <label htmlFor={`${dialogId}-url`}>{t.builder.url}</label>
                <input
                  id={`${dialogId}-url`}
                  name="url"
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="http://localhost:5174"
                  autoComplete="off"
                />
              </div>
            )}

            <div className="builder-field">
              <label htmlFor={`${dialogId}-model`}>{t.builder.defaultModel}</label>
              <select
                id={`${dialogId}-model`}
                name="model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <option value={SERVER_DEFAULT}>{t.common.serverDefault}</option>
                {models.map((info) => (
                  <option key={info.id} value={info.id}>
                    {info.id}
                  </option>
                ))}
              </select>
            </div>

            <div className="builder-field">
              <label htmlFor={`${dialogId}-ui-format`}>{t.builder.uiFormat}</label>
              <span id={`${dialogId}-ui-format-hint`} className="builder-hint">
                {t.builder.uiFormatHint}
              </span>
              <select
                id={`${dialogId}-ui-format`}
                name="uiFormat"
                value={uiFormat}
                onChange={(e) => setUiFormat(e.target.value)}
                aria-describedby={`${dialogId}-ui-format-hint`}
              >
                <option value={SERVER_DEFAULT}>{t.common.serverDefault}</option>
                <option value="text">{t.builder.uiFormatText}</option>
                <option value="xml">{t.builder.uiFormatXml}</option>
              </select>
            </div>
          </fieldset>

          <PersonaReviewSettingsEditor value={personaReview} onChange={setPersonaReview} />

          {cases.map((one, index) => (
            <fieldset key={one.key} className="builder-fieldset">
              <legend>
                {t.builder.caseLegend(index + 1)}
                {!onlyOneCase && (
                  <button
                    type="button"
                    className="builder-remove"
                    onClick={() => setCases((c) => c.filter((x) => x.key !== one.key))}
                  >
                    {t.builder.removeCase}
                  </button>
                )}
              </legend>

              <div className="builder-field">
                <label htmlFor={`${dialogId}-case-${one.key}-id`}>{t.builder.caseId}</label>
                <input
                  id={`${dialogId}-case-${one.key}-id`}
                  name={`case-${index}-id`}
                  value={one.id}
                  onChange={(e) => updateCase(one.key, { id: e.target.value })}
                  required
                  pattern={SLUG_PATTERN}
                  autoComplete="off"
                />
                <p className="builder-error-msg">
                  <span aria-hidden="true">❌</span> {t.builder.caseIdInvalid}
                </p>
              </div>

              <div className="builder-field">
                <label htmlFor={`${dialogId}-case-${one.key}-title`}>{t.builder.caseTitle}</label>
                <input
                  id={`${dialogId}-case-${one.key}-title`}
                  name={`case-${index}-title`}
                  value={one.title}
                  onChange={(e) => updateCase(one.key, { title: e.target.value })}
                  autoComplete="off"
                />
              </div>

              <div className="builder-field">
                <label htmlFor={`${dialogId}-case-${one.key}-prompt`}>{t.builder.prompt}</label>
                <span id={`${dialogId}-case-${one.key}-hint`} className="builder-hint">
                  {t.builder.promptHint}
                </span>
                <textarea
                  id={`${dialogId}-case-${one.key}-prompt`}
                  name={`case-${index}-prompt`}
                  value={one.prompt}
                  onChange={(e) => updateCase(one.key, { prompt: e.target.value })}
                  required
                  rows={3}
                  aria-describedby={`${dialogId}-case-${one.key}-hint`}
                />
                <p className="builder-error-msg">
                  <span aria-hidden="true">❌</span> {t.builder.promptRequired}
                </p>
              </div>

              <ExpectationEditor
                value={one.expect}
                onChange={(value) => updateCase(one.key, { expect: value })}
              />

              <PersonaReviewSettingsEditor
                value={one.personaReview}
                onChange={(value) => updateCase(one.key, { personaReview: value })}
                inherited={personaReview}
                allowInherit
              />

              <div className="builder-row">
                <div className="builder-field">
                  <label htmlFor={`${dialogId}-case-${one.key}-model`}>{t.builder.model}</label>
                  <select
                    id={`${dialogId}-case-${one.key}-model`}
                    name={`case-${index}-model`}
                    value={one.model}
                    onChange={(e) => updateCase(one.key, { model: e.target.value })}
                  >
                    <option value={SERVER_DEFAULT}>{t.builder.scenarioDefault}</option>
                    {models.map((info) => (
                      <option key={info.id} value={info.id}>
                        {info.id}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="builder-field">
                  <label htmlFor={`${dialogId}-case-${one.key}-ui-format`}>
                    {t.builder.uiFormat}
                  </label>
                  <select
                    id={`${dialogId}-case-${one.key}-ui-format`}
                    name={`case-${index}-uiFormat`}
                    value={one.uiFormat}
                    onChange={(e) => updateCase(one.key, { uiFormat: e.target.value })}
                  >
                    <option value={SERVER_DEFAULT}>{t.builder.scenarioDefault}</option>
                    <option value="text">{t.builder.uiFormatText}</option>
                    <option value="xml">{t.builder.uiFormatXml}</option>
                  </select>
                </div>

                <div className="builder-field">
                  <label htmlFor={`${dialogId}-case-${one.key}-steps`}>{t.builder.maxSteps}</label>
                  <input
                    id={`${dialogId}-case-${one.key}-steps`}
                    name={`case-${index}-maxSteps`}
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={one.maxSteps}
                    onChange={(e) => updateCase(one.key, { maxSteps: e.target.value })}
                  />
                </div>
              </div>
            </fieldset>
          ))}

          <button
            type="button"
            className="builder-add"
            onClick={() => setCases((current) => [...current, emptyCase()])}
          >
            {t.builder.addCase}
          </button>

          <div className="builder-actions">
            {/* Not formMethod="dialog": a submit-typed button still runs
                constraint validation (an empty draft blocks the close), and the
                form's React onSubmit cannot tell the submitter apart, so a
                filled draft would save instead of cancel. A plain button that
                closes directly has neither trap; `close` clears the draft. */}
            <button
              type="button"
              className="builder-cancel"
              onClick={() => dialogRef.current?.close()}
            >
              {t.common.cancel}
            </button>
            {/* Left enabled while incomplete: the browser then reports the first
                offending field and focuses it, which is better than a dead button. */}
            <button type="submit" className="builder-save" disabled={saving}>
              {saving
                ? t.builder.saving
                : isEditing
                  ? t.builder.saveChanges
                  : t.builder.saveScenario}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
