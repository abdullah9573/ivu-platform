import { render, screen } from '@testing-library/react';
import {
  LATER_PHASE_PAGES,
  laterPhaseOf,
  SAMPLE_DATA_TITLE,
  staticSampleOutsideMocks,
} from './laterPhase';
import { useLaterPhaseMode } from './LaterPhaseMode';
import { LaterPhaseGate } from './LaterPhaseGate';

const Page = () => (
  <>
    <p>Page content</p>
    <button type="button">Approve</button>
  </>
);

describe('later-phase pages (owner decision 9)', () => {
  it('matches a page and its sub-pages, but not a longer name', () => {
    expect(laterPhaseOf('/staff/moderation')?.kind).toBe('sample');
    expect(laterPhaseOf('/staff/moderation/m1')?.kind).toBe('sample');
    expect(laterPhaseOf('/staff/moderationx')).toBeUndefined();
    expect(laterPhaseOf('/app/enrolment')).toBeUndefined();
  });

  it('never covers the safeguarding screens (task 47)', () => {
    expect(laterPhaseOf('/franchise/quality')?.kind).toBe('sample');
    expect(laterPhaseOf('/franchise/quality/safeguarding')).toBeUndefined();
    expect(laterPhaseOf('/franchise/quality/safeguarding/s1')).toBeUndefined();
  });

  it('covers the help desk and the quality audits', () => {
    for (const path of ['/staff/support', '/hq/quality', '/franchise/quality/f1']) {
      expect(laterPhaseOf(path)?.kind).toBe('sample');
    }
  });

  it('allows sample records only on staff, franchise and headquarters pages', () => {
    for (const page of LATER_PHASE_PAGES.filter((p) => p.kind === 'sample')) {
      expect(page.prefix).toMatch(/^\/(staff|franchise|hq)\//);
    }
  });

  it('leaves a pilot page as it is', () => {
    render(
      <LaterPhaseGate pathname="/app/fees" mocks={false}>
        <Page />
      </LaterPhaseGate>,
    );
    expect(screen.getByText('Page content')).toBeInTheDocument();
    expect(screen.queryByText(SAMPLE_DATA_TITLE)).not.toBeInTheDocument();
  });

  it('labels a staff sample page in mock mode', () => {
    render(
      <LaterPhaseGate pathname="/staff/appeals" mocks>
        <Page />
      </LaterPhaseGate>,
    );
    expect(screen.getByText(SAMPLE_DATA_TITLE)).toBeInTheDocument();
    expect(screen.getByText('Page content')).toBeInTheDocument();
  });

  it.each(['/staff/appeals', '/hq/settlements'])(
    'shows sample content under the banner, with actions locked, on %s outside mock mode (task 43)',
    (pathname) => {
      const Locked = () => (useLaterPhaseMode().locked ? <p>Locked</p> : <p>Open</p>);
      render(
        <LaterPhaseGate pathname={pathname} mocks={false}>
          <Page />
          <Locked />
        </LaterPhaseGate>,
      );
      expect(screen.getByText(SAMPLE_DATA_TITLE)).toBeInTheDocument();
      expect(screen.getByText('Page content')).toBeInTheDocument();
      expect(screen.getByText('Locked')).toBeInTheDocument();
    },
  );

  it('keeps actions open in mock mode, where every record is a preview record', () => {
    const Locked = () => (useLaterPhaseMode().locked ? <p>Locked</p> : <p>Open</p>);
    render(
      <LaterPhaseGate pathname="/staff/appeals" mocks>
        <Locked />
      </LaterPhaseGate>,
    );
    expect(screen.getByText('Open')).toBeInTheDocument();
  });

  it('never shows static samples on franchise, own-record or public pages', () => {
    for (const path of ['/franchise/settlements', '/app/grades', '/exam/e1', '/verify']) {
      expect(staticSampleOutsideMocks(path)).toBe(false);
    }
    expect(staticSampleOutsideMocks('/hq/quality')).toBe(true);
    expect(staticSampleOutsideMocks('/hq/people')).toBe(false);
  });

  it.each(['/franchise/settlements', '/app/grades', '/exam/e1', '/verify', '/centres'])(
    'shows an empty state, no records and no actions on %s outside mock mode',
    (pathname) => {
      render(
        <LaterPhaseGate pathname={pathname} mocks={false}>
          <Page />
        </LaterPhaseGate>,
      );
      expect(screen.getByText('This feature is coming')).toBeInTheDocument();
      expect(screen.queryByText('Page content')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByText(SAMPLE_DATA_TITLE)).not.toBeInTheDocument();
    },
  );

  it('never shows sample data on a public page, even in mock mode', () => {
    render(
      <LaterPhaseGate pathname="/verify" mocks>
        <Page />
      </LaterPhaseGate>,
    );
    expect(screen.getByText('This feature is coming')).toBeInTheDocument();
    expect(screen.queryByText('Page content')).not.toBeInTheDocument();
  });

  it('labels the preview of a personal page in mock mode', () => {
    render(
      <LaterPhaseGate pathname="/app/grades" mocks>
        <Page />
      </LaterPhaseGate>,
    );
    expect(screen.getByText(SAMPLE_DATA_TITLE)).toBeInTheDocument();
    expect(screen.getByText('Page content')).toBeInTheDocument();
  });
});
