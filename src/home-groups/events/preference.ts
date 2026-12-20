import type { PoolClient } from 'pg';
import { EMAIL } from './audience.js';
import { canonicalEventUser } from './identity.js';
import { EventError } from './programs.js';

export function validPreferenceEmail(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  return email.length <= 254 && EMAIL.test(email) && !/[\x00-\x1f\x7f]/.test(email)
    && !email.startsWith('.') && !email.includes('..') && !email.includes('.@')
    && email.indexOf('@') <= 64;
}

/** Вызывается в транзакции анкеты после получения согласия на выбранный канал. */
export async function savePreference(client: PoolClient, userId: number, channel: 'max' | 'email', email?: string) {
  if (channel !== 'max' && channel !== 'email') throw new EventError(400, 'Выберите канал для материалов.');
  await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const id = await canonicalEventUser(client, userId);
  const saved = await client.query(
    'UPDATE users SET material_channel = $2, material_consent_at = now() WHERE id = $1', [id, channel],
  );
  if (!saved.rowCount) throw new EventError(409, 'Карточка человека недоступна.');
  if (channel === 'max') return { emailDisabled: false };
  return saveMaterialEmail(client,'u' + id,email);
}

export async function saveMaterialEmail(client: PoolClient, ref: string, email?: string) {
  if (!validPreferenceEmail(email)) throw new EventError(400, 'Проверьте адрес электронной почты.');
  const contact = await client.query(
    `INSERT INTO event_person_emails (person_ref, email, consent_source, consented_at)
     VALUES ($1, $2, 'Анкета домашних групп', now())
     ON CONFLICT (person_ref) DO UPDATE SET email = excluded.email,
       consent_source = excluded.consent_source, consented_at = excluded.consented_at
       WHERE event_person_emails.disabled_at IS NULL`, [ref, email.trim()],
  );
  return { emailDisabled: !contact.rowCount };
}
