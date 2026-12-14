import type { ReactNode } from 'react';
import { logout } from '@/app/login/actions';
import { AppShell } from '@/components/AppShell';
import { getAuthenticatedSession } from '@/lib/api';

export default async function ToolsLayout({ children }: { children: ReactNode }) {
  const session = await getAuthenticatedSession();
  if (!session.tool) return <AppShell session={session}>{children}</AppShell>;

  return <div className="customer-tool">
    <header className="customer-tool-header">
      <strong>SeedingSys</strong>
      <form action={logout}><button type="submit" className="sm">Đăng xuất</button></form>
    </header>
    <main className="main">{children}</main>
  </div>;
}
