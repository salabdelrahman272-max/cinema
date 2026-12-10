import type { CinemaRoom } from './room';
import type { Directory } from './directory';

export interface Env {
  ROOMS: DurableObjectNamespace<CinemaRoom>;
  DIR: DurableObjectNamespace<Directory>;
  ASSETS: Fetcher;
  /** مفتاح Hyperbeam — مطلوب للمتصفح المشترك */
  HB_API_KEY?: string;
  /** بيتغير في الاختبارات بس */
  HB_API_BASE?: string;
  /** اختياري: بروفايل محفوظ للمتصفح عشان اللوجينات تفضل */
  HB_PROFILE_ID?: string;
  /** اختياري: Cloudflare Realtime TURN لشير الشاشة على أي شبكة */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  /** اختياري: لو الموقع مرفوع على دومين تاني (GitHub Pages مثلاً) */
  ALLOWED_ORIGINS?: string;
}
