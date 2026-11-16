/** Package 2.5: block schema, MJML renderer, plain text, dark mode. */
import { describe, expect, it } from 'vitest';
import { blockDocumentSchema, renderDocument, renderPlain, toMjml } from '../src/marketing/render';
import type { Block, BlockDocument } from '../src/marketing/types';

const brand = {
  Name: 'Example Co', CompanyName: 'Example Co Ltd', PostalAddress: '1 High St, London', FooterText: 'You get this because you signed up.',
  Colors: { primary: '#123456', text: '#222222', background: '#ffffff', darkBackground: '#101010', darkText: '#eeeeee' },
  Fonts: { body: 'Arial, sans-serif', heading: 'Georgia, serif' },
  ButtonStyle: { background: '#123456', color: '#ffffff', radius: '6px' },
};

function doc(blocks: Record<string, Block>, root?: string[]): BlockDocument {
  return { version: 1, root: root ?? Object.keys(blocks), blocks };
}
const footer: Block = { type: 'footer', props: {} };
const heading: Block = { type: 'heading', props: { text: 'Hello', level: 1 } };

describe('blockDocumentSchema', () => {
  it('accepts every block type', () => {
    const d = doc({
      a: heading, b: { type: 'text', props: { html: '<p>Hi <b>there</b></p>' } },
      c: { type: 'image', props: { src: 'https://x.test/a.png', alt: 'A', width: 300, href: 'https://x.test' } },
      d: { type: 'button', props: { label: 'Go', href: 'https://x.test/go' } },
      e: { type: 'columns', props: {}, columns: [['f'], ['g']] },
      f: { type: 'divider', props: {} }, g: { type: 'spacer', props: { height: 20 } },
      h: { type: 'social', props: { links: [{ network: 'x', href: 'https://x.com/a' }] } },
      i: { type: 'video', props: { thumbnail: 'https://x.test/t.png', href: 'https://x.test/v' } },
      j: { type: 'section', props: { savedSectionId: 'sec_1' } },
      k: { type: 'html', props: { html: '<div>raw</div>' } }, l: footer,
    }, ['a', 'b', 'c', 'd', 'e', 'h', 'i', 'j', 'k', 'l']);
    expect(blockDocumentSchema.safeParse(d).success).toBe(true);
  });
  it('refuses an unknown block type', () => {
    expect(blockDocumentSchema.safeParse(doc({ a: { type: 'marquee', props: {} } as unknown as Block })).success).toBe(false);
  });
  it('refuses a root id that does not exist', () => {
    expect(blockDocumentSchema.safeParse(doc({ a: heading }, ['a', 'zzz'])).success).toBe(false);
  });
  it('refuses a column id that does not exist', () => {
    expect(blockDocumentSchema.safeParse(doc({ a: { type: 'columns', props: {}, columns: [['x'], ['y']] } })).success).toBe(false);
  });
  it('refuses cycles', () => {
    const d = doc({ a: { type: 'columns', props: {}, columns: [['b'], ['f']] }, b: { type: 'columns', props: {}, columns: [['a'], ['f']] }, f: { type: 'divider', props: {} } }, ['a']);
    expect(blockDocumentSchema.safeParse(d).success).toBe(false);
  });
  it('refuses 1 or 4 columns, a non-https image, and heading level 4', () => {
    const f: Block = { type: 'divider', props: {} };
    expect(blockDocumentSchema.safeParse(doc({ f, a: { type: 'columns', props: {}, columns: [['f']] } }, ['a'])).success).toBe(false);
    expect(blockDocumentSchema.safeParse(doc({ f, a: { type: 'columns', props: {}, columns: [['f'], ['f'], ['f'], ['f']] } }, ['a'])).success).toBe(false);
    expect(blockDocumentSchema.safeParse(doc({ a: { type: 'image', props: { src: 'http://x.test/a.png', alt: 'a' } } })).success).toBe(false);
    expect(blockDocumentSchema.safeParse(doc({ a: { type: 'heading', props: { text: 'x', level: 4 } } })).success).toBe(false);
  });
  it('strips script tags and disallowed attributes from text html', () => {
    const r = blockDocumentSchema.parse(doc({ a: { type: 'text', props: { html: '<p onclick="x()">Hi</p><script>alert(1)</script><a href="javascript:alert(1)">bad</a>' } } }));
    const h = String(r.blocks.a!.props.html);
    expect(h).not.toMatch(/script|alert|onclick|javascript:/i);
    expect(h).toContain('Hi');
  });
});

