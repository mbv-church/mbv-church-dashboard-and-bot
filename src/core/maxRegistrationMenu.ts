import { randomUUID } from 'node:crypto';
import type { RequestWithUser } from '../db/repos/requests.repo.js';
import type { UserRow } from '../db/repos/users.repo.js';
import type { Deps } from '../deps.js';
import { UUID } from '../home-groups/events/contracts.js';
import { canonicalEventUser } from '../home-groups/events/identity.js';
import { createSurveyLink } from '../home-groups/groupSurvey.js';
import { myGroups, groupCards } from '../home-groups/events/myGroups.js';
import { normalizePhone } from './phone.js';
import { campaignGroupMembership } from '../home-groups/events/membership.js';
import { EventError, EventPrograms } from '../home-groups/events/programs.js';
import { EventRegistrations, savedDraft } from '../home-groups/events/registrations.js';
import { askConsent, askFio, handleUpdate, type Draft, type FsmResult, type FsmState, type OutAction } from './fsm.js';
import type { Button, IncomingUpdate, Platform, UpdateCtx } from './platform.js';
import { extraQuestionsEnabled } from './rollout.js';
import { ageRange } from './matching.js';
import { AGE_GROUPS, ageKeyboard, CB, MDG_LABEL, POLICY_TERMS_URL, POLICY_URL, T } from './texts.js';

const PREFIX = 'max-menu:';
const INVITE = 'campaign_';
const FORM = 'form:';
const LEAD = 'want-lead';
const STEPS = ['Знакомство', 'Общение', 'Служение', 'Благовестие'];
const BACK = [button('Главное меню', 'home')];
const CLOSED = 'Запись на эту кампанию закрыта.';
const ASK_STREET = 'На какой улице вы живёте? Укажите тип и название, например «ул. Рылеева» или «Невский проспект». Номер дома по желанию, квартира не нужна.';

// Текстовая проверка полноты адреса. Название без типа допустимо вместе с домом.
export function hasStreet(raw?: string): boolean {
  const s = raw?.trim().toLowerCase().replace(/ё/g, 'е') ?? '';
  if (!s || s.length > 200 || /[\r\n]/.test(s)) return false;
  const street = /(?:^|[\s,])(?:ул(?:ица)?|просп(?:ект)?|пр-т|пр-кт|пр|пер(?:еулок)?|бульвар|б-р|шоссе|ш|наб(?:ережная)?|проезд|пр-д|пл(?:ощадь)?|аллея|линия|дорога|тракт|тупик|спуск|вал)(?=\.|[\s,]|$)\.?/iu;
  const named = street.test(s);
  const rest = s.replace(street, ' ').trim();
  if (!/[а-яa-z]{2}/iu.test(rest) || /^(?:дом|д|нет|не знаю|не указано|центр)(?:[.,\s\d]*$)/iu.test(rest)) return false;
  if (named) return true;
  if (/(?:^|[\s,])(?:р-н|район|метро|м|ориентир|станция|ст|тц|жк|мкр|дом|город|г|спб|парк|площадка|центр)(?:[.\s,]|$)/iu.test(s.replace(/,?\s+дом\s+\d.*$/, ''))) return false;
  return /[а-яa-z][\s,]+(?:д(?:ом)?\.?\s*)?\d+/iu.test(s);
}

const OPEN_STREET = 'На какой улице будут проходить встречи? Например, «ул. Рылеева». Дом по желанию, квартира не нужна.';
type Campaign = Awaited<ReturnType<EventPrograms['openRegistration']>>;
type Mode = 'match' | 'open' | 'campaign' | 'lookup';

interface MaxForm {
  key: string;
  step: string;
  mode: Mode;
  state: FsmState;
  draft: Draft;
  expected: string | null;
  active: boolean;
  prompt: OutAction[];
  leadOnly?: boolean;
  preview?: boolean;
}

interface MenuContext {
  update: IncomingUpdate;
  user: UserRow;
  platform: Platform;
  sendAction: (action: OutAction) => Promise<void>;
  sendCard: (number: number, title: string) => Promise<void>;
}

