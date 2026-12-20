'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AIBadge,
  Avatar,
  Banner,
  Button,
  Checkbox,
  StatusChip,
  TextField,
  Whiteboard,
  WhiteboardNode,
  WhiteboardNote,
} from '@/design-system';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';
import { api } from '@/lib/api';
import { useViewer } from '@/features/auth/useViewer';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useLiveClass } from '@/lib/useApi';
import type { LiveClass } from '@/mocks/fixtures';

const STATE = {
  answered: ['success', 'Answered'],
  now: ['info', 'Answering now'],
  waiting: ['neutral', 'Waiting'],
} as const;

/** A live AI class: stage, captions and the question queue. */
export function LiveClassPage() {
  const { id = '' } = useParams();
  const q = useLiveClass(id);
  return <QueryState q={q}>{(c) => <Room c={c} />}</QueryState>;
}

function Room({ c }: { c: LiveClass }) {
  const viewer = useViewer();
  const [captionsOn, setCaptionsOn] = useState(true);
  const [textOnly, setTextOnly] = useState(false);
  const [i, setI] = useState(0);
  const [text, setText] = useState('');
  const [mine, setMine] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const keyFor = useIdempotencyKey();
  const helpRound = useRef(0);

  const ask = async () => {
    const question = text.trim();
    if (!question) {
      setNote('Type your question first.');
      return;
    }
    try {
      await api.askInClass(c.id, question, keyFor([mine.length, question]));
      setMine((list) => [...list, question]);
      setText('');
      setNote('');
    } catch {
      setNote('Your question was not sent. It is kept here. Try again.');
    }
  };

  const helpKeyFor = useIdempotencyKey();
  const askPerson = async () => {
    try {
      await api.create(
        'me/tickets',
        { subject: `Help in class: ${c.title}` },
        viewer,
        helpKeyFor(helpRound.current),
      );
      helpRound.current += 1;
      setNote('We have asked a person to help you. Follow it under Requests.');
    } catch {
      setNote('We could not reach a person. Try again.');
    }
  };

  // Captions advance on their own unless the person prefers reduced motion.
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = setInterval(() => setI((n) => (n + 1) % c.captions.length), 4000);
    return () => clearInterval(t);
  }, [c.captions.length]);

  return (
    <div className="live">
      <header className="live-bar">
        <div>
          <h1 className="live-title">{c.title}</h1>
          <span className="muted">
            {c.topic} · {c.professor}
          </span>
        </div>
        <div className="live-bar-right">
          <StatusChip tone="danger" dot>
            Live
          </StatusChip>
          <AIBadge>AI-led class</AIBadge>
          <Button variant="danger" href={`/app/courses/${c.courseId}`}>
            Leave class
          </Button>
        </div>
      </header>

      <div className="live-grid">
        <section aria-label="Class" className="live-left">
          {textOnly ? (
            <Banner tone="info" title="Text-only mode is on.">
              You get the transcript and slides without video. Your place is saved if your
              connection drops.
            </Banner>
          ) : null}
          <div className="stage" role="region" aria-label="Class stage">
            <div className="stage-top">
              <Avatar
                initials={c.professor.split(' ').pop() || 'A'}
                name={c.professor}
                ai
                size={56}
              />
              <div>
                <strong>{c.professor}</strong>
                <div className="on-stage-muted">Teaching now</div>
              </div>
            </div>
            {captionsOn ? (
              <p className="stage-captions" aria-live="off">
                {c.captions[i]?.text}
              </p>
            ) : null}
          </div>
          {/* The whiteboard is its own dotted white surface, not part of the dark stage (Design
              WhiteboardNode preview; the stage is for the professor and code only). Text-only
              mode drops the drawing but never the teaching: the same steps and note as plain
              text (AGENTS.md section 4, students are protected; README, text-only mode). */}
          {textOnly ? (
            <section aria-label="Whiteboard" className="board-text">
              <ol>
                {c.board.map((node) => (
                  <li key={node.label}>
                    {node.label}
                    {node.sub ? <span className="muted"> ({node.sub})</span> : null}
                  </li>
                ))}
              </ol>
              <p>{c.boardNote}</p>
            </section>
          ) : (
            <Whiteboard label={`Whiteboard: ${c.board.map((n) => n.label).join(', then ')}`}>
              {c.board.map((node) => (
                <WhiteboardNode key={node.label} kind={node.kind} sub={node.sub}>
                  {node.label}
                </WhiteboardNode>
              ))}
              <WhiteboardNote>{c.boardNote}</WhiteboardNote>
            </Whiteboard>
          )}
          <div className="row" style={{ gap: 'var(--space-6)' }}>
            <Checkbox label="Captions" checked={captionsOn} onChange={setCaptionsOn} />
            <Checkbox
              label="Text only (uses less data)"
              checked={textOnly}
              onChange={setTextOnly}
            />
          </div>
        </section>

        <aside className="live-right" aria-label="Questions">
          <h2>Questions</h2>
          <p className="muted">
            The professor answers questions in order. You can interrupt at any time.
          </p>
          <ul className="schedule queue">
            {c.queue.map((q) => (
              <li key={q.id}>
                <span className="muted">{q.who}</span>
                <span>
                  {q.text}
                  <br />
                  <StatusChip tone={STATE[q.state][0]}>{STATE[q.state][1]}</StatusChip>
                </span>
              </li>
            ))}
            {mine.map((question) => (
              <li key={question}>
                <span className="muted">You</span>
                <span>
                  {question}
                  <br />
                  <StatusChip tone="neutral">Waiting</StatusChip>
                </span>
              </li>
            ))}
          </ul>
          <TextField
            label="Ask a question"
            placeholder="Type your question"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {note ? <p role="status">{note}</p> : null}
          <div className="row">
            <Button variant="primary" onClick={() => void ask()}>
              Send my question
            </Button>
            <Button onClick={() => void askPerson()}>Ask a person</Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
