import { expect, test } from 'vitest';
import { publishMenu } from '../src/maxMenuCommand.js';

test('публикуем только команду в нужном профиле, сохраняем другие, повтор без изменений', async () => {
  const calls: string[] = [];
  const profile = { username: 'id7802061138_bot', commands: [{ name: 'help', description: 'Справка' }] };
  const mock: typeof fetch = async (url, init) => {
    calls.push(init?.method + ' ' + new URL(String(url)).pathname);
    if (init?.body) profile.commands = JSON.parse(String(init.body)).commands;
    return Response.json(profile);
  };
  await publishMenu('fake', mock);
  await publishMenu('fake', mock);
  expect(calls).toEqual(['GET /me','PATCH /me/commands','GET /me','GET /me','GET /me']);
  expect(profile.commands).toEqual([{ name: 'menu', description: 'Главное меню' }, { name: 'help', description: 'Справка' }]);
  profile.username = 'another_bot';
  await expect(publishMenu('fake', mock)).rejects.toThrow('Не совпал');
  expect(calls.filter(c=>c.startsWith('PATCH'))).toHaveLength(1);
});
