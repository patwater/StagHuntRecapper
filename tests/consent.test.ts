import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consentText } from '../src/services/messenger';
import { sleep, startBot, until } from './helpers';

test('the consent message says where the words go', () => {
  const text = consentText(0);
  for (const part of ['Deepgram', 'Anthropic', 'save neither']) assert.ok(text.includes(part), part);
  assert.ok(text.length < 2_000);
});

test('a user who has not consented is never subscribed, late or not', async () => {
  const bot = await startBot();
  await bot.manager.record('guild', 'voice', 'fac');
  const { id } = bot.session();
  bot.voice.speak('silent-partner');
  bot.manager.consent(id, 'willing');
  bot.voice.speak('willing');
  bot.voice.speak('silent-partner');
  bot.voice.speak('late-joiner');
  bot.voice.speak('fac'); // the facilitator gets no exemption
  assert.deepEqual(bot.voice.subscribed, ['willing']);

  bot.manager.consent(id, 'late-joiner');
  assert.deepEqual(bot.voice.subscribed, ['willing', 'late-joiner']);
  await bot.manager.stop(bot.session());
  bot.stop();
});

test('withdrawing stops the stream at once and erases what was said', async () => {
  const bot = await startBot();
  await bot.manager.record('guild', 'voice', 'fac');
  const session = bot.session();
  bot.deepgram.onClose = ['regretted ending', 'kept words'];
  bot.manager.consent(session.id, 'a');
  bot.voice.speak('a');
  await until('a', () => bot.deepgram.sockets[0]?.audioBytes > 0);
  bot.manager.consent(session.id, 'b');
  bot.voice.speak('b');
  await until('b', () => bot.deepgram.sockets[1]?.audioBytes > 0);
  bot.deepgram.sockets[0].say('regretted start');
  await sleep(50);

  assert.equal(bot.manager.withdraw(session.id, 'a'), 1);
  assert.equal(bot.voice.receiver.subscriptions.get('a')?.destroyed, true);
  const heard = bot.deepgram.sockets[0].audioBytes;
  bot.voice.speak('a');
  await until('socket closed', () => bot.deepgram.sockets[0].closed);
  assert.equal(bot.deepgram.sockets[0].audioBytes, heard);
  assert.equal(bot.voice.subscribed.filter((u) => u === 'a').length, 1);

  await bot.manager.stop(session);
  assert.equal(session.transcript?.text, 'A: kept words');
  bot.stop();
});

test('someone can consent again right after withdrawing', async () => {
  const bot = await startBot();
  await bot.manager.record('guild', 'voice', 'fac');
  const session = bot.session();
  bot.deepgram.onClose = ['gone', 'second thoughts'];
  bot.manager.consent(session.id, 'a');
  bot.voice.speak('a');
  await until('first socket', () => bot.deepgram.sockets[0]?.audioBytes > 0);
  bot.manager.withdraw(session.id, 'a');
  bot.manager.consent(session.id, 'a');
  await until('resubscribed', () => bot.voice.subscribed.length === 2);
  await sleep(20);
  bot.voice.speak('a');
  await until('second socket', () => bot.deepgram.sockets[1]?.audioBytes > 0);
  await bot.manager.stop(session);
  assert.equal(session.transcript?.text, 'A: second thoughts');
  bot.stop();
});

test('consent for an old or unknown session does nothing', async () => {
  const bot = await startBot();
  const session = await bot.salon('hello');
  assert.equal(bot.manager.consent(session.id, 'x'), null);
  assert.equal(bot.manager.withdraw('nope', 'x'), null);
  bot.stop();
});
