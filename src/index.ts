import { dashboardLink, requestLinkBuilder } from './admin/links.js';
import { MaxAdapter } from './adapters/max.adapter.js';
import { TelegramAdapter } from './adapters/telegram.adapter.js';
import { CampaignScheduler } from './broadcast/scheduler.js';
import { PlacementNoticeSender } from './broadcast/placementNotices.js';
import { splitAdminIds } from './admin/access.js';
import { adminIds, loadConfig } from './config.js';
import { Router } from './core/router.js';
import { UpdateQueue } from './core/updateQueue.js';
import type { Platform, PlatformName } from './core/platform.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createDeps } from './deps.js';
import { logger } from './logger.js';
import { EventWorker } from './home-groups/events/worker.js';
import { managedCampaigns } from './home-groups/events/registrations.js';
import { eventMessagingOptions } from './home-groups/events/messages.js';
import { eventTransport } from './home-groups/events/transports.js';
import { mailerFromEnv } from './platform/mail/mailer.js';

/** Сколько апдейтов обрабатывается одновременно; меньше пула соединений с базой (см. db/pool.ts). */
const UPDATE_CONCURRENCY = 16;

async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = createPool(cfg.DATABASE_URL);

  const applied = await runMigrations(db);
  logger.info({ applied: applied.length }, 'схема базы актуальна');

  // Адаптеры поднимаются только для платформ из ENABLED_PLATFORMS:
  // MAX можно включить позже, когда выдадут токен, не меняя код.
  const platforms = new Map<PlatformName, Platform>();
  for (const name of cfg.ENABLED_PLATFORMS) {
    platforms.set(
      name,
      name === 'telegram'
        ? new TelegramAdapter(cfg.BOT_TOKEN_TELEGRAM)
        : new MaxAdapter(cfg.BOT_TOKEN_MAX, logger, cfg.MAX_API_URL),
    );
  }

  const admins = new Map<PlatformName, string[]>();
  for (const name of cfg.ENABLED_PLATFORMS) {
    const { ids, invalid } = splitAdminIds(adminIds(cfg, name));
    admins.set(name, ids);
    // Бот при этом продолжает работать: регистрация участников важнее уведомлений служителям.
    if (invalid.length > 0) {
      logger.error(
        { platform: name, entries: invalid },
        'ADMIN_IDS: нужен числовой id, а не username. Такие записи пропущены, ' +
          'уведомления по ним не пойдут. Узнать свой id: команда /whoami в боте',
      );
    }
  }
  if ([...admins.values()].every((ids) => ids.length === 0)) {
    logger.warn('ADMIN_IDS не заданы: заявки участников никому не придут. Узнать свой id: команда /whoami');
  }

  const deps = createDeps({
    db,
    platforms,
    admins,
    schedule: {
      startDate: cfg.CAMPAIGN_START_DATE,
      broadcastTime: cfg.BROADCAST_TIME,
      totalDays: cfg.CAMPAIGN_DAYS,
      timezone: cfg.TIMEZONE,
    },
    broadcastRate: cfg.BROADCAST_RATE,
    allowDbReset: cfg.ALLOW_DB_RESET,
    requestsRetentionDays: cfg.REQUESTS_RETENTION_DAYS,
    dashboardUrl: dashboardLink(cfg.HG_PUBLIC_URL, cfg.DASHBOARD_URL),
    ...(requestLinkBuilder(cfg.HG_PUBLIC_URL) ? { requestUrl: requestLinkBuilder(cfg.HG_PUBLIC_URL)! } : {}),
    extraQuestions: cfg.EXTRA_QUESTIONS,
    logger,
  });

  const router = new Router(deps, {
    backgroundNotify: true,
    surveyPilot: process.env['GROUP_SURVEY_PILOT'],
    surveyOrigin: process.env['GROUP_SURVEY_URL'] || cfg.HG_PUBLIC_URL,
    maxMenuAudience: cfg.MAX_REGISTRATION_MENU,
    maxMenuSubmissions: cfg.MAX_REGISTRATION_MENU_SUBMISSIONS,
  });
  // Разные люди обрабатываются одновременно (до 16 разом), один человек — по порядку:
  // библиотеки опроса ждут обработчик, и без очереди сто человек стояли бы друг за другом.
  const queue = new UpdateQueue(UPDATE_CONCURRENCY, (err) =>
    logger.error({ err: err instanceof Error ? err.message : err }, 'ошибка обработки апдейта'));
  for (const platform of platforms.values()) {
    platform.onUpdate((update) =>
      queue.submit(`${update.ctx.platform}:${update.ctx.platformUserId}`, () => router.handle(update)));
    await platform.start();
  }

  // Рассылки, не доехавшие до конца из-за остановки процесса, доходят при старте.
  const resumed = await deps.sender.resumeUnfinished(!await managedCampaigns(db));
  if (resumed.length > 0) logger.info({ broadcasts: resumed.length }, 'незавершённые рассылки досланы');

  const scheduler = new CampaignScheduler(deps);
  scheduler.start();
  const mailer = mailerFromEnv(process.env);
  const maxAdapter = platforms.get('max');
  const max = maxAdapter instanceof MaxAdapter ? maxAdapter : undefined;
  const eventWorker = new EventWorker(db, eventTransport(db, process.env.EVENT_FILES_DIR, max, mailer),
    eventMessagingOptions(process.env, mailer.configured, Boolean(max)), logger);
  eventWorker.start();
  // Сообщения после «Утвердить» в «Домашних группах»: их ставит в очередь другой сервис, отправляет бот.
  const placementNotices = new PlacementNoticeSender({ notices: deps.notices, platforms, logger });
  placementNotices.start();

  logger.info(
    {
      platforms: [...platforms.keys()],
      campaignStart: cfg.CAMPAIGN_START_DATE,
      broadcastTime: `${cfg.BROADCAST_TIME} ${cfg.TIMEZONE}`,
    },
    'бот запущен',
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'останавливаюсь');
    scheduler.stop();
    await eventWorker.stop();
    await placementNotices.stop();
    for (const platform of platforms.values()) {
      await platform.stop().catch((err) => logger.warn({ err }, 'ошибка остановки адаптера'));
    }
    // Принятое в работу доделываем до конца: иначе анкета оборвётся на середине шага.
    await queue.idle();
    await router.drain();
    await db.end();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.error({ err: err instanceof Error ? err.message : err }, 'бот не запустился');
  process.exit(1);
});
