import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { SessionError, type Session, type SessionManager } from '../services/session-manager';
import type { Command } from './command';

const CONTEXTS = [InteractionContextType.Guild, InteractionContextType.BotDM];

/** Sessions are found by facilitator, so nobody else can act on one. */
function ownSession(manager: SessionManager, userId: string): Session {
  const session = manager.byFacilitator(userId);
  if (!session) throw new SessionError('You have no open session. Only the person who ran `/record` can do this.');
  return session;
}

export const reviseCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('revise')
    .setDescription('Rewrite your draft from the transcript, or retry one that failed')
    .setContexts(CONTEXTS)
    .addStringOption((option) =>
      option.setName('notes').setDescription('What to change. Leave empty to retry.').setMaxLength(2000)),

  async execute(interaction, manager) {
    const session = ownSession(manager, interaction.user.id);
    void manager.revise(session, interaction.options.getString('notes'));
    await interaction.reply({
      content: `✍️ Rewriting. The new draft will arrive by DM. Everything is now erased at <t:${Math.floor(session.deadline / 1000)}:t> unless you act.`,
      flags: MessageFlags.Ephemeral,
    });
  },
};

export const approveCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('approve')
    .setDescription('Keep the essay in your DM and erase the transcript')
    .setContexts(CONTEXTS),

  async execute(interaction, manager) {
    manager.approve(ownSession(manager, interaction.user.id));
    await interaction.reply({ content: '✅ Approved. The transcript is erased and the essay stays in our DM.', flags: MessageFlags.Ephemeral });
  },
};

export const discardCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('discard')
    .setDescription('Erase your session: the transcript and the draft')
    .setContexts(CONTEXTS),

  async execute(interaction, manager) {
    const session = ownSession(manager, interaction.user.id);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await manager.discard(session);
    await interaction.editReply('🗑️ Discarded. The transcript is erased and I have deleted the draft messages I could.');
  },
};
