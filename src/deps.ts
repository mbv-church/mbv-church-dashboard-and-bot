import type { Pool } from 'pg';
import type { Platform, PlatformName } from './core/platform.js';
import { AdminSessionsRepo } from './db/repos/adminSessions.repo.js';
import { MaintenanceRepo } from './db/repos/maintenance.repo.js';
import { CampaignRepo } from './db/repos/campaign.repo.js';
import { DeliveriesRepo } from './db/repos/deliveries.repo.js';
import { GroupsRepo } from './db/repos/groups.repo.js';
import { RequestsRepo } from './db/repos/requests.repo.js';
import { SessionsRepo } from './db/repos/sessions.repo.js';
import { SettingsRepo } from './db/repos/settings.repo.js';
import { createExtraQuestionsSource } from './core/rollout.js';
import { UsersRepo } from './db/repos/users.repo.js';
import { BroadcastSender } from './broadcast/sender.js';
import { RateLimiter } from './broadcast/throttle.js';
import type { ScheduleOptions } from './broadcast/schedule.js';
import { logger as defaultLogger, type Logger } from './logger.js';
import { PlacementNoticesRepo } from './db/repos/placementNotices.repo.js';
import { managedCampaigns } from './home-groups/events/registrations.js';

export interface DepsInput {
  db: Pool;
  platforms: Map<PlatformName, Platform>;
  /** Кто может выполнять админские команды, по платформам. */
  admins: Map<PlatformName, string[]>;
  schedule: ScheduleOptions;
  broadcastRate: number;
  /** Разрешена ли служителям кнопка очистки базы (только для тестов). */
  allowDbReset?: boolean;
  /** Адрес дашборда: бот отправляет туда служителя за статистикой и заявками. */
  dashboardUrl?: string;
  /** Ссылка на заявку в новом интерфейсе (если он настроен); иначе сообщения ведут в старый дашборд. */
  requestUrl?: (requestId: number) => string;
  /** Кому показывать вопросы про время и адрес (all, off или список id). По умолчанию всем. */
  extraQuestions?: string;
  logger?: Logger;
}

export interface Deps {
  db: Pool;
  users: UsersRepo;
  sessions: SessionsRepo;
  adminSessions: AdminSessionsRepo;
  requests: RequestsRepo;
  groups: GroupsRepo;
  campaign: CampaignRepo;
  deliveries: DeliveriesRepo;
  /** Сообщения после «Утвердить» в «Домашних группах»: очередь и ответы кнопками. */
  notices: PlacementNoticesRepo;
  platforms: Map<PlatformName, Platform>;
  admins: Map<PlatformName, string[]>;
  schedule: ScheduleOptions;
  sender: BroadcastSender;
  maintenance: MaintenanceRepo;
  allowDbReset: boolean;
  dashboardUrl: string;
  requestUrl?: (requestId: number) => string;
  /** Значение из `.env`; действующее смотрите через `extraQuestionsNow`. */
  extraQuestions: string;
  /** Кому сейчас задавать новые вопросы: настройка из интерфейса, а без неё `.env`. */
  extraQuestionsNow: () => Promise<string>;
  logger: Logger;
  /** Исходные параметры: нужны, чтобы пересобрать зависимости (например, в тестах). */
  raw: DepsInput;
}

/** Собирает все зависимости бота в одном месте. */
export function createDeps(input: DepsInput): Deps {
  const { db, platforms, admins, schedule } = input;
  const logger = input.logger ?? defaultLogger;

  const users = new UsersRepo(db);
  const groups = new GroupsRepo(db);
  const deliveries = new DeliveriesRepo(db);

  // Свой ограничитель на каждую платформу: лимиты у них независимые.
  const limiters = new Map<PlatformName, RateLimiter>();
  for (const name of platforms.keys()) limiters.set(name, new RateLimiter(input.broadcastRate));

  const sender = new BroadcastSender({ deliveries, users, platforms, limiters, logger,
    legacyCampaignEnabled: async () => !await managedCampaigns(db) });

  return {
    db,
    users,
    sessions: new SessionsRepo(db),
    adminSessions: new AdminSessionsRepo(db),
    requests: new RequestsRepo(db),
    groups,
    campaign: new CampaignRepo(db),
    deliveries,
    notices: new PlacementNoticesRepo(db),
    platforms,
    admins,
    schedule,
    sender,
    maintenance: new MaintenanceRepo(db),
    allowDbReset: input.allowDbReset ?? false,
    // Домена пока нет — сайт открывают по IP и порту напрямую.
    dashboardUrl: input.dashboardUrl ?? 'http://5.23.48.25:8090/groups',
    ...(input.requestUrl ? { requestUrl: input.requestUrl } : {}),
    extraQuestions: input.extraQuestions ?? 'all',
    extraQuestionsNow: createExtraQuestionsSource(new SettingsRepo(db), input.extraQuestions ?? 'all'),
    logger,
    raw: input,
  };
}
