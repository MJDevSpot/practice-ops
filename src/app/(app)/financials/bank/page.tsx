import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { LinkInvoiceControl } from '@/components/receivables';
import { MatchControl, SyncBankButton, type BankTxn } from '@/components/bank-match';
import { Card, cx, EmptyState, PageHeader, RecordLink, Stat, StatusBadge } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { bank, close, core, has, invoices, today } from '@/services';

export const metadata = { title: 'Bank' };

export default async function Page({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const ctx = await screenCtx();
  const { period } = await searchParams;
  if (!has(ctx, 'bank.view')) {
    return <><PageHeader title="Bank" /><Card><EmptyState title="You do not have access to bank transactions">Ask someone who manages users for the “View bank transactions” permission.</EmptyState></Card></>;
  }
  const ym = period && /^\d{4}-\d{2}$/.test(period) ? period : core.monthOf(today(ctx));
  const data = await bank.listBank(ctx, { period: ym });
  const rec = await invoices.listReceivables(ctx, { period: ym });
  const canMatch = has(ctx, 'bank.match');
  const prev = core.monthOf(core.addDays(core.monthStart(ym), -1));
  const next = core.monthOf(core.addDays(core.monthEnd(ym), 1));
  const owed = Math.abs(data.accounts.filter((a) => a.Kind === 'credit').reduce((n, a) => n + a.CurrentBalance, 0));
  const synced = data.accounts.map((a) => a.LastSyncDate).filter(Boolean).sort().at(-1);

  return (
    <>
      <PageHeader eyebrow={<Link href={`/financials?period=${ym}`} className="hover:underline">Monthly close</Link>} title={`Bank: ${close.monthLabel(ym)}`}
        lead="A read-only copy of Mercury. Match each payment received to the contract it was collected for. Spending is categorized in Mercury Books and needs nothing here. Practice Ops cannot move money."
        actions={<>
          <Link href="/financials/bank/customers" className="rounded-md border border-rule px-3 py-2 text-[14px] font-semibold text-ink-soft hover:border-ink/40">Map Mercury customers</Link>
          <Link href={`/financials/bank?period=${prev}`} className="rounded-md border border-rule px-3 py-2 text-[14px] font-semibold text-ink-soft hover:border-ink/40">Earlier</Link>
          {next <= core.monthOf(today(ctx)) && <Link href={`/financials/bank?period=${next}`} className="rounded-md border border-rule px-3 py-2 text-[14px] font-semibold text-ink-soft hover:border-ink/40">Later</Link>}
          {has(ctx, 'integrations.manageMercury') && <SyncBankButton configured={data.configured} />}
        </>} />

      {!data.connected ? (
        <Card><EmptyState title={data.configured ? 'Mercury is ready to sync' : 'Mercury is not connected yet'}>
          {data.configured ? 'Press “Sync now” to pull accounts and transactions. Nothing is changed in Mercury.'
            : 'Add a read-only Mercury API token as MERCURY_API_TOKEN in the production environment in Vercel, redeploy, and then press “Sync now”.'}
        </EmptyState></Card>
      ) : (
        <>
          <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
            <Stat label="Money in" value={fmtMoney(data.totals.moneyIn, true)} sub="Posted this month" />
            <Stat label="Money out" value={fmtMoney(data.totals.moneyOut, true)} sub="Card payments counted once" />
            <Stat label="To match" value={String(data.totals.unmatched)} tone={data.totals.unmatched > 0 ? 'negative' : undefined} sub={data.totals.pending ? `${data.totals.pending} pending, not counted` : 'Payments received'} />
            <Stat label="Balance now" value={fmtMoney(data.accounts.filter((a) => a.Kind !== 'credit').reduce((n, a) => n + a.CurrentBalance, 0), true)} sub={owed ? `${fmtMoney(owed, true)} owed on the card` : synced ? `Synced ${new Date(synced).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: ctx.actor.timeZone })}` : undefined} />
          </Card>

          {data.collectedByContract.length > 0 && (
            <p className="mb-4 text-[14px] text-ink-soft">Collected this month: {data.collectedByContract.map((c, i) => <span key={c.contractId}>{i > 0 && ', '}<RecordLink href={`/contracts/${c.contractId}`}>{c.contract}</RecordLink> <span className="num">{fmtMoney(c.gross, true)}</span>{c.fee > 0 && <span> ({fmtMoney(c.fee, true)} card fees)</span>}</span>)}. Collected cash is not revenue; revenue is earned on the contract schedule.</p>
          )}

          <Card className="overflow-hidden">
            {data.transactions.length === 0 ? <EmptyState title="No transactions this month">Nothing in Mercury is dated in {close.monthLabel(ym)}. Sync again if you expect some.</EmptyState> : (
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className="th">Date</th><th className="th">Counterparty</th><th className="th text-right">Amount</th><th className="th">Matched to</th><th className="th text-right"><span className="sr-only">Match</span></th></tr></thead>
                  <tbody>
                    {data.transactions.map((t) => (
                      <tr key={t.Id} className="row">
                        <td className="td num whitespace-nowrap text-ink-soft">{t.TransactionDate.slice(5)}</td>
                        <td className="td">
                          <div className="font-semibold">{t.Counterparty ?? t.BankDescription ?? 'Unknown'}</div>
                          <div className="text-[13px] text-ink-soft">{[t.AccountName, t.BankCategory, t.Note].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td className={cx('td num whitespace-nowrap text-right font-semibold', t.Amount < 0 && 'text-ink-soft')}>{t.Amount < 0 ? '−' : ''}{fmtMoney(Math.abs(t.Amount))}</td>
                        <td className="td">
                          {t.Status !== 'Posted' ? <StatusBadge status={t.Status} />
                            : t.ContractId ? <RecordLink href={`/contracts/${t.ContractId}`}>{t.ContractName}</RecordLink>
                            : t.ExpenseId ? <span>{t.ExpenseName}</span>
                            : t.Reason ? <span>{t.Reason}</span>
                            : t.needsMatch ? <span className="font-semibold text-signal">Needs a contract</span> : <span className="text-ink-soft">In Mercury Books</span>}
                          {t.InvoiceNumber && <span className="ml-2 text-[12px] text-ink-soft">· invoice {t.InvoiceNumber}</span>}
                          {t.MatchSource === 'Rule' && <span className="ml-2 text-[12px] text-ink-soft">by rule</span>}
                        </td>
                        <td className="td text-right"><MatchControl txn={t as unknown as BankTxn} options={data.options} canMatch={canMatch} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <section id="receivables" className="mt-10">
        <h2 className="mb-3 text-[22px] text-ink">Receivables</h2>
        {!rec.synced ? (
          <Card><EmptyState title="No invoices yet">Invoices come from Mercury invoicing on the next sync. Once they arrive, each one is linked to a contract here.</EmptyState></Card>
        ) : (
          <>
            {rec.amountsHidden && <p className="mb-3 text-[14px] text-ink-soft">Amounts are hidden. You need the “View revenue” permission to see them.</p>}
            <Card className="mb-6 overflow-hidden">
              {rec.contracts.length === 0 ? <EmptyState title="No contracts with invoices">Nothing is linked to a contract for {close.monthLabel(ym)}.</EmptyState> : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr><th className="th">Contract</th>{!rec.amountsHidden && <><th className="th text-right">Earned</th><th className="th text-right">Invoiced</th><th className="th text-right">Collected</th><th className="th text-right">Card fees</th></>}</tr></thead>
                    <tbody>
                      {rec.contracts.map((c) => (
                        <tr key={c.contractId} className="row">
                          <td className="td"><RecordLink href={`/contracts/${c.contractId}`}>{c.contract}</RecordLink></td>
                          {!rec.amountsHidden && <>
                            <td className="td num text-right">{fmtMoney(c.earned)}</td>
                            <td className="td num text-right">{fmtMoney(c.invoiced)}</td>
                            <td className="td num text-right">{fmtMoney(c.collected)}</td>
                            <td className="td num text-right text-ink-soft">{fmtMoney(c.cardFees)}</td>
                          </>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
            <h3 className="mb-2 text-[17px] text-ink">Open invoices</h3>
            <Card className="overflow-hidden">
              {rec.open.length === 0 ? <EmptyState title="No open invoices">Every synced invoice is paid or closed.</EmptyState> : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr><th className="th">Invoice</th><th className="th">Customer</th><th className="th">Contract</th>{!rec.amountsHidden && <th className="th text-right">Amount</th>}<th className="th">Due</th><th className="th text-right">Age</th></tr></thead>
                    <tbody>
                      {rec.open.map((i) => (
                        <tr key={i.Id} className="row">
                          <td className="td num whitespace-nowrap font-semibold">{i.InvoiceNumber}</td>
                          <td className="td">{i.CustomerName}</td>
                          <td className="td">
                            {i.ContractId ? <RecordLink href={`/contracts/${i.ContractId}`}>{i.ContractName}</RecordLink>
                              : canMatch ? <LinkInvoiceControl invoiceId={i.Id} contracts={data.options.contracts} />
                              : <span className="font-semibold text-signal">Not linked</span>}
                          </td>
                          {!rec.amountsHidden && <td className="td num text-right">{fmtMoney(i.Amount)}</td>}
                          <td className="td num whitespace-nowrap text-ink-soft">{i.DueDate ?? '—'}</td>
                          <td className="td num whitespace-nowrap text-right">
                            {i.ageDays} days
                            {i.overdue && <div className="text-[12px] font-semibold text-signal">Overdue {i.daysOverdue} days</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        )}
      </section>
    </>
  );
}
