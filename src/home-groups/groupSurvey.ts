import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AGE_GROUPS } from '../core/texts.js';
import { hasStreet } from '../core/street.js';
import { canonicalEventUser } from './events/identity.js';
import { EventRegistrations, currentIntakeCampaign } from './events/registrations.js';
import { EventError, eventTransaction } from './events/programs.js';
import { emailOwner } from './emailAccess.js';
import { normalizePhone } from '../core/phone.js';
import { saveMaterialEmail, savePreference, validPreferenceEmail } from './events/preference.js';

export async function surveyAllowed(db: Pool | PoolClient, actor: number, pilot = process.env.GROUP_SURVEY_PILOT) {
  if (!pilot || !/^[1-9][0-9]{0,18}$/.test(pilot)) return false;
  const profile = await canonicalEventUser(db, actor);
  const result = await db.query(`WITH linked AS (
    SELECT $1::bigint AS id UNION SELECT alias_user_id FROM event_user_aliases WHERE canonical_user_id=$1
  ) SELECT 1 FROM users u WHERE u.id=$2 AND u.platform='max' AND (u.platform_user_id=$3 OR EXISTS (
    SELECT 1 FROM staff s JOIN coordinators c ON c.archived_at IS NULL AND
      (c.id=s.coordinator_id OR (s.coordinator_id IS NULL AND (c.user_id=s.user_id OR c.person_id=s.person_id)))
    JOIN coordinator_roles cr ON cr.coordinator_id=c.id JOIN team_roles t ON t.id=cr.role_id
    WHERE s.active AND t.kind='catalyst' AND (s.user_id IN (SELECT id FROM linked) OR c.user_id IN (SELECT id FROM linked))
  ))`, [profile, actor, pilot]);
  return result.rowCount === 1;
}

export async function webLink(db: Pool, origin: string, actor: number, intent: Intent, phone: string) {
  const key = randomBytes(32).toString('hex');
  await db.query('DELETE FROM group_web_access WHERE expires_at <= now() OR max_actor=$1 AND intent=$2', [actor,intent]);
  await db.query(`INSERT INTO group_web_access(token_hash,max_actor,user_id,intent,phone_key)
    VALUES ($1,$2,$3,$4,$5)`, [digest(key),actor,await canonicalEventUser(db,actor),intent,phone]);
  return origin + '/group-form/' + intent + '#web' + key;
}

type Intent = 'join' | 'open';
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
export const validSurveyKey = (key: string) => /^[a-f0-9]{64}$/.test(key);

export async function createSurveyLink(db: Pool, origin: string | undefined, id: number, intent: Intent, actor = 0) {
  if (!origin) return;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return;
  const key = randomBytes(32).toString('hex');
  const result = await db.query(
    `INSERT INTO group_questionnaires (request_id,user_id,intent,token_hash,max_actor)
     SELECT id,user_id,$2,$3,coalesce(nullif($4::bigint,0),user_id) FROM requests WHERE id=$1 AND user_id IS NOT NULL
     AND intake_intent=$2 AND archived_at IS NULL AND status NOT IN ('Исполнена','Аннулирована')
     ON CONFLICT (request_id) DO NOTHING`, [id,intent,digest(key),actor]);
  if (!result.rowCount) return;
  return url.origin + '/group-form/' + intent + '#' + key;
}

