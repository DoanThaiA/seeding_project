import type { ReactNode } from 'react';
import { AppShell } from '@/components/AppShell';
import { getSession } from '@/lib/api';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  return <AppShell session={session}>{children}</AppShell>;
}
