import { pathToFileURL } from 'node:url';

const name = 'menu';
const description = 'Главное меню';
type Command = { name: string; description?: string | null };
type Info = { username?: string; description?: string | null; commands?: Command[] | null };

// Разовая публикация по явному запуску. При перезапуске бота профиль не меняется.
export async function publishMenu(token: string, send = fetch) {
  if (!token) throw Error('Не настроен токен MAX');
  let origin = 'https://platform-api2.max.ru';
  async function api(commands?: Command[]): Promise<Info> {
    const res = await send(origin + (commands ? '/me/commands' : '/me'), {
      method: commands ? 'PATCH' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: commands ? JSON.stringify({ commands }) : undefined,
    });
    if (!res.ok) throw Error('MAX HTTP ' + res.status);
    return await res.json() as Info;
  }
  const read = async () => {
    const info = await api();
    if (info.username?.replace(/^@/, '').toLowerCase() !== 'id7802061138_bot') throw Error('Не совпал профиль MAX');
    if (info.commands != null && !Array.isArray(info.commands)) throw Error('Неизвестный формат команд');
    return info;
  };
  let before: Info;
  try {
    before = await read();
  } catch (err) {
    if (!(err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError'))) throw err;
    // Резервный официальный адрес действующего адаптера. Проверка TLS обязательна на обоих.
    origin = 'https://platform-api.max.ru';
    before = await read();
  }
  const existing = before.commands ?? [];
  const wanted = [{ name, description }, ...existing.filter(c => c.name !== name)];
  const matches = (list: Command[]) => list.length === wanted.length && wanted.every(c =>
    list.some(x => x.name === c.name && (x.description ?? '') === (c.description ?? '')));
  if (wanted.length > 32) throw Error('Нет места для команды, состав сохранён');
  if (!matches(existing)) await api(wanted);
  const after = await read();
  if (!matches(after.commands ?? [])) throw Error('Повторное чтение не подтвердило список команд');
  return { hint: after.description?.includes('Чтобы открыть меню, напишите любое слово') ?? false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.MAX_REGISTRATION_MENU !== 'all' || process.env.MAX_REGISTRATION_MENU_SUBMISSIONS !== 'true') {
    throw Error('Сначала откройте приём заявок');
  }
  try {
    const { hint } = await publishMenu(process.env.BOT_TOKEN_MAX ?? '');
    console.log('MAX подтвердил /menu — Главное меню. Подсказка в описании: ' + (hint ? 'есть' : 'не найдена'));
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    console.error(/^(MAX HTTP [0-9]+|Не совпал профиль MAX|Повторное чтение не подтвердило список команд|Нет места для команды, состав сохранён)$/.test(msg)
      ? msg : 'Ошибка связи или формата ответа MAX');
    process.exitCode = 1;
  }
}
