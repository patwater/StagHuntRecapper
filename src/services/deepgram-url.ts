export const DEEPGRAM_HOSTS = [
  'api.us.deepgram.com',
  'api.eu.deepgram.com',
  'api.au.deepgram.com',
  'api.in.deepgram.com',
  'api.deepgram.com',
] as const;

/**
 * The single place a Deepgram transcription URL is built.
 *
 * mip_opt_out=true keeps the request out of Deepgram's Model Improvement
 * Program. Without it Deepgram retains the audio and the transcript, so it is
 * hard-coded here and is not configurable.
 */
export function buildDeepgramUrl(host: string): string {
  const params = new URLSearchParams({
    model: 'nova-3',
    encoding: 'linear16',
    sample_rate: '48000',
    channels: '2',
    punctuate: 'true',
    smart_format: 'true',
    interim_results: 'false',
    mip_opt_out: 'true',
  });
  return `wss://${host}/v1/listen?${params.toString()}`;
}
