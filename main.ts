import './styles.css';
import { ROOM_CODE_RE, ROOM_KEY_RE } from '@cinema/shared';
import { $, prefs } from './lib/core';
import { Landing } from './views/Landing';
import { RoomView } from './views/RoomView';

interface View {
  dispose(): void;
}

const root = $('#app');
let current: View | null = null;

export function parseRoomHash(hash: string): { code: string; key: string } | null {
  const m = hash.match(/^#\/r\/([^/]+)\/([^/?#]+)$/);
  if (!m || !ROOM_CODE_RE.test(m[1]) || !ROOM_KEY_RE.test(m[2])) return null;
  return { code: m[1], key: m[2] };
}

function route() {
  current?.dispose();
  current = null;
  root.textContent = '';
  const r = parseRoomHash(location.hash);
  if (r && prefs.name) current = new RoomView(root, r.code, r.key);
  else current = new Landing(root, r ? { gate: true, onDone: route } : { gate: false, onDone: route });
}

window.addEventListener('hashchange', route);
route();
