/** A number shown as dots and its last 4 digits, for texts not linked to a contact. */
export function maskPhone(p: string): string {
  const d = p.replace(/\D/g, '');
  return d.length > 4 ? `•••• ${d.slice(-4)}` : '••••';
}
/** The first 120 characters of a text, as plain text. */
export const preview = (b: string) => (b.length > 120 ? `${b.slice(0, 120)}…` : b);
export const stamp = (v: string) => (v ? `${v.slice(0, 16).replace('T', ' ')} UTC` : '');
