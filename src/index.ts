import { Client, Events, GatewayIntentBits } from 'discord.js';
import { Config, loadSystemPrompt, validateConfig } from './config';
import { handleInteraction, handleVoiceState } from './interactions';
import { errorCode, log } from './log';
import { runStartupChecks } from './services/health-check';
import { LiveTranscriptionService } from './services/live-transcription-service';
import { DiscordMessenger } from './services/messenger';
import { SessionManager } from './services/session-manager';
import { AnthropicSynthesizer } from './services/synthesis-service';
import { VoiceWorker } from './workers/voice-worker';

// Node prints whole errors by default, and an error can carry message text.
// Log the code only, and stay up: exiting would lose a session held in memory.
process.on('unhandledRejection', (err) => log('process.unhandled_rejection', { code: errorCode(err) }));
process.on('uncaughtException', (err) => log('process.uncaught_exception', { code: errorCode(err) }));

function createManager(client: Client, messenger: DiscordMessenger): SessionManager {
  return new SessionManager({
    messenger,
    synthesizer: new AnthropicSynthesizer({
      apiKey: Config.ANTHROPIC_API_KEY,
      model: Config.ANTHROPIC_MODEL,
      systemPrompt: loadSystemPrompt(),
    }),
    createLive: (onTrouble) => new LiveTranscriptionService({
      apiKey: Config.DEEPGRAM_API_KEY, host: Config.DEEPGRAM_HOST, onTrouble,
    }),
    createWorker: (where) => new VoiceWorker({ client, ...where }),
    silenceTimeoutMs: Config.SILENCE_TIMEOUT_MINUTES * 60_000,
  });
}

async function main(): Promise<void> {
  validateConfig(['DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'DEEPGRAM_API_KEY', 'ANTHROPIC_API_KEY']);
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const messenger = new DiscordMessenger(client);
  const manager = createManager(client, messenger);

  client.on(Events.Error, (err) => log('discord.error', { code: errorCode(err) }));
  client.once(Events.ClientReady, () => {
    log('discord.ready');
    void runStartupChecks(messenger);
  });

  client.on(Events.InteractionCreate, (interaction) => void handleInteraction(interaction, manager));
  client.on(Events.VoiceStateUpdate, (_before, after) => handleVoiceState(after, manager));

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const facilitators = manager.shutdown();
    log('process.shutdown', { sessions: facilitators.length });
    const farewell = Promise.all(facilitators.map((id) =>
      messenger.notify(id, 'The bot is shutting down, so your session and its transcript are gone. Any draft above stays here.')));
    await Promise.race([farewell, new Promise((resolve) => setTimeout(resolve, 3_000))]);
    await client.destroy();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await client.login(Config.DISCORD_TOKEN);
}

main().catch((err: unknown) => {
  // Configuration errors name variables, never values, so they are safe to print.
  if (err instanceof Error && /^(Missing required env vars|DEEPGRAM_HOST|SILENCE_TIMEOUT_MINUTES)/.test(err.message)) {
    process.stderr.write(`${err.message}\n`);
  }
  log('process.start_failed', { code: errorCode(err) });
  process.exit(1);
});
