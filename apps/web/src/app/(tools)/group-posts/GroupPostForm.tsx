'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { GROUP_POST_IMAGE_TYPES, GROUP_POST_MAX_GROUPS, GROUP_POST_MAX_IMAGE_BYTES, GROUP_POST_MAX_IMAGES, GROUP_POST_MAX_TEXT,
  type GroupPostImage } from '@seedingsys/contracts';
import { bff } from '@/components/client';
import { GroupSearchPicker } from './GroupSearchPicker';
import { defaultScheduleDraft, readSchedule, ScheduleFields } from './ScheduleFields';
import { fmtTime } from '@/lib/format';

type Photo = { file: File; url: string; uploaded?: GroupPostImage };
const MAX_MB = GROUP_POST_MAX_IMAGE_BYTES / 1024 / 1024;

/**
 * Upload the photos that are not on the server yet, one per request (the server takes at most 64 MB a request).
 * The server keeps each photo once, so a retry is harmless.
 */
async function uploadPhotos(photos: Photo[], progress: (done: number) => void): Promise<{ images: GroupPostImage[] } | { error: string }> {
  for (const [index, photo] of photos.entries()) {
    if (photo.uploaded) continue;
    progress(index);
    const body = new FormData();
    body.append('images', photo.file, photo.file.name);
    try {
      const response = await fetch('/bff/group-posts/images', { method: 'POST', headers: { 'x-requested-with': 'seedingsys' }, body });
      if (response.status === 401) window.location.href = '/login?expired=1';
      const result = await response.json().catch(() => ({})) as GroupPostImage[] | { message?: string | string[] };
      if (!response.ok || !Array.isArray(result) || result.length !== 1) {
        const message = Array.isArray(result) ? null : result.message;
        return { error: (Array.isArray(message) ? message.join(', ') : message)
          ?? (response.status === 413 ? `Ảnh ${index + 1} lớn hơn ${MAX_MB} MB.` : `Không tải được ảnh ${index + 1} lên.`) };
      }
      photo.uploaded = result[0];
    } catch {
      return { error: 'Không kết nối được máy chủ để tải ảnh.' };
    }
  }
  return { images: photos.map(photo => photo.uploaded!) };
}

export function GroupPostForm({ targets }: { targets: Array<{ id: string; code: string; name: string }> }) {
  const router = useRouter();
  const lastRequest = useRef<{ id: string; draft: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [targetId, setTargetId] = useState('');
  const [links, setLinks] = useState('');
  const [scheduleDraft, setScheduleDraft] = useState(() => defaultScheduleDraft());
  const [photos, setPhotos] = useState<Photo[]>([]);
  const photoInput = useRef<HTMLInputElement>(null);
  const shownPhotos = useRef<Photo[]>([]);
  shownPhotos.current = photos;
  useEffect(() => () => shownPhotos.current.forEach(photo => URL.revokeObjectURL(photo.url)), []);

  function addPhotos(files: FileList | null) {
    const chosen = Array.from(files ?? []);
    if (photoInput.current) photoInput.current.value = '';
    const wrong = chosen.find(file => !(file.type in GROUP_POST_IMAGE_TYPES));
    const large = chosen.find(file => file.size > GROUP_POST_MAX_IMAGE_BYTES);
    if (wrong || large) {
      setNotice({ error: true, text: wrong ? `“${wrong.name}” không phải ảnh JPG, PNG, WebP hoặc GIF.` : `“${large!.name}” lớn hơn ${MAX_MB} MB.` });
      return;
    }
    if (photos.length + chosen.length > GROUP_POST_MAX_IMAGES) {
      setNotice({ error: true, text: `Tối đa ${GROUP_POST_MAX_IMAGES} ảnh cho một bài.` });
      return;
    }
    setNotice(null);
    setPhotos([...photos, ...chosen.map(file => ({ file, url: URL.createObjectURL(file) }))]);
  }
  function removePhoto(index: number) {
    URL.revokeObjectURL(photos[index].url);
    setPhotos(photos.filter((_, i) => i !== index));
  }
  function movePhoto(index: number) {
    const next = [...photos];
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
    setPhotos(next);
  }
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
    setBusy(true);
    setNotice(null);
    const uploaded = await uploadPhotos(photos, done => setNotice({ text: `Đang tải ảnh ${done + 1}/${photos.length} lên…` }));
    if ('error' in uploaded) {
      setNotice({ error: true, text: uploaded.error });
      setBusy(false);
      return;
    }
    const data = { targetId, groupUrls, text, schedule: plan.schedule, images: uploaded.images };
    const draft = JSON.stringify(data);
    if (lastRequest.current?.draft !== draft) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      lastRequest.current = { draft, id: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') };
    }
    setNotice(null);
    const response = await bff<{ count: number; scheduledAt?: (string | null)[] }>('POST', 'group-posts', { ...data, requestId: lastRequest.current.id });
    if (response.ok) {
      setLinks('');
      photos.forEach(photo => URL.revokeObjectURL(photo.url));
      setPhotos([]);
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
    <div className="field">
      <label htmlFor="group-post-photos">Ảnh đính kèm (không bắt buộc)</label>
      <input id="group-post-photos" ref={photoInput} type="file" multiple accept={Object.keys(GROUP_POST_IMAGE_TYPES).join(',')}
        disabled={busy || photos.length >= GROUP_POST_MAX_IMAGES} onChange={event => addPhotos(event.target.files)} aria-describedby="group-photos-help" />
      <small id="group-photos-help" className="muted">
        {photos.length}/{GROUP_POST_MAX_IMAGES} ảnh · JPG, PNG, WebP hoặc GIF, mỗi ảnh tối đa {MAX_MB} MB · ảnh lên bài theo đúng thứ tự dưới đây.</small>
      {photos.length > 0 && <ol className="photo-picks">
        {photos.map((photo, index) => <li key={photo.url}>
          {/* eslint-disable-next-line @next/next/no-img-element -- local preview of a file the user picked */}
          <img src={photo.url} alt={`Ảnh ${index + 1}: ${photo.file.name}`} />
          <span>{index + 1}</span>
          <div className="actions">
            {index > 0 && <button type="button" className="sm" disabled={busy} onClick={() => movePhoto(index)}
              aria-label={`Đưa ảnh ${index + 1} lên trước`}>←</button>}
            <button type="button" className="sm" disabled={busy} onClick={() => removePhoto(index)} aria-label={`Bỏ ảnh ${index + 1}`}>Bỏ</button>
          </div>
        </li>)}
      </ol>}
    </div>
    <ScheduleFields draft={scheduleDraft} setDraft={setScheduleDraft} count={groupUrls.length} disabled={busy} />
    {!targets.length && <p className="muted">Chưa có hồ sơ B nào được giao cho bạn, hoặc hồ sơ chưa bật và chưa cấu hình phiên Facebook. Liên hệ quản trị viên.</p>}
    <button type="submit" className="primary" disabled={busy || !targets.length}>
      {busy ? 'Đang gửi…' : scheduleDraft.mode === 'now' ? 'Đăng vào group' : 'Hẹn giờ đăng'}</button>
    {notice && <p className={notice.error ? 'err' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}
