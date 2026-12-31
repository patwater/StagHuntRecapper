import { randomBytes } from 'crypto';
import { errorCode, log } from '../log';
import type { FinishedTranscript, LiveTranscriptionService } from './live-transcription-service';
import type { Messenger } from './messenger';
import { SynthesisError, type Essay, type Synthesizer } from './synthesis-service';

export const REVIEW_MINUTES = 60;

/** The parts of VoiceWorker a session uses. */
export interface Listener {
  start(): Promise<void>;
  allow(userId: string): void;
  deny(userId: string): void;
  stop(): Promise<void>;
  consentCount(): number;
  silentFor(): number;
}

export interface SessionDeps {
  messenger: Messenger;
  synthesizer: Synthesizer;
  createLive(onTrouble: () => void): LiveTranscriptionService;
  createWorker(where: { guildId: string; channelId: string; live: LiveTranscriptionService; onLost: () => void }): Listener;
  silenceTimeoutMs: number;
  /** Overridden only by tests. */
  reviewMs?: number;
}

type State = 'starting' | 'listening' | 'closing' | 'drafting' | 'review';

export interface Session {
  id: string;
  guildId: string;
  channelId: string;
  facilitatorId: string;
  startedAt: number;
  state: State;
  /** True once wiped. Late async work checks this and gives up. */
  over: boolean;
  live: LiveTranscriptionService | null;
  worker: Listener | null;
  transcript: FinishedTranscript | null;
  essay: Essay | null;
  notes: string[];
  consentMessageId: string | null;
  draftMessageIds: string[];
  deadline: number;
  expiry?: NodeJS.Timeout;
  silenceCheck?: NodeJS.Timeout;
  abort: AbortController;
}

export class SessionError extends Error {}

/**
 * Owns every session from /record to the wipe. Sessions exist only in this
 * object, so a restart loses them, which is intended.
 */
export class SessionManager {
  private sessions = new Map<string, Session>();
  private readonly reviewMs: number;

  constructor(private readonly deps: SessionDeps) {
    this.reviewMs = deps.reviewMs ?? REVIEW_MINUTES * 60_000;
  }

  // ── Listening ───────────────────────────────────────────────────────────

  async record(guildId: string, channelId: string, facilitatorId: string): Promise<void> {
    if (this.listeningIn(guildId)) throw new SessionError('A salon is already being heard in this server. Discord allows one at a time.');
    if (this.byFacilitator(facilitatorId)) {
      throw new SessionError('You already have a session open. Use `/approve` or `/discard` on it first.');
    }
    const session: Session = {
      id: randomBytes(8).toString('hex'),
      guildId, channelId, facilitatorId,
      startedAt: Date.now(),
      state: 'starting',
      over: false,
      live: null, worker: null, transcript: null, essay: null,
      notes: [], consentMessageId: null, draftMessageIds: [],
      deadline: 0,
      abort: new AbortController(),
    };
    // Stored before the first await, so two quick /record calls cannot both pass.
    this.sessions.set(session.id, session);

    try {
      await this.deps.messenger.greetFacilitator(facilitatorId).catch(() => {
        throw new SessionError('I could not send you a DM, and the draft can only go there. Allow DMs from this server and try again.');
      });
      if (session.over) throw new SessionError('The session was discarded while it was starting.');
      session.live = this.deps.createLive(() => void this.deps.messenger.notify(facilitatorId,
        '⚠️ A transcription connection failed. I am retrying, but some words may be missing. Check the Deepgram key and account if this keeps happening.'));
      session.worker = this.deps.createWorker({
        guildId, channelId, live: session.live,
        onLost: () => void this.stop(session),
      });
      await session.worker.start();
      if (session.over) throw new SessionError('The session was discarded while it was starting.');
      session.consentMessageId = await this.deps.messenger.postConsent(channelId, session.id);
      if (session.over) {
        void this.deps.messenger.closeConsent(channelId, session.consentMessageId);
        throw new SessionError('The session was discarded while it was starting.');
      }
    } catch (err) {
      log('session.start_failed', { code: errorCode(err) });
      this.wipe(session);
      throw err;
    }

    session.state = 'listening';
    if (this.deps.silenceTimeoutMs > 0) {
      session.silenceCheck = setInterval(() => {
        if ((session.worker?.silentFor() ?? 0) >= this.deps.silenceTimeoutMs) void this.stop(session);
      }, Math.min(30_000, this.deps.silenceTimeoutMs));
    }
    log('session.listening', { active: this.sessions.size });
  }

  /** Returns how many people are being heard, or null if the session has moved on. */
  consent(sessionId: string, userId: string): number | null {
    const session = this.sessions.get(sessionId);
    if (session?.state !== 'listening' || !session.worker) return null;
    session.worker.allow(userId);
    return session.worker.consentCount();
  }

  withdraw(sessionId: string, userId: string): number | null {
    const session = this.sessions.get(sessionId);
    if (session?.state !== 'listening' || !session.worker || !session.live) return null;
    session.worker.deny(userId);
    session.live.withdraw(userId);
    return session.worker.consentCount();
  }

