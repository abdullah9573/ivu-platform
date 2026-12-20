/**
 * Original drawings for the public site, made for IVU in the design system colours.
 * They add no information, so screen readers skip them.
 */

const frame = { 'aria-hidden': true, focusable: false, className: 'art' } as const;

/** A student at home, the live class on the screen and the whiteboard behind. */
export function HeroScene() {
  return (
    <svg {...frame} viewBox="0 0 520 430">
      <circle cx="285" cy="205" r="195" fill="var(--primary-soft)" />
      <circle cx="465" cy="60" r="26" fill="var(--wb-amber)" />

      {/* Live class window */}
      <rect x="120" y="36" width="340" height="216" rx="12" fill="var(--stage)" />
      <circle cx="148" cy="60" r="5" fill="var(--danger-solid)" />
      <rect x="160" y="56" width="52" height="8" rx="4" fill="var(--on-stage-muted)" />
      {/* AI professor */}
      <circle cx="172" cy="118" r="30" fill="var(--ai)" />
      <rect x="157" y="108" width="30" height="21" rx="8" fill="var(--on-stage)" />
      <circle cx="166" cy="118" r="3" fill="var(--stage)" />
      <circle cx="178" cy="118" r="3" fill="var(--stage)" />
      <path d="M172 108v-8" stroke="var(--on-stage)" strokeWidth="3" />
      <circle cx="172" cy="98" r="3.5" fill="var(--on-stage)" />
      {/* Whiteboard flow */}
      <g strokeWidth="2">
        <rect
          x="222"
          y="92"
          width="62"
          height="44"
          rx="6"
          fill="var(--wb-blue)"
          stroke="var(--wb-blue-line)"
        />
        <rect
          x="304"
          y="92"
          width="62"
          height="44"
          rx="6"
          fill="var(--wb-amber)"
          stroke="var(--wb-amber-line)"
        />
        <rect
          x="386"
          y="92"
          width="52"
          height="44"
          rx="6"
          fill="var(--wb-green)"
          stroke="var(--wb-green-line)"
        />
      </g>
      <path
        d="M286 114h14m-5-5 6 5-6 5M368 114h14m-5-5 6 5-6 5"
        fill="none"
        stroke="var(--on-stage)"
        strokeWidth="2"
      />
      <path d="M236 114h34" stroke="var(--wb-blue-ink)" strokeWidth="4" strokeLinecap="round" />
      <path d="M318 114h34" stroke="var(--wb-amber-ink)" strokeWidth="4" strokeLinecap="round" />
      <path d="M399 114h26" stroke="var(--wb-green-ink)" strokeWidth="4" strokeLinecap="round" />
      {/* Captions */}
      <rect x="146" y="182" width="290" height="44" rx="8" fill="var(--surface)" opacity="0.12" />
      <rect x="164" y="194" width="232" height="7" rx="3.5" fill="var(--on-stage)" />
      <rect x="164" y="210" width="158" height="7" rx="3.5" fill="var(--on-stage-muted)" />

      {/* Desk */}
      <rect x="40" y="372" width="450" height="12" rx="6" fill="var(--primary)" />
      <path
        d="M78 384v34m374-34v34"
        stroke="var(--primary)"
        strokeWidth="10"
        strokeLinecap="round"
      />

      {/* Student */}
      <path d="M84 372c0-62 26-98 68-98s68 36 68 98z" fill="var(--ai)" />
      <circle cx="152" cy="238" r="40" fill="var(--wb-amber-line)" />
      <path
        d="M112 236c0-30 18-48 42-48 27 0 42 21 40 46-20 0-34-9-44-22-8 15-21 23-38 24z"
        fill="var(--ink)"
      />
      <path d="M140 244h.5m28 0h.5" stroke="var(--ink)" strokeWidth="6" strokeLinecap="round" />
      <path
        d="M143 259c6 6 15 6 21 0"
        fill="none"
        stroke="var(--ink)"
        strokeWidth="3"
        strokeLinecap="round"
      />

      {/* Laptop */}
      <path d="M208 372l20-82h120l-20 82z" fill="var(--line-strong)" />
      <circle cx="278" cy="331" r="11" fill="var(--surface)" />

      {/* Books and plant */}
      <rect x="372" y="352" width="84" height="20" rx="3" fill="var(--primary)" />
      <rect x="380" y="334" width="72" height="18" rx="3" fill="var(--wb-note)" />
      <rect x="376" y="318" width="66" height="16" rx="3" fill="var(--wb-green-line)" />
      <path d="M58 372l-6-38h36l-6 38z" fill="var(--wb-note)" />
      <path
        d="M70 334c-24-6-30-28-28-40 20 3 29 20 28 40zm0 0c20-8 28-32 24-48-19 6-28 27-24 48z"
        fill="var(--wb-green-line)"
      />

      {/* Checked by a person */}
      <rect
        x="346"
        y="262"
        width="150"
        height="46"
        rx="23"
        fill="var(--surface)"
        stroke="var(--line-strong)"
      />
      <circle cx="372" cy="285" r="12" fill="var(--success)" />
      <path d="M366 285l4 4 8-8" fill="none" stroke="var(--surface)" strokeWidth="3" />
      <rect x="392" y="276" width="84" height="7" rx="3.5" fill="var(--ink-secondary)" />
      <rect x="392" y="289" width="56" height="7" rx="3.5" fill="var(--line-strong)" />
    </svg>
  );
}

