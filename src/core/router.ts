import { MaxRegistrationMenu } from './maxRegistrationMenu.js';
import { ANSWER_REPLY, NOTICE_ACK, parseNoticeButton, STALE_BUTTON } from './placementNotice.js';
import { ADMIN_CB, adminMenu, commandByLabel, retiredLabel } from '../admin/menu.js';
import { AdminNotifier } from '../admin/notify.js';
import type { Deps } from '../deps.js';
import { campaignIsActive } from '../broadcast/schedule.js';
import { AdminFlow } from './flows/admin.flow.js';
import { extraQuestionsEnabled } from './rollout.js';
import { askConsent, askFio, showSummary, handleUpdate, profileRows, type Draft, type OutAction, type Participant } from './fsm.js';
import { kitPayload, parseKitPayload, qrPng } from './qr.js';
import { SendError, type IncomingUpdate, type Platform, type UpdateCtx } from './platform.js';
import { CB, KIT_DATE, T, menuKeyboard } from './texts.js';
import type { RequestWithUser } from '../db/repos/requests.repo.js';

import { UUID } from '../home-groups/events/contracts.js';
import { EventError, EventPrograms } from '../home-groups/events/programs.js';
import { canonicalEventUser } from '../home-groups/events/identity.js';
import { EventRegistrations, managedCampaigns, savedDraft } from '../home-groups/events/registrations.js';

const CAMPAIGN = 'campaign:';
const CONFIRM_CAMPAIGN = 'campaign-confirm:';

const USER_HELP = [
  'Я бот регистрации на кампанию.',
  '',
  '/start — начать или открыть меню',
  '/menu — меню участника',
  '/help — эта справка',
].join('\n');

/**
 * Апдейты, которые значат то же, что «/start»: открыть меню или начать анкету.
 *
 * «▶️ Старт» на клавиатуре служителя — не его команда, а вход в анкету, и разбор
 * админских кнопок про неё не знает. Подпись приходит текстом в Telegram, callback'ом
 * в MAX; без этой подмены нажатие в MAX молчало вовсе, а в Telegram посреди анкеты
 * уходило ответом на вопрос — «▶️ Старт» успешно проходило проверку ФИО.
 */
function isStart(u: IncomingUpdate): boolean {
  if (u.kind === 'text') return /^\/menu\b/i.test(u.text.trim()) || commandByLabel(u.text) === '/start';
  return u.kind === 'callback' && u.data === `${ADMIN_CB}/start`;
}

/**
 * Связывает платформы, диалог и базу.
 * Здесь и только здесь исполняются эффекты, которые вернул FSM.
 */
export interface RouterOptions {
  /**
   * Не ждать отправки уведомлений служителям. В боте при сотне людей разом служителю
   * летит пачка сообщений и платформа просит подождать; если handle ждёт, каждое
   * такое ожидание занимает место в очереди апдейтов и задерживает остальных. Тесты
   * этот режим не включают: им нужно, чтобы уведомление ушло к моменту возврата.
   */
  backgroundNotify?: boolean;
  maxMenuAudience?: string;
  maxMenuSubmissions?: boolean;
  surveyOrigin?: string;
  surveyPilot?: string;
}

export class Router {
  private readonly maxMenu: MaxRegistrationMenu;
  private readonly admin: AdminFlow;
  private readonly notifier: AdminNotifier;
  private readonly background = new Set<Promise<void>>();

  constructor(private readonly deps: Deps, private readonly options: RouterOptions = {}) {
    this.admin = new AdminFlow(deps);
    this.notifier = new AdminNotifier(deps);
    this.maxMenu = new MaxRegistrationMenu(
      deps, options.maxMenuAudience ?? 'off', options.maxMenuSubmissions === true,
      (request) => this.notifier.notifyRequest(request), options.surveyOrigin, options.surveyPilot,
    );
  }

  /** Ждёт уведомления, ушедшие в фон: нужно при остановке процесса и в тестах. */
  async drain(): Promise<void> {
    while (this.background.size > 0) await Promise.all([...this.background]);
  }

