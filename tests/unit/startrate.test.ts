import { describe, it, expect } from 'vitest';
import { startRate } from '../../apps/web/src/features/ScreenShare';
describe('startRate', () => {
  it('adds start bitrate to video codecs only', () => {
    const sdp = 'v=0\r\nm=audio 9 UDP 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\nm=video 9 UDP 96 97 98\r\na=rtpmap:96 VP8/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\na=rtpmap:98 VP9/90000\r\na=fmtp:98 profile-id=0\r\n';
    const out = startRate(sdp, 1500);
    expect(out).toContain('a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=1500');
    expect(out).toContain('a=fmtp:98 profile-id=0;x-google-start-bitrate=1500');
    expect(out).toContain('a=fmtp:97 apt=96\r\n');
    expect(out).toContain('a=fmtp:111 minptime=10;useinbandfec=1\r\n');
    expect(out.match(/x-google-start-bitrate/g)!.length).toBe(2);
  });
});
