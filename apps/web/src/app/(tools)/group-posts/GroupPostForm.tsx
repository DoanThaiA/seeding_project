'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { GROUP_POST_MAX_GROUPS, GROUP_POST_MAX_TEXT } from '@seedingsys/contracts';
import { bff } from '@/components/client';
import { GroupSearchPicker } from './GroupSearchPicker';
import { defaultScheduleDraft, readSchedule, ScheduleFields } from './ScheduleFields';
import { fmtTime } from '@/lib/format';

export function GroupPostForm({ targets }: { targets: Array<{ id: string; code: string; name: string }> }) {
  const router = useRouter();
  const lastRequest = useRef<{ id: string; draft: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [targetId, setTargetId] = useState('');
  const [links, setLinks] = useState('');
  const [scheduleDraft, setScheduleDraft] = useState(() => defaultScheduleDraft());
  const groupUrls = [...new Set(links.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const values = new FormData(event.currentTarget);
    const text = String(values.get('text') ?? '');
    if (!groupUrls.length || groupUrls.length > GROUP_POST_MAX_GROUPS || !text.trim()) {
      setNotice({ error: true, text: `Nhập nội dung và từ 1 đến ${GROUP_POST_MAX_GROUPS} liên kết group.` });
      return;
    }
    const plan = readSchedule(scheduleDraft);
    if ('error' in plan) {
      setNotice({ error: true, text: plan.error });
      return;
    }
    const data = { targetId, groupUrls, text, schedule: plan.schedule };
    const draft = JSON.stringify(data);
    if (lastRequest.current?.draft !== draft) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      lastRequest.current = { draft, id: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') };
    }
    setBusy(true);
    setNotice(null);
    const response = await bff<{ count: number; scheduledAt?: (string | null)[] }>('POST', 'group-posts', { ...data, requestId: lastRequest.current.id });
    if (response.ok) {
      setLinks('');
      lastRequest.current = null;
      const times = (response.data.scheduledAt ?? []).filter((at): at is string => !!at);
      setNotice({ text: times.length
        ? `Đã hẹn ${response.data.count} bài, từ ${fmtTime(times[0])} đến ${fmtTime(times[times.length - 1])}.`
        : `Đã đưa ${response.data.count} lượt đăng vào hàng chờ.` });
      router.refresh();
    } else {
      setNotice({ text: response.error, error: true });
    }
    setBusy(false);
  }

  return <form className="card" onSubmit={submit}>
    <h2>Soạn bài</h2>
    <label className="field">Hồ sơ Facebook B
      <select name="targetId" value={targetId} onChange={event => setTargetId(event.target.value)} required disabled={busy || !targets.length}>
        <option value="" disabled>Chọn hồ sơ B</option>
        {targets.map(target => <option key={target.id} value={target.id}>{target.code} · {target.name}</option>)}
      </select>
    </label>
    <GroupSearchPicker key={targetId} targetId={targetId} groupUrls={groupUrls} setGroupUrls={urls => setLinks(urls.join('\n'))} disabled={busy} />
    <label className="field">Danh sách group đăng bài
      <textarea name="groupUrls" rows={4} required disabled={busy} value={links} onChange={event => setLinks(event.target.value)}
        aria-describedby="group-links-help" placeholder="Chọn từ kết quả tìm kiếm hoặc dán link group" />
      <small id="group-links-help" className="muted">Đã chọn {groupUrls.length}/{GROUP_POST_MAX_GROUPS} group. Có thể dán mỗi dòng một link.</small>
    </label>
    <label className="field">Nội dung bài đăng
      <textarea name="text" rows={8} maxLength={GROUP_POST_MAX_TEXT} required disabled={busy} />
    </label>
    <ScheduleFields draft={scheduleDraft} setDraft={setScheduleDraft} count={groupUrls.length} disabled={busy} />
    {!targets.length && <p className="muted">Chưa có hồ sơ B nào được giao cho bạn, hoặc hồ sơ chưa bật và chưa cấu hình phiên Facebook. Liên hệ quản trị viên.</p>}
    <button type="submit" className="primary" disabled={busy || !targets.length}>
      {busy ? 'Đang gửi…' : scheduleDraft.mode === 'now' ? 'Đăng vào group' : 'Hẹn giờ đăng'}</button>
    {notice && <p className={notice.error ? 'err' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}