  async handle(incoming: IncomingUpdate): Promise<void> {
    const platform = this.deps.platforms.get(incoming.ctx.platform);
    if (!platform) return;
    // Публичная подсказка /menu может появиться в групповых чатах. Не меняем адрес личного диалога.
    if (incoming.ctx.platform === 'max' && incoming.ctx.maxEvent?.privateChat === false &&
        (isStart(incoming) || incoming.kind === 'start' || incoming.kind === 'callback' && incoming.data.startsWith('max-menu:'))) return;

    // На уровне debug видно, какая именно кнопка нажата: нужно при разборе жалоб «нажал не то».
    this.deps.logger.debug(
      {
        kind: incoming.kind,
        user: incoming.ctx.platformUserId,
        data: incoming.kind === 'callback' ? incoming.data : undefined,
      },
      'входящий апдейт',
    );

    // Подтверждаем нажатие сразу: иначе у человека «крутится» кнопка.
    if (incoming.kind === 'callback') {
      try {
        // На ответ «подобрали группу» — всплывающее «Ответ принят»: кнопки под сообщением не меняются, и без
        // подсказки человек не поймёт, что нажатие засчитано (подробный ответ придёт следом сообщением).
        await platform.ackCallback(incoming.callbackId, parseNoticeButton(incoming.data) ? NOTICE_ACK : undefined);
      } catch (err) {
        this.deps.logger.warn({ err }, 'не удалось подтвердить нажатие кнопки');
      }
    }

    // «/menu» это то же, что «/start»: открыть меню или начать анкету.
    const update: IncomingUpdate = isStart(incoming) ? { kind: 'start', ctx: incoming.ctx } : incoming;

    const user = await this.deps.users.ensure({
      platform: update.ctx.platform,
      platformUserId: update.ctx.platformUserId,
      chatId: update.ctx.chatId,
      username: update.ctx.username,
    });

    // Ответ на «мы подобрали вам группу» или «вам направлен человек». Раньше меню служителя: ведущий бывает служителем.
    if (update.kind === 'callback') {
      const press = parseNoticeButton(update.data);
      if (press) {
        const done = await this.deps.notices.answer(press.noticeId, user.id, press.answer);
        await platform.sendMessage(update.ctx.chatId, { text: done ? ANSWER_REPLY[press.answer] : STALE_BUTTON });
        return;
      }
    }

    const admin = this.admin.isAdmin(update.ctx.platform, update.ctx.platformUserId);

    // QR-код выдачи набора это ссылка вида t.me/bot?start=kit_42.
    // Служитель наводит камеру, бот отмечает выдачу; обычному участнику payload не нужен.
    if (update.kind === 'start' && update.payload) {
      const registrationNo = parseKitPayload(update.payload);
      if (registrationNo !== null && admin) {
        await this.admin.issueKit(registrationNo, update.ctx);
        return;
      }
    }

    const menuContext = {
      update, platform, user,
      sendAction: (action: OutAction) => this.send(platform, update.ctx, user.id, action),
      sendCard: (number: number, title: string) => this.sendRegistrationCard(platform, update.ctx.chatId, number, {}, true, title),
    };
    if (await this.maxMenu.navigate(menuContext)) return;

    if (admin) {
      // Кнопки клавиатуры служителя: в Telegram приходят текстом, в MAX callback'ом.
      if (update.kind === 'callback' && update.data.startsWith(ADMIN_CB)) {
        await this.admin.handleCallback(update.data, update.ctx, user.id);
        return;
      }
      if (update.kind === 'text') {
        const byButton = commandByLabel(update.text);
        if (byButton && (await this.admin.handleCommand(byButton, '', update.ctx, user.id))) return;
        // Reply-клавиатура живёт в клиенте: у служителя она останется старой, пока бот
        // не пришлёт новую. Без этой ветки подпись снятой кнопки ушла бы в анкету.
        if (retiredLabel(update.text)) {
          await this.admin.explainRetired(update.ctx);
          return;
        }
      }
      // /start начинает всё заново, поэтому недоделанный админский диалог сбрасываем.
      if (update.kind === 'start') await this.admin.resetDialog(user.id);
    }

    if (update.kind === 'text' && update.text.trimStart().startsWith('/')) {
      if (await this.handleCommand(update.text.trim(), update.ctx, user.id, () => this.maxMenu.openFromText(menuContext))) return;
    }

    // Служитель отвечает на вопрос мини-диалога: этот текст не должен попасть в анкету.
    if (admin && update.kind === 'text' && (await this.admin.handleDialogStep(update.text, update.ctx, user.id))) {
      return;
    }

    if (await this.maxMenu.continue(menuContext)) return;
    const session = await this.deps.sessions.get(user.id);
    // Новые анкеты и служебные диалоги уже обработаны. Не продолжаем старую регистрацию из предыдущей кампании.
    if (!session.draft.followUp && session.state !== 'await_question' && await this.maxMenu.openFromText(menuContext)) return;
    const managed = await managedCampaigns(this.deps.db);
    const open = managed ? await new EventPrograms(this.deps.db).openRegistration() : null;
    const profileId = managed ? await canonicalEventUser(this.deps.db, user.id) : user.id;
    const { rows: eventRows } = managed ? await this.deps.db.query<{ registration_no: number; issued: boolean }>(
      `SELECT r.registration_no, EXISTS (SELECT 1 FROM event_kit_issues k WHERE k.registration_id = r.id AND k.undone_at IS NULL) AS issued
       FROM event_registrations r JOIN event_programs p ON p.id = r.program_id
       WHERE r.user_id = $1 AND p.deleted_at IS NULL ORDER BY r.registered_at DESC LIMIT 1`, [profileId],
    ) : { rows: [] };
    const recent = eventRows[0];
    const campaignButton = open ? [{ kind: 'callback' as const, text: 'Кампания', data: CAMPAIGN + open.id }] : null;
    if (update.kind === 'callback' && update.data.startsWith(CAMPAIGN)) {
      if (!open || update.data !== CAMPAIGN + open.id) {
        await platform.sendMessage(update.ctx.chatId, { text: 'Запись на эту кампанию закрыта. Откройте меню заново.' });
        return;
      }
      const profile = profileId === user.id ? user : await this.deps.users.findById(profileId) ?? user;
      const previous = savedDraft(profile, session.draft);
      const membership = await this.deps.db.query<{ role: 'leader' | 'member' }>(
        `SELECT 'leader' AS role FROM groups WHERE archived_at IS NULL AND status = 'Функционирует'
           AND (leader_user_id = $1 OR co_leader_user_id = $1)
         UNION ALL SELECT 'member' FROM group_members m JOIN groups g ON g.id = m.group_id
           WHERE m.user_id = $1 AND m.archived_at IS NULL AND g.archived_at IS NULL AND g.status = 'Функционирует' LIMIT 1`, [profileId],
      );
      const draft = { ...previous, mdgStatus: membership.rows[0]?.role ?? previous.mdgStatus, eventProgramId: open.id };
      const next = !draft.consent ? askConsent() : draft.fio && draft.phone && draft.church && (profile.complete || recent)
        ? showSummary(draft) : askFio(draft);
      await this.deps.sessions.set(user.id, next.state, { ...next.draft, eventProgramId: open.id });
      await platform.sendMessage(update.ctx.chatId, {
        text: open.title + (open.started ? '\nКампания уже идёт. После записи вам будут доступны будущие рассылки.' : ''),
      });
      for (const action of next.actions) {
        await this.send(platform, update.ctx, user.id, this.campaignAction(action, open.id), admin);
      }
      return;
    }
    const program = session.draft.eventProgramId;
    let input = update;
    if (update.kind === 'callback' && (update.data.startsWith(CONFIRM_CAMPAIGN) || (managed && update.data === CB.confirm))) {
      if (!program || !UUID.test(program) || open?.id !== program || update.data !== CONFIRM_CAMPAIGN + program || session.state !== 'summary') {
        await platform.sendMessage(update.ctx.chatId, { text: 'Это подтверждение больше недоступно. Откройте «Кампания» в меню.' });
        return;
      }
      input = { ...update, data: CB.confirm };
    }
    if (managed && (update.kind === 'start' || (!program && !user.registration_no && session.state !== 'menu'))) {
      if (update.kind === 'start' || !program) await this.deps.sessions.set(user.id, 'menu', {});
      await platform.sendMessage(update.ctx.chatId, {
        text: open ? 'Выберите «Кампания», чтобы записаться.' : 'Сейчас запись на кампанию закрыта.',
        buttons: [...(campaignButton ? [campaignButton] : []), ...(recent || user.registration_no ? menuKeyboard() : [])],
      });
      return;
    }
    // Регистрация считается состоявшейся с момента присвоения номера.
    const registered = !program && (recent !== undefined || user.registration_no !== null);
    // Открытые заявки нужны диалогу, чтобы не плодить повторные по одной и той же кнопке.
    const openRequests = registered ? await this.deps.requests.openTypes(profileId) : [];
    // Считаем только вопросы: у заявок на группу запрет на повтор, а вопросов
    // может быть несколько, там ограничение по числу неотвеченных.
    const openQuestions = openRequests.includes('question')
      ? await this.deps.requests.openCount(profileId, 'question')
      : 0;
    /*
     * Сверка телефона перед заявкой на открытие группы.
     *
     * Запрет на повтор по user.id не спасает: users у нас отдельные на каждую
     * платформу, и один человек мог подать заявку и из Telegram, и из MAX. Считаем
     * только там, где заявка вообще может появиться — кнопка меню и подтверждение
     * анкеты, — и только если своей открытой заявки ещё нет: она важнее сверки.
     */
    // Точки, где может появиться заявка на открытие группы: выбор в анкете, кнопка
    // меню и подтверждение анкеты. Гонять два запроса на каждое сообщение незачем.
    const LEAD_POINTS: readonly string[] = [CB.mdgOpen, CB.mdgHome, CB.menuLead, CB.confirm];
    const mayLead = update.kind === 'callback' && LEAD_POINTS.includes(update.data);
    const leadPhoneTaken = mayLead && user.phone && !openRequests.includes('lead_group')
      ? await this.leadPhoneTaken(user.phone)
      : undefined;

    const participant: Participant | undefined = registered
      ? {
          complete: user.complete || recent !== undefined,
          registrationNo: recent?.registration_no ?? user.registration_no,
          mdgStatus: user.mdg_status,
          kitIssued: recent?.issued ?? (user.kit_issued_at !== null),
        }
      : undefined;

    const result = handleUpdate({
      state: session.state,
      draft: session.draft,
      update: input,
      registered,
      participant,
      openRequests,
      openQuestions,
      leadPhoneTaken,
      now: Date.now(),
      extraQuestions: extraQuestionsEnabled(
        await this.deps.extraQuestionsNow(),
        update.ctx.platform,
        update.ctx.platformUserId,
      ),
    });

    const created: RequestWithUser[] = [];
    /** Номер регистрации, присвоенный на этом шаге: по нему отправляем карточку с QR. */
    let assignedNo: number | null = null;

    /*
     * Каждый эффект — свой try/catch. Раньше падение одного (например,
     * finishRegistration) обрывало цикл до конца, и заявку из того же хода
     * терять: единственным следом был общий лог bot.catch() без адреса и
     * контекста. Эффекты пишут в разные таблицы независимо друг от друга,
     * поэтому падение соседнего не должно стоить человеку заявки — самого
     * важного из того, что тут происходит.
     */
    const finishing = result.effects.some((effect) => effect.kind === 'finish');
    if (program && finishing) {
      try {
        const registration = await new EventRegistrations(this.deps.db).bot(program, user.id, result.draft);
        assignedNo = registration.number;
        if (registration.request) created.push(registration.request);
      } catch (error) {
        if (!(error instanceof EventError)) throw error;
        await platform.sendMessage(update.ctx.chatId, { text: error.message });
        return;
      }
    }
    for (const effect of result.effects) {
      if (program && effect.kind !== 'consent') continue;
      if (managed && effect.kind === 'finish') continue;
      try {
        switch (effect.kind) {
          case 'consent':
            await this.deps.users.saveConsent(user.id);
            break;
          case 'save':
            await this.deps.users.savePatch(user.id, effect.patch);
            break;
          case 'finish': {
            const no = await this.deps.users.finishRegistration(user.id, effect.complete);
            // Карточку с номером и QR отправляем только при первом присвоении.
            if (user.registration_no === null) assignedNo = no;
            // «40 дней»: анкету спрашивает телефон задолго до этого шага, поэтому
            // user.phone (загружен в начале хода) уже актуален.
            if (effect.complete && user.phone) await this.deps.groups.markCampaignRegisteredByPhone(user.phone);
            break;
          }
          case 'create_request': {
            const request = effect.type === 'join_group'
              ? await new EventRegistrations(this.deps.db).joinFromMenu(profileId, effect.text)
              : await this.deps.requests.create(user.id, effect.type, effect.text);
            if (!request) break;
            created.push(request);
            this.deps.logger.info(
              { userId: user.id, effectKind: effect.kind, effectType: effect.type, requestId: request.id },
              'заявка заведена в базу',
            );
            break;
          }
        }
      } catch (err) {
        const effectType = effect.kind === 'create_request' ? effect.type : undefined;
        this.deps.logger.error(
          { err, userId: user.id, effectKind: effect.kind, effectType },
          'эффект диалога не выполнен',
        );
      }
    }

    const nextDraft = { ...result.draft, eventProgramId: result.state === 'menu' || result.state === 'idle' ? undefined : program };
    await this.deps.sessions.set(user.id, result.state, nextDraft);

    /*
     * На шаге, где регистрация завершилась, карточка с номером и QR идёт первой,
     * а итог ветки («Спасибо за ваше желание открыть свой дом…») — сразу за ней.
     * Иначе человек сначала читал благодарность и только потом узнавал номер.
     * На всех остальных шагах assignedNo пустой, и порядок обычный.
     */
    if (assignedNo !== null) {
      await this.sendRegistrationCard(platform, update.ctx.chatId, assignedNo, result.draft, Boolean(program));
    }

    for (const action of result.actions) {
      const outgoing = program ? this.campaignAction(action, program) : action;
      const buttons = result.state === 'menu' && campaignButton ? [campaignButton, ...outgoing.buttons ?? []] : outgoing.buttons;
      await this.send(platform, update.ctx, user.id, { ...outgoing, buttons }, admin);
    }

    // Клавиатуру служителя показываем при /start: в остальных случаях она уже стоит в чате.
    // Но не поверх запроса контакта: в Telegram reply-клавиатура одна на чат, и меню
    // забрало бы кнопку «поделиться номером» с собой. После присланного номера
    // клавиатура вернётся сама (см. clear_contact_ui в send).
    const asksContact = result.actions.some((a) => a.kind === 'request_contact');
    if (admin && update.kind === 'start' && !asksContact) await this.admin.showMenu(update.ctx);

    for (const request of created) {
      if (!this.options.backgroundNotify) {
        await this.notifier.notifyRequest(request);
        continue;
      }
      const sending: Promise<void> = this.notifier
        .notifyRequest(request)
        .catch((err) => this.deps.logger.error({ err, requestId: request.id }, 'не удалось уведомить служителей о заявке'))
        .finally(() => this.background.delete(sending));
      this.background.add(sending);
    }
  }

