import type { Pool } from 'pg';
import { splitLongText } from '../../core/split.js';
import type { Logger } from '../../logger.js';
import { audienceError, resolveAudience } from './audience.js';
import { lockCalendarEvent } from './calendar.js';
import type { EventChannel } from './message-contracts.js';
import { assertSendable, eventMessagingOptions, readEventMessage } from './messages.js';
import { EventError, eventTransaction } from './programs.js';

export type DeliveryPayload =
  | { kind: 'text'; text: string }
  | { kind: 'file'; id: string }
  | { kind: 'email'; subject: string; text: string; files: string[] };

export interface EventDelivery {
  recipient: string;
  position: number;
  attempts: number;
  address: string;
  channel: EventChannel;
  payload: DeliveryPayload;
}

export type DeliveryResult =
  | { state: 'accepted'; id: string }
  | { state: 'retry'; afterMs: number }
  | { state: 'failed' | 'unknown'; code: string };

export type EventTransport = (job: EventDelivery) => Promise<DeliveryResult>;
const LEASE_SECONDS = 180;
const MAX_ATTEMPTS = 3;

export class EventWorker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(
    private readonly db: Pool, private readonly transport: EventTransport,
    private readonly options: ReturnType<typeof eventMessagingOptions>, private readonly logger: Logger,
  ) {}

  start(): void {
    if (!this.options.enabled || this.timer) return;
    const run = () => {
      if (this.running) return;
      this.running = this.tick().catch(() => this.logger.error('не удалось обработать очередь мероприятий'))
        .finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(run, 1000);
    run();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  async materialize(): Promise<void> {
    if (!this.options.enabled || this.options.testTarget === null) return;
    await eventTransaction(this.db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('event_materialize'))");
      const { rows } = await client.query<{ id: string; event: string }>(
        `SELECT m.id, m.event_id AS event FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
         LEFT JOIN event_programs p ON p.id = e.program_id
         WHERE m.state = 'scheduled' AND m.scheduled_at <= now() AND e.deleted_at IS NULL
           AND p.deleted_at IS NULL AND p.archived_at IS NULL
           AND ($1::uuid IS NULL OR m.id = $1) ORDER BY m.scheduled_at, m.id LIMIT 1`,
        [this.options.testTarget?.message ?? null],
      );
      const next = rows[0];
      if (!next) return;
      try { await lockCalendarEvent(client, next.event); }
      catch (error) { if (error instanceof EventError) return; throw error; }
      const message = await readEventMessage(client, next.id);
      if (message.state !== 'scheduled' || !message.scheduledAt || Date.parse(message.scheduledAt) > Date.now()) return;

      let error: string | null = null;
      try { await assertSendable(client, message, this.options); }
      catch (reason) { if (!(reason instanceof EventError)) throw reason; error = reason.message; }
      const recipients = await resolveAudience(client, message);
      error ??= audienceError(message.channel, message.audience, recipients);
      const { rows: runs } = await client.query<{ id: string }>(
        `INSERT INTO event_message_runs (message_id, message_version, snapshot)
         VALUES ($1,$2,$3) RETURNING id`, [message.id, message.version, JSON.stringify({
          title: message.title, channel: message.channel, content: message.content, audience: message.audience, error,
        })],
      );
      const run = runs[0]!.id;
      await client.query(
        `INSERT INTO event_message_recipients (run_id, person_ref, address, excluded_reason)
         SELECT $1, x.ref, x.address, x.reason FROM jsonb_to_recordset($2::jsonb) AS x(ref text, address text, reason text)`,
        [run, JSON.stringify(recipients.map((r) => ({ ref: r.personRef, address: error ? null : r.address, reason: r.reason ?? error })))],
      );
      if (!error) {
        const parts: DeliveryPayload[] = message.channel === 'email'
          ? [{ kind: 'email', subject: message.content.subject, text: message.content.text, files: message.content.files }]
          : [...splitLongText(message.content.text, 3800).filter(Boolean).map((text): DeliveryPayload => ({ kind: 'text', text })),
            ...message.content.files.map((id): DeliveryPayload => ({ kind: 'file', id }))];
        await client.query(
          `INSERT INTO event_delivery_parts (recipient_id, position, payload)
           SELECT a.id, part.n, part.payload FROM event_message_recipients a
           CROSS JOIN jsonb_array_elements($2::jsonb) WITH ORDINALITY AS part(payload,n)
           WHERE a.run_id = $1 AND a.address IS NOT NULL`, [run, JSON.stringify(parts)],
        );
      }
      await client.query("UPDATE event_messages SET state = 'started', version = version + 1 WHERE id = $1", [message.id]);
    });
  }

  async claim(): Promise<EventDelivery | null> {
    if (!this.options.enabled || this.options.testTarget === null) return null;
    return eventTransaction(this.db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('event_claim'))");
      await client.query(`UPDATE event_delivery_parts SET state = 'unknown', lease_until = NULL, error_code = 'lease_expired'
        WHERE state = 'sending' AND lease_until <= now()`);
      const { rows } = await client.query<EventDelivery & { event: string; run: string; person: string }>(
        `SELECT d.recipient_id AS recipient, d.position, d.attempts, a.address, a.person_ref AS person,
           m.channel, d.payload, m.event_id AS event, r.id AS run
         FROM event_delivery_parts d JOIN event_message_recipients a ON a.id = d.recipient_id
         JOIN event_message_runs r ON r.id = a.run_id JOIN event_messages m ON m.id = r.message_id
         JOIN calendar_events e ON e.id = m.event_id LEFT JOIN event_programs p ON p.id = e.program_id
         LEFT JOIN event_channel_throttle t ON t.channel = m.channel AND t.address = a.address
         WHERE d.state = 'pending' AND d.next_attempt_at <= now() AND r.cancelled_at IS NULL
           AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND p.archived_at IS NULL
           AND ($1::uuid IS NULL OR (m.id = $1 AND a.person_ref = $2 AND a.address = $3 AND m.channel = 'max'))
           AND (t.next_allowed_at IS NULL OR t.next_allowed_at <= now())
           AND NOT EXISTS (SELECT 1 FROM event_delivery_parts first WHERE first.recipient_id = d.recipient_id
             AND first.position < d.position AND first.state IN ('pending', 'sending'))
         ORDER BY d.next_attempt_at, d.recipient_id, d.position LIMIT 1`,
        [this.options.testTarget?.message ?? null, this.options.testTarget?.person ?? null, this.options.testTarget?.address ?? null],
      );
      const job = rows[0];
      if (!job) return null;
      try { await lockCalendarEvent(client, job.event); }
      catch (error) { if (error instanceof EventError) return null; throw error; }

      // Между подготовкой очереди и её обработкой человек мог изменить канал.
      if (job.person.startsWith('u')) {
        const mismatch = await client.query(
          `SELECT 1 FROM users WHERE id = $1 AND material_channel IS NOT NULL AND material_channel <> $2`,
          [job.person.slice(1), job.channel],
        );
        if (mismatch.rowCount) {
          await client.query(
            "UPDATE event_delivery_parts SET state = 'failed', error_code = 'address_changed' WHERE recipient_id = $1 AND position = $2 AND state = 'pending'",
            [job.recipient, job.position],
          );
          return null;
        }
      }
      if (job.channel === 'max') {
        const { rowCount } = await client.query(
          "SELECT 1 FROM users WHERE platform = 'max' AND platform_user_id = $1 AND blocked_at IS NULL", [job.address],
        );
        if (!rowCount) {
          await client.query(
            "UPDATE event_delivery_parts SET state = 'failed', error_code = 'blocked' WHERE recipient_id = $1 AND position = $2 AND state = 'pending'",
            [job.recipient, job.position],
          );
          return null;
        }
      }
      if (job.channel === 'email') {
        const { rowCount } = await client.query(
          `SELECT 1 FROM event_person_emails WHERE person_ref = $1 AND email = $2 AND disabled_at IS NULL`,
          [job.person, job.address],
        );
        if (!rowCount) {
          await client.query(
            "UPDATE event_delivery_parts SET state = 'failed', error_code = 'address_changed' WHERE recipient_id = $1 AND position = $2 AND state = 'pending'",
            [job.recipient, job.position],
          );
          return null;
        }
      }
      const claimed = await client.query(
        `UPDATE event_delivery_parts SET state = 'sending', attempts = attempts + 1, lease_until = now() + $3 * interval '1 second'
         WHERE recipient_id = $1 AND position = $2 AND state = 'pending'
           AND EXISTS (SELECT 1 FROM event_message_runs WHERE id = $4 AND cancelled_at IS NULL)`,
        [job.recipient, job.position, LEASE_SECONDS, job.run],
      );
      if (!claimed.rowCount) return null;
      await client.query(
        `INSERT INTO event_channel_throttle (channel,address,next_allowed_at) VALUES ($1,$2,now() + interval '600 milliseconds')
         ON CONFLICT (channel,address) DO UPDATE SET next_allowed_at = excluded.next_allowed_at`, [job.channel, job.address],
      );
      return { recipient: job.recipient, position: job.position, attempts: job.attempts + 1, address: job.address, channel: job.channel, payload: job.payload };
    });
  }

  async finish(job: EventDelivery, result: DeliveryResult): Promise<void> {
    const retry = result.state === 'retry' && job.attempts < MAX_ATTEMPTS;
    const state = retry ? 'pending' : result.state === 'retry' ? 'failed' : result.state;
    const code = result.state === 'retry' ? retry ? 'temporary' : 'retry_exhausted' : result.state === 'accepted' ? null : result.code;
    const after = result.state === 'retry' ? Math.min(7 * 86400000, Math.max(result.afterMs, 1000 * 2 ** job.attempts) + Math.floor(Math.random() * 500)) : 0;
    await eventTransaction(this.db, async (client) => {
      await client.query(
        'SELECT r.id FROM event_message_runs r JOIN event_message_recipients a ON a.run_id = r.id WHERE a.id = $1 FOR UPDATE OF r', [job.recipient],
      );
      const updated = await client.query(
      `UPDATE event_delivery_parts d SET state = CASE WHEN $4 = 'pending' AND r.cancelled_at IS NOT NULL THEN 'cancelled' ELSE $4 END,
        lease_until = NULL, provider_id = $5, accepted_at = CASE WHEN $4 = 'accepted' THEN now() END,
        error_code = $6, next_attempt_at = now() + $7 * interval '1 millisecond'
       FROM event_message_recipients a JOIN event_message_runs r ON r.id = a.run_id
       WHERE d.recipient_id = a.id AND d.recipient_id = $1 AND d.position = $2 AND d.attempts = $3 AND d.state = 'sending'`,
      [job.recipient, job.position, job.attempts, state, result.state === 'accepted' ? result.id : null, code, after],
      );
      if (updated.rowCount && job.channel === 'max' && result.state === 'failed' && ['blocked', 'not_found'].includes(result.code)) {
        await client.query("UPDATE users SET blocked_at = now() WHERE platform = 'max' AND platform_user_id = $1", [job.address]);
      }
    });
  }

  async tick(): Promise<void> {
    if (!this.options.enabled) return;
    await this.materialize();
    for (let index = 0; index < 8; index += 1) {
      const job = await this.claim();
      if (!job) break;
      // После вызова транспорта ошибка связи не доказывает, что провайдер не принял часть.
      const result = await this.transport(job).catch((): DeliveryResult => ({ state: 'unknown', code: 'transport_unknown' }));
      await this.finish(job, result);
    }
  }
}