  /** Stop listening, collect the last results and start the first draft. */
  async stop(session: Session): Promise<void> {
    if (session.state !== 'listening' || !session.worker || !session.live) return;
    const { worker, live } = session;
    session.state = 'closing';
    clearInterval(session.silenceCheck);
    this.touch(session);
    if (session.consentMessageId) {
      void this.deps.messenger.closeConsent(session.channelId, session.consentMessageId);
    }

    try {
      await worker.stop();
    } catch (err) {
      log('session.leave_failed', { code: errorCode(err) });
    }
    const transcript = await live.finish();
    session.worker = null;
    session.live = null;
    if (session.over) return;

    session.transcript = transcript;
    log('session.closed', {
      minutes: Math.round((Date.now() - session.startedAt) / 60_000),
      words: transcript.words, speakers: transcript.speakers, gaps: transcript.gaps,
    });
    if (transcript.words === 0) {
      this.wipe(session);
      await this.deps.messenger.notify(session.facilitatorId, 'The session has ended. No words were transcribed, so there is nothing to draft.');
      return;
    }
    await this.draft(session);
  }

  // ── Review ──────────────────────────────────────────────────────────────

  /** Redraft with new notes, or retry a failed draft when there are none. */
  revise(session: Session, note: string | null): Promise<void> {
    if (session.state !== 'review') throw new SessionError('That session is not ready for revision yet.');
    if (note) session.notes.push(note);
    this.touch(session);
    return this.draft(session);
  }

  approve(session: Session): void {
    if (session.state !== 'review' || !session.essay) {
      throw new SessionError('There is no finished draft to approve yet.');
    }
    log('session.approved');
    this.wipe(session);
  }

  async discard(session: Session): Promise<void> {
    log('session.discarded');
    const { facilitatorId, draftMessageIds } = session;
    this.wipe(session);
    await this.deps.messenger.deleteDraft(facilitatorId, draftMessageIds);
  }

  private async draft(session: Session): Promise<void> {
    if (!session.transcript) return;
    session.state = 'drafting';
    try {
      const essay = await this.deps.synthesizer.synthesize({
        transcript: session.transcript.text,
        previous: session.essay ?? undefined,
        notes: session.notes,
        signal: session.abort.signal,
      });
      if (session.over) return;
      const sent = await this.deps.messenger.sendDraft(session.facilitatorId, essay, session.deadline, session.transcript.gaps);
      const old = session.draftMessageIds;
      // The wipe may have happened while the draft was being sent.
      if (session.over) {
        await this.deps.messenger.deleteDraft(session.facilitatorId, sent);
        return;
      }
      // Kept only once it has been delivered, so /approve always leaves an essay.
      session.essay = essay;
      session.draftMessageIds = sent;
      session.state = 'review';
      await this.deps.messenger.deleteDraft(session.facilitatorId, old);
    } catch (err) {
      if (session.over) return;
      session.state = 'review';
      const code = err instanceof SynthesisError ? err.code : `delivery_${errorCode(err)}`;
      log('session.draft_failed', { code });
      await this.deps.messenger.notify(session.facilitatorId, failureText(code, session.deadline));
    }
  }

  // ── Lookup, timer and wipe ──────────────────────────────────────────────

  listeningIn(guildId: string): Session | undefined {
    return [...this.sessions.values()].find((s) => s.guildId === guildId && !s.transcript);
  }

  byFacilitator(userId: string): Session | undefined {
    return [...this.sessions.values()].find((s) => s.facilitatorId === userId);
  }

  shutdown(): string[] {
    const open = [...this.sessions.values()];
    for (const session of open) this.wipe(session);
    return open.map((s) => s.facilitatorId);
  }

  /** Restart the 60 minute clock. */
  private touch(session: Session): void {
    clearTimeout(session.expiry);
    session.deadline = Date.now() + this.reviewMs;
    session.expiry = setTimeout(() => void this.expire(session), this.reviewMs);
  }

  private async expire(session: Session): Promise<void> {
    if (session.over) return;
    log('session.expired');
    const { facilitatorId, draftMessageIds } = session;
    this.wipe(session);
    await this.deps.messenger.deleteDraft(facilitatorId, draftMessageIds);
    await this.deps.messenger.notify(facilitatorId, 'Time ran out, so the transcript and the draft have been erased.');
  }

  /** The single way a session ends. Safe to call at any point, more than once. */
  private wipe(session: Session): void {
    if (session.over) return;
    session.over = true;
    clearTimeout(session.expiry);
    clearInterval(session.silenceCheck);
    session.abort.abort();
    session.live?.dispose();
    if (session.worker) void session.worker.stop().catch(() => undefined);
    if (session.consentMessageId && session.state === 'listening') {
      void this.deps.messenger.closeConsent(session.channelId, session.consentMessageId);
    }
    session.live = null;
    session.worker = null;
    session.transcript = null;
    session.essay = null;
    session.notes = [];
    session.draftMessageIds = [];
    this.sessions.delete(session.id);
    log('session.wiped', { active: this.sessions.size });
  }
}

function failureText(code: string, deadline: number): string {
  const until = `<t:${Math.floor(deadline / 1000)}:t>`;
  const reason = code === 'too_long'
    ? 'The session is too long for one request to the current model. Nothing was cut to make it fit.'
    : `The draft failed (\`${code}\`).`;
  return `❌ ${reason} The transcript is still in memory until ${until}. Use \`/revise\` to try again or \`/discard\` to erase it.`;
}
