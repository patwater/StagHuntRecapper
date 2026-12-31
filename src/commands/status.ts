import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { Command } from './command';

export const statusCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show whether a salon is being heard in this server')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction, manager) {
    const session = interaction.guildId ? manager.listeningIn(interaction.guildId) : undefined;
    const content = session
      ? `🦌 <#${session.channelId}>: ${session.state} for ${Math.floor((Date.now() - session.startedAt) / 60_000)} min, ${session.worker?.consentCount() ?? 0} consenting.`
      : '📭 No salon is being heard in this server.';
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  },
};
