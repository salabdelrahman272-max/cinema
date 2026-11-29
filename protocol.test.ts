import { describe, expect, it } from 'vitest';
import { parseClientMessage, positionAt, youtubeId, newRoomCode, newRoomKey, ROOM_CODE_RE, ROOM_KEY_RE, cleanName, PROTOCOL_VERSION } from '../../packages/shared/src';

describe('protocol', () => {
  it('accepts a valid hello and trims the name', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'hello', uid: 'abcdefgh', name: '  أرنوبة  ', g: 'f', v: PROTOCOL_VERSION }))).toEqual({ t: 'hello', uid: 'abcdefgh', name: 'أرنوبة', g: 'f', v: PROTOCOL_VERSION });
  });
  it('rejects junk and malicious payloads', () => {
    for (const bad of ['', 'nope', '{"t":"hello"}', '{"t":"chat","id":"x","text":"hi"}', '{"t":"media","src":{"kind":"url","url":"javascript:alert(1)"}}',
      '{"t":"media","src":{"kind":"yt","id":"bad"}}', '{"t":"pb","p":true,"ct":-1,"at":1}', '{"t":"rx","e":"💩"}', '{"t":"rtc","to":"abcdefgh","d":{"type":"offer","sid":"abcdefgh"}}', '{"t":"nav","url":"file:///etc/passwd"}'])
      expect(parseClientMessage(bad)).toBeNull();
  });
  it('caps chat length and drops empty chat', () => {
    const m = parseClientMessage({ t: 'chat', id: 'abcdefgh', text: 'x'.repeat(5000) });
    expect(m && m.t === 'chat' && m.text.length).toBe(2000);
    expect(parseClientMessage({ t: 'chat', id: 'abcdefgh', text: '   ' })).toBeNull();
  });
  it('strips control characters from names', () => {
    expect(cleanName('تعل\u0000وب\n')).toBe('تعلوب');
  });
  it('parses rtc signals', () => {
    expect(parseClientMessage({ t: 'rtc', to: 'abcdefgh', d: { type: 'ice', sid: 'abcdefgh', c: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } } })).toBeTruthy();
    expect(parseClientMessage({ t: 'rtc', to: 'abcdefgh', d: { type: 'ice', sid: 'abcdefgh', c: null } })).toBeTruthy();
  });
});

describe('youtubeId', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?si=abc', 'dQw4w9WgXcQ'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/embed/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://evil.com/watch?v=dQw4w9WgXcQ', null],
    ['hello', null]
  ])('%s', (u, id) => expect(youtubeId(u)).toBe(id));
});

describe('ids & time', () => {
  it('room codes and keys match their patterns', () => {
    for (let i = 0; i < 200; i++) {
      expect(newRoomCode()).toMatch(ROOM_CODE_RE);
      expect(newRoomKey()).toMatch(ROOM_KEY_RE);
    }
  });
  it('positionAt advances only while playing', () => {
    expect(positionAt({ p: true, ct: 10, at: 1000 }, 3500)).toBeCloseTo(12.5);
    expect(positionAt({ p: false, ct: 10, at: 1000 }, 9000)).toBe(10);
  });
});
