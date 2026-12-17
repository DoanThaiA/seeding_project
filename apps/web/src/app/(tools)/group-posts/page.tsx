import Link from 'next/link';
import { redirect } from 'next/navigation';
import { groupPostActive, groupPostNeedsVerification, type GroupPostRun } from '@seedingsys/contracts';
import { AutoRefresh } from '@/components/client';
import { Badge, Empty, Head } from '@/components/ui';
import { apiGet, can, getToolSession } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { GroupPostConfirmationForm, GroupPostVerifyButton } from './GroupPostConfirmationForm';
import { GroupPostForm } from './GroupPostForm';
import { GroupPostCancelButton } from './GroupPostConfirmationForm';

const statusLabels: Record<string, string> = {
  QUEUED: 'Đang chờ', CANCELED: 'Đã huỷ', RUNNING: 'Đang mở group', COMMITTING: 'Đang gửi lên Facebook',
  POSTED: 'Đã đăng', PENDING_APPROVAL: 'Chờ duyệt', UNKNOWN: 'Cần đối chiếu', FAILED: 'Chưa đăng',
};

const waiting = (run: GroupPostRun) => run.status === 'QUEUED' && !!run.scheduledAt && Date.parse(run.scheduledAt) > Date.now();

export default async function GroupPostsPage() {
  const session = await getToolSession('group-posts');
  if (!can.operate(session.role)) redirect('/');
  const { targets, runs } = await apiGet<{ targets: Array<{ id: string; code: string; name: string }>; runs: GroupPostRun[] }>(
    '/group-posts', session.token);

  return <>
    <Head title="Đăng bài vào group" right={<div className="actions">
      <Link className="btn" href="/group-posts/history">Lịch sử đăng</Link>
      <Link className="btn" href="/group-posts/report">Báo cáo hiệu quả</Link>
    </div>} />
    <div className="two">
      <GroupPostForm targets={targets} />
      <section className="card">
        <div className="actions" style={{ justifyContent: 'space-between' }}>
          <h2>Lượt đăng gần đây</h2>
          <Link href="/group-posts/history">Xem lịch sử theo trạng thái →</Link>
        </div>
        {runs.some(run => (groupPostActive(run.status) && !waiting(run)) || run.checking) && <AutoRefresh seconds={4} />}
        {runs.some(waiting) && <AutoRefresh seconds={30} />}
        {runs.length ? <div className="tw"><table>
          <thead><tr><th scope="col">Group</th><th scope="col">Trạng thái</th></tr></thead>
          <tbody>{runs.map(run => <tr key={run.id}>
            <td>
              <a href={run.groupUrl} target="_blank" rel="noreferrer">{new URL(run.groupUrl).pathname.split('/')[2]}</a>
              <div className="muted">{run.target.code} · tạo {fmtTime(run.createdAt)}
                {run.scheduledAt && <> · <strong>hẹn {fmtTime(run.scheduledAt)}</strong></>}</div>
              <div className="workflow-message">{run.excerpt}</div>
              {run.images ? <div className="muted">Kèm {run.images} ảnh</div> : null}
            </td>
            <td>
              <Badge s={run.status === 'PENDING_APPROVAL' ? 'UNKNOWN' : run.status} text={waiting(run) ? 'Đã hẹn giờ' : statusLabels[run.status] ?? run.status} />
              {run.status === 'QUEUED' && <div className="actions"><GroupPostCancelButton id={run.id} /></div>}
              {run.message && <div className="muted">{run.message}</div>}
              {run.permalink && <div><a href={run.permalink} target="_blank" rel="noreferrer">Xem bài trên Facebook</a></div>}
              {groupPostNeedsVerification(run.status) && <>
                <div className="actions">
                  <GroupPostVerifyButton id={run.id} checking={!!run.checking} />
                  <a href={new URL('my_pending_content/', run.groupUrl).href} target="_blank" rel="noreferrer">Bài chờ duyệt</a>
                </div>
                <GroupPostConfirmationForm key={run.status} id={run.id} pendingApproval={run.status === 'PENDING_APPROVAL'} />
              </>}
            </td>
          </tr>)}</tbody>
        </table></div> : <Empty>Chưa có lượt đăng nào.</Empty>}
      </section>
    </div>
  </>;
}
