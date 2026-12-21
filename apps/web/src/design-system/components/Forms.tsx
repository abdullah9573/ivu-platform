'use client';

import { onArrowKeys } from './arrowKeys';
import { useId, useState, type ChangeEvent, type InputHTMLAttributes } from 'react';

/**
 * The ids a field's `aria-describedby` names: the hint's and the error's, only when they are
 * shown, so it never points at an element that does not exist (design conflict C8).
 */
function describedBy(id: string, hint?: string, error?: string, extra?: string) {
  const ids = [extra, hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean);
  return ids.length ? ids.join(' ') : undefined;
}

/** The error line under a field; `describedBy` names it. */
function FieldError({ id, error }: { id: string; error?: string }) {
  return error ? (
    <span className="ivu-error" id={`${id}-error`} role="alert">
      {error}
    </span>
  ) : null;
}

/**
 * Props of TextField: the Design folder's `index.d.ts` (`TextFieldProps`: label, hint, error,
 * type, defaultValue, placeholder, id, onChange), plus the other input attributes the screens
 * need (`name`, `value`, `autoComplete`, `required`).
 */
export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange'> {
  label: string;
  hint?: string;
  error?: string;
  onChange?: (e: ChangeEvent<HTMLInputElement>) => void;
}
/** A labelled one-line input with its hint and error; 48px high, 16px text. */
export function TextField({
  label,
  hint,
  error,
  id,
  onChange,
  type = 'text',
  'aria-describedby': extra,
  ...rest
}: TextFieldProps) {
  const auto = useId();
  const fid = id ?? auto;
  const hid = `${fid}-hint`;
  return (
    <div className="ivu-field">
      <label className="ivu-label" htmlFor={fid}>
        {label}
      </label>
      {hint ? (
        <span className="ivu-hint" id={hid}>
          {hint}
        </span>
      ) : null}
      <input
        {...rest}
        id={fid}
        type={type}
        className="ivu-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(fid, hint, error, extra)}
        onChange={onChange}
      />
      <FieldError id={fid} error={error} />
    </div>
  );
}

/** Props of SegmentedControl, as the Design folder's `index.d.ts` (`SegmentedControlProps`). */
export interface SegmentedControlProps {
  label: string;
  options: string[];
  value?: string;
  onChange?: (v: string) => void;
}
/**
 * Two to four options, exactly one on: a radio group of underlined text buttons. The app adds a
 * controlled `value` and arrow keys with one tab stop (WCAG 2.1.1).
 */
export function SegmentedControl({ label, options, value, onChange }: SegmentedControlProps) {
  // A value from outside wins, so a choice saved earlier shows after the page loads.
  const [own, setOwn] = useState(value ?? options[0]);
  const val = value ?? own;
  return (
    <div className="ivu-seg" role="radiogroup" aria-label={label} onKeyDown={onArrowKeys}>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          role="radio"
          aria-checked={o === val}
          tabIndex={o === val ? 0 : -1}
          onClick={() => {
            setOwn(o);
            onChange?.(o);
          }}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

/** Props of Select. */
export interface SelectProps {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  error?: string;
  hint?: string;
  /** The control's id, so an error summary can link to it; generated when left out. */
  id?: string;
}
/** A labelled drop-down. */
export function Select({ label, options, value, onChange, error, hint, id: given }: SelectProps) {
  const auto = useId();
  const id = given ?? auto;
  return (
    <div className="ivu-field">
      <label className="ivu-label" htmlFor={id}>
        {label}
      </label>
      {hint ? (
        <span className="ivu-hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
      <select
        id={id}
        className="ivu-input"
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Choose one</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <FieldError id={id} error={error} />
    </div>
  );
}

/** Props of Checkbox. */
export interface CheckboxProps {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
  error?: string;
  /** The control's id, so an error summary can link to it; generated when left out. */
  id?: string;
}
/** A labelled tick box. */
export function Checkbox({ label, checked, onChange, hint, error, id: given }: CheckboxProps) {
  const auto = useId();
  const id = given ?? auto;
  return (
    <div className="ivu-field">
      <label className="ivu-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(id, hint, error)}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {label}
          {hint ? (
            <span className="ivu-hint ivu-check-hint" id={`${id}-hint`}>
              {hint}
            </span>
          ) : null}
        </span>
      </label>
      <FieldError id={id} error={error} />
    </div>
  );
}

/** Props of FileField. */
export interface FileFieldProps {
  label: string;
  hint?: string;
  files: string[];
  onChange: (names: string[]) => void;
  error?: string;
}
/** File names only: real upload and malware scan belong to the backend (SEC-05). */
export function FileField({ label, hint, files, onChange, error }: FileFieldProps) {
  const id = useId();
  return (
    <div className="ivu-field">
      <label className="ivu-label" htmlFor={id}>
        {label}
      </label>
      {hint ? (
        <span className="ivu-hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
      <input
        id={id}
        className="ivu-input ivu-file"
        type="file"
        multiple
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
        onChange={(e) => onChange(Array.from(e.target.files ?? []).map((f) => f.name))}
      />
      {files.length ? (
        <ul className="ivu-files">
          {files.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      <FieldError id={id} error={error} />
    </div>
  );
}

/** Props of RadioGroup. */
export interface RadioGroupProps {
  legend: string;
  /** Each option; a `hint` is a second, quieter line under its label. */
  options: { value: string; label: string; hint?: string }[];
  value: string | undefined;
  onChange: (v: string) => void;
  /** Said next to the group and named by it, as on the other fields. */
  error?: string;
  /** The first option's id, so an error summary can link to the group; generated when left out. */
  id?: string;
}
/** One choice from a short list. */
export function RadioGroup({ legend, options, value, onChange, error, id }: RadioGroupProps) {
  const name = useId();
  return (
    <fieldset className="ivu-radio" aria-describedby={error ? `${name}-error` : undefined}>
      <legend>{legend}</legend>
      <FieldError id={name} error={error} />
      {options.map((o, i) => (
        <label key={o.value} className="ivu-check ivu-radio-row" data-checked={o.value === value}>
          <input
            type="radio"
            id={i === 0 ? id : undefined}
            name={name}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
          />
          <span>
            {o.hint ? <strong>{o.label}</strong> : o.label}
            {o.hint ? <span className="ivu-hint ivu-check-hint">{o.hint}</span> : null}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Props of TextArea. */
export interface TextAreaProps {
  label: string;
  hint?: string;
  error?: string;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  /** The control's id, so an error summary can link to it; generated when left out. */
  id?: string;
}
/** A labelled multi-line input. */
export function TextArea({
  label,
  hint,
  error,
  value,
  onChange,
  rows = 4,
  id: given,
}: TextAreaProps) {
  const auto = useId();
  const id = given ?? auto;
  return (
    <div className="ivu-field">
      <label className="ivu-label" htmlFor={id}>
        {label}
      </label>
      {hint ? (
        <span className="ivu-hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
      <textarea
        id={id}
        className="ivu-input ivu-textarea"
        rows={rows}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
        onChange={(e) => onChange(e.target.value)}
      />
      <FieldError id={id} error={error} />
    </div>
  );
}
