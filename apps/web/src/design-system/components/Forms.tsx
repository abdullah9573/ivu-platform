'use client';

import { onArrowKeys } from './arrowKeys';
import { useId, useState, type ChangeEvent, type InputHTMLAttributes } from 'react';

/** Props of TextField. */
export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange'> {
  label: string;
  hint?: string;
  error?: string;
  onChange?: (e: ChangeEvent<HTMLInputElement>) => void;
}
/** A labelled one-line input with its hint and error. */
export function TextField({ label, hint, error, id, onChange, ...rest }: TextFieldProps) {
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
        id={fid}
        className="ivu-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={hint || error ? hid : undefined}
        onChange={onChange}
        {...rest}
      />
      {error ? (
        <span className="ivu-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** Props of SegmentedControl. */
export interface SegmentedControlProps {
  label: string;
  options: string[];
  value?: string;
  onChange?: (v: string) => void;
}
/** A small set of choices, one of them active. */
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
}
/** A labelled drop-down. */
export function Select({ label, options, value, onChange, error, hint }: SelectProps) {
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
      <select
        id={id}
        className="ivu-input"
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={hint || error ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Choose one</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {error ? (
        <span className="ivu-error" role="alert">
          {error}
        </span>
      ) : null}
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
}
/** A labelled tick box. */
export function Checkbox({ label, checked, onChange, hint, error }: CheckboxProps) {
  const id = useId();
  return (
    <div className="ivu-field">
      <label className="ds-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          aria-invalid={error ? true : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {label}
          {hint ? (
            <span className="ivu-hint" style={{ display: 'block' }}>
              {hint}
            </span>
          ) : null}
        </span>
      </label>
      {error ? (
        <span className="ivu-error" role="alert">
          {error}
        </span>
      ) : null}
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
      {hint ? <span className="ivu-hint">{hint}</span> : null}
      <input
        id={id}
        className="ivu-input"
        type="file"
        multiple
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(Array.from(e.target.files ?? []).map((f) => f.name))}
      />
      {files.length ? (
        <ul className="ds-files">
          {files.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <span className="ivu-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** Props of RadioGroup. */
export interface RadioGroupProps {
  legend: string;
  options: { value: string; label: string }[];
  value: string | undefined;
  onChange: (v: string) => void;
}
/** One choice from a short list. */
export function RadioGroup({ legend, options, value, onChange }: RadioGroupProps) {
  const name = useId();
  return (
    <fieldset className="ds-radio">
      <legend>{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="ds-check ds-radio-row" data-checked={o.value === value}>
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
          />
          <span>{o.label}</span>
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
}
/** A labelled multi-line input. */
export function TextArea({ label, hint, error, value, onChange, rows = 4 }: TextAreaProps) {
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
      <textarea
        id={id}
        className="ivu-input"
        style={{ height: 'auto', paddingBlock: 'var(--space-3)' }}
        rows={rows}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {error ? (
        <span className="ivu-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
