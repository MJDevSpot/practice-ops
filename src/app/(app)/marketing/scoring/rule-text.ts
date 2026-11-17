/** Readable text for a scoring rule (a segment rule tree for Fit, an event match for Engagement). Never raw JSON. */
const UNKNOWN = 'A rule this screen cannot describe';
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const OPS: Record<string, string> = { eq: 'is', ne: 'is not', gt: 'is above', gte: 'is at least', lt: 'is below', lte: 'is at most', contains: 'contains' };
const EVENT_LABEL: Record<string, string> = {
  PageView: 'Page view', FormView: 'Form view', FormSubmit: 'Form submit', LinkClick: 'Link click', Download: 'Download',
  EmailClick: 'Email click', EmailOpen: 'Email open', EmailReply: 'Email reply', Booking: 'Booking', Custom: 'Custom event',
};
const ENGAGEMENT: Record<string, (d: number) => string> = {
  opened: (d) => `Opened an email in the last ${d} days`, clicked: (d) => `Clicked an email in the last ${d} days`,
  sent: (d) => `Was sent an email in the last ${d} days`, none: (d) => `No email activity in the last ${d} days`,
};

/** "LifecycleStage" becomes "Lifecycle stage"; "Account.Industry" becomes "Account industry"; "Custom.Tier" becomes "Tier". */
export function fieldLabel(field: string): string {
  const parts = field.split('.').filter((p) => p !== 'Custom');
  const words = parts.map((p) => p.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1).replace(/(?<=\s)([A-Z])(?=[a-z])/g, (m) => m.toLowerCase());
}

const val = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : v === null ? 'blank' : '');

function eventText(m: Record<string, unknown>): string {
  const type = typeof m.type === 'string' ? m.type : '';
  const label = EVENT_LABEL[type] ?? 'Event';
  const name = typeof m.name === 'string' && m.name ? m.name : '';
  const path = typeof m.pathPrefix === 'string' && m.pathPrefix ? m.pathPrefix : '';
  const extra = [
    typeof m.formId === 'string' && m.formId ? `form ${m.formId}` : '', typeof m.linkId === 'string' && m.linkId ? `link ${m.linkId}` : '',
    typeof m.emailId === 'string' && m.emailId ? `email ${m.emailId}` : '',
  ].filter(Boolean);
  let head = type === 'Custom' && name ? `${label} ${name}` : label;
  if (type !== 'Custom' && name) extra.unshift(name);
  if (path) head += ` on a page starting with ${path}`;
  return [head, ...extra].join(', ');
}

function leaf(n: Record<string, unknown>): string {
  const f = fieldLabel(String(n.field));
  const op = String(n.op);
  if (op === 'isNull') return `${f} is blank`;
  if (op === 'notNull') return `${f} is filled in`;
  if (op === 'withinLast' || op === 'olderThan') {
    const d = isObj(n.value) ? Number(n.value.days) : NaN;
    return `${f} is ${op === 'withinLast' ? 'within the last' : 'older than'} ${d} days`;
  }
  if (op === 'in') return `${f} is one of ${Array.isArray(n.value) ? n.value.map(val).join(', ') : ''}`;
  return `${f} ${OPS[op] ?? op} ${val(n.value)}`.trimEnd();
}

/** One sentence for a rule. Nested and/or groups are wrapped in brackets. */
export function formatScoreRule(rule: unknown): string {
  if (rule === null || rule === undefined) return 'No condition';
  if (!isObj(rule)) return UNKNOWN;
  const group = (list: unknown, word: string) => (Array.isArray(list) ? list.map((c) => (isObj(c) && (c.all || c.any) ? `(${formatScoreRule(c)})` : formatScoreRule(c))).join(` ${word} `) : UNKNOWN);
  if (rule.all) return group(rule.all, 'and');
  if (rule.any) return group(rule.any, 'or');
  if (rule.not) return `Not (${formatScoreRule(rule.not)})`;
  if (typeof rule.field === 'string') return leaf(rule);
  if (typeof rule.inList === 'string') return 'On a list';
  if (typeof rule.inSegment === 'string') return 'In another segment';
  if (typeof rule.inJourney === 'string') return 'In a journey';
  if (typeof rule.inSequence === 'string') return 'In a sequence';
  if (isObj(rule.subscription)) return rule.subscription.typeId ? 'Opted out of a kind of email' : 'Opted out of marketing';
  if (isObj(rule.engagement)) { const e = rule.engagement; const f = ENGAGEMENT[String(e.kind)]; return f ? f(Number(e.days)) : UNKNOWN; }
  if (isObj(rule.web)) { const w = rule.web; return isObj(w.match) ? `${eventText(w.match)} at least ${Number(w.minCount)} times in ${Number(w.days)} days` : UNKNOWN; }
  if (isObj(rule.score)) {
    const s = rule.score;
    if (typeof s.label === 'string') return `Score label is ${s.label}`;
    const dim = s.dimension === 'fit' ? 'Fit' : s.dimension === 'engagement' ? 'Engagement' : '';
    if (dim) return `${dim} score is ${s.op === 'gte' ? 'at least' : 'below'} ${Number(s.value)}`;
    return UNKNOWN;
  }
  if (typeof rule.type === 'string') return eventText(rule);
  return UNKNOWN;
}
