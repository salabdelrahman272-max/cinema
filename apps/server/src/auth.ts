import type { Env } from './env';
import type { PublicUser } from './directory';

export const dir = (env: Env) => env.DIR.get(env.DIR.idFromName('main'));

const COOKIE = 'cs';
export const SESSION_MS = 60 * 24 * 60 * 60_000; // شهرين
const ITER = 100_000; // أقصى رقم مسموح في Workers

const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export function randomToken(bytes = 32): string {
  return b64u(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(s: string): Promise<string> {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export async function hashPassword(password: string, salt?: string): Promise<{ hash: string; salt: string }> {
  const s = salt ?? randomToken(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64u(s), iterations: ITER }, key, 256);
  return { hash: b64u(bits), salt: s };
}

export async function verifyPassword(password: string, hash: string, salt: string): Promise<boolean> {
  const h = await hashPassword(password, salt);
  const a = unb64u(h.hash);
  const b = unb64u(hash);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function readCookie(req: Request, name = COOKIE): string | null {
  const raw = req.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export async function startSession(env: Env, uid: string): Promise<string> {
  const token = randomToken();
  await dir(env).newSession(uid, await sha256(token), Date.now() + SESSION_MS);
  return sessionCookie(token, Math.floor(SESSION_MS / 1000));
}

export async function currentUser(req: Request, env: Env): Promise<PublicUser | null> {
  const token = readCookie(req);
  if (!token || token.length > 100) return null;
  return dir(env).sessionUser(await sha256(token));
}

export const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
