import WebSocket from 'ws';
import { randomInt } from 'crypto';
import { errorCode, log } from '../log';
import { buildDeepgramUrl } from './deepgram-url';

/** 48 kHz, 16-bit, stereo: 192 bytes per millisecond. */
const PCM_BYTES_PER_MS = 192;
const CONNECT_TIMEOUT_MS = 10_000;
/** Deepgram asks for a KeepAlive every 3 to 5 seconds. */
const KEEPALIVE_MS = 4_000;
/** Discord sends no packets during a pause, so ask for results once one starts. */
const QUIET_MS = 1_000;
/** Audio held in memory while a socket connects or reconnects. */
const MAX_QUEUED_MS = 60_000;
const MAX_BACKOFF_MS = 15_000;

interface Segment {
  speaker: number;
  at: number;
  text: string;
}

/** One Deepgram socket. Tracked until it really closes, whoever replaced it. */
interface Stream {
  ws: WebSocket;
  speaker: number;
  /** We have asked it to close, so a close is expected. */
  closing: boolean;
  /** The speaker withdrew: drop anything that still arrives. */
  discarded: boolean;
  sentMs: number;
  /** Where each burst of speech sits in the stream and on the clock. */
  bursts: { streamMs: number; wallMs: number }[];
  lastAudioAt: number;
  keepAlive?: NodeJS.Timeout;
  quiet?: NodeJS.Timeout;
  closed: Promise<void>;
}

/** One consenting person for as long as the session listens. */
interface Channel {
  speaker: number;
  stream: Stream | null;
  queue: { pcm: Buffer; at: number }[];
  queuedMs: number;
  /** The Discord stream ended: close once the queue has been sent. */
  ending: boolean;
  failures: number;
  retry?: NodeJS.Timeout;
}

export interface LiveTranscriptionOptions {
  apiKey: string;
  host: string;
  /** Overridden only by tests. */
  connect?: (url: string, headers: Record<string, string>) => WebSocket;
  /** Called once, the first time a connection fails. */
  onTrouble?: () => void;
}

export interface FinishedTranscript {
  text: string;
  words: number;
  speakers: number;
  /** Interruptions that may have lost words. */
  gaps: number;
}

/**
 * Sends each consenting speaker's audio to Deepgram and keeps the final
 * results in memory. Nothing here writes to disk, a log or a channel.
 */
export class LiveTranscriptionService {
  private channels = new Map<string, Channel>();
  private streams = new Set<Stream>();
  private segments: Segment[] = [];
  private nextSpeaker = 0;
  private gaps = 0;
  private troubled = false;
  private finished = false;

  constructor(private readonly options: LiveTranscriptionOptions) {}

  sendAudio(userId: string, pcm: Buffer): void {
    if (this.finished) return;
    let channel = this.channels.get(userId);
    if (!channel) {
      channel = { speaker: this.nextSpeaker++, stream: null, queue: [], queuedMs: 0, ending: false, failures: 0 };
      this.channels.set(userId, channel);
    }
    channel.ending = false;

    const at = Date.now();
    if (channel.stream?.ws.readyState === WebSocket.OPEN) {
      this.transmit(channel.stream, pcm, at);
      return;
    }
    channel.queue.push({ pcm, at });
    channel.queuedMs += pcm.length / PCM_BYTES_PER_MS;
    if (channel.queuedMs > MAX_QUEUED_MS) {
      this.gaps++;
      channel.queue.length = 0;
      channel.queuedMs = 0;
    }
    if (!channel.stream && !channel.retry) this.open(channel);
  }

  /** The Discord stream ended after silence. Its last results are still owed. */
  endAudio(userId: string): void {
    const channel = this.channels.get(userId);
    if (channel) this.closeWhenSent(channel);
  }

  /** Stop at once and erase everything this person said. */
  withdraw(userId: string): void {
    const channel = this.channels.get(userId);
    if (!channel) return;
    this.channels.delete(userId);
    clearTimeout(channel.retry);
    channel.queue.length = 0;
    for (const stream of this.streams) {
      if (stream.speaker !== channel.speaker) continue;
      stream.discarded = true;
      stream.closing = true;
      stream.ws.terminate();
    }
    this.segments = this.segments.filter((s) => s.speaker !== channel.speaker);
  }

  /**
   * Close every socket, including those already closing after a silence, and
   * wait for Deepgram to deliver what it owes. Then label the speakers in
   * random order and forget who was who.
   */
  async finish(timeoutMs = 15_000): Promise<FinishedTranscript> {
    this.finished = true;
    for (const channel of this.channels.values()) {
      clearTimeout(channel.retry);
      channel.retry = undefined;
      this.closeWhenSent(channel);
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.all([...this.streams].map((s) => s.closed)), timeout]);
    clearTimeout(timer);

