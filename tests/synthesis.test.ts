import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorCode, log } from '../src/log';
import { chunk } from '../src/services/messenger';
import { AnthropicSynthesizer, SynthesisError } from '../src/services/synthesis-service';
import { captureOutput, essayJson, FakeAnthropic } from './helpers';

async function setup() {
  const api = await FakeAnthropic.start();
  return { api, synth: new AnthropicSynthesizer({ apiKey: 'k', model: 'test-model', systemPrompt: 'PROMPT', baseURL: api.baseURL }) };
}
const failsWith = (code: string) => (err: unknown) => err instanceof SynthesisError && err.code === code;

test('a second call checks the draft against the whole transcript', async () => {
  const { api, synth } = await setup();
  api.replies = [{ text: essayJson({ body: 'FIRST' }) }, { text: essayJson({ body: 'CHECKED' }) }];
  const essay = await synth.synthesize({ transcript: 'A: raw words' });
  assert.equal(essay.body, 'CHECKED');
  const [draft, review] = api.drafts();
  assert.equal(draft.system, 'PROMPT');
  assert.ok(review.messages[0].content.includes('A: raw words') && review.messages[0].content.includes('FIRST'));
  api.stop();
});

test('a long transcript is sent whole', async () => {
  const { api, synth } = await setup();
  const transcript = `START ${'word '.repeat(400_000)}END`;
  await synth.synthesize({ transcript });
  assert.ok(api.drafts().every((d) => d.messages[0].content.includes(transcript)));
  api.stop();
});

test('too long for one request is a distinct, loud failure', async () => {
  const { api, synth } = await setup();
  api.inputTokens = 1_200_000;
  api.replies = [{ status: 400, error: 'invalid_request_error' }];
  await assert.rejects(synth.synthesize({ transcript: 'x' }), failsWith('too_long'));
  api.replies = [{ status: 413, error: 'request_too_large' }];
  await assert.rejects(synth.synthesize({ transcript: 'x' }), failsWith('too_long'));
  api.replies = [{ stop: 'model_context_window_exceeded' }];
  await assert.rejects(synth.synthesize({ transcript: 'x' }), failsWith('stopped_model_context_window_exceeded'));
  api.stop();
});

test('cut-off, refused and malformed output are failures', async () => {
  const { api, synth } = await setup();
  for (const stop of ['max_tokens', 'refusal', 'schema_enforcement_failed']) {
    api.replies = [{ stop }];
    await assert.rejects(synth.synthesize({ transcript: 'x' }), failsWith(`stopped_${stop}`));
  }
  api.replies = [{ text: '{"title": "broken' }];
  await assert.rejects(synth.synthesize({ transcript: 'x' }), failsWith('invalid_output'));
  api.stop();
});

test('no em dash survives', async () => {
  const { api, synth } = await setup();
  const text = essayJson({ title: 'Stags \u2014 and hares', body: '*Quote*\n\u2014 Rousseau\n\nOne thing\u2014then another.' });
  api.replies = [{}, { text }];
  const essay = await synth.synthesize({ transcript: 'x' });
  assert.equal(essay.title, 'Stags, and hares');
  assert.equal(essay.body, '*Quote*\nRousseau\n\nOne thing, then another.');
  api.stop();
});

test('ANTHROPIC_LOG=debug cannot turn on SDK logging', async () => {
  process.env.ANTHROPIC_LOG = 'debug';
  const { api, synth } = await setup();
  const output = captureOutput();
  await synth.synthesize({ transcript: 'zanzibar' });
  output.restore();
  delete process.env.ANTHROPIC_LOG;
  assert.ok(!output.text().includes('zanzibar') && !output.text().includes('PROMPT'));
  api.stop();
});

test('the logger redacts free text and errors shrink to codes', () => {
  const output = captureOutput();
  log('test.event', { bad: 'someone said this', good: 'ECONNRESET', n: 3 });
  output.restore();
  assert.match(output.text(), /test\.event bad=redacted good=ECONNRESET n=3/);
  const err = Object.assign(new Error('secret words'), { code: 50007, requestBody: 'secret words' });
  assert.equal(errorCode(err), '50007');
  assert.equal(errorCode(new Error('secret words')), 'Error');
  assert.equal(errorCode('secret words'), 'unknown');
});

test('chunks fit Discord and lose no words', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${'word '.repeat(60)}`.trim()).join('\n\n') + ` ${'x'.repeat(5_000)}`;
  const chunks = chunk(text);
  assert.ok(chunks.every((c) => c.length <= 1_900));
  assert.equal(chunks.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
});
