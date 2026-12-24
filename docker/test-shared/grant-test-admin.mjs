// Gives the test-only admin client `admin` of system:fga in the access-control
// store of the shared local OpenFGA, as the global setup does for a fresh one
// (apps/api/src/platform/authz/testing/openfga-container.ts), so each test
// file can create its own store. Run by scripts/test-shared.sh against the
// bootstrap server only, signed in as the deploy client. Local tests only.
const { TOKEN_URL, API_URL, DEPLOY_SECRET, STORE_ID, MODEL_ID } = process.env;

const tokenResponse = await fetch(TOKEN_URL, {
  method: 'POST',
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: 'ivu-openfga-deploy',
    client_secret: DEPLOY_SECRET ?? '',
    audience: 'openfga',
  }),
});
if (!tokenResponse.ok) {
  console.error(`grant-test-admin: token request failed (${tokenResponse.status})`);
  process.exit(1);
}
const { access_token: accessToken } = await tokenResponse.json();

const response = await fetch(`${API_URL}/stores/${STORE_ID}/write`, {
  method: 'POST',
  headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    writes: {
      tuple_keys: [
        { user: 'application:ivu-openfga-test-admin', relation: 'admin', object: 'system:fga' },
      ],
    },
    authorization_model_id: MODEL_ID,
  }),
});
if (!response.ok) {
  console.error(`grant-test-admin: write failed (${response.status}): ${await response.text()}`);
  process.exit(1);
}