    if (this.streams.size > 0) {
      log('deepgram.close_timeout', { streams: this.streams.size });
      this.gaps += this.streams.size;
    }
    const result = this.render();
    this.dispose();
    return result;
  }

  /** Drop all sockets, text and speaker mappings. */
  dispose(): void {
    this.finished = true;
    for (const channel of this.channels.values()) {
      clearTimeout(channel.retry);
      channel.queue.length = 0;
    }
    for (const stream of this.streams) {
      stream.discarded = true;
      stream.closing = true;
      stream.ws.terminate();
    }
    this.channels.clear();
    this.segments = [];
  }

  private render(): FinishedTranscript {
    const ordered = [...this.segments].sort((a, b) => a.at - b.at);
    const speakers = [...new Set(ordered.map((s) => s.speaker))];
    for (let i = speakers.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [speakers[i], speakers[j]] = [speakers[j], speakers[i]];
    }
    const lines: string[] = [];
    let last = -1;
    for (const segment of ordered) {
      if (segment.speaker === last) {
        lines[lines.length - 1] += ` ${segment.text}`;
      } else {
        lines.push(`${letter(speakers.indexOf(segment.speaker))}: ${segment.text}`);
        last = segment.speaker;
      }
    }
    const words = ordered.reduce((n, s) => n + s.text.split(/\s+/).length, 0);
    return { text: lines.join('\n'), words, speakers: speakers.length, gaps: this.gaps };
  }

  private closeWhenSent(channel: Channel): void {
    channel.ending = true;
    if (!channel.stream) {
      if (channel.queue.length === 0) return;
      clearTimeout(channel.retry);
      channel.retry = undefined;
      this.open(channel);
      return;
    }
    // While it is still connecting, the open handler sends the queue and closes.
    if (channel.stream.ws.readyState === WebSocket.OPEN) {
      const stream = channel.stream;
      channel.stream = null;
      this.requestClose(stream);
    }
  }

  private requestClose(stream: Stream): void {
    stream.closing = true;
    clearInterval(stream.keepAlive);
    clearTimeout(stream.quiet);
    // Deepgram finishes the audio it has, sends the results and closes.
    stream.ws.send(JSON.stringify({ type: 'CloseStream' }));
  }

  private transmit(stream: Stream, pcm: Buffer, at: number): void {
    if (at - stream.lastAudioAt > 200) stream.bursts.push({ streamMs: stream.sentMs, wallMs: at });
    stream.lastAudioAt = at;
    stream.sentMs += pcm.length / PCM_BYTES_PER_MS;
    stream.ws.send(pcm);
    clearTimeout(stream.quiet);
    stream.quiet = setTimeout(() => this.control(stream, 'Finalize'), QUIET_MS);
  }

  private control(stream: Stream, type: 'Finalize' | 'KeepAlive'): void {
    if (!stream.closing && stream.ws.readyState === WebSocket.OPEN) stream.ws.send(JSON.stringify({ type }));
  }

  private open(channel: Channel): void {
    const url = buildDeepgramUrl(this.options.host);
    const headers = { Authorization: `Token ${this.options.apiKey}` };
    const ws = this.options.connect?.(url, headers)
      ?? new WebSocket(url, { headers, handshakeTimeout: CONNECT_TIMEOUT_MS });

    const stream: Stream = {
      ws,
      speaker: channel.speaker,
      closing: false,
      discarded: false,
      sentMs: 0,
      bursts: [],
      lastAudioAt: 0,
      closed: new Promise((resolve) => ws.once('close', () => resolve())),
    };
    channel.stream = stream;
    this.streams.add(stream);

    ws.on('open', () => {
      if (stream.discarded) return;
      channel.failures = 0;
      log('deepgram.open', { streams: this.streams.size });
      for (const { pcm, at } of channel.queue) this.transmit(stream, pcm, at);
      channel.queue = [];
      channel.queuedMs = 0;
      stream.keepAlive = setInterval(() => this.control(stream, 'KeepAlive'), KEEPALIVE_MS);
      if (channel.ending) this.closeWhenSent(channel);
    });

    ws.on('message', (data) => this.receive(stream, data));

    // The message can only hold the handshake status, so take the number alone.
    ws.on('error', (err) => {
      if (stream.discarded) return;
      log('deepgram.error', { code: /response: (\d{3})$/.exec(err.message)?.[1] ?? errorCode(err) });
    });

    ws.on('close', (code) => {
      clearInterval(stream.keepAlive);
      clearTimeout(stream.quiet);
      this.streams.delete(stream);
      if (channel.stream === stream) channel.stream = null;
      if (stream.discarded) return;
      log('deepgram.close', { code, expected: stream.closing, streams: this.streams.size });
      if (!stream.closing) this.recover(channel, stream);
    });
  }

  /** A socket failed or dropped. Queued audio waits for the next one. */
  private recover(channel: Channel, stream: Stream): void {
    channel.failures++;
    if (stream.sentMs > 0 || this.finished) this.gaps++;
    if (!this.troubled) {
      this.troubled = true;
      this.options.onTrouble?.();
    }
    if (this.finished) return;
    const delay = Math.min(500 * 2 ** channel.failures, MAX_BACKOFF_MS);
    channel.retry = setTimeout(() => {
      channel.retry = undefined;
      if (channel.queue.length > 0 && !channel.stream) this.open(channel);
    }, delay);
  }

  private receive(stream: Stream, data: WebSocket.RawData): void {
    if (stream.discarded) return;
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type !== 'Results' || !msg.is_final) return;
      const text = msg.channel?.alternatives?.[0]?.transcript?.trim();
      if (!text) return;
      const startMs = (msg.start ?? 0) * 1000;
      const burst = stream.bursts.filter((b) => b.streamMs <= startMs + 1).pop();
      const at = burst ? burst.wallMs + (startMs - burst.streamMs) : Date.now();
      this.segments.push({ speaker: stream.speaker, at, text });
    } catch {
      // A parse error quotes the payload, so record only that it happened.
      log('deepgram.bad_message');
    }
  }
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
function letter(index: number): string {
  const head = index >= 26 ? letter(Math.floor(index / 26) - 1) : '';
  return head + String.fromCharCode(65 + (index % 26));
}