/** Choosing from a list of programmes. */
export function ChooseArt() {
  return (
    <svg {...frame} viewBox="0 0 160 110">
      <rect x="24" y="10" width="112" height="90" rx="8" fill="var(--wb-blue)" />
      <rect x="38" y="24" width="84" height="16" rx="4" fill="var(--surface)" />
      <rect x="38" y="47" width="84" height="16" rx="4" fill="var(--primary)" />
      <rect x="38" y="70" width="84" height="16" rx="4" fill="var(--surface)" />
      <path d="M104 55l5 5 8-10" fill="none" stroke="var(--on-primary)" strokeWidth="3" />
    </svg>
  );
}

/** A form filled in step by step. */
export function ApplyArt() {
  return (
    <svg {...frame} viewBox="0 0 160 110">
      <rect x="36" y="8" width="88" height="94" rx="8" fill="var(--wb-amber)" />
      <path
        d="M50 30h60M50 46h60M50 62h38"
        stroke="var(--wb-amber-ink)"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <circle cx="112" cy="82" r="20" fill="var(--success)" />
      <path d="M102 82l7 7 13-14" fill="none" stroke="var(--surface)" strokeWidth="4" />
    </svg>
  );
}

/** A lesson playing. */
export function LearnArt() {
  return (
    <svg {...frame} viewBox="0 0 160 110">
      <rect x="22" y="12" width="116" height="74" rx="8" fill="var(--stage)" />
      <circle cx="80" cy="49" r="19" fill="var(--wb-green)" />
      <path d="M74 39l17 10-17 10z" fill="var(--wb-green-ink)" />
      <path d="M12 96h136" stroke="var(--line-strong)" strokeWidth="6" strokeLinecap="round" />
    </svg>
  );
}

/** One drawing for each level of study. */
export function LevelArt({
  level,
}: {
  level: 'Undergraduate' | 'Postgraduate' | 'Microcredential';
}) {
  return (
    <svg {...frame} viewBox="0 0 240 130">
      {level === 'Undergraduate' ? (
        <>
          <rect width="240" height="130" rx="10" fill="var(--wb-blue)" />
          <path d="M120 30l68 28-68 28-68-28z" fill="var(--primary)" />
          <path d="M84 76v20c20 14 52 14 72 0V76l-36 15z" fill="var(--wb-blue-line)" />
          <path d="M188 58v34" stroke="var(--primary)" strokeWidth="4" />
          <circle cx="188" cy="96" r="6" fill="var(--wb-amber-line)" />
        </>
      ) : level === 'Postgraduate' ? (
        <>
          <rect width="240" height="130" rx="10" fill="var(--wb-green)" />
          <path
            d="M52 104V76m34 28V58m34 46V68m34 36V40"
            stroke="var(--wb-green-line)"
            strokeWidth="20"
          />
          <path
            d="M52 56l34-20 34 12 34-28 30 10"
            fill="none"
            stroke="var(--primary)"
            strokeWidth="4"
          />
          <circle cx="154" cy="20" r="6" fill="var(--primary)" />
        </>
      ) : (
        <>
          <rect width="240" height="130" rx="10" fill="var(--wb-amber)" />
          <circle cx="120" cy="54" r="30" fill="var(--wb-amber-line)" />
          <path
            d="M106 76l-12 36 18-8 10 16 10-38zm28 0l12 36-18-8-10 16-10-38z"
            fill="var(--wb-note)"
          />
          <path d="M108 54l8 8 16-17" fill="none" stroke="var(--surface)" strokeWidth="5" />
        </>
      )}
    </svg>
  );
}
