import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

/** الأوض القديمة (قبل الحسابات). مؤقت لحد ما Cloudflare تمسحها في الـ migration الجاية. */
export class Room extends DurableObject<Env> {
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
