'use client';

import { useState } from 'react';
import { HOT_POSTS_KEYWORD_LENGTH, HOT_POSTS_MAX_SOURCES, HOT_POSTS_WINDOWS, type HotPost, type HotPostQuery,
  type HotPostResult, type HotPostSource } from '@seedingsys/contracts/src/hot-posts';
import { facebookPostSearchSource } from '@seedingsys/domain/src/facebook-source';
import { fmtTime } from '@/lib/format';
import type { useCommentJob } from './PostPreparation';

const number = new Intl.NumberFormat('vi-VN');
const sourceKind = { page: 'Fanpage', group: 'Nhóm công khai' };
const count = (value: number | null) => value === null ? '—' : number.format(value);

export function HotPostFinder({ reader, disabled, job, postUrl, onChoose }: {
  reader: string; disabled: boolean; job: ReturnType<typeof useCommentJob<HotPostResult>>; postUrl: string; onChoose: (url: string) => void;
}) {
  const [keyword, setKeyword] = useState('');
  const [sourceName, setSourceName] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [days, setDays] = useState<(typeof HOT_POSTS_WINDOWS)[number]>(7);
  const [selected, setSelected] = useState<HotPostSource[]>([]);
  const [found, setFound] = useState<HotPostSource[] | null>(null);
  const [posts, setPosts] = useState<HotPost[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [action, setAction] = useState<HotPostQuery['action']>();
  const frozen = disabled || job.pending;

  async function run(query: HotPostQuery) {
    setAction(query.action);
    setWarnings([]);
    if (query.action === 'sources') setFound(null);
    else setPosts(null);
    const result = await job.run('comment-scripts/hot-posts', { targetId: reader, query });
    if (result?.action === 'sources') setFound(result.sources);
    if (result?.action === 'posts') setPosts(result.posts);
    if (result) setWarnings(result.warnings);
  }

  // Pages in the new Pages experience have no readable title on their feed; prefer the name the source was chosen by.
  const displayName = (source: HotPostSource) => source.name !== source.url ? source.name
    : selected.find(item => item.url === source.url)?.name ?? found?.find(item => item.url === source.url)?.name ?? source.name;

  function toggle(source: HotPostSource) {
    const exists = selected.some(item => item.url === source.url);
    setSourceError('');
    setSelected(exists ? selected.filter(item => item.url !== source.url) : [...selected, source]);
  }

  return <details className="workflow-step">
    <summary><strong>Tìm bài viết đang hot</strong></summary>
    <div className="workflow-stack" style={{ marginTop: 12 }}>
      {!reader && <p className="muted">Chọn tài khoản B để tìm nguồn và quét bài.</p>}
      <div className="workflow-columns workflow-form">
        <label>Từ khóa trong bài<input value={keyword} maxLength={HOT_POSTS_KEYWORD_LENGTH} disabled={frozen}
          onChange={event => setKeyword(event.target.value)} placeholder="Ví dụ cà phê đặc sản" /></label>
        <label>Thời gian đăng<select value={days} disabled={frozen}
          onChange={event => setDays(HOT_POSTS_WINDOWS.find(value => value === Number(event.target.value)) ?? 7)}>
          {HOT_POSTS_WINDOWS.map(value => <option key={value} value={value}>{value === 1 ? '24 giờ qua' : `${value} ngày qua`}</option>)}
        </select></label>
      </div>
      <form className="workflow-form" onSubmit={event => {
        event.preventDefault();
        const term = sourceName.trim() || keyword.trim();
        if (reader && term) void run({ action: 'sources', keyword: term });
      }}>
        <label>Tên fanpage hoặc nhóm<input value={sourceName} maxLength={HOT_POSTS_KEYWORD_LENGTH} disabled={frozen}
          onChange={event => setSourceName(event.target.value)} placeholder="Bỏ trống để dùng từ khóa trong bài" /></label>
        <div className="actions"><button type="submit" disabled={frozen || !reader || !(sourceName.trim() || keyword.trim())}>
          {job.pending && action === 'sources' ? 'Đang tìm nguồn…' : 'Tìm fanpage và nhóm công khai'}
        </button></div>
      </form>
      <form className="workflow-form" onSubmit={event => {
        event.preventDefault();
        const source = facebookPostSearchSource(sourceUrl);
        if (!source) return setSourceError('Nhập liên kết trực tiếp đến fanpage hoặc nhóm Facebook.');
        if (selected.some(item => item.url === source.url.href)) return setSourceError('Nguồn này đã được chọn.');
        toggle({ kind: source.kind, url: source.url.href, name: source.url.pathname + source.url.search });
        setSourceUrl('');
      }}>
        <label>Hoặc dán liên kết nguồn<input value={sourceUrl} required maxLength={2000} disabled={frozen}
          onChange={event => { setSourceUrl(event.target.value); setSourceError(''); }} placeholder="https://www.facebook.com/…" /></label>
        <div className="actions"><button type="submit" disabled={frozen || !sourceUrl.trim() || selected.length >= HOT_POSTS_MAX_SOURCES}>Thêm nguồn</button></div>
        {sourceError && <p className="err" role="alert">{sourceError}</p>}
      </form>
      {found && (found.length ? <ul className="workflow-steps hot-post-sources" aria-label="Nguồn tìm được">
        {found.map(source => {
          const checked = selected.some(item => item.url === source.url);
          return <li key={source.url}><label className="actions"><input type="checkbox" checked={checked}
            disabled={frozen || (!checked && selected.length >= HOT_POSTS_MAX_SOURCES)} onChange={() => toggle(source)} />
            <span className="workflow-message">{source.name} · {sourceKind[source.kind]}</span></label></li>;
        })}
      </ul> : <p className="muted" role="status">Chưa tìm thấy fanpage hoặc nhóm công khai phù hợp.</p>)}
      <div className="workflow-stack">
        <strong>Nguồn đã chọn ({selected.length}/{HOT_POSTS_MAX_SOURCES})</strong>
        {!!selected.length && <ul className="workflow-steps">{selected.map(source => <li key={source.url} className="workflow-toolbar">
          <span className="workflow-message">{source.name} · {sourceKind[source.kind]}</span>
          <button type="button" className="sm" disabled={frozen} aria-label={`Bỏ chọn ${source.name}`} onClick={() => toggle(source)}>Bỏ chọn</button>
        </li>)}</ul>}
        <div className="actions"><button type="button" className="primary"
          disabled={frozen || !reader || !selected.length || !keyword.trim()}
          onClick={() => void run({ action: 'posts', keyword: keyword.trim(), days, sources: selected.map(source => source.url) })}>
          {job.pending && action === 'posts' ? 'Đang quét bài viết…' : 'Quét bài trong nguồn đã chọn'}
        </button></div>
      </div>
      {job.error && <p className="err" role="alert">{job.error}</p>}
      {!!warnings.length && <ul className="workflow-message" role="status">{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      {posts && (posts.length ? <div className="workflow-stack">
        <h3>{posts.length} bài phù hợp</h3>
        <p className="muted">Xếp theo cảm xúc, bình luận và lượt chia sẻ Facebook hiển thị. Dấu — là số liệu chưa đọc được.</p>
        <ul className="workflow-steps">{posts.map(post => <li key={post.url} className="workflow-step workflow-stack">
          <strong>{displayName(post.source)} · {fmtTime(post.postedAt)}</strong>
          <p className="workflow-message">{post.caption}</p>
          <small className="muted">{count(post.reactions)} cảm xúc · {count(post.comments)} bình luận · {count(post.shares)} lượt chia sẻ</small>
          <div className="actions">
            <a href={post.url} target="_blank" rel="noreferrer">Mở trên Facebook</a>
            <button type="button" className="sm" disabled={frozen || post.url === postUrl} onClick={() => onChoose(post.url)}>
              {post.url === postUrl ? 'Đã chọn bài này' : 'Dùng bài này để bình luận'}
            </button>
          </div>
        </li>)}</ul>
      </div> : <p className="muted" role="status">Không tìm thấy bài phù hợp trong phần bảng tin đã quét.</p>)}
    </div>
  </details>;
}
