import type { ReactNode } from 'react';
import { ALL_CUSTOMER_TOOLS } from '@seedingsys/contracts';
import { logout } from '@/app/login/actions';
import { AppShell } from '@/components/AppShell';
import { NavLink } from '@/components/client';
import { getAuthenticatedSession } from '@/lib/api';

export default async function ToolsLayout({ children }: { children: ReactNode }) {
  const session = await getAuthenticatedSession();
  if (!session.tool) return <AppShell session={session}>{children}</AppShell>;

  return <div className="customer-tool">
    <header className="customer-tool-header">
      <strong>SeedingSys</strong>
      {session.tool === ALL_CUSTOMER_TOOLS && <nav className="customer-tool-nav" aria-label="Công cụ">
        <NavLink href="/group-posts">Đăng bài vào group</NavLink>
        <NavLink href="/comment-scripts">Bình luận vào bài viết</NavLink>
      </nav>}
      <form action={logout}><button type="submit" className="sm">Đăng xuất</button></form>
    </header>
    <main className="main">{children}</main>
  </div>;
}
