import Anthropic from '@anthropic-ai/sdk';
import { Config } from '../config';
import { errorCode, log } from '../log';
import type { Messenger } from './messenger';

/** Check both API keys at startup, so a dead one does not surface mid-salon. */
export async function runStartupChecks(messenger: Messenger): Promise<void> {
  const [deepgram, anthropic] = await Promise.all([checkDeepgram(), checkAnthropic()]);
  log('startup.checks', { deepgram, anthropic });
  const failed = [
    deepgram !== 'ok' && `Deepgram: \`${deepgram}\``,
    anthropic !== 'ok' && `Anthropic: \`${anthropic}\``,
  ].filter(Boolean);
  if (failed.length > 0 && Config.ALERT_DISCORD_USER_ID) {
    await messenger.notify(Config.ALERT_DISCORD_USER_ID, `🚨 Stag Hunt Recorder startup check failed. ${failed.join(', ')}`);
  }
}

async function checkDeepgram(): Promise<string> {
  try {
    // Keys are shared by every region, and this request carries no salon content.
    const res = await fetch('https://api.deepgram.com/v1/projects', {
      headers: { Authorization: `Token ${Config.DEEPGRAM_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    // A key limited to transcription may be refused here (403) and still work.
    return res.ok || res.status === 403 ? 'ok' : String(res.status);
  } catch (err) {
    return errorCode(err);
  }
}

async function checkAnthropic(): Promise<string> {
  try {
    const client = new Anthropic({ apiKey: Config.ANTHROPIC_API_KEY, baseURL: 'https://api.anthropic.com', logLevel: 'off' });
    await client.models.retrieve(Config.ANTHROPIC_MODEL, undefined, { timeout: 10_000, maxRetries: 1 });
    return 'ok';
  } catch (err) {
    return errorCode(err);
  }
}
