'use client';

import { Check } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useOptimistic, useState, useTransition } from 'react';
import { setSettingAction, toggleGroupAction, togglePermissionAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button, cx } from '@/components/ui';

export function SettingControl({ name, value, options, disabled, label }: { name: string; value: boolean | number | string; options?: { value: string; label: string }[]; disabled: boolean; label: string }) {
  const act = useAct();
  const [, start] = useTransition();
  const [v, setV] = useOptimistic(value);
  const save = (next: boolean | number | string) => start(async () => { setV(next); await act(setSettingAction(name, next)); });
  if (options) {
    return (
      <select aria-label={label} disabled={disabled} value={String(v)} className="field w-36" onChange={(e) => save(typeof value === 'number' ? Number(e.target.value) : e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    );
  }
  return (
    <button role="switch" aria-checked={!!v} aria-label={label} disabled={disabled} onClick={() => save(!v)}
      className={cx('relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50', v ? 'bg-navy' : 'bg-rule')}>
      <span className={cx('absolute top-0.5 size-5 rounded-full bg-surface shadow transition-[left]', v ? 'left-[22px]' : 'left-0.5')} />
      <span className="sr-only">{v ? 'On' : 'Off'}</span>
    </button>
  );
}

/** Granting or revoking a permission is a human decision, so it asks for an explicit confirmation in Gold. */
export function PermissionToggle({ user, userName, permission, label, on }: { user: string; userName: string; permission: string; label: string; on: boolean }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button role="checkbox" aria-checked={on} aria-label={`${label} for ${userName}`}
          className={cx('inline-flex size-6 items-center justify-center rounded border transition-colors', on ? 'border-ink bg-navy text-white' : 'border-rule bg-surface hover:border-ink/50')}>
          {on && <Check className="size-4" aria-hidden />}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-[22vh] z-50 w-[min(440px,calc(100vw-2rem))] -translate-x-1/2 animate-rise rounded-xl border border-rule bg-surface p-6 shadow-pop">
          <Dialog.Title className="font-display text-[20px] font-extrabold text-ink">{on ? 'Revoke' : 'Grant'} “{label}”?</Dialog.Title>
          <Dialog.Description className="mt-2 text-[15px] text-ink-soft">
            {on ? `${userName} will lose this permission on every screen, export and agent tool.` : `${userName} will hold this permission on every screen, export and agent tool.`} The change is recorded in the audit log.
          </Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Dialog.Close asChild><Button variant="ghost">Cancel</Button></Dialog.Close>
            <Button variant="decision" disabled={pending} onClick={() => start(async () => { await act(togglePermissionAction(user, permission, !on), on ? 'Permission revoked' : 'Permission granted'); setOpen(false); })}>
              Confirm
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Turning a whole permission group on or off for one person. A human decision, confirmed like a single permission. */
export function GroupToggle({ user, userName, group, description, on, customised }: { user: string; userName: string; group: string; description: string; on: boolean; customised: boolean }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button role="switch" aria-checked={on} aria-label={`${group} group for ${userName}`}
          className={cx('relative h-6 w-11 shrink-0 rounded-full transition-colors', on ? 'bg-navy' : 'bg-rule')}>
          <span className={cx('absolute top-0.5 size-5 rounded-full bg-surface shadow transition-[left]', on ? 'left-[22px]' : 'left-0.5')} />
          <span className="sr-only">{on ? (customised ? 'On, with changes' : 'On') : 'Off'}</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-[22vh] z-50 w-[min(460px,calc(100vw-2rem))] -translate-x-1/2 animate-rise rounded-xl border border-rule bg-surface p-6 shadow-pop">
          <Dialog.Title className="font-display text-[20px] font-extrabold text-ink">Turn {group} {on ? 'off' : 'on'} for {userName}?</Dialog.Title>
          <Dialog.Description className="mt-2 text-[15px] text-ink-soft">
            {description}{' '}
            {on ? `${userName} will lose every ${group} permission that no other group of theirs gives.` : `${userName} will get every ${group} permission. You can turn single ones off afterwards.`} The change is recorded in the audit log.
          </Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Dialog.Close asChild><Button variant="ghost">Cancel</Button></Dialog.Close>
            <Button variant="decision" disabled={pending} onClick={() => start(async () => { await act(toggleGroupAction(user, group, !on), on ? `${group} turned off` : `${group} turned on`); setOpen(false); })}>
              Confirm
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
