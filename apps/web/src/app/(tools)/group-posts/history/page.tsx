import Link from 'next/link';
import { redirect } from 'next/navigation';
import { GROUP_POST_OUTCOME_LABELS, GROUP_POST_OUTCOMES, groupPostNeedsVerification, type GroupPostHistory,
  type GroupPostOutcome } from '@seedingsys/contracts';
import { AutoRefresh } from '@/components/client';
import { Empty, Head } from '@/components/ui';
import { apiGet, can, getToolSession } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { GroupPostConfirmationForm, GroupPostVerifyButton } from '../GroupPostConfirmationForm';

type Params = { outcome?: string; targetId?: string; page?: string };

const TONE: Record<GroupPostOutcome, string> = { POSTED: 'ok', PENDING_APPROVAL: 'warn', SCHEDULED: 'info',
  IN_PROGRESS: 'info', UNKNOWN: 'warn', FAILED: 'bad', CANCELED: 'muted' };
/** What each tab means, shown under the tabs. */
const HINTS: Record<GroupPostOutcome, string> = {
  POSTED: 'Bài đã lên group và có liên kết trên Facebook.',
  PENDING_APPROVAL: 'Đã gửi, đang chờ quản trị viên group duyệt. Bấm "Kiểm tra lại trên Facebook" để lấy liên kết khi bài đã được duyệt.',
  SCHEDULED: 'Bài hẹn giờ, chưa tới giờ đăng.',
  IN_PROGRESS: 'Đang mở group hoặc đang gửi lên Facebook.',
  UNKNOWN: 'Chưa rõ bài đã lên hay chưa: mở group để kiểm tra rồi xác nhận kết quả.',
  FAILED: 'Bài chưa được đăng. Xem lý do ở từng dòng.',
  CANCELED: 'Bài đã huỷ trước khi đăng.',
};
const groupName = (url: string) => { try { return decodeURIComponent(new URL(url).pathname.split('/')[2] ?? url); } catch { return url; } };

export default async function GroupPostHistoryPage({ searchParams }: { searchParams: Promise<Params> }) {
  const session = await getToolSession('group-posts');
  if (!can.operate(session.role)) redirect('/');
  const params = await searchParams;
  const outcome = (GROUP_POST_OUTCOMES as readonly string[]).includes(params.outcome ?? '') ? params.outcome as GroupPostOutcome : undefined;
  const filters = { outcome, targetId: params.targetId || undefined, page: params.page || undefined };
  const query = (patch: Partial<typeof filters>) => new URLSearchParams(Object.entries({ ...filters, ...patch })
    .filter((entry): entry is [string, string] => !!entry[1])).toString();
  const history = await apiGet<GroupPostHistory>(`/group-posts/history?${query({})}`, session.token);
  const href = (patch: Partial<typeof filters>) => `/group-posts/history?${query(patch)}`;
  const c = history.counts;

  return <>
    <Head title="Lịch sử đăng bài vào group" sub="Mọi lượt đăng, mới nhất trước. Chọn một trạng thái để lọc."
      right={<div className="actions">
        <Link className="btn" href="/group-posts">← Đăng bài</Link>
        <Link className="btn" href="/group-posts/report">Báo cáo hiệu quả</Link>
      </div>} />
    {history.runs.some(run => run.checking || run.outcome === 'IN_PROGRESS') && <AutoRefresh seconds={5} />}

    <section className="card">
      <nav className="filters" aria-label="Lọc theo trạng thái">
        <Link href={href({ outcome: undefined, page: undefined })} aria-current={!outcome}>Tất cả ({c.total})</Link>
        {GROUP_POST_OUTCOMES.map(o => <Link key={o} href={href({ outcome: o, page: undefined })} aria-current={outcome === o}>
          {GROUP_POST_OUTCOME_LABELS[o]} ({c[o]})</Link>)}
      </nav>
      {history.targets.length > 1 && <form className="row" method="get" action="/group-posts/history">
        {outcome && <input type="hidden" name="outcome" value={outcome} />}
        <label className="field">Tài khoản B
          <select name="targetId" defaultValue={filters.targetId ?? ''}>
            <option value="">Tất cả</option>
            {history.targets.map(target => <option key={target.id} value={target.id}>{target.code} · {target.name}</option>)}
          </select></label>
        <div className="actions"><button type="submit">Lọc</button>
          {filters.targetId && <Link href={href({ targetId: undefined, page: undefined })}>Bỏ lọc tài khoản</Link>}</div>
      </form>}
      {outcome && <p className="muted">{HINTS[outcome]}</p>}

      {history.runs.length ? <div className="tw"><table>
        <thead><tr><th scope="col">Group</th><th scope="col">Tài khoản B</th><th scope="col">Thời gian</th>
          <th scope="col">Nội dung</th><th scope="col">Trạng thái</th></tr></thead>
        <tbody>{history.runs.map(run => <tr key={run.id}>
          <td><a href={run.groupUrl} target="_blank" rel="noreferrer">{groupName(run.groupUrl)}</a></td>
          <td title={run.target.name}>{run.target.code}</td>
          <td style={{ whiteSpace: 'nowrap' }}>{fmtTime(run.scheduledAt ?? run.createdAt)}
            {run.scheduledAt && <div className="muted">hẹn giờ · tạo {fmtTime(run.createdAt)}</div>}</td>
          <td><div className="workflow-message">{run.excerpt}</div>{run.images ? <div className="muted">Kèm {run.images} ảnh</div> : null}</td>
          <td>
            <span className={`badge ${TONE[run.outcome]}`}>{GROUP_POST_OUTCOME_LABELS[run.outcome]}</span>
            {run.permalink && <div><a href={run.permalink} target="_blank" rel="noreferrer">Xem bài trên Facebook</a></div>}
            {run.message && run.outcome !== 'POSTED' && <div className="muted">{run.message}</div>}
            {groupPostNeedsVerification(run.status) && <>
              <div className="actions">
                <GroupPostVerifyButton id={run.id} checking={!!run.checking} />
                <a href={new URL('my_pending_content/', run.groupUrl).href} target="_blank" rel="noreferrer">Bài chờ duyệt</a>
              </div>
              <GroupPostConfirmationForm key={run.status} id={run.id} pendingApproval={run.status === 'PENDING_APPROVAL'} />
            </>}
          </td>
        </tr>)}</tbody>
      </table></div> : <Empty>{outcome ? `Không có bài nào ở trạng thái "${GROUP_POST_OUTCOME_LABELS[outcome]}".` : 'Chưa có lượt đăng nào.'}</Empty>}

      {history.pages > 1 && <nav className="actions" aria-label="Phân trang">
        {history.page > 1 && <Link href={href({ page: String(history.page - 1) })}>Trang trước</Link>}
        <span>Trang {history.page}/{history.pages}</span>
        {history.page < history.pages && <Link href={href({ page: String(history.page + 1) })}>Trang sau</Link>}
      </nav>}
    </section>
  </>;
}
