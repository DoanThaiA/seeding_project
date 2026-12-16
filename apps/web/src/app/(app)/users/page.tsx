import { redirect } from 'next/navigation';
import type { ToolUserView } from '@seedingsys/contracts';
import { Head } from '@/components/ui';
import { apiGet, can, getSession } from '@/lib/api';
import { TargetOwners, UsersAdmin, type OwnedTarget } from './UsersAdmin';

export default async function UsersPage() {
  const session = await getSession();
  if (!can.admin(session.role)) redirect('/');
  const { users, targets } = await apiGet<{ users: ToolUserView[]; targets: OwnedTarget[] }>('/tool-users', session.token);
  return <>
    <Head title="Người dùng và phân quyền" sub="Tạo tài khoản đăng nhập, cấp công cụ, giới hạn lượt dùng và giao tài khoản B cho từng người dùng." />
    <UsersAdmin users={users} selfId={session.userId ?? null} />
    <TargetOwners targets={targets} users={users} />
  </>;
}
