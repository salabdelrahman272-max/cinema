import type { ClientMessage, ServerMessage } from '@cinema/shared';

export type SocketState = 'connecting' | 'open' | 'reconnecting' | 'offline' | 'replaced' | 'invalid' | 'outdated' | 'deleted';

interface Options {
  url: string;
  hello: () => ClientMessage;
  onMessage: (m: ServerMessage) => void;
  onState: (s: SocketState) => void;
  /** بيتنده لما الاتصال يفشل كذا مرة قبل ما يفتح — عشان نعرف لو اللينك نفسه غلط */
  checkInvalid: () => Promise<boolean>;
}

/**
 * اتصال WebSocket مابيستسلمش:
 * - بيرجع لوحده بتأخير متزايد مع عشوائية
 * - بيكتشف الاتصال الميت (watchdog) ويعيده
 * - بيرجع فوراً لما النت يرجع أو التاب يتفتح
 */
export class RoomSocket {
  private ws: WebSocket | null = null;
  private state: SocketState = 'connecting';
  private attempts = 0;
  private failsBeforeOpen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private stopped = false;
  welcomed = false;

  constructor(private o: Options) {
    window.addEventListener('online', this.kick);
    window.addEventListener('offline', this.markOffline);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  start() {
    this.connect();
    this.watchdog = setInterval(() => this.check(), 5000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    window.removeEventListener('online', this.kick);
    window.removeEventListener('offline', this.markOffline);
    document.removeEventListener('visibilitychange', this.onVisible);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000, 'bye');
    } catch {
      /* */
    }
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.welcomed;
  }

  send(m: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.welcomed && m.t !== 'hello' && m.t !== 'time') return false;
    try {
      this.ws.send(JSON.stringify(m));
      return true;
    } catch {
      return false;
    }
  }

  rehello() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(this.o.hello()));
  }

  private setState(s: SocketState) {
    if (this.state === s) return;
    this.state = s;
    this.o.onState(s);
  }

  private connect() {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const old = this.ws;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* */
      }
    }
    this.welcomed = false;
    this.setState(this.attempts === 0 ? 'connecting' : navigator.onLine === false ? 'offline' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch {
      this.schedule();
      return;
    }
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.lastSeen = Date.now();
      ws.send(JSON.stringify(this.o.hello()));
    };
    ws.onmessage = ev => {
      this.lastSeen = Date.now();
      if (ev.data === 'pong') return;
      let m: ServerMessage;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.t === 'welcome') {
        this.welcomed = true;
        this.attempts = 0;
        this.failsBeforeOpen = 0;
        this.setState('open');
      }
      this.o.onMessage(m);
    };
    ws.onclose = ev => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.welcomed = false;
      if (ev.code === 4001) return this.setState('replaced');
      if (ev.code === 4002) return this.setState('outdated');
      if (ev.code === 4004) {
        this.stopped = true;
        return this.setState('deleted');
      }
      if (!opened) this.failsBeforeOpen++;
      if (this.failsBeforeOpen >= 3 && navigator.onLine !== false) {
        this.o.checkInvalid().then(bad => {
          if (bad) {
            this.stopped = true;
            this.setState('invalid');
          } else this.schedule();
        });
        this.failsBeforeOpen = 0;
        return;
      }
      this.schedule();
    };
    ws.onerror = () => {
      /* onclose هيتنده */
    };
  }

  private schedule() {
    if (this.stopped) return;
    this.setState(navigator.onLine === false ? 'offline' : 'reconnecting');
    const delay = Math.min(8000, 400 * 2 ** Math.min(this.attempts, 5)) * (0.7 + Math.random() * 0.6);
    this.attempts++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private check() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastSeen > 12000) {
      // اتصال ميت (النت قطع من غير ما المتصفح يعرف)
      this.ws = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* */
      }
      this.schedule();
      return;
    }
    try {
      ws.send('ping');
    } catch {
      /* */
    }
  }

  private kick = () => {
    if (this.stopped || this.state === 'replaced') return;
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      this.attempts = 0;
      this.connect();
    } else this.check();
  };

  private markOffline = () => {
    if (!this.isOpen) this.setState('offline');
  };

  private onVisible = () => {
    if (document.visibilityState === 'visible') this.kick();
  };
}
import type { ClientMessage, ServerMessage } from '@cinema/shared';

