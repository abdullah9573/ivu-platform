'use client';

import { useEffect, useState } from 'react';
import { useViewer } from '@/features/auth/useViewer';
import { useParams } from '@/lib/router';
import { AIBadge, Banner, Button, Checkbox, ProgressBar, Tabs, TextArea } from '@/design-system';
import { QueryState } from '@/lib/QueryState';
import { useCourse, useLessonContent } from '@/lib/useApi';

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** One lesson with its transcript and notes. */
export function LessonPage() {
  const { id = '', lessonId = '' } = useParams();
  const course = useCourse(id);
  const content = useLessonContent(lessonId);
  const [tab, setTab] = useState('transcript');
  const [textOnly, setTextOnly] = useState(false);
  const [bookmarked, setBookmarked] = useState(false);
  const [note, setNote] = useState('');
  const { personId } = useViewer();
  // Kept per person, so a shared device never shows someone else's notes.
  const scope = `${personId}-${lessonId}`;
  useEffect(() => {
    setBookmarked(window.localStorage.getItem(`ivu-bm-${scope}`) === '1');
    setNote(window.localStorage.getItem(`ivu-note-${scope}`) ?? '');
  }, [scope]);
  const [done, setDone] = useState(false);

  const saveNote = (v: string) => {
    setNote(v);
    window.localStorage.setItem(`ivu-note-${scope}`, v);
  };
  const toggleBookmark = () => {
    const n = !bookmarked;
    setBookmarked(n);
    window.localStorage.setItem(`ivu-bm-${scope}`, n ? '1' : '0');
  };

  return (
    <QueryState q={course}>
      {(c) => {
        const idx = c.lessons.findIndex((l) => l.id === lessonId);
        const lesson = c.lessons[idx];
        if (!lesson)
          return (
            <Banner tone="danger" title="We could not find this lesson.">
              Go back to the course and choose a lesson from the list.
            </Banner>
          );
        const prev = c.lessons[idx - 1];
        const next = c.lessons[idx + 1];
        return (
          <>
            <h1>{lesson.title}</h1>
            <p className="muted">
              Week {lesson.week} · {lesson.kind} · {lesson.minutes} min · {c.code} {c.title}
            </p>
            <QueryState q={content}>
              {(lc) => (
                <>
                  <div className="stage lesson-stage" role="region" aria-label="Lesson">
                    {textOnly ? (
                      <p className="stage-captions">
                        Text-only mode. Read the transcript below. Video is off to save data.
                      </p>
                    ) : (
                      <>
                        <div className="stage-top">
                          <AIBadge>AI professor</AIBadge>
                          <span className="on-stage-muted">{c.professor}</span>
                        </div>
                        <div className="lesson-play">
                          <Button variant="primary" size="lg">
                            {lc.resumeSec ? `Resume at ${clock(lc.resumeSec)}` : 'Play lesson'}
                          </Button>
                        </div>
                      </>
                    )}
                    <ProgressBar
                      label="Lesson progress"
                      value={Math.round((lc.resumeSec / lc.durationSec) * 100)}
                      valueText={`${clock(lc.resumeSec)} of ${clock(lc.durationSec)}`}
                    />
                  </div>
                  <div className="row" style={{ gap: 'var(--space-6)', alignItems: 'center' }}>
                    <Checkbox
                      label="Text only (uses less data)"
                      checked={textOnly}
                      onChange={setTextOnly}
                    />
                    <Button aria-pressed={bookmarked} onClick={toggleBookmark}>
                      {bookmarked ? 'Remove bookmark' : 'Bookmark this lesson'}
                    </Button>
                  </div>
                  <Tabs
                    label="Lesson tools"
                    tabs={[
                      { id: 'transcript', label: 'Transcript' },
                      { id: 'notes', label: 'My notes' },
                    ]}
                    current={tab}
                    onChange={setTab}
                  />
                  {tab === 'transcript' ? (
                    <>
                      {/* The AI professor wrote and spoke this text, so it is labelled (principle 7). */}
                      <p style={{ margin: 0 }}>
                        <AIBadge>Spoken by the AI professor</AIBadge>
                      </p>
                      <ol className="schedule" aria-label="Transcript">
                        {lc.transcript.map((l) => (
                          <li key={l.t}>
                            <time>{clock(l.t)}</time>
                            <span>{l.text}</span>
                          </li>
                        ))}
                      </ol>
                    </>
                  ) : (
                    <TextArea
                      label="Notes for this lesson"
                      hint="Saved on this device until you sign out."
                      value={note}
                      onChange={saveNote}
                      rows={6}
                    />
                  )}
                  {done ? (
                    <Banner tone="success" title="Marked as done.">
                      This is a preview. Your progress is not saved yet.
                    </Banner>
                  ) : null}
                  <div className="row">
                    {prev ? (
                      <Button href={`/app/courses/${id}/lessons/${prev.id}`}>
                        Previous lesson
                      </Button>
                    ) : null}
                    {/* Secondary: the lesson player is this screen's one primary action. */}
                    <Button onClick={() => setDone(true)}>Mark as done</Button>
                    {next ? (
                      <Button href={`/app/courses/${id}/lessons/${next.id}`}>Next lesson</Button>
                    ) : null}
                    <Button variant="ai" href="/app/tutor">
                      Ask the tutor about this lesson
                    </Button>
                  </div>
                </>
              )}
            </QueryState>
          </>
        );
      }}
    </QueryState>
  );
}
