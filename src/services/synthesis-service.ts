import Anthropic from '@anthropic-ai/sdk';
import { errorCode, log } from '../log';

export interface Essay {
  themes: string[];
  title: string;
  body: string;
  forSharing: string;
}

export interface SynthesisRequest {
  transcript: string;
  /** The current draft, when revising. */
  previous?: Essay;
  /** Every note the facilitator has given so far, oldest first. */
  notes?: string[];
  signal?: AbortSignal;
}

export interface Synthesizer {
  synthesize(request: SynthesisRequest): Promise<Essay>;
}

/** Carries a code only, so it is always safe to log or show. */
export class SynthesisError extends Error {
  constructor(public readonly code: string) {
    super(`Synthesis failed: ${code}`);
    this.name = 'SynthesisError';
  }
}

export interface AnthropicSynthesizerOptions {
  apiKey: string;
  model: string;
  systemPrompt: string;
  /** Overridden only by tests. Pinned so ANTHROPIC_BASE_URL cannot redirect a transcript. */
  baseURL?: string;
}

const MAX_TOKENS = 64_000;

const ESSAY_SCHEMA = {
  type: 'object',
  properties: {
    themes: { type: 'array', items: { type: 'string' } },
    title: { type: 'string' },
    body: { type: 'string' },
    for_sharing: { type: 'string' },
  },
  required: ['themes', 'title', 'body', 'for_sharing'],
  additionalProperties: false,
};

export class AnthropicSynthesizer implements Synthesizer {
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicSynthesizerOptions) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      baseURL: options.baseURL ?? 'https://api.anthropic.com',
      // The SDK logs request bodies when ANTHROPIC_LOG=debug. Never allow it.
      logLevel: 'off',
    });
  }

  /** Draft, then a second pass that checks the draft against the transcript. */
  async synthesize(request: SynthesisRequest): Promise<Essay> {
    const draft = await this.call('draft', this.draftPrompt(request), request.signal);
    // If the check fails the whole synthesis fails: an unchecked draft is never returned.
    return this.call('review', this.reviewPrompt(request.transcript, draft), request.signal);
  }

  private draftPrompt({ transcript, previous, notes }: SynthesisRequest): string {
    const parts = [`<transcript>\n${transcript}\n</transcript>`];
    if (previous) parts.push(`<draft>\n${renderEssay(previous)}\n</draft>`);
    if (notes?.length) {
      parts.push(`<facilitator_notes>\n${notes.map((n) => `- ${n}`).join('\n')}\n</facilitator_notes>`);
      parts.push(
        'Write the essay again from the transcript, following the facilitator notes. Later notes win over earlier ones. The redaction rules still apply.',
      );
    } else {
      parts.push('Write the essay.');
    }
    return parts.join('\n\n');
  }

  private reviewPrompt(transcript: string, draft: Essay): string {
    return [
      `<transcript>\n${transcript}\n</transcript>`,
      `<draft>\nThemes: ${draft.themes.join('; ')}\n\n${renderEssay(draft)}\n</draft>`,
      'Run the review pass on this draft and return the corrected piece.',
    ].join('\n\n');
  }

  private async call(stage: string, content: string, signal?: AbortSignal): Promise<Essay> {
    const startedAt = Date.now();
    const params = {
      model: this.options.model,
      system: this.options.systemPrompt,
      messages: [{ role: 'user' as const, content }],
    };

    let message: Anthropic.Message;
    try {
      message = await this.client.messages
        .stream(
          {
            ...params,
            max_tokens: MAX_TOKENS,
            output_config: { effort: 'high', format: { type: 'json_schema', schema: ESSAY_SCHEMA } },
          },
          { signal },
        )
        .finalMessage();
    } catch (err) {
      if (signal?.aborted) throw new SynthesisError('aborted');
      const code = (await this.isTooLong(err, params, signal)) ? 'too_long' : `anthropic_${errorCode(err)}`;
      log('synthesis.failed', { stage, code, ms: Date.now() - startedAt });
      throw new SynthesisError(code);
    }

    log('synthesis.call', {
      stage,
      stop: message.stop_reason ?? 'none',
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
      ms: Date.now() - startedAt,
    });

    // Anything but a clean finish (cut off, refused, context exceeded, schema
    // not met) is a failure. A partial essay is never passed on.
    if (message.stop_reason !== 'end_turn') {
      throw new SynthesisError(`stopped_${message.stop_reason ?? 'unknown'}`);
    }
    return parseEssay(message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
  }

  /** After a rejected request, find out whether length was the reason. */
  private async isTooLong(
    err: unknown,
    params: { model: string; system: string; messages: Anthropic.MessageParam[] },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!(err instanceof Anthropic.APIError)) return false;
    if (err.status === 413) return true;
    if (err.status !== 400) return false;
    try {
      const [count, model] = await Promise.all([
        this.client.messages.countTokens(params, { signal }),
        this.client.models.retrieve(params.model, undefined, { signal }),
      ]);
      return model.max_input_tokens != null && count.input_tokens + MAX_TOKENS > model.max_input_tokens;
    } catch {
      return false;
    }
  }
}

function parseEssay(raw: string): Essay {
  try {
    const data = JSON.parse(raw);
    const essay: Essay = {
      themes: data.themes.map((t: string) => tidy(t)).filter(Boolean),
      title: tidy(data.title).replace(/^#+\s*/, ''),
      body: tidy(data.body),
      forSharing: tidy(data.for_sharing),
    };
    if (essay.title && essay.body) return essay;
  } catch {
    // Fall through. The parse error quotes the text, so it is not kept.
  }
  throw new SynthesisError('invalid_output');
}

/** House rule: no em dashes. The prompt asks for this and this guarantees it. */
function tidy(text: string): string {
  return text
    .replace(/^([ \t>*_]*)\u2014[ \t]*/gm, '$1')
    .replace(/[ \t]*\u2014[ \t]*/g, ', ')
    .trim();
}

export function renderEssay(essay: Essay): string {
  return `# ${essay.title}\n\n*Stag Hunt Salon*\n\n${essay.body}\n\n---\n\n**For sharing:** ${essay.forSharing}`;
}
