import { DurableObject } from 'cloudflare:workers';
import type { Gender } from '@cinema/shared';
import type { Env } from './env';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  g: Gender;
}

export interface RoomRow {
  code: string;
  key: string;
  title: string;
  owner: string;
  ownerName: string;
  created: number;
  last: number;
}

/** أقصى عدد أوض للحساب الواحد */
export const MAX_ROOMS_PER_USER = 30;
const FAIL_LIMIT = 8;
const FAIL_LOCK_MS = 15 * 60_000;

/**
 * دليل الموقع: الحسابات، الجلسات، ومين صاحب أنهي أوضة ومين دخلها.
 * Durable Object واحد بقاعدة SQLite — كفاية جداً لحجم الموقع ده.
 * الباسوردات بتتعمل لها hash في الـ Worker، والدليل بيشيل الـ hash بس.
 */
export class Directory extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, g TEXT NOT NULL,
        hash TEXT NOT NULL, salt TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_uid ON sessions(uid);
      CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, key TEXT NOT NULL, owner TEXT NOT NULL, title TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS rooms_owner ON rooms(owner);
      CREATE TABLE IF NOT EXISTS joins (uid TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, code));
      CREATE INDEX IF NOT EXISTS joins_code ON joins(code);
      CREATE TABLE IF NOT EXISTS fails (email TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL);
    `);
  }

  /* ---------- حسابات ---------- */

  async createUser(u: PublicUser & { hash: string; salt: string }): Promise<boolean> {
    if (this.sql.exec('SELECT 1 FROM users WHERE email = ?', u.email).toArray().length) return false;
    this.sql.exec(
      'INSERT INTO users (id, email, name, g, hash, salt, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      u.id,
      u.email,
      u.name,
      u.g,
      u.hash,
      u.salt,
      Date.now()
    );
    return true;
  }

  /** بيرجّع بيانات الدخول، أو locked لو فيه محاولات غلط كتير */
  async credentials(email: string): Promise<{ locked: true } | { locked: false; user: (PublicUser & { hash: string; salt: string }) | null }> {
    const f = this.sql.exec('SELECT n, until FROM fails WHERE email = ?', email).toArray()[0] as { n: number; until: number } | undefined;
    if (f && f.n >= FAIL_LIMIT && f.until > Date.now()) return { locked: true };
    const row = this.sql.exec('SELECT id, email, name, g, hash, salt FROM users WHERE email = ?', email).toArray()[0];
    return { locked: false, user: (row as unknown as PublicUser & { hash: string; salt: string }) ?? null };
  }

  async loginFailed(email: string): Promise<void> {
    const now = Date.now();
    const f = this.sql.exec('SELECT n, until FROM fails WHERE email = ?', email).toArray()[0] as { n: number; until: number } | undefined;
    const n = f && f.until > now ? f.n + 1 : 1;
    this.sql.exec('INSERT OR REPLACE INTO fails (email, n, until) VALUES (?, ?, ?)', email, n, now + FAIL_LOCK_MS);
  }

  async loginOk(email: string): Promise<void> {
    this.sql.exec('DELETE FROM fails WHERE email = ?', email);
  }

  async updateUser(uid: string, name: string, g: Gender): Promise<PublicUser | null> {
    this.sql.exec('UPDATE users SET name = ?, g = ? WHERE id = ?', name, g, uid);
    return this.user(uid);
  }

  private user(uid: string): PublicUser | null {
    return (this.sql.exec('SELECT id, email, name, g FROM users WHERE id = ?', uid).toArray()[0] as unknown as PublicUser) ?? null;
  }

  /* ---------- جلسات ---------- */

  async newSession(uid: string, th: string, exp: number): Promise<void> {
    this.sql.exec('INSERT INTO sessions (th, uid, exp) VALUES (?, ?, ?)', th, uid, exp);
    // تنضيف الجلسات اللي خلصت من وقت للتاني
    if (Math.random() < 0.05) this.sql.exec('DELETE FROM sessions WHERE exp < ?', Date.now());
  }

  async sessionUser(th: string): Promise<PublicUser | null> {
    const s = this.sql.exec('SELECT uid, exp FROM sessions WHERE th = ?', th).toArray()[0] as { uid: string; exp: number } | undefined;
    if (!s) return null;
    if (s.exp < Date.now()) {
      this.sql.exec('DELETE FROM sessions WHERE th = ?', th);
      return null;
    }
    return this.user(s.uid);
  }

  async endSession(th: string): Promise<void> {
    this.sql.exec('DELETE FROM sessions WHERE th = ?', th);
  }

  /* ---------- أوض ---------- */

  async ownedCount(uid: string): Promise<number> {
    return (this.sql.exec('SELECT COUNT(*) AS n FROM rooms WHERE owner = ?', uid).one() as { n: number }).n;
  }

  async addRoom(code: string, key: string, owner: string, title: string): Promise<void> {
    const now = Date.now();
    this.sql.exec('INSERT INTO rooms (code, key, owner, title, created) VALUES (?, ?, ?, ?, ?)', code, key, owner, title, now);
    this.sql.exec('INSERT OR REPLACE INTO joins (uid, code, at) VALUES (?, ?, ?)', owner, code, now);
  }

  async removeRoom(code: string): Promise<void> {
    this.sql.exec('DELETE FROM rooms WHERE code = ?', code);
    this.sql.exec('DELETE FROM joins WHERE code = ?', code);
  }

  /** حد دخل الأوضة — بتظهر في لستته على كل أجهزته */
  async touchJoin(uid: string, code: string): Promise<void> {
    if (!this.sql.exec('SELECT 1 FROM rooms WHERE code = ?', code).toArray().length) return;
    this.sql.exec('INSERT OR REPLACE INTO joins (uid, code, at) VALUES (?, ?, ?)', uid, code, Date.now());
  }

  /** يشيل أوضة من لستته (لو مش صاحبها) */
  async leave(uid: string, code: string): Promise<void> {
    this.sql.exec('DELETE FROM joins WHERE uid = ? AND code = ? AND code NOT IN (SELECT code FROM rooms WHERE owner = ?)', uid, code, uid);
  }

  async myRooms(uid: string): Promise<RoomRow[]> {
    return this.sql
      .exec(
        `SELECT r.code, r.key, r.title, r.owner, u.name AS ownerName, r.created, j.at AS last
         FROM joins j JOIN rooms r ON r.code = j.code LEFT JOIN users u ON u.id = r.owner
         WHERE j.uid = ? ORDER BY j.at DESC LIMIT 100`,
        uid
      )
      .toArray() as unknown as RoomRow[];
  }
}
