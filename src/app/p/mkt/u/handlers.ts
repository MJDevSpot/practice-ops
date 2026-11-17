/** Unsubscribe page and RFC 8058 one-click endpoint (package 2.2). Handlers are wrapped by publicRoute in [token]/route.ts. */
import { applyUnsubscribe, preferences, resubscribe, WORDING } from '../../../../marketing/consent';
import type { PublicHandler } from '../../../../public/route';
import { esc, formOf, linkError, loadBrand, page, prefHref, tokenFrom, unsubHref } from './html';

const manage = (token: string) => `<p><a href="${esc(prefHref(token))}">Manage subscriptions</a></p>`;

function unsubscribeForms(token: string, address: string, types: { id: string; label: string; state: string }[]): string {
  const action = esc(unsubHref(token));
  const one = types.filter((t) => t.state === 'in').map((t) =>
    `<form method="post" action="${action}"><input type="hidden" name="op" value="unsubscribe"><input type="hidden" name="scope" value="${esc(t.id)}">
<button type="submit">${esc(WORDING.unsubscribeType(t.label))}</button></form>`).join('');
  return `<h1>Unsubscribe</h1><p>Email address: <strong>${esc(address)}</strong></p>
<form method="post" action="${action}"><input type="hidden" name="op" value="unsubscribe"><input type="hidden" name="scope" value="all">
<button type="submit">${esc(WORDING.unsubscribeAll)}</button></form>
${one ? `<p class="note">Or stop just one topic:</p>${one}` : ''}${manage(token)}`;
}

/** GET: shows the choices; changes nothing (link scanners fetch with GET). */
export const unsubscribeGet: PublicHandler = async (req, h) => {
  const token = tokenFrom(req);
  const brand = await loadBrand(h.db);
  try {
    const p = await preferences(h.db, token);
    return page('Unsubscribe', unsubscribeForms(token, p.address, p.types), 200, brand);
  } catch (e) {
    return linkError(e, brand);
  }
};

/** POST: `List-Unsubscribe=One-Click` unsubscribes from all (no session, idempotent); the page's own forms unsubscribe or resubscribe. */
export const unsubscribePost: PublicHandler = async (req, h) => {
  const token = tokenFrom(req);
  const brand = await loadBrand(h.db);
  try {
    const f = await formOf(req);
    if (f.get('List-Unsubscribe') === 'One-Click') {
      await applyUnsubscribe(h.db, token, { scope: 'all', oneClick: true, now: h.now });
      return new Response('Unsubscribed.', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    }
    const scope = f.get('scope') || 'all';
    const p0 = await preferences(h.db, token);
    const label = scope === 'all' ? null : p0.types.find((t) => t.id === scope)?.label ?? null;
    if (f.get('op') === 'resubscribe') {
      await resubscribe(h.db, token, { scope, now: h.now });
      const what = label ? `“${esc(label)}”` : 'Example Co marketing email';
      return page('Subscribed again', `<h1>You are subscribed again</h1><p class="msg">You will receive ${what} at <strong>${esc(p0.address)}</strong>.</p>${manage(token)}`, 200, brand);
    }
    await applyUnsubscribe(h.db, token, { scope, oneClick: false, now: h.now });
    const what = label ? `“${esc(label)}”` : 'all Example Co marketing email';
    const resub = label ? WORDING.resubscribeType(label) : WORDING.resubscribeAll;
    return page('Unsubscribed', `<h1>You are unsubscribed</h1><p class="msg"><strong>${esc(p0.address)}</strong> will no longer receive ${what}.</p>
<p class="note">Changed your mind?</p><form method="post" action="${esc(unsubHref(token))}"><input type="hidden" name="op" value="resubscribe">
<input type="hidden" name="scope" value="${esc(scope)}"><button type="submit">${esc(resub)}</button></form>${manage(token)}`, 200, brand);
  } catch (e) {
    return linkError(e, brand);
  }
};
