import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type Client,
  type MessageCreateOptions,
} from 'discord.js';
import { errorCode, log } from '../log';
import { renderEssay, type Essay } from './synthesis-service';

export const CONSENT_PREFIX = 'consent:';
export const WITHDRAW_PREFIX = 'withdraw:';

const CHUNK = 1_900;

export function consentText(count: number): string {
  return [
    '🦌 **Stag Hunt Salon: may I listen?**',
    'This salon runs under the Chatham House Rule. With your consent, I will turn what is said into one anonymous essay.',
    '• Your audio goes from Discord to **Deepgram**, which turns it into text.',
    '• The text goes to **Anthropic**, which drafts the essay.',
    '• I save neither the audio nor the text. Both stay in memory and are erased when the facilitator approves or discards the draft, or after 60 minutes without action.',
    'I hear **only** people who click **I consent**, including anyone who joins late. Consent lasts for this session. **Withdraw** stops your audio at once and erases what you have said so far. That is possible only until the session ends, because after that I no longer know who said what.',
    `**${count}** ${count === 1 ? 'person has' : 'people have'} consented.`,
  ].join('\n\n');
}

function consentButtons(sessionId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(CONSENT_PREFIX + sessionId).setLabel('I consent').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(WITHDRAW_PREFIX + sessionId).setLabel('Withdraw').setStyle(ButtonStyle.Secondary),
  );
}

export interface Messenger {
  /** Rejects if the facilitator's DMs are closed. */
  greetFacilitator(userId: string): Promise<void>;
  postConsent(channelId: string, sessionId: string): Promise<string>;
  closeConsent(channelId: string, messageId: string): Promise<void>;
  /** Returns the ids of the messages that hold the draft. */
  sendDraft(userId: string, essay: Essay, deadline: number, gaps: number): Promise<string[]>;
  deleteDraft(userId: string, messageIds: string[]): Promise<void>;
  /** Best effort. Never rejects. */
  notify(userId: string, text: string): Promise<void>;
}

/**
 * Everything the bot says in Discord. Essay text goes only to the
 * facilitator's DM. Errors are reduced to a code, because a discord.js error
 * carries the message that failed to send.
 */
export class DiscordMessenger implements Messenger {
  constructor(private readonly client: Client) {}

  async greetFacilitator(userId: string): Promise<void> {
    await this.dm(userId, { content: '🦌 You are facilitating a Stag Hunt salon. I will send the draft here after `/stop`. You need to click **I consent** in the voice channel chat too if you want to be heard.' });
  }

  async postConsent(channelId: string, sessionId: string): Promise<string> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error('channel_not_sendable');
    const message = await channel.send({ content: consentText(0), components: [consentButtons(sessionId)] });
    return message.id;
  }

  async closeConsent(channelId: string, messageId: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased()) return;
      const message = await channel.messages.fetch(messageId);
      await message.edit({ content: '🦌 The salon has ended and I have stopped listening.', components: [] });
    } catch (err) {
      log('discord.close_consent_failed', { code: errorCode(err) });
    }
  }

  async sendDraft(userId: string, essay: Essay, deadline: number, gaps: number): Promise<string[]> {
    const at = Math.floor(deadline / 1000);
    const words = essay.body.split(/\s+/).length;
    const header = [
      `**Themes**\n${essay.themes.map((t) => `• ${t}`).join('\n')}`,
      `**Draft**, ${words} words. Please read it once more for anything that could identify someone.`,
      gaps > 0 ? `⚠️ Transcription was interrupted ${gaps} time(s), so some words may be missing.` : '',
    ].filter(Boolean).join('\n\n');
    const footer = [
      `⏳ **Everything is erased at <t:${at}:t> (<t:${at}:R>)** unless you act.`,
      '`/revise notes:` rewrites it from the transcript.',
      '`/approve` erases the transcript and leaves this essay here.',
      '`/discard` erases both.',
    ].join('\n');

    const ids: string[] = [];
    try {
      for (const content of [...chunk(header), ...chunk(renderEssay(essay)), footer]) {
        ids.push(await this.dm(userId, { content, flags: MessageFlags.SuppressEmbeds }));
      }
    } catch (err) {
      await this.deleteDraft(userId, ids);
      throw err;
    }
    return ids;
  }

  async deleteDraft(userId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    let failed = 0;
    try {
      const dm = await this.client.users.createDM(userId);
      for (const id of messageIds) await dm.messages.delete(id).catch(() => { failed++; });
    } catch {
      failed = messageIds.length;
    }
    if (failed > 0) {
      log('discord.delete_failed', { count: failed });
      await this.notify(userId, `⚠️ I could not delete ${failed} old draft message(s) here.`);
    }
  }

  async notify(userId: string, text: string): Promise<void> {
    try {
      await this.dm(userId, { content: text });
    } catch (err) {
      log('discord.notify_failed', { code: errorCode(err) });
    }
  }

  private async dm(userId: string, message: MessageCreateOptions): Promise<string> {
    const channel = await this.client.users.createDM(userId);
    return (await channel.send({ ...message, allowedMentions: { parse: [] } })).id;
  }
}

/** Split on paragraphs, then words, to fit Discord's message limit. */
export function chunk(text: string, limit = CHUNK): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = window.lastIndexOf('\n\n');
    if (cut <= 0) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
