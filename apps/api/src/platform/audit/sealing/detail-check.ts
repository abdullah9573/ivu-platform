import type pg from 'pg';
import { canonicalJson } from '../chain/canonical-json.js';
import type { AuditEventRecord } from '../chain/encoding.js';
import {
  DetailSchemaError,
  validatePlainDetails,
  type AuditDetailSchema,
  type DetailJsonSchema,
  type PlainDetails,
} from '../writer/detail-schemas.js';

// The sealer's second look at plain details (database design D12): the
// writer and the insert trigger already refused bad rows, but a role with
// wider rights could have bypassed the writer. Any violation becomes an
// alert; the event is still sealed so the record stays complete.

export async function loadDetailSchemas(
  client: pg.PoolClient,
): Promise<Map<string, AuditDetailSchema>> {
  const { rows } = await client.query<{
    action: string;
    schema_version: string;
    allowed_keys: string[];
    json_schema: DetailJsonSchema;
  }>('SELECT action, schema_version::text, allowed_keys, json_schema FROM audit.detail_schemas');
  return new Map(
    rows.map((row) => [
      `${row.action}@${row.schema_version}`,
      {
        action: row.action,
        schemaVersion: Number(row.schema_version),
        allowedKeys: row.allowed_keys,
        jsonSchema: row.json_schema,
      },
    ]),
  );
}

/** A reason string (codes only, no values) when plain details break a rule; else null. */
export function plainDetailsViolation(
  event: AuditEventRecord,
  schemas: ReadonlyMap<string, AuditDetailSchema>,
): string | null {
  if (event.details === null || event.details_dek_id !== null) return null;
  const schema = schemas.get(`${event.action}@${event.schema_version}`);
  if (schema === undefined) return 'plain details for an unregistered action';
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.details.toString('utf8'));
  } catch {
    return 'plain details are not JSON';
  }
  try {
    validatePlainDetails(schema, parsed as PlainDetails);
  } catch (error) {
    return error instanceof DetailSchemaError ? error.message : 'plain details are invalid';
  }
  if (canonicalJson(parsed) !== event.details.toString('utf8')) {
    return 'plain details are not RFC 8785 canonical JSON';
  }
  return null;
}
