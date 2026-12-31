import type { ChatInputCommandInteraction, SlashCommandBuilder, SlashCommandOptionsOnlyBuilder } from 'discord.js';
import type { SessionManager } from '../services/session-manager';

export interface Command {
  data: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder;
  /** A thrown SessionError is shown to the user. Anything else is logged by code. */
  execute(interaction: ChatInputCommandInteraction, manager: SessionManager): Promise<void>;
}
