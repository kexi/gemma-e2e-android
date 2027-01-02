import { useId } from "react";
import { draftOfExpectation, type ExpectationDraft } from "./expectationDraft.ts";
import { useI18n } from "./I18nProvider.tsx";

interface Props {
  value: ExpectationDraft[];
  onChange: (value: ExpectationDraft[]) => void;
}

/** Edits what a case's final screen must show, or must not. */
export function ExpectationEditor({ value, onChange }: Props) {
  const id = useId();
  const { t } = useI18n();

  function update(key: number, patch: Partial<ExpectationDraft>) {
    onChange(value.map((one) => (one.key === key ? { ...one, ...patch } : one)));
  }

  const conditions = [
    { field: "text", label: t.builder.expectText },
    { field: "pattern", label: t.builder.expectPattern },
    { field: "id", label: t.builder.expectId },
  ] as const;

  return (
    <fieldset className="builder-fieldset">
      <legend>{t.builder.expect}</legend>
      <p className="builder-hint">{t.builder.expectHint}</p>
      {value.map((one, index) => (
        <fieldset key={one.key} className="builder-fieldset">
          <legend>
            {t.builder.expectLegend(index + 1)}
            <button
              type="button"
              className="builder-remove"
              aria-label={t.builder.removeExpect(index + 1)}
              onClick={() => onChange(value.filter((other) => other.key !== one.key))}
            >
              {t.builder.removeCase}
            </button>
          </legend>
          <div className="builder-row">
            {conditions.map(({ field, label }) => (
              <div key={field} className="builder-field">
                <label htmlFor={`${id}-${one.key}-${field}`}>{label}</label>
                <input
                  id={`${id}-${one.key}-${field}`}
                  name={`${id}-${one.key}-${field}`}
                  value={one[field]}
                  onChange={(event) => update(one.key, { [field]: event.target.value })}
                  autoComplete="off"
                />
              </div>
            ))}
          </div>
          <label className="builder-checkbox">
            <input
              type="checkbox"
              name={`${id}-${one.key}-absent`}
              checked={one.absent}
              onChange={(event) => update(one.key, { absent: event.target.checked })}
            />
            {t.builder.expectAbsent}
          </label>
        </fieldset>
      ))}
      <button
        type="button"
        className="builder-add"
        onClick={() => onChange([...value, draftOfExpectation()])}
      >
        {t.builder.addExpect}
      </button>
    </fieldset>
  );
}
