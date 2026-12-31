import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after } from 'node:test';
import { OpusEncoder } from '@discordjs/opus';
import { AudioReceiveStream, type VoiceConnection } from '@discordjs/voice';
import type { Client } from 'discord.js';
import WebSocket, { WebSocketServer } from 'ws';
import { LiveTranscriptionService } from '../src/services/live-transcription-service';
import { DiscordMessenger } from '../src/services/messenger';
import { SessionManager } from '../src/services/session-manager';
import { AnthropicSynthesizer } from '../src/services/synthesis-service';
import { VoiceWorker } from '../src/workers/voice-worker';

/** Stopped after the tests even when one fails, so a failure is reported instead of hanging. */
const cleanups: (() => void)[] = [];
after(() => cleanups.forEach((stop) => stop()));

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function until(what: string, check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(5);
  }
}

// ── Deepgram ──────────────────────────────────────────────────────────────

export interface FakeSocket {
  url: string;
  control: string[];
  audioBytes: number;
  closed: boolean;
  /** Send one final result. */
  say(text: string, start?: number): void;
  drop(): void;
}

/** Behaves as documented: CloseStream gives results, then Metadata, then a close. */
export class FakeDeepgram {
  sockets: FakeSocket[] = [];
  /** What each new socket returns when it is told to close. */
  onClose: string[] = [];
  closeDelayMs = 20;
  ignoreClose = false;
  rejectNext = 0;
  private wss: WebSocketServer;

  private constructor(private server: http.Server) {
    this.wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (this.rejectNext > 0) {
        this.rejectNext--;
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, req.url ?? ''));
    });
  }

  static async start(): Promise<FakeDeepgram> {
    const server = http.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const self = new FakeDeepgram(server);
    cleanups.push(() => self.stop());
    return self;
  }

  connect = (url: string, headers: Record<string, string>): WebSocket => {
    const { port } = this.server.address() as AddressInfo;
    const { pathname, search } = new URL(url);
    return new WebSocket(`ws://127.0.0.1:${port}${pathname}${search}`, { headers });
  };

  private accept(ws: WebSocket, url: string): void {
    const pending = this.onClose.shift();
    const socket: FakeSocket = {
      url, control: [], audioBytes: 0, closed: false,
      say: (text, start = 0) => ws.send(JSON.stringify({
        type: 'Results', is_final: true, start, channel: { alternatives: [{ transcript: text }] },
      })),
      drop: () => ws.terminate(),
    };
    this.sockets.push(socket);
    ws.on('close', () => { socket.closed = true; });
    ws.on('message', async (data: Buffer, binary) => {
      if (binary) { socket.audioBytes += data.length; return; }
      const { type } = JSON.parse(data.toString());
      socket.control.push(type);
      if (type !== 'CloseStream' || this.ignoreClose) return;
      await sleep(this.closeDelayMs);
      if (ws.readyState !== WebSocket.OPEN) return;
      if (pending) socket.say(pending);
      ws.send(JSON.stringify({ type: 'Metadata', duration: 1 }));
      ws.close(1000);
    });
  }

  stop(): void {
    this.wss.clients.forEach((c) => c.terminate());
    this.server.close();
  }
}

// ── Anthropic ─────────────────────────────────────────────────────────────

export interface FakeReply {
  status?: number;
  error?: string;
  stop?: string;
  text?: string;
  delayMs?: number;
}

export const essayJson = (over: Record<string, unknown> = {}): string => JSON.stringify({
  themes: ['Trust', 'Patience'],
  title: 'Why Committees Never Catch the Stag',
  body: '*What makes a group wait?*\n\nHares are easy. Stags take company.',
  for_sharing: 'Hares are easy.',
  ...over,
});

export class FakeAnthropic {
  requests: { path: string; body: any }[] = [];
  /** Consumed in order. After that every call succeeds. */
  replies: FakeReply[] = [];
  inputTokens = 100;
  private constructor(private server: http.Server) {}

