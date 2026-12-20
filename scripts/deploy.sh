#!/bin/sh
# Поднимает bot, dashboard и home-groups по отдельности и по порядку: миграции
# накатывает только bot при старте, а остальные — нет (см. CLAUDE.md, «Два
# процесса, одна база»). Если поднять их одновременно, дашборд может достучаться
# до схемы раньше, чем bot её обновит. Поэтому сначала bot, и только когда он
# подтвердит в логе, что миграции применены, — dashboard, а затем home-groups
# (новый интерфейс ходит в ту же базу и так же зависит от свежей схемы).
#
# Запускать из корня проекта, после git pull. Вызывается по SSH из
# .github/workflows/ci.yml; бэкап и git pull — снаружи этого скрипта, в самом
# workflow, чтобы даже в первый раз, когда deploy.sh ещё не лежит на сервере,
# git pull успел его туда принести до попытки запуска.
set -eu

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

docker compose up -d --build bot

echo "жду, пока bot применит миграции…"
i=0
until docker compose logs bot 2>&1 | grep -q 'схема базы актуальна'; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then
    echo "bot не подтвердил миграции за 60 секунд — смотрите docker compose logs bot" >&2
    exit 1
  fi
  sleep 2
done
echo "bot готов"

# Старый дашборд: LEGACY_DASHBOARD=off в .env отключает его (контейнер останавливается и больше не поднимается),
# любое другое значение или его отсутствие — как раньше. Читаем построчно, а не через `. ./.env`: см. ниже про HG_PORT.
LEGACY_VALUE="$(grep -E '^LEGACY_DASHBOARD=' .env 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r"\047 ' | tr 'A-Z' 'a-z' || true)"
if [ "$LEGACY_VALUE" = "off" ]; then
  docker compose --profile legacy stop dashboard || true
  echo "старый дашборд отключён (LEGACY_DASHBOARD=off)"
else
  docker compose --profile legacy up -d --build dashboard
fi
docker compose up -d --build home-groups
# На случай, если в docker-compose.yml поменялось что-то у db/valkey —
# сами они не пересобираются (образы, не build:.), но пересоздать при
# изменении конфигурации всё равно нужно.
docker compose up -d

# Таймер бэкапа (deploy/systemd/) переустанавливаем на каждый деплой, чтобы правки
# юнитов доезжали до сервера сами. Root тут не гарантирован: пользователь деплоя может
# быть в группе docker без sudo, тогда просто печатаем, что делать руками, и не роняем
# деплой — сам deploy.sh про Google Drive и systemd ничего не знает и знать не должен.
if [ "$(id -u)" = "0" ] || sudo -n true 2>/dev/null; then
  SUDO=""
  [ "$(id -u)" = "0" ] || SUDO="sudo"
  $SUDO cp deploy/systemd/church40-backup.service deploy/systemd/church40-backup.timer /etc/systemd/system/
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now church40-backup.timer
  echo "таймер бэкапа обновлён"
else
  echo "нет root/sudo — таймер бэкапа не обновлён, поставьте вручную по deploy/systemd/README.md" >&2
fi

# Порт нового интерфейса берём из .env построчно, а не через `. ./.env`: в файле
# есть значения с пробелами и «;» (CHURCH_BRANCHES), shell их не переварит.
HG_PORT_VALUE="$(grep -E '^HG_PORT=' .env 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r"\047 ' || true)"
if [ "${MAX_PUBLIC_CHECK:-}" = 1 ]; then
  docker compose exec -T bot node -e '
    const env = process.env;
    const origin = env.GROUP_SURVEY_URL || env.HG_PUBLIC_URL;
    console.log("MAX анкета: HTTPS " + (origin && origin.startsWith("https://") ? "настроен" : "не задан"));
    if (env.MAX_REGISTRATION_MENU !== "all" || env.MAX_REGISTRATION_MENU_SUBMISSIONS !== "true" ||
        !(env.ENABLED_PLATFORMS || "").toLowerCase().split(",").some(x => x.trim() === "max")) process.exit(1);
  '
  echo "MAX: домашние группы и приём заявок открыты"
  if [ -n "${GROUP_SURVEY_PILOT:-}" ]; then
    printf '%s' "$GROUP_SURVEY_PILOT" | docker compose exec -T bot node -e '
      const pilot = require("node:fs").readFileSync(0, "utf8");
      if (process.env.GROUP_SURVEY_PILOT !== pilot || !/^[1-9][0-9]{0,18}$/.test(pilot)) process.exit(1);
    '
    docker compose exec -T home-groups node --input-type=module -e '
      import pg from "pg";
      import { emailCoverage } from "./dist/home-groups/emailAccess.js";
      import { smtpConfigFromEnv } from "./dist/platform/mail/mailer.js";
      const db = new pg.Pool({connectionString:process.env.DATABASE_URL});
      try {
        console.log("Survey coverage",JSON.stringify(await emailCoverage(db,process.env.GROUP_SURVEY_PILOT)));
        const smtp = smtpConfigFromEnv(process.env);
        console.log("Survey SMTP configured",Boolean(smtp));
        if (smtp) {
          const {default: mail} = await import("nodemailer");
          const transport = mail.createTransport({
            host:smtp.host,port:smtp.port,secure:smtp.secure,requireTLS:!smtp.secure,
            ...(smtp.user ? {auth:{user:smtp.user,pass:smtp.password ?? ""}} : {}),
            connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000
          });
          try { await transport.verify(); console.log("Survey SMTP verified"); }
          catch { console.log("Survey SMTP verification failed"); }
          finally { transport.close(); }
        }
      } finally {await db.end();}
    '
    echo "MAX: анкеты включены для Катализаторов и личного профиля"
    docker compose --profile survey up -d survey-cert survey-https
    for n in $(seq 1 36); do
      if docker compose exec -T bot node -e '
        const ip = new URL(process.env.GROUP_SURVEY_URL).hostname;
        const req = require("node:https").get({
          hostname: "survey-https", path: "/group-form/register", headers: {host: ip},
          checkServerIdentity: (_, cert) => require("node:tls").checkServerIdentity(ip, cert)
        }, res => {
          let body = "";
          res.on("data", chunk => body += chunk);
          res.on("end", () => process.exit(res.statusCode === 200 && body.includes("start=webjoin") && body.includes("start=webopen") ? 0 : 1));
        });
        req.on("error", () => process.exit(1));
        setTimeout(() => process.exit(1), 4000);
      '; then
        echo "Анкета HTTPS готова"
        break
      fi
      if [ "$n" = 36 ]; then
        docker compose --profile survey logs --tail 20 survey-cert survey-https >&2
        exit 1
      fi
      sleep 4
    done
  fi
elif [ "${MAX_PREVIEW_CHECK:-}" = 1 ]; then
  printf '%s' "$MAX_REGISTRATION_MENU" | docker compose exec -T bot node -e '
    const id = require("node:fs").readFileSync(0, "utf8");
    const env = process.env;
    if (!/^[1-9][0-9]{0,18}$/.test(id) || env.MAX_REGISTRATION_MENU !== id ||
        env.MAX_REGISTRATION_MENU_SUBMISSIONS !== "false" ||
        !(env.ENABLED_PLATFORMS || "").toLowerCase().split(",").some(x => x.trim() === "max")) process.exit(1);
  '
  echo "MAX: подтверждён персональный просмотр без отправки анкет"
fi
echo "деплой завершён: $(git rev-parse --short HEAD)"
echo "новый интерфейс «Домашние группы»: http://127.0.0.1:${HG_PORT_VALUE:-8092}/ (с сервера; снаружи — через nginx или DASHBOARD_BIND, см. README)"
