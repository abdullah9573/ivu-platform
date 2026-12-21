import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { AppModule } from './app.module.js';
import { checkRouteRules, parseConfig } from './platform/index.js';

// The CI route check (SEC-02; Milestone 0 task 13 "Done when": a route
// without an explicit permission rule fails a CI check). It builds the
// whole application, as main.ts does, without connecting to anything, and
// fails on any route that has no rule, names an unknown permission, or is
// public and still declares a rule. The policy guard also refuses such a
// route at run time (deny by default).

describe('every route has an explicit permission rule (SEC-02)', () => {
  it('finds no route without a valid rule in the application', async () => {
    const config = parseConfig({
      NODE_ENV: 'test',
      DATABASE_API_PASSWORD: 'test-only-not-used',
      DATABASE_API_HQ_PASSWORD: 'test-only-not-used',
      OPENFGA_STORE_ID: '01JF0000000000000000000STA',
      OPENFGA_AUTHORIZATION_MODEL_ID: '01JF0000000000000000000MDA',
      OPENFGA_API_CLIENT_SECRET: 'test-only-openfga-api-secret-1',
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
      VALKEY_API_PASSWORD: 'test-only-not-used',
    });
    // compile() builds every module and controller; lifecycle hooks (the
    // model check, connections) run only on init(), which is not called.
    const app = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();

    const summary = checkRouteRules(app);

    expect(summary.routes).toBeGreaterThan(0);
    expect(summary.findings).toEqual([]);
    await app.close();
  });
});