  static async start(): Promise<FakeAnthropic> {
    let self: FakeAnthropic;
    const server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => void self.answer(req, res, Buffer.concat(parts).toString()));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    self = new FakeAnthropic(server);
    cleanups.push(() => self.stop());
    return self;
  }

  get baseURL(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  drafts(): any[] {
    return this.requests.filter((r) => r.path === '/v1/messages').map((r) => r.body);
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse, raw: string): Promise<void> {
    const url = new URL(req.url ?? '', 'http://x').pathname;
    this.requests.push({ path: url, body: raw ? JSON.parse(raw) : null });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      res.end(JSON.stringify(body));
    };
    if (url === '/v1/messages/count_tokens') return json(200, { input_tokens: this.inputTokens });
    if (url.startsWith('/v1/models/')) return json(200, { id: 'm', type: 'model', max_input_tokens: 1_000_000 });

    const reply = this.replies.shift() ?? {};
    if (reply.delayMs) await sleep(reply.delayMs);
    if (reply.status) {
      // Real error bodies can echo input, so this one does.
      return json(reply.status, { type: 'error', error: { type: reply.error ?? 'api_error', message: `rejected: ${raw}` } });
    }
    const usage = { input_tokens: 10, output_tokens: 10 };
    const events: [string, object][] = [
      ['message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage } }],
      ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text ?? essayJson() } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: reply.stop ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }],
      ['message_stop', {}],
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.end();
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

// ── Discord ───────────────────────────────────────────────────────────────

const encoder = new OpusEncoder(48_000, 2);
const tone = Buffer.alloc(3_840);
for (let i = 0; i < 960; i++) {
  const v = Math.round(8_000 * Math.sin(i / 10));
  tone.writeInt16LE(v, i * 4);
  tone.writeInt16LE(v, i * 4 + 2);
}

/** Mirrors VoiceReceiver: packets without a subscription are dropped. */
export class FakeVoice extends EventEmitter {
  state = { status: 'ready' };
  subscribed: string[] = [];
  receiver = {
    speaking: new EventEmitter(),
    subscriptions: new Map<string, AudioReceiveStream>(),
    subscribe: (userId: string, options: any) => {
      this.subscribed.push(userId);
      const stream = new AudioReceiveStream(options);
      stream.once('close', () => this.receiver.subscriptions.delete(userId));
      this.receiver.subscriptions.set(userId, stream);
      return stream;
    },
  };
  destroy(): void { this.state = { status: 'destroyed' }; }
  speak(userId: string, frames = 5): void {
    this.receiver.speaking.emit('start', userId);
    for (let i = 0; i < frames; i++) this.receiver.subscriptions.get(userId)?.push(encoder.encode(tone));
  }
  goQuiet(userId: string): void { this.receiver.subscriptions.get(userId)?.push(null); }
}

export interface Sent { id: string; to: string; content: string }

/** Records every message sent or edited, wherever it went. */
export class FakeDiscord {
  everything: Sent[] = [];
  live = new Map<string, Sent>();
  dmsClosed = false;
  /** Fail this many sends, attaching the message to the error as discord.js does. */
  failSends = 0;
  private next = 1;

  private channel(to: string) {
    return {
      isSendable: () => true,
      isTextBased: () => true,
      send: async (m: { content: string }) => {
        if ((this.dmsClosed && to.startsWith('dm:')) || this.failSends-- > 0) {
          throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007, requestBody: { json: m } });
        }
        this.failSends = Math.max(0, this.failSends);
        const sent = { id: String(this.next++), to, content: m.content };
        this.everything.push(sent);
        this.live.set(sent.id, sent);
        return { id: sent.id };
      },
      messages: {
        fetch: async (id: string) => ({
          edit: async (m: { content: string }) => { this.everything.push({ id, to, content: m.content }); },
        }),
        delete: async (id: string) => { this.live.delete(id); },
      },
    };
  }

  client = {
    channels: { fetch: async (id: string) => this.channel(`channel:${id}`) },
    users: { createDM: async (id: string) => this.channel(`dm:${id}`) },
  } as unknown as Client;

  dms(userId: string): string { return this.everything.filter((m) => m.to === `dm:${userId}`).map((m) => m.content).join('\n'); }
  channels(): string { return this.everything.filter((m) => m.to.startsWith('channel:')).map((m) => m.content).join('\n'); }
  remaining(userId: string): string { return [...this.live.values()].filter((m) => m.to === `dm:${userId}`).map((m) => m.content).join('\n'); }
}

// ── The whole bot ─────────────────────────────────────────────────────────

