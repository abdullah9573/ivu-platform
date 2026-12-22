import type { ReactNode } from 'react';

/** One step of the breadcrumb trail; the last one is the current page and has no link. */
export interface Crumb {
  label: string;
  href?: string;
}

/**
 * The light band at the top of an inner public page ("2. Public site and sign-in", pages 04 and
 * 05): the breadcrumb trail, an optional eyebrow, the page title and a short lead.
 */
export function PageHero({
  crumbs,
  title,
  eyebrow,
  lead,
  children,
}: {
  crumbs: Crumb[];
  title: string;
  eyebrow?: string;
  lead?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="pp-hero">
      <div className="pp-wrap">
        <nav aria-label="Breadcrumb">
          <ol className="pp-crumbs">
            {crumbs.map((c) => (
              <li key={c.label}>
                {c.href ? (
                  <a href={c.href}>{c.label}</a>
                ) : (
                  <span aria-current="page">{c.label}</span>
                )}
              </li>
            ))}
          </ol>
        </nav>
        {eyebrow ? <p className="pp-eyebrow">{eyebrow}</p> : null}
        <h1 className="pp-title">{title}</h1>
        {lead ? <p className="pp-lead">{lead}</p> : null}
        {children}
      </div>
    </header>
  );
}
