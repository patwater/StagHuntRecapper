import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDeepgramUrl, DEEPGRAM_HOSTS } from '../src/services/deepgram-url';
import { LiveTranscriptionService } from '../src/services/live-transcription-service';
import { FakeDeepgram, sleep, until } from './helpers';

const pcm = Buffer.alloc(3_840);

async function setup(onTrouble?: () => void) {
  const deepgram = await FakeDeepgram.start();
  const live = new LiveTranscriptionService({ apiKey: 'k', host: 'api.us.deepgram.com', connect: deepgram.connect, onTrouble });
  return { deepgram, live };
}

test('every Deepgram URL opts out of model improvement', async () => {
  for (const host of DEEPGRAM_HOSTS) {
    const url = new URL(buildDeepgramUrl(host));
    assert.equal(url.host, host);
    assert.deepEqual(url.searchParams.getAll('mip_opt_out'), ['true']);
  }
  const { deepgram, live } = await setup();
  live.sendAudio('a', pcm);
  await until('socket', () => deepgram.sockets.length === 1);
  assert.match(deepgram.sockets[0].url, /mip_opt_out=true/);
  live.dispose();
  deepgram.stop();
});

test('finish waits for sockets already closed for silence', async () => {
  const { deepgram, live } = await setup();
  deepgram.closeDelayMs = 300;
  deepgram.onClose = ['owed words', 'later words'];
  live.sendAudio('a', pcm);
  await until('first', () => deepgram.sockets[0]?.audioBytes > 0);
  live.endAudio('a');
  await until('CloseStream', () => deepgram.sockets[0].control.includes('CloseStream'));
  live.sendAudio('a', pcm); // speaks again while the old socket still owes results
  await until('second', () => deepgram.sockets[1]?.audioBytes > 0);

  const result = await live.finish();
  assert.equal(result.text, 'A: owed words later words');
  assert.equal(result.speakers, 1);
  assert.equal(result.gaps, 0);
  assert.ok(deepgram.sockets.every((s) => s.control.filter((c) => c === 'CloseStream').length === 1));
  deepgram.stop();
});

test('finish waits for a socket that is still connecting', async () => {
  const { deepgram, live } = await setup();
  deepgram.onClose = ['quick word'];
  live.sendAudio('a', pcm);
  assert.equal((await live.finish()).text, 'A: quick word');
  assert.equal(deepgram.sockets[0].audioBytes, pcm.length);
  deepgram.stop();
});

test('finish gives up after its timeout and reports a gap', async () => {
  const { deepgram, live } = await setup();
  deepgram.ignoreClose = true;
  live.sendAudio('a', pcm);
  await until('socket', () => deepgram.sockets[0]?.audioBytes > 0);
  const started = Date.now();
  const result = await live.finish(200);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(result.gaps, 1);
  deepgram.stop();
});

test('a refused connection is retried without losing audio, and reported once', async () => {
  let trouble = 0;
  const { deepgram, live } = await setup(() => { trouble++; });
  deepgram.rejectNext = 1;
  deepgram.onClose = ['got through'];
  live.sendAudio('a', pcm);
  live.sendAudio('a', pcm);
  await until('reconnect', () => deepgram.sockets[0]?.audioBytes === 2 * pcm.length);
  assert.equal((await live.finish()).text, 'A: got through');
  assert.equal(trouble, 1);
  deepgram.stop();
});

test('a dropped socket is replaced and counted as a gap', async () => {
  const { deepgram, live } = await setup();
  deepgram.onClose = ['lost', 'recovered'];
  live.sendAudio('a', pcm);
  await until('first', () => deepgram.sockets[0]?.audioBytes > 0);
  deepgram.sockets[0].drop();
  await sleep(50);
  live.sendAudio('a', pcm);
  await until('second', () => deepgram.sockets[1]?.audioBytes > 0);
  const result = await live.finish();
  assert.equal(result.text, 'A: recovered');
  assert.equal(result.gaps, 1);
  deepgram.stop();
});

test('a pause asks Deepgram to finalize, and lines follow speaking order', async () => {
  const { deepgram, live } = await setup();
  live.sendAudio('first', pcm);
  await until('first', () => deepgram.sockets[0]?.audioBytes > 0);
  await sleep(300);
  live.sendAudio('second', pcm);
  await until('second', () => deepgram.sockets[1]?.audioBytes > 0);
  // Results arrive in the opposite order.
  deepgram.sockets[1].say('reply');
  await sleep(50);
  deepgram.sockets[0].say('question');
  await until('finalize', () => deepgram.sockets[0].control.includes('Finalize'));
  const { text } = await live.finish();
  assert.match(text, /^[AB]: question\n[AB]: reply$/);
  deepgram.stop();
});

test('labels are assigned in random order and no user id survives', async () => {
  const firsts = new Set<string>();
  for (let i = 0; i < 40 && firsts.size < 2; i++) {
    const { deepgram, live } = await setup();
    deepgram.onClose = ['one', 'two'];
    live.sendAudio('alice-id', pcm);
    await until('a', () => deepgram.sockets[0]?.audioBytes > 0);
    live.sendAudio('bob-id', pcm);
    await until('b', () => deepgram.sockets[1]?.audioBytes > 0);
    const { text } = await live.finish();
    firsts.add(/^(\w): one$/m.exec(text)![1]);
    assert.doesNotMatch(text, /-id/);
    assert.equal((live as any).channels.size, 0);
    assert.equal((live as any).segments.length, 0);
    deepgram.stop();
  }
  assert.deepEqual([...firsts].sort(), ['A', 'B']);
});
