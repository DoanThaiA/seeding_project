'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { FRIEND_COLLECTION_MAX_PROFILES, type FriendCollectionRun } from '@seedingsys/contracts';
import { bff } from '@/components/client';
import styles from './friend-collections.module.css';

export function StartCollection({ targets }: { targets: Array<{ id: string; code: string; name: string }> }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    const response = await bff<{ run: FriendCollectionRun }>('POST', 'friend-collections', {
      profileUrl: values.get('profileUrl'),
      targetId: values.get('targetId'),
      profileLimit: Number(values.get('profileLimit')),
    });
    if (response.ok) router.push('/friend-collections?run=' + response.data.run.id);
    else setError(response.error);
    setBusy(false);
  }

  return <form className={`card ${styles.form}`} onSubmit={start}>
    <h2>Tạo lượt gom</h2>
    <label className="field">Liên kết hồ sơ Facebook
      <input name="profileUrl" placeholder="https://www.facebook.com/…" required maxLength={2000} />
    </label>
    <label className="field">Phiên Facebook B
      <select name="targetId" defaultValue="" required>
        <option value="" disabled>Chọn phiên B</option>
        {targets.map(target => <option key={target.id} value={target.id}>{target.code} · {target.name}</option>)}
      </select>
    </label>
    <label className="field">Số bạn bè tối đa
      <input name="profileLimit" type="number" min={1} max={FRIEND_COLLECTION_MAX_PROFILES} defaultValue={10} required />
    </label>
    {!targets.length && <p className="muted">Cần một hồ sơ B đang bật và đã đăng nhập Facebook.</p>}
    <button type="submit" className="primary" disabled={busy || !targets.length}>{busy ? 'Đang gửi…' : 'Bắt đầu gom'}</button>
    {error && <p className="err" role="alert">{error}</p>}
  </form>;
}
