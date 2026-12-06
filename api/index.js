import { del, get, list, put } from '@vercel/blob';
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const KEY = 'state-v1.json';

const reply = (res, body, status = 200) => res.status(status).json(body);
const setCors = res => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,x-bootstrap-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
};
const header = (req, name) => {
  const value = req.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};
const requestBody = req => {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  return {};
};

async function read() {
  const result = await get(KEY, { access: 'private', useCache: false });
  if (!result || result.statusCode !== 200) return null;
  const raw = await new Response(result.stream).text();
  const database = JSON.parse(raw);
  Object.defineProperty(database, '_blobMeta', { value: result.blob, enumerable: false });
  return database;
}


// Cross-instance distributed mutex for the single shared database Blob.
// Blob creation with allowOverwrite:false is atomic; the lease is renewed
// with ifMatch and released with a conditional delete so one request cannot
// accidentally release another request's lock.
const WRITE_LOCK_KEY = 'locks/database-write-v2.json';
const WRITE_LOCK_TTL_MS = 30_000;
const WRITE_LOCK_WAIT_MS = 30_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function acquireDatabaseLock() {
  const owner = randomBytes(18).toString('hex');
  const deadline = Date.now() + WRITE_LOCK_WAIT_MS;

  while (Date.now() < deadline) {
    let existing = null;
    try {
      existing = await get(WRITE_LOCK_KEY, { access: 'private', useCache: false });
    } catch (error) {
      const message = String(error?.message || error || '');
      if (error?.status !== 404 && !/not found|does not exist/i.test(message)) throw error;
    }

    if (existing?.statusCode === 200 && existing.stream) {
      let lockData = null;
      try {
        lockData = JSON.parse(await new Response(existing.stream).text());
      } catch {}

      if (!lockData?.expiresAt || Number(lockData.expiresAt) <= Date.now()) {
        // Only the holder of the exact ETag we inspected may remove an expired lease.
        try {
          await del(WRITE_LOCK_KEY, { ifMatch: existing.blob.etag });
        } catch (error) {
          console.error('Ruang Desain expired lock cleanup warning:', error);
          await wait(250);
        }
        continue;
      }

      await wait(120 + Math.floor(Math.random() * 180));
      continue;
    }

    try {
      const lease = {
        owner,
        createdAt: Date.now(),
        expiresAt: Date.now() + WRITE_LOCK_TTL_MS
      };
      const created = await put(WRITE_LOCK_KEY, JSON.stringify(lease), {
        access: 'private',
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: 'application/json',
        cacheControlMaxAge: 0
      });

      let etag = created.etag;
      let lost = false;
      let released = false;
      let heartbeatTask = Promise.resolve();
      const heartbeat = setInterval(() => {
        heartbeatTask = heartbeatTask.then(async () => {
          if (released || lost) return;
          try {
            const renewed = await put(WRITE_LOCK_KEY, JSON.stringify({
              owner,
              createdAt: lease.createdAt,
              expiresAt: Date.now() + WRITE_LOCK_TTL_MS
            }), {
              access: 'private',
              addRandomSuffix: false,
              allowOverwrite: true,
              ifMatch: etag,
              contentType: 'application/json',
              cacheControlMaxAge: 0
            });
            etag = renewed.etag;
          } catch (error) {
            lost = true;
            clearInterval(heartbeat);
            console.error('Ruang Desain database lock renewal failed:', error);
          }
        });
      }, 7_500);
      heartbeat.unref?.();

      return async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        await heartbeatTask.catch(() => {});
        if (!lost && etag) {
          try { await del(WRITE_LOCK_KEY, { ifMatch: etag }); }
          catch (error) { console.error('Ruang Desain database lock release warning:', error); }
        }
      };
    } catch (error) {
      const message = String(error?.message || error || '');
      const isTaken = error?.status === 409 || error?.status === 412 ||
        /BlobAlreadyExistsError/i.test(String(error?.name || '')) ||
        /already exists|already been created|precondition failed|etag mismatch|pathname.*use/i.test(message);
      if (!isTaken) throw error;
    }

    await wait(100 + Math.floor(Math.random() * 180));
  }

  const error = new Error('Database sedang dipakai oleh proses penyimpanan lain. Perubahan belum diterapkan; coba lagi setelah proses tersebut selesai.');
  error.status = 409;
  error.conflict = true;
  throw error;
}