  /**
   * Сверка только по действующей группе реестра, не по открытой заявке: заявка
   * могла остаться «В работе» в дашборде и после того, как саму группу закрыли
   * (закрытие группы не закрывает её заявку автоматически) — из-за этого бот
   * отказывал в повторной регистрации по номеру, хотя по дашборду человека
   * «как будто и нет в ведущих». Раньше здесь была ещё проверка по заявке —
   * её убрали по правкам церкви.
   *
   * На время кампании (день 1..CAMPAIGN_DAYS) проверку снимаем: ведущий
   * действующей группы может на время кампании открыть ещё одну.
   */
  private async leadPhoneTaken(phone: string): Promise<'group' | undefined> {
    if (campaignIsActive(new Date(), this.deps.schedule)) return undefined;
    if (await this.deps.groups.activeLeaderByPhone(phone)) return 'group';
    return undefined;
  }

  /**
   * Номер регистрации, QR-код и все заполненные данные — одним сообщением: его
   * можно целиком переслать или распечатать, а номер виден сразу под фото, а не
   * только в отдельном сообщении текстом выше.
   *
   * В QR кладём ссылку, открывающую бота у служителя; если платформа диплинки не умеет,
   * в код попадает сам номер, и служитель вводит его руками.
   */
  private async sendRegistrationCard(
    platform: Platform,
    chatId: string,
    registrationNo: number,
    draft: Draft,
    campaign = false,
    title?: string,
  ): Promise<void> {
    const kitHelp = campaign ? 'Назовите номер регистрации или покажите QR на стойке.' : T.kitByQr(KIT_DATE);
    try {
      const caption = title ? [title, T.registrationNo(registrationNo), kitHelp].join('\n') : [
        T.registeredTitle,
        '',
        T.registrationNo(registrationNo),
        '',
        ...profileRows(draft),
        '',
        kitHelp,
      ].join('\n');

      const link = platform.deepLink(kitPayload(registrationNo));
      const png = await qrPng(link ?? `Регистрация №${registrationNo}`);
      await platform.sendPhoto(
        chatId,
        { name: `registration-${registrationNo}.png`, content: png, mime: 'image/png' },
        caption,
      );
    } catch (err) {
      // Регистрация уже сохранена, поэтому сбой картинки не должен ломать диалог.
      // Но номер после объединения в одно сообщение шёл бы только в этой карточке —
      // если она не отправилась, человек не узнал бы его вовсе. Подстраховываемся
      // текстом.
      this.deps.logger.error({ err, registrationNo }, 'не удалось отправить карточку регистрации');
      try {
        // Без фото, но с теми же данными: человеку нужен не только номер,
        // а полная сводка — так же, как если бы карточка отправилась.
        await platform.sendMessage(chatId, {
          text: title ? [title, T.registrationNo(registrationNo), kitHelp].join('\n') : [T.registeredTitle, '', T.registrationNo(registrationNo), '', ...profileRows(draft), '', kitHelp]
            .join('\n'),
        });
      } catch (fallbackErr) {
        this.deps.logger.error({ err: fallbackErr, registrationNo }, 'не удалось отправить даже номер регистрации');
      }
    }
  }

