import { readFileSync } from 'fs';
import path from 'path';
import { config } from 'dotenv';
import { DEEPGRAM_HOSTS } from './services/deepgram-url';

config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const env = (name: string): string => (process.env[name] ?? '').trim();

export const Config = {
  DISCORD_TOKEN: env('DISCORD_TOKEN'),
  DISCORD_CLIENT_ID: env('DISCORD_CLIENT_ID'),
  DEEPGRAM_API_KEY: env('DEEPGRAM_API_KEY'),
  DEEPGRAM_HOST: env('DEEPGRAM_HOST') || 'api.us.deepgram.com',
  ANTHROPIC_API_KEY: env('ANTHROPIC_API_KEY'),
  ANTHROPIC_MODEL: env('ANTHROPIC_MODEL') || 'claude-opus-5-6',
  // People who may use /record without the Manage Server permission.
  RECORD_ALLOWED_USER_IDS: env('RECORD_ALLOWED_USER_IDS').split(',').map((id) => id.trim()).filter(Boolean),
  // Minutes without consented speech before the bot leaves and drafts. 0 disables.
  SILENCE_TIMEOUT_MINUTES: Number(env('SILENCE_TIMEOUT_MINUTES') || '20'),
  // Optional private style guide, read once at startup and appended to the prompt.
  PRIVATE_STYLE_GUIDE: env('PRIVATE_STYLE_GUIDE'),
  // Who to DM if a startup check fails.
  ALERT_DISCORD_USER_ID: env('ALERT_DISCORD_USER_ID'),
};

export function validateConfig(names: (keyof typeof Config)[]): void {
  const missing = names.filter((name) => !Config[name]);
  if (missing.length > 0) throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  if (!(DEEPGRAM_HOSTS as readonly string[]).includes(Config.DEEPGRAM_HOST)) {
    throw new Error(`DEEPGRAM_HOST must be one of: ${DEEPGRAM_HOSTS.join(', ')}`);
  }
  if (!(Config.SILENCE_TIMEOUT_MINUTES >= 0)) throw new Error('SILENCE_TIMEOUT_MINUTES must be a number');
}

export function loadSystemPrompt(): string {
  const prompt = readFileSync(path.join(__dirname, '..', 'prompts', 'stag-hunt.md'), 'utf8');
  if (!Config.PRIVATE_STYLE_GUIDE) return prompt;
  const guide = readFileSync(Config.PRIVATE_STYLE_GUIDE, 'utf8');
  return `${prompt}\n\n# House style guide\n\nUse this for voice. Wherever it conflicts with the rules above, the rules above win.\n\n${guide}`;
}
