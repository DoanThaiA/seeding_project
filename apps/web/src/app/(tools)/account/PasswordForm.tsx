'use client';

import { useState, type FormEvent } from 'react';
import { bff } from '@/components/client';

export function PasswordForm() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const next = String(values.get('next') ?? '');
    if (next !== values.get('confirm')) {
      setNotice({ text: 'Hai lần nhập mật khẩu mới chưa khớp.', error: true });
      return;
    }
    setBusy(true);
    const res = await bff('POST', 'auth/password', { current: values.get('current'), next });
    setBusy(false);
    if (res.ok) form.reset();
    setNotice(res.ok ? { text: 'Đã đổi mật khẩu. Các thiết bị khác đã được đăng xuất.' } : { text: res.error, error: true });
  }

  return <form className="card" onSubmit={submit}>
    <h2>Đổi mật khẩu</h2>
    <label className="field">Mật khẩu hiện tại<input name="current" type="password" autoComplete="current-password" required /></label>
    <label className="field">Mật khẩu mới<input name="next" type="password" autoComplete="new-password" minLength={8} required /></label>
    <label className="field">Nhập lại mật khẩu mới<input name="confirm" type="password" autoComplete="new-password" minLength={8} required /></label>
    <button className="primary" disabled={busy}>{busy ? 'Đang lưu…' : 'Đổi mật khẩu'}</button>
    {notice && <p className={notice.error ? 'err' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}