function button(text: string, command: string): Button {
  return { kind: 'callback', text, data: PREFIX + command };
}

export function maxMenuAllowed(audience: string, ctx: UpdateCtx): boolean {
  if (ctx.platform !== 'max' || ctx.maxEvent?.privateChat !== true || !/^\d+$/.test(ctx.platformUserId)) return false;
  return audience.trim().toLowerCase() === 'all' || audience.split(',').some((entry) => {
    const id = entry.trim().replace(/^max:/i, '');
    return id === ctx.platformUserId;
  });
}

export class MaxRegistrationMenu {
  private readonly programs: EventPrograms;

  constructor(
    private readonly deps: Deps,
    private readonly audience: string,
    private readonly submissions: boolean,
    private readonly notify: (request: RequestWithUser) => Promise<void>,
    private readonly surveyOrigin?: string,
    private readonly surveyPilot = '',
  ) {
    this.programs = new EventPrograms(deps.db);
  }

  private surveyFor({ update }: MenuContext): string | undefined {
    if (!this.surveyOrigin || !/^https:\/\/[^\s/?#@]+\/?$/.test(this.surveyOrigin)) return;
    if (!/^[1-9][0-9]{0,18}$/.test(this.surveyPilot) || update.ctx.platformUserId !== this.surveyPilot) return;
    if (update.ctx.platform !== 'max' || !update.ctx.maxEvent?.privateChat) return;
    return this.surveyOrigin.replace(/\/$/, '');
  }

  private async claim({ update, user }: MenuContext): Promise<boolean> {
    const key = update.ctx.maxEvent?.key;
    if (!key) return false;
    const { rowCount } = await this.deps.db.query(
      'INSERT INTO max_menu_updates (user_id, event_key) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [user.id, key],
    );
    return rowCount === 1;
  }

  private async form(id: number): Promise<MaxForm | undefined> {
    const { rows } = await this.deps.db.query<{ data: MaxForm }>('SELECT data FROM max_menu_sessions WHERE user_id = $1', [id]);
    const data = rows[0]?.data;
    // Старый черновик записи в конкретную группу нельзя превращать в заявку на открытие.
    return data && ['match', 'open', 'lookup', 'campaign'].includes(data.mode) ? data : undefined;
  }

  private async save(id: number, form: MaxForm): Promise<void> {
    await this.deps.db.query(
      `INSERT INTO max_menu_sessions (user_id, data) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data`,
      [id, JSON.stringify(form)],
    );
  }

  private async reply({ platform, update }: MenuContext, text: string, buttons?: Button[][]): Promise<void> {
    await platform.sendMessage(update.ctx.chatId, { text, buttons });
  }

  private async mayPreview(profile: number): Promise<boolean> {
    // Доступ по явной связи учётных записей, без поиска по ФИО или телефону.
    const { rowCount } = await this.deps.db.query(
      `WITH linked AS (
         SELECT $1::bigint AS id UNION SELECT alias_user_id FROM event_user_aliases WHERE canonical_user_id = $1
       )
       SELECT 1 FROM staff s
       LEFT JOIN coordinators c ON c.archived_at IS NULL AND (c.id = s.coordinator_id OR
         (s.coordinator_id IS NULL AND (c.user_id = s.user_id OR c.person_id = s.person_id)))
       WHERE s.active AND (s.user_id IN (SELECT id FROM linked) OR c.user_id IN (SELECT id FROM linked))
         AND (s.role IN ('admin', 'super') OR EXISTS (
           SELECT 1 FROM coordinator_roles cr JOIN team_roles t ON t.id = cr.role_id
            WHERE cr.coordinator_id = c.id AND t.kind = 'catalyst'
         )) LIMIT 1`,
      [profile],
    );
    return rowCount === 1;
  }

  private async showMain(context: MenuContext, text = 'Выберите раздел.', survey?: string): Promise<void> {
    const { user } = context;
    const profile = await canonicalEventUser(this.deps.db, user.id);
    const [open, preview, form] = await Promise.all([
      this.programs.openRegistration(),
      this.mayPreview(profile),
      this.form(user.id),
    ]);
    if (form?.preview || form?.mode === 'lookup') await this.deps.db.query('DELETE FROM max_menu_sessions WHERE user_id=$1', [user.id]);
    else if (form?.active) await this.save(user.id, { ...form, active: false });
    const rows: Button[][] = [[button('Домашние группы', 'groups')]];
    if (survey) rows.unshift([{ kind: 'url', text: 'Заполнить анкету', url: survey }]);
    if (open) rows.push([button('Кампания · ' + open.title, 'campaign:' + open.id)]);
    if (open && await this.registration(profile, open.id)) rows.push([button('Моя регистрация', 'status')]);
    if (preview) rows.push([button('Водное крещение', 'baptism'), button('Шаги', 'steps')]);
    if (form && this.submissions && !form.preview && form.mode !== 'lookup' && (form.mode !== 'campaign' || open?.id === form.expected)) {
      rows.push([button('Продолжить анкету', 'resume')]);
    }
    await this.reply(context, text, rows);
  }

  private async registration(profile: number, campaign: string) {
    const { rows } = await this.deps.db.query<{ number: number; title: string; issued: boolean; lastDay: string; available: boolean }>(
      `SELECT r.registration_no AS number, p.title, p.end_date::text AS "lastDay",
          p.archived_at IS NULL AND (now() AT TIME ZONE 'Europe/Moscow')::date BETWEEN p.registration_open AND p.end_date AS available,
          EXISTS (SELECT 1 FROM event_kit_issues k WHERE k.registration_id = r.id AND k.undone_at IS NULL) AS issued
         FROM event_registrations r JOIN event_programs p ON p.id = r.program_id
        WHERE r.user_id = $1 AND p.deleted_at IS NULL AND p.kind = 'campaign' AND r.program_id = $2 AND p.archived_at IS NULL
        ORDER BY available DESC, r.registered_at DESC LIMIT 1`,
      [profile, campaign],
    );
    return rows[0];
  }

  private async showCard(context: MenuContext, row: NonNullable<Awaited<ReturnType<MaxRegistrationMenu['registration']>>>) {
    if (row.available && !row.issued) {
      await context.sendCard(row.number, row.title + '\nВыдача до ' + row.lastDay + ' включительно.');
      return;
    }
    await this.reply(context, [
      row.title, 'Регистрация №' + row.number, row.issued ? 'Набор выдан.' : 'Выдача наборов закрыта.',
    ].join('\n'), [BACK]);
  }

  /**
   * Обрабатываем новые команды отдельно от /start старой анкеты. Служебные QR,
   * ответы на оповещения и кнопки служителей проходят через прежний роутер.
   */
  async openFromText(context: MenuContext): Promise<boolean> {
    if (context.update.kind !== 'text' || !maxMenuAllowed(this.audience, context.update.ctx)) return false;
    if (await this.claim(context)) await this.showMain(context);
    return true;
  }

  async navigate(context: MenuContext): Promise<boolean> {
    const { update } = context;
    const callback = update.kind === 'callback' && update.data.startsWith(PREFIX);
    const invited = update.kind === 'start' && update.payload?.startsWith(INVITE);
    const start = update.kind === 'start' && (!update.payload || update.payload === 'menu');
    const legacy = update.kind === 'callback' &&
      /^(campaign:|campaign-confirm:|reg:|mdg:|age:|church2?:|menu:lead$|menu:ask$)/.test(update.data);
    if (!(callback || invited || start || legacy) || update.ctx.platform !== 'max') return false;
    if (!maxMenuAllowed(this.audience, update.ctx)) {
      if (!(callback || invited)) return false;
      if (update.ctx.maxEvent?.privateChat && await this.claim(context)) {
        await this.reply(context, 'Этот раздел сейчас недоступен. Откройте /menu.');
      }
      return true;
    }
    if (!await this.claim(context)) return true;
    if (legacy) {
      await this.showMain(context, 'Это кнопка прежней анкеты. Выберите раздел.');
      return true;
    }
    if (callback && update.kind === 'callback') await this.choose(context, update.data.slice(PREFIX.length));
    else if (invited && update.kind === 'start') await this.campaign(context, update.payload!.slice(INVITE.length));
    else await this.showMain(context);
    return true;
  }

  private async choose(context: MenuContext, command: string): Promise<void> {
    if (command.startsWith(FORM)) {
      await this.formAnswer(context, command.slice(FORM.length));
      return;
    }
    if (command !== 'resume' && command !== 'home') {
      const active = await this.form(context.user.id);
      if (active?.active && active.preview) {
        await this.deps.db.query('DELETE FROM max_menu_sessions WHERE user_id=$1', [context.user.id]);
      } else if (active?.active) await this.save(context.user.id, { ...active, active: false });
    }
    if (command.startsWith('campaign:')) {
      await this.campaign(context, command.slice('campaign:'.length));
      return;
    }
    switch (command) {
      case 'home':
        await this.showMain(context);
        return;
      case 'known':
      case 'groups': {
        const groups = await myGroups(this.deps.db, context.user.id);
        const rows: Button[][] = [
          [button('Подобрать группу', 'match')],
          [button('Открыть малую группу', 'open')],
          BACK,
        ];
        if (groups.length) rows.splice(2, 0, [button(groups.length === 1 ? 'Моя группа' : 'Мои группы', 'mine')]);
        else rows.splice(2, 0, [button('Найти мои группы по телефону', 'lookup')]);
        const origin = this.surveyFor(context);
        if (origin) rows.splice(-1, 0,
          [{ kind: 'url', text: 'Тест без заявки · Подбор', url: origin + '/group-form/join?demo=1' }],
          [{ kind: 'url', text: 'Тест без заявки · Открытие', url: origin + '/group-form/open?demo=1' }],
        );
        await this.reply(context, 'Домашние группы', rows);
        return;
      }
      case 'mine':
        await this.listGroups(context);
        return;
      case 'lookup':
      case 'match':
      case 'open':
        await this.begin(context, command, await this.programs.openRegistration());
        return;
      case 'status': {
        const profile = await canonicalEventUser(this.deps.db, context.user.id);
        const open = await this.programs.openRegistration();
        if (!open) return this.showMain(context, CLOSED);
        const registered = await this.registration(profile, open.id);
        if (registered) await this.showCard(context, registered);
        else await this.reply(context, 'Регистрация пока не найдена.', [BACK]);
        return;
      }
      case 'resume': {
        const form = await this.form(context.user.id);
        if (!form || !this.submissions || form.preview || form.mode === 'lookup') {
          await this.showMain(context);
          return;
        }
        const open = await this.programs.openRegistration();
        if (form.mode === 'campaign' && open?.id !== form.expected) {
          await this.showMain(context, CLOSED);
          return;
        }
        await this.save(context.user.id, { ...form, active: true });
        await this.sendForm(context, form);
        return;
      }
      default:
        await this.preview(context, command);
    }
  }

  private async campaign(context: MenuContext, id: string): Promise<void> {
    const open = await this.programs.openRegistration();
    if (!UUID.test(id) || id !== open?.id) {
      await this.showMain(context, CLOSED);
      return;
    }
    const profile = await canonicalEventUser(this.deps.db, context.user.id);
    const registered = await this.registration(profile, id);
    if (registered) {
      await this.showCard(context, registered);
      return;
    }
    await this.begin(context, 'campaign', open);
  }

  private async preview(context: MenuContext, command: string): Promise<void> {
    const profile = await canonicalEventUser(this.deps.db, context.user.id);
    if (!await this.mayPreview(profile)) {
      await this.showMain(context, 'Этот раздел сейчас недоступен.');
      return;
    }
    if (command === 'steps') {
      const rows = STEPS.map((label, i) => [button('Шаг ' + (i + 1) + ' · ' + label, 'step:' + i)]);
      await this.reply(context, 'Шаги', [...rows, BACK]);
      return;
    }
    if (command === 'baptism') {
      await this.reply(context, 'Водное крещение · раздел готовится.', [BACK]);
      return;
    }
    const step = /^step:([0-3])$/.exec(command)?.[1];
    if (step !== undefined) {
      await this.reply(context, 'Шаг ' + (Number(step) + 1) + ' · ' + STEPS[Number(step)] + '\nРаздел готовится.', [[button('Назад', 'steps')], BACK]);
      return;
    }
    await this.showMain(context, 'Эта кнопка больше недоступна.');
  }

  private async begin(context: MenuContext, mode: Mode, open: Campaign): Promise<void> {
    if (mode !== 'campaign') {
      const profileId = await canonicalEventUser(this.deps.db, context.user.id);
      const profile = await this.deps.users.findById(profileId) ?? context.user;
      const { fio, phone, address, age } = savedDraft(profile, {});
      const consent = Boolean(context.user.consent_at || profile.consent_at);
      const draft: Draft = mode === 'lookup' ? { consent } : {
        consent, fio, phone: consent ? phone : undefined,
        address: hasStreet(address) ? address : undefined,
        age: ageRange(age) ? age : undefined,
      };
      const form: MaxForm = {
        key: randomUUID(), step: randomUUID(), mode, state: 'idle', draft, expected: open?.id ?? null,
        active: true, prompt: [], preview: !this.submissions,
      };
      await this.shortStep(context, form);
      return;
    }
    if (!this.submissions) {
      await this.reply(context, (open?.title ?? 'Кампания') + '\nСейчас доступен предпросмотр.', [BACK]);
      return;
    }

    const profileId = await canonicalEventUser(this.deps.db, context.user.id);
    const profile = await this.deps.users.findById(profileId) ?? context.user;
    const { fio, phone, church } = savedDraft(profile, {});
    const base: Draft = { consent: Boolean(context.user.consent_at || profile.consent_at), fio, phone, church };
    const form: MaxForm = {
      key: randomUUID(), step: randomUUID(), mode, state: 'idle', draft: base, expected: open?.id ?? null, active: true, prompt: [],
    };
    const membership = await campaignGroupMembership(this.deps.db, context.user.id);
    if (membership.length) {
      const links = membership.map(({ id, role }) => (role === 'leader' ? 'Веду' : 'Посещаю') + ' · группа №' + id);
      await this.reply(context, 'В портале указаны ваши связи с группами. Подтвердите или уточните свой ответ в анкете.\n' + links.join('\n'));
    }
    await this.apply(context, form, await this.startForm(context, form));
  }

  private async listGroups(context: MenuContext, phone?: string) {
    const groups = await myGroups(this.deps.db, context.user.id, phone);
    await this.reply(context, groupCards(groups) || 'Не удалось подтвердить участие в действующей группе. Уточните данные у координатора.',
      [[button('Домашние группы', 'groups')], BACK]);
  }

  private async shortStep(context: MenuContext, form: MaxForm, input?: IncomingUpdate): Promise<void> {
    const draft = { ...form.draft };
    const close = async () => {
      await this.deps.db.query('DELETE FROM max_menu_sessions WHERE user_id=$1 AND data->>\'key\'=$2', [context.user.id, form.key]);
    };
    const ask = async (state: FsmState, action: OutAction) => {
      const next = { ...form, draft, state, step: randomUUID(), prompt: [action] };
      await this.save(context.user.id, next);
      await this.sendForm(context, next);
    };
    const message = (text: string): OutAction => ({ kind: 'message', text });
    const text = input?.kind === 'text' ? input.text.trim() : '';
    if (input?.kind === 'callback' && input.data === CB.consentNo) {
      await close();
      return this.showMain(context, 'Анкета закрыта.');
    }
    if (input?.kind === 'callback' && input.data === CB.consentYes && form.state === 'await_consent') {
      draft.consent = true;
      await this.deps.users.saveConsent(context.user.id);
      delete draft.phone;
    }
    if (!draft.consent) return ask('await_consent', askConsent().actions[0]!);
    if (!draft.phone) {
      const phone = input?.kind === 'contact' && input.isOwn && input.verifiedMaxPhone && normalizePhone(input.phone);
      if (!phone) return ask('await_phone', { kind: 'request_contact', text: input && input.kind !== 'callback'
        ? 'Номер не подтверждён. Нажмите кнопку «Поделиться номером» под этим сообщением.'
        : 'Поделитесь своим номером через кнопку MAX.' });
      if (form.mode === 'lookup') {
        await close();
        return this.listGroups(context, phone);
      }
      draft.phone = phone;
    }
    if (!draft.fio) {
      if (input?.kind !== 'text' || form.state !== 'await_fio') return ask('await_fio', message(T.askFio));
      const result = handleUpdate({ state: 'await_fio', draft, update: input, registered: false, extraQuestions: false });
      if (!result.draft.fio || text.length > 180) return ask('await_fio', message(T.fioInvalid));
      draft.fio = result.draft.fio;
    }
    if (!hasStreet(draft.address)) {
      if (form.state !== 'await_address' || !hasStreet(text)) return ask('await_address', message(form.mode === 'open' ? OPEN_STREET : ASK_STREET));
      draft.address = text;
    }
    if (!ageRange(draft.age)) {
      const choice = form.state === 'await_age' && input?.kind === 'callback' && /^age:\d+$/.test(input.data)
        ? AGE_GROUPS[Number(input.data.slice(CB.agePrefix.length))] : undefined;
      if (!choice) return ask('await_age', { ...message(T.askAge), buttons: ageKeyboard() });
      draft.age = choice;
    }
    if (form.state === 'summary' && input?.kind === 'callback') {
      if (input.data === CB.confirm) {
        if (!this.submissions || form.preview) {
          await close();
          return this.showMain(context, 'Проверка завершена. Заявка не отправлена.');
        }
        return this.submit(context, form);
      }
      if (input.data === CB.redo) {
        return this.shortStep(context, { ...form, state: 'idle', draft: { consent: true, phone: draft.phone } });
      }
    }
    const callback = (label: string, data: string): Button => ({ kind: 'callback', text: label, data });
    await ask('summary', {
      kind: 'message',
      text: [form.mode === 'open' ? 'Хочу открыть малую группу у себя дома и вести встречи' : 'Подбор домашней группы',
        draft.fio, draft.phone, (form.mode === 'open' ? 'Место встреч · ' : 'Улица · ') + draft.address, draft.age && 'Возраст · ' + draft.age].filter(Boolean).join('\n'),
      buttons: [[callback('Подтвердить', CB.confirm)], [callback('Исправить', CB.redo)]],
    });
  }

  private async startForm(context: MenuContext, form: MaxForm): Promise<FsmResult> {
    const { consent, fio, phone, church } = form.draft;
    if (!consent) return askConsent();
    if (!(fio && phone && church)) return askFio({ consent });
    // Переходим к существующему вопросу про группы, используя ту же клавиатуру.
    return this.updateForm(context, { ...form, state: 'await_mdg' }, { kind: 'callback', ctx: context.update.ctx, data: '', callbackId: '' });
  }

  async continue(context: MenuContext): Promise<boolean> {
    const { update, user } = context;
    if (!maxMenuAllowed(this.audience, update.ctx) ||
        !(update.kind === 'contact' || update.kind === 'text' && !update.text.trimStart().startsWith('/'))) return false;
    const form = await this.form(user.id);
    if (!form?.active) return false;
    if (Boolean(form.preview) !== !this.submissions) {
      if (await this.claim(context)) await this.showMain(context);
      return true;
    }
    if (!await this.claim(context)) return true;
    if (form.mode !== 'campaign') await this.shortStep(context, form, update);
    else await this.apply(context, form, await this.updateForm(context, form, update));
    return true;
  }

  private async formAnswer(context: MenuContext, payload: string): Promise<void> {
    const form = await this.form(context.user.id);
    const separator = payload.indexOf(':');
    if (!form?.active || Boolean(form.preview) !== !this.submissions || separator < 0 || payload.slice(0, separator) !== form.step) {
      await this.reply(context, 'Эта кнопка относится к прежнему шагу. Вернитесь в главное меню.', [BACK]);
      return;
    }
    const data = payload.slice(separator + 1);
    if (form.mode !== 'campaign' && context.update.kind === 'callback') {
      await this.shortStep(context, form, { ...context.update, data });
      return;
    }
    if (form.state === 'summary' && data === CB.confirm) {
      await this.submit(context, form);
      return;
    }
    if (context.update.kind !== 'callback') return;
    const changed = data === LEAD || data.startsWith('mdg:') || data === CB.back || data === CB.redo
      ? { ...form, leadOnly: data === LEAD }
      : form;
    await this.apply(context, changed, await this.updateForm(context, changed, { ...context.update, data: data === LEAD ? CB.mdgOpen : data }));
  }

  private async updateForm(context: MenuContext, form: MaxForm, update: IncomingUpdate): Promise<FsmResult> {
    if (form.state === 'await_phone' && update.kind === 'contact' && !update.verifiedMaxPhone) {
      return { state: form.state, draft: form.draft, effects: [], actions: [{ kind: 'request_contact', text: T.notOwnContact }] };
    }
    const extraQuestions = extraQuestionsEnabled(
      await this.deps.extraQuestionsNow(), update.ctx.platform, update.ctx.platformUserId,
    );
    if (form.state === 'await_location' && update.kind === 'text') {
      if (!hasStreet(update.text)) return { state: form.state, draft: form.draft, effects: [], actions: [{ kind: 'message', text: ASK_STREET }] };
      return { state: 'await_age', draft: { ...form.draft, address: update.text.trim() }, effects: [],
        actions: [{ kind: 'message', text: T.askAge, buttons: ageKeyboard() }] };
    }
    const result = handleUpdate({ state: form.state, draft: form.draft, update, registered: false,
      extraQuestions: extraQuestions && !form.draft.address });
    if (result.state === 'await_location') {
      result.actions = result.actions.map(a => a.text === T.askLocationJoin || a.text === T.askLocationOpen ? { ...a, text: ASK_STREET } : a);
    }
    return result;
  }

  private async apply(context: MenuContext, form: MaxForm, result: FsmResult): Promise<void> {
    if (!result.actions.length && result.state === form.state) return;
    if (result.effects.some((effect) => effect.kind === 'consent')) {
      await this.deps.users.saveConsent(context.user.id);
    }
    if (result.state === 'idle') {
      await this.deps.db.query('DELETE FROM max_menu_sessions WHERE user_id = $1', [context.user.id]);
      await this.showMain(context, 'Анкета закрыта. Выберите раздел.');
      return;
    }
    const next = { ...form, step: randomUUID(), state: result.state, draft: result.draft, prompt: result.actions };
    await this.save(context.user.id, next);
    await this.sendForm(context, next);
  }

  private async sendForm(context: MenuContext, form: MaxForm, open?: Campaign): Promise<void> {
    const campaign = form.state === 'summary' ? open === undefined ? await this.programs.openRegistration() : open : null;
    for (const action of form.prompt) {
      if (action.kind === 'clear_contact_ui') continue;
      if (action.kind !== 'message') {
        await context.sendAction(action);
        continue;
      }
      let text = action.text;
      if (text === T.greeting) {
        text = [
          form.mode === 'lookup' ? 'Для поиска ваших групп нужен номер телефона из MAX.'
            : form.mode === 'campaign' ? 'Для регистрации нужны ФИО, телефон и несколько ответов о домашней группе.'
              : form.mode === 'match' ? 'Для подбора группы нужны ФИО, телефон, улица и возрастная категория.'
                : 'Чтобы открыть группу у себя дома и вести встречи, укажите ФИО, телефон, улицу и возрастную категорию.',
          'Согласны на обработку персональных данных? После согласия поделитесь своим номером через кнопку MAX.',
          POLICY_TERMS_URL, POLICY_URL,
        ].join('\n');
      }
      if (text === T.mdgAbout) text = 'Домашняя группа — это небольшая группа людей, которые регулярно встречаются для общения, молитвы и изучения Библии.';
      const scope = (data: string) => FORM + form.step + ':' + data;
      const rows = (action.buttons ?? []).map((row) => row
        .filter((b) => b.kind !== 'callback' || b.data !== CB.back || form.mode === 'campaign')
        .map((b) => b.kind === 'callback' ? button(b.data === CB.confirm ? (form.preview ? 'Завершить проверку' : 'Подтвердить') : b.text, scope(b.data)) : b)
      ).filter((row) => row.length);
      if (form.state === 'await_mdg' && rows.some((row) => row.some((b) => b.kind === 'callback' && b.data === PREFIX + scope(CB.mdgOpen)))) {
        rows.push([button('Стать ведущим', scope(LEAD))]);
      }
      if (form.state === 'summary') {
        if (form.leadOnly) text = text.replace(MDG_LABEL.open, 'Готов вести встречи');
        if (form.preview) text += '\nПроверка анкеты. Заявка не будет отправлена.';
        if (campaign?.id === form.expected) text += '\nУчастие в кампании · ' + campaign.title;
        else if (campaign || form.expected) text += '\nУсловия записи изменились. Проверьте заявку перед отправкой.';
      }
      await context.sendAction({ ...action, text, buttons: [...rows, BACK] });
    }
  }

  private async submit(context: MenuContext, form: MaxForm): Promise<void> {
    if (!this.submissions || form.preview || form.mode === 'lookup') return;
    const { user } = context;
    let result: Awaited<ReturnType<EventRegistrations['intake']>>;
    try {
      result = await new EventRegistrations(this.deps.db).intake({
        source: 'bot', userId: user.id, draft: form.draft, submissionKey: form.key, expectedCampaign: form.expected,
        campaignOnly: form.mode === 'campaign' && form.draft.mdgStatus !== 'join' && form.draft.mdgStatus !== 'home' && form.draft.mdgStatus !== 'open',
        ...(form.mode === 'open' ? { intent: 'open' as const } :
          form.mode === 'match' ? { intent: 'join' as const } : form.leadOnly ? { intent: 'lead' as const } : {}),
      });
    } catch (error) {
      if (error instanceof EventError && error.status === 409) {
        const open = await this.programs.openRegistration();
        if (open?.id === form.expected || !open && form.expected === null) {
          await this.reply(context, error.message, [BACK]);
        } else if (form.mode === 'campaign' && !['join', 'home', 'open'].includes(form.draft.mdgStatus ?? '')) {
          await this.showMain(context, CLOSED);
        } else {
          const changed = { ...form, step: randomUUID(), expected: open?.id ?? null };
          await this.save(user.id, changed);
          await this.reply(context, 'Условия записи изменились. Проверьте анкету и подтвердите её ещё раз.');
          await this.sendForm(context, changed, open);
        }
      } else {
        this.deps.logger.error({ err: error, userId: user.id }, 'не удалось сохранить анкету MAX');
        await this.reply(context, error instanceof EventError ? error.message : 'Сохранить анкету не удалось. Попробуйте ещё раз.');
      }
      return;
    }
    await this.deps.db.query('DELETE FROM max_menu_sessions WHERE user_id = $1', [user.id]);
    if (result.request) await this.notify(result.request);
    const openGroup = form.mode === 'open' || (form.mode === 'campaign' && form.draft.mdgStatus === 'open' && !form.leadOnly);
    const joinGroup = form.mode === 'match' || form.draft.mdgStatus === 'join';
    const confirmation = openGroup ? 'Заявка на открытие малой группы принята. Вам позвонит координатор.'
      : joinGroup ? 'Заявка на подбор группы принята. Вам позвонит распределитель.'
        : result.request ? 'Заявка передана координатору.' : 'Участие в кампании сохранено.';
    let survey: string | undefined;
    if (result.request && (openGroup || joinGroup)) {
      try {
        survey = await createSurveyLink(this.deps.db, this.surveyFor(context), result.request.id, openGroup ? 'open' : 'join');
      } catch {
        this.deps.logger.error('Не удалось создать ссылку на дополнительную анкету');
      }
    }
    const campaign = result.campaign && result.number !== null
      ? '\n' + result.campaign.title + '\nРегистрация №' + result.number + '\nВыдача до ' + result.campaign.lastDay + ' включительно.'
      : '';
    const invitation = survey ? '\n\nЕсли хотите, расскажите немного о себе. Это поможет нам подготовиться к звонку. Анкета доступна 7 дней.' : '';
    await this.showMain(context, confirmation + campaign + invitation, survey);
  }
}
