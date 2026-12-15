import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { AuditRepo } from '../src/db/repos/audit.repo.js';
import { UsersRepo } from '../src/db/repos/users.repo.js';
import { kitPayload } from '../src/core/qr.js';
import { createKits, kitSearchWords, parseKitCode } from '../src/home-groups/kits.js';
import { createKitCampaign, enrollForKit } from './helpers/kitCampaign.js';
import { setupTestDb, truncateAll } from './helpers/testDb.js';

describe('разбор того, что прочитал сканер', () => {
  test('понимает все три вида QR и номер, введённый руками', () => {
    // Карточка из Telegram: диплинк на бота; из MAX и ручной регистрации — только текст с номером.
    expect(parseKitCode(`https://t.me/church40bot?start=${kitPayload(1042)}`)).toBe(1042);
    expect(parseKitCode('Регистрация №1042')).toBe(1042);
    expect(parseKitCode('  регистрация № 7 ')).toBe(7);
    expect(parseKitCode('kit_15')).toBe(15);
    expect(parseKitCode('1042')).toBe(1042);
    expect(parseKitCode('№1042')).toBe(1042);
  });

  test('чужие QR и мусор номером не считаются', () => {
    expect(parseKitCode('https://mbv.spb.ru/?page=1042')).toBeNull();
    expect(parseKitCode('https://t.me/church40bot?start=kit_12abc')).toBeNull();
    expect(parseKitCode('WIFI:S:church;P:1042;;')).toBeNull();
    expect(parseKitCode('0')).toBeNull();
    expect(parseKitCode('12345678901')).toBeNull();
    expect(parseKitCode('')).toBeNull();
    expect(parseKitCode(1042)).toBeNull();
  });
});

describe('слова запроса для поиска по ФИО', () => {
  test('нижний регистр, «ё» как «е», лишние пробелы не мешают', () => {
    expect(kitSearchWords('  Королёв   ИВАН ')).toEqual(['королев', 'иван']);
  });

  test('короче трёх букв — пустой запрос, а не пол-списка', () => {
    expect(kitSearchWords('Ан')).toEqual([]);
    expect(kitSearchWords('  ')).toEqual([]);
    expect(kitSearchWords(null)).toEqual([]);
    expect(kitSearchWords('Ан Бо')).toEqual(['ан', 'бо']);
  });

  test('спецсимволы LIKE экранируются: «%» не находит всех подряд', () => {
    expect(kitSearchWords('%%%')).toEqual(['\\%\\%\\%']);
    expect(kitSearchWords('а_б')).toEqual(['а\\_б']);
  });
});

