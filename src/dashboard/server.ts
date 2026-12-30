import { EventError } from '../home-groups/events/programs.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  parseCoordinatorForm, parseCoordinatorUpdate, parseGroupForm, parseGroupUpdate, parseId,
  parseRegistrationForm, parseRequestForm, parseRequestStatus, parseRequestUpdate,
} from './forms.js';
import { loginPage } from './loginPage.js';
import { registrationCardPage, type RegistrationCardInfo } from './registrationCard.js';
import { SessionService } from './sessions.js';
import { logger } from '../logger.js';
import { allChurchOptions } from '../core/churches.js';

const COOKIE = 'hg_sid';
/**
 * Два приложения за одним сервисом, каждое на своём пути монтирования у nginx.
 * «/registration» вынесена из «/groups» отдельной страницей — свой урок, что
 * забытая кнопка регистрации в общей форме терялась среди остальных. У сессий
 * разные куки (Path равен своему префиксу), поэтому вход общий паролем, но
 * не переносится автоматически со страницы на страницу.
 */
const MOUNTS = ['/groups', '/registration'] as const;
type Mount = (typeof MOUNTS)[number];
const DEFAULT_MOUNT: Mount = '/groups';

function resolveMount(pathname: string): Mount {
  return pathname === '/registration' || pathname.startsWith('/registration/') ? '/registration' : DEFAULT_MOUNT;
}

export interface DashboardData {
  groups: readonly object[];
  requests: readonly object[];
  coordinators: readonly object[];
  /** Зарегистрированные участники, готовые открыть группу или предоставить дом. */
  leaderCandidates: readonly object[];
  /** Все, кому присвоен номер регистрации: и через бота, и вручную из дашборда. */
  users: readonly object[];
  /** Показатели кампании: то, что раньше показывала команда /stats в боте. */
  campaign?: object | null;
  /** Церкви одним списком — для выпадающего списка в форме регистрации. */
  churchOptions: readonly string[];
}

const EMPTY_DATA: DashboardData = {
  groups: [], requests: [], coordinators: [], leaderCandidates: [], users: [], campaign: null, churchOptions: [],
};

export interface DashboardDeps {
  auth: SessionService;
  htmlPath: string;
  sessionTtlSeconds: number;
  secureCookie: boolean;
  /** Всё, что показывает дашборд: группы, заявки и координаторы из базы. */
  data?: () => Promise<DashboardData>;
  /** Убрать запись, заведённую здесь. false — записи нет или её уже убрали. */
  deleteGroup?: (id: number) => Promise<boolean>;
  /** Завести группу из формы. Возвращает номер новой записи. */
  createGroup?: (input: unknown) => Promise<number>;
  /** Завести заявку из формы. Возвращает номер новой записи. */
  createRequest?: (input: unknown) => Promise<number>;
  /** Исправить заявку. false — заявки нет. */
  updateRequest?: (id: number, patch: unknown) => Promise<boolean>;
  /** Убрать заявку со страницы. false — её нет или уже убрали. */
  deleteRequest?: (id: number) => Promise<boolean>;
  /** Быстрая смена статуса заявки из списка. false — заявки нет. */
  setRequestStatus?: (id: number, status: string, responsible: string | null, groupId: number | null) => Promise<boolean>;
  /** Исправить группу. false — записи нет. */
  updateGroup?: (id: number, input: unknown) => Promise<boolean>;
  /** Завести координатора из формы. Возвращает номер новой записи. */
  createCoordinator?: (input: unknown) => Promise<number>;
  /** Исправить координатора. false — записи нет. */
  updateCoordinator?: (id: number, input: unknown) => Promise<boolean>;
  /** Убрать координатора со страницы. false — его нет или уже убрали. */
  deleteCoordinator?: (id: number) => Promise<boolean>;
  /** Зарегистрировать участника из дашборда. Возвращает id новой записи. */
  createRegistration?: (input: unknown) => Promise<number>;
  /** QR для выдачи набора. null — такой регистрации нет. */
  registrationQr?: (id: number) => Promise<Buffer | null>;
  /** Данные для печатной карточки регистрации (QR и все заполненные поля разом). */
  registrationCard?: (id: number) => Promise<RegistrationCardInfo | null>;
  /** Удалить регистрацию — жёстко, без возможности восстановить. false — её нет или уже удалили. */
  deleteRegistration?: (id: number) => Promise<boolean>;
  /** Выгрузка участников кампании в CSV. */
  exportUsers?: () => Promise<string>;
}