export async function startBot(options: { reviewMs?: number; silenceTimeoutMs?: number } = {}) {
  const deepgram = await FakeDeepgram.start();
  const anthropic = await FakeAnthropic.start();
  const discord = new FakeDiscord();
  const voice = new FakeVoice();
  const manager = new SessionManager({
    messenger: new DiscordMessenger(discord.client),
    synthesizer: new AnthropicSynthesizer({ apiKey: 'test', model: 'test-model', systemPrompt: 'PROMPT', baseURL: anthropic.baseURL }),
    createLive: (onTrouble) => new LiveTranscriptionService({ apiKey: 'test', host: 'api.us.deepgram.com', connect: deepgram.connect, onTrouble }),
    createWorker: (where) => new VoiceWorker({ client: discord.client, ...where, join: () => voice as unknown as VoiceConnection }),
    silenceTimeoutMs: options.silenceTimeoutMs ?? 0,
    reviewMs: options.reviewMs,
  });
  cleanups.push(() => manager.shutdown());
  return {
    deepgram, anthropic, discord, voice, manager,
    session: () => manager.byFacilitator('fac')!,
    /** Run a salon up to a finished first attempt at a draft. */
    async salon(...lines: string[]) {
      deepgram.onClose.push(...lines);
      await manager.record('guild', 'voice', 'fac');
      const session = manager.byFacilitator('fac')!;
      for (let i = 0; i < lines.length; i++) {
        const user = `user-${i}`;
        manager.consent(session.id, user);
        voice.speak(user);
        await until('socket', () => deepgram.sockets.length === i + 1 && deepgram.sockets[i].audioBytes > 0);
      }
      await manager.stop(session);
      return session;
    },
    stop() { manager.shutdown(); deepgram.stop(); anthropic.stop(); },
  };
}

// ── Watching for leaks ────────────────────────────────────────────────────

/** Capture everything written to stdout and stderr, however it gets there. */
export function captureOutput(): { text(): string; restore(): void } {
  let out = '';
  const originals = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write;
    stream.write = ((data: any, ...rest: any[]) => { out += data.toString(); return (write as any).call(stream, data, ...rest); }) as any;
    return () => { stream.write = write; };
  });
  // node:test reports over stdout too, so console is captured on its own as well.
  const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => {
    const f = console[k];
    console[k] = (...args: any[]) => { out += args.map(String).join(' ') + '\n'; f(...args); };
    return () => { console[k] = f; };
  });
  return { text: () => out, restore: () => [...originals, ...consoles].forEach((r) => r()) };
}

/**
 * Watch the filesystem two ways: trap every fs call that can write, and compare
 * the project and temp folders before and after.
 */
export function watchFilesystem(): { finish(): string[] } {
  // A private temp folder, so other programs using /tmp are not blamed on the bot.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stag-test-'));
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  const seen: string[] = [];
  const undo: (() => void)[] = [];
  const mutators = /^(write|append|mkdir|mkdtemp|rename|copyFile|cp|link|symlink|truncate|ftruncate|createWriteStream)/;
  const wrap = (target: any, prefix: string) => {
    for (const name of Object.keys(target)) {
      if (typeof target[name] !== 'function') continue;
      const opens = name === 'open' || name === 'openSync';
      if (!opens && !mutators.test(name)) continue;
      const original = target[name];
      target[name] = function (this: unknown, ...args: any[]) {
        const reads = opens && (args[1] === undefined || typeof args[1] === 'function' || args[1] === 'r' || args[1] === 0);
        if (!reads) seen.push(`${prefix}${name}(${String(args[0]).slice(0, 80)})`);
        return original.apply(this, args);
      };
      undo.push(() => { target[name] = original; });
    }
  };
  wrap(fs, 'fs.');
  wrap(fs.promises, 'fs.promises.');
  const roots = [path.join(__dirname, '..'), tmp];
  const before = snapshot(roots);
  return {
    finish() {
      undo.forEach((u) => u());
      for (const [file, stamp] of snapshot(roots)) if (before.get(file) !== stamp) seen.push(`changed: ${file}`);
      if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
      fs.rmSync(tmp, { recursive: true });
      return seen;
    },
  };
}

function snapshot(roots: string[]): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (['node_modules', '.git', 'dist'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(full, depth + 1); continue; }
      try { const s = fs.statSync(full); files.set(full, `${s.size}:${s.mtimeMs}`); } catch { /* gone */ }
    }
  };
  roots.forEach((r) => walk(r, 0));
  return files;
}
