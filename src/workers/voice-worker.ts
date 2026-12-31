import {
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type AudioReceiveStream,
  type VoiceConnection,
} from '@discordjs/voice';
import type { Client } from 'discord.js';
import { errorCode, log } from '../log';
import { OpusDecodingStream } from '../services/opus-decoder';
import type { LiveTranscriptionService } from '../services/live-transcription-service';

export interface VoiceWorkerOptions {
  client: Client;
  guildId: string;
  channelId: string;
  live: LiveTranscriptionService;
  /** Called if the voice connection is lost for good. */
  onLost: () => void;
  /** Overridden only by tests. */
  join?: () => VoiceConnection;
}

interface Subscription {
  opus: AudioReceiveStream;
  decoder: OpusDecodingStream;
}

/**
 * Sits in the voice channel and pipes decoded audio from consenting users to
 * the live transcription service. It keeps no audio.
 *
 * @discordjs/voice drops packets from users without a subscription before it
 * decrypts them, so audio from anyone who has not consented is never decoded.
 */
export class VoiceWorker {
  private connection: VoiceConnection | null = null;
  private consented = new Set<string>();
  private subscriptions = new Map<string, Subscription>();
  private lastAudioAt = Date.now();
  private stopped = false;

  constructor(private readonly options: VoiceWorkerOptions) {}

  async start(): Promise<void> {
    const connection = this.options.join?.() ?? this.join();
    this.connection = connection;
    connection.on('error', (err) => log('voice.error', { code: errorCode(err) }));
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    } catch (err) {
      this.teardown();
      throw err;
    }
    connection.on(VoiceConnectionStatus.Disconnected, () => void this.awaitReconnect(connection));
    connection.receiver.speaking.on('start', (userId) => this.subscribe(userId));
  }

  /** Start listening to someone who has just consented. */
  allow(userId: string): void {
    this.consented.add(userId);
    this.subscribe(userId);
  }

  /** Stop listening to someone at once. */
  deny(userId: string): void {
    this.consented.delete(userId);
    const sub = this.subscriptions.get(userId);
    if (!sub) return;
    this.subscriptions.delete(userId);
    sub.opus.unpipe();
    sub.decoder.removeAllListeners('data');
    sub.opus.destroy();
    sub.decoder.destroy();
  }

  /** Leave the channel, letting audio already received finish decoding. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    const drained = [...this.subscriptions.values()].map(({ opus, decoder }) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        decoder.once('end', () => { clearTimeout(timer); resolve(); });
        opus.push(null);
      }));
    this.teardown();
    await Promise.all(drained);
    this.subscriptions.clear();
    this.consented.clear();
  }

  consentCount(): number {
    return this.consented.size;
  }

  /** Milliseconds since a consenting person was last heard. */
  silentFor(): number {
    return Date.now() - this.lastAudioAt;
  }

  private join(): VoiceConnection {
    const { client, guildId, channelId } = this.options;
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new Error('guild_not_found');
    return joinVoiceChannel({
      guildId,
      channelId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });
  }

  /** The only place a user is ever subscribed to. */
  private subscribe(userId: string): void {
    if (this.stopped || !this.connection) return;
    if (!this.consented.has(userId) || this.subscriptions.has(userId)) return;

    // The library keeps a destroyed stream until its close event, and that event
    // would also remove a new one. After a quick withdraw and re-consent, wait.
    const receiver = this.connection.receiver;
    const old = receiver.subscriptions.get(userId);
    if (old?.destroyed) {
      old.once('close', () => this.subscribe(userId));
      return;
    }

    const opus = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    const decoder = new OpusDecodingStream();
    this.subscriptions.set(userId, { opus, decoder });

    decoder.on('data', (pcm: Buffer) => {
      this.lastAudioAt = Date.now();
      this.options.live.sendAudio(userId, pcm);
    });
    opus.on('error', (err) => log('voice.stream_error', { code: errorCode(err) }));
    opus.on('close', () => {
      if (this.subscriptions.get(userId)?.opus !== opus || this.stopped) return;
      this.subscriptions.delete(userId);
      this.options.live.endAudio(userId);
    });
    opus.pipe(decoder);
  }

  private async awaitReconnect(connection: VoiceConnection): Promise<void> {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (!this.stopped) {
        log('voice.lost');
        this.options.onLost();
      }
    }
  }

  private teardown(): void {
    this.stopped = true;
    const connection = this.connection;
    this.connection = null;
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }
}
