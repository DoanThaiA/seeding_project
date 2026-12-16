import type { CustomerTool } from '@seedingsys/contracts';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

export const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
export const COOKIE = 'ss_token';

export type Role = 'admin' | 'reviewer' | 'operator' | 'viewer';
export interface Identity {
  role: Role;
  actor: string;
  /** Customers only: the tools they may open. */
  tools?: CustomerTool[];
  /** Signed in with username + password. */
  userId?: string;
  username?: string;
  displayName?: string;
}

export interface Session extends Identity {
  token: string;
}

export function sessionHome(identity: Identity) {
  const tools = identity.tools;
  if (!tools) return '/';
  return tools.length ? `/${tools[0]}` : '/account';
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Server-side call to the SeedingSys API with the signed-in user's token. */
export async function apiGet<T>(path: string, token?: string): Promise<T> {
  const t = token ?? (await getSession()).token;
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api${path}`, { headers: { Authorization: `Bearer ${t}` }, cache: 'no-store' });
  } catch {
    throw new ApiError(0, `Không kết nối được API (${API_URL}). Kiểm tra dịch vụ api đã chạy chưa.`);
  }
  if (res.status === 401) redirect('/login?expired=1');
  if (!res.ok) {
    const message = res.status >= 500 ? 'Dịch vụ API đang gián đoạn.' : 'API từ chối yêu cầu.';
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

/** Current session (role comes from the API, never trusted from the browser). */
export const getAuthenticatedSession = cache(async (): Promise<Session> => {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) redirect('/login');
  const me = await apiGet<Identity>('/me', token);
  return { ...me, token };
});

export async function getSession() {
  const session = await getAuthenticatedSession();
  if (session.tools) redirect(sessionHome(session));
  return session;
}

export async function getToolSession(tool: CustomerTool) {
  const session = await getAuthenticatedSession();
  if (session.tools && !session.tools.includes(tool)) redirect(sessionHome(session));
  return session;
}

export const can = {
  review: (r: Role) => r === 'admin' || r === 'reviewer',
  operate: (r: Role) => r === 'admin' || r === 'operator',
  admin: (r: Role) => r === 'admin',
};
