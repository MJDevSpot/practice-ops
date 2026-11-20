/**
 * Everything that names the company this deployment belongs to lives in `src/site/`. Set these for the company
 * the deployment is for; nothing outside this folder may name a company, a client or a person.
 */
export const SITE = {
  /** The company running this deployment. Names the internal account and the default board. */
  company: 'Example Co',
  product: 'Practice Ops',
  tagline: 'Contracts, projects, time and the close, in one place.',
  /** First name of the first user when the environment does not give one. */
  ownerFirstName: 'Owner',
  /** A notice shown above every staff screen, or null for none. */
  banner: null as string | null,
} as const;
