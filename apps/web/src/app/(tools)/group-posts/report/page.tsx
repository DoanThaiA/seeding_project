import Link from 'next/link';
import { redirect } from 'next/navigation';
import { dateToVnLocal, GROUP_POST_OUTCOME_LABELS, GROUP_POST_OUTCOMES, type GroupPostCounts, type GroupPostOutcome,
  type GroupPostReport } from '@seedingsys/contracts';
import { Empty, Head, Kpi } from '@/components/ui';
import { ApiError, apiGet, can, getToolSession } from '@/lib/api';
import { fmtTime } from '@/lib/format';

type Params = { from?: string; to?: string; targetId?: string; userId?: string; outcome?: string };

const TONE: Record<GroupPostOutcome, string> = { POSTED: 'ok', PENDING_APPROVAL: 'warn', SCHEDULED: 'info',
  IN_PROGRESS: 'info', UNKNOWN: 'warn', FAILED: 'bad', CANCELED: 'muted' };
const COLORS: Record<GroupPostOutcome, string> = { POSTED: 'var(--ok)', PENDING_APPROVAL: 'var(--warn)', SCHEDULED: 'var(--info)',
  IN_PROGRESS: 'var(--accent)', UNKNOWN: '#b26a00', FAILED: 'var(--bad)', CANCELED: 'var(--muted)' };

const today = () => dateToVnLocal(new Date()).slice(0, 10);
const daysAgo = (days: number) => dateToVnLocal(new Date(Date.now() - days * 86_400_000)).slice(0, 10);
const groupName = (url: string) => { try { return decodeURIComponent(new URL(url).pathname.split('/')[2] ?? url); } catch { return url; } };
const rate = (counts: GroupPostCounts) => {
  const finished = counts.POSTED + counts.PENDING_APPROVAL + counts.FAILED + counts.UNKNOWN;
  return finished ? `${Math.round((counts.POSTED / finished) * 100)}%` : '—';
};

function Bar({ counts, max }: { counts: GroupPostCounts; max: number }) {
  return <div className="outcome-bar" style={{ width: `${Math.max(4, (counts.total / max) * 100)}%` }}
    title={GROUP_POST_OUTCOMES.filter(o => counts[o]).map(o => `${GROUP_POST_OUTCOME_LABELS[o]}: ${counts[o]}`).join(' · ')}>
    {GROUP_POST_OUTCOMES.filter(o => counts[o]).map(o => <span key={o} style={{ flexGrow: counts[o], background: COLORS[o] }} />)}
  </div>;
}

function CountsTable({ rows, head, max }: { rows: Array<{ key: string; label: React.ReactNode } & { counts: GroupPostCounts }>; head: string; max?: number }) {
  if (!rows.length) return <Empty>Không có dữ liệu.</Empty>;
  const top = max ?? Math.max(...rows.map(row => row.counts.total));
  return <div className="tw"><table>
    <thead><tr><th scope="col">{head}</th><th scope="col">Tổng</th><th scope="col">Đã đăng</th><th scope="col">Chờ duyệt</th>
      <th scope="col">Hẹn / đang đăng</th><th scope="col">Chưa đăng</th><th scope="col">Cần đối chiếu</th><th scope="col">Tỉ lệ thành công</th><th scope="col" className="bar-col"><span className="sr-only">Biểu đồ</span></th></tr></thead>
    <tbody>{rows.map(({ key, label, counts }) => <tr key={key}>
      <td>{label}</td><td>{counts.total}</td><td>{counts.POSTED}</td><td>{counts.PENDING_APPROVAL}</td>
      <td>{counts.SCHEDULED + counts.IN_PROGRESS}</td><td>{counts.FAILED}</td><td>{counts.UNKNOWN}</td><td>{rate(counts)}</td>
      <td className="bar-col"><Bar counts={counts} max={top} /></td>
    </tr>)}</tbody>
  </table></div>;
}