/** Адрес клиента: за nginx настоящий адрес приходит заголовком. */
function clientIp(req: IncomingMessage): string {
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real) return real;
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0]!.trim();
  return req.socket.remoteAddress ?? 'unknown';
}

function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      // Форма входа крошечная: всё, что больше, это не наш запрос.
      if (data.length > limit) { req.destroy(); reject(new Error('слишком большое тело запроса')); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    // Страница с персональными данными: в поиск ей нельзя, во фрейм тоже.
    'x-robots-tag': 'noindex, nofollow',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * Вживляет кнопку выхода в отданный дашборд.
 *
 * Сам файл дашборда трогать нельзя: он должен оставаться самодостаточным и открываться
 * из файла, без сервера. Поэтому кнопку добавляем на отдаче. Стиль берём у штатного .chip,
 * место — в правой части шапки; если шапки нет, кнопка просто прижимается к углу.
 */
export function withLogout(html: string, mount: Mount = DEFAULT_MOUNT): string {
  const snippet = `
<form class="hg-logout" action="${mount}/logout" method="post"><button class="chip" type="submit">Выйти</button></form>
<style>
  .hg-logout { position: fixed; top: 14px; right: 16px; z-index: 60; margin: 0; }
  .topbar-right .hg-logout { position: static; }
  .hg-logout button { cursor: pointer; font: inherit; font-size: 12.5px; font-weight: 500; }
</style>
<script>
  (function () {
    var form = document.querySelector('.hg-logout');
    var slot = document.querySelector('.topbar-right');
    if (form && slot) slot.appendChild(form);
  })();
</script>`;
  return html.includes('</body>') ? html.replace('</body>', `${snippet}\n</body>`) : html + snippet;
}

/**
 * Кладёт данные из базы в страницу отдельным блоком перед основным скриптом.
 *
 * Экранируем «<», иначе имя вида «</script>» закрыло бы тег и сломало страницу
 * (а заодно дало бы вставить произвольную разметку).
 *
 * Заодно сообщаем странице префикс монтирования. Без него запросы со страницы
 * уходят не туда: адрес «/groups» без косой черты разрешает относительный путь
 * от корня, и «leader/delete» превращается в «/leader/delete».
 *
 * «/registration» отдаёт тот же файл, что и «/groups» (страница одна на оба
 * адреса — так не пришлось заводить второй экземпляр общих стилей и скрипта),
 * поэтому странице нужно ещё и сказать, в каком она режиме: window.HG_STANDALONE
 * прячет навигацию и показывает только раздел регистрации, минуя остальной дашборд.
 */
export function withLive(html: string, data: DashboardData, mount: Mount = DEFAULT_MOUNT, canDelete = true): string {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const standalone = mount === '/registration' ? '"registration"' : 'null';
  const block = `<script>window.HG_LIVE = ${json}; window.HG_BASE = ${JSON.stringify(mount + '/')}; window.HG_STANDALONE = ${standalone}; window.HG_CAN_DELETE = ${canDelete};</script>\n`;
  const at = html.indexOf('<script>');
  return at === -1 ? block + html : html.slice(0, at) + block + html.slice(at);
}

/** Адреса, которые что-то удаляют: все под запретом для обычного входа. */
const DELETE_PATHS = new Set(['/group/delete', '/leader/delete', '/request/delete', '/coordinator/delete', '/delete']);

export function createDashboardServer(deps: DashboardDeps) {
  const cookie = (sid: string, maxAge: number, mount: Mount) =>
    `${COOKIE}=${sid}; HttpOnly; SameSite=Lax; Path=${mount}; Max-Age=${maxAge}` +
    (deps.secureCookie ? '; Secure' : '');

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // За nginx путь приходит вместе с префиксом монтирования.
      const mount = resolveMount(url.pathname);
      const path = url.pathname.slice(mount.length) || '/';
      const sid = SessionService.readCookie(req.headers.cookie, COOKIE);

      if (path === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }

      // Фавикон: браузер запрашивает его до входа, поэтому без авторизации.
      // Лежит рядом с home-groups.html — тем же путём, каким сервис читает саму страницу.
      if (path === '/assets/computer.png') {
        try {
          const png = await readFile(join(dirname(deps.htmlPath), 'assets', 'computer.png'));
          // Без долгого кэша: файл можно заменить на сервере в любой момент (как уже
          // бывало), и браузер не должен сутками показывать старую картинку по тому же URL.
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
          res.end(png);
        } catch {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      // Эмблема церкви на печатной карточке регистрации (см. ниже) — в отличие от
      // фавикона нужна только там, а та страница и так за паролем, поэтому здесь
      // проверяем сессию, а не отдаём всем подряд.
      if (path === '/assets/church-logo.png') {
        if (!(await deps.auth.verify(sid))) {
          res.writeHead(401);
          res.end();
          return;
        }
        try {
          const png = await readFile(join(dirname(deps.htmlPath), 'assets', 'church-logo.png'));
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
          res.end(png);
        } catch {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      if (req.method === 'POST' && path === '/login') {
        const body = await readBody(req);
        const form = new URLSearchParams(body);
        const password = form.get('password') ?? '';
        const ip = clientIp(req);
        const result = await deps.auth.login(password, ip, form.get('login') ?? undefined);

        if (!result.ok) {
          logger.warn({ ip, lockedOut: result.lockedOut === true }, 'дашборд: неудачный вход');
          send(res, 401, loginPage(result.lockedOut
            ? 'Слишком много попыток. Подождите 15 минут.'
            : 'Неверный логин или пароль.', mount));
          return;
        }

        logger.info({ ip, mount }, 'дашборд: вход выполнен');
        send(res, 303, '', { location: mount, 'set-cookie': cookie(result.sid!, deps.sessionTtlSeconds, mount) });
        return;
      }

      /* Удалять может только полный вход (super_mbv_admin). Проверка здесь, а не в каждом
         обработчике: так новый адрес удаления не останется без неё по забывчивости, а
         скрытая в странице кнопка не защита — запрос можно послать и руками. Без сессии
         идём дальше: обработчик ответит 401 сам, как раньше. */
      if (req.method === 'POST' && DELETE_PATHS.has(path) && (await deps.auth.verify(sid))
          && (await deps.auth.roleOf(sid)) !== 'super') {
        logger.warn({ path, mount }, 'дашборд: удаление отклонено — вход без права удаления');
        send(res, 403, 'Удалять может только super_mbv_admin.');
        return;
      }

      /* Формы создания. Проверки те же, что у удаления: только POST, живая сессия,
         затем разбор. Тело крупнее — в комментарий к группе влезает много текста. */
      if (mount === '/groups' && (path === '/group/create' || path === '/request/create')) {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }

        const isGroup = path === '/group/create';
        const handler = isGroup ? deps.createGroup : deps.createRequest;
        if (!handler) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        // Кириллица в URL-кодировке занимает шесть байт на символ, поэтому лимит
        // щедрый: длинный комментарий к группе должен проходить целиком.
        let body: string;
        try {
          body = await readBody(req, 64 * 1024);
        } catch {
          send(res, 413, 'Слишком много текста. Сократите комментарий.');
          return;
        }
        const form = new URLSearchParams(body);
        const parsed = isGroup ? parseGroupForm(form) : parseRequestForm(form);
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const id = await handler(parsed.value);
        logger.info({ id, what: isGroup ? 'группа' : 'заявка' }, 'дашборд: запись создана');
        send(res, 200, String(id));
        return;
      }

      /* Быстрая смена статуса заявки: то, что раньше делала команда /close. */
      if (mount === '/groups' && path === '/request/status') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.setRequestStatus) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const parsed = parseRequestStatus(new URLSearchParams(await readBody(req)));
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const { id, status, responsible, groupId } = parsed.value;
        const changed = await deps.setRequestStatus(id, status, responsible, groupId);
        logger.info({ id, status, changed }, 'дашборд: статус заявки изменён');
        send(res, changed ? 200 : 404, changed ? 'ok' : 'Заявка не найдена');
        return;
      }

      /* Координаторы: тот же список людей, что стоит и «Координатором» у группы,
         и «Ответственным» у заявки — один человек годится на обе роли. */
      if (mount === '/groups' && path === '/coordinator/create') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.createCoordinator) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const parsed = parseCoordinatorForm(new URLSearchParams(await readBody(req)));
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const id = await deps.createCoordinator(parsed.value);
        logger.info({ id }, 'дашборд: участник добавлен');
        send(res, 200, String(id));
        return;
      }

      if (mount === '/groups' && path === '/coordinator/update') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.updateCoordinator) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const parsed = parseCoordinatorUpdate(new URLSearchParams(await readBody(req)));
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const { id, input } = parsed.value;
        const changed = await deps.updateCoordinator(id, input);
        logger.info({ id, changed }, 'дашборд: участник исправлен');
        send(res, changed ? 200 : 404, changed ? 'ok' : 'Запись не найдена или уже убрана');
        return;
      }

      if (mount === '/groups' && path === '/coordinator/delete') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.deleteCoordinator) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const id = parseId(new URLSearchParams(await readBody(req)), 'участника');
        if (!id.ok) {
          send(res, 400, id.error);
          return;
        }

        const removed = await deps.deleteCoordinator(id.value);
        logger.info({ id: id.value, removed }, 'дашборд: участник убран');
        send(res, removed ? 200 : 404, removed ? 'ok' : 'Запись не найдена или уже убрана');
        return;
      }

      /*
       * Регистрация — для тех, кто заполнил анкету на бумаге и своего чата с
       * ботом не имеет. Маршруты общие для «/groups» (вкладка «Регистрация»,
       * со списком рядом) и «/registration» (отдельная страница, без списка) —
       * страница одна и та же (см. window.HG_STANDALONE), и её форма шлёт
       * запросы относительно своего текущего HG_BASE, каким бы мог он ни был.
       * Раньше маршруты были только под «/registration», и с вкладки внутри
       * «/groups» заведение регистрации отвечало 404.
       * QR и карточка отдаются тут же, отдельными маршрутами: страница
       * показывает их сразу, без похода в чат бота.
       */
      if (path === '/create') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.createRegistration) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const parsed = parseRegistrationForm(new URLSearchParams(await readBody(req)));
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const id = await deps.createRegistration(parsed.value);
        logger.info({ id }, 'дашборд: участник зарегистрирован');
        send(res, 200, String(id));
        return;
      }

      if (path === '/qr') {
        if (req.method !== 'GET') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.registrationQr) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const idRaw = url.searchParams.get('id') ?? '';
        const id = Number(idRaw);
        if (!/^\d+$/.test(idRaw) || !Number.isSafeInteger(id) || id <= 0) {
          send(res, 400, 'Неверный номер участника.');
          return;
        }

        const png = await deps.registrationQr(id);
        if (!png) {
          send(res, 404, 'Регистрация не найдена.');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(png);
        return;
      }

      /*
       * Печатная карточка: QR и все заполненные данные одной страницей. Открыв
       * голый QR (маршрут выше), служитель видел только штрихкод без имени и
       * телефона — эта страница специально для того, чтобы распечатать или
       * переслать всё сразу, как в подписи к фото в Telegram.
       */
      if (path === '/card') {
        if (req.method !== 'GET') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.registrationCard) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const cardIdRaw = url.searchParams.get('id') ?? '';
        const cardId = Number(cardIdRaw);
        if (!/^\d+$/.test(cardIdRaw) || !Number.isSafeInteger(cardId) || cardId <= 0) {
          send(res, 400, 'Неверный номер участника.');
          return;
        }

        const info = await deps.registrationCard(cardId);
        if (!info) {
          send(res, 404, 'Регистрация не найдена.');
          return;
        }
        send(res, 200, registrationCardPage(info, `${mount}/qr?id=${cardId}`, `${mount}/assets/church-logo.png`));
        return;
      }

      /* Удалить регистрацию (заведена по ошибке, дубль, человек попросил).
         В отличие от группы/участника/заявки ниже — удаление жёсткое, по явному
         решению церкви: запись физически стирается, а не архивируется. */
      if (path === '/delete') {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.deleteRegistration) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const id = parseId(new URLSearchParams(await readBody(req)), 'регистрации');
        if (!id.ok) {
          send(res, 400, id.error);
          return;
        }

        const removed = await deps.deleteRegistration(id.value);
        logger.info({ id: id.value, removed }, 'дашборд: регистрация удалена');
        send(res, removed ? 200 : 404, removed ? 'ok' : 'Запись не найдена или уже удалена');
        return;
      }

      /* Правка и удаление прямо в списках. Проверки везде одни: только POST,
         живая сессия, затем разбор. Удаление мягкое — запись остаётся в базе. */
      if (mount === '/groups' && (path === '/group/update' || path === '/request/update')) {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }

        const isGroup = path === '/group/update';
        const handler = isGroup ? deps.updateGroup : deps.updateRequest;
        if (!handler) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        let body: string;
        try {
          body = await readBody(req, 64 * 1024);
        } catch {
          send(res, 413, 'Слишком много текста. Сократите комментарий.');
          return;
        }

        const form = new URLSearchParams(body);
        const parsed = isGroup ? parseGroupUpdate(form) : parseRequestUpdate(form);
        if (!parsed.ok) {
          send(res, 400, parsed.error);
          return;
        }

        const { id, input } = parsed.value;
        const changed = await handler(id, input);
        logger.info({ id, what: isGroup ? 'группа' : 'заявка', changed }, 'дашборд: запись исправлена');
        send(res, changed ? 200 : 404, changed ? 'ok' : 'Запись не найдена или уже убрана');
        return;
      }

      if (mount === '/groups' && (path === '/group/delete' || path === '/request/delete')) {
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }

        const isGroup = path === '/group/delete';
        const handler = isGroup ? deps.deleteGroup : deps.deleteRequest;
        if (!handler) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const id = parseId(new URLSearchParams(await readBody(req)), isGroup ? 'группы' : 'заявки');
        if (!id.ok) {
          send(res, 400, id.error);
          return;
        }

        const removed = await handler(id.value);
        logger.info({ id: id.value, what: isGroup ? 'группа' : 'заявка', removed }, 'дашборд: запись убрана');
        send(res, removed ? 200 : 404, removed ? 'ok' : 'Запись не найдена или уже убрана');
        return;
      }

      /* Выгрузка участников. GET допустим: это чтение, ничего не меняет.
         Только «/groups»: файл несёт телефоны всех участников, а «/registration» —
         ссылка, которую можно дать людям, которым чужие контакты видеть незачем. */
      if (mount === '/groups' && path === '/export.csv') {
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.exportUsers) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        const csv = await deps.exportUsers();
        send(res, 200, csv, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="participants.csv"',
        });
        return;
      }

      /* Удаление записи, заведённой через бота.
         Только POST: по GET её могла бы стереть любая картинка на сторонней странице.
         Кука SameSite=Lax на межсайтовый POST не отправляется, поэтому отдельного
         токена здесь не нужно. Удаление мягкое — запись остаётся в базе. */
      if (mount === '/groups' && path === '/leader/delete') {   // прежний адрес удаления группы: не ломаем закладки
        if (req.method !== 'POST') {
          send(res, 404, loginPage(undefined, mount));
          return;
        }
        if (!(await deps.auth.verify(sid))) {
          send(res, 401, loginPage('Сессия истекла. Войдите заново.', mount));
          return;
        }
        if (!deps.deleteGroup) {
          send(res, 404, loginPage(undefined, mount));
          return;
        }

        const raw = new URLSearchParams(await readBody(req)).get('id') ?? '';
        const id = Number(raw);
        if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(id) || id <= 0) {
          send(res, 400, 'Неверный номер записи');
          return;
        }

        const removed = await deps.deleteGroup(id);
        logger.info({ id, removed }, 'дашборд: удаление ведущего');
        send(res, removed ? 200 : 404, removed ? 'ok' : 'Запись не найдена или уже убрана');
        return;
      }

      if (req.method === 'POST' && path === '/logout') {
        await deps.auth.logout(sid);
        send(res, 303, '', { location: mount, 'set-cookie': cookie('', 0, mount) });
        return;
      }

      if (path !== '/' && path !== '') {
        send(res, 404, loginPage(undefined, mount));
        return;
      }

      if (!(await deps.auth.verify(sid))) {
        send(res, 200, loginPage(undefined, mount));
        return;
      }

      // Файл читаем на каждый запрос: дашборд можно обновить, не перезапуская сервис.
      const html = await readFile(deps.htmlPath, 'utf8');
      let data: DashboardData;
      if (mount === '/registration') {
        // «/registration» — ссылка для самостоятельной регистрации, которую можно
        // дать людям вне круга служителей с паролем от всего дашборда. Ей нельзя
        // отдавать ни список участников, ни чьи-то ещё телефоны (группы, заявки,
        // кандидаты в ведущие) — только справочник церквей для выпадающего списка,
        // и без обращения к базе: этой странице сами данные не нужны вовсе.
        data = { ...EMPTY_DATA, churchOptions: allChurchOptions() };
      } else {
        // База может быть недоступна — дашборд должен открыться и сказать об этом,
        // а не отдать пятисотую.
        data = EMPTY_DATA;
        try {
          data = (await deps.data?.()) ?? EMPTY_DATA;
        } catch (err) {
          logger.error({ err: (err as Error).message }, 'дашборд: не удалось прочитать данные из базы');
        }
      }
      send(res, 200, withLive(withLogout(html, mount), data, mount, (await deps.auth.roleOf(sid)) === 'super'));
    } catch (err) {
      if (err instanceof EventError && !res.headersSent) {
        send(res, err.status, 'Сверьте данные в форме создания на портале домашних групп.');
        return;
      }
      logger.error({ err: (err as Error).message }, 'дашборд: ошибка обработки запроса');
      if (!res.headersSent) send(res, 500, loginPage('Что-то пошло не так. Попробуйте ещё раз.'));
    }
  });
}
