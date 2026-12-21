'use client';

import {
  Fragment,
  useEffect,
  useRef,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { AIBadge, Button, Icon, StatusChip } from '@/design-system';
import {
  AI_DOES,
  AI_PROFESSOR_2,
  CLASSMATES,
  CLOSING,
  EXAMPLE_BOARD,
  EXAMPLE_BOARD_NOTE,
  EXAMPLE_LESSON,
  HERO_EYEBROW,
  HERO_POINTS,
  HERO_TEXT,
  HOME_PORTRAIT,
  HOW_LEARNING_WORKS,
  IN_CHARGE,
  LEARN_CARD_IMAGE,
  LEARN_IMAGE,
  PARTS,
  PATHS,
  PEOPLE_DECIDE,
  RECORD_STEPS,
  TRUST,
  type HomeImage,
} from '@/content/home';
import { Avatar, ClassroomPreview } from './ClassroomPreview';
import { usePrefersReducedMotion, useRevealOnScroll, useScrollProgress } from './motion';

/** The hero title. Each word rises in turn (CSS, `.hero-word`); screen readers read one line. */
const HERO_TITLE = 'A university where AI professors teach you';

/**
 * A photo of real people studying, below the fold: its own width and height keep the space
 * before it loads (no layout shift), and it loads only when it comes near the screen. The frame
 * clips the gentle zoom of the scroll reveal. Never labelled AI: these are real photos.
 */
function Photo({
  image,
  sizes,
  className,
}: {
  image: HomeImage;
  sizes: string;
  className: string;
}) {
  return (
    <div className={`home-photo ${className}`} data-reveal="zoom">
      <img
        src={image.src}
        srcSet={image.srcSet}
        sizes={sizes}
        width={image.width}
        height={image.height}
        alt={image.alt}
        loading="lazy"
        decoding="async"
      />
    </div>
  );
}

/** A stagger index for children of a revealed group (CSS `--i`). */
function stagger(i: number): CSSProperties {
  return { '--i': i } as CSSProperties;
}

/** The picture at the top of each "three parts" card. */
function PartMedia({ index }: { index: number }): ReactNode {
  if (index === 0) {
    return (
      <div className="part-media part-media-ai">
        <Avatar media={LEARN_CARD_IMAGE} sizes="(width <= 900px) 90vw, 380px" />
        <span className="part-media-badge">
          <AIBadge>AI lecturer</AIBadge>
          <span className="part-media-note">AI-generated likeness</span>
        </span>
      </div>
    );
  }
  if (index === 1) {
    // Labels only: the parts of studying the platform keeps together, no records (decision log
    // 2026-12-20: public pages show no sample data).
    return (
      <div className="part-media part-media-ui" aria-hidden="true">
        <ol>
          {RECORD_STEPS.map((step, i) => (
            <li key={step} style={stagger(i)}>
              <span className="part-media-dot" />
              {step}
            </li>
          ))}
        </ol>
      </div>
    );
  }
  const centre = PATHS[1]?.image;
  return centre ? (
    <Photo image={centre} sizes="(width <= 900px) 90vw, 380px" className="part-media" />
  ) : null;
}

/** The small product picture beside each "How learning works" step. Pictures, not records. */
function StepVignette({ index }: { index: number }) {
  if (index === 0) {
    return (
      <div className="vignette vignette-live" aria-hidden="true">
        <div className="vignette-live-tile">
          <Avatar media={HOME_PORTRAIT} sizes="96px" />
          <span className="vignette-live-pill">Live</span>
        </div>
        <div className="vignette-live-text">
          <span className="vignette-chip-ai">AI professor</span>
          <p>{EXAMPLE_LESSON.captions[1]}</p>
          <span className="vignette-note">Example lesson · AI-generated likeness</span>
        </div>
      </div>
    );
  }
  if (index === 1) {
    return (
      <div className="vignette vignette-chat" aria-hidden="true">
        <span className="vignette-note">Example lesson</span>
        <p className="vignette-q">{EXAMPLE_LESSON.question}</p>
        <span className="vignette-typing">
          <span />
          <span />
          <span />
        </span>
        <p className="vignette-a">
          <span className="vignette-chip-ai">AI tutor</span>
          {EXAMPLE_LESSON.answer}
        </p>
      </div>
    );
  }
  return (
    <div className="vignette vignette-release" aria-hidden="true">
      <span className="vignette-note">Results</span>
      <span className="vignette-stamp">
        <StatusChip tone="success">Released by IVU academics</StatusChip>
      </span>
      <span className="vignette-note">After moderation and approval by people</span>
    </div>
  );
}

/**
 * The public home page. In two or three seconds a first visit should see the whole idea of IVU
 * (AGENTS.md section 3): one AI-native university where AI professors teach live classes and an
 * AI tutor helps any time, real academics oversee marking and decide awards, and students study
 * online or at a learning centre, with admissions, records and the centres in one platform.
 *
 * Layout from the home page research (PR #54) and the owner's decisions of 2026-12-21
 * ("Storytelling + Feature-Rich", glass, navy and gold): a dark hero with a short promise, one
 * primary button and a trust row, beside an animated live virtual classroom with AI-generated
 * avatars; then glass feature cards for the three parts, a scroll-lit timeline of how learning
 * works, the AI and academics split, two paths beside a photo collage, honesty and
 * accessibility, and an animated closing band. Exactly one primary button on the page (Design
 * principle 1, kept on the public site).
 *
 * Motion is calm and optional (`./motion`): reveals as sections scroll in, a soft light that
 * follows the mouse in the hero, a small tilt of the scene; reduced motion shows everything still.
 *
 * It loads no records: a public page never shows sample data (decision log 2026-12-20); the
 * lesson pictures are labelled as an example. It says nothing about the awarding body or
 * recognition beyond "ask us before you pay" (HEF-03, M1 Q-14), and no numbers, logos or
 * testimonials, since none are verified.
 */
export function HomePage() {
  const rootRef = useRef<HTMLDivElement>(null);
  const heroRef = useRef<HTMLElement>(null);
  const tiltRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLOListElement>(null);
  const frame = useRef(0);
  const reduced = usePrefersReducedMotion();
  useRevealOnScroll(rootRef, reduced);
  useScrollProgress(timelineRef, reduced);
  // A pending pointer frame never runs after the page is gone.
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // A soft light follows the mouse across the hero, and the scene tilts a little toward it
  // (desktop only, CSS `@media (hover: hover)`): depth the visitor causes, never motion on its own.
  function onPointerMove(e: PointerEvent<HTMLElement>) {
    if (reduced || e.pointerType !== 'mouse') return;
    const hero = heroRef.current;
    const scene = tiltRef.current;
    if (!hero || !scene) return;
    const r = hero.getBoundingClientRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    const x = px / r.width - 0.5;
    const y = py / r.height - 0.5;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      hero.style.setProperty('--mx', `${px.toFixed(0)}px`);
      hero.style.setProperty('--my', `${py.toFixed(0)}px`);
      scene.style.setProperty('--tilt-x', `${(-y * 4).toFixed(2)}deg`);
      scene.style.setProperty('--tilt-y', `${(x * 5).toFixed(2)}deg`);
    });
  }
  function onPointerLeave() {
    tiltRef.current?.style.setProperty('--tilt-x', '0deg');
    tiltRef.current?.style.setProperty('--tilt-y', '0deg');
  }

  return (
    <div className="pub-home" ref={rootRef}>
      <section
        ref={heroRef}
        className="home-hero"
        aria-labelledby="hero-title"
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
      >
        <div className="home-hero-glow" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="home-hero-cursor" aria-hidden="true" />
        <div className="pub-wrap home-hero-grid">
          <div className="hero-copy">
            <p className="hero-eyebrow">
              <span className="hero-eyebrow-dot" aria-hidden="true" />
              {HERO_EYEBROW}
            </p>
            <h1 id="hero-title" className="hero-title" aria-label={HERO_TITLE}>
              {HERO_TITLE.split(' ').map((w, i, all) => (
                <Fragment key={`${w}-${i}`}>
                  <span className="hero-word" style={stagger(i)} aria-hidden="true">
                    {w}
                  </span>
                  {i < all.length - 1 ? ' ' : null}
                </Fragment>
              ))}
            </h1>
            <p className="hero-text">{HERO_TEXT}</p>
            <div className="hero-actions">
              <Button variant="primary" size="lg" href="/programmes">
                Explore programmes
              </Button>
              <Button size="lg" href="#how">
                See how it works
              </Button>
            </div>
          </div>
          <div className="hero-scene" ref={tiltRef}>
            <ClassroomPreview
              professor={HOME_PORTRAIT}
              classmates={CLASSMATES}
              lesson={EXAMPLE_LESSON}
              board={EXAMPLE_BOARD}
              boardNote={EXAMPLE_BOARD_NOTE}
            />
          </div>
          {/* After the scene in the page order, so on a phone the classroom shows right after the
              buttons and keyboard order matches what is on screen (WCAG 1.3.2, 2.4.3). */}
          <div className="hero-trust">
            <ul className="hero-points" aria-label="How IVU works">
              {HERO_POINTS.map((p) => (
                <li key={p}>
                  <Icon name="check" size={18} />
                  {p}
                </li>
              ))}
            </ul>
            <p className="hero-partner">
              Run a centre? <a href="/franchise-opportunities">Open an IVU learning centre</a>
            </p>
          </div>
        </div>
      </section>

      <section className="home-band home-band-soft" aria-labelledby="parts">
        <div className="pub-wrap">
          <div className="home-head" data-reveal="">
            <p className="home-kicker">The platform</p>
            <h2 id="parts">One university, three parts</h2>
            <p>Everything you need to study, from your first question to your certificate.</p>
          </div>
          <ul className="home-parts" data-reveal="group">
            {PARTS.map((p, i) => (
              <li key={p.title} className="part-card" style={stagger(i)}>
                <PartMedia index={i} />
                <div className="part-body">
                  <span className="home-icon">
                    <Icon name={p.icon} size={22} />
                  </span>
                  <h3>{p.title}</h3>
                  <p>{p.text}</p>
                  <a href={p.href} className="home-more">
                    {p.action}
                    <span className="home-arrow" aria-hidden="true">
                      →
                    </span>
                  </a>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="home-band" aria-labelledby="how">
        <div className="pub-wrap">
          <div className="home-head" data-reveal="">
            <p className="home-kicker">Your week</p>
            <h2 id="how">How learning works</h2>
            <p>Three steps, the same in every programme.</p>
          </div>
          <ol className="home-timeline" ref={timelineRef}>
            {HOW_LEARNING_WORKS.map((s, i) => (
              <li key={s.title} className="timeline-step" data-reveal="step">
                <span className="timeline-dot" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="timeline-text">
                  <h3>{s.title}</h3>
                  <p>{s.text}</p>
                </div>
                <StepVignette index={i} />
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="home-band home-band-soft" aria-labelledby="in-charge">
        <div className="pub-wrap">
          <div className="home-head" data-reveal="">
            <p className="home-kicker">Who decides</p>
            <h2 id="in-charge">People stay in charge</h2>
            <p>{IN_CHARGE}</p>
          </div>
          <div className="home-split">
            <div className="home-split-col home-split-ai" data-reveal="left">
              <div className="split-faces">
                <Avatar media={HOME_PORTRAIT} sizes="56px" />
                <Avatar media={AI_PROFESSOR_2} sizes="56px" />
                <span className="split-faces-note">AI-generated likenesses</span>
              </div>
              <h3>
                <Icon name="ai" size={20} /> What the AI does
              </h3>
              <ul>
                {AI_DOES.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </div>
            <div className="home-split-divider" aria-hidden="true">
              <span>proposes</span>
              <span className="home-split-arrow">→</span>
              <span>decides</span>
            </div>
            <div className="home-split-col home-split-people" data-reveal="right">
              <h3>
                <Icon name="check" size={20} /> What IVU academics decide
              </h3>
              <ul>
                {PEOPLE_DECIDE.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="home-band" aria-labelledby="paths">
        <div className="pub-wrap home-paths-wrap">
          <div className="home-collage">
            {PATHS[0] ? (
              <Photo
                image={PATHS[0].image}
                sizes="(width <= 900px) 80vw, 460px"
                className="collage-main"
              />
            ) : null}
            <Photo
              image={LEARN_IMAGE}
              sizes="(width <= 900px) 45vw, 240px"
              className="collage-side"
            />
          </div>
          <div>
            <div className="home-head" data-reveal="">
              <p className="home-kicker">Start here</p>
              <h2 id="paths">Choose your path</h2>
            </div>
            <div className="home-paths" data-reveal="group">
              {PATHS.map((p, i) => (
                <div key={p.id} className="home-path" style={stagger(i)}>
                  <h3 id={p.id}>{p.title}</h3>
                  <p>{p.text}</p>
                  <Button href={p.href} aria-describedby={p.id}>
                    {p.action}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="home-band home-band-soft" aria-labelledby="trust">
        <div className="pub-wrap">
          <div className="home-head" data-reveal="">
            <p className="home-kicker">Our promises</p>
            <h2 id="trust">How IVU protects you</h2>
          </div>
          <ul className="home-trust" data-reveal="group">
            {TRUST.map((t, i) => (
              <li key={t.title} style={stagger(i)}>
                <span className="home-icon">
                  <Icon name={t.icon} size={22} />
                </span>
                <div>
                  <h3>{t.title}</h3>
                  <p>{t.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="home-closing" aria-labelledby="closing" data-reveal="band">
        <div className="home-closing-glow" aria-hidden="true" />
        <div className="pub-wrap home-closing-inner">
          <h2 id="closing">{CLOSING.title}</h2>
          <p>{CLOSING.text}</p>
          <div className="hero-actions">
            <Button size="lg" href="/programmes" className="home-closing-btn">
              Explore programmes
            </Button>
            <a href="/help" className="home-closing-link">
              Ask a question
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
