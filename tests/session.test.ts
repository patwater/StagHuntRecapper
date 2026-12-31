import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureOutput, essayJson, sleep, startBot, until, watchFilesystem } from './helpers';

const MARKER = 'heliotrope walrus umbrella';

test('a full session writes no files and leaks the marker nowhere', async () => {
  const bot = await startBot();
  const fsWatch = watchFilesystem();
  const output = captureOutput();
  try {
    // Every failure path that touches text runs too, since errors are what leak.
    bot.anthropic.replies = [{ status: 400, error: 'invalid_request_error' }];
    const session = await bot.salon(`I think ${MARKER} matters`, 'I disagree');
    assert.match(bot.discord.dms('fac'), /draft failed/);

    await bot.manager.revise(session, `less about ${MARKER}`);
    assert.match(bot.discord.dms('fac'), /Why Committees Never Catch the Stag/);

    // A send that fails with the essay attached to the error.
    bot.anthropic.replies = [{}, { text: essayJson({ body: `${MARKER} in an essay` }) }];
    bot.discord.failSends = 1;
    await bot.manager.revise(session, 'again');
    assert.match(output.text(), /session\.draft_failed code=delivery_50007/);

    await bot.manager.revise(session, null);
    bot.manager.approve(session);

    // The marker did reach the model, so its absence elsewhere means something.
    assert.ok(JSON.stringify(bot.anthropic.drafts()[0]).includes(MARKER));
  } finally {
    output.restore();
    bot.stop();
  }
  assert.deepEqual(fsWatch.finish(), []);
  assert.ok(output.text().includes('session.closed'), 'logging was captured');
  assert.ok(!output.text().includes('walrus'), 'marker in a log line');
  assert.ok(!bot.discord.everything.some((m) => m.content.includes('walrus')), 'marker in a message');
  assert.ok(!/Hares|Committees/.test(output.text() + bot.discord.channels()), 'essay outside the DM');
});

test('the filesystem watch catches a write', async () => {
  const fs = require('fs');
  const watch = watchFilesystem();
  const file = require('path').join(require('os').tmpdir(), 'leak');
  fs.writeFileSync(file, 'x');
  const seen = watch.finish();
  assert.ok(seen.some((s) => s.startsWith('fs.writeFileSync')) && seen.some((s) => s.startsWith('changed:')));
});

test('approve wipes the transcript and leaves the essay in the DM', async () => {
  const bot = await startBot();
  const session = await bot.salon('hello');
  assert.ok(session.transcript?.text.includes('hello'));
  bot.manager.approve(session);
  assertWiped(session);
  assert.equal(bot.session(), undefined);
  assert.match(bot.discord.remaining('fac'), /Hares are easy/);
  bot.stop();
});

test('discard wipes the transcript and deletes the draft', async () => {
  const bot = await startBot();
  const session = await bot.salon('hello');
  await bot.manager.discard(session);
  assertWiped(session);
  assert.doesNotMatch(bot.discord.remaining('fac'), /Hares are easy/);
  bot.stop();
});

test('the timeout wipes the transcript, deletes the draft and says so', async () => {
  const bot = await startBot({ reviewMs: 700 });
  const session = await bot.salon('hello');
  assert.match(bot.discord.dms('fac'), new RegExp(`<t:${Math.floor(session.deadline / 1000)}:R>`));
  await until('expiry', () => /Time ran out/.test(bot.discord.dms('fac')));
  assertWiped(session);
  assert.doesNotMatch(bot.discord.remaining('fac'), /Hares are easy/);
  bot.stop();
});

test('the timeout also cancels a draft in progress', async () => {
  const bot = await startBot({ reviewMs: 250 });
  bot.anthropic.replies = [{ delayMs: 600 }];
  const session = await bot.salon('hello');
  assertWiped(session);
  await sleep(500);
  assert.doesNotMatch(bot.discord.dms('fac'), /Hares are easy/);
  bot.stop();
});

