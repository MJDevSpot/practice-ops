'use client';

import type { Step } from '../../automation/types';
import type { BuilderOptions, Opt } from './options';
import { RuleEditor } from './rule-editor';
import { formatDuration } from './graph';

type Cfg = Record<string, unknown>;
const WEB_EVENTS = ['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'Booking', 'Custom', 'EmailOpen', 'EmailReply', 'TextReply', 'TextClick'];
const str = (v: unknown) => (v == null ? '' : String(v));

function Pick({ id, label, value, options, onChange, blank = 'Choose one' }: { id: string; label: string; value: unknown; options: Opt[]; onChange: (v: string) => void; blank?: string }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <select id={id} className="field" value={str(value)} onChange={(e) => onChange(e.target.value)}>
        <option value="">{blank}</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        {value && !options.some((o) => o.id === value) ? <option value={str(value)}>{str(value)} (not visible to you)</option> : null}
      </select>
    </div>
  );
}
function Text({ id, label, value, onChange, type = 'text', help }: { id: string; label: string; value: unknown; onChange: (v: string) => void; type?: string; help?: string }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} type={type} className="field" value={str(value)} onChange={(e) => onChange(e.target.value)} />
      {help && <p className="mt-1 text-[13px] text-ink-soft">{help}</p>}
    </div>
  );
}

