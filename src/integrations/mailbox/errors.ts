/**
 * The provider no longer accepts the saved sign-in (refresh refused, access revoked). Sync turns this into Status
 * "Needs attention" and stops; the user reconnects. Messages never contain token material.
 */
export class ProviderAuthError extends Error {
  constructor(message = 'The provider refused the saved sign-in.') {
    super(message);
    this.name = 'ProviderAuthError';
  }
}
