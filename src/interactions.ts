import {
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type VoiceState,
} from 'discord.js';
import { commands } from './commands';
import { errorCode, log } from './log';
import { CONSENT_PREFIX, consentText, WITHDRAW_PREFIX } from './services/messenger';
import { SessionError, type SessionManager } from './services/session-manager';

/** Route a button or command. Never rejects, and never shows or logs a raw error. */
export async function handleInteraction(interaction: Interaction, manager: SessionManager): Promise<void> {
  if (!interaction.isButton() && !interaction.isChatInputCommand()) return;
  try {
    if (interaction.isButton()) await handleButton(interaction, manager);
    else await handleCommand(interaction, manager);
  } catch (err) {
    const known = err instanceof SessionError;
    if (!known) log('interaction.failed', { code: errorCode(err) });
    const content = `❌ ${known ? err.message : 'Something went wrong. The bot log has an error code.'}`;
    try {
      if (interaction.deferred) await interaction.editReply(content);
      else if (interaction.replied) await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch (replyErr) {
      log('interaction.reply_failed', { code: errorCode(replyErr) });
    }
  }
}

/** End the salon when the last person leaves or the bot is moved or removed. */
export function handleVoiceState(after: VoiceState, manager: SessionManager): void {
  const session = manager.listeningIn(after.guild.id);
  if (session?.state !== 'listening') return;
  // Consent was given for one channel, so being moved ends the salon.
  const moved = after.id === after.client.user.id && after.channelId !== session.channelId;
  const occupied = after.guild.voiceStates.cache.some(
    (state) => state.channelId === session.channelId && !state.member?.user.bot && state.id !== after.client.user.id);
  if (moved || !occupied) void manager.stop(session);
}

async function handleButton(interaction: ButtonInteraction, manager: SessionManager): Promise<void> {
  const { customId, user } = interaction;
  if (!interaction.inCachedGuild()) return;

  if (customId.startsWith(CONSENT_PREFIX)) {
    // Someone outside the channel cannot be heard, so their click means nothing.
    if (interaction.member.voice.channelId !== interaction.channelId) {
      await interaction.reply({ content: 'Join the voice channel first, then click again.', flags: MessageFlags.Ephemeral });
      return;
    }
    const count = manager.consent(customId.slice(CONSENT_PREFIX.length), user.id);
    if (count === null) return void await sessionEnded(interaction);
    await interaction.update({ content: consentText(count) });
    await interaction.followUp({ content: '✅ I can hear you now. Click **Withdraw** at any time before the salon ends to stop and erase what you have said.', flags: MessageFlags.Ephemeral });
  } else if (customId.startsWith(WITHDRAW_PREFIX)) {
    const count = manager.withdraw(customId.slice(WITHDRAW_PREFIX.length), user.id);
    if (count === null) return void await sessionEnded(interaction);
    await interaction.update({ content: consentText(count) });
    await interaction.followUp({ content: '🔇 I am not listening to you, and anything you had said is erased from the transcript.', flags: MessageFlags.Ephemeral });
  }
}

async function sessionEnded(interaction: ButtonInteraction): Promise<void> {
  await interaction.reply({ content: 'This session is no longer listening.', flags: MessageFlags.Ephemeral });
}

async function handleCommand(interaction: ChatInputCommandInteraction, manager: SessionManager): Promise<void> {
  await commands.find((c) => c.data.name === interaction.commandName)?.execute(interaction, manager);
}
