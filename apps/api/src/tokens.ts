export const DB = Symbol('DB');
export const CLOCK = Symbol('CLOCK');
export const CONFIG = Symbol('CONFIG');
export const STORE = Symbol('STORE');
/** Object store every host reaches (Cloudflare R2), or null when it is not configured. */
export const SHARED_STORE = Symbol('SHARED_STORE');

export type Role = 'admin' | 'reviewer' | 'operator' | 'viewer';
