import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { AppModule } from './app.module.js';
import {
  API_PREFIX,
  API_PREFIX_EXCLUDE,
  buildOpenApiDocument,
  parseConfig,
} from './platform/index.js';

// The OpenAPI document of the API (Milestone 0 task 14; architecture:
// "Zod schemas -> OpenAPI"). Built from the whole application, as main.ts
// builds it, without connecting to anything, and kept as a reviewed file:
// a route or schema change shows up as a diff of apps/api/openapi/openapi.json.
// After an intended change run
//   pnpm --filter @ivu/api exec vitest run src/openapi.spec.ts -u
// and review the diff (CI never writes snapshots). Building fails on a route
// without a contract or with an input that has no Zod DTO.

describe('OpenAPI document (task 14)', () => {
  it('matches the reviewed openapi.json', async () => {
    const config = parseConfig({
      NODE_ENV: 'test',
      DATABASE_API_PASSWORD: 'test-only-not-used',
      DATABASE_API_HQ_PASSWORD: 'test-only-not-used',
      OPENFGA_STORE_ID: '01JF0000000000000000000STA',
      OPENFGA_AUTHORIZATION_MODEL_ID: '01JF0000000000000000000MDA',
      OPENFGA_API_KEY: 'test-only-openfga-api-key-1',
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
      VALKEY_API_PASSWORD: 'test-only-not-used',
    });
    const app = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();

    const document = buildOpenApiDocument(app, {
      prefix: API_PREFIX,
      excludeFromPrefix: API_PREFIX_EXCLUDE,
    });

    await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot(
      '../openapi/openapi.json',
    );
    expect(Object.keys(document.paths as object)).toEqual([
      '/health',
      '/v1/auth/backchannel-logout',
      '/v1/me',
      '/v1/tenants',
      '/v1/tenants/{id}',
    ]);
    await app.close();
  });
});