describe('выдача наборов', () => {
  let db: Pool;
  let campaign: string;
  beforeAll(async () => { db = await setupTestDb(); });
  afterAll(async () => { await db.end(); });
  beforeEach(async () => { await truncateAll(db); campaign = (await createKitCampaign(db)).id; });

  const kits = () => createKits({ db, users: new UsersRepo(db), audit: new AuditRepo(db), timeZone: 'Europe/Moscow' });
  const register = async (fio: string, phone?: string | null) => {
    const u = await new UsersRepo(db).createManual({ fio, phone: phone === null ? undefined : phone ?? '+79110001122', platform: 'telegram', byAdminId: 'x' });
    await enrollForKit(db, campaign, u.id, u.registration_no!);
    return u;
  };
  const selection = (u: { id: number; registration_no: number | null }) => ({ userId: u.id, registrationNo: u.registration_no });
  const seedIssued = async (u: { id: number; registration_no: number | null }, actor: string) => {
    expect(await kits().issue(selection(u), actor)).toMatchObject({ ok: true, changed: true });
  };

  test('по QR находится участник с телефоном, набор ещё не выдан', async () => {
    const u = await register('Иван Петров');
    const out = await kits().find({ code: `Регистрация №${u.registration_no}` });
    expect(out).toMatchObject({
      ok: true,
      person: { userId: u.id, registrationNo: u.registration_no, fio: 'Иван Петров', phone: '+7 911 000-11-22', issuedAt: null, issuedBy: null },
    });
  });

  test('неизвестный номер и не-QR отвечают понятной ошибкой', async () => {
    expect(await kits().find({ code: '999' })).toMatchObject({ ok: false, error: 'not_found', message: 'Регистрации №999 нет.' });
    expect(await kits().find({ code: 'привет' })).toMatchObject({ ok: false, error: 'bad_request' });
    expect(await kits().find(null)).toMatchObject({ ok: false, error: 'bad_request' });
  });

  test('выдача ставит дату и автора, повторная не перетирает первую', async () => {
    const u = await register('Иван Петров');
    const first = await kits().issue(selection(u), 'p_ivanova');
    expect(first).toMatchObject({ ok: true, changed: true, person: { issuedBy: 'p_ivanova', issuedAt: expect.any(String) } });
    const again = await kits().issue(selection(u), 'p_sidorov');
    expect(again).toMatchObject({ ok: true, changed: false, person: { issuedBy: 'p_ivanova' } });
    if (!first.ok || !again.ok) throw new Error('выдача не прошла');
    expect(again.person.issuedAt).toBe(first.person.issuedAt);
  });

  test('отмена снимает отметку; в журнале только номер регистрации, без имени и телефона', async () => {
    const u = await register('Иван Петров');
    await kits().issue(selection(u), 'p_ivanova');
    expect(await kits().undo(selection(u), 'p_ivanova')).toMatchObject({ ok: true, changed: true, person: { issuedAt: null, issuedBy: null } });
    expect(await kits().undo(selection(u), 'p_ivanova')).toMatchObject({ ok: true, changed: false });
    const { rows } = await db.query('SELECT issued_by, undone_by FROM event_kit_issues');
    expect(rows).toEqual([{ issued_by: 'p_ivanova', undone_by: 'p_ivanova' }]);
    const audit = await db.query("SELECT actor, action, after FROM audit_log WHERE action LIKE 'kit.%' ORDER BY id");
    expect(audit.rows).toEqual([
      { actor: 'p_ivanova', action: 'kit.issue', after: { registrationNo: u.registration_no } },
      { actor: 'p_ivanova', action: 'kit.undo', after: { registrationNo: u.registration_no } },
    ]);
  });

  test('выданное через бота видно как «бот», а не id служителя', async () => {
    const u = await register('Иван Петров');
    await seedIssued(u, '27637540');
    expect(await kits().find({ code: String(u.registration_no) })).toMatchObject({ person: { issuedBy: 'бот' } });
  });

  test('без участника и с чужим id — ошибка, ничего не меняется', async () => {
    expect(await kits().issue({ userId: 'x' }, 'a')).toMatchObject({ ok: false, error: 'bad_request' });
    expect(await kits().issue({ userId: 999 }, 'a')).toMatchObject({ ok: false, error: 'not_found' });
    expect((await db.query("SELECT 1 FROM audit_log WHERE action LIKE 'kit.%'")).rowCount).toBe(0);
  });

  test('поиск по ФИО: слова в любом порядке, «ё» не мешает, телефон только хвостом, видно, выдан ли набор', async () => {
    const a = await register('Иван Королёв');
    await register('Ивана Петрова');
    await register('Анна Королева', null);
    await kits().issue(selection(a), 'p');
    const out = await kits().search({ query: 'королев иван' });
    expect(out).toMatchObject({
      ok: true, more: false,
      items: [{ userId: a.id, registrationNo: a.registration_no, fio: 'Иван Королёв', phoneTail: '1122', issuedAt: expect.any(String) }],
    });
    const byLast = await kits().search({ query: 'Королев' });
    if (!byLast.ok) throw new Error('поиск не прошёл');
    expect(byLast.items.map((i) => [i.fio, i.phoneTail])).toEqual([['Анна Королева', null], ['Иван Королёв', '1122']]);
  });

  test('поиск: незарегистрированных нет в выдаче, «%» не находит всех, короткий запрос — ошибка', async () => {
    await register('Иван Петров');
    await db.query("INSERT INTO users (platform, platform_user_id, chat_id, full_name) VALUES ('telegram', '777', '777', 'Иван Незарегистрированный')");
    const out = await kits().search({ query: 'иван' });
    if (!out.ok) throw new Error('поиск не прошёл');
    expect(out.items.map((i) => i.fio)).toEqual(['Иван Петров']);
    expect(await kits().search({ query: '%%%' })).toEqual({ ok: true, items: [], more: false });
    expect(await kits().search({ query: 'Ив' })).toMatchObject({ ok: false, error: 'bad_request', message: 'Введите хотя бы 3 буквы имени или фамилии.' });
  });

  test('поиск: больше десяти совпадений — показаны десять и признак «уточните»', async () => {
    for (let i = 0; i < 11; i++) await register(`Иванов ${i}`);
    const out = await kits().search({ query: 'иванов' });
    if (!out.ok) throw new Error('поиск не прошёл');
    expect(out.items).toHaveLength(10);
    expect(out.more).toBe(true);
  });

  test('счётчики: всего, выдано и выдано сегодня по Москве; последние выдачи свежие сверху', async () => {
    const a = await register('Анна');
    const b = await register('Борис');
    await register('Вера');
    await kits().issue(selection(a), 'p');
    await kits().issue(selection(b), 'p');
    // Выдача позавчера: в «всего» входит, в «сегодня» — нет.
    await db.query("UPDATE event_kit_issues k SET issued_at = now() - interval '2 days' FROM event_registrations r WHERE r.id = k.registration_id AND r.user_id = $1", [a.id]);
    const view = await kits().view();
    expect(view).toMatchObject({ registered: 3, issued: 2, issuedToday: 1 });
    expect(view.recent.map((p) => p.fio)).toEqual(['Борис', 'Анна']);
  });

  test('список выданных: все, свежие сверху, без невыданных и незарегистрированных; выдавший — «бот» или логин', async () => {
    const a = await register('Анна');
    const b = await register('Борис');
    await register('Вера');
    await db.query("INSERT INTO users (platform, platform_user_id, chat_id, full_name) VALUES ('telegram', '777', '777', 'Без номера')");
    await kits().issue(selection(a), 'p_ivanova');
    await seedIssued(b, '27637540');
    await db.query("UPDATE event_kit_issues k SET issued_at = now() - interval '2 days' FROM event_registrations r WHERE r.id = k.registration_id AND r.user_id = $1", [a.id]);
    const out = await kits().issued(campaign);
    expect(out.items.map((p) => [p.fio, p.issuedBy])).toEqual([['Борис', 'бот'], ['Анна', 'p_ivanova']]);
    expect(out.items[0]).toMatchObject({ registrationNo: b.registration_no, phone: '+7 911 000-11-22', issuedAt: expect.any(String) });
  });

  test('окно выдачи включает последний день, затем закрывается, история доступна', async () => {
    const u = await register('Участник');
    await db.query("UPDATE event_programs SET start_date = (now() AT TIME ZONE 'Europe/Moscow')::date, duration_days = 1, registration_close = registration_open");
    await seedIssued(u, 'стойка');
    await kits().undo(selection(u), 'стойка');
    await db.query('UPDATE event_programs SET start_date = start_date - 1, registration_open = registration_open - 1, registration_close = registration_close - 1');
    expect(await kits().issue(selection(u), 'стойка')).toMatchObject({ ok: false, message: expect.stringContaining('закрыта') });
    expect(await kits().issue({ userId: u.id }, 'стойка')).toMatchObject({ ok: false });
    expect(await kits().find({ code: String(u.registration_no) })).toMatchObject({ person: { issuanceOpen: false } });
    await db.query('UPDATE event_programs SET start_date = start_date + 2, registration_open = registration_open + 2, registration_close = registration_close + 2');
    expect(await kits().issue(selection(u), 'стойка')).toMatchObject({ ok: false });
  });

  test('выбор кампании фильтрует все итоги и поиск; регистрация карточки человека доступна по номеру', async () => {
    const u = await register('Участник первого потока');
    await seedIssued(u, 'стойка');
    await db.query('UPDATE event_programs SET archived_at = now() WHERE id = $1', [campaign]);
    const next = (await createKitCampaign(db)).id;
    const person = await db.query("INSERT INTO persons(full_name) VALUES ('Участник второго потока') RETURNING id");
    await db.query("INSERT INTO event_registrations(program_id,person_id,registration_no,source) VALUES ($1,$2,900,'manual')", [next, person.rows[0].id]);
    const saved = await kits().issue({ userId: person.rows[0].id, registrationNo: 900 }, 'стойка');
    expect(saved).toMatchObject({ ok: true, changed: true });
    const view = await kits().view(next);
    expect(view).toMatchObject({ registered: 1, issued: 1, recent: [{ registrationNo: 900 }] });
    expect((await kits().issued(next)).items.map(r => r.registrationNo)).toEqual([900]);
    expect((await kits().issued(campaign)).items.map(r => r.registrationNo)).toEqual([u.registration_no]);
    expect(await kits().search({ query: 'участник', campaignId: next })).toMatchObject({ items: [{ registrationNo: 900 }] });
  });

  test('список выданных не обрезается лимитом «последних»: пятнадцать и больше', async () => {
    for (let i = 0; i < 17; i++) {
      const u = await register(`Участник ${i}`);
      await kits().issue(selection(u), 'p');
    }
    expect((await kits().issued(campaign)).items).toHaveLength(17);
  });
});
