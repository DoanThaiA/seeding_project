import { redirect } from 'next/navigation';
import { groupPostActive, type GroupPostRun } from '@seedingsys/contracts';
import { AutoRefresh } from '@/components/client';
import { Badge, Empty, Head } from '@/components/ui';
import { apiGet, can, getToolSession } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { GroupPostConfirmationForm } from './GroupPostConfirmationForm';
import { GroupPostForm } from './GroupPostForm';

const statusLabels: Record<string, string> = {
  QUEUED: 'Đang chờ', RUNNING: 'Đang mở group', COMMITTING: 'Đang gửi lên Facebook',
  POSTED: 'Đã đăng', PENDING_APPROVAL: 'Chờ quản trị viên duyệt', UNKNOWN: 'Cần đối chiếu', FAILED: 'Chưa đăng',
};

export default async function GroupPostsPage() {
  const session = await getToolSession('group-posts');
  if (!can.operate(session.role)) redirect('/');
  const { targets, runs } = await apiGet<{ targets: Array<{ id: string; code: string; name: string }>; runs: GroupPostRun[] }>(
    '/group-posts', session.token);

  return <>
    <Head title="Đăng bài vào group" />
    <div className="two">
      <GroupPostForm targets={targets} />
      <section className="card">
        <h2>Lượt đăng gần đây</h2>
        {runs.some(run => groupPostActive(run.status)) && <AutoRefresh seconds={4} />}
        {runs.length ? <div className="tw"><table>
          <thead><tr><th scope="col">Group</th><th scope="col">Trạng thái</th></tr></thead>
          <tbody>{runs.map(run => <tr key={run.id}>
            <td>
              <a href={run.groupUrl} target="_blank" rel="noreferrer">{new URL(run.groupUrl).pathname.split('/')[2]}</a>
              <div className="muted">{run.target.code} · {fmtTime(run.createdAt)}</div>
              <div className="workflow-message">{run.excerpt}</div>
            </td>
            <td>
              <Badge s={run.status === 'PENDING_APPROVAL' ? 'UNKNOWN' : run.status} text={statusLabels[run.status]} />
              {run.message && <div className="muted">{run.message}</div>}
              {run.permalink && <div><a href={run.permalink} target="_blank" rel="noreferrer">Xem bài trên Facebook</a></div>}
              {(run.status === 'UNKNOWN' || run.status === 'PENDING_APPROVAL') &&
                <GroupPostConfirmationForm key={run.status} id={run.id} pendingApproval={run.status === 'PENDING_APPROVAL'} />}
            </td>
          </tr>)}</tbody>
        </table></div> : <Empty>Chưa có lượt đăng nào.</Empty>}
      </section>
    </div>
  </>;
}
