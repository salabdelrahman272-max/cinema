// سيرفر ملفات صغير بيدعم Range (زي أي CDN) عشان التقديم في الفيديو يشتغل
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
http.createServer((req, res) => {
  const f = path.join(dir, path.basename(req.url.split('?')[0]));
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  const size = fs.statSync(f).size;
  const h = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
  const r = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (r) {
    const start = r[1] ? +r[1] : 0, end = r[2] ? +r[2] : size - 1;
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(f, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...h, 'Content-Length': size });
  fs.createReadStream(f).pipe(res);
}).listen(8081, '127.0.0.1', () => console.log('static on 8081'));
