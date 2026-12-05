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
    showError('Menghubungkan ke penyimpanan cloud…');
    try {
      const result = await req({ action: 'login', username: $('lu').value.trim(), password: $('lp').value }, '');
      token = result.token; apply(result); enter(result); $('lp').value = '';
    } catch (e) {
      if (e.status === 428) { showError('Cloud belum disiapkan. Admin dapat membuka halaman setup khusus.'); }
      else showError(e.message);
    }
  };
  window.__rdCloudPersist = data => {
    if (!isCloud || applyingRemote) return;
    if (!token) {
      showError('Sesi cloud belum aktif. Perubahan saat ini hanya tersimpan di browser, belum masuk database. Unduh cadangan terlebih dahulu, lalu masuk kembali.');
      return;
    }
    const snapshot = JSON.parse(JSON.stringify(data)); delete snapshot.users;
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
    }).catch(e => {
      if (e.status === 401) { token = ''; sessionStorage.removeItem('rd-cloud-token'); showError('Sesi cloud berakhir. Silakan masuk lagi.'); }
      else if (e.conflict) showError('Data berubah di perangkat lain. Muat ulang halaman untuk mengambil data terbaru.');
      else showError(`Sinkronisasi tertunda: ${e.message}`);
    });
  };
  window.__rdCloudChangePassword = async (currentPassword, newPassword) => {
    const result = await req({ action: 'changePassword', currentPassword, newPassword });
    revision = result.revision; saveSession();
  };
  const restore = async () => {
    try { const response = await fetch(api, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }); const result = await response.json(); if (!response.ok) throw new Error(result.error); apply(result); enter(result); }
    catch { token = ''; sessionStorage.removeItem('rd-cloud-token'); sessionStorage.removeItem('rd-user'); window.__rd.me = null; app.classList.add('hidden'); login.classList.remove('hidden'); }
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
  });
  const addExportButton = () => {
    if (window.__rd.page !== 'accounts' || $('cloudExport') || window.__rd.me?.role !== 'admin') return;
    const card = document.createElement('section'); card.className = 'panel';
    card.innerHTML = '<h2>Cadangan untuk sinkronisasi</h2><p class="sub">Unduh data dari browser ini untuk dipindahkan ke cloud. File mencakup data pesanan dan akun beserta password akun untuk proses hash satu kali. Simpan file ini dengan aman dan hapus setelah pemindahan selesai.</p><button id="cloudExport" class="btn soft">Unduh file cadangan</button>';
    $('content').prepend(card);
  };
  new MutationObserver(addExportButton).observe($('content'), { childList: true, subtree: true });
  if (isCloud && token) restore();
})();
