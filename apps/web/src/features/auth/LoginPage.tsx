'use client';

import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate, useQueryParams } from '@/lib/router';
import { Banner, Button, Icon } from '@/design-system';
import { BUILDING_ICON, OrDivider, SECOND_CHECK_NOTE, SignInFrame } from './SignInFrame';
import { useAuth } from './AuthContext';
import { safeNext } from './portals';
import { USE_MOCKS } from '@/lib/mode';
import type { ClientKind } from './oidc';

/**
 * Staff, franchise and headquarters pages sign in through the staff client; the rest through the
 * student and applicant client.
 */
const clientFor = (next: string | null): ClientKind =>
  next && /^\/(staff|franchise|hq)(\/|$)/.test(next) ? 'staff' : 'applicant';

// TODO(M1-37b): a Keycloak login theme for the realm that matches this page (the Design's
// "2. Public site and sign-in.pdf", page 14): the same split frame, wordmark, "Welcome back",
// the "University email" and "Password" fields with "Forgot password?", the navy "Sign in", the
// second-check note and the navy panel, built from the design tokens. It is infrastructure
// (docker/keycloak), so it belongs with the API side of web sign-in.
/**
 * Sign-in with Keycloak (task 37). The page keeps the Design's layout, but the email and password
 * are typed on the Keycloak page, never here: "Sign in" starts the redirect, and "Sign in with my
 * organisation" uses the staff client, which asks for the second check.
 */
function KeycloakSignIn({ next }: { next: string | null }) {
  const { canUseKeycloak, startSignIn } = useAuth();
  const [busy, setBusy] = useState(false);
  const go = (kind: ClientKind) => {
    setBusy(true);
    void startSignIn(kind, next ?? '/').catch(() => setBusy(false));
  };
  return (
    <div className="sign-in-form">
      <h1>Welcome back</h1>
      <p className="sign-in-lead">
        Students, teachers, staff and centres all sign in here. We will take you to the right place.
      </p>
      {canUseKeycloak ? (
        <>
          <p className="sign-in-note">
            You type your university email and password on our secure sign-in page.{' '}
            <a href="/reset-password">Forgot password?</a>
          </p>
          <Button variant="primary" size="lg" disabled={busy} onClick={() => go(clientFor(next))}>
            {busy ? 'Opening sign-in…' : 'Sign in'}
          </Button>
          <OrDivider />
          <Button size="lg" disabled={busy} aria-describedby="sso-who" onClick={() => go('staff')}>
            <Icon name={BUILDING_ICON} />
            Sign in with my organisation (SSO)
          </Button>
          {/* The Design's words are kept; this line says who the button is for, because staff,
              franchise and HQ accounts sign in through the staff client (decision log). */}
          <p className="sign-in-note" id="sso-who">
            Staff, franchise and headquarters accounts sign in here.
          </p>
          <p className="sign-in-note">{SECOND_CHECK_NOTE}</p>
        </>
      ) : (
        <Banner tone="warning" title="Sign-in is not available right now.">
          Try again later. If this goes on, contact support.
        </Banner>
      )}
    </div>
  );
}

// The condition is written out here, as in lib/api.ts, so a production build drops the preview
// form and its module (milestone 1 Decisions 23).
const PreviewLoginPage =
  process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_USE_MOCKS !== 'false'
    ? lazy(() => import('./PreviewLoginPage').then((m) => ({ default: m.PreviewLoginPage })))
    : null;

/** The sign-in page: Keycloak, or the preview form in mock mode. */
export function LoginPage() {
  const params = useQueryParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  useEffect(() => {
    if (user) navigate(safeNext(params.get('next'), user));
  }, [user, params, navigate]);
  if (user) return null;
  return (
    <SignInFrame>
      {!USE_MOCKS || !PreviewLoginPage ? (
        <KeycloakSignIn next={params.get('next')} />
      ) : (
        <Suspense>
          <PreviewLoginPage />
        </Suspense>
      )}
    </SignInFrame>
  );
}
