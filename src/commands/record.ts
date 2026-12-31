import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { Config } from '../config';
import type { Command } from './command';

export const recordCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('record')
    .setDescription('Start a salon. Only people who consent are heard.')
    .setContexts(InteractionContextType.Guild)
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Voice channel the salon is in')
        // Stage channels are left out: Discord does not encrypt them end to end.
        .addChannelTypes(ChannelType.GuildVoice)
        .setRequired(true)),

  async execute(interaction, manager) {
    if (!interaction.inCachedGuild()) {
      await interaction.reply({ content: '❌ Use this in a server.', flags: MessageFlags.Ephemeral });
      return;
    }
    const allowed = interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)
      || Config.RECORD_ALLOWED_USER_IDS.includes(interaction.user.id);
    if (!allowed) {
      await interaction.reply({ content: '❌ You need the Manage Server permission, or to be on the bot\'s allowed list.', flags: MessageFlags.Ephemeral });
      return;
    }
    const channel = interaction.options.getChannel('channel', true);
    if (channel.type !== ChannelType.GuildVoice || channel.guildId !== interaction.guildId) {
      await interaction.reply({ content: '❌ Pick a voice channel in this server.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await manager.record(interaction.guildId, channel.id, interaction.user.id);
    await interaction.editReply(`🦌 I am in <#${channel.id}> and have asked for consent in its chat. I hear nobody until they click. Use \`/stop\` to end.`);
  },
};