test('a failed synthesis keeps the transcript for retry until the timeout', async () => {
  const bot = await startBot({ reviewMs: 700 });
  bot.anthropic.replies = [{ status: 500 }];
  const session = await bot.salon('hello');
  assert.ok(session.transcript?.text.includes('hello'));
  assert.throws(() => bot.manager.approve(session), /no finished draft/);

  await sleep(400);
  bot.anthropic.replies = [{ stop: 'max_tokens' }];
  await bot.manager.revise(session, null); // also restarts the clock
  assert.ok(session.transcript?.text.includes('hello'));
  await sleep(400);
  assert.ok(session.transcript, 'the clock restarted');
  await until('expiry', () => session.over);
  assertWiped(session);
  bot.stop();
});

test('a failed check of the draft never sends the unchecked draft', async () => {
  const bot = await startBot();
  bot.anthropic.replies = [{ text: essayJson({ body: 'UNCHECKED' }) }, { status: 500 }];
  await bot.salon('hello');
  assert.doesNotMatch(bot.discord.dms('fac'), /UNCHECKED/);
  assert.match(bot.discord.dms('fac'), /draft failed/);
  bot.stop();
});

test('revise resends the transcript with every note and replaces the old draft', async () => {
  const bot = await startBot();
  const session = await bot.salon('hello');
  await bot.manager.revise(session, 'first note');
  bot.anthropic.replies = [{}, { text: essayJson({ title: 'Second Title' }) }];
  await bot.manager.revise(session, 'second note');
  const prompt = bot.anthropic.drafts().at(-2).messages[0].content;
  for (const part of ['hello', 'first note', 'second note']) assert.ok(prompt.includes(part));
  assert.match(bot.discord.remaining('fac'), /Second Title/);
  assert.doesNotMatch(bot.discord.remaining('fac'), /Why Committees/);
  bot.stop();
});

test('only the facilitator can reach a session', async () => {
  const bot = await startBot();
  await bot.salon('hello');
  assert.equal(bot.manager.byFacilitator('user-0'), undefined);
  bot.stop();
});

test('recording does not start when the facilitator cannot get DMs', async () => {
  const bot = await startBot();
  bot.discord.dmsClosed = true;
  await assert.rejects(bot.manager.record('guild', 'voice', 'fac'), /could not send you a DM/);
  assert.equal(bot.session(), undefined);
  assert.equal(bot.discord.everything.length, 0);
  bot.stop();
});

test('two starts at once: only one wins', async () => {
  const bot = await startBot();
  const results = await Promise.allSettled([
    bot.manager.record('guild', 'voice', 'fac'), bot.manager.record('guild', 'other', 'fac2')]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  bot.stop();
});

test('discard while listening stops at once and drafts nothing', async () => {
  const bot = await startBot();
  await bot.manager.record('guild', 'voice', 'fac');
  const session = bot.session();
  bot.manager.consent(session.id, 'u');
  bot.voice.speak('u');
  await until('socket', () => bot.deepgram.sockets.length === 1);
  await bot.manager.discard(session);
  assertWiped(session);
  await until('socket closed', () => bot.deepgram.sockets[0].closed);
  assert.equal(bot.voice.state.status, 'destroyed');
  assert.equal(bot.anthropic.requests.length, 0);
  bot.stop();
});

test('silence ends the session and still drafts', async () => {
  const bot = await startBot({ silenceTimeoutMs: 150 });
  bot.deepgram.onClose = ['hello'];
  await bot.manager.record('guild', 'voice', 'fac');
  bot.manager.consent(bot.session().id, 'u');
  bot.voice.speak('u');
  await until('draft', () => /Hares are easy/.test(bot.discord.dms('fac')));
  bot.stop();
});

function assertWiped(session: any): void {
  for (const key of ['transcript', 'essay', 'live', 'worker']) assert.equal(session[key], null, key);
  assert.deepEqual(session.notes, []);
  assert.equal(session.over, true);
}
