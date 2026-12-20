import { questions } from './groupSurvey.js';

import { AGE_GROUPS, POLICY_URL } from '../core/texts.js';

export const registerPage = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Домашние группы МБВ</title><style>
body{background:#f1effa;color:#242139;font:17px/1.5 system-ui;margin:0;padding:6vh 15px}
main{max-width:500px;background:white;padding:28px;border-radius:18px;margin:auto;border-top:8px solid #6545b6}
b{font-size:14px;color:#6246a8}h1{line-height:1.1;margin:16px 0}
a{display:block;border-radius:12px;background:#6545b6;color:white;padding:16px 18px;margin-top:14px;text-decoration:none;font-weight:600}
a+a{background:#eee9fc;color:#5137a2}small{display:block;margin-top:24px;color:#615975}</style>
<main><b>МБВ · Регистрация</b><h1>Домашние группы</h1><p>Как вы хотите участвовать?</p>
<a href="https://max.ru/id7802061138_bot?start=webjoin">Подобрать группу →</a>
<a href="https://max.ru/id7802061138_bot?start=webopen">Открыть малую группу →</a>
<small>Сейчас регистрация доступна Катализаторам и организатору проверки. Подтвердите номер в MAX, затем заполните анкету на сайте. Получать материалы можно в MAX или по почте.</small></main></html>`;

export function surveyPage(open: boolean, preview = false) {
  const titles = ['Встречи', 'Немного о вас', 'Знакомство с церковью'];
  const sets = [questions.slice(0,5), questions.slice(5,8), questions.slice(8)];
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Домашние группы · МБВ</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f1effa;color:#242139;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:704px;margin:auto;padding:28px 16px 56px}header,section,footer,.result{background:white;border:1px solid #ded9ee;border-radius:16px;padding:26px 30px;margin:0 0 14px}
header{border-top:8px solid #6545b6} .brand{display:flex;align-items:center;gap:10px;color:#5b419f;font-weight:700;font-size:14px}
h1{font-size:clamp(26px,5vw,34px);letter-spacing:-.035em;line-height:1.17;margin:18px 0 12px}p{margin:8px 0;color:#545168}small{display:block;color:#69657e;font-size:14px}
.progress{display:flex;gap:6px;margin:22px 0 10px}.progress i{background:#ece8f7;height:6px;border-radius:8px;flex:1}.progress i.done{background:#7049c8}
h2{font-size:21px;letter-spacing:-.02em;margin:0 0 20px;color:#50358e}
fieldset{min-width:0;border:0;margin:0;padding:0}fieldset+fieldset{margin-top:23px;padding-top:0}legend{display:block;width:100%;padding:0;font-weight:600;margin-bottom:10px}
fieldset+fieldset legend{border-top:1px solid #efedf6;padding-top:22px}.options{display:flex;flex-wrap:wrap;gap:8px}
label{display:flex;gap:9px;align-items:center;cursor:pointer;border:1px solid #ddd9eb;padding:10px 13px;border-radius:12px;font-size:15px}
label:has(:checked){background:#f2edff;border-color:#805dce;color:#4c2e94}label:hover{border-color:#8867cc}
input{width:17px;height:17px;accent-color:#6441bb;margin:0;flex:none}.days input{position:absolute;opacity:0}
.days label{justify-content:center;min-width:45px}.days label:focus-within{outline:2px solid #573bb4}
textarea{font:inherit;display:block;width:100%;resize:vertical;min-height:60px;background:#fcfbff;border:1px solid #d7d2e7;padding:12px;border-radius:9px}
textarea:focus{outline:2px solid #6844bc}footer{display:flex;gap:10px;align-items:center;justify-content:space-between}
button,a{font:inherit;font-weight:600;color:#5a399d;cursor:pointer}button{border:0;border-radius:10px;padding:12px 20px;background:none}
.primary{background:#6441b5;color:white;margin-left:auto}button:disabled{opacity:.55;cursor:wait}
[hidden]{display:none!important}#error{color:#a12a47;margin:14px 0}.privacy{padding:4px 10px} .result{padding:36px 28px}
@media(max-width:520px){main{padding:12px 10px 36px}header,section,footer{padding:20px 17px}footer{padding:12px}button{padding:12px 14px}label{padding:10px 11px}}
.entry{display:block;margin:14px 0 5px;font-size:15px;font-weight:600}
.entry input,.entry select{display:block;width:100%;height:46px;font:inherit;font-weight:400;border:1px solid #ccc5df;border-radius:9px;padding:8px;background:white;margin-top:6px}
.entry[hidden]{display:none}
</style></head><body><main>
<header><div class="brand"><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="10" fill="#6545b6"/><path d="M6 15 16 7l10 8m-17-2v11h14V13m-7 11v-7" stroke="white" fill="none" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/></svg>МБВ · Домашние группы</div>
<h1>${open ? 'Открытие малой группы' : 'Пожелания к домашней группе'}</h1>
<p>${preview ? 'Это пример анкеты. Ответы никуда не отправляются.' : 'Откройте персональную ссылку из MAX.'}</p>
<small>Обязательные поля отмечены звёздочкой. Остальные можно пропустить.</small>
<div id="meter" hidden><div class="progress"><i></i><i></i><i></i></div><small id="stage" aria-live="polite"></small></div></header>
<div id="result" class="result" role="status">Проверяем ссылку…</div>
<form novalidate hidden autocomplete="off" method="post">
${sets.map((set,i) => `<section hidden><h2 tabindex="-1">${titles[i]}</h2>
${i===0 ? `<fieldset id="identity" disabled hidden><legend>Ваши данные</legend>
<small>Телефон и согласие на обработку данных подтверждены в MAX. <a href="${POLICY_URL}" target="_blank" rel="noopener">Политика обработки данных</a></small>
<label class="entry">ФИО *<input required name="fio" maxlength="150" autocomplete="name"></label>
<label class="entry">${open?'Улица, на которой будут встречи':'Ваша улица'} *<input required name="address" maxlength="200" placeholder="Например, Невский проспект"></label>
<label class="entry">Возраст *<select required name="age"><option value="">Выберите возраст</option>${AGE_GROUPS.map(a=>'<option>'+a+'</option>').join('')}</select></label></fieldset>` : ''}
${i===2 ? `<fieldset><legend>Куда присылать материалы? *</legend>
<div class="options"><label><input required type="radio" name="channel" value="max">MAX</label><label><input type="radio" name="channel" value="email">Электронная почта</label></div>
<label hidden class="entry">Электронная почта *<input type="email" disabled required name="email" maxlength="254"></label>
<label><input type="checkbox" required name="agree" value="yes">Согласен получать материалы МБВ выбранным способом *</label></fieldset>` : ''}${set.map(q => {
  const title = open && q.open || q.title;
  return `<fieldset><legend>${title}${q.key==='transport' ? ' *<small>'+q.hint+'</small>' : ''}${q.many ? '<small>Можно выбрать несколько вариантов</small>' : ''}</legend>${q.options
    ? `<div class="options ${q.key === 'days' ? 'days' : ''}">${q.options.map(v => `<label><input ${q.key==="transport"?"required":""} type="${q.many ? 'checkbox' : 'radio'}" name="${q.key}" value="${v}">${v}</label>`).join('')}</div>`
    : `<textarea name="${q.key}" rows="2" aria-label="${title}" maxlength="500" placeholder="${q.hint}"></textarea>`}</fieldset>`;
}).join('')}</section>`).join('')}
<p id="error" role="alert" hidden></p>
<footer><button type="button" id="back">Назад</button><button type="submit" class="primary">Далее</button></footer>
<small class="privacy">Ответы увидит команда домашних групп МБВ. В свободных ответах не указывайте телефон и данные других людей.</small></form>
<noscript>Для заполнения анкеты включите JavaScript.</noscript>
${preview ? '<script>const preview=true;' + surveyScript + '</script>' : '<script src="/group-form/app.js"></script>'}</main></body></html>`;
}

export const surveyScript = `
(() => {
  const demo = typeof preview !== 'undefined' && preview === true;
  if (demo) document.querySelector('header p').textContent = 'Тест без заявки. Ответы не сохраняются, уведомления не отправляются.';
  const key = location.hash.slice(1);
  const form = document.querySelector('form');
  const web = key.startsWith('web');
  const identity = document.querySelector('#identity');
  identity.disabled = identity.hidden = !web;
  const email = form.elements.email;
  const syncMail = () => email.disabled = email.parentElement.hidden = form.elements.channel.value !== 'email';
  form.addEventListener('change',syncMail);
  let response = {};
  const sections = Array.from(form.querySelectorAll('section'));
  const result = document.querySelector('#result');
  const meter = document.querySelector('#meter');
  const stage = document.querySelector('#stage');
  const error = document.querySelector('#error');
  const back = document.querySelector('#back');
  const button = document.querySelector('.primary');
  let page = 0;
  const show = index => {
    page = index;
    sections.forEach((s,i) => s.hidden = i !== index);
    meter.querySelectorAll('i').forEach((el,i) => el.classList.toggle('done', i <= index));
    stage.textContent = 'Шаг ' + (index+1) + ' из 3';
    result.hidden = true;
    form.hidden = meter.hidden = false;
    error.hidden = true;
    back.hidden = !index;
    button.textContent = index === 2 ? (demo ? 'Завершить просмотр' : 'Отправить ответы') : 'Далее';
    window.scrollTo(0,0);
  };
  const finish = msg => {
    form.hidden = meter.hidden = true;
    result.hidden = false;
    result.textContent = msg;
    window.scrollTo(0,0);
  };
  const closed = 'Ссылка уже использована или срок её действия истёк. Повторно подавать заявку не нужно.';
  const send = async data => {
    if (demo) return 200;
    if (location.protocol !== 'https:') return 410;
    if (!/^(web)?[a-f0-9]{64}$/.test(key)) return 410;
    const res = await fetch(location.pathname,{ method:'POST', credentials:'omit', referrerPolicy:'no-referrer',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({key, data}) });
    response = await res.json();
    if (res.ok && !data && !demo) document.querySelector('header p').textContent =
      web ? (location.pathname.endsWith('open') ? 'Хочу принимать группу у себя дома и вести встречи.' : 'После регистрации вам позвонит распределитель.') : 'Основная заявка уже принята.';
    return res.status;
  };
  back.onclick = () => show(page-1);
  form.querySelectorAll('fieldset').forEach(group => {
    const radios = group.querySelectorAll('input[type=radio]');
    if (!radios.length || radios[0].required) return;
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Снять выбор';
    clear.hidden = true;
    group.onchange = () => { clear.hidden = false; };
    clear.onclick = () => {
      radios.forEach(el => { el.checked = false; });
      clear.hidden = true;
      radios[0].focus();
    };
    group.append(clear);
  });
  form.onchange = e => {
    const field = e.target;
    if (field.type !== 'checkbox' || !field.checked) return;
    const exclusive = {days:'Любой день',members:'Без предпочтений'}[field.name];
    if (!exclusive) return;
    field.closest('fieldset').querySelectorAll('input').forEach(el=>{
      if (el !== field && (field.value === exclusive || el.value === exclusive)) el.checked=false;
    });
  };
  form.onsubmit = async e => {
    e.preventDefault();
    for (const el of sections[page].querySelectorAll('input,select,textarea')) if (!el.reportValidity()) return;
    if (page < 2) return show(page+1);
    const data = {};
    for (const [k,v] of new FormData(form)) if (v.trim()) (data[k] ??= []).push(v.trim());
    if (demo) return finish('Просмотр завершён. Ответы не отправлены.');
    if (!Object.keys(data).length) return finish('Анкета пропущена. Ваша заявка принята.');
    back.disabled = button.disabled = true;
    try {
      const status = await send(data);
      if(status === 200) { form.reset(); return finish((web ? 'Заявка принята. Вам позвонит ' + (location.pathname.endsWith('open')?'координатор.':'распределитель.') : 'Спасибо! Ответы добавлены к вашей заявке.') + (response.number ? ' Регистрация №' + response.number : '')); }
      if(status === 410) return finish(closed);
      if (status === 400 || status === 409) {
        if (web) show(0);
        error.textContent = response.error || 'Проверьте ФИО, название улицы, транспорт и способ связи.';
        error.hidden = false;
        error.scrollIntoView();
        return;
      }
      throw Error();
    } catch {
      error.textContent = 'Не удалось отправить ответы. Попробуйте ещё раз.';
      error.hidden = false;
    } finally { back.disabled = button.disabled = false; }
  };
  send(null).then(status => status === 200 ? show(0) : finish(status === 410 ? closed : 'Не удалось проверить ссылку. Обновите страницу.'))
    .catch(() => finish('Не удалось проверить ссылку. Обновите страницу.'));
})();`;
