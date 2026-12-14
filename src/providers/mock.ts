import { randomUUID } from 'node:crypto';
import type { Config } from '../domain/config.js';
import type { TemplateChannel } from '../domain/notifications/render.js';

export type ProviderFailureKind = 'TEMPORARY' | 'CHANNEL_UNAVAILABLE' | 'INVALID_NUMBER' | 'BOUNCED';
export type ProviderResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; kind: ProviderFailureKind; code: string; message: string };

export type MockProviderModes = Config['mockProvider'];

export interface ProviderMessage {
  to: string;
  subject: string | null;
  body: string;
  idempotencyKey: string;
}

export async function sendViaProvider(
  channel: TemplateChannel,
  message: ProviderMessage,
  modes: MockProviderModes,
): Promise<ProviderResult> {
  const mode = modes[channel];
  let result: ProviderResult;

  switch (mode) {
    case 'ok':
      result = { ok: true, providerMessageId: `mock_${randomUUID()}` };
      break;
    case 'temp_fail':
      result = { ok: false, kind: 'TEMPORARY', code: 'MOCK_TEMPORARY_FAILURE', message: 'Mock provider temporary failure' };
      break;
    case 'unavailable':
      result = { ok: false, kind: 'CHANNEL_UNAVAILABLE', code: 'MOCK_CHANNEL_UNAVAILABLE', message: `${channel} is unavailable for this recipient` };
      break;
    case 'invalid':
      if (channel === 'EMAIL') throw new Error('mock_provider invalid mode is only supported for phone channels');
      result = { ok: false, kind: 'INVALID_NUMBER', code: 'MOCK_INVALID_NUMBER', message: 'Mock provider rejected the phone number' };
      break;
    case 'bounce':
      if (channel !== 'EMAIL') throw new Error('mock_provider bounce mode is only supported for email');
      result = { ok: false, kind: 'BOUNCED', code: 'MOCK_BOUNCED', message: 'Mock email provider reported a bounce' };
      break;
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unsupported mock provider mode: ${String(exhaustive)}`);
    }
  }

  // Keep each mock attempt visible while avoiding recipient PII in logs.
  console.info(JSON.stringify({
    event: 'mock_provider_call',
    channel,
    idempotencyKey: message.idempotencyKey,
    outcome: result.ok ? 'ok' : result.kind,
    ...(result.ok ? { providerMessageId: result.providerMessageId } : { code: result.code }),
  }));
  return result;
}
