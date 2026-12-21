'use client';

import { useEffect, useRef } from 'react';

/** One problem of a form: the message and the control it is about. */
export interface FormProblem {
  /** The id of the control to move to. */
  fieldId: string;
  message: string;
  /** Runs before moving, for example to open the form step that holds the field. */
  onSelect?: () => void;
}

/** Props of ErrorSummary. */
export interface ErrorSummaryProps {
  problems: FormProblem[];
  /** Changes on every failed attempt, so focus moves to the summary each time. */
  attempt: number;
}

/**
 * The list of problems at the top of a form (WCAG 3.3.1, 3.3.3; GOV.UK error summary): it takes
 * focus after a failed attempt, and each line links to its field, which also shows the message
 * next to it. Nothing is shown when there is no problem.
 */
export function ErrorSummary({ problems, attempt }: ErrorSummaryProps) {
  const box = useRef<HTMLDivElement>(null);
  const count = problems.length;
  // Only a new attempt moves focus, not every keystroke that fixes a field.
  useEffect(() => {
    if (count) box.current?.focus();
  }, [attempt]);
  if (!problems.length) return null;
  return (
    <div
      ref={box}
      className="ivu-banner ivu-banner-danger error-summary"
      tabIndex={-1}
      role="group"
      aria-labelledby="error-summary-title"
    >
      <div>
        <h2 id="error-summary-title" className="error-summary-title">
          Check these answers
        </h2>
        <ul>
          {problems.map((p) => (
            <li key={`${p.fieldId}-${p.message}`}>
              <a
                href={`#${p.fieldId}`}
                onClick={(e) => {
                  e.preventDefault();
                  p.onSelect?.();
                  // The field may appear only after its step opens.
                  setTimeout(() => document.getElementById(p.fieldId)?.focus(), 0);
                }}
              >
                {p.message}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
