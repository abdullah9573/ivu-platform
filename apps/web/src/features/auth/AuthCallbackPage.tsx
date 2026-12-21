'use client';

import { useEffect, useRef, useState } from 'react';
import { Banner, Button } from '@/design-system';
import { useNavigate } from '@/lib/router';
import { useAuth } from './AuthContext';
import type { ClientKind } from './oidc';
import { safeNext } from './portals';
import { SignInFrame } from './SignInFrame';

/** Props of AuthCallbackPage. */
export interface AuthCallbackPageProps {
  kind: ClientKind;
}

/**
 * Where Keycloak sends the browser back (`/<client>/auth/callback`). It takes the answer from the
 * address bar, removes it from there and from the history at once, exchanges the code for tokens
 * held in memory, and moves on to the page the person wanted, if they may open it.
 */
export function AuthCallbackPage({ kind }: AuthCallbackPageProps) {
  const { user, finishSignIn } = useAuth();
  const navigate = useNavigate();
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // A code can be used once: React's development double effect must not send it twice.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const url = window.location.href;
    window.history.replaceState(null, '', window.location.pathname);
    finishSignIn(kind, url).then(setReturnTo, () => setFailed(true));
  }, [kind, finishSignIn]);

  useEffect(() => {
    if (user && returnTo !== null) navigate(safeNext(returnTo, user));
  }, [user, returnTo, navigate]);

  if (failed)
    return (
      <SignInFrame>
        <div className="sign-in-form">
          <h1>We could not sign you in</h1>
          <Banner tone="danger" title="The sign-in did not finish.">
            It may have taken too long, or been opened twice. Start again.
          </Banner>
          <Button variant="primary" size="lg" href="/login">
            Sign in again
          </Button>
        </div>
      </SignInFrame>
    );
  return (
    <SignInFrame>
      <div className="sign-in-form" aria-busy="true">
        <h1>Signing you in…</h1>
      </div>
    </SignInFrame>
  );
}

/** Where Keycloak sends the browser after sign-out (`/<client>/auth/signed-out`). */
export function SignedOutPage() {
  return (
    <SignInFrame>
      <div className="sign-in-form">
        <h1>You are signed out</h1>
        <p className="sign-in-lead">
          To keep your account safe, close the browser if you are on a shared device.
        </p>
        <Button variant="primary" size="lg" href="/login">
          Sign in again
        </Button>
      </div>
    </SignInFrame>
  );
}
