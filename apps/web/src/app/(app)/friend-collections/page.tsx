import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { FriendCollectionProfile, FriendCollectionResult, FriendCollectionRun } from '@seedingsys/contracts';
import { AutoRefresh } from '@/components/client';
import { Badge, Empty } from '@/components/ui';
import { apiGet, ApiError, can, getSession } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { StartCollection } from './StartCollection';
import styles from './friend-collections.module.css';

const statuses: Record<string, string> = {
  QUEUED: 'Đang chờ', RUNNING: 'Đang gom', DONE: 'Đã lưu', PARTIAL: 'Đã lưu một phần', SKIPPED: 'Danh sách không hiển thị', FAILED: 'Gián đoạn',
};
const active = (status: string) => status === 'QUEUED' || status === 'RUNNING';
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export default async function FriendCollectionsPage({ searchParams }: { searchParams: Promise<{ run?: string }> }) {
  const session = await getSession();
  if (!can.admin(session.role)) redirect('/');
  const query = await searchParams;
  const { targets, runs } = await apiGet<{ targets: Array<{ id: string; code: string; name: string }>; runs: FriendCollectionRun[] }>(
    '/friend-collections', session.token);
  const id = typeof query.run === 'string' && uuid.test(query.run) ? query.run : runs[0]?.id;
  const selected = id && await apiGet<{ run: FriendCollectionRun; result: FriendCollectionResult }>('/friend-collections/' + id, session.token)
    .catch(error => { if (error instanceof ApiError && error.status === 404) return null; throw error; });
  return <>
    <header className="head"><h1>Gom bạn bè từ hồ sơ</h1></header>
    <div className={styles.layout}>
      <div className={styles.stack}>
        <StartCollection targets={targets} />
        {runs.length > 0 && <section className="card">
          <h2>Lượt gom gần đây</h2>
          <ul className={styles.history}>{runs.map(run => <li key={run.id}>
            <Link aria-current={id === run.id ? 'page' : undefined} href={'/friend-collections?run=' + run.id}>
              <strong>{run.target.code} · {fmtTime(run.createdAt)}</strong>
              <span>{statuses[run.status] ?? run.status}</span>
              <small>{run.profileUrl && new URL(run.profileUrl).pathname !== '/profile.php'
                ? new URL(run.profileUrl).pathname.slice(1) : 'Hồ sơ Facebook'}</small>
            </Link>
          </li>)}</ul>
        </section>}
      </div>
      {selected ? <CollectionResult {...selected} /> : <section className="card"><Empty>Chưa có kết quả gom bạn bè.</Empty></section>}
    </div>
  </>;
}

function CollectionResult({ run, result }: { run: FriendCollectionRun; result: FriendCollectionResult }) {
  const incomplete = result.profiles.filter(({ details }) =>
    !details?.sections?.length || details.sections.some(section => section.status === 'UNAVAILABLE')).length;
  const total = result.listStatus === 'PENDING' ? run.profileLimit : result.discovered;
  return <section className={`card ${styles.results}`} aria-labelledby="friend-collection-results">
    {active(run.status) && <AutoRefresh seconds={4} />}
    <div className="head"><h2 id="friend-collection-results">Kết quả lượt gom</h2>
      <Badge s={run.status === 'DONE' ? 'OK' : active(run.status) ? 'STARTED' : 'NEEDS_OPERATOR'} text={statuses[run.status] ?? run.status} />
    </div>
    <p className="muted">{run.target.code} · Tối đa {run.profileLimit} bạn bè
      {run.profileUrl && <> · <a href={run.profileUrl} target="_blank" rel="noreferrer">Mở hồ sơ nguồn</a></>}
    </p>
    {run.message && <p role="status">{run.message}</p>}
    <dl className={styles.stats}>
      <div><dt>Bạn bè đã lưu</dt><dd>{result.profiles.length}/{total}</dd></div>
      <div><dt>Hồ sơ còn thiếu dữ liệu About</dt><dd>{incomplete}</dd></div>
    </dl>
    {result.listStatus === 'PARTIAL' && <p className="muted">Facebook chưa xác nhận đã hiển thị toàn bộ danh sách bạn bè.</p>}
    {result.listStatus === 'EXHAUSTED' && !result.discovered && <p>Danh sách hiển thị 0 bạn bè.</p>}
    {result.profiles.length > 0 && <div className="tw">
      <table className={styles.friends}>
        <thead><tr><th scope="col">Tên</th><th scope="col">Link Facebook</th><th scope="col">Giới thiệu (About)</th></tr></thead>
        <tbody>{result.profiles.map(({ name, url, details }) => <tr key={url}>
            <th scope="row">{name}</th>
            <td><a href={url} target="_blank" rel="noreferrer">{url}</a></td>
            <td><FriendAbout details={details} /></td>
          </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

function FriendAbout({ details }: { details: FriendCollectionProfile['details'] }) {
  const intro = details && [...new Set([details.bio, ...details.intro].filter(Boolean))].join(' · ');
  const categories = new Map<string, Set<string>>();
  for (const section of details?.sections ?? []) {
    for (const { label, values } of section.categories) {
      if (!values.length) continue;
      const collected = categories.get(label) ?? new Set<string>();
      for (const value of values) collected.add(value);
      categories.set(label, collected);
    }
  }
  const visible = details?.sections?.some(section => section.status === 'VISIBLE');
  return <div className={styles.about}>
    {intro && <p>{intro}</p>}
    {categories.size > 0 && <dl>{[...categories].map(([label, values]) =>
      <div key={label}><dt>{label}</dt><dd>{[...values].join(' · ')}</dd></div>)}</dl>}
    {!visible && <span className="muted">Chưa có dữ liệu từ tab Giới thiệu</span>}
    {visible && !categories.size && !intro && <span className="muted">Không có thông tin hiển thị</span>}
    {visible && details?.sections?.some(section => section.status === 'UNAVAILABLE') &&
      <span className="muted">Một số mục chưa đọc được</span>}
  </div>;
}
