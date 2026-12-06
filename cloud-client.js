(() => {
  const isCloud = !['localhost', '127.0.0.1'].includes(location.hostname);
  const api = '/api';
  let token = sessionStorage.getItem('rd-cloud-token') || '';
  let revision = Number(sessionStorage.getItem('rd-cloud-revision') || 0);
  let remoteUsers = [];
  let queue = Promise.resolve();
  let applyingRemote = false;
  const $ = id => document.getElementById(id);
  const req = async (body, auth = token, bootstrapKey = '') => {
    const response = await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(bootstrapKey ? { 'X-Bootstrap-Key': bootstrapKey } : {}) },
      body: JSON.stringify(body)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) { const e = new Error(result.error || `Server error (${response.status})`); e.status = response.status; e.conflict = result.conflict; throw e; }
    return result;
  };
  const saveSession = () => { sessionStorage.setItem('rd-cloud-token', token); sessionStorage.setItem('rd-cloud-revision', String(revision)); };
  const apply = result => {
    applyingRemote = true;
    revision = Number(result.revision || revision);
    remoteUsers = result.users || [];
    const incoming = result.data ? { ...result.data, users: remoteUsers.map(u => ({ ...u, password: '' })) } : null;
    if (incoming) {
      window.__rd.db = incoming;
      localStorage.setItem('ruangdesain-v3', JSON.stringify(incoming));
    }
    saveSession();
    applyingRemote = false;
  };
  const preserveMissingLocalData = (snapshot, remoteData) => {
    if (!snapshot || typeof snapshot !== 'object') return;
    const remote = remoteData || {};
    const defaults = {
      pesanan: new Set(['poster', 'media sosial', 'logo', 'presentasi']),
      productIds: new Set(['p1', 'p2', 'p3'])
    };
    const remoteIds = key => new Set((Array.isArray(remote[key]) ? remote[key] : []).map(item => String(item?.id || '')));
    const localData = {
      orders: (snapshot.orders || []).filter(item => item?.id && !remoteIds('orders').has(String(item.id))),
      products: (snapshot.products || []).filter(item => item?.id && !defaults.productIds.has(String(item.id)) && !remoteIds('products').has(String(item.id))),
      addons: (snapshot.addons || []).filter(item => item?.id && !remoteIds('addons').has(String(item.id))),
      sales: (snapshot.sales || []).filter(item => {
        const key = item?.id ? String(item.id) : JSON.stringify(item);
        const remoteKeys = new Set((remote.sales || []).map(sale => sale?.id ? String(sale.id) : JSON.stringify(sale)));
        return item && !remoteKeys.has(key);
      }),
      pesanan: (snapshot.pesanan || []).filter(item =>
        typeof item === 'string' && item.trim() &&
        !defaults.pesanan.has(item.trim().toLowerCase()) &&
        !(remote.pesanan || []).some(value => String(value).trim().toLowerCase() === item.trim().toLowerCase())
      )
    };
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('rd-local-recovery') || '{}') || {}; } catch {}
    const prior = saved.data || { orders: saved.orders || [], products: [], addons: [], sales: [], pesanan: [] };
    const merged = {};
    for (const key of ['orders', 'products', 'addons', 'sales', 'pesanan']) {
      const keyOf = key === 'pesanan'
        ? item => String(item || '').trim().toLowerCase()
        : key === 'sales'
          ? item => item?.id ? String(item.id) : JSON.stringify(item)
          : item => item?.id ? String(item.id) : null;
      const items = [...(prior[key] || [])];
      const seen = new Set(items.map(keyOf));
      for (const item of localData[key]) {
        const id = keyOf(item);
        if (id === null || seen.has(id)) continue;
        seen.add(id); items.push(item);
      }
      merged[key] = items;
    }
    const total = Object.values(merged).reduce((sum, items) => sum + items.length, 0);
    if (!total) return;
    localStorage.setItem('rd-local-recovery', JSON.stringify({
      sourceHost: saved.sourceHost || location.hostname,
      capturedAt: new Date().toISOString(),
      data: merged
    }));
  };
  const recoverySnapshot = () => {
    try { return JSON.parse(localStorage.getItem('rd-local-recovery') || 'null'); }
    catch { return null; }
  };
  const recoveryData = () => {
    const saved = recoverySnapshot();
    return saved?.data || (saved ? { orders: saved.orders || [], products: [], addons: [], sales: [], pesanan: [] } : null);
  };
  const recoveryCounts = () => {
    const data = recoveryData() || {};
    return {
      orders: (data.orders || []).length,
      pesanan: (data.pesanan || []).length,
      products: (data.products || []).length,
      addons: (data.addons || []).length,
      sales: (data.sales || []).length
    };
  };
  const recoveryTotal = () => Object.values(recoveryCounts()).reduce((sum, count) => sum + count, 0);
  const localSnapshot = () => {
    try { return JSON.parse(localStorage.getItem('ruangdesain-v3') || 'null'); }
    catch { return null; }
  };
  const pendingSnapshot = () => {
    try { return JSON.parse(localStorage.getItem('rd-cloud-pending') || 'null'); }
    catch { return null; }
  };
  const enter = result => {
    apply(result);
    const user = result.user || remoteUsers.find(u => u.id === window.__rd.db.users[0]?.id);
    if (!user) throw new Error('Akun tidak ditemukan di cloud.');
    window.__rd.me = window.__rd.db.users.find(u => u.id === user.id) || user;
    window.__rd.page = user.role === 'admin' ? 'dashboard' : 'designer';
    sessionStorage.setItem('rd-user', user.id);
    $('login').classList.add('hidden'); $('app').classList.remove('hidden');
    $('uname').textContent = user.name || user.username;
    $('urole').textContent = user.role === 'admin' ? 'Admin' : 'Desainer';
    window.__rd.render();
  };
  const showError = message => {
    const el = $('err'); if (el) el.textContent = message;
    const content = $('content');
    if (content?.parentElement && !app.classList.contains('hidden')) {
      let status = $('cloudStatus');
      if (!status) {
        status = document.createElement('div');
        status.id = 'cloudStatus';
        status.className = 'notice';
        status.setAttribute('role', 'status');
        content.parentElement.insertBefore(status, content);
      }
      status.textContent = message;
      status.classList.remove('hidden');
    }
  };
  const cloudLogin = async event => {
    event.preventDefault();
    const localBeforeLogin = localSnapshot();
    const pendingBeforeLogin = pendingSnapshot();
    showError('Menghubungkan ke penyimpanan cloud…');
    try {
      const result = await req({ action: 'login', username: $('lu').value.trim(), password: $('lp').value }, '');
      preserveMissingLocalData(localBeforeLogin, result.data);
      preserveMissingLocalData(pendingBeforeLogin?.data, result.data);
      token = result.token; apply(result); enter(result); $('lp').value = '';
    } catch (e) {
      if (e.status === 428) { showError('Cloud belum disiapkan. Admin dapat membuka halaman setup khusus.'); }
      else showError(e.message);
    }
  };
  window.__rdCloudPersist = data => {
    if (!isCloud || applyingRemote) return Promise.resolve(false);
    const snapshot = JSON.parse(JSON.stringify(data)); delete snapshot.users;
    const saveId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      localStorage.setItem('rd-cloud-pending', JSON.stringify({ id: saveId, savedAt: Date.now(), data: snapshot }));
    } catch {}
    if (!token) {
      showError('Sesi cloud belum aktif. Perubahan tersimpan di browser, tetapi belum masuk database cloud. Data lokal ditandai agar dapat dipulihkan setelah login.');
      return Promise.resolve(false);
    }
    showError('Menyimpan perubahan ke database cloud…');
    queue = queue.then(async () => {
      const known = new Set(remoteUsers.map(u => u.id));
      const current = Array.isArray(data.users) ? data.users : [];
      for (const u of current) if (!known.has(u.id) && u.password) {
        const result = await req({ action: 'createUser', user: u });
        remoteUsers = result.users || remoteUsers; revision = result.revision;
      }
      const ids = new Set(current.map(u => u.id));
      for (const u of remoteUsers.slice()) if (!ids.has(u.id)) {
        const result = await req({ action: 'deleteUser', id: u.id });
        remoteUsers = result.users || remoteUsers; revision = result.revision;
      }
      const result = await req({ action: 'save', revision, data: snapshot });
      revision = result.revision; saveSession();
      const pending = pendingSnapshot();
      if (pending?.id === saveId) localStorage.removeItem('rd-cloud-pending');
      showError('Tersimpan di database cloud.');
      return true;
    }).catch(e => {
      if (e.status === 401) { token = ''; sessionStorage.removeItem('rd-cloud-token'); showError('Sesi cloud berakhir. Silakan masuk lagi.'); }
      else if (e.conflict) showError('Sinkronisasi ditunda karena database cloud diperbarui dari sesi atau perangkat lain. Perubahan lokal tetap disimpan sementara; muat ulang halaman untuk mengambil data terbaru sebelum mencoba lagi.');
      else showError(`Sinkronisasi tertunda: ${e.message}. Perubahan lokal disimpan sementara.`);
      return false;
    });
    return queue;
  };
  window.__rdCloudChangePassword = async (currentPassword, newPassword) => {
    const result = await req({ action: 'changePassword', currentPassword, newPassword });
    revision = result.revision; saveSession();
  };
  const restore = async () => {
    const localBeforeRestore = localSnapshot();
    const pendingBeforeRestore = pendingSnapshot();
    try {
      const response = await fetch(api, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      preserveMissingLocalData(localBeforeRestore, result.data);
      preserveMissingLocalData(pendingBeforeRestore?.data, result.data);
      apply(result); enter(result);
    } catch {
      token = ''; sessionStorage.removeItem('rd-cloud-token'); sessionStorage.removeItem('rd-user');
      window.__rd.me = null; app.classList.add('hidden'); login.classList.remove('hidden');
    }
  };
  if (isCloud) $('loginForm').onsubmit = cloudLogin;
  if (isCloud && !token && !app.classList.contains('hidden')) {
    showError('Sesi cloud belum aktif. Perubahan hanya tersimpan di browser, belum masuk database. Unduh cadangan terlebih dahulu, lalu masuk kembali.');
  }
  if (isCloud) document.addEventListener('submit', async event => {
    if (event.target?.id !== 'changePasswordForm') return;
    event.preventDefault(); event.stopImmediatePropagation();
    const data = Object.fromEntries(new FormData(event.target));
    if (data.newPassword === data.currentPassword) return alert('Password baru harus berbeda dari password saat ini.');
    if (data.newPassword.length < 4) return alert('Password baru minimal 4 karakter.');
    try {
      await window.__rdCloudChangePassword(data.currentPassword, data.newPassword);
      const user = window.__rd.db.users.find(u => u.id === window.__rd.me.id); if (user) user.password = '';
      alert('Password berhasil diganti.'); window.__rd.page = window.__rd.me.role === 'admin' ? 'dashboard' : 'designer'; window.__rd.render();
    } catch (e) { alert(e.message); }
  }, true);
  document.addEventListener('click', event => {
    if (event.target.closest('#cloudExport')) {
      const blob = new Blob([JSON.stringify(window.__rd.db, null, 2)], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `cadangan-ruang-desain-${new Date().toISOString().slice(0,10)}.json`; a.click(); URL.revokeObjectURL(a.href);
    }
    if (event.target.closest('#cloudRestoreLocal')) {
      const data = recoveryData();
      const total = recoveryTotal();
      if (!data || !total) return alert('Tidak ada data lokal yang perlu dipulihkan.');
      if (!confirm(`Gabungkan ${total} item data lokal ke database cloud? Data cloud yang sudah ada tidak akan ditimpa.`)) return;
      (async () => {
        try {
          const result = await req({ action: 'restoreLocalData', data });
          revision = result.revision; saveSession();
          const response = await fetch(api, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
          const latest = await response.json();
          if (!response.ok) throw new Error(latest.error || 'Gagal memuat ulang database.');
          apply(latest);
          localStorage.removeItem('rd-local-recovery');
          enter(latest);
          const restored = result.restored || {};
          const summary = Object.entries(restored).filter(([,count]) => count > 0).map(([key,count]) => `${key}: ${count}`).join(', ') || 'tidak ada item baru';
          alert(`Pemulihan selesai (${summary}).`);
        } catch (error) {
          alert(`Pemulihan gagal: ${error.message}`);
        }
      })();
    }
    if (event.target.closest('#cloudCheckDatabase')) {
      const button = event.target.closest('#cloudCheckDatabase');
      const status = $('cloudDatabaseStatus');
      if (button) button.disabled = true;
      if (status) status.textContent = 'Memeriksa database cloud…';
      (async () => {
        try {
          const result = await req({ action: 'diagnostics' });
          const c = result.counts || {};
          const summary = [
            `Pesanan: ${c.orders || 0}`,
            `Jenis pesanan: ${c.orderTypes || 0}`,
            `Jenis PO: ${c.poTypes || 0}`,
            `Produk: ${c.products || 0}`,
            `Opsi tambahan: ${c.addons || 0}`,
            `Transaksi: ${c.sales || 0}`,
            `Akun: ${result.users || 0}`
          ].join(' · ');
          const integrity = result.integrity || {};
          const issues = [];
          if (integrity.missingCollections?.length) issues.push(`koleksi belum ada: ${integrity.missingCollections.join(', ')}`);
          if (integrity.invalidOrders) issues.push(`pesanan tanpa ID: ${integrity.invalidOrders}`);
          if (integrity.duplicateOrderIds) issues.push(`ID pesanan ganda: ${integrity.duplicateOrderIds}`);
          if (integrity.orphanedAssignments) issues.push(`pengerja tidak ditemukan: ${integrity.orphanedAssignments}`);
          if (integrity.usersMissingAuth) issues.push(`akun tanpa autentikasi: ${integrity.usersMissingAuth}`);
          if (integrity.authWithoutUser) issues.push(`data autentikasi tanpa akun: ${integrity.authWithoutUser}`);
          if (integrity.duplicateUsernames) issues.push(`username ganda: ${integrity.duplicateUsernames}`);
          const integrityStatus = integrity.ok === false
            ? `Perlu perhatian — ${issues.join('; ') || 'struktur data tidak valid'}`
            : 'Struktur data dasar valid';
          const backupStatus = result.backupCount ? `Backup: ${result.backupCount}` : 'Belum ada backup otomatis';
          if (status) status.textContent = `Database aktif · Revisi ${result.revision} · ${summary} · ${integrityStatus} · ${backupStatus} · Pembaruan terakhir: ${result.updatedAt || 'belum tercatat'}`;
        } catch (error) {
          if (status) status.textContent = `Pemeriksaan gagal: ${error.message}`;
        } finally {
          if (button) button.disabled = false;
        }
      })();
    }
  });
  const addExportButton = () => {
    if (window.__rd.page !== 'accounts' || $('cloudExport') || window.__rd.me?.role !== 'admin') return;
    const card = document.createElement('section'); card.className = 'panel';
    const recovery = recoverySnapshot(), counts = recoveryCounts(), total = recoveryTotal();
    const recoverySummary = Object.entries(counts).filter(([,count]) => count > 0).map(([key,count]) => `${key}: ${count}`).join(' · ');
    const recoveryPanel = total
      ? `<div class="notice">Ditemukan ${total} item data lokal dari ${recovery?.sourceHost || location.hostname}: ${recoverySummary}. Data cloud yang sudah ada tidak akan ditimpa.</div><button id="cloudRestoreLocal" class="btn primary" style="margin-top:10px">Pulihkan ${total} item data lokal</button>`
      : '<p class="sub">Belum ada data lokal tertinggal yang terdeteksi. Untuk memeriksa data lama, login juga dari alamat/domain lama pada browser dan komputer yang pernah digunakan.</p>';
    card.innerHTML = '<h2>Cadangan dan pemeriksaan database</h2><p class="sub">Periksa jumlah data yang tersimpan di cloud, unduh cadangan, atau pulihkan data lokal yang belum masuk cloud.</p><button id="cloudExport" class="btn soft">Unduh file cadangan cloud</button><button id="cloudCheckDatabase" class="btn soft" style="margin-left:8px">Periksa database cloud</button><p id="cloudDatabaseStatus" class="notice" aria-live="polite">Database belum diperiksa pada sesi ini.</p><hr style="border:0;border-top:1px solid var(--line);margin:16px 0"><h2>Pemulihan seluruh data lokal</h2>' + recoveryPanel;
    $('content').prepend(card);
  };
  new MutationObserver(addExportButton).observe($('content'), { childList: true, subtree: true });
  if (isCloud && token) restore();
})();