type Question = {
  key: string; label: string; title: string; open?: string;
  options?: string[]; many?: boolean; hint?: string;
};
export const questions: Question[] = [
  { key:'transport', label:'Транспорт', title:'Как вы планируете добираться до группы?',
    hint:'Так мы сможем оценить, насколько далеко от вас может находиться группа.',
    options:['Пешком','На общественном транспорте','На машине'] },
  { key:'days', label:'Дни', title:'В какие дни вам удобно встречаться?', open:'В какие дни вы готовы принимать группу?', many:true,
    options:['Пн','Вт','Ср','Чт','Пт','Сб','Вс','Любой день'] },
  { key:'time', label:'Время', title:'В какое время вам удобно?', many:true, options:['Утром','Днём','Вечером','Зависит от графика'] },
  { key:'format', label:'Формат', title:'Как вам удобнее участвовать?', open:'Как вы планируете проводить встречи?',
    options:['Очно','Онлайн','Оба варианта'] },
  { key:'members', label:'Состав группы', title:'Есть ли пожелания по составу группы?', many:true,
    options:['Близкий возраст','Разные поколения','Молодёжная','Семейная','Без предпочтений'] },
  { key:'hobby', label:'Увлечения', title:'Чем вы увлекаетесь?', hint:'Например, музыка, прогулки, настольные игры' },
  { key:'job', label:'Профессия', title:'Чем вы занимаетесь в повседневной жизни?', hint:'Профессия, учёба или основное занятие' },
  { key:'family', label:'Семейное положение', title:'Какое у вас семейное положение?',
    options:['Не в браке','В браке','В разводе','Вдова или вдовец','Предпочитаю не отвечать'] },
  { key:'ministry', label:'Служение', title:'В каком служении МБВ вы сейчас участвуете?', hint:'Можно написать «Пока не участвую»' },
  { key:'faith', label:'Путь в вере', title:'Что сейчас ближе всего описывает ваш путь в вере?',
    options:['Только знакомлюсь с христианской верой','Недавно пришёл или пришла к вере','Уже некоторое время живу христианской верой','Возвращаюсь к вере после перерыва','Предпочитаю не отвечать'] },
  { key:'church', label:'Опыт в другой церкви', title:'Был ли у вас опыт посещения другой церкви до знакомства с МБВ?',
    options:['МБВ — моя первая церковь','Раньше я посещал или посещала другую церковь','Я продолжаю посещать другую церковь и знакомлюсь с МБВ','Пока знакомлюсь с церковной жизнью','Предпочитаю не отвечать'] },
  { key:'note', label:'Пожелания', title:'Что ещё важно учесть при подборе группы?', open:'Что ещё нам важно знать об открытии вашей группы?',
    hint:'Напишите пожелания или вопрос для звонка' },
];
function validate(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const fields = Object.entries(input);
  if (fields.length > questions.length) return;
  const answers: {label: string; value: string}[] = [];
  for (const [key, values] of fields) {
    const q = questions.find(x => x.key === key);
    if (!q || !Array.isArray(values) || values.length < 1 || values.length > (q.many ? q.options!.length : 1)) return;
    if (values.some(x => typeof x !== 'string' || !x.trim() || x.length > 500 || x.includes('\0') || (q.options && !q.options.includes(x)))) return;
    if (new Set(values).size !== values.length) return;
    answers.push({ label: 'Анкета · ' + q.label, value: values.map(x => x.trim()).join(', ') });
  }
  return answers;
}

