'use client';

import { useActionState, useState } from 'react';
import { login } from './actions';

export function LoginForm() {
  const [state, action, pending] = useActionState(login, undefined);
  const [code, setCode] = useState(false);
  return (
    <form action={action}>
      {code ? <div className="field">
        <label htmlFor="token">Mã truy cập</label>
        <input id="token" name="token" type="password" autoComplete="current-password" autoFocus required />
      </div> : <>
        <div className="field">
          <label htmlFor="username">Tên đăng nhập</label>
          <input id="username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus required />
        </div>
        <div className="field">
          <label htmlFor="password">Mật khẩu</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
      </>}
      <button className="primary" type="submit" disabled={pending} style={{ width: '100%' }}>
        {pending ? 'Đang kiểm tra…' : 'Đăng nhập'}
      </button>
      {state?.error && <p className="err" role="alert">{state.error}</p>}
      <p className="muted" style={{ marginTop: 14, textAlign: 'center' }}>
        <button type="button" className="link" onClick={() => setCode(!code)}>
          {code ? 'Đăng nhập bằng tài khoản và mật khẩu' : 'Dùng mã truy cập của quản trị viên'}
        </button>
      </p>
    </form>
  );
}
