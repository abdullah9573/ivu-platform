'use client';

import type { ReactNode } from 'react';

/** One column of a table. */
export interface DataTableColumn<R = Record<string, unknown>> {
  key: string;
  label: string;
  width?: string;
  align?: 'left' | 'right';
  render?: (row: R) => ReactNode;
}
/** Props of DataTable, as the Design folder's `index.d.ts` (`DataTableProps`), typed by row. */
export interface DataTableProps<R = Record<string, unknown>> {
  columns: DataTableColumn<R>[];
  rows: R[];
  caption?: string;
}

/** No header band: dark line under column names, hairlines between rows. First column is the row header. */
export function DataTable<R extends Record<string, unknown>>({
  columns,
  rows,
  caption,
}: DataTableProps<R>) {
  return (
    // The box scrolls sideways on a narrow screen, so a keyboard user must be able to reach it
    // (WCAG 2.1.1; axe scrollable-region-focusable, found by the task 38 phone run). It becomes a
    // tab stop only with a caption to name it: a stop a screen reader announces as nothing is worse.
    <div
      className="ivu-table-wrap"
      tabIndex={caption ? 0 : undefined}
      role={caption ? 'region' : undefined}
      aria-label={caption}
    >
      <table className="ivu-table">
        {caption ? (
          <caption style={{ position: 'absolute', insetInlineStart: -9999 }}>{caption}</caption>
        ) : null}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" style={{ width: c.width, textAlign: c.align ?? 'left' }}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c, j) => {
                const v = (c.render ? c.render(r) : r[c.key]) as ReactNode;
                return j === 0 ? (
                  <th key={c.key} scope="row">
                    {v}
                  </th>
                ) : (
                  <td key={c.key} style={{ textAlign: c.align ?? 'left' }}>
                    {v}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
