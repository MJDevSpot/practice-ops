/**
 * A refused Microsoft sign-in names Microsoft's short error and AADSTS codes in our own error text (the callback logs
 * that text and nothing else), and never the free-text description.
 */
import { describe, expect, it } from 'vitest';
import { createMicrosoftProvider, type GraphFetch } from '../src/integrations/mailbox/microsoft';
import { OpsError } from '../src/platform/errors';

const provider = (status: number, body: unknown) => {
  const fetch: GraphFetch = async () => ({ status, headers: new Headers(), json: async () => { if (body === undefined) throw new Error('no body'); return body; } });
  return createMicrosoftProvider({ fetch, env: { MICROSOFT_OAUTH_CLIENT_ID: 'id', MICROSOFT_OAUTH_CLIENT_SECRET: 'sec' } });
};
const refusal = async (status: number, body: unknown): Promise<string> => {
  try { await provider(status, body).exchangeCode('code', 'https://example.test/cb'); } catch (e) {
    expect(e).toBeInstanceOf(OpsError);
    return (e as OpsError).message;
  }
  throw new Error('expected a refusal');
};

describe('Microsoft sign-in refusal reason', () => {
  it('names the error and the AADSTS codes', async () => {
    const msg = await refusal(401, { error: 'invalid_client', error_codes: [7000215], error_description: 'AADSTS7000215: Invalid client secret provided. Trace ID: abc' });
    expect(msg).toBe('Microsoft did not accept the sign-in (invalid_client, 7000215).');
  });

  it('never repeats the description or a malformed value', async () => {
    const msg = await refusal(400, { error: 'Bad Value <script>', error_codes: ['7000215', -1, 1.5, 9e9], error_description: 'secret text' });
    expect(msg).toBe('Microsoft did not accept the sign-in.');
  });

  it('keeps the plain sentence when there is no readable body', async () => {
    expect(await refusal(500, undefined)).toBe('Microsoft did not accept the sign-in.');
    expect(await refusal(400, null)).toBe('Microsoft did not accept the sign-in.');
  });
});
