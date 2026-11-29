// سيرفر Hyperbeam وهمي للاختبارات بس
import http from 'node:http';
const sessions = new Map();
const log = [];
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    log.push(req.method + ' ' + req.url);
    if (req.url === '/__log') return send(200, log);
    if (req.headers.authorization !== 'Bearer test') return send(401, { error: 'auth' });
    const m = req.url.match(/^\/v0\/vm(?:\/([\w-]+))?$/);
    if (!m) return send(404, {});
    if (req.method === 'POST' && !m[1]) {
      const b = JSON.parse(body || '{}');
      for (const s of sessions.values()) if (s.tag === b.tag && !s.term) return send(200, s.out);
      const id = 'sess' + Math.random().toString(36).slice(2, 12);
      const out = { session_id: id, embed_url: `https://abcdefghijklmnopqrstuvwxy.hyperbeam.com/${id}?token=t`, admin_token: 'ADM' + id };
      sessions.set(id, { tag: b.tag, out, term: null, body: b });
      return send(200, out);
    }
    const s = m[1] && sessions.get(m[1]);
    if (!s) return send(404, {});
    if (req.method === 'GET') return send(200, { session_id: m[1], termination_date: s.term });
    if (req.method === 'DELETE') { s.term = new Date().toISOString(); return send(200, { session_id: m[1] }); }
    send(405, {});
  });
});
srv.listen(9100, '127.0.0.1', () => console.log('mock hyperbeam on 9100'));
