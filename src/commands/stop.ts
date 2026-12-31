import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { SessionError } from '../services/session-manager';
import type { Command } from './command';

export const stopCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('stop')
    .setDescription('End the salon and send the facilitator a draft')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction, manager) {
    const session = interaction.guildId ? manager.listeningIn(interaction.guildId) : undefined;
    if (session?.state !== 'listening') throw new SessionError('No salon is being heard in this server.');
    if (session.facilitatorId !== interaction.user.id && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      throw new SessionError('Only the facilitator or a server manager can end the salon.');
    }
    // Drafting takes minutes, so answer now. The result goes to the facilitator's DM.
    void manager.stop(session);
    await interaction.reply({ content: '⏹️ I have stopped listening. The draft goes to the facilitator by DM in a few minutes.', flags: MessageFlags.Ephemeral });
  },
};
