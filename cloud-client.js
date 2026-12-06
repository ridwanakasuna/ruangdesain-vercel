(() => {
  const isCloud = !['localhost', '127.0.0.1'].includes(location.hostname);
  const api = '/api';
  const TAB_ID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const LOGIN_LOCK_KEY = 'rd-cloud-login-lock';
  let token = localStorage.getItem('rd-cloud-token') || sessionStorage.getItem('rd-cloud-token') || '';
  let revision = Number(localStorage.getItem('rd-cloud-revision') || sessionStorage.getItem('rd-cloud-revision') || 0);
  if (token && !localStorage.getItem('rd-cloud-token')) {
    localStorage.setItem('rd-cloud-token', token);
    localStorage.setItem('rd-cloud-revision', String(revision));
    const legacyUser = sessionStorage.getItem('rd-user');
    if (legacyUser) localStorage.setItem('rd-cloud-user', legacyUser);
  }
  let remoteUsers = [];
  let queue = Promise.resolve();
  let applyingRemote = false;
  let restoring = false;
  const $ = id => document.getElementById(id);
  const req = async (body, auth = token, bootstrapKey = '') => {
    const perform = async () => {
      const response = await fetch(api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(bootstrapKey ? { 'X-Bootstrap-Key': bootstrapKey } : {}) },
        body: JSON.stringify(body)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { const e = new Error(result.error || `Server error (${response.status})`); e.status = response.status; e.conflict = result.conflict; e.response = result; throw e; }
      return result;
    };

    // Serialize API writes across all tabs in the same browser profile.
    // The server-side Blob lease remains responsible for coordination across devices.
    if (navigator.locks?.request) {
      return navigator.locks.request('ruangdesain-cloud-database-write', { mode: 'exclusive' }, perform);
    }
    return perform();
  };
  const saveSession = () => {
    if (!token) return;
    localStorage.setItem('rd-cloud-token', token);
    localStorage.setItem('rd-cloud-revision', String(revision));
    sessionStorage.setItem('rd-cloud-token', token);
    sessionStorage.setItem('rd-cloud-revision', String(revision));
  };
  const forceLogoutUi = message => {
    token = '';
    revision = 0;
    remoteUsers = [];
    sessionStorage.removeItem('rd-cloud-token');
    sessionStorage.removeItem('rd-cloud-revision');
    sessionStorage.removeItem('rd-user');
    window.__rd.me = null;
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('loginForm')?.reset();
    if ($('err')) $('err').textContent = message || 'Sesi sudah berakhir. Silakan masuk kembali.';
  };
  const clearSharedSession = () => {
    token = '';
    revision = 0;
    remoteUsers = [];
    ['rd-cloud-token', 'rd-cloud-revision', 'rd-cloud-user', 'rd-cloud-username'].forEach(key => localStorage.removeItem(key));
    ['rd-cloud-token', 'rd-cloud-revision', 'rd-user'].forEach(key => sessionStorage.removeItem(key));
    localStorage.setItem('rd-cloud-session-event', JSON.stringify({ type: 'logout', at: Date.now(), tab: TAB_ID }));
    forceLogoutUi('Kamu sudah keluar dari Ruang Desain pada semua tab browser ini.');
  };
  window.__rdCloudLogout = clearSharedSession;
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
  const enter = (result, preservePage = false) => {
    // A background cloud refresh must not send an admin away from the page they are using.
    const activePage = preservePage
      ? (window.__rd?.page || sessionStorage.getItem('rd-page') || '')
      : '';
    apply(result);
    const user = result.user || remoteUsers.find(u => u.id === window.__rd.db.users[0]?.id);
    if (!user) throw new Error('Akun tidak ditemukan di cloud.');
    window.__rd.me = window.__rd.db.users.find(u => u.id === user.id) || user;
    window.__rd.page = activePage || (user.role === 'admin' ? 'dashboard' : 'designer');
    localStorage.setItem('rd-cloud-user', user.id);
    localStorage.setItem('rd-cloud-username', user.username || '');
    sessionStorage.setItem('rd-user', user.id);
    saveSession();
    $('login').classList.add('hidden'); $('app').classList.remove('hidden');
    $('uname').textContent = user.name || user.username;
    $('urole').textContent = user.role === 'admin' ? 'Admin' : 'Desainer';
    window.__rd.render();
  };
  let statusToastTimer = null;
  const showError = message => {
    const el = $('err');
    if (el && $('login') && !$('login').classList.contains('hidden')) el.textContent = message;
    let status = $('cloudStatusToast');
    if (!status) {
      status = document.createElement('div');
      status.id = 'cloudStatusToast';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      document.body.appendChild(status);
    }
    const warning = /tertunda|gagal|tidak|konflik|berakhir|kedaluwarsa|belum|kendala|error/i.test(message);
    const success = /tersimpan|berhasil/i.test(message);
    status.textContent = message;
    Object.assign(status.style, {
      position: 'fixed',
      right: '18px',
      bottom: '18px',
      zIndex: '99999',
      width: 'max-content',
      maxWidth: 'min(420px, calc(100vw - 36px))',
      padding: '10px 14px',
      borderRadius: '12px',
      boxShadow: '0 8px 28px #0004',
      fontSize: '12px',
      lineHeight: '1.45',
      color: '#fff',
      background: warning ? '#71323a' : success ? '#245b46' : '#363033',
      border: '1px solid #ffffff24',
      opacity: '1',
      pointerEvents: 'none'
    });
    clearTimeout(statusToastTimer);
    statusToastTimer = setTimeout(() => {
      status.style.opacity = '0';
      status.style.transition = 'opacity .25s ease';
      setTimeout(() => status.remove(), 300);
    }, warning ? 10000 : success ? 2600 : 5000);
  };
  const cloudLogin = async event => {
    event.preventDefault();

    // An authenticated browser always reuses its existing account in every tab.
    const activeToken = localStorage.getItem('rd-cloud-token');
    if (activeToken) {
      token = activeToken;
      revision = Number(localStorage.getItem('rd-cloud-revision') || 0);
      showError('Akun lain masih aktif di browser ini. Tab ini akan menggunakan akun yang sama; logout terlebih dahulu untuk berganti akun.');
      await restore();
      return;
    }

    // Prevent two tabs from completing different logins at the same time.
    let lock = null;
    try { lock = JSON.parse(localStorage.getItem(LOGIN_LOCK_KEY) || 'null'); } catch {}
    if (lock?.expiresAt > Date.now() && lock.owner !== TAB_ID) {
      showError('Login sedang dilakukan di tab lain. Gunakan akun yang sudah aktif di tab tersebut.');
      return;
    }
    const myLock = { owner: TAB_ID, expiresAt: Date.now() + 30000 };
    localStorage.setItem(LOGIN_LOCK_KEY, JSON.stringify(myLock));
    let verifiedLock = null;
    try { verifiedLock = JSON.parse(localStorage.getItem(LOGIN_LOCK_KEY) || 'null'); } catch {}
    if (verifiedLock?.owner !== TAB_ID) {
      showError('Tab lain sedang memproses login. Silakan gunakan sesi browser yang sudah aktif.');
      return;
    }

    const localBeforeLogin = localSnapshot();
    const pendingBeforeLogin = pendingSnapshot();
    showError('Menghubungkan ke penyimpanan cloud…');
    try {
      const result = await req({ action: 'login', username: $('lu').value.trim(), password: $('lp').value }, '');
      if (localStorage.getItem('rd-cloud-token')) {
        throw new Error('Akun lain baru saja aktif di browser ini. Muat ulang tab untuk menggunakan akun tersebut.');
      }
      preserveMissingLocalData(localBeforeLogin, result.data);
      preserveMissingLocalData(pendingBeforeLogin?.data, result.data);
      token = result.token;
      apply(result);
      enter(result);
      $('lp').value = '';
    } catch (e) {
      if (e.status === 428) { showError('Cloud belum disiapkan. Admin dapat membuka halaman setup khusus.'); }
      else showError(e.message);
    } finally {
      let currentLock = null;
      try { currentLock = JSON.parse(localStorage.getItem(LOGIN_LOCK_KEY) || 'null'); } catch {}
      if (currentLock?.owner === TAB_ID) localStorage.removeItem(LOGIN_LOCK_KEY);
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
      // Never infer account deletion from a missing user in a browser snapshot.
      // A stale tab/device may not know about a newly created account. Deletion
      // must use the explicit __rdCloudDeleteUser action below.
      const result = await req({ action: 'save', revision, data: snapshot });
      revision = result.revision; saveSession();
      const pending = pendingSnapshot();
      if (pending?.id === saveId) localStorage.removeItem('rd-cloud-pending');
      showError('Tersimpan di database cloud.');
      return true;
    }).catch(e => {
      if (e.status === 401) {
        clearSharedSession();
        showError('Sesi cloud berakhir. Semua tab browser ini sudah dikeluarkan; silakan masuk kembali.');
      }
      else if (e.conflict) showError('Sinkronisasi ditunda karena database cloud diperbarui dari sesi atau perangkat lain. Perubahan lokal tetap disimpan sementara; muat ulang halaman untuk mengambil data terbaru sebelum mencoba lagi.');
      else showError(`Sinkronisasi tertunda: ${e.message}. Perubahan lokal disimpan sementara.`);
      return false;
    });
    return queue;
  };
  window.__rdCloudDeleteUser = async id => {
    if (!isCloud) return false;
    if (!token) throw new Error('Sesi cloud belum aktif. Masuk kembali sebelum menghapus akun.');
    const result = await req({ action: 'deleteUser', id });
    remoteUsers = result.users || remoteUsers.filter(user => user.id !== id);
    revision = Number(result.revision || revision);
    if (window.__rd?.db) {
      window.__rd.db.users = (window.__rd.db.users || []).filter(user => user.id !== id);
      localStorage.setItem('ruangdesain-v3', JSON.stringify(window.__rd.db));
    }
    saveSession();
    showError('Akun berhasil dihapus dari database cloud.');
    return true;
  };
  window.__rdCloudManageOrderType = async (operation, value) => {
    if (!isCloud) return false;
    if (!token) throw new Error('Sesi cloud belum aktif. Masuk kembali sebelum mengubah jenis pesanan.');

    // Serialize type changes with ordinary cloud saves from this browser tab.
    // This prevents a queued older snapshot from racing with the dedicated endpoint.
    const task = queue.then(async () => {
      let lastError;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const result = await req({ action: 'manageOrderType', operation, value });
          revision = Number(result.revision || revision);
          if (Array.isArray(result.pesanan) && window.__rd?.db) {
            window.__rd.db.pesanan = result.pesanan;
            localStorage.setItem('ruangdesain-v3', JSON.stringify(window.__rd.db));
          }
          saveSession();
          showError('Jenis pesanan berhasil disimpan di database cloud.');
          return true;
        } catch (error) {
          lastError = error;
          const latestTypes = error.response?.pesanan;
          if (Array.isArray(latestTypes) && window.__rd?.db) {
            window.__rd.db.pesanan = latestTypes;
            localStorage.setItem('ruangdesain-v3', JSON.stringify(window.__rd.db));
            revision = Number(error.response.revision || revision);
            saveSession();
            error.latestTypes = latestTypes;
          }
          const retryable = error.status === 409 && error.conflict &&
            /database|penyimpanan|perubahan|tab|perangkat|versi|lock|kunci/i.test(error.message || '');
          if (!retryable || attempt === 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
        }
      }
      throw lastError || new Error('Jenis pesanan gagal disimpan.');
    });

    // Keep the shared queue usable even if this operation fails; return the
    // original task so the page can display the actual error to the admin.
    queue = task.catch(() => false);
    return task;
  };
  window.__rdCloudChangePassword = async (currentPassword, newPassword) => {
    const result = await req({ action: 'changePassword', currentPassword, newPassword });
    revision = result.revision; saveSession();
  };
  const restore = async () => {
    if (restoring) return;
    const restoreToken = localStorage.getItem('rd-cloud-token') || token;
    if (!restoreToken) return;
    restoring = true;
    token = restoreToken;
    revision = Number(localStorage.getItem('rd-cloud-revision') || revision || 0);
    const localBeforeRestore = localSnapshot();
    const pendingBeforeRestore = pendingSnapshot();
    try {
      const response = await fetch(api, { headers: { Authorization: `Bearer ${restoreToken}` }, cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (localStorage.getItem('rd-cloud-token') !== restoreToken) return;
      if (result.token && result.token !== restoreToken) {
        token = result.token;
        saveSession();
      }
      preserveMissingLocalData(localBeforeRestore, result.data);
      preserveMissingLocalData(pendingBeforeRestore?.data, result.data);
      apply(result); enter(result, true);
    } catch {
      if (localStorage.getItem('rd-cloud-token') === restoreToken) {
        clearSharedSession();
        forceLogoutUi('Sesi sudah tidak berlaku. Semua tab browser ini perlu masuk kembali.');
      }
    } finally {
      restoring = false;
    }
  };
  if (isCloud) $('loginForm').onsubmit = cloudLogin;
  if (isCloud && localStorage.getItem('rd-cloud-token')) {
    token = localStorage.getItem('rd-cloud-token');
    showError('Memulihkan akun yang sudah aktif di browser ini…');
    restore();
  } else if (isCloud && !token && !app.classList.contains('hidden')) {
    showError('Sesi cloud belum aktif. Perubahan hanya tersimpan di browser, belum masuk database. Unduh cadangan terlebih dahulu, lalu masuk kembali.');
  }

  // Keep all tabs on this origin signed in as one account, and log them all out together.
  window.addEventListener('storage', event => {
    if (event.key === 'rd-cloud-token') {
      if (!event.newValue) {
        forceLogoutUi('Akun sudah logout dari tab lain. Semua tab pada browser ini ikut keluar.');
      } else if (event.newValue !== token) {
        token = event.newValue;
        revision = Number(localStorage.getItem('rd-cloud-revision') || 0);
        restore();
      }
    } else if (event.key === 'rd-cloud-revision' && event.newValue) {
      const nextRevision = Number(event.newValue) || 0;
      if (nextRevision > revision) {
        revision = nextRevision;
        if (token) restore();
      }
    } else if (event.key === 'rd-cloud-session-event' && event.newValue) {
      let message = null;
      try { message = JSON.parse(event.newValue); } catch {}
      if (message?.type === 'logout') forceLogoutUi('Akun sudah logout dari tab lain. Semua tab pada browser ini ikut keluar.');
    }
  });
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
          enter(latest, true);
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

  if (isCloud && token) restore();
})();