/** The event match fields used by both wait_for_event and the event.received trigger. */
export function MatchFields({ id, match, onChange, opts }: { id: string; match: Cfg; onChange: (m: Cfg) => void; opts: BuilderOptions }) {
  const set = (k: string, v: string) => { const m = { ...match }; if (v) m[k] = v; else delete m[k]; if (k === 'type' && v !== 'TextReply') delete m.contains; onChange(m); };
  return (
    <div className="space-y-3">
      <div>
        <label className="label" htmlFor={`${id}-type`}>Event</label>
        <select id={`${id}-type`} className="field" value={str(match.type)} onChange={(e) => set('type', e.target.value)}>
          <option value="">Choose an event</option>
          {WEB_EVENTS.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      {match.type === 'TextReply' && (
        <div>
          <label className="label" htmlFor={`${id}-contains`}>Reply contains (optional)</label>
          <input id={`${id}-contains`} className="field" maxLength={160} value={str(match.contains)} onChange={(e) => set('contains', e.target.value)} />
          <p className="mt-1 text-[13px] text-ink-soft">Matches replies that include these words, in any case. Up to 160 characters.</p>
        </div>
      )}
      <Text id={`${id}-name`} label="Event name (optional)" value={match.name} onChange={(v) => set('name', v)} />
      <Text id={`${id}-path`} label="Page path starts with (optional)" value={match.pathPrefix} onChange={(v) => set('pathPrefix', v)} />
      <Pick id={`${id}-form`} label="Form (optional)" value={match.formId} options={opts.forms} blank="Any form" onChange={(v) => set('formId', v)} />
      <Pick id={`${id}-email`} label="Email (optional)" value={match.emailId} options={opts.emails} blank="Any email" onChange={(v) => set('emailId', v)} />
    </div>
  );
}

/** The inspector for one step: a form for its type's config, plus where a branch's yes/no go is shown in the flow itself. */
export function StepForm({ step, subjectType, opts, readOnly, onConfig }: { step: Step; subjectType: 'Contact' | 'Deal' | 'Account'; opts: BuilderOptions; readOnly: boolean; onConfig: (c: Cfg) => void }) {
  const c: Cfg = step.config ?? {};
  const set = (k: string, v: unknown) => onConfig({ ...c, [k]: v });
  const id = `sf-${step.id}`;
  const fields = opts.fields[subjectType];
  const dateFields = fields.filter((f) => f.kind === 'Date' || f.kind === 'DateTime');
  let body: React.ReactNode;
  switch (step.type) {
    case 'wait': {
      const until = typeof c.untilField === 'string';
      body = (
        <>
          <div>
            <label className="label" htmlFor={`${id}-mode`}>Wait</label>
            <select id={`${id}-mode`} className="field" value={until ? 'until' : 'for'} onChange={(e) => onConfig(e.target.value === 'until' ? { untilField: dateFields[0]?.name ?? '', offsetMinutes: 0 } : { minutes: 1440 })}>
              <option value="for">For a length of time</option><option value="until">Until a date on the record</option>
            </select>
          </div>
          {until ? (
            <>
              <div>
                <label className="label" htmlFor={`${id}-until`}>Date field</label>
                <select id={`${id}-until`} className="field" value={str(c.untilField)} onChange={(e) => set('untilField', e.target.value)}>
                  {dateFields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
                </select>
              </div>
              <Text id={`${id}-off`} type="number" label="Minutes after the date (negative for before)" value={c.offsetMinutes ?? 0} onChange={(v) => set('offsetMinutes', v === '' ? 0 : Number(v))} />
            </>
          ) : <Text id={`${id}-min`} type="number" label="Minutes" value={c.minutes} help={`1 to 525,600. A day is 1,440.${Number(c.minutes) > 0 ? ` Currently ${formatDuration(Number(c.minutes))}.` : ''}`} onChange={(v) => set('minutes', v === '' ? '' : Number(v))} />}
        </>
      );
      break;
    }
    case 'wait_for_event':
      body = (
        <>
          <MatchFields id={id} match={(c.match as Cfg) ?? {}} onChange={(m) => set('match', m)} opts={opts} />
          <Text id={`${id}-to`} type="number" label="Give up after (minutes)" value={c.timeoutMinutes} help="If the event has not happened by then, the contact takes the no path." onChange={(v) => set('timeoutMinutes', v === '' ? '' : Number(v))} />
        </>
      );
      break;
    case 'branch':
      body = <RuleEditor id={id} rule={(c.rule as Cfg) ?? null} fields={fields} onChange={(r) => set('rule', r ?? {})} />;
      break;
    case 'send_email':
      body = <Pick id={`${id}-email`} label="Email" value={c.emailId} options={opts.emails} onChange={(v) => set('emailId', v)} />;
      break;
    case 'send_text': {
      const t = opts.textTemplates.find((x) => x.id === c.templateId);
      body = (
        <>
          <Pick id={`${id}-text`} label="Text template (Ready templates only)" value={c.templateId} options={opts.textTemplates} onChange={(v) => set('templateId', v)} />
          {opts.textTemplates.length === 0 && <p className="text-[13px] text-ink-soft">No text template is Ready yet. Write one under Text templates and mark it ready.</p>}
          {t && <p className="whitespace-pre-wrap rounded-lg bg-cloud p-3 text-[14px] text-ink">{t.body}</p>}
          <p className="text-[13px] text-ink-soft">Skipped for people without text consent or who already got this text on this journey; the journey carries on.</p>
        </>
      );
      break;
    }
    case 'set_field':
      body = (
        <>
          <div>
            <label className="label" htmlFor={`${id}-field`}>Field</label>
            <select id={`${id}-field`} className="field" value={str(c.field)} onChange={(e) => set('field', e.target.value)}>
              <option value="">Choose a field</option>
              {fields.filter((f) => f.settable).map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
            </select>
          </div>
          <Text id={`${id}-value`} label="New value" value={c.value} help="Plain text, or a template such as {{ contact.FirstName }}." onChange={(v) => set('value', v)} />
        </>
      );
      break;
    case 'create_task':
      body = (
        <>
          <Text id={`${id}-title`} label="Task title" value={c.title} onChange={(v) => set('title', v)} />
          <div>
            <label className="label" htmlFor={`${id}-owner`}>Assign to</label>
            <select id={`${id}-owner`} className="field" value={str(c.ownerRole)} onChange={(e) => set('ownerRole', e.target.value)}>
              <option value="record_owner">The record owner</option><option value="automation_owner">The person who activated this</option>
              {opts.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
          <Text id={`${id}-due`} type="number" label="Due in (minutes)" value={c.dueInMinutes} onChange={(v) => set('dueInMinutes', v === '' ? '' : Number(v))} />
        </>
      );
      break;
    case 'create_deal': {
      const stages = opts.stages.filter((s) => !c.pipelineId || s.pipelineId === c.pipelineId);
      body = (
        <>
          <Text id={`${id}-name`} label="Deal name" value={c.name} onChange={(v) => set('name', v)} />
          <Pick id={`${id}-pipe`} label="Pipeline" value={c.pipelineId} options={opts.pipelines} onChange={(v) => onConfig({ ...c, pipelineId: v, stageId: '' })} />
          <Pick id={`${id}-stage`} label="Stage" value={c.stageId} options={stages} onChange={(v) => set('stageId', v)} />
          <Text id={`${id}-amt`} type="number" label="Amount (dollars, optional)" value={typeof c.amountCents === 'number' ? c.amountCents / 100 : ''}
            onChange={(v) => { const n = { ...c }; if (v === '') delete n.amountCents; else n.amountCents = Math.round(Number(v) * 100); onConfig(n); }} />
        </>
      );
      break;
    }
    case 'notify': {
      const ids = Array.isArray(c.userIds) ? (c.userIds as string[]) : [];
      const mode = ids.length ? 'users' : 'role';
      body = (
        <>
          <div>
            <label className="label" htmlFor={`${id}-who`}>Tell</label>
            <select id={`${id}-who`} className="field" value={mode === 'users' ? 'users' : str(c.ownerRole || 'record_owner')}
              onChange={(e) => onConfig({ message: c.message ?? '', ...(e.target.value === 'users' ? { userIds: opts.users.slice(0, 1).map((u) => u.id) } : { ownerRole: e.target.value }) })}>
              <option value="record_owner">The record owner</option><option value="automation_owner">The person who activated this</option><option value="users">Chosen people</option>
            </select>
          </div>
          {mode === 'users' && (
            <fieldset>
              <legend className="label">People</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {opts.users.map((u) => (
                  <label key={u.id} className="flex items-center gap-2 text-[14px]">
                    <input type="checkbox" checked={ids.includes(u.id)} onChange={(e) => set('userIds', e.target.checked ? [...ids, u.id] : ids.filter((x) => x !== u.id))} />{u.name}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <Text id={`${id}-msg`} label="Message" value={c.message} onChange={(v) => set('message', v)} />
        </>
      );
      break;
    }
    case 'webhook':
      body = (
        <>
          <Text id={`${id}-url`} type="url" label="URL (https only)" value={c.url} onChange={(v) => set('url', v)} />
          <div>
            <label className="label" htmlFor={`${id}-body`}>Body template (optional)</label>
            <textarea id={`${id}-body`} className="field min-h-24 font-mono text-[13px]" value={str(c.bodyTemplate)} onChange={(e) => set('bodyTemplate', e.target.value)} />
          </div>
        </>
      );
      break;
    case 'list_add': case 'list_remove':
      body = <Pick id={`${id}-list`} label="List" value={c.listId} options={opts.lists} onChange={(v) => set('listId', v)} />;
      break;
    case 'sequence_enroll': case 'sequence_exit':
      body = <Pick id={`${id}-seq`} label="Sequence" value={c.sequenceId} options={opts.sequences} onChange={(v) => set('sequenceId', v)} />;
      break;
    default:
      body = <p className="text-[14px] text-ink-soft">The contact or record leaves the flow here and the run is marked Completed.</p>;
  }
  return <fieldset disabled={readOnly} className="space-y-3 disabled:opacity-70">{body}</fieldset>;
}
