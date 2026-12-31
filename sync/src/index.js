import { DurableObject } from 'cloudflare:workers';

/* Vol. 27: the encrypted online copy.
   Every reader has a separate space. What arrives here is already encrypted on their device:
   this code never receives the personal code or the key, so nobody can read the contents from here. */

const MB = 1024 * 1024, ID = /^[0-9a-f]{32}$/, KEY = /^[0-9a-f]{64}$/, PID = /^[\w-]{1,40}$/;
const LIM = { state: 1.5 * MB, photo: 0.7 * MB, space: 20 * MB, photos: 400 };
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const plain = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');

/* One reader's space */
export class Space extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; }
  row() {
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='s'").toArray().length) return null;
    return this.sql.exec('SELECT auth, v FROM s WHERE k=1').toArray()[0] || null;
  }
  ok(auth) { const r = this.row(); return r && r.auth === auth ? r : null; }
  ids() { return this.sql.exec('SELECT id FROM p').toArray().map(r => r.id); }
  size() { return this.sql.exec('SELECT (SELECT COALESCE(SUM(LENGTH(d)),0) FROM p) + (SELECT COALESCE(LENGTH(d),0) FROM s WHERE k=1) AS n').one().n; }
  make(auth) {
    if (this.row()) return false;
    this.sql.exec('CREATE TABLE IF NOT EXISTS s (k INTEGER PRIMARY KEY, auth TEXT, v INTEGER, d BLOB)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS p (id TEXT PRIMARY KEY, d BLOB) WITHOUT ROWID');
    this.sql.exec('INSERT INTO s (k, auth, v, d) VALUES (1, ?, 0, NULL)', auth);
    return true;
  }
  read(auth, v) {
    const r = this.ok(auth); if (!r) return { s: 404 };
    if (r.v === v) return { s: 204 };
    return { s: 200, v: r.v, p: this.ids(), d: this.sql.exec('SELECT d FROM s WHERE k=1').one().d };
  }
  write(auth, base, d) {
    const r = this.ok(auth); if (!r) return { s: 404 };
    if (r.v !== base) return { s: 409 };
    this.sql.exec('UPDATE s SET v=?, d=? WHERE k=1', r.v + 1, d);
    return { s: 200, v: r.v + 1, p: this.ids() };
  }
  photo(auth, id) {
    if (!this.ok(auth)) return { s: 404 };
    const p = this.sql.exec('SELECT d FROM p WHERE id=?', id).toArray()[0];
    return p ? { s: 200, d: p.d } : { s: 404 };
  }
  addPhoto(auth, id, d) {
    if (!this.ok(auth)) return { s: 404 };
    if (this.size() + d.byteLength > LIM.space || this.ids().length >= LIM.photos) return { s: 413 };
    this.sql.exec('INSERT OR REPLACE INTO p (id, d) VALUES (?, ?)', id, d);
    return { s: 200 };
  }
  delPhoto(auth, id) { if (!this.ok(auth)) return { s: 404 }; this.sql.exec('DELETE FROM p WHERE id=?', id); return { s: 200 }; }
  async drop(auth) { if (!this.ok(auth)) return { s: 404 }; await this.ctx.storage.deleteAll(); return { s: 200 }; }
}

/* The door: counts the spaces, so the total never goes past the limit chosen in MAX_SPACES */
export class Gate extends DurableObject {
  tries = new Map();
  async enter(ip, right, max) {
    const now = Date.now(), t = (this.tries.get(ip) || []).filter(x => now - x < 36e5);
    if (t.length >= 20) return { s: 429 };
    t.push(now); this.tries.set(ip, t); if (this.tries.size > 5000) this.tries.clear();
    if (!right) return { s: 403 };
    const n = (await this.ctx.storage.get('n')) || 0;
    if (n >= max) return { s: 507 };
    await this.ctx.storage.put('n', n + 1);
    return { s: 200 };
  }
  async leave() { const n = (await this.ctx.storage.get('n')) || 0; await this.ctx.storage.put('n', Math.max(0, n - 1)); }
}

