'use client';

const PATHS = {
  home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  book: 'M4 4h11a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3zM4 17a3 3 0 0 1 3-3h11',
  task: 'M9 3h6v3H9zM7 4.5H5V21h14V4.5h-2M9 12h6M9 16h4',
  chart: 'M4 20V11M10 20V5M16 20v-7M21 20H3',
  card: 'M3 6h18v12H3zM3 10h18M7 15h3',
  help: 'M4 5h16v11H9l-5 4z',
  check: 'M4 12l5 5L20 6',
  ai: 'M12 3l2 5 5 2-5 2-2 5-2-5-5-2 5-2z',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 7.5v.5',
  alert: 'M12 3l10 18H2zM12 10v4M12 17.5v.5',
  inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l1 2h6l1-2h5',
  wifi: 'M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5v.5M3 3l18 18',
  // App additions for the shell, drawn on the same 24px grid with the same stroke.
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  bell: 'M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7zM10 20a2 2 0 0 0 4 0',
  logout: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  more: 'M4 7h16M4 12h16M4 17h16',
  // Menu icons of the portal screen designs (Design/IVU portal UI design, side menus), drawn on
  // the same 24px grid with the same stroke.
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  people:
    'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14a6 6 0 0 1 3.5 6',
  building: 'M4 21V4h10v17M14 9h6v12M2 21h20M7 8h1M10 8h1M7 12h1M10 12h1M7 16h1M10 16h1',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  megaphone: 'M3 10v4h4l7 5V5l-7 5M17 9a4 4 0 0 1 0 6',
  folder: 'M3 6h6l2 2h10v11H3z',
  award: 'M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM8.5 14L7 21l5-3 5 3-1.5-7',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  seat: 'M7 4h10v8H7zM5 12h14M7 12v8M17 12v8',
  tree: 'M12 3v5M5 13v-2.5h14V13M3 13h4v4H3zM10 13h4v4h-4zM17 13h4v4h-4zM12 8v5',
} as const;

/** The icons of the design system. */
export type IconName = keyof typeof PATHS;

/** 24px grid, 1.5 stroke, round caps/joins, current text colour. Always place next to a word. */
export function Icon({ name, size = 20 }: { name: IconName | (string & {}); size?: number }) {
  const d = (PATHS as Record<string, string>)[name] ?? name;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
