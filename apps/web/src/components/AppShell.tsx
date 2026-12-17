import type { ReactNode } from 'react';
import { logout } from '@/app/login/actions';
import { NavGroup, NavLink } from '@/components/client';
import { apiGet, can, type Session } from '@/lib/api';

interface Dash {
  openTasks: Record<string, number>;
}

const ROLE_VI: Record<string, string> = { admin: 'Quản trị', reviewer: 'Người duyệt', operator: 'Vận hành', viewer: 'Chỉ xem' };

export async function AppShell({ children, session: s }: { children: ReactNode; session: Session }) {
  const dash = await apiGet<Dash>('/dashboard', s.token).catch(() => null);
  const t = dash?.openTasks ?? {};
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">SeedingSys</div>
        <nav className="nav" aria-label="Điều hướng chính">
          <NavLink href="/">Tổng quan</NavLink>
          <NavGroup label="Quản lý hồ sơ" items={[
            { href: '/library?kind=A', label: 'Hồ sơ A' },
            { href: '/library?kind=B', label: 'Hồ sơ B' },
            { href: '/profile-sync', label: 'Đồng bộ hồ sơ' },
            ...(can.admin(s.role) ? [{ href: '/friend-collections', label: 'Gom bạn bè' }] : []),
            ...(can.admin(s.role) ? [{ href: '/settings', label: 'Quản trị luồng' }] : []),
            ...(can.admin(s.role) ? [{ href: '/users', label: 'Người dùng và phân quyền' }] : []),
          ]} />
          <NavLink href="/comment-scripts">Kịch bản bình luận</NavLink>
          <NavGroup label="Quản trị bài đăng" items={[
            { href: '/schedule', label: 'Lịch và bài chờ' },
            ...(can.operate(s.role) ? [{ href: '/group-posts', label: 'Đăng bài vào group' }] : []),
            ...(can.operate(s.role) ? [{ href: '/group-posts/history', label: 'Lịch sử đăng group' }] : []),
            ...(can.operate(s.role) ? [{ href: '/group-posts/report', label: 'Báo cáo đăng group' }] : []),
            { href: '/review', label: 'Duyệt bài', count: t.REVIEW_CONTENT, warn: true },
            { href: '/tasks', label: 'Cần xử lý', count: (t.TAKEOVER_ACCOUNT ?? 0) + (t.CONFIRM_RESULT ?? 0) },
          ]} />
          <NavLink href="/reports">Báo cáo</NavLink>
          <details className="nav-more">
            <summary>Thao tác khác</summary>
            <NavLink href="/publications">Bài đã đăng</NavLink>
            {(can.review(s.role) || can.operate(s.role)) && <NavLink href="/import">Nhập bài</NavLink>}
            <NavLink href="/controls">Công tắc dừng</NavLink>
          </details>
        </nav>
        <div className="who">
          <div>{s.username ? <a href="/account">{s.displayName ?? s.username}</a> : null} {ROLE_VI[s.role] ?? s.role}</div>
          <form action={logout}>
            <button type="submit" className="sm">Đăng xuất</button>
          </form>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