async function write(value, previous = null, expectedEtag = null) {
  if (previous) {
    try {
      const history = await list({ prefix: 'history/', limit: 100 });
      const latest = (history.blobs || []).reduce((best, item) =>
        !best || new Date(item.uploadedAt).getTime() > new Date(best.uploadedAt).getTime() ? item : best
      , null);
      const lastSaved = latest ? new Date(latest.uploadedAt).getTime() : 0;
      if (!lastSaved || Date.now() - lastSaved >= 5 * 60 * 1000) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        await put(`history/state-${stamp}.json`, JSON.stringify(previous), {
          access: 'private',
          addRandomSuffix: false,
          contentType: 'application/json',
          cacheControlMaxAge: 0
        });
      }
    } catch (error) {
      console.error('Ruang Desain backup warning:', error);
    }
  }
  value.updatedAt = new Date().toISOString();
  await put(KEY, JSON.stringify(value), {
    access: 'private',
    addRandomSuffix: false,
    ...(expectedEtag
      ? { allowOverwrite: true, ifMatch: expectedEtag }
      : { allowOverwrite: false }),
    contentType: 'application/json',
    cacheControlMaxAge: 0
  });
}

const dataCount = data => ({
  orders: Array.isArray(data?.orders) ? data.orders.length : 0,
  orderTypes: Array.isArray(data?.pesanan) ? data.pesanan.length : 0,
  poTypes: Array.isArray(data?.po) ? data.po.length : 0,
  products: Array.isArray(data?.products) ? data.products.length : 0,
  addons: Array.isArray(data?.addons) ? data.addons.length : 0,
  sales: Array.isArray(data?.sales) ? data.sales.length : 0
});

const mergeLocalData = (current, incoming) => {
  const merged = { ...(current || {}) };
  const restored = {};
  const unique = (existing, additions, keyOf) => {
    const out = Array.isArray(existing) ? existing.slice() : [];
    const seen = new Set(out.map(keyOf));
    let count = 0;
    for (const item of additions) {
      const key = keyOf(item);
      if (key === null || seen.has(key)) continue;
      seen.add(key); out.push(item); count++;
    }
    return { out, count };
  };
  for (const key of ['orders', 'products', 'addons', 'sales']) {
    const additions = Array.isArray(incoming?.[key]) ? incoming[key] : [];
    if (additions.length > 10000) throw new Error(`Data pemulihan ${key} terlalu banyak.`);
    const keyOf = key === 'sales'
      ? item => item?.id ? String(item.id) : JSON.stringify(item)
      : item => item?.id ? String(item.id) : null;
    const result = unique(merged[key], additions, keyOf);
    merged[key] = result.out;
    restored[key] = result.count;
  }
  const typeResult = unique(
    merged.pesanan,
    Array.isArray(incoming?.pesanan) ? incoming.pesanan : [],
    item => typeof item === 'string' && item.trim() ? item.trim().toLowerCase() : null
  );
  if (typeResult.out.length > 500) throw new Error('Jenis pesanan terlalu banyak.');
  merged.pesanan = typeResult.out;
  restored.pesanan = typeResult.count;
  return { data: merged, restored };
};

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

