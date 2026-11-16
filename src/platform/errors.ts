/** Stable error codes: every failure carries a code, a plain sentence, and what to do next. */
export type ErrorCode =
  | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'VALIDATION' | 'AMBIGUOUS' | 'CONFLICT' | 'PERIOD_CLOSED'
  | 'CONFIRMATION_REQUIRED' | 'CONFIRMATION_INVALID' | 'UNAUTHENTICATED' | 'UNSUPPORTED' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'INTERNAL'
  | 'TOKEN_REVOKED';

export class OpsError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public hint?: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OpsError';
  }
  toJSON() {
    return { code: this.code, message: this.message, hint: this.hint, details: this.details };
  }
}

export const denied = (what: string, permission: string) =>
  new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`,
    `Ask a user who manages permissions to grant "${permission}".`, { permission });
export const notFound = (object: string, ref: string) =>
  new OpsError('NOT_FOUND', `No ${object} matches "${ref}".`, 'Check the Id or name, or run a query to list candidates.');
export const invalid = (message: string, hint?: string, details?: Record<string, unknown>) =>
  new OpsError('VALIDATION', message, hint, details);
