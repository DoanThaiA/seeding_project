import type { ReactNode } from 'react';
import Link from 'next/link';
import { CUSTOMER_TOOL_LABELS, QUOTA_PERIOD_LABELS, type QuotaUsage } from '@seedingsys/contracts';
import { logout } from '@/app/login/actions';
import { AppShell } from '@/components/AppShell';
import { NavLink } from '@/components/client';
import { apiGet, getAuthenticatedSession } from '@/lib/api';

export default async function ToolsLayout({ children }: { children: ReactNode }) {
  const session = await getAuthenticatedSession();
  if (!session.tools) return <AppShell session={session}>{children}</AppShell>;
  const usage = session.userId ? await apiGet<QuotaUsage[]>('/auth/usage', session.token).catch(() => []) : [];

  return <div className="customer-tool">
    <header className="customer-tool-header">
      <strong>SeedingSys</strong>
      {session.tools.length > 1 && <nav className="customer-tool-nav" aria-label="Công cụ">
        {session.tools.map(tool => <NavLink key={tool} href={`/${tool}`}>{CUSTOMER_TOOL_LABELS[tool]}</NavLink>)}
      </nav>}
      <div className="customer-tool-user">
        {session.username && <Link href="/account" title="Tài khoản">{session.displayName ?? session.username}</Link>}
        <form action={logout}><button type="submit" className="sm">Đăng xuất</button></form>
      </div>
    </header>
    {usage.length > 0 && <div className="quota-strip" aria-label="Lượt sử dụng">
      {usage.map(row => <span key={row.meter} className={row.limit !== null && row.used >= row.limit ? 'out' : undefined}>
        {row.label}: {row.limit === null ? `${row.used} (không giới hạn)` : `${row.used}/${row.limit} ${QUOTA_PERIOD_LABELS[row.period!]}`}
      </span>)}
    </div>}
    <main className="main">{children}</main>
  </div>;
}
