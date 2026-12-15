import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';

type Intent = 'join' | 'open';
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
export const validSurveyKey = (key: string) => /^[a-f0-9]{64}$/.test(key);

export async function createSurveyLink(db: Pool, origin: string | undefined, id: number, intent: Intent) {
  if (!origin) return;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return;
  const key = randomBytes(32).toString('hex');
  const result = await db.query(
    `INSERT INTO group_questionnaires (request_id,user_id,intent,token_hash)
     SELECT id,user_id,$2,$3 FROM requests WHERE id=$1 AND user_id IS NOT NULL
     AND intake_intent=$2 AND archived_at IS NULL AND status NOT IN ('Исполнена','Аннулирована')
     ON CONFLICT (request_id) DO NOTHING`, [id,intent,digest(key)]);
  if (!result.rowCount) return;
  return url.origin + '/group-form/' + intent + '#' + key;
}

type Question = {
  key: string; label: string; title: string; open?: string;
  options?: string[]; many?: boolean; hint?: string;
};
export const questions: Question[] = [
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
  if (!fields.length || fields.length > questions.length) return;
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

export function groupSurvey(db: Pool) {
  return async (key: string, intent: Intent, input: unknown, checkOnly: boolean) => {
    if (!validSurveyKey(key)) return 404;
    const where = `q.token_hash=$1 AND q.intent=$2 AND q.request_id=r.id AND q.user_id=r.user_id
      AND q.intent=r.intake_intent AND r.archived_at IS NULL AND r.status NOT IN ('Исполнена','Аннулирована')
      AND q.expires_at > now() AND q.submitted_at IS NULL`;
    const params = [digest(key),intent];
    if (checkOnly) return (await db.query('SELECT 1 FROM group_questionnaires q, requests r WHERE ' + where, params)).rowCount ? 200 : 410;
    const answers = validate(input);
    if (!answers) return 400;
    const result = await db.query(
      'UPDATE group_questionnaires q SET answers=$3::jsonb, submitted_at=now() FROM requests r WHERE ' + where,
      [...params, JSON.stringify(answers)]);
    return result.rowCount ? 200 : 410;
  };
}