  /** Возвращает true, если команда обработана и запускать диалог не нужно. */
  private async handleCommand(text: string, ctx: UpdateCtx, userId: number, openMenu: () => Promise<boolean>): Promise<boolean> {
    const [head = ''] = text.split(/\s+/);
    // В группах Telegram команды приходят как «/export@ChurchBot».
    const cmd = head.replace(/@.*$/, '').toLowerCase();
    const args = text.slice(head.length).trim();

    if (cmd === '/start') return false;

    if (cmd === '/whoami') {
      await this.deps.platforms
        .get(ctx.platform)
        ?.sendMessage(ctx.chatId, {
          text: `Платформа: ${ctx.platform}\nВаш id: ${ctx.platformUserId}\n\nЭтот id нужен для ADMIN_IDS.`,
        });
      return true;
    }

    if (this.admin.isAdmin(ctx.platform, ctx.platformUserId)) {
      if (await this.admin.handleCommand(cmd, args, ctx, userId)) return true;
    }

    if (cmd === '/help') {
      await this.deps.platforms.get(ctx.platform)?.sendMessage(ctx.chatId, { text: USER_HELP });
      return true;
    }

    if (await openMenu()) return true;
    // Неизвестная команда: подсказываем меню, но не считаем её ответом на вопрос анкеты.
    await this.deps.platforms
      .get(ctx.platform)
      ?.sendMessage(ctx.chatId, { text: `Не знаю такую команду.\n\n${T.menuHint}`, buttons: menuKeyboard() });
    return true;
  }

