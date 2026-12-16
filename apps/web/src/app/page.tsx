import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';

export default async function Root() {
  redirect((await getSession()) ? '/workspaces' : '/login');
}
