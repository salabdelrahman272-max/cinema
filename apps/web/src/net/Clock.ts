/**
 * ساعة متزامنة مع السيرفر (زي NTP): بنقيس الفرق بين ساعة الجهاز وساعة السيرفر
 * وناخد أقل عينة في زمن الرحلة لأنها الأدق.
 */
export class Clock {
  private samples: { off: number; rtt: number }[] = [];
  offset = 0;
  rtt = 0;

  now(): number {
    return Date.now() + this.offset;
  }

  sample(clientSent: number, serverTime: number, receivedAt = Date.now()) {
    const rtt = receivedAt - clientSent;
    if (rtt < 0 || rtt > 15000) return;
    this.samples.push({ off: serverTime - (clientSent + rtt / 2), rtt });
    if (this.samples.length > 8) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.off;
    this.rtt = rtt;
  }

  reset() {
    this.samples = [];
  }
}
