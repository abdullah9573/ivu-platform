import { Logger } from '@nestjs/common';

// Operational alerts raised by background work (the outbox relay, scheduled
// database checks, the long-transaction monitor; NFR-10, threat model PG-7,
// PG-11). An alert carries a fixed code and IDs or object names only, never
// row content or personal data (TOP-8). Until the alerting service exists
// (Milestone 1 task 10, CloudWatch), the default sink writes an error log
// line that log-based alarms match on the `alert <source>.<code>` prefix.

/** One alert: a fixed code, the object it concerns, and a short message. */
export interface OperationalAlert {
  /** Where it comes from, for example `outbox`, `database`, `audit`, `jobs`. */
  readonly source: string;
  /** A fixed code such as `partition-grant` or `long-transaction`. */
  readonly code: string;
  /** The object concerned (a table, a stream, a pid), if any. */
  readonly subject?: string;
  readonly message: string;
}

/** Receives alerts. Implementations must not throw. */
export type AlertSink = (alert: OperationalAlert) => void;

/** The default sink: one error log line per alert (context `Alerts`). */
export function loggingAlertSink(logger: Pick<Logger, 'error'> = new Logger('Alerts')): AlertSink {
  return (alert) => {
    logger.error(
      `alert ${alert.source}.${alert.code}${alert.subject === undefined ? '' : ` [${alert.subject}]`}: ${alert.message}`,
    );
  };
}
