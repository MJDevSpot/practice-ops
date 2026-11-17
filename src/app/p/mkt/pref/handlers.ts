/** Preference centre (package 2.2): per-topic on/off, unsubscribe from all, resubscribe to all. Wrapped by publicRoute. */
import { applyUnsubscribe, preferences, savePreferences, WORDING } from '../../../../marketing/consent';
import type { Db } from '../../../../db/client';
import type { PublicHandler } from '../../../../public/route';
import { esc, formOf, linkError, loadBrand, page, prefHref, tokenFrom } from '../u/html';

async function render(db: Db, token: string, message?: string): Promise<Response> {
  const p = await preferences(db, token);
  const brand = await loadBrand(db);
  const action = esc(prefHref(token));
  const boxes = p.types.map((t) =>
    `<label><input type="checkbox" name="t_${esc(t.id)}"${t.state === 'in' ? ' checked' : ''}> ${esc(t.label)}</label>`).join('');
  return page('Manage subscriptions', `<h1>Manage subscriptions</h1><p>Email address: <strong>${esc(p.address)}</strong></p>
${message ? `<p class="msg">${esc(message)}</p>` : ''}
<form method="post" action="${action}"><input type="hidden" name="op" value="save">${boxes}<p><button type="submit">Save preferences</button></p></form>
<form method="post" action="${action}"><input type="hidden" name="op" value="unsubscribeAll"><button type="submit">${esc(WORDING.unsubscribeAll)}</button></form>
<form method="post" action="${action}"><input type="hidden" name="op" value="resubscribeAll"><button type="submit">${esc(WORDING.resubscribeAll)}</button></form>`, 200, brand);
}

/** GET: shows each active topic with its state. Changes nothing. */
export const preferencesGet: PublicHandler = async (req, h) => {
  const token = tokenFrom(req);
  const brand = await loadBrand(h.db);
  try {
    return await render(h.db, token);
  } catch (e) {
    return linkError(e, brand);
  }
};

/** POST: op=save (checkbox per topic), op=unsubscribeAll, op=resubscribeAll. Re-renders the page with a confirmation. */
export const preferencesPost: PublicHandler = async (req, h) => {
  const token = tokenFrom(req);
  const brand = await loadBrand(h.db);
  try {
    const f = await formOf(req);
    const op = f.get('op');
    if (op === 'unsubscribeAll') {
      await applyUnsubscribe(h.db, token, { scope: 'all', oneClick: false, now: h.now });
      return await render(h.db, token, 'You are unsubscribed from all Example Co marketing email.');
    }
    if (op === 'resubscribeAll') {
      await savePreferences(h.db, token, { types: {}, resubscribeAll: true, now: h.now });
      return await render(h.db, token, 'You are subscribed to Example Co marketing email again.');
    }
    const current = await preferences(h.db, token);
    const types = Object.fromEntries(current.types.map((t) => [t.id, f.get(`t_${t.id}`) === 'on']));
    await savePreferences(h.db, token, { types, now: h.now });
    return await render(h.db, token, 'Your preferences are saved.');
  } catch (e) {
    return linkError(e, brand);
  }
};
