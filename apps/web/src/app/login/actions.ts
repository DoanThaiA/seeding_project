'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { API_URL, COOKIE, sessionHome, type Identity } from '@/lib/api';

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  // Set WEB_INSECURE_COOKIE=1 only for plain-HTTP internal testing.
  secure: process.env.NODE_ENV === 'production' && process.env.WEB_INSECURE_COOKIE !== '1',
  path: '/',
  maxAge: 60 * 60 * 12,
});

async function readMessage(res: Response) {
  const body = await res.json().catch(() => null) as { message?: string | string[] } | null;
  return Array.isArray(body?.message) ? body.message.join('; ') : body?.message;
}

export async function login(_prev: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  const username = String(form.get('username') ?? '').trim();
  const password = String(form.get('password') ?? '');
  let token = String(form.get('token') ?? '').trim();
  if (!token && (!username || !password)) return { error: 'Nhập tên đăng nhập và mật khẩu.' };
  let res: Response;
  try {
    if (!token) {
      res = await fetch(`${API_URL}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }), cache: 'no-store' });
      if (res.status === 401 || res.status === 429 || res.status === 400) {
        return { error: res.status === 400 ? 'Tên đăng nhập hoặc mật khẩu không đúng.' : (await readMessage(res)) ?? 'Không đăng nhập được.' };
      }
      if (!res.ok) return { error: `API trả lỗi ${res.status}.` };
      token = ((await res.json()) as { token: string }).token;
    }
    res = await fetch(`${API_URL}/api/me`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
  } catch {
    return { error: 'Không kết nối được API. Kiểm tra dịch vụ api đã chạy chưa.' };
  }
  if (res.status === 401) return { error: 'Mã truy cập không đúng.' };
  if (!res.ok) return { error: `API trả lỗi ${res.status}.` };
  const identity = await res.json() as Identity;
  (await cookies()).set(COOKIE, token, cookieOptions());
  redirect(sessionHome(identity));
}

export async function logout() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  // End the server-side session too (access codes have none; the call is then a no-op).
  if (token) await fetch(`${API_URL}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
    .catch(() => undefined);
  jar.delete(COOKIE);
  redirect('/login');
}
