// The cell's HQ tenant id (database design D2: HQ is a real tenant row). It
// is the literal compiled into app.hq_tenant_id() by the migration
// db/migrations/app/20261218000200_tenant_context.pre.sql; an integration
// test compares the two.
export const HQ_TENANT_ID = '019b2a00-0000-7000-8000-000000000001';
