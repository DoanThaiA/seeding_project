'use client';

import { useEffect, useRef, useState } from 'react';
import { GROUP_POST_MAX_GROUPS, GROUP_SEARCH_MAX_KEYWORD, GROUP_SEARCH_WAIT_MS, type GroupSearchRun } from '@seedingsys/contracts';
import { bff } from '@/components/client';
import styles from './group-search.module.css';

export function GroupSearchPicker({ targetId, groupUrls, setGroupUrls, disabled }: {
  targetId: string;
  groupUrls: string[];
  setGroupUrls: (urls: string[]) => void;
  disabled: boolean;
}) {
  const active = useRef<AbortController | null>(null);
  const [keyword, setKeyword] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<GroupSearchRun | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => active.current?.abort(), []);

  async function search() {
    if (active.current || !targetId || !keyword.trim() || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const request = await bff<{ id: string }>('POST', 'group-posts/search', { targetId, keyword: keyword.trim() });
      if (controller.signal.aborted) return;
      if (!request.ok) throw new Error(request.error);
      const deadline = Date.now() + GROUP_SEARCH_WAIT_MS + 5000;
      while (!controller.signal.aborted && Date.now() < deadline) {
        const response = await fetch(`/bff/group-posts/search/${request.data.id}`, { cache: 'no-store', signal: controller.signal });
        if (response.status === 401) {
          window.location.href = '/login?expired=1';
          return;
        }
        if (!response.ok) throw new Error('Không đọc được kết quả tìm group.');
        const next = await response.json() as GroupSearchRun;
        if (controller.signal.aborted) return;
        setResult(next);
        if (next.status === 'DONE' || next.status === 'FAILED') return;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      if (!controller.signal.aborted) setError('Lượt tìm group đã hết thời gian chờ.');
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Không tìm được group.');
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return <div className={styles.search}>
    <div className="row">
      <label className="field">Từ khóa tìm group công khai
        <input name="groupKeyword" type="search" value={keyword} maxLength={GROUP_SEARCH_MAX_KEYWORD} disabled={busy || disabled || !targetId}
          placeholder="Ví dụ hải sản Đà Nẵng" onChange={event => setKeyword(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (!event.nativeEvent.isComposing) void search();
          }} />
      </label>
      <button type="button" disabled={busy || disabled || !targetId || !keyword.trim()} onClick={search}>Tìm group</button>
    </div>
    {busy && <p className="muted" role="status">{result?.message ?? 'Đang tìm group trên Facebook…'}</p>}
    {(error || result?.status === 'FAILED') && <p className="err" role="alert">{error || result?.message || 'Không tìm được group.'}</p>}
    {result?.status === 'DONE' && <>
      <p className="muted" role="status">{result.groups.length ? `Tìm thấy ${result.groups.length} group công khai. Chọn group để thêm link.` : 'Không tìm thấy group công khai cho từ khóa này.'}</p>
      {result.groups.length > 0 && <ul className={styles.results} aria-label="Kết quả tìm group">
        {result.groups.map(group => {
          const checked = groupUrls.includes(group.url);
          return <li key={group.url}>
            <label>
              <input type="checkbox" checked={checked} disabled={disabled || (!checked && groupUrls.length >= GROUP_POST_MAX_GROUPS)}
                onChange={event => setGroupUrls(event.target.checked ? [...groupUrls, group.url] : groupUrls.filter(url => url !== group.url))} />
              <span>{group.name}</span>
            </label>
            <a href={group.url} target="_blank" rel="noreferrer" aria-label={`Mở ${group.name} trên Facebook`}>Mở</a>
          </li>;
        })}
      </ul>}
    </>}
  </div>;
}
