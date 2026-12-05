import { get, put } from '@vercel/blob';
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const KEY = 'state-v1.json';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type,x-bootstrap-key',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};
const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

async function read() {
  const result = await get(KEY, { access: 'private' });
  if (!result || result.statusCode !== 200) return null;
  const raw = await new Response(result.stream).text();
  return JSON.parse(raw);
}

async function write(value) {
  await put(KEY, JSON.stringify(value), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    cacheControlMaxAge: 0
  });
}

const cleanUser = ({ id, username, name, role }) => ({ id, username, name, role });

const passwordRecord = async password => {
  const salt = randomBytes(16).toString('hex');
  const hash = (await scrypt(password, salt, 64)).toString('hex');
  return { salt, hash };
};

const checkPassword = async (password, rec) => {
  if (!rec?.salt || !rec?.hash) return false;
  const candidate = await scrypt(password, rec.salt, 64);
  const expected = Buffer.from(rec.hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
};

const sign = (payload, secret) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
};

const authorize = (request, db) => {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;

  const expected = createHmac('sha256', db.secret).update(body).digest();
  let supplied;
  try {
    supplied = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  } catch {
    return null;
  }
  return payload.exp > Date.now()
    ? db.users.find(user => user.id === payload.sub) || null
    : null;
};

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  try {
    let db = await read();

    if (request.method === 'GET') {
      if (!db) return reply({ initialized: false });
      const user = authorize(request, db);
      if (!user) return reply({ error: 'Sesi tidak berlaku. Silakan masuk kembali.' }, 401);
      return reply({
        initialized: true,
        revision: db.revision,
        data: db.data,
        users: db.users.map(cleanUser),
        user: cleanUser(user)
      });
    }

    if (request.method !== 'POST') return reply({ error: 'Metode tidak didukung.' }, 405);
    const body = await request.json();

    if (body.action === 'bootstrap') {
      if (db) return reply({ error: 'Cloud sudah disiapkan.' }, 409);

      const configured = process.env.BOOTSTRAP_KEY;
      if (!configured || request.headers.get('x-bootstrap-key') !== configured) {
        return reply({ error: 'Kunci penyiapan tidak cocok.' }, 403);
      }

      const incoming = body.data;
      if (!incoming || !Array.isArray(incoming.users) ||
          !incoming.users.some(user => user.role === 'admin' && user.password)) {
        return reply({ error: 'Cadangan harus berisi akun admin.' }, 400);
      }
      if (incoming.users.some(user =>
        user.role === 'admin' && String(user.password).toLowerCase() === 'admin123')) {
        return reply({ error: 'Ganti password admin bawaan di browser lokal sebelum memindahkan data.' }, 400);
      }

      const users = [];
      const auth = {};
      for (const user of incoming.users) {
        if (!user.id || !user.username || !user.password) continue;
        const id = String(user.id);
        users.push(cleanUser({ ...user, id }));
        auth[id] = {
          username: String(user.username),
          ...(await passwordRecord(String(user.password)))
        };
      }
      if (!users.some(user => user.role === 'admin')) {
        return reply({ error: 'Akun admin tidak ditemukan.' }, 400);
      }

      const { users: _users, ...data } = incoming;
      db = { secret: randomBytes(32).toString('hex'), users, auth, data, revision: 1 };
      await write(db);
      return reply({ initialized: true, revision: 1, users: users.map(cleanUser) }, 201);
    }

    if (body.action === 'login') {
      if (!db) return reply({ error: 'Cloud belum disiapkan. Muat cadangan data untuk memulai.' }, 428);
      const user = db.users.find(item =>
        item.username.toLowerCase() === String(body.username || '').trim().toLowerCase()
      );
      const valid = user && await checkPassword(String(body.password || ''), db.auth[user.id]);
      if (!valid) return reply({ error: 'Username atau password tidak cocok.' }, 401);

      const token = sign({ sub: user.id, exp: Date.now() + 12 * 60 * 60 * 1000 }, db.secret);
      return reply({
        token,
        revision: db.revision,
        data: db.data,
        users: db.users.map(cleanUser),
        user: cleanUser(user)
      });
    }

    if (!db) return reply({ error: 'Cloud belum disiapkan.' }, 428);
    const current = authorize(request, db);
    if (!current) return reply({ error: 'Sesi tidak berlaku. Silakan masuk kembali.' }, 401);

    if (body.action === 'save') {
      if (Number(body.revision) !== db.revision) {
        return reply({
          error: 'Data cloud berubah di perangkat lain. Muat ulang agar perubahan terbaru tidak tertimpa.',
          conflict: true,
          revision: db.revision
        }, 409);
      }
      const data = body.data;
      if (!data || typeof data !== 'object' ||
          !Array.isArray(data.orders) || !Array.isArray(data.products)) {
        return reply({ error: 'Format data tidak valid.' }, 400);
      }
      const { users: _users, ...safeData } = data;
      db = { ...db, data: safeData, revision: db.revision + 1 };
      await write(db);
      return reply({ saved: true, revision: db.revision });
    }

    if (body.action === 'createUser') {
      if (current.role !== 'admin') return reply({ error: 'Hanya admin yang dapat menambah akun.' }, 403);
      const u = body.user || {};
      if (!u.username || !u.password || !['admin', 'designer'].includes(u.role)) {
        return reply({ error: 'Data akun tidak lengkap.' }, 400);
      }
      if (db.users.some(x => x.username.toLowerCase() === String(u.username).trim().toLowerCase())) {
        return reply({ error: 'Username sudah dipakai.' }, 409);
      }
      const user = cleanUser({
        id: String(u.id || randomBytes(16).toString('hex')),
        username: String(u.username).trim(),
        name: String(u.name || u.username).trim(),
        role: u.role
      });
      db.users.push(user);
      db.auth[user.id] = {
        username: user.username,
        ...(await passwordRecord(String(u.password)))
      };
      db.revision++;
      await write(db);
      return reply({ user, users: db.users.map(cleanUser), revision: db.revision }, 201);
    }

    if (body.action === 'deleteUser') {
      if (current.role !== 'admin') return reply({ error: 'Hanya admin yang dapat menghapus akun.' }, 403);
      const id = String(body.id || '');
      if (id === current.id) return reply({ error: 'Akun yang sedang digunakan tidak dapat dihapus.' }, 400);
      if (db.data.orders?.some(order => order.designer === id)) {
        return reply({ error: 'Akun masih terhubung dengan pesanan.' }, 409);
      }
      db.users = db.users.filter(user => user.id !== id);
      delete db.auth[id];
      db.revision++;
      await write(db);
      return reply({ users: db.users.map(cleanUser), revision: db.revision });
    }

    if (body.action === 'changePassword') {
      const id = current.id;
      if (!await checkPassword(String(body.currentPassword || ''), db.auth[id])) {
        return reply({ error: 'Password saat ini tidak cocok.' }, 400);
      }
      if (String(body.newPassword || '').length < 4) {
        return reply({ error: 'Password baru minimal 4 karakter.' }, 400);
      }
      db.auth[id] = {
        username: current.username,
        ...(await passwordRecord(String(body.newPassword)))
      };
      db.revision++;
      await write(db);
      return reply({ changed: true, revision: db.revision });
    }

    return reply({ error: 'Aksi tidak dikenali.' }, 400);
  } catch (error) {
    console.error('Ruang Desain API error:', error);
    return reply({ error: 'Server sedang mengalami kendala.' }, 500);
  }
}