describe('renderDocument', () => {
  it('renders each block type into valid html', async () => {
    const d = doc({
      a: heading, b: { type: 'text', props: { html: '<p>Body <a href="https://x.test/t">link</a></p>' } },
      c: { type: 'image', props: { src: 'https://x.test/a.png', alt: 'Team photo', width: 300, href: 'https://x.test/img' } },
      d: { type: 'button', props: { label: 'Go now', href: 'https://x.test/go' } },
      e: { type: 'columns', props: {}, columns: [['f'], ['g']] },
      f: { type: 'text', props: { html: '<p>Left</p>' } }, g: { type: 'text', props: { html: '<p>Right</p>' } },
      h: { type: 'divider', props: {} }, i: { type: 'spacer', props: { height: 24 } },
      j: { type: 'social', props: { links: [{ network: 'linkedin', href: 'https://linkedin.com/c/ops' }] } },
      k: { type: 'video', props: { thumbnail: 'https://x.test/t.png', href: 'https://x.test/v' } },
      l: footer,
    }, ['a', 'b', 'c', 'd', 'e', 'h', 'i', 'j', 'k', 'l']);
    const r = await renderDocument(d, brand);
    expect(r.errors).toEqual([]);
    expect(r.html).toContain('Hello');
    expect(r.html).toContain('Team photo');
    expect(r.html).toContain('Go now');
    expect(r.html).toContain('Left');
    expect(r.html).toContain('Right');
    expect(r.html).toContain('#123456');
    expect(r.html).toContain('Georgia');
    expect(r.sizeBytes).toBe(Buffer.byteLength(r.html, 'utf8'));
  });
  it('reports an unexpanded section block by name and still renders every other block type', async () => {
    const d = doc({
      a: heading, b: { type: 'text', props: { html: '<p>Body text</p>' } },
      c: { type: 'image', props: { src: 'https://x.test/a.png', alt: 'Team photo' } },
      d: { type: 'button', props: { label: 'Go now', href: 'https://x.test/go' } },
      e: { type: 'columns', props: {}, columns: [['f'], ['g']] },
      f: { type: 'text', props: { html: '<p>Left</p>' } }, g: { type: 'text', props: { html: '<p>Right</p>' } },
      h: { type: 'divider', props: {} }, i: { type: 'spacer', props: { height: 24 } },
      j: { type: 'social', props: { links: [{ network: 'linkedin', href: 'https://linkedin.com/c/ops' }] } },
      k: { type: 'video', props: { thumbnail: 'https://x.test/t.png', href: 'https://x.test/v' } },
      s: { type: 'section', props: { savedSectionId: 'sec_1' } },
      m: { type: 'html', props: { html: '<div id="raw">raw</div>' } },
      l: footer,
    }, ['a', 'b', 'c', 'd', 'e', 'h', 'i', 'j', 'k', 's', 'm', 'l']);
    expect(blockDocumentSchema.safeParse(d).success).toBe(true);
    const r = await renderDocument(d, brand);
    expect(r.errors.filter((e) => e.includes('"s"') || /s/.test(e) || e.includes('block s')).length).toBe(1);
    expect(r.errors.some((e) => /section/i.test(e) && /expanded/i.test(e))).toBe(true);
    expect(r.errors.some((e) => e.startsWith('MJML'))).toBe(false);
    for (const needle of ['Hello', 'Body text', 'Team photo', 'Go now', 'Left', 'Right', 'linkedin', 'https://x.test/v', 'id="raw"', 'Example Co Ltd']) expect(r.html).toContain(needle);
  });
  it('mjml output validates in strict mode', async () => {
    const mjml = toMjml(doc({ a: heading, l: footer }), brand);
    const m = (await import('mjml')).default as unknown as (s: string, o: object) => Promise<{ html: string; errors: unknown[] }>;
    const out = await m(mjml, { validationLevel: 'strict' });
    expect(out.errors ?? []).toEqual([]);
  });
  it('applies mobile overrides through a media query and dark mode through prefers-color-scheme', async () => {
    const d = doc({ a: { type: 'heading', props: { text: 'Hi', level: 1, align: 'left' }, mobile: { align: 'center', fontSize: 18 } }, l: footer });
    const r = await renderDocument(d, brand);
    expect(r.html).toMatch(/@media[^{]*max-width/);
    expect(r.html).toContain('prefers-color-scheme: dark');
    expect(r.html).toContain('#101010');
    const forced = toMjml(d, brand, { mode: 'dark' });
    expect(forced).toContain('#101010');
  });
  it('passes Liquid tokens through untouched and collects them', async () => {
    const d = doc({ a: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}</p>' } }, l: footer });
    const r = await renderDocument(d, brand);
    expect(r.html).toContain('{{ contact.FirstName | default: "there" }}');
    expect(r.tokens).toContain('contact.FirstName');
    expect(r.tokens).toContain('links.unsubscribe');
    expect(r.errors).toEqual([]);
  });
  it('footer renders company, address, text and both links for Marketing', async () => {
    const r = await renderDocument(doc({ a: heading, l: footer }), brand);
    expect(r.html).toContain('Example Co Ltd');
    expect(r.html).toContain('1 High St, London');
    expect(r.html).toContain('You get this because you signed up.');
    expect(r.html).toContain('{{ links.unsubscribe }}');
    expect(r.html).toContain('{{ links.preferences }}');
    expect(r.html).toContain('Unsubscribe');
    expect(r.html).toContain('Manage subscriptions');
    expect(r.text).toContain('Manage subscriptions');
  });
  it('Operational footer shows Manage subscriptions but no Unsubscribe', async () => {
    const r = await renderDocument(doc({ a: heading, l: footer }), brand, { messageClass: 'Operational' });
    expect(r.errors).toEqual([]);
    expect(r.html).toContain('{{ links.preferences }}');
    expect(r.html).toContain('Manage subscriptions');
    expect(r.html).not.toContain('{{ links.unsubscribe }}');
    expect(r.html).not.toMatch(/>\s*Unsubscribe\s*</);
  });
  it('a Marketing document without a footer block is an error; Operational is not', async () => {
    const d = doc({ a: heading });
    expect((await renderDocument(d, brand)).errors.length).toBeGreaterThan(0);
    expect((await renderDocument(d, brand, { messageClass: 'Marketing' })).errors.length).toBeGreaterThan(0);
    expect((await renderDocument(d, brand, { messageClass: 'Operational' })).errors).toEqual([]);
  });
  it('strips a script tag in text props from the output', async () => {
    const d = doc({ a: { type: 'text', props: { html: '<p>ok</p><script>alert(1)</script>' } }, l: footer });
    const r = await renderDocument(d, brand);
    expect(r.html).not.toMatch(/alert\(1\)/);
    expect(r.html).not.toMatch(/<script/i);
  });
  it('links are distinct http(s) urls in first-seen order, without footer token links', async () => {
    const d = doc({
      a: { type: 'button', props: { label: 'One', href: 'https://x.test/one' } },
      b: { type: 'button', props: { label: 'Two', href: 'https://x.test/two' } },
      c: { type: 'button', props: { label: 'One again', href: 'https://x.test/one' } },
      d: { type: 'text', props: { html: '<p><a href="https://x.test/three">3</a> <a href="mailto:a@b.test">m</a></p>' } },
      l: footer,
    });
    const r = await renderDocument(d, brand);
    expect(r.links).toEqual(['https://x.test/one', 'https://x.test/two', 'https://x.test/three']);
  });
  it('plain text is built from blocks and keeps links', async () => {
    const d = doc({
      a: heading, b: { type: 'text', props: { html: '<p>First para</p><p>Second <a href="https://x.test/t">link</a></p>' } },
      c: { type: 'image', props: { src: 'https://x.test/a.png', alt: 'Team photo' } },
      d: { type: 'button', props: { label: 'Go now', href: 'https://x.test/go' } }, l: footer,
    });
    const r = await renderDocument(d, brand);
    expect(r.text).toContain('Hello');
    expect(r.text).toContain('First para');
    expect(r.text).toContain('Team photo');
    expect(r.text).toContain('Go now: https://x.test/go');
    expect(r.text).toContain('https://x.test/t');
    expect(r.text).toContain('Example Co Ltd');
    expect(r.text).not.toMatch(/<[a-z]/i);
  });
  it('html block is kept as is', async () => {
    const r = await renderDocument(doc({ a: { type: 'html', props: { html: '<div id="raw">raw</div>' } }, l: footer }), brand);
    expect(r.html).toContain('id="raw"');
  });
});

describe('renderPlain', () => {
  it('wraps paragraphs, autolinks urls and returns text and links', () => {
    const r = renderPlain('Hi there,\n\nSee https://x.test/a and https://x.test/a again & https://y.test/b.\n\nThanks');
    expect(r.html).toContain('<p>');
    expect(r.html).toContain('<a href="https://x.test/a">');
    expect(r.html).toContain('&amp;');
    expect(r.text).toContain('https://x.test/a');
    expect(r.links).toEqual(['https://x.test/a', 'https://y.test/b']);
  });
  it('escapes html in the body', () => {
    expect(renderPlain('<script>x</script>').html).not.toContain('<script>');
  });
});