export default async function GroupPostReportPage({ searchParams }: { searchParams: Promise<Params> }) {
  const session = await getToolSession('group-posts');
  if (!can.operate(session.role)) redirect('/');
  const params = await searchParams;
  const filters: Params = { from: params.from || daysAgo(6), to: params.to || today(), targetId: params.targetId || undefined,
    userId: params.userId || undefined, outcome: params.outcome || undefined };
  const query = new URLSearchParams(Object.entries(filters).filter((entry): entry is [string, string] => !!entry[1]));
  let report: GroupPostReport;
  try {
    report = await apiGet<GroupPostReport>(`/group-posts/report?${query}`, session.token);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 400) throw error;
    return <>
      <Head title="Báo cáo đăng bài vào group" />
      <div className="alert bad">Khoảng ngày chưa hợp lệ (tối đa 92 ngày, ngày kết thúc không trước ngày bắt đầu). <Link href="/group-posts/report">Xem 7 ngày gần đây</Link></div>
    </>;
  }
  const link = (patch: Params) => {
    const next = new URLSearchParams(Object.entries({ ...filters, ...patch }).filter((entry): entry is [string, string] => !!entry[1]));
    return `/group-posts/report?${next}`;
  };
  const t = report.totals;
  const maxDay = Math.max(1, ...report.byDay.map(day => day.total));

  return <>
    <Head title="Báo cáo đăng bài vào group" sub={`Từ ${report.from.split('-').reverse().join('/')} đến ${report.to.split('-').reverse().join('/')} · tính theo giờ đăng (hoặc giờ tạo nếu đăng ngay)`}
      right={<Link className="btn" href="/group-posts">← Đăng bài</Link>} />

    <form className="card row" method="get" action="/group-posts/report">
      <label className="field">Từ ngày<input type="date" name="from" defaultValue={filters.from} /></label>
      <label className="field">Đến ngày<input type="date" name="to" defaultValue={filters.to} /></label>
      <label className="field">Tài khoản B
        <select name="targetId" defaultValue={filters.targetId ?? ''}>
          <option value="">Tất cả</option>
          {report.targets.map(target => <option key={target.id} value={target.id}>{target.code} · {target.name}</option>)}
        </select></label>
      {!session.tools && report.users.length > 0 && <label className="field">Người dùng
        <select name="userId" defaultValue={filters.userId ?? ''}>
          <option value="">Tất cả</option>
          {report.users.map(user => <option key={user.id} value={user.id}>{user.name}</option>)}
        </select></label>}
      <label className="field">Trạng thái
        <select name="outcome" defaultValue={filters.outcome ?? ''}>
          <option value="">Tất cả</option>
          {GROUP_POST_OUTCOMES.map(o => <option key={o} value={o}>{GROUP_POST_OUTCOME_LABELS[o]}</option>)}
        </select></label>
      <div className="actions">
        <button className="primary" type="submit">Xem báo cáo</button>
        <Link href={link({ from: today(), to: today() })}>Hôm nay</Link>
        <Link href={link({ from: daysAgo(6), to: today() })}>7 ngày</Link>
        <Link href={link({ from: daysAgo(29), to: today() })}>30 ngày</Link>
      </div>
    </form>

    <div className="grid">
      <Kpi value={t.total} label="Tổng bài" />
      <Kpi value={t.POSTED} label="Đã đăng" kind="ok" />
      <Kpi value={t.PENDING_APPROVAL} label="Chờ quản trị viên duyệt" kind={t.PENDING_APPROVAL ? 'warn' : undefined} />
      <Kpi value={t.SCHEDULED + t.IN_PROGRESS} label="Đã hẹn giờ / đang đăng" />
      <Kpi value={t.FAILED} label="Chưa đăng" kind={t.FAILED ? 'bad' : undefined} />
      <Kpi value={t.UNKNOWN} label="Cần đối chiếu" kind={t.UNKNOWN ? 'warn' : undefined} />
      <Kpi value={t.CANCELED} label="Đã huỷ" />
      <Kpi value={report.successRate === null ? '—' : `${Math.round(report.successRate * 100)}%`} label="Tỉ lệ đăng thành công"
        kind={report.successRate === null ? undefined : report.successRate >= 0.8 ? 'ok' : report.successRate >= 0.5 ? 'warn' : 'bad'} />
    </div>
    <p className="muted">Tỉ lệ thành công = đã đăng ÷ (đã đăng + chờ duyệt + chưa đăng + cần đối chiếu); không tính bài hẹn giờ, đang đăng và đã huỷ.</p>

    <section className="card">
      <h2>Theo ngày</h2>
      <div className="legend">{GROUP_POST_OUTCOMES.map(o => <span key={o}><i style={{ background: COLORS[o] }} />{GROUP_POST_OUTCOME_LABELS[o]}</span>)}</div>
      <CountsTable head="Ngày" max={maxDay} rows={report.byDay.map(day => ({ key: day.day, label: day.day.split('-').reverse().join('/'), counts: day }))} />
    </section>

    <section className="card">
      <h2>Theo tài khoản B</h2>
      <CountsTable head="Tài khoản B" rows={report.byTarget.map(target => ({ key: target.id, label: <><strong>{target.code}</strong> · {target.name}</>, counts: target }))} />
    </section>
    <section className="card">
      <h2>Lý do chưa đăng / cần đối chiếu</h2>
        {report.failures.length ? <div className="tw"><table>
          <thead><tr><th scope="col">Lý do</th><th scope="col">Số bài</th></tr></thead>
          <tbody>{report.failures.map(row => <tr key={row.message}><td>{row.message}</td><td>{row.count}</td></tr>)}</tbody>
        </table></div> : <Empty>Không có bài lỗi trong khoảng này.</Empty>}
    </section>

    {report.byUser.length > 0 && <section className="card">
      <h2>Theo người dùng</h2>
      <CountsTable head="Người dùng" rows={report.byUser.map(user => ({ key: user.id ?? 'staff', label: user.name, counts: user }))} />
    </section>}

    <section className="card">
      <h2>Theo group (50 group nhiều bài nhất)</h2>
      <CountsTable head="Group" rows={report.byGroup.map(group => ({ key: group.url,
        label: <a href={group.url} target="_blank" rel="noreferrer">{groupName(group.url)}</a>, counts: group }))} />
    </section>

    <section className="card">
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <h2>Danh sách bài {filters.outcome ? `· ${GROUP_POST_OUTCOME_LABELS[filters.outcome as GroupPostOutcome]}` : ''}</h2>
        <div className="chips">
          <Link href={link({ outcome: undefined })} aria-current={!filters.outcome}>Tất cả ({t.total})</Link>
          {GROUP_POST_OUTCOMES.filter(o => t[o]).map(o => <Link key={o} href={link({ outcome: o })} aria-current={filters.outcome === o}>
            {GROUP_POST_OUTCOME_LABELS[o]} ({t[o]})</Link>)}
        </div>
      </div>
      {report.posts.length ? <div className="tw"><table>
        <thead><tr><th scope="col">Giờ đăng</th><th scope="col">Group</th><th scope="col">Nội dung</th><th scope="col">Tài khoản B</th>
          {!session.tools && <th scope="col">Người dùng</th>}<th scope="col">Kết quả</th></tr></thead>
        <tbody>{report.posts.map(post => <tr key={post.id}>
          <td>{fmtTime(post.at)}{post.scheduledAt && <div className="muted">đã hẹn giờ</div>}</td>
          <td><a href={post.groupUrl} target="_blank" rel="noreferrer">{groupName(post.groupUrl)}</a></td>
          <td className="workflow-message">{post.excerpt}</td>
          <td>{post.target}</td>
          {!session.tools && <td>{post.user ?? <span className="muted">Quản trị</span>}</td>}
          <td><span className={`badge ${TONE[post.outcome]}`}>{GROUP_POST_OUTCOME_LABELS[post.outcome]}</span>
            {post.permalink && <div><a href={post.permalink} target="_blank" rel="noreferrer">Xem bài</a></div>}
            {post.message && post.outcome !== 'POSTED' && <div className="muted">{post.message}</div>}</td>
        </tr>)}</tbody>
      </table></div> : <Empty>Không có bài nào khớp bộ lọc.</Empty>}
      {report.posts.length >= 500 && <p className="muted">Chỉ hiện 500 bài mới nhất; thu hẹp khoảng ngày để xem thêm.</p>}
    </section>
  </>;
}
