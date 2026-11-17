'use client';

import type { TriggerSpec } from '../../automation/types';
import { Button } from '../ui';
import type { BuilderOptions } from './options';
import { DEFAULT_WINDOW, hourLabel, isSegmentTriggered, WEEKDAYS, type JourneySettingsState } from './settings-model';

const HOURS = Array.from({ length: 25 }, (_, h) => h * 60);

/** Checkbox group used for the suppression lists and segments. */
function Checks({ legend, options, value, onChange, none }: { legend: string; options: { id: string; name: string }[]; value: string[]; onChange: (v: string[]) => void; none: string }) {
  return (
    <fieldset>
      <legend className="label">{legend}</legend>
      {options.length === 0 ? <p className="text-[14px] text-ink-soft">{none}</p> : (
        <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-rule p-2">
          {options.map((o) => (
            <label key={o.id} className="flex items-center gap-2 text-[14px]">
              <input type="checkbox" checked={value.includes(o.id)} onChange={(e) => onChange(e.target.checked ? [...value, o.id] : value.filter((x) => x !== o.id))} />{o.name}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

/**
 * The journey settings that make it "set it and let people leave on their own": exits (reply, meeting booked, deal created, for the
 * person or the whole company), send days and hours, pause dates, leaving when no longer matching, more than one suppression list or
 * segment, and the campaign. Everything is saved with "Save triggers and settings".
 */
export function JourneySettings({ state, onChange, triggers, opts, campaignId, onCampaign, readOnly }: {
  state: JourneySettingsState; onChange: (s: JourneySettingsState) => void; triggers: TriggerSpec[]; opts: BuilderOptions;
  campaignId: string; onCampaign: (id: string) => void; readOnly: boolean;
}) {
  const set = (p: Partial<JourneySettingsState>) => onChange({ ...state, ...p });
  const setExit = (k: keyof JourneySettingsState['exits'], v: boolean) => set({ exits: { ...state.exits, [k]: v } });
  const win = state.window;
  const anyExit = state.exits.reply || state.exits.meeting || state.exits.dealCreated;
  const segmentTriggered = isSegmentTriggered(triggers);
  return (
    <div className="space-y-6">
      <fieldset disabled={readOnly} className="space-y-3">
        <legend className="mb-1 text-[16px] font-semibold text-ink">People leave on their own when</legend>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={state.exits.reply} onChange={(e) => setExit('reply', e.target.checked)} />They reply</label>
        {state.exits.reply && (
          <div className="ml-6">
            <label className="label" htmlFor="x-reply">Which replies count</label>
            <select id="x-reply" className="field max-w-xs" value={state.onReply} onChange={(e) => set({ onReply: e.target.value as 'email' | 'text' | 'any' })}>
              <option value="any">An email or a text</option><option value="email">An email</option><option value="text">A text</option>
            </select>
            <fieldset className="mt-3">
              <legend className="label">What counts as a reply</legend>
              <label className="flex items-start gap-2 text-[14px]">
                <input type="radio" name="x-match" className="mt-1" checked={state.replyMatch !== 'AnyInbound'} onChange={() => set({ replyMatch: 'Thread' })} />
                <span>Only replies to this journey&apos;s emails
                  <span className="block text-[13px] text-ink-soft">A reply to one of the emails this journey sent them, or a text back to the number it texted. Other emails from them do not count.</span></span>
              </label>
              <label className="mt-1 flex items-start gap-2 text-[14px]">
                <input type="radio" name="x-match" className="mt-1" checked={state.replyMatch === 'AnyInbound'} onChange={() => set({ replyMatch: 'AnyInbound' })} />
                <span>Any email or text from the person
                  <span className="block text-[13px] text-ink-soft">Anything they send after they entered counts, even about something else.</span></span>
              </label>
            </fieldset>
          </div>
        )}
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={state.exits.meeting} onChange={(e) => setExit('meeting', e.target.checked)} />They book a meeting</label>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={state.exits.dealCreated} onChange={(e) => setExit('dealCreated', e.target.checked)} />A deal is created for them</label>
        {anyExit && (
          <div>
            <label className="label" htmlFor="x-who">When it happens, take out</label>
            <select id="x-who" className="field max-w-xs" value={state.exits.companyWide ? 'company' : 'person'} onChange={(e) => setExit('companyWide', e.target.value === 'company')}>
              <option value="person">Just that person</option><option value="company">Everyone at their company</option>
            </select>
          </div>
        )}
        <label className={`flex items-center gap-2 text-[15px] ${segmentTriggered ? '' : 'text-ink-soft'}`}>
          <input type="checkbox" disabled={!segmentTriggered} checked={segmentTriggered && state.leaveWhenNoLongerMatching} onChange={(e) => set({ leaveWhenNoLongerMatching: e.target.checked })} />
          They no longer match the segment they joined from
        </label>
        {!segmentTriggered && <p className="ml-6 text-[13px] text-ink-soft">Only for a journey that starts when someone enters a segment.</p>}
      </fieldset>

      <fieldset disabled={readOnly} className="space-y-3">
        <legend className="mb-1 text-[16px] font-semibold text-ink">When emails may go out</legend>
        <label className="flex items-center gap-2 text-[15px]">
          <input type="checkbox" checked={!!win} onChange={(e) => set({ window: e.target.checked ? { ...DEFAULT_WINDOW } : null })} />Only send on certain days and hours
        </label>
        {win && (
          <div className="ml-6 space-y-3">
            <fieldset>
              <legend className="label">Days</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {WEEKDAYS.map(([d, name]) => (
                  <label key={d} className="flex items-center gap-1.5 text-[14px]">
                    <input type="checkbox" checked={win.days.includes(d)} onChange={(e) => set({ window: { ...win, days: e.target.checked ? [...win.days, d].sort() : win.days.filter((x) => x !== d) } })} />{name}
                  </label>
                ))}
              </div>
              {win.days.length === 0 && <p role="alert" className="mt-1 text-[13px] text-signal">Choose at least one day.</p>}
            </fieldset>
            <div className="flex flex-wrap gap-3">
              <div>
                <label className="label" htmlFor="x-from">From</label>
                <select id="x-from" className="field" value={win.startMinute} onChange={(e) => set({ window: { ...win, startMinute: Number(e.target.value) } })}>
                  {HOURS.slice(0, 24).map((m) => <option key={m} value={m}>{hourLabel(m)}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="x-to">Until</label>
                <select id="x-to" className="field" value={win.endMinute} onChange={(e) => set({ window: { ...win, endMinute: Number(e.target.value) } })}>
                  {HOURS.slice(1).map((m) => <option key={m} value={m}>{hourLabel(m)}</option>)}
                </select>
              </div>
            </div>
            <p className="text-[13px] text-ink-soft">In each person&apos;s own time zone. An email that comes due outside this waits for the next opening; nothing is skipped.</p>
          </div>
        )}
        <div>
          <h3 className="label">Pause dates</h3>
          <p className="mb-2 text-[13px] text-ink-soft">No emails go out on these dates (both ends included). They wait and go out afterwards.</p>
          {state.pauses.length === 0 && <p className="mb-2 text-[14px] text-ink-soft">No pauses.</p>}
          <ul className="space-y-2">
            {state.pauses.map((p, i) => (
              <li key={i} className="flex flex-wrap items-end gap-2">
                <div><label className="label" htmlFor={`x-pf-${i}`}>From</label>
                  <input id={`x-pf-${i}`} type="date" className="field" value={p.from} onChange={(e) => set({ pauses: state.pauses.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)) })} /></div>
                <div><label className="label" htmlFor={`x-pt-${i}`}>To</label>
                  <input id={`x-pt-${i}`} type="date" className="field" value={p.to} onChange={(e) => set({ pauses: state.pauses.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)) })} /></div>
                <Button variant="ghost" onClick={() => set({ pauses: state.pauses.filter((_, j) => j !== i) })} aria-label={`Remove pause ${i + 1}`}>Remove</Button>
              </li>
            ))}
          </ul>
          <Button className="mt-2" onClick={() => set({ pauses: [...state.pauses, { from: '', to: '' }] })} disabled={state.pauses.length >= 50}>Add a pause</Button>
        </div>
      </fieldset>

      <fieldset disabled={readOnly} className="space-y-3">
        <legend className="mb-1 text-[16px] font-semibold text-ink">Never start people who are</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <Checks legend="On any of these lists" options={opts.lists} value={state.suppressionListIds} onChange={(v) => set({ suppressionListIds: v.slice(0, 20) })} none="There are no lists yet." />
          <Checks legend="In any of these segments" options={opts.segments} value={state.suppressionSegmentIds} onChange={(v) => set({ suppressionSegmentIds: v.slice(0, 20) })} none="There are no segments yet." />
        </div>
      </fieldset>

      <fieldset disabled={readOnly}>
        <legend className="mb-1 text-[16px] font-semibold text-ink">Campaign</legend>
        <label className="label" htmlFor="x-camp">Report this journey under</label>
        <select id="x-camp" className="field max-w-sm" value={campaignId} onChange={(e) => onCampaign(e.target.value)}>
          <option value="">No campaign</option>{opts.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <p className="mt-1 text-[13px] text-ink-soft">People who are sent an email become members of the campaign. Adding a journey to a campaign sends nothing.</p>
      </fieldset>
    </div>
  );
}