const run = async (req, env, url) => {
  const path = url.pathname, m = req.method, area = env.AREA ? env.SPACE.jurisdiction(env.AREA) : env.SPACE;
  const space = id => area.get(area.idFromName(id)), gate = env.GATE.get(env.GATE.idFromName('gate'));
  const out = (s, o) => o ? Response.json(o, { status: s }) : new Response(null, { status: s });

  if (path === '/') return new Response('Vol. 27: la copia online funziona.' + (plain(env.PAROLA) ? '' : ' Manca ancora la parola: aggiungi PAROLA in Settings, Variables and Secrets.'), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (path === '/v1/new' && m === 'POST') {
    const b = await req.json().catch(() => ({}));
    if (!ID.test(b.id) || !KEY.test(b.auth)) return out(400);
    const right = !!plain(env.PAROLA) && await sha(plain(b.word)) === await sha(plain(env.PAROLA));
    const g = await gate.enter(req.headers.get('cf-connecting-ip') || '-', right, +env.MAX_SPACES || 3000);
    if (g.s !== 200) return out(g.s);
    let made = false;
    try { made = await space(b.id).make(await sha(b.auth)); } finally { if (!made) await gate.leave(); }
    return out(made ? 201 : 409);
  }
  const id = req.headers.get('x-id') || '', key = (req.headers.get('authorization') || '').slice(7);
  if (!ID.test(id) || !KEY.test(key)) return out(400);
  const auth = await sha(key), s = space(id);
  const body = async max => {
    if (+req.headers.get('content-length') > max) return null;
    const d = await req.arrayBuffer(); return d.byteLength && d.byteLength <= max ? d : null;
  };
  if (path === '/v1/s') {
    if (m === 'GET') {
      const r = await s.read(auth, +(url.searchParams.get('v') ?? -1));
      if (r.s !== 200) return out(r.s);
      return new Response(r.d, { headers: { 'content-type': 'application/octet-stream', 'x-v': String(r.v), 'x-p': r.p.join(',') } });
    }
    if (m === 'PUT') {
      const d = await body(LIM.state); if (!d) return out(413);
      const r = await s.write(auth, +url.searchParams.get('base'), d);
      return r.s === 200 ? out(200, { v: r.v, p: r.p }) : out(r.s);
    }
    if (m === 'DELETE') { const r = await s.drop(auth); if (r.s === 200) await gate.leave(); return out(r.s); }
  }
  const pid = path.startsWith('/v1/p/') ? path.slice(6) : '';
  if (PID.test(pid)) {
    if (m === 'GET') { const r = await s.photo(auth, pid); return r.s === 200 ? new Response(r.d, { headers: { 'content-type': 'application/octet-stream' } }) : out(r.s); }
    if (m === 'PUT') { const d = await body(LIM.photo); if (!d) return out(413); return out((await s.addPhoto(auth, pid, d)).s); }
    if (m === 'DELETE') return out((await s.delPhoto(auth, pid)).s);
  }
  return out(404);
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url), o = req.headers.get('origin'), good = String(env.ORIGINS || '').split(',').map(x => x.trim()).includes(o);
    let r;
    if (req.method === 'OPTIONS') r = new Response(null, { status: 204 });
    else if (o && !good) r = new Response(null, { status: 403 });
    else try { r = await run(req, env, url); } catch (e) { r = new Response(null, { status: 503 }); }
    r = new Response(r.body, r);
    r.headers.set('cache-control', 'no-store'); r.headers.set('vary', 'origin'); r.headers.set('x-content-type-options', 'nosniff');
    if (good) {
      r.headers.set('access-control-allow-origin', o);
      r.headers.set('access-control-allow-methods', 'GET,PUT,POST,DELETE');
      r.headers.set('access-control-allow-headers', 'authorization,x-id,content-type');
      r.headers.set('access-control-expose-headers', 'x-v,x-p');
      r.headers.set('access-control-max-age', '86400');
    }
    return r;
  }
};