const authorize = (req, db) => {
  const token = String(header(req, 'authorization') || '').replace(/^Bearer\s+/i, '');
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

// Vercel Node.js Functions use the (req, res) handler signature.
// req.body is parsed by Vercel; it is not a Fetch Request with request.json().
export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  let releaseWriteLock = null;
  try {
    let db = await read();

    if (req.method === 'GET') {
      if (!db) return reply(res, { initialized: false });
      const user = authorize(req, db);
      if (!user) return reply(res, { error: 'Sesi tidak berlaku. Silakan masuk kembali.' }, 401);
      const bearer = String(header(req, 'authorization') || '').replace(/^Bearer\\s+/i, '');
      const tokenBody = bearer.split('.')[0];
      let tokenExpiry = 0;
      try {
        tokenExpiry = Number(JSON.parse(Buffer.from(tokenBody, 'base64url').toString()).exp || 0);
      } catch {}
      const sessionToken = tokenExpiry - Date.now() < 7 * 24 * 60 * 60 * 1000
        ? sign({ sub: user.id, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 }, db.secret)
        : bearer;
      return reply(res, {
        initialized: true,
        revision: db.revision,
        data: db.data,
        users: db.users.map(cleanUser),
        user: cleanUser(user),
        token: sessionToken
      });
    }

    if (req.method !== 'POST') return reply(res, { error: 'Metode tidak didukung.' }, 405);
    const body = requestBody(req);

    if (body.action === 'bootstrap') {
      releaseWriteLock = await acquireDatabaseLock();
      db = await read();
      if (db) return reply(res, { error: 'Cloud sudah disiapkan.' }, 409);
      const configured = process.env.BOOTSTRAP_KEY;
      if (!configured || header(req, 'x-bootstrap-key') !== configured) {
        return reply(res, { error: 'Kunci penyiapan tidak cocok.' }, 403);
      }
      const incoming = body.data;
      if (!incoming || !Array.isArray(incoming.users) ||
          !incoming.users.some(user => user.role === 'admin' && user.password)) {
        return reply(res, { error: 'Cadangan harus berisi akun admin.' }, 400);
      }
      if (incoming.users.some(user =>
        user.role === 'admin' && String(user.password).toLowerCase() === 'admin123')) {
        return reply(res, { error: 'Ganti password admin bawaan di browser lokal sebelum memindahkan data.' }, 400);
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
        return reply(res, { error: 'Akun admin tidak ditemukan.' }, 400);
      }
      const { users: _users, ...data } = incoming;
      db = { secret: randomBytes(32).toString('hex'), users, auth, data, revision: 1 };
      await write(db);
      return reply(res, { initialized: true, revision: 1, users: users.map(cleanUser) }, 201);
    }

    if (body.action === 'login') {
      if (!db) return reply(res, { error: 'Cloud belum disiapkan. Muat cadangan data untuk memulai.' }, 428);
      const user = db.users.find(item =>
        item.username.toLowerCase() === String(body.username || '').trim().toLowerCase()
      );
      const valid = user && await checkPassword(String(body.password || ''), db.auth[user.id]);
      if (!valid) return reply(res, { error: 'Username atau password tidak cocok.' }, 401);
      const token = sign({ sub: user.id, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 }, db.secret);
      return reply(res, {
        token,
        revision: db.revision,
        data: db.data,
        users: db.users.map(cleanUser),
        user: cleanUser(user)
      });
    }

    if (!db) return reply(res, { error: 'Cloud belum disiapkan.' }, 428);
    let current = authorize(req, db);
    if (!current) return reply(res, { error: 'Sesi tidak berlaku. Silakan masuk kembali.' }, 401);

    const mutatingActions = new Set([
      'manageOrderType', 'restoreLocalData', 'restoreOrders',
      'save', 'createUser', 'deleteUser', 'changePassword'
    ]);
    if (mutatingActions.has(body.action)) {
      releaseWriteLock = await acquireDatabaseLock();
      db = await read();
      if (!db) return reply(res, { error: 'Database cloud tidak tersedia.' }, 503);
      current = authorize(req, db);
      if (!current) return reply(res, { error: 'Sesi tidak berlaku. Silakan masuk kembali.' }, 401);
    }

    if (body.action === 'manageOrderType') {
      if (current.role !== 'admin') {
        return reply(res, { error: 'Hanya admin yang dapat mengatur jenis pesanan.' }, 403);
      }
      const operation = String(body.operation || '');
      const value = String(body.value || '').trim();
      if (!['add', 'remove'].includes(operation) || !value || value.length > 80) {
        return reply(res, { error: 'Jenis pesanan tidak valid. Maksimal 80 karakter.' }, 400);
      }

      // Retry against a freshly fetched Blob version. Other browser tabs and
      // API actions may write at the same time, so a short three-attempt window
      // is not sufficient for this shared database.
      let latest = db;
      for (let attempt = 0; attempt < 12; attempt++) {
        if (attempt > 0) {
          await new Promise(resolve => setTimeout(resolve, Math.min(300, 45 * attempt) + Math.floor(Math.random() * 90)));
          latest = await read();
        }
        if (!latest) return reply(res, { error: 'Database cloud tidak tersedia.' }, 503);
        const actor = authorize(req, latest);
        if (!actor || actor.role !== 'admin') {
          return reply(res, { error: 'Sesi admin tidak berlaku. Silakan masuk kembali.' }, 401);
        }

        const types = Array.isArray(latest.data?.pesanan) ? [...latest.data.pesanan] : [];
        const normalized = value.toLocaleLowerCase('id-ID');
        const existingIndex = types.findIndex(item =>
          String(item).trim().toLocaleLowerCase('id-ID') === normalized
        );

        if (operation === 'add') {
          if (existingIndex >= 0) {
            return reply(res, { error: 'Jenis pesanan tersebut sudah tersedia.', pesanan: types, revision: latest.revision }, 409);
          }
          types.push(value);
        } else {
          if (existingIndex < 0) {
            return reply(res, { error: 'Jenis pesanan tidak ditemukan di database.', pesanan: types, revision: latest.revision }, 404);
          }
          types.splice(existingIndex, 1);
        }

        const expectedEtag = latest._blobMeta?.etag;
        const previous = JSON.parse(JSON.stringify(latest));
        const updated = {
          ...latest,
          data: { ...latest.data, pesanan: types },
          revision: Number(latest.revision || 0) + 1
        };
        try {
          await write(updated, previous, expectedEtag);
          db = updated;
          return reply(res, { saved: true, operation, value, pesanan: types, revision: updated.revision });
        } catch (error) {
          const message = String(error?.message || error || '');
          const name = String(error?.name || '');
          const conflict = error?.status === 412 || error?.statusCode === 412 ||
            /PreconditionFailedError/i.test(name) || /precondition failed|etag mismatch/i.test(message);
          if (!conflict) throw error;
          // Fetch and retry with the new ETag on the next loop.
        }
      }

      // Return the current list as well, so the browser can reconcile its view.
      const finalDb = await read().catch(() => null);
      return reply(res, {
        error: 'Database masih menerima perubahan dari tab/perangkat lain. Jenis pesanan belum dihapus; daftar terbaru sudah dimuat ulang. Coba sekali lagi.',
        conflict: true,
        pesanan: Array.isArray(finalDb?.data?.pesanan) ? finalDb.data.pesanan : [],
        revision: Number(finalDb?.revision || 0)
      }, 409);
    }

    if (body.action === 'diagnostics') {
      if (current.role !== 'admin') return reply(res, { error: 'Hanya admin yang dapat memeriksa database.' }, 403);
      let backups = [];
      try {
        const result = await list({ prefix: 'history/', limit: 100 });
        backups = (result.blobs || []).map(blob => ({
          pathname: blob.pathname,
          size: blob.size,
          uploadedAt: blob.uploadedAt
        })).sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt));
      } catch (error) {
        console.error('Ruang Desain history listing warning:', error);
      }
      const data = db.data || {};
      const collections = ['orders', 'pesanan', 'po', 'products', 'addons', 'sales'];
      const missingCollections = collections.filter(key => !Array.isArray(data[key]));
      const orders = Array.isArray(data.orders) ? data.orders : [];
      const invalidOrders = orders.filter(order => !order || typeof order !== 'object' || !order.id).length;
      const knownUsers = new Set(db.users.map(user => String(user.id)));
      const orphanedAssignments = orders.filter(order =>
        order?.designer && !knownUsers.has(String(order.designer))
      ).length;
      const orderIds = orders.map(order => String(order?.id || '')).filter(Boolean);
      const duplicateOrderIds = orderIds.length - new Set(orderIds).size;
      const authIds = new Set(Object.keys(db.auth || {}));
      const usersMissingAuth = db.users.filter(user => !authIds.has(String(user.id))).length;
      const authWithoutUser = [...authIds].filter(id => !knownUsers.has(id)).length;
      const usernames = db.users.map(user => String(user.username || '').trim().toLowerCase());
      const duplicateUsernames = usernames.length - new Set(usernames).size;
      const integrity = {
        ok: !missingCollections.length && !invalidOrders && !orphanedAssignments &&
          !duplicateOrderIds && !usersMissingAuth && !authWithoutUser && !duplicateUsernames,
        missingCollections,
        invalidOrders,
        orphanedAssignments,
        duplicateOrderIds,
        usersMissingAuth,
        authWithoutUser,
        duplicateUsernames
      };
      return reply(res, {
        healthy: integrity.ok,
        integrity,
        revision: db.revision,
        updatedAt: db.updatedAt || null,
        users: db.users.length,
        counts: dataCount(db.data),
        blob: db._blobMeta ? {
          size: db._blobMeta.size,
          uploadedAt: db._blobMeta.uploadedAt,
          etag: db._blobMeta.etag
        } : null,
        backupCount: backups.length,
        latestBackups: backups.slice(0, 10)
      });
    }

    if (body.action === 'restoreLocalData') {
      if (current.role !== 'admin') return reply(res, { error: 'Hanya admin yang dapat memulihkan data.' }, 403);
      if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
        return reply(res, { error: 'Data pemulihan tidak valid.' }, 400);
      }
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      const result = mergeLocalData(db.data, body.data);
      const restoredTotal = Object.values(result.restored).reduce((sum, value) => sum + value, 0);
      if (!restoredTotal) return reply(res, { restored: result.restored, revision: db.revision, unchanged: true });
      db = { ...db, data: result.data, revision: db.revision + 1 };
      await write(db, previous, expectedEtag);
      return reply(res, { restored: result.restored, revision: db.revision });
    }

    if (body.action === 'restoreOrders') {
      if (current.role !== 'admin') {
        return reply(res, { error: 'Hanya admin yang dapat memulihkan pesanan.' }, 403);
      }
      const incoming = Array.isArray(body.orders) ? body.orders : [];
      if (!incoming.length || incoming.length > 10000) {
        return reply(res, { error: 'Daftar pesanan pemulihan tidak valid.' }, 400);
      }
      const existing = Array.isArray(db.data.orders) ? db.data.orders : [];
      const knownIds = new Set(existing.map(order => String(order?.id || '')));
      const restored = incoming
        .filter(order => order && typeof order === 'object' && order.id && !knownIds.has(String(order.id)))
        .map(order => ({ ...order, id: String(order.id) }));
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      db = {
        ...db,
        data: { ...db.data, orders: [...existing, ...restored] },
        revision: db.revision + 1
      };
      await write(db, previous, expectedEtag);
      return reply(res, { restored: restored.length, revision: db.revision });
    }

    if (body.action === 'save') {
      if (Number(body.revision) !== db.revision) {
        return reply(res, {
          error: 'Data cloud berubah di perangkat lain. Muat ulang agar perubahan terbaru tidak tertimpa.',
          conflict: true,
          revision: db.revision
        }, 409);
      }
      const data = body.data;
      if (!data || typeof data !== 'object' ||
          !Array.isArray(data.orders) || !Array.isArray(data.products)) {
        return reply(res, { error: 'Format data tidak valid.' }, 400);
      }
      const { users: _users, ...incomingData } = data;
      for (const key of ['orders', 'products', 'pesanan', 'po', 'addons', 'sales']) {
        if (incomingData[key] !== undefined && !Array.isArray(incomingData[key])) {
          return reply(res, { error: `Format data ${key} tidak valid.` }, 400);
        }
      }
      // Jenis pesanan hanya boleh diubah lewat manageOrderType atau pemulihan terkontrol.
      // Jangan biarkan snapshot sinkronisasi umum dari tab lain menimpa daftar terbaru.
      const safeData = { ...db.data, ...incomingData, pesanan: Array.isArray(db.data?.pesanan) ? db.data.pesanan : [] };
      for (const key of ['pesanan', 'po', 'addons', 'sales']) {
        if (!Array.isArray(safeData[key])) safeData[key] = [];
      }
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      db = { ...db, data: safeData, revision: db.revision + 1 };
      await write(db, previous, expectedEtag);
      return reply(res, { saved: true, revision: db.revision });
    }

    if (body.action === 'createUser') {
      if (current.role !== 'admin') return reply(res, { error: 'Hanya admin yang dapat menambah akun.' }, 403);
      const u = body.user || {};
      if (!u.username || !u.password || !['admin', 'designer'].includes(u.role)) {
        return reply(res, { error: 'Data akun tidak lengkap.' }, 400);
      }
      if (db.users.some(user => user.username.toLowerCase() === String(u.username).trim().toLowerCase())) {
        return reply(res, { error: 'Username sudah dipakai.' }, 409);
      }
      const user = cleanUser({
        id: String(u.id || randomBytes(16).toString('hex')),
        username: String(u.username).trim(),
        name: String(u.name || u.username).trim(),
        role: u.role
      });
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      db.users.push(user);
      db.auth[user.id] = {
        username: user.username,
        ...(await passwordRecord(String(u.password)))
      };
      db.revision++;
      await write(db, previous, expectedEtag);
      return reply(res, { user, users: db.users.map(cleanUser), revision: db.revision }, 201);
    }

    if (body.action === 'deleteUser') {
      if (current.role !== 'admin') return reply(res, { error: 'Hanya admin yang dapat menghapus akun.' }, 403);
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      const id = String(body.id || '');
      if (id === current.id) return reply(res, { error: 'Akun yang sedang digunakan tidak dapat dihapus.' }, 400);
      if (db.data.orders?.some(order => order.designer === id)) {
        return reply(res, { error: 'Akun masih terhubung dengan pesanan.' }, 409);
      }
      db.users = db.users.filter(user => user.id !== id);
      delete db.auth[id];
      db.revision++;
      await write(db, previous, expectedEtag);
      return reply(res, { users: db.users.map(cleanUser), revision: db.revision });
    }

    if (body.action === 'changePassword') {
      const expectedEtag = db._blobMeta?.etag;
      const previous = JSON.parse(JSON.stringify(db));
      const id = current.id;
      if (!await checkPassword(String(body.currentPassword || ''), db.auth[id])) {
        return reply(res, { error: 'Password saat ini tidak cocok.' }, 400);
      }
      if (String(body.newPassword || '').length < 4) {
        return reply(res, { error: 'Password baru minimal 4 karakter.' }, 400);
      }
      db.auth[id] = {
        username: current.username,
        ...(await passwordRecord(String(body.newPassword)))
      };
      db.revision++;
      await write(db, previous, expectedEtag);
      return reply(res, { changed: true, revision: db.revision });
    }

    return reply(res, { error: 'Aksi tidak dikenali.' }, 400);
  } catch (error) {
    if (error?.status === 409 && error?.conflict) {
      return reply(res, { error: error.message, conflict: true }, 409);
    }
    const blobMessage = String(error?.message || error || '');
    const blobName = String(error?.name || '');
    const etagConflict = error?.status === 412 ||
      error?.statusCode === 412 ||
      /PreconditionFailedError/i.test(blobName) ||
      /precondition failed|etag mismatch/i.test(blobMessage);
    if (etagConflict) {
      return reply(res, {
        error: 'Database cloud sedang diperbarui dari sesi lain. Perubahan perangkat ini tetap disimpan sementara; muat ulang data cloud sebelum melanjutkan.',
        conflict: true
      }, 409);
    }
    console.error('Ruang Desain API error:', error);
    return reply(res, { error: 'Server sedang mengalami kendala.' }, 500);
  } finally {
    if (releaseWriteLock) await releaseWriteLock();
  }
}