export type SocketState = 'connecting' | 'open' | 'reconnecting' | 'offline' | 'replaced' | 'invalid' | 'outdated';

interface Options {
  url: string;
  hello: () => ClientMessage;
  onMessage: (m: ServerMessage) => void;
  onState: (s: SocketState) => void;
  /** بيتنده لما الاتصال يفشل كذا مرة قبل ما يفتح — عشان نعرف لو اللينك نفسه غلط */
  checkInvalid: () => Promise<boolean>;
}

/**
 * اتصال WebSocket مابيستسلمش:
 * - بيرجع لوحده بتأخير متزايد مع عشوائية
 * - بيكتشف الاتصال الميت (watchdog) ويعيده
 * - بيرجع فوراً لما النت يرجع أو التاب يتفتح
 */
export class RoomSocket {
  private ws: WebSocket | null = null;
  private state: SocketState = 'connecting';
  private attempts = 0;
  private failsBeforeOpen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private stopped = false;
  welcomed = false;

  constructor(private o: Options) {
    window.addEventListener('online', this.kick);
    window.addEventListener('offline', this.markOffline);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  start() {
    this.connect();
    this.watchdog = setInterval(() => this.check(), 5000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    window.removeEventListener('online', this.kick);
    window.removeEventListener('offline', this.markOffline);
    document.removeEventListener('visibilitychange', this.onVisible);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000, 'bye');
    } catch {
      /* */
    }
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.welcomed;
  }

  send(m: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.welcomed && m.t !== 'hello' && m.t !== 'time') return false;
    try {
      this.ws.send(JSON.stringify(m));
      return true;
    } catch {
      return false;
    }
  }

  rehello() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(this.o.hello()));
  }

  private setState(s: SocketState) {
    if (this.state === s) return;
    this.state = s;
    this.o.onState(s);
  }

  private connect() {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const old = this.ws;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* */
      }
    }
    this.welcomed = false;
    this.setState(this.attempts === 0 ? 'connecting' : navigator.onLine === false ? 'offline' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch {
      this.schedule();
      return;
    }
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.lastSeen = Date.now();
      ws.send(JSON.stringify(this.o.hello()));
    };
    ws.onmessage = ev => {
      this.lastSeen = Date.now();
      if (ev.data === 'pong') return;
      let m: ServerMessage;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.t === 'welcome') {
        this.welcomed = true;
        this.attempts = 0;
        this.failsBeforeOpen = 0;
        this.setState('open');
      }
      this.o.onMessage(m);
    };
    ws.onclose = ev => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.welcomed = false;
      if (ev.code === 4001) return this.setState('replaced');
      if (ev.code === 4002) return this.setState('outdated');
      if (!opened) this.failsBeforeOpen++;
      if (this.failsBeforeOpen >= 3 && navigator.onLine !== false) {
        this.o.checkInvalid().then(bad => {
          if (bad) {
            this.stopped = true;
            this.setState('invalid');
          } else this.schedule();
        });
        this.failsBeforeOpen = 0;
        return;
      }
      this.schedule();
    };
    ws.onerror = () => {
      /* onclose هيتنده */
    };
  }

  private schedule() {
    if (this.stopped) return;
    this.setState(navigator.onLine === false ? 'offline' : 'reconnecting');
    const delay = Math.min(8000, 400 * 2 ** Math.min(this.attempts, 5)) * (0.7 + Math.random() * 0.6);
    this.attempts++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private check() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastSeen > 12000) {
      // اتصال ميت (النت قطع من غير ما المتصفح يعرف)
      this.ws = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* */
      }
      this.schedule();
      return;
    }
    try {
      ws.send('ping');
    } catch {
      /* */
    }
  }

  private kick = () => {
    if (this.stopped || this.state === 'replaced') return;
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      this.attempts = 0;
      this.connect();
    } else this.check();
  };

  private markOffline = () => {
    if (!this.isOpen) this.setState('offline');
  };

  private onVisible = () => {
    if (document.visibilityState === 'visible') this.kick();
  };
}