export function groupSurvey(db: Pool, pilot = process.env.GROUP_SURVEY_PILOT) {
  return async (token: string, intent: Intent, input: unknown, checkOnly: boolean, receipt?: Record<string,unknown>) => {
    const mail = token.startsWith('mail');
    const web = mail || token.startsWith('web');
    const key = mail ? token.slice(4) : web ? token.slice(3) : token;
    if (!validSurveyKey(key)) return 404;
    const hash = digest(key);
    try {
      return await eventTransaction(db, async client => {
        const verified = mail ? await emailOwner(client,pilot,hash,intent) : undefined;
        if (mail && !verified) return 410;
        const person = verified?.ref.startsWith('p');
        const found = verified ? {rows:[{user_id:Number(verified.ref.slice(1)),max_actor:null,phone_key:null}]} : await client.query(web
          ? `SELECT user_id,max_actor,phone_key FROM group_web_access
             WHERE token_hash=$1 AND intent=$2 AND expires_at>now() FOR UPDATE`
          : `SELECT q.user_id,q.max_actor,q.request_id FROM group_questionnaires q JOIN requests r
             ON q.request_id=r.id AND q.user_id=r.user_id AND q.intent=r.intake_intent
             WHERE q.token_hash=$1 AND q.intent=$2 AND q.expires_at>now() AND q.submitted_at IS NULL
             AND r.archived_at IS NULL AND r.status NOT IN ('Исполнена','Аннулирована') FOR UPDATE OF q,r`,
          [hash,intent]);
        const row = found.rows[0];
        if (!verified && (!row?.max_actor || !await surveyAllowed(client,row.max_actor,pilot) ||
            await canonicalEventUser(client,row.max_actor) !== row.user_id)) return 410;
        if (checkOnly) {
          if (receipt && web && !mail) {
            const {rows:[profile]} = await client.query(
              'SELECT full_name AS fio, address_raw AS address, age FROM users WHERE id=$1', [row.user_id]);
            if (profile) receipt.profile = { fio:profile.fio, age:profile.age,
              address:profile.address && hasStreet(profile.address) ? profile.address : null };
          }
          return 200;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return 400;
        const {fio,address,age,channel,email,agree,phone,consent,...fields} = input as Record<string,unknown>;
        function one(x: unknown) {
          return Array.isArray(x) && x.length===1 && typeof x[0]==='string' ? x[0].trim() : '';
        }
        const answers = validate(fields);
        const travel = new Map([['Пешком','walk'],['На общественном транспорте','transit'],['На машине','car']]).get(one(fields.transport));
        const via = one(channel);
        const contact = verified?.email ?? one(email);
        if (web && via !== (mail ? 'email' : 'max')) return 400;
        if (mail && (one(consent)!=='yes' || !normalizePhone(one(phone)) || one(email))) return 400;
        if (!answers || one(agree)!=='yes' || (via!=='email' && via!=='max') ||
            (via==='email' && !validPreferenceEmail(contact))) return 400;
        const schedule = [fields.days,fields.time].flat().filter(Boolean).join(', ') || null;
        const id = row.user_id;
        if (web) {
          if (one(fio).length > 150 || !/^[а-яёa-z]+(?:-[а-яёa-z]+)*(?: +[а-яёa-z]+(?:-[а-яёa-z]+)*)+$/iu.test(one(fio)) ||
              !hasStreet(one(address)) || !AGE_GROUPS.some(a=>a===one(age))) return 400;
          const campaign = await currentIntakeCampaign(client);
          const result = await new EventRegistrations(db).intake(verified ? {
            source:'manual',actor:'email:'+verified.staffId,intent,submissionKey:'mail:'+hash,expectedCampaign:campaign?.id ?? null,
            form:{phone:normalizePhone(one(phone))!,fio:one(fio),address:one(address),age:one(age)},
            verifiedOwner:verified.ref
          } : {
            source:'bot', userId:row.max_actor, intent, submissionKey:'web:'+hash, expectedCampaign:campaign?.id ?? null,
            draft:{consent:true,phone:row.phone_key,fio:one(fio),address:one(address),age:one(age)}
          },client);
          if (!result.request || result.id!==id) throw new EventError(409,'Проверьте привязку профиля.');
          if (verified) {
            await client.query('UPDATE group_email_access SET used_at=now() WHERE staff_id=$1 AND used_at IS NULL',[verified.staffId]);
            if (!person) await client.query('UPDATE users SET consent_at=coalesce(consent_at,now()) WHERE id=$1',[id]);
          } else await client.query('DELETE FROM group_web_access WHERE token_hash=$1',[hash]);
          await client.query(`INSERT INTO group_questionnaires(request_id,user_id,intent,token_hash,max_actor,person_id,email_verified_at,consent_at)
             VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN now() END,now())
             ON CONFLICT (request_id) DO UPDATE SET token_hash=excluded.token_hash, max_actor=excluded.max_actor,
               email_verified_at=excluded.email_verified_at,consent_at=now(),expires_at=excluded.expires_at,
               answers=NULL,submitted_at=NULL,fields=NULL,transport=NULL`,[result.request.id,person?null:id,intent,hash,row.max_actor,person?id:null,mail]);
          if (receipt && result.number) receipt.number=result.number;
        }
        const pref = person ? await saveMaterialEmail(client,'p'+id,contact) : await savePreference(client,id,via,contact);
        if (pref.emailDisabled) throw new EventError(409,'Вы ранее отказались от писем. Выберите MAX или обратитесь к координатору.');
        const family = one(fields.family);
        const table = person ? 'persons' : 'users';
        const timing = person ? 'schedule' : 'schedule_raw';
        await client.query(`UPDATE ${table} SET hobby=coalesce($2,hobby),profession=coalesce($3,profession),
          family_status=coalesce($4,family_status),${timing}=coalesce($5,${timing}),transport=coalesce($6,transport)
          WHERE id=$1 AND ($7::text IS NULL OR lower(btrim(full_name))=lower(btrim($7)))
          `,[id,one(fields.hobby)||null,one(fields.job)||null,
            family && family!=='Предпочитаю не отвечать' ? family : null,schedule,travel ?? null,web ? one(fio) : null]);
        if (!person && schedule && intent==='open') await client.query('SELECT sync_potential_group($1)',[id]);
        answers.push({label:'Анкета · Материалы',value:via==='max'?'MAX':'Электронная почта'});
        await client.query(`UPDATE group_questionnaires SET answers=$2,transport=$3,fields=$4,submitted_at=now()
          WHERE token_hash=$1`,[hash,JSON.stringify(answers),travel,JSON.stringify(fields)]);
        return 200;
      });
    } catch (e) {
      if (!(e instanceof EventError)) throw e;
      if (receipt) receipt.error=e.message;
      return e.status;
    }
  };
}