  private campaignAction(action: OutAction, program: string): OutAction {
    return {
      ...action,
      buttons: action.buttons?.map((row) => row.map((button) => button.kind === 'callback' && button.data === CB.confirm
        ? { ...button, data: CONFIRM_CAMPAIGN + program } : button)),
    };
  }

  private async send(
    platform: Platform,
    ctx: UpdateCtx,
    userId: number,
    action: OutAction,
    admin = false,
  ): Promise<void> {
    /*
     * Что именно бот ответил — видно только здесь: сообщения участнику уходят
     * через эту воронку. Пишем на уровне debug, чтобы в обычной работе тексты
     * людей в журнал не попадали: включается через LOG_LEVEL=debug на время разбора.
     */
    this.deps.logger.debug(
      { platform: ctx.platform, chatId: ctx.chatId, kind: action.kind, text: action.text,
        buttons: action.buttons?.flat().map((b) => b.text) },
      'бот отвечает',
    );

    try {
      switch (action.kind) {
        case 'request_contact':
          await platform.requestContact(ctx.chatId, action.text);
          return;
        case 'clear_contact_ui':
          // Служителю новая клавиатура заменяет кнопку телефона: убирать её отдельно не нужно.
          if (admin) {
            await platform.sendMessage(ctx.chatId, { text: action.text, actionMenu: adminMenu(this.deps.allowDbReset) });
            return;
          }
          await platform.clearContactUi(ctx.chatId, action.text);
          return;
        default:
          await platform.sendMessage(ctx.chatId, { text: action.text, buttons: action.buttons });
          return;
      }
    } catch (err) {
      if (err instanceof SendError && (err.kind === 'blocked' || err.kind === 'not_found')) {
        await this.deps.users.markBlocked(userId);
        this.deps.logger.info({ userId }, 'участник заблокировал бота');
        return;
      }
      this.deps.logger.error({ err, userId }, 'не удалось отправить сообщение участнику');
    }
  }
}
