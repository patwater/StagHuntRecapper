import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { ChannelType } from 'discord.js';
import { commands } from '../src/commands';
import { handleInteraction, handleVoiceState } from '../src/interactions';
import { captureOutput, startBot, until } from './helpers';

type Bot = Awaited<ReturnType<typeof startBot>>;

/** A minimal interaction that records what the user is shown. */
function fake(bot: Bot, over: Record<string, any>) {
  const shown: string[] = [];
  const show = (m: any) => { shown.push(typeof m === 'string' ? m : m.content); };
  const i: any = {
    isButton: () => 'customId' in over,
    isChatInputCommand: () => 'commandName' in over,
    inCachedGuild: () => i.guildId !== null,
    guildId: 'guild', channelId: 'voice',
    user: { id: over.userId },
    member: { voice: { channelId: 'voice' } },
    memberPermissions: { has: () => over.admin ?? false },
    options: { getChannel: () => ({ id: 'voice', guildId: 'guild', type: ChannelType.GuildVoice }), getString: () => over.notes ?? null },
    deferred: false, replied: false,
    reply: async (m: any) => { i.replied = true; show(m); },
    deferReply: async () => { i.deferred = true; },
    editReply: async (m: any) => show(m),
    followUp: async (m: any) => show(m),
    update: async (m: any) => { i.replied = true; show(m); },
    ...over,
  };
  return { run: async () => { await handleInteraction(i, bot.manager); return shown.join('\n'); } };
}

test('a whole salon through the real commands and buttons', async () => {
  const bot = await startBot();
  bot.deepgram.onClose = ['hello'];
  const command = (commandName: string, userId: string, over = {}) => fake(bot, { commandName, userId, ...over }).run();
  const button = (kind: string, userId: string, over = {}) => fake(bot, { customId: `${kind}:${bot.session()?.id}`, userId, ...over }).run();

  assert.match(await command('record', 'fac'), /Manage Server/);
  assert.match(await command('record', 'fac', { admin: true }), /asked for consent/);
  assert.match(bot.discord.channels(), /may I listen/);

  assert.match(await button('consent', 'outsider', { member: { voice: { channelId: null } } }), /Join the voice channel/);
  assert.match(await button('consent', 'guest'), /\*\*1\*\* person has consented/);
  bot.voice.speak('outsider');
  bot.voice.speak('guest');
  assert.deepEqual(bot.voice.subscribed, ['guest']);
  await until('audio', () => bot.deepgram.sockets[0]?.audioBytes > 0);

  assert.match(await command('status', 'guest'), /1 consenting/);
  assert.match(await command('stop', 'guest'), /Only the facilitator/);
  assert.match(await command('stop', 'fac'), /stopped listening/);
  await until('draft', () => bot.session()?.state === 'review');

  for (const name of ['revise', 'approve', 'discard']) assert.match(await command(name, 'guest', { admin: true }), /no open session/);
  assert.match(await command('revise', 'fac', { notes: 'shorter', guildId: null }), /Rewriting/);
  await until('second draft', () => bot.session()?.state === 'review');
  assert.match(await command('approve', 'fac', { guildId: null }), /Approved/);
  assert.match(await command('approve', 'fac'), /no open session/);
  bot.stop();
});

test('an unexpected error shows and logs only a code', async () => {
  const bot = await startBot();
  const output = captureOutput();
  const shown = await fake(bot, {
    commandName: 'status', userId: 'x',
    reply: async () => { throw Object.assign(new Error('mandrake'), { code: 10062, requestBody: 'mandrake' }); },
  }).run();
  output.restore();
  assert.match(output.text(), /interaction\.failed code=10062/);
  assert.doesNotMatch(output.text() + shown, /mandrake/);
  bot.stop();
});

test('the salon ends when everyone leaves or the bot is moved, not on a mute', async () => {
  const state = (id: string, channelId: string | null, others: any[]) => ({
    id, channelId, client: { user: { id: 'bot' } },
    guild: { id: 'guild', voiceStates: { cache: others } },
  }) as any;
  const person = { id: 'p', channelId: 'voice', member: { user: { bot: false } } };
  const self = { id: 'bot', channelId: 'voice', member: { user: { bot: true } } };

  for (const [after, ends] of [
    [state('p', 'voice', [person, self]), false],
    [state('p', null, [self]), true],
    [state('bot', 'elsewhere', [person]), true],
  ] as const) {
    const bot = await startBot();
    await bot.manager.record('guild', 'voice', 'fac');
    handleVoiceState(after, bot.manager);
    assert.equal(bot.session().state !== 'listening', ends);
    bot.stop();
  }
});

test('the commands are valid and none of the old ones remain', () => {
  assert.deepEqual(commands.map((c) => c.data.toJSON().name), ['record', 'stop', 'status', 'revise', 'approve', 'discard']);
});

test('src has no file writes, and only the logger uses the console', () => {
  const grep = (pattern: string) => {
    try { return execFileSync('grep', ['-rnE', pattern, path.join(__dirname, '../src')], { encoding: 'utf8' }); } catch { return ''; }
  };
  assert.equal(grep('createWriteStream|writeFile|appendFile'), '');
  assert.ok(grep('console\\.').split('\n').filter(Boolean).every((l) => l.includes('src/log.ts')));
});
