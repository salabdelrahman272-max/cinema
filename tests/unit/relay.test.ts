import { describe, expect, it } from 'vitest';
import { packChunk, packRelay, parseSignal, unpackChunk, unpackRelay } from '@cinema/shared';

describe('الشير الاحتياطي', () => {
  it('بيلف القطعة ويفكها زي ما هي', () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const c = unpackChunk(packChunk({ start: true, stream: 0xfffffff0, seq: 0, mime: 'video/webm;codecs=vp8,opus', bytes }))!;
    expect(c).toMatchObject({ start: true, stream: 0xfffffff0, seq: 0, mime: 'video/webm;codecs=vp8,opus' });
    expect([...c.bytes]).toEqual([1, 2, 3, 250]);
    const d = unpackChunk(packChunk({ start: false, stream: 7, seq: 42, bytes }))!;
    expect(d).toMatchObject({ start: false, stream: 7, seq: 42 });
    expect([...d.bytes]).toEqual([1, 2, 3, 250]);
  });

  it('بيرفض نوع فيديو غريب أو قطعة ناقصة', () => {
    expect(unpackChunk(packChunk({ start: true, stream: 1, seq: 0, mime: 'text/html', bytes: new Uint8Array() }))).toBeNull();
    expect(unpackChunk(new Uint8Array([2, 0, 0]))).toBeNull();
    expect(unpackChunk(new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it('العنوان بيتقري صح وبيرفض uid مش سليم', () => {
    const p = packRelay('user_abc123', new Uint8Array([5, 6]));
    const r = unpackRelay(p.buffer.slice(0))!;
    expect(r.uid).toBe('user_abc123');
    expect([...r.data]).toEqual([5, 6]);
    expect(unpackRelay(packRelay('a b', new Uint8Array([1])))).toBeNull();
    expect(unpackRelay(new Uint8Array([0, 1, 2]))).toBeNull();
  });

  it('طلب الشير الاحتياطي بيعدي التحقق بنوع فيديو مسموح بس', () => {
    expect(parseSignal({ type: 'relay', sid: 'abcdef12', m: 'video/webm;codecs=vp8,opus' })).toEqual({
      type: 'relay',
      sid: 'abcdef12',
      m: 'video/webm;codecs=vp8,opus'
    });
    expect(parseSignal({ type: 'relay', sid: 'abcdef12', m: 'video/mp4' })).toBeNull();
    expect(parseSignal({ type: 'relay', sid: 'x', m: 'video/webm' })).toBeNull();
  });
});

describe('تأكيد الوصول', () => {
  it('بيقبل أرقام صحيحة بس', () => {
    expect(parseSignal({ type: 'ack', sid: 'abcdef12', s: 4294967295, q: 12 })).toEqual({ type: 'ack', sid: 'abcdef12', s: 4294967295, q: 12 });
    expect(parseSignal({ type: 'ack', sid: 'abcdef12', s: -1, q: 1 })).toBeNull();
    expect(parseSignal({ type: 'ack', sid: 'abcdef12', s: 1.5, q: 1 })).toBeNull();
    expect(parseSignal({ type: 'ack', sid: 'abcdef12', s: 1 })).toBeNull();
  });
});
