import { redirect } from 'next/navigation';

export const metadata = { title: 'CRM' };

/** The CRM home is the deal board (package 1.9). */
export default function Crm() {
  redirect('/crm/pipeline');
}
