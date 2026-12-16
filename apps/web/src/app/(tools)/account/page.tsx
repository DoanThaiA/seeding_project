import { CUSTOMER_TOOL_LABELS } from '@seedingsys/contracts';
import Link from 'next/link';
import { Head } from '@/components/ui';
import { getAuthenticatedSession } from '@/lib/api';
import { PasswordForm } from './PasswordForm';

export default async function AccountPage() {
  const session = await getAuthenticatedSession();
  return <>
    <Head title="Tài khoản" />
    <div className="two">
      <section className="card">
        <h2>{session.displayName ?? session.username ?? 'Mã truy cập'}</h2>
        {session.username && <p className="muted">Tên đăng nhập: {session.username}</p>}
        {session.tools && (session.tools.length ? <>
          <p>Công cụ được dùng:</p>
          <ul>{session.tools.map(tool => <li key={tool}><Link href={`/${tool}`}>{CUSTOMER_TOOL_LABELS[tool]}</Link></li>)}</ul>
        </> : <div className="alert warn">Tài khoản chưa được cấp công cụ nào. Liên hệ quản trị viên.</div>)}
      </section>
      {session.userId && <PasswordForm />}
    </div>
  </>;
}
