import { describe, expect, it, vi } from 'vitest';

// mkt-ops imports through the "@/" alias; point it at the real services, as the other settings tests do.
vi.mock('@/services', async () => import('../src/services'));

import { sesStatus } from '../src/app/(app)/settings/mkt-ops';

/** The settings banner must read the same names the SES adapter reads (src/integrations/ses/index.ts). */
describe('sesStatus', () => {
  const full = { MKT_EMAIL_PROVIDER: 'ses', AWS_SES_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SES_SECRET_ACCESS_KEY: 'example-secret' };

  it('is configured when the provider is ses and both AWS_SES_ keys are set', () => {
    expect(sesStatus(full)).toEqual({ configured: true, missing: [] });
  });

  it('names the AWS_SES_ settings when they are missing', () => {
    expect(sesStatus({ MKT_EMAIL_PROVIDER: 'ses' })).toEqual({ configured: false, missing: ['AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY'] });
  });

  it('does not accept the generic AWS names the adapter never reads', () => {
    expect(sesStatus({ MKT_EMAIL_PROVIDER: 'ses', AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'y' }).configured).toBe(false);
  });

  it('asks for the provider switch when it is not ses', () => {
    expect(sesStatus({ ...full, MKT_EMAIL_PROVIDER: 'fake' }).missing).toEqual(['MKT_EMAIL_PROVIDER=ses']);
  });
});
