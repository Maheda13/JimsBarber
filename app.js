/* =====================================================================
   JIM'S BARBER — Web Management App (GitHub Pages + Google Apps Script)
   Clean Empty-Start Database + Local Fallback + Live GAS Sync
   ===================================================================== */
(() => {
  'use strict';

  const LS_DB_KEY     = 'jims_barber_db_v1';
  const LS_THEME_KEY  = 'jims_barber_theme_v1';
  const LS_QUEUE_KEY  = 'jims_barber_queue_v1';
  const GAS_URL       = 'https://script.google.com/macros/s/AKfycbzKiIxShMod1eKzLJEnUNa9mU2oZmKzdEG-00AwJFCy9rS_wQtxqxBkeA3BMGWAk8ERzA/exec';
  const PIN_REGEX     = /^\d{4,6}$/;

  const TABLES = ['Users', 'Settings', 'Services', 'Inventory', 'Assets', 'Planning', 'Customers', 'Bookings', 'Sales', 'Expenses', 'Staff', 'Attendance'];

  const DEFAULT_SETTINGS = {
    shopName: "Jim's Barber",
    address: 'Wilayut, Sukodono, Sidoarjo',
    phone: '',
    mapsUrl: '',
    priceMode: 'normal', // 'normal' | 'promo'
    loyaltyTarget: '8',
    capitalBudget: '0',
    openHours: '09.00 - 22.00 WIB',
    receiptFooter: 'Terima kasih telah berkunjung!'
  };

  const EXPENSE_CATEGORIES = [
    'Gaji & Bonus Capster', 'Listrik PLN', 'Air Bersih', 'Internet / WiFi',
    'Sewa Tempat', 'Laundry Handuk', 'Pemasaran & Ads', 'Aplikasi POS',
    'Iuran RT / Kebersihan', 'Pajak Reklame', 'Perawatan Alat & AC',
    'Restok Retail', 'Habis Pakai / Consumables', 'Peralatan / Aset', 'Lain-lain'
  ];

  // Runtime state (endpoint GAS dikunci di kode)
  const cfg = Object.freeze({ gasUrl: GAS_URL });
  let db  = loadLocalDB();
  let pendingQueue = loadQueue();
  let session = { user: null, pin: '' };
  let ui = {
    view: 'dashboard',
    subTab: { planning: 'rab', inventory: 'stock', customers: 'list', staff: 'roster' },
    posCart: [],
    posFilter: 'all',
    posSearch: '',
    posCustSearch: '',
    posCustomerId: '',
    posCapsterId: '',
    posPayMethod: 'Tunai',
    posPaid: '',
    posDiscount: 0,
    posNotes: '',
    posRedeemLoyalty: false,
    posBookingId: '',
    posCheckingOut: false,
    custSearch: '',
    custFilter: 'all',
    expSearch: '',
    invSearch: '',
    lastToday: todayStr(),
    month: currentMonth(),
    attDate: todayStr(),
    charts: {}
  };
  let pinBuffer = '';

  // ================= UTILITY HELPERS =================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function uid(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }
  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  function nonNeg(v) { return Math.max(0, num(v)); }
  function parseItemsJson(sale) {
    if (!sale) return [];
    try {
      const parsed = typeof sale.itemsJson === 'string' ? JSON.parse(sale.itemsJson) : (sale.itemsJson || []);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  }
  function daysSince(isoDate) {
    if (!isoDate) return Infinity;
    const p = String(isoDate).slice(0, 10).split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return Infinity;
    const dt = new Date(p[0], p[1] - 1, p[2]);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.floor((today - dt) / 86400000);
  }
  function getLoyaltyTargetItem(cart) {
    const svcs = (cart || []).filter(it => it.kind === 'service');
    if (!svcs.length) return null;
    // Pilih layanan jasa termurah di keranjang (mis. Reguler Cut)
    return svcs.reduce((min, it) => num(it.price) < num(min.price) ? it : min, svcs[0]);
  }
  function isPayrollRecorded(capsterName, ym) {
    const targetDesc = `Gaji & Bonus ${capsterName} (${monthLabel(ym)})`;
    return db.Expenses.some(e => e.category === 'Gaji & Bonus Capster' && String(e.description) === targetDesc);
  }
  function syncCartPricesToMode() {
    ui.posCart = ui.posCart.map(it => {
      if (it.kind !== 'service') return it;
      const svc = db.Services.find(s => s.id === it.id);
      if (!svc) return it;
      return Object.assign({}, it, { price: getServicePrice(svc), cost: num(svc.varCost) });
    });
  }
  function rp(v) {
    const n = Math.round(num(v));
    const sign = n < 0 ? '-' : '';
    return `${sign}Rp${Math.abs(n).toLocaleString('id-ID')}`;
  }
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function nowTimeStr() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function currentMonth() { return todayStr().slice(0, 7); }
  function monthLabel(ym) {
    if (!ym || ym.length < 7) return ym || '';
    const [y, m] = ym.split('-').map(Number);
    const names = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
    return `${names[(m - 1) % 12]} ${y}`;
  }
  function formatDateID(iso) {
    if (!iso) return '-';
    const p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
  }
  function cleanPhone(p) {
    let s = String(p || '').replace(/\D/g, '');
    if (s.startsWith('0')) s = '62' + s.slice(1);
    else if (s && !s.startsWith('62')) s = '62' + s;
    return s;
  }
  function openWA(phone, message) {
    const p = cleanPhone(phone);
    const url = p
      ? `https://wa.me/${p}?text=${encodeURIComponent(message)}`
      : `https://wa.me/?text=${encodeURIComponent(message)}`;
    window.open(url, '_blank', 'noopener');
  }
  function getSetting(key, fallback = '') {
    const row = db.Settings.find(s => s.key === key);
    return row ? String(row.value) : (DEFAULT_SETTINGS[key] ?? fallback);
  }
  function isOwner() { return session.user && session.user.role === 'owner'; }
  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toastStack').appendChild(el);
    animToastIn(el);
    setTimeout(() => animToastOut(el), 3200);
  }

  // ================= MOTION.DEV ANIMATION HELPERS (OPTIONAL/FALLBACK-SAFE) =================
  function getMotion() {
    if (!window.Motion || typeof window.Motion.animate !== 'function') return null;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    return window.Motion;
  }
  function animToastIn(el) {
    const m = getMotion();
    if (!m) return;
    m.animate(el, { opacity: [0, 1], x: [24, 0], scale: [0.96, 1] }, { duration: 0.22, ease: [0.22, 1, 0.36, 1] });
  }
  function animToastOut(el) {
    const m = getMotion();
    if (!m) { el.remove(); return; }
    const ctrl = m.animate(el, { opacity: [1, 0], x: [0, 18] }, { duration: 0.18, ease: 'easeIn' });
    if (ctrl && ctrl.finished) ctrl.finished.then(() => el.remove()).catch(() => el.remove());
    else setTimeout(() => el.remove(), 200);
  }
  function animModalOpen() {
    const m = getMotion();
    const box = $('#modalBox');
    const ov = $('#modalOverlay');
    if (!m || !box || !ov) return;
    m.animate(ov, { opacity: [0, 1] }, { duration: 0.16 });
    m.animate(box, { opacity: [0, 1], scale: [0.95, 1], y: [10, 0] }, { duration: 0.22, ease: [0.22, 1, 0.36, 1] });
  }
  function animPinShake() {
    const m = getMotion();
    const el = $('#pinDisplay');
    if (!m || !el) return;
    m.animate(el, { x: [0, -8, 8, -5, 5, 0] }, { duration: 0.34, ease: 'easeInOut' });
  }
  function animLoginCard() {
    const m = getMotion();
    const card = $('.login-card');
    if (!m || !card) return;
    m.animate(card, { opacity: [0, 1], y: [16, 0], scale: [0.98, 1] }, { duration: 0.34, ease: [0.22, 1, 0.36, 1] });
  }
  function animViewEnter(root) {
    const m = getMotion();
    if (!m || !root) return;
    const kpis = $$('.kpi-card', root);
    const stagger = typeof m.stagger === 'function' ? m.stagger : null;
    if (kpis.length) {
      m.animate(
        kpis,
        { opacity: [0, 1], y: [12, 0] },
        { duration: 0.28, delay: stagger ? stagger(0.045) : 0, ease: [0.22, 1, 0.36, 1] }
      );
    }
    const cards = $$('.grid-charts > .card, .grid-2 > .card, .pos-layout > *, :scope > .card', root);
    if (cards.length) {
      m.animate(
        cards,
        { opacity: [0, 1], y: [10, 0] },
        { duration: 0.26, delay: stagger ? stagger(0.04, { startDelay: 0.05 }) : 0.05, ease: [0.22, 1, 0.36, 1] }
      );
    }
    const posItems = $$('.pos-item', root).slice(0, 16);
    if (posItems.length) {
      m.animate(
        posItems,
        { opacity: [0, 1], scale: [0.97, 1] },
        { duration: 0.2, delay: stagger ? stagger(0.02) : 0, ease: [0.22, 1, 0.36, 1] }
      );
    }
    const bars = $$('.progress-bar > span', root);
    bars.forEach(bar => {
      const target = bar.style.width || '0%';
      m.animate(bar, { width: ['0%', target] }, { duration: 0.45, ease: [0.22, 1, 0.36, 1] });
    });
  }
  function formatCompactRp(v) {
    const n = num(v);
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1_000_000) return `${sign}Rp${(abs / 1_000_000).toLocaleString('id-ID', { maximumFractionDigits: 1 })}jt`;
    if (abs >= 1_000) return `${sign}Rp${Math.round(abs / 1_000).toLocaleString('id-ID')}rb`;
    return rp(n);
  }
  function cssVar(name, fallback = '') {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }
  function csvCell(v) {
    const s = String(v ?? '').replace(/"/g, '""');
    return /[",\n]/.test(s) ? `"${s}"` : s;
  }
  function downloadFile(filename, content, mime = 'text/csv;charset=utf-8;') {
    const blob = new Blob([mime.startsWith('text/csv') ? '\uFEFF' + content : content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function exportCSV(filename, headers, rows) {
    const lines = [headers.map(csvCell).join(',')];
    rows.forEach(r => lines.push(r.map(csvCell).join(',')));
    downloadFile(filename, lines.join('\n'));
    toast(`Diekspor: ${filename}`, 'ok');
  }
  function destroyCharts() {
    Object.values(ui.charts).forEach(c => { try { c.destroy(); } catch (_) {} });
    ui.charts = {};
  }
  function emptyDB() {
    const out = {};
    TABLES.forEach(t => { out[t] = []; });
    out.Users = [
      { id: 'usr_owner', name: 'Owner', role: 'owner', pin: '1234', capsterId: '', active: 'true' },
      { id: 'usr_staff', name: 'Kasir / Capster', role: 'staff', pin: '0000', capsterId: '', active: 'true' }
    ];
    out.Settings = Object.entries(DEFAULT_SETTINGS).map(([key, value]) => ({ key, value }));
    return out;
  }

  // ================= STORAGE & GAS SYNC =================
  function loadLocalDB() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_DB_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        const base = emptyDB();
        TABLES.forEach(t => { if (Array.isArray(raw[t])) base[t] = raw[t]; });
        if (!base.Users.length) base.Users = emptyDB().Users;
        if (!base.Settings.length) base.Settings = emptyDB().Settings;
        return base;
      }
    } catch (_) {}
    const fresh = emptyDB();
    localStorage.setItem(LS_DB_KEY, JSON.stringify(fresh));
    return fresh;
  }
  function saveLocalDB() { localStorage.setItem(LS_DB_KEY, JSON.stringify(db)); }
  function loadQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(LS_QUEUE_KEY) || '[]');
      return Array.isArray(q) ? q : [];
    } catch (_) { return []; }
  }
  function saveQueue() { localStorage.setItem(LS_QUEUE_KEY, JSON.stringify(pendingQueue)); }
  function enqueueAction(payload) {
    pendingQueue.push({ id: uid('q'), payload, createdAt: new Date().toISOString() });
    saveQueue();
  }
  function isNetworkOrRetryableError(err) {
    const msg = String(err?.message || '');
    return /failed to fetch|networkerror|http 5\d\d|timeout|load failed/i.test(msg);
  }
  async function flushQueue() {
    if (!cfg.gasUrl || !pendingQueue.length || !session.pin) return { flushed: 0, remaining: pendingQueue.length };
    let flushed = 0;
    const remaining = [];
    for (let i = 0; i < pendingQueue.length; i++) {
      const job = pendingQueue[i];
      try {
        const out = await gasCall(job.payload);
        if (out?.ok) {
          flushed++;
        } else if (/terlalu banyak|akses ditolak/i.test(String(out?.error || ''))) {
          remaining.push(...pendingQueue.slice(i));
          break;
        } else {
          // Error bisnis permanen (mis. PIN duplikat): jangan blok antrean selamanya
          toast(`Antrean dilewati (${job.payload?.action}): ${out?.error || 'ditolak server'}`, 'err');
        }
      } catch (err) {
        remaining.push(...pendingQueue.slice(i));
        break;
      }
    }
    pendingQueue = remaining;
    saveQueue();
    return { flushed, remaining: remaining.length };
  }

  function setSyncPill(state, text) {
    const box = $('#syncStatusBox');
    if (!box) return;
    const qSuffix = pendingQueue.length > 0 ? ` (${pendingQueue.length} antre)` : '';
    box.className = `sync-pill ${state}`;
    $('#syncStatusText').textContent = `${text}${qSuffix}`;
    const badge = $('#loginModeBadge');
    if (badge) {
      badge.textContent = cfg.gasUrl ? 'Google Sheets Aktif' : 'Mode Lokal';
      badge.className = `badge ${cfg.gasUrl ? 'badge-ok' : 'badge-neutral'}`;
    }
  }

  async function gasCall(payload) {
    if (!cfg.gasUrl) return null;
    const res = await fetch(cfg.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({}, payload, session.pin ? { authPin: session.pin } : {}))
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  async function syncFromGAS(silent = false) {
    if (!cfg.gasUrl) { setSyncPill('local', 'Penyimpanan Lokal'); return false; }
    setSyncPill('syncing', 'Menyinkronkan...');
    try {
      // Kirim antrean offline terlebih dahulu agar perubahan lokal tidak tertindih
      if (pendingQueue.length > 0) {
        const fq = await flushQueue();
        if (fq.remaining > 0) {
          setSyncPill('error', 'Offline / Antre');
          if (!silent) toast(`${fq.remaining} perubahan lokal masih menunggu koneksi internet.`, 'err');
          return false;
        }
        if (fq.flushed > 0 && !silent) toast(`${fq.flushed} perubahan offline terkirim ke Sheets!`, 'ok');
      }

      const out = await gasCall({ action: 'syncAll' });
      if (!out || !out.ok) throw new Error(out?.error || 'Gagal sync');
      TABLES.forEach(t => {
        if (Array.isArray(out.data[t])) db[t] = out.data[t];
      });
      saveLocalDB();
      setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
      applyHeaderChrome();
      if (!silent) toast('Data tersinkronisasi dengan Google Sheets', 'ok');
      renderCurrentView();
      return true;
    } catch (err) {
      setSyncPill('error', 'Offline / Gagal Sync');
      if (!silent) toast(`Sync gagal: ${err.message}`, 'err');
      return false;
    }
  }

  let lastUpsertGasOk = true;
  async function upsertRecord(table, item, silent = false) {
    const keyField = table === 'Settings' ? 'key' : 'id';
    if (!item[keyField]) item[keyField] = uid(table.slice(0, 3).toLowerCase());
    const idx = db[table].findIndex(r => String(r[keyField]) === String(item[keyField]));
    if (idx >= 0) db[table][idx] = Object.assign({}, db[table][idx], item);
    else db[table].push(item);
    saveLocalDB();

    lastUpsertGasOk = true;
    if (cfg.gasUrl) {
      const payload = { action: 'upsert', sheet: table, item };
      try {
        setSyncPill('syncing', 'Menyimpan...');
        const out = await gasCall(payload);
        if (!out?.ok) throw new Error(out?.error || 'Gagal simpan');
        setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
      } catch (err) {
        lastUpsertGasOk = false;
        if (isNetworkOrRetryableError(err)) {
          enqueueAction(payload);
          setSyncPill('error', 'Offline / Tersimpan Lokal');
        } else {
          setSyncPill('error', 'Ditolak Server');
        }
        if (!silent) toast(`Tersimpan lokal (GAS: ${err.message})`, 'err');
      }
    }
    return item;
  }

  async function deleteRecord(table, id) {
    db[table] = db[table].filter(r => String(r.id) !== String(id));
    saveLocalDB();
    if (cfg.gasUrl) {
      const payload = { action: 'delete', sheet: table, id };
      try {
        const out = await gasCall(payload);
        if (!out?.ok) throw new Error(out?.error || 'Gagal hapus');
        setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
      } catch (err) {
        if (isNetworkOrRetryableError(err)) enqueueAction(payload);
        setSyncPill('error', 'Hapus Lokal');
        toast(`Terhapus lokal (GAS: ${err.message})`, 'err');
      }
    }
  }

  // ================= MODAL HELPERS =================
  function openModal(title, bodyHtml, buttons = []) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHtml;
    const foot = $('#modalFooter');
    foot.innerHTML = '';
    buttons.forEach(b => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${b.cls || 'btn-secondary'}`;
      btn.textContent = b.label;
      btn.addEventListener('click', () => b.onClick && b.onClick());
      foot.appendChild(btn);
    });
    $('#modalOverlay').classList.remove('hidden');
    animModalOpen();
  }
  function closeModal() { $('#modalOverlay').classList.add('hidden'); }
  function confirmDialog(title, msg, onConfirm) {
    openModal(title, `<p style="margin:0;color:var(--text)">${esc(msg)}</p>`, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Ya, Lanjutkan', cls: 'btn-accent', onClick: async () => { closeModal(); await onConfirm(); } }
    ]);
  }

  // ================= THEME & CHROME =================
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(LS_THEME_KEY, t);
    const btn = $('#btnThemeToggle');
    if (btn) btn.textContent = t === 'dark' ? '☀️' : '🌙';
  }
  function applyHeaderChrome() {
    const name = getSetting('shopName', "Jim's Barber");
    const addr = getSetting('address', 'Wilayut, Sukodono, Sidoarjo');
    $('#loginShopSub').textContent = addr;
    $('#sideShopName').textContent = name;
    document.title = `${name} — Manajemen Usaha`;

    const pm = getSetting('priceMode', 'normal');
    const pmBtn = $('#btnPriceModeToggle');
    $('#priceModeLabel').textContent = pm === 'promo' ? 'PROMO' : 'Normal';
    pmBtn.classList.toggle('promo', pm === 'promo');

    if (session.user) {
      $('#sideUserRole').textContent = `${session.user.name} • ${session.user.role === 'owner' ? 'Owner' : 'Staff'}`;
      $('#navStaffLabel').textContent = isOwner() ? 'SDM, Absensi & Gaji' : 'Progres Kepala Saya';
      $$('[data-roles]').forEach(el => {
        const allow = el.dataset.roles.split(',').includes(session.user.role);
        el.classList.toggle('hidden', !allow);
      });
      $$('.owner-only').forEach(el => el.classList.toggle('hidden', !isOwner()));
    }
  }

  // ================= LOGIN FLOW =================
  function renderPinDots() {
    const dots = $$('#pinDisplay .pin-dot');
    const count = Math.max(4, pinBuffer.length);
    if (dots.length !== count) {
      $('#pinDisplay').innerHTML = Array.from({ length: count }, () => '<span class="pin-dot"></span>').join('');
    }
    $$('#pinDisplay .pin-dot').forEach((d, i) => d.classList.toggle('filled', i < pinBuffer.length));
  }
  async function attemptLogin() {
    const errEl = $('#loginError');
    errEl.classList.add('hidden');
    if (!pinBuffer) { errEl.textContent = 'Masukkan PIN terlebih dahulu.'; errEl.classList.remove('hidden'); return; }

    $('#btnLoginSubmit').disabled = true;
    $('#btnLoginSubmit').textContent = 'Memeriksa...';
    try {
      let user = null;
      if (cfg.gasUrl) {
        const out = await gasCall({ action: 'login', pin: pinBuffer });
        if (!out?.ok) throw new Error(out?.error || 'PIN salah.');
        user = out.user;
      } else {
        const found = db.Users.find(u => String(u.active) !== 'false' && String(u.pin) === pinBuffer);
        if (!found) throw new Error('PIN salah. Default: Owner 1234 / Staff 0000');
        user = { id: found.id, name: found.name, role: found.role, capsterId: found.capsterId || '' };
      }
      session = { user, pin: pinBuffer };
      pinBuffer = '';
      renderPinDots();
      $('#loginScreen').classList.add('hidden');
      $('#appShell').classList.remove('hidden');
      applyHeaderChrome();
      ui.view = user.role === 'owner' ? 'dashboard' : 'pos';
      if (user.capsterId) ui.posCapsterId = user.capsterId;
      if (cfg.gasUrl) await syncFromGAS(true);
      else setSyncPill('local', 'Penyimpanan Lokal');
      navigate(ui.view);
      toast(`Selamat datang, ${user.name}!`, 'ok');
    } catch (err) {
        const msg = /failed to fetch|networkerror/i.test(String(err.message || ''))
          ? 'Gagal terhubung ke server Google Sheets. Periksa koneksi internet Anda.'
          : err.message;
        errEl.textContent = msg;
      errEl.classList.remove('hidden');
      pinBuffer = '';
      renderPinDots();
      animPinShake();
    } finally {
      $('#btnLoginSubmit').disabled = false;
      $('#btnLoginSubmit').textContent = 'Masuk';
    }
  }
  function logout() {
    session = { user: null, pin: '' };
    pinBuffer = '';
    renderPinDots();
    $('#appShell').classList.add('hidden');
    $('#loginScreen').classList.remove('hidden');
    closeModal();
  }

  // ================= NAVIGATION =================
  const VIEW_META = {
    dashboard: { title: 'Dashboard', sub: 'Ringkasan operasional & keuangan real-time' },
    pos:       { title: 'Kasir (POS)', sub: 'Transaksi cepat, hitung kembalian, loyalty & struk' },
    planning:  { title: 'Perencanaan & RAB', sub: 'Roadmap pra-buka, anggaran renovasi, belanja & modal' },
    expenses:  { title: 'Pembelian & OpEx', sub: 'Catat pengeluaran operasional & restok otomatis' },
    inventory: { title: 'Inventaris & Aset', sub: 'Stok barang habis pakai/retail & daftar aset tetap' },
    customers: { title: 'Pelanggan & Booking', sub: 'Database pelanggan, kartu loyalty & jadwal antrean' },
    staff:     { title: 'SDM, Absensi & Gaji', sub: 'Data capster, absensi harian, bonus & slip gaji' },
    reports:   { title: 'Laporan & BEP', sub: 'Laba rugi, arus kas, metode bayar & titik impas' },
    settings:  { title: 'Pengaturan', sub: 'Profil toko, menu, akun PIN, GAS sync & backup' }
  };

  function navigate(view) {
    if (!VIEW_META[view]) view = isOwner() ? 'dashboard' : 'pos';
    if (!isOwner() && !['pos', 'customers', 'staff'].includes(view)) view = 'pos';
    ui.view = view;
    $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
    $('#pageTitle').textContent = view === 'staff' && !isOwner() ? 'Progres Kepala Saya' : VIEW_META[view].title;
    $('#pageSub').textContent = view === 'staff' && !isOwner() ? 'Pantau pencapaian potongan bulan ini' : VIEW_META[view].sub;
    $('#sidebar').classList.remove('open');
    $('#sidebarBackdrop').classList.add('hidden');
    renderCurrentView(true);
  }

  function renderCurrentView(animate = false) {
    destroyCharts();
    const root = $('#viewContainer');
    const handlers = {
      dashboard: renderDashboard,
      pos: renderPOS,
      planning: renderPlanning,
      expenses: renderExpenses,
      inventory: renderInventory,
      customers: renderCustomers,
      staff: renderStaff,
      reports: renderReports,
      settings: renderSettings
    };
    (handlers[ui.view] || renderDashboard)(root);
    if (animate) animViewEnter(root);
  }

  // ================= ANALYTICS HELPERS =================
  function calcMonthMetrics(ym) {
    const sales = db.Sales.filter(s => String(s.date).startsWith(ym));
    const exps  = db.Expenses.filter(e => String(e.date).startsWith(ym));
    let serviceRev = 0, retailRev = 0, rawDiscount = 0, varCost = 0, retailCost = 0, heads = 0;
    const paySplit = { Tunai: 0, QRIS: 0, Transfer: 0 };

    sales.forEach(s => {
      const items = parseItemsJson(s);
      items.forEach(it => {
        const q = num(it.qty);
        const sub = num(it.price) * q;
        if (it.kind === 'retail') {
          retailRev += sub;
          retailCost += num(it.cost) * q;
        } else {
          serviceRev += sub;
          varCost += num(it.cost) * q;
          heads += q;
        }
      });
      rawDiscount += num(s.discount);
      const pm = s.paymentMethod || 'Tunai';
      paySplit[pm] = (paySplit[pm] || 0) + num(s.total);
    });

    const netRevenue = sales.reduce((a, s) => a + num(s.total), 0);
    // Pastikan Laba Rugi selalu balance walau ada diskon melebihi subtotal
    const grossRev = serviceRev + retailRev;
    const discount = grossRev > 0 ? Math.max(0, grossRev - netRevenue) : Math.max(0, rawDiscount);
    const totalExpenses = exps.reduce((a, e) => a + num(e.amount), 0);
    const expOpex = exps.filter(e => e.category !== 'Gaji & Bonus Capster' && e.category !== 'Restok Retail' && e.category !== 'Peralatan / Aset').reduce((a, e) => a + num(e.amount), 0);
    const expPayroll = exps.filter(e => e.category === 'Gaji & Bonus Capster').reduce((a, e) => a + num(e.amount), 0);
    const grossProfit = netRevenue - varCost - retailCost;
    const netProfit = grossProfit - expOpex - expPayroll;
    return { sales, exps, serviceRev, retailRev, grossRev, discount, netRevenue, varCost, retailCost, grossProfit, totalExpenses, expOpex, expPayroll, netProfit, heads, paySplit };
  }

  function calcTopServicesAndPeakHours(ym) {
    const sales = db.Sales.filter(s => String(s.date).startsWith(ym));
    const itemMap = {};
    const hourCounts = {};
    for (let h = 9; h <= 21; h++) hourCounts[String(h).padStart(2, '0')] = 0;

    sales.forEach(s => {
      const hr = String(s.time || '').slice(0, 2);
      if (/^\d{2}$/.test(hr)) hourCounts[hr] = (hourCounts[hr] || 0) + 1;
      parseItemsJson(s).forEach(it => {
        const key = `${it.kind || 'service'}:${it.name}`;
        if (!itemMap[key]) itemMap[key] = { name: it.name, kind: it.kind || 'service', qty: 0, revenue: 0 };
        itemMap[key].qty += num(it.qty);
        itemMap[key].revenue += num(it.price) * num(it.qty);
      });
    });

    const topItems = Object.values(itemMap).sort((a, b) => b.qty - a.qty || b.revenue - a.revenue);
    const peakHours = Object.keys(hourCounts).sort().map(h => ({ hour: `${h}:00`, count: hourCounts[h] }));
    return { topItems, peakHours };
  }

  function calcStaffPayroll(ym) {
    const sales = db.Sales.filter(s => String(s.date).startsWith(ym));
    return db.Staff.filter(st => String(st.active) !== 'false').map(st => {
      let heads = 0; let gross = 0;
      sales.forEach(s => {
        if (s.capsterId !== st.id) return;
        parseItemsJson(s).forEach(it => {
          if (it.kind !== 'retail') {
            heads += num(it.qty);
            gross += num(it.price) * num(it.qty);
          }
        });
      });
      const target = num(st.targetHeads);
      const excess = Math.max(0, heads - target);
      const bonus = excess * num(st.bonusPerHead);
      const totalPay = num(st.baseSalary) + bonus;
      return Object.assign({}, st, { heads, gross, excess, bonus, totalPay });
    });
  }

  // ================= 1. DASHBOARD =================
  function renderDashboard(root) {
    const today = todayStr();
    const ym = currentMonth();
    const m = calcMonthMetrics(ym);
    const todaySales = db.Sales.filter(s => s.date === today);
    const todayRev = todaySales.reduce((a, s) => a + num(s.total), 0);
    const lowStock = db.Inventory.filter(i => String(i.active) !== 'false' && num(i.stock) <= num(i.minStock));
    const todayBookings = db.Bookings.filter(b => b.date === today && b.status !== 'Batal');
    const rabItems = db.Planning.filter(p => (p.type === 'RAB' || p.type === 'Belanja') && p.status !== 'Batal');
    const rabTotal = rabItems.reduce((a, p) => a + num(p.qty) * num(p.actPrice || p.estPrice), 0);
    const rabDone  = rabItems.filter(p => ['Lunas','Selesai'].includes(p.status)).length;
    const payroll  = calcStaffPayroll(ym);

    const hasNoData = db.Services.length === 0 && db.Sales.length === 0 && db.Planning.length === 0;
    const welcomeBar = hasNoData ? `
      <div class="alert-bar alert-info">
        <div><strong>Database masih bersih!</strong> Mulai dengan mengisi <b>Menu Layanan & Capster</b> di Pengaturan / SDM, atau catat RAB di Perencanaan.</div>
        <div class="toolbar-group">
          <button class="btn btn-primary btn-sm" onclick="JB.go('settings')">+ Setup Toko & Menu</button>
          <button class="btn btn-secondary btn-sm" onclick="JB.go('planning')">+ Mulai Perencanaan</button>
        </div>
      </div>` : '';

    const warnDefaultPin = (!cfg.gasUrl && db.Users.some(u => u.id === 'usr_owner' && u.pin === '1234')) ? `
      <div class="alert-bar alert-warn">
        <span>⚠️ Anda masih memakai PIN awal default (<code>1234</code> / <code>0000</code>). Segera ubah demi keamanan di <b>Pengaturan → Akun & PIN</b>.</span>
        <button class="btn btn-secondary btn-sm" onclick="JB.go('settings')">Ubah PIN</button>
      </div>` : '';

    root.innerHTML = `
      ${warnDefaultPin}${welcomeBar}
      <div class="kpi-grid">
        <div class="kpi-card accent">
          <div class="kpi-label">Omzet Hari Ini</div>
          <div class="kpi-value">${rp(todayRev)}</div>
          <div class="kpi-sub">${todaySales.length} transaksi • ${todayBookings.length} booking hari ini</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Omzet ${monthLabel(ym)}</div>
          <div class="kpi-value">${rp(m.netRevenue)}</div>
          <div class="kpi-sub">${m.heads} kepala • ${m.sales.length} transaksi</div>
        </div>
        <div class="kpi-card steel">
          <div class="kpi-label">Estimasi Laba Bersih</div>
          <div class="kpi-value ${m.netProfit < 0 ? 'text-danger' : 'text-ok'}">${rp(m.netProfit)}</div>
          <div class="kpi-sub">Pengeluaran tercatat: ${rp(m.totalExpenses)}</div>
        </div>
        <div class="kpi-card ok">
          <div class="kpi-label">Stok & Progres RAB</div>
          <div class="kpi-value">${lowStock.length} <span style="font-size:14px;font-weight:600;color:var(--muted)">stok tipis</span></div>
          <div class="kpi-sub">RAB/Belanja: ${rabDone}/${rabItems.length} selesai (${rp(rabTotal)})</div>
        </div>
      </div>

      <div class="grid-charts">
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Tren Omzet vs Pengeluaran</h3>
              <p class="chart-subtitle">Perbandingan 6 bulan terakhir</p>
            </div>
            <div class="chart-legend-inline">
              <span class="chart-legend-item"><span class="chart-swatch" style="background:var(--chart-1)"></span>Omzet</span>
              <span class="chart-legend-item"><span class="chart-swatch" style="background:var(--chart-muted)"></span>Pengeluaran</span>
            </div>
          </div>
          <div class="chart-wrap"><canvas id="chartDashTrend"></canvas></div>
        </div>
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Metode Pembayaran</h3>
              <p class="chart-subtitle">Distribusi omzet ${monthLabel(ym)}</p>
            </div>
          </div>
          <div class="chart-donut-wrap">
            <canvas id="chartDashPay"></canvas>
            <div class="chart-donut-center">
              <strong>${formatCompactRp(m.netRevenue)}</strong>
              <span>Total</span>
            </div>
          </div>
          <div class="chart-pay-list" id="dashPayLegend"></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Progres Target Capster (${monthLabel(ym)})</h3>
            <button class="btn btn-secondary btn-sm" onclick="JB.go('staff')">Lihat SDM</button>
          </div>
          ${payroll.length === 0 ? `<div class="empty-state" style="padding:20px"><p>Belum ada data capster.</p><button class="btn btn-primary btn-sm" onclick="JB.go('staff')">+ Tambah Capster</button></div>`
          : payroll.map(p => {
            const pct = num(p.targetHeads) > 0 ? Math.min(100, Math.round((p.heads / num(p.targetHeads)) * 100)) : 0;
            return `<div style="margin-bottom:12px">
              <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px">
                <strong>${esc(p.name)} <span class="badge badge-neutral">${esc(p.level)}</span></strong>
                <span><b>${p.heads}</b> / ${num(p.targetHeads)} kepala (${pct}%)</span>
              </div>
              <div class="progress-bar ${p.heads >= num(p.targetHeads) ? 'ok' : ''}"><span style="width:${pct}%"></span></div>
            </div>`;
          }).join('')}
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Peringatan Stok & Booking Hari Ini</h3>
            <button class="btn btn-secondary btn-sm" onclick="JB.go('inventory')">Inventaris</button>
          </div>
          ${lowStock.length === 0 && todayBookings.length === 0
            ? `<div class="empty-state" style="padding:20px"><p>Tidak ada stok menipis atau antrean booking aktif hari ini.</p></div>`
            : `${lowStock.slice(0, 4).map(i => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px">
                <span>📦 ${esc(i.name)}</span>
                <span class="badge badge-danger">Sisa ${num(i.stock)} ${esc(i.unit)}</span>
              </div>`).join('')}
              ${todayBookings.slice(0, 4).map(b => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px">
                <span>📅 ${esc(b.time)} — <b>${esc(b.customerName)}</b> (${esc(b.serviceNames)})</span>
                <span class="badge badge-steel">${esc(b.status)}</span>
              </div>`).join('')}`
          }
        </div>
      </div>
    `;

    // Render shadcn-inspired Chart.js charts (if Chart.js loaded)
    const payEntries = [
      { label: 'Tunai',    val: m.paySplit.Tunai || 0,    color: cssVar('--chart-1', '#142850') },
      { label: 'QRIS',     val: m.paySplit.QRIS || 0,     color: cssVar('--chart-2', '#A62639') },
      { label: 'Transfer', val: m.paySplit.Transfer || 0, color: cssVar('--chart-3', '#345E94') }
    ];
    const paySum = payEntries.reduce((a, x) => a + x.val, 0);
    const legEl = $('#dashPayLegend');
    if (legEl) {
      legEl.innerHTML = payEntries.map(it => {
        const pct = paySum > 0 ? Math.round((it.val / paySum) * 100) : 0;
        return `<div class="chart-pay-row">
          <span class="chart-pay-label"><span class="chart-swatch" style="background:${it.color}"></span>${it.label}</span>
          <span class="chart-pay-val"><b>${rp(it.val)}</b> • ${pct}%</span>
        </div>`;
      }).join('');
    }

    if (window.Chart) {
      const dark      = document.documentElement.getAttribute('data-theme') === 'dark';
      const c1        = cssVar('--chart-1', dark ? '#60A5FA' : '#142850');
      const cMuted    = cssVar('--chart-muted', dark ? '#475569' : '#94A3B8');
      const gridColor = cssVar('--chart-grid', dark ? 'rgba(51,65,85,0.8)' : 'rgba(220,225,231,0.85)');
      const tickColor = cssVar('--chart-axis', dark ? '#94A3B8' : '#646A7D');
      const surface   = cssVar('--surface', dark ? '#1E293B' : '#FFFFFF');
      const textColor = cssVar('--text', dark ? '#E2E8F0' : '#2B2D42');
      const borderCol = cssVar('--border', dark ? '#334155' : '#DCE1E7');

      const shadcnTooltip = {
        backgroundColor: surface,
        titleColor: textColor,
        bodyColor: textColor,
        borderColor: borderCol,
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
        boxPadding: 5,
        usePointStyle: true,
        pointStyle: 'rectRounded',
        titleFont: { family: "'Plus Jakarta Sans', sans-serif", size: 12, weight: '700' },
        bodyFont: { family: "'Plus Jakarta Sans', sans-serif", size: 12, weight: '600' },
        callbacks: {
          label: ctx => ` ${ctx.dataset.label ? ctx.dataset.label + ': ' : ''}${rp(ctx.parsed.y ?? ctx.parsed)}`
        }
      };

      const months = [];
      const dNow = new Date();
      for (let i = 5; i >= 0; i--) {
        const dt = new Date(dNow.getFullYear(), dNow.getMonth() - i, 1);
        months.push(`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`);
      }
      const revArr = months.map(x => calcMonthMetrics(x).netRevenue);
      const expArr = months.map(x => calcMonthMetrics(x).totalExpenses);

      ui.charts.trend = new Chart($('#chartDashTrend'), {
        type: 'bar',
        data: {
          labels: months.map(monthLabel),
          datasets: [
            {
              label: 'Omzet',
              data: revArr,
              backgroundColor: c1,
              borderRadius: { topLeft: 6, topRight: 6 },
              borderSkipped: false,
              barPercentage: 0.72,
              categoryPercentage: 0.58
            },
            {
              label: 'Pengeluaran',
              data: expArr,
              backgroundColor: cMuted,
              borderRadius: { topLeft: 6, topRight: 6 },
              borderSkipped: false,
              barPercentage: 0.72,
              categoryPercentage: 0.58
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          animation: { duration: 480, easing: 'easeOutQuart' },
          plugins: {
            legend: { display: false },
            tooltip: shadcnTooltip
          },
          scales: {
            x: {
              border: { display: false },
              grid: { display: false },
              ticks: { color: tickColor, font: { family: "'Plus Jakarta Sans', sans-serif", size: 11.5, weight: '500' } }
            },
            y: {
              beginAtZero: true,
              border: { display: false },
              grid: { color: gridColor, drawTicks: false },
              ticks: {
                color: tickColor,
                padding: 8,
                maxTicksLimit: 5,
                font: { family: "'Plus Jakarta Sans', sans-serif", size: 11 },
                callback: v => formatCompactRp(v)
              }
            }
          }
        }
      });

      const hasPay = paySum > 0;
      ui.charts.pay = new Chart($('#chartDashPay'), {
        type: 'doughnut',
        data: {
          labels: hasPay ? payEntries.map(x => x.label) : ['Belum Ada Data'],
          datasets: [{
            data: hasPay ? payEntries.map(x => x.val) : [1],
            backgroundColor: hasPay ? payEntries.map(x => x.color) : [gridColor],
            borderColor: surface,
            borderWidth: hasPay ? 3 : 0,
            borderRadius: hasPay ? 6 : 0,
            hoverOffset: hasPay ? 4 : 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '72%',
          animation: { duration: 520, easing: 'easeOutQuart' },
          plugins: {
            legend: { display: false },
            tooltip: hasPay ? Object.assign({}, shadcnTooltip, {
              callbacks: {
                label: ctx => {
                  const pct = paySum > 0 ? Math.round((ctx.parsed / paySum) * 100) : 0;
                  return ` ${ctx.label}: ${rp(ctx.parsed)} (${pct}%)`;
                }
              }
            }) : { enabled: false }
          }
        }
      });
    }
  }

  // ================= 2. KASIR (POS) =================
  function getServicePrice(svc) {
    const mode = getSetting('priceMode', 'normal');
    if (mode === 'promo' && num(svc.pricePromo) > 0) return num(svc.pricePromo);
    return num(svc.priceNormal);
  }
  function renderPOS(root) {
    const pm = getSetting('priceMode', 'normal');
    const loyaltyTarget = Math.max(1, num(getSetting('loyaltyTarget', '8')));
    const q = ui.posSearch.toLowerCase();

    const svcs = db.Services.filter(s => String(s.active) !== 'false')
      .map(s => ({ id: s.id, kind: 'service', name: s.name, category: s.category || 'Layanan', price: getServicePrice(s), cost: num(s.varCost), meta: `${num(s.duration)} mnt` }));
    const rets = db.Inventory.filter(i => String(i.active) !== 'false' && i.type === 'Retail')
      .map(i => ({ id: i.id, kind: 'retail', name: i.name, category: 'Retail', price: num(i.sellPrice), cost: num(i.costPrice), meta: `Stok: ${num(i.stock)}` }));

    let catalog = ui.posFilter === 'service' ? svcs : ui.posFilter === 'retail' ? rets : [...svcs, ...rets];
    if (q) catalog = catalog.filter(c => c.name.toLowerCase().includes(q) || c.category.toLowerCase().includes(q));

    const subtotal = ui.posCart.reduce((a, it) => a + it.price * it.qty, 0);
    const cust = db.Customers.find(c => c.id === ui.posCustomerId);
    const canRedeem = cust && num(cust.stamps) >= loyaltyTarget;
    const loyaltyTargetItem = getLoyaltyTargetItem(ui.posCart);
    const loyaltyDisc = (ui.posRedeemLoyalty && canRedeem && loyaltyTargetItem) ? num(loyaltyTargetItem.price) : 0;
    const manualDisc = nonNeg(ui.posDiscount);
    const total = Math.max(0, subtotal - manualDisc - loyaltyDisc);
    const paid = ui.posPayMethod === 'Tunai' ? nonNeg(ui.posPaid || 0) : total;
    const change = ui.posPayMethod === 'Tunai' ? Math.max(0, paid - total) : 0;

    const sortedCusts = db.Customers.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'id'));
    const cq = (ui.posCustSearch || '').trim().toLowerCase();
    const filteredCusts = cq
      ? sortedCusts.filter(c => String(c.name).toLowerCase().includes(cq) || String(c.phone || '').includes(cq) || c.id === ui.posCustomerId)
      : sortedCusts;

    const activeStaff = db.Staff.filter(s => String(s.active) !== 'false');
    if ((!ui.posCapsterId || !activeStaff.some(s => s.id === ui.posCapsterId)) && activeStaff.length) {
      ui.posCapsterId = (session.user.capsterId && activeStaff.some(s => s.id === session.user.capsterId))
        ? session.user.capsterId
        : activeStaff[0].id;
    }

    const todaySales = db.Sales.filter(s => s.date === todayStr()).slice().reverse();

    root.innerHTML = `
      <div class="pos-layout">
        <div>
          <div class="card">
            <div class="toolbar" style="margin-bottom:4px">
              <div class="toolbar-group">
                <input id="posSearch" type="search" placeholder="Cari layanan / produk..." value="${esc(ui.posSearch)}" />
                <button class="btn btn-sm ${ui.posFilter === 'all' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.posFilter('all')">Semua</button>
                <button class="btn btn-sm ${ui.posFilter === 'service' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.posFilter('service')">Layanan</button>
                <button class="btn btn-sm ${ui.posFilter === 'retail' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.posFilter('retail')">Retail</button>
              </div>
              <span class="badge ${pm === 'promo' ? 'badge-danger' : 'badge-navy'}">${pm === 'promo' ? 'Harga PROMO' : 'Harga NORMAL'}</span>
            </div>

            ${catalog.length === 0 ? `
              <div class="empty-state">
                <div class="empty-ico">✂️</div>
                <strong>Belum ada menu layanan atau produk retail</strong>
                <p>Tambahkan menu layanan (Reguler, Kids, Full Grooming) di Pengaturan, atau produk retail di Inventaris.</p>
                ${isOwner() ? `<button class="btn btn-primary btn-sm" onclick="JB.go('settings')">+ Tambah Menu Layanan</button>` : ''}
              </div>`
            : `<div class="pos-grid">
                ${catalog.map(it => `
                  <button type="button" class="pos-item ${it.kind}" onclick="JB.addCart('${it.kind}','${esc(it.id)}')">
                    <span class="pos-item-name">${esc(it.name)}</span>
                    <span class="pos-item-price">${rp(it.price)}</span>
                    <span class="pos-item-meta"><span>${esc(it.category)}</span><span>${esc(it.meta)}</span></span>
                  </button>`).join('')}
              </div>`}
          </div>

          <div class="card" style="margin-top:16px">
            <div class="card-header">
              <h3 class="card-title">Transaksi Hari Ini (${todaySales.length})</h3>
              <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openShiftClosing()">🧮 Tutup Kasir</button>
            </div>
            ${todaySales.length === 0 ? `<div class="empty-state" style="padding:18px"><p>Belum ada transaksi hari ini.</p></div>`
            : `<div class="table-wrap"><table>
                <thead><tr><th>Jam</th><th>Pelanggan</th><th>Capster</th><th>Bayar</th><th class="num">Total</th><th class="actions">Struk</th></tr></thead>
                <tbody>${todaySales.map(s => `
                  <tr>
                    <td>${esc(s.time)}</td>
                    <td><b>${esc(s.customerName || 'Walk-in')}</b></td>
                    <td>${esc(s.capsterName || '-')}</td>
                    <td><span class="badge badge-neutral">${esc(s.paymentMethod)}</span></td>
                    <td class="num"><b>${rp(s.total)}</b></td>
                    <td class="actions">
                      <button class="btn btn-secondary btn-sm" onclick="JB.printReceipt('${esc(s.id)}')">🖨️</button>
                      <button class="btn btn-secondary btn-sm" onclick="JB.waReceipt('${esc(s.id)}')">WA</button>
                      ${isOwner() ? `<button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.voidSale('${esc(s.id)}')">Void</button>` : ''}
                    </td>
                  </tr>`).join('')}
                </tbody></table></div>`}
          </div>
        </div>

        <!-- Cart Panel -->
        <div class="card pos-cart">
          <div class="card-header" style="margin-bottom:8px">
            <h3 class="card-title">Keranjang Kasir</h3>
            <button class="btn btn-secondary btn-sm" onclick="JB.clearCart()">Kosongkan</button>
          </div>

          <div class="form-grid" style="gap:8px;margin-bottom:8px">
            <div>
              <label class="field-label">Capster</label>
              <select id="posCapster" onchange="JB.setPos('posCapsterId', this.value)">
                ${activeStaff.length ? activeStaff.map(st => `<option value="${esc(st.id)}" ${st.id === ui.posCapsterId ? 'selected' : ''}>${esc(st.name)}</option>`).join('') : `<option value="">-- Belum ada --</option>`}
              </select>
            </div>
            <div>
              <label class="field-label">Pelanggan</label>
              <div style="display:flex;gap:4px">
                <select id="posCustomer" onchange="JB.setPosCustomer(this.value)">
                  <option value="">Walk-in</option>
                  ${filteredCusts.map(c => `<option value="${esc(c.id)}" ${c.id === ui.posCustomerId ? 'selected' : ''}>${esc(c.name)} (${num(c.stamps)}★)</option>`).join('')}
                </select>
                <button type="button" class="btn btn-secondary btn-sm" title="Tambah Pelanggan Cepat" onclick="JB.openCustomerModal(true)">+</button>
              </div>
              ${db.Customers.length > 8 ? `<input id="posCustSearch" type="search" placeholder="Filter pelanggan..." value="${esc(ui.posCustSearch)}" style="margin-top:4px;padding:5px 8px;font-size:12px" />` : ''}
            </div>
          </div>

          ${cust ? `<div class="loyalty-box">
            <div><b>${esc(cust.name)}</b> • Stempel: <b>${num(cust.stamps)}/${loyaltyTarget}</b></div>
            ${canRedeem
              ? `<button class="btn btn-sm ${ui.posRedeemLoyalty ? 'btn-accent' : 'btn-ok'}" onclick="JB.toggleRedeem()">${ui.posRedeemLoyalty ? 'Batal Tukar' : '🎁 Gratis 1×'}</button>`
              : `<span class="badge badge-neutral">${loyaltyTarget - num(cust.stamps)} lagi</span>`}
          </div>` : ''}

          <div class="cart-lines">
            ${ui.posCart.length === 0 ? `<div class="empty-state" style="padding:20px"><p>Klik menu layanan atau produk di kiri.</p></div>`
            : ui.posCart.map((it, idx) => `
              <div class="cart-line">
                <div class="cart-line-info">
                  <strong>${esc(it.name)}</strong>
                  <small>${rp(it.price)} × ${it.qty} = ${rp(it.price * it.qty)}</small>
                </div>
                <div class="qty-ctrl">
                  <button onclick="JB.cartQty(${idx},-1)">−</button>
                  <span>${it.qty}</span>
                  <button onclick="JB.cartQty(${idx},1)">+</button>
                </div>
              </div>`).join('')}
          </div>

          <div class="form-grid" style="gap:8px;margin-bottom:8px">
            <div>
              <label class="field-label">Diskon Tambahan (Rp)</label>
              <input type="number" min="0" value="${manualDisc}" onchange="JB.setPos('posDiscount', this.value, true)" />
            </div>
            <div>
              <label class="field-label">Catatan</label>
              <input type="text" id="posNotes" placeholder="Opsional..." value="${esc(ui.posNotes)}" oninput="JB.setPos('posNotes', this.value)" />
            </div>
          </div>

          <label class="field-label">Metode Pembayaran</label>
          <div class="pay-methods">
            ${['Tunai','QRIS','Transfer'].map(m => `<button type="button" class="pay-btn ${ui.posPayMethod === m ? 'active' : ''}" onclick="JB.setPayMethod('${m}')">${m}</button>`).join('')}
          </div>

          ${ui.posPayMethod === 'Tunai' ? `
            <div style="margin-bottom:8px">
              <label class="field-label">Uang Diterima (Rp)</label>
              <input id="posPaid" type="number" min="0" placeholder="${total}" value="${esc(ui.posPaid)}" oninput="JB.updateChange()" />
              <div class="quick-cash">
                <button type="button" onclick="JB.quickCash(${total})">Uang Pas</button>
                <button type="button" onclick="JB.quickCash(30000)">30rb</button>
                <button type="button" onclick="JB.quickCash(50000)">50rb</button>
                <button type="button" onclick="JB.quickCash(100000)">100rb</button>
              </div>
            </div>` : ''}

          <div class="cart-total-row"><span>Subtotal</span><span>${rp(subtotal)}</span></div>
          ${loyaltyDisc > 0 ? `<div class="cart-total-row text-ok"><span>Tukar Loyalty (${esc(loyaltyTargetItem.name)})</span><span>-${rp(loyaltyDisc)}</span></div>` : ''}
          ${manualDisc > 0 ? `<div class="cart-total-row text-danger"><span>Diskon Manual</span><span>-${rp(manualDisc)}</span></div>` : ''}
          <div class="cart-total-row cart-grand"><span>TOTAL</span><span id="posTotalDisp">${rp(total)}</span></div>
          ${ui.posPayMethod === 'Tunai' ? `<div class="cart-total-row" style="font-weight:700;color:var(--ok)"><span>Kembalian</span><span id="posChangeDisp">${rp(change)}</span></div>` : ''}

          <button type="button" id="btnPosCheckout" class="btn btn-accent btn-lg btn-block" style="margin-top:12px" onclick="JB.checkout()" ${ui.posCart.length === 0 || ui.posCheckingOut ? 'disabled' : ''}>
            ${ui.posCheckingOut ? 'Menyimpan...' : '✓ Simpan Transaksi'}
          </button>
        </div>
      </div>
    `;

    $('#posSearch').addEventListener('input', e => {
      ui.posSearch = e.target.value;
      const caret = e.target.selectionStart;
      renderPOS(root);
      const inp = $('#posSearch');
      if (inp) { inp.focus(); inp.setSelectionRange(caret, caret); }
    });
    const custSearchInp = $('#posCustSearch');
    if (custSearchInp) {
      custSearchInp.addEventListener('input', e => {
        ui.posCustSearch = e.target.value;
        const caret = e.target.selectionStart;
        renderPOS(root);
        const inp = $('#posCustSearch');
        if (inp) { inp.focus(); inp.setSelectionRange(caret, caret); }
      });
    }
  }

  async function checkoutPOS() {
    if (!ui.posCart.length || ui.posCheckingOut) return;

    // Validasi ulang stok retail sebelum menyimpan transaksi
    for (const it of ui.posCart) {
      if (it.kind === 'retail') {
        const inv = db.Inventory.find(x => x.id === it.id);
        const avail = inv ? num(inv.stock) : 0;
        if (num(it.qty) > avail) {
          toast(`Stok ${it.name} tidak cukup (tersisa ${avail}).`, 'err');
          return;
        }
      }
    }

    const loyaltyTarget = Math.max(1, num(getSetting('loyaltyTarget', '8')));
    const subtotal = ui.posCart.reduce((a, it) => a + it.price * it.qty, 0);
    const cust = db.Customers.find(c => c.id === ui.posCustomerId);
    const canRedeem = cust && num(cust.stamps) >= loyaltyTarget;
    const loyaltyTargetItem = getLoyaltyTargetItem(ui.posCart);
    const loyaltyDisc = (ui.posRedeemLoyalty && canRedeem && loyaltyTargetItem) ? num(loyaltyTargetItem.price) : 0;
    const manualDisc = nonNeg(ui.posDiscount);
    const total = Math.max(0, subtotal - manualDisc - loyaltyDisc);
    const paid = ui.posPayMethod === 'Tunai' ? (ui.posPaid === '' ? total : nonNeg(ui.posPaid)) : total;
    if (ui.posPayMethod === 'Tunai' && paid < total) {
      toast('Uang diterima kurang dari total tagihan.', 'err'); return;
    }

    ui.posCheckingOut = true;
    const btn = $('#btnPosCheckout');
    if (btn) { btn.disabled = true; btn.textContent = 'Menyimpan...'; }

    try {
      const change = ui.posPayMethod === 'Tunai' ? paid - total : 0;
      const capster = db.Staff.find(s => s.id === ui.posCapsterId);
      const sale = {
        id: uid('trx'),
        date: todayStr(),
        time: nowTimeStr(),
        customerId: cust ? cust.id : '',
        customerName: cust ? cust.name : 'Walk-in',
        capsterId: capster ? capster.id : '',
        capsterName: capster ? capster.name : '',
        itemsJson: JSON.stringify(ui.posCart),
        subtotal,
        discount: Math.min(subtotal, manualDisc + loyaltyDisc),
        loyaltyUsed: loyaltyDisc > 0 ? 'true' : 'false',
        total,
        paymentMethod: ui.posPayMethod,
        paidAmount: paid,
        changeAmount: change,
        priceMode: getSetting('priceMode', 'normal'),
        notes: (ui.posNotes || '').trim(),
        createdBy: session.user.id
      };

      // Stock deduction for retail items
      const inventoryUpdates = [];
      ui.posCart.forEach(it => {
        if (it.kind === 'retail') {
          const inv = db.Inventory.find(x => x.id === it.id);
          if (inv) {
            inv.stock = Math.max(0, num(inv.stock) - num(it.qty));
            inventoryUpdates.push(inv);
          }
        }
      });

      // Update customer loyalty (redeem memotong target, layanan berbayar tambahan tetap dapat stempel)
      let updatedCust = null;
      if (cust) {
        const svcQty = ui.posCart.filter(i => i.kind === 'service').reduce((a, i) => a + i.qty, 0);
        cust.visits = num(cust.visits) + 1;
        cust.totalSpent = num(cust.totalSpent) + total;
        cust.lastVisit = sale.date;
        if (loyaltyDisc > 0) {
          cust.stamps = Math.max(0, num(cust.stamps) - loyaltyTarget) + Math.max(0, svcQty - 1);
        } else {
          cust.stamps = num(cust.stamps) + svcQty;
        }
        updatedCust = cust;
      }

      // Mark booking done if linked
      let updatedBooking = null;
      if (ui.posBookingId) {
        const bk = db.Bookings.find(b => b.id === ui.posBookingId);
        if (bk) { bk.status = 'Selesai'; updatedBooking = bk; }
      }

      db.Sales.push(sale);
      saveLocalDB();

      if (cfg.gasUrl) {
        const payload = { action: 'saveSaleBundle', sale, inventoryUpdates, customer: updatedCust, booking: updatedBooking };
        try {
          setSyncPill('syncing', 'Menyimpan transaksi...');
          const out = await gasCall(payload);
          if (!out?.ok) throw new Error(out?.error || 'Gagal simpan transaksi');
          setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
        } catch (err) {
          if (isNetworkOrRetryableError(err)) enqueueAction(payload);
          setSyncPill('error', 'Tersimpan Lokal');
          toast(`Transaksi tersimpan lokal (GAS: ${err.message})`, 'err');
        }
      }

      // Reset cart
      ui.posCart = []; ui.posCustomerId = ''; ui.posCustSearch = ''; ui.posPaid = ''; ui.posDiscount = 0; ui.posNotes = ''; ui.posRedeemLoyalty = false; ui.posBookingId = '';
      renderPOS($('#viewContainer'));
      toast(`Transaksi ${rp(total)} berhasil disimpan!`, 'ok');

      // Post-checkout receipt modal
      openModal('Transaksi Berhasil ✓', `
        <div style="text-align:center;padding:8px 0">
          <div style="font-size:13px;color:var(--muted)">Total Pembayaran (${esc(sale.paymentMethod)})</div>
          <div style="font-size:30px;font-weight:800;color:var(--navy);margin:4px 0">${rp(sale.total)}</div>
          ${sale.paymentMethod === 'Tunai' ? `<div style="font-size:14px;color:var(--ok);font-weight:700">Kembalian: ${rp(sale.changeAmount)}</div>` : ''}
        </div>
      `, [
        { label: 'Tutup', cls: 'btn-secondary', onClick: closeModal },
        { label: 'Kirim WA', cls: 'btn-ok', onClick: () => waReceipt(sale.id) },
        { label: '🖨️ Cetak Struk', cls: 'btn-primary', onClick: () => printReceipt(sale.id) }
      ]);
    } finally {
      ui.posCheckingOut = false;
      const doneBtn = $('#btnPosCheckout');
      if (doneBtn) { doneBtn.disabled = ui.posCart.length === 0; doneBtn.textContent = '✓ Simpan Transaksi'; }
    }
  }

  function voidSale(id) {
    const sale = db.Sales.find(s => s.id === id);
    if (!sale) return;
    confirmDialog('Void / Batalkan Transaksi?', `Batalkan transaksi #${sale.id.slice(-5)} (${rp(sale.total)})? Stok produk retail dan stempel/kunjungan pelanggan akan dikembalikan otomatis.`, async () => {
      const items = parseItemsJson(sale);
      const inventoryUpdates = [];
      items.forEach(it => {
        if (it.kind === 'retail') {
          const inv = db.Inventory.find(x => x.id === it.id);
          if (inv) {
            inv.stock = num(inv.stock) + num(it.qty);
            inventoryUpdates.push(inv);
          }
        }
      });

      let updatedCust = null;
      if (sale.customerId) {
        const cust = db.Customers.find(c => c.id === sale.customerId);
        if (cust) {
          const lt = Math.max(1, num(getSetting('loyaltyTarget', '8')));
          const svcQty = items.filter(i => i.kind !== 'retail').reduce((a, i) => a + num(i.qty), 0);
          cust.visits = Math.max(0, num(cust.visits) - 1);
          cust.totalSpent = Math.max(0, num(cust.totalSpent) - num(sale.total));
          if (String(sale.loyaltyUsed) === 'true') {
            cust.stamps = Math.max(0, num(cust.stamps) - Math.max(0, svcQty - 1)) + lt;
          } else {
            cust.stamps = Math.max(0, num(cust.stamps) - svcQty);
          }
          updatedCust = cust;
        }
      }

      db.Sales = db.Sales.filter(s => s.id !== id);
      saveLocalDB();

      if (cfg.gasUrl) {
        const payload = { action: 'voidSale', saleId: id, inventoryUpdates, customer: updatedCust };
        try {
          setSyncPill('syncing', 'Membatalkan transaksi...');
          const out = await gasCall(payload);
          if (!out?.ok) throw new Error(out?.error || 'Gagal void transaksi');
          setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
        } catch (err) {
          if (isNetworkOrRetryableError(err)) enqueueAction(payload);
          setSyncPill('error', 'Void Lokal');
          toast(`Void tersimpan lokal (GAS: ${err.message})`, 'err');
        }
      }
      renderPOS($('#viewContainer'));
      toast('Transaksi dibatalkan & stok/loyalty dikembalikan.', 'ok');
    });
  }

  function openShiftClosing() {
    const today = todayStr();
    const sales = db.Sales.filter(s => s.date === today);
    let tunai = 0, qris = 0, transfer = 0, heads = 0, retailQty = 0;
    sales.forEach(s => {
      const pm = s.paymentMethod || 'Tunai';
      if (pm === 'QRIS') qris += num(s.total);
      else if (pm === 'Transfer') transfer += num(s.total);
      else tunai += num(s.total);
      parseItemsJson(s).forEach(it => {
        if (it.kind === 'retail') retailQty += num(it.qty);
        else heads += num(it.qty);
      });
    });
    const totalAll = tunai + qris + transfer;

    openModal(`Tutup Kasir — ${formatDateID(today)}`, `
      <div class="table-wrap" style="margin-bottom:12px"><table>
        <tbody>
          <tr><td>Total Transaksi / Kepala</td><td class="num"><b>${sales.length}</b> trx / <b>${heads}</b> kepala</td></tr>
          <tr><td>Produk Retail Terjual</td><td class="num">${retailQty} unit</td></tr>
          <tr><td>Penerimaan Tunai (Sistem)</td><td class="num"><b>${rp(tunai)}</b></td></tr>
          <tr><td>Penerimaan QRIS</td><td class="num">${rp(qris)}</td></tr>
          <tr><td>Penerimaan Transfer</td><td class="num">${rp(transfer)}</td></tr>
          <tr class="row-total"><td>TOTAL OMZET HARI INI</td><td class="num">${rp(totalAll)}</td></tr>
        </tbody>
      </table></div>
      <div class="form-grid">
        <div>
          <label class="field-label">Modal Awal Laci (Rp)</label>
          <input id="scOpenCash" type="number" min="0" value="0" />
        </div>
        <div>
          <label class="field-label">Uang Fisik Laci Saat Tutup (Rp)</label>
          <input id="scActualCash" type="number" min="0" value="${tunai}" />
        </div>
        <div class="span-2">
          <div id="scDiffBox" class="alert-bar alert-info" style="margin:0">
            <span>Selisih Kas Tunai: <b id="scDiffVal">${rp(0)}</b></span>
            <span id="scDiffStatus" class="badge badge-ok">Pas</span>
          </div>
        </div>
        <div class="span-2">
          <label class="field-label">Catatan Shift</label>
          <input id="scNotes" placeholder="mis. Uang kas disetor ke Owner" />
        </div>
      </div>
    `, [
      { label: 'Tutup', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Kirim Rekap WA', cls: 'btn-ok', onClick: () => {
        const openCash = nonNeg($('#scOpenCash').value);
        const actualCash = nonNeg($('#scActualCash').value);
        const expected = openCash + tunai;
        const diff = actualCash - expected;
        const note = $('#scNotes').value.trim();
        const msg = `*REKAP TUTUP KASIR — ${getSetting('shopName', "Jim's Barber")}*\nTanggal: ${formatDateID(today)} (${nowTimeStr()} WIB)\nKasir: ${session.user.name}\n\nTransaksi: ${sales.length} | Kepala: ${heads} | Retail: ${retailQty}\nTunai (Sistem): ${rp(tunai)}\nQRIS: ${rp(qris)}\nTransfer: ${rp(transfer)}\n*TOTAL OMZET: ${rp(totalAll)}*\n\nModal Awal Laci: ${rp(openCash)}\nUang Seharusnya: ${rp(expected)}\nUang Fisik Laci: ${rp(actualCash)}\nSelisih: ${diff >= 0 ? '+' : ''}${rp(diff)}${note ? `\nCatatan: ${note}` : ''}`;
        openWA(getSetting('phone', ''), msg);
      }}
    ]);

    const calcDiff = () => {
      const expected = nonNeg($('#scOpenCash')?.value) + tunai;
      const actual = nonNeg($('#scActualCash')?.value);
      const diff = actual - expected;
      const valEl = $('#scDiffVal');
      const stEl = $('#scDiffStatus');
      if (valEl) valEl.textContent = `${diff > 0 ? '+' : ''}${rp(diff)}`;
      if (stEl) {
        stEl.textContent = diff === 0 ? 'Pas' : (diff > 0 ? 'Lebih' : 'Kurang');
        stEl.className = `badge ${diff === 0 ? 'badge-ok' : (diff > 0 ? 'badge-warn' : 'badge-danger')}`;
      }
    };
    $('#scOpenCash')?.addEventListener('input', calcDiff);
    $('#scActualCash')?.addEventListener('input', calcDiff);
  }

  function buildReceiptText(sale) {
    const items = parseItemsJson(sale);
    const lines = [
      `*${getSetting('shopName', "Jim's Barber")}*`,
      getSetting('address', ''),
      `Tgl: ${formatDateID(sale.date)} ${sale.time}`,
      `Capster: ${sale.capsterName || '-'}`,
      `Pelanggan: ${sale.customerName || 'Walk-in'}`,
      '-------------------------'
    ];
    items.forEach(it => lines.push(`${it.name} x${it.qty} = ${rp(it.price * it.qty)}`));
    lines.push('-------------------------');
    if (num(sale.discount) > 0) lines.push(`Diskon: -${rp(sale.discount)}`);
    lines.push(`*TOTAL: ${rp(sale.total)}* (${sale.paymentMethod})`);
    if (sale.paymentMethod === 'Tunai') {
      lines.push(`Bayar: ${rp(sale.paidAmount)} | Kembali: ${rp(sale.changeAmount)}`);
    }
    const cust = db.Customers.find(c => c.id === sale.customerId);
    if (cust) lines.push(`Stempel Loyalty: ${num(cust.stamps)}/${getSetting('loyaltyTarget', '8')}`);
    const mapsUrl = getSetting('mapsUrl', '').trim();
    if (mapsUrl) lines.push('', `Suka dengan pelayanan kami? Bantu kasih ulasan ⭐ di Google Maps:\n${mapsUrl}`);
    lines.push('', getSetting('receiptFooter', 'Terima kasih telah berkunjung!'));
    return lines.join('\n');
  }
  function waReceipt(id) {
    const sale = db.Sales.find(s => s.id === id);
    if (!sale) return;
    const cust = db.Customers.find(c => c.id === sale.customerId);
    openWA(cust ? cust.phone : '', buildReceiptText(sale));
  }
  function printReceipt(id) {
    const sale = db.Sales.find(s => s.id === id);
    if (!sale) return;
    const items = parseItemsJson(sale);
    const cust = db.Customers.find(c => c.id === sale.customerId);
    const mapsUrl = getSetting('mapsUrl', '').trim();
    $('#receiptPrintArea').innerHTML = `
      <div class="rcpt-center rcpt-bold" style="font-size:14px">${esc(getSetting('shopName', "Jim's Barber"))}</div>
      <div class="rcpt-center">${esc(getSetting('address', ''))}</div>
      ${getSetting('phone') ? `<div class="rcpt-center">${esc(getSetting('phone'))}</div>` : ''}
      <div class="rcpt-hr"></div>
      <div class="rcpt-row"><span>${formatDateID(sale.date)} ${esc(sale.time)}</span><span>#${esc(sale.id.slice(-5))}</span></div>
      <div>Capster: ${esc(sale.capsterName || '-')}</div>
      <div>Plg: ${esc(sale.customerName || 'Walk-in')}</div>
      <div class="rcpt-hr"></div>
      ${items.map(it => `<div class="rcpt-row"><span>${esc(it.name)} x${it.qty}</span><span>${rp(it.price * it.qty)}</span></div>`).join('')}
      <div class="rcpt-hr"></div>
      ${num(sale.discount) > 0 ? `<div class="rcpt-row"><span>Diskon</span><span>-${rp(sale.discount)}</span></div>` : ''}
      <div class="rcpt-row rcpt-bold"><span>TOTAL (${esc(sale.paymentMethod)})</span><span>${rp(sale.total)}</span></div>
      ${sale.paymentMethod === 'Tunai' ? `<div class="rcpt-row"><span>Bayar</span><span>${rp(sale.paidAmount)}</span></div><div class="rcpt-row"><span>Kembali</span><span>${rp(sale.changeAmount)}</span></div>` : ''}
      ${cust ? `<div class="rcpt-center" style="margin-top:4px">Loyalty: ${num(cust.stamps)}/${esc(getSetting('loyaltyTarget','8'))} stempel</div>` : ''}
      ${mapsUrl ? `<div class="rcpt-center" style="margin-top:4px;font-size:10px">Ulas kami di Google Maps ⭐<br>${esc(mapsUrl)}</div>` : ''}
      <div class="rcpt-hr"></div>
      <div class="rcpt-center">${esc(getSetting('receiptFooter', 'Terima kasih telah berkunjung!'))}</div>
    `;
    document.body.classList.add('print-receipt');
    window.print();
    setTimeout(() => document.body.classList.remove('print-receipt'), 500);
  }

  // ================= 3. PERENCANAAN & RAB =================
  function renderPlanning(root) {
    const tab = ui.subTab.planning || 'rab';
    const budget = num(getSetting('capitalBudget', '0'));
    const allMoney = db.Planning.filter(p => (p.type === 'RAB' || p.type === 'Belanja') && p.status !== 'Batal');
    const cancelledMoney = db.Planning.filter(p => (p.type === 'RAB' || p.type === 'Belanja') && p.status === 'Batal').length;
    const estSum = allMoney.reduce((a, p) => a + num(p.qty) * num(p.estPrice), 0);
    const actSum = allMoney.reduce((a, p) => a + num(p.qty) * num(p.actPrice || p.estPrice), 0);
    const paidSum = allMoney.filter(p => ['Lunas','Selesai'].includes(p.status)).reduce((a, p) => a + num(p.qty) * num(p.actPrice || p.estPrice), 0);
    const remCash = budget - actSum;

    const filtered = tab === 'roadmap'
      ? db.Planning.filter(p => p.type === 'Roadmap')
      : db.Planning.filter(p => p.type === 'RAB' || p.type === 'Belanja');

    root.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-label">Plafon Modal Awal</div><div class="kpi-value">${rp(budget)}</div><div class="kpi-sub"><button class="link-btn" onclick="JB.go('settings')">Ubah di Pengaturan</button></div></div>
        <div class="kpi-card accent"><div class="kpi-label">Total RAB & Belanja</div><div class="kpi-value">${rp(actSum)}</div><div class="kpi-sub">Estimasi awal: ${rp(estSum)}</div></div>
        <div class="kpi-card ok"><div class="kpi-label">Sudah Lunas / Selesai</div><div class="kpi-value">${rp(paidSum)}</div><div class="kpi-sub">Sisa tagihan: ${rp(actSum - paidSum)}</div></div>
        <div class="kpi-card steel"><div class="kpi-label">Sisa Cadangan Kas</div><div class="kpi-value ${remCash < 0 ? 'text-danger' : 'text-ok'}">${rp(remCash)}</div><div class="kpi-sub">${budget > 0 ? (remCash >= 0 ? 'Aman' : 'Melebihi plafon!') : 'Isi plafon modal'}</div></div>
      </div>

      <div class="tabs">
        <button class="tab-btn ${tab === 'rab' ? 'active' : ''}" onclick="JB.subTab('planning','rab')">RAB Renovasi & Belanja</button>
        <button class="tab-btn ${tab === 'roadmap' ? 'active' : ''}" onclick="JB.subTab('planning','roadmap')">Roadmap & To-Do</button>
      </div>

      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <h3 class="card-title">${tab === 'roadmap' ? 'Checklist Roadmap & Tugas' : 'Daftar RAB Renovasi & Belanja Pra-Buka'}</h3>
          </div>
          <div class="toolbar-group">
            <button class="btn btn-secondary btn-sm" onclick="JB.exportPlanning()">Export CSV</button>
            <button class="btn btn-primary btn-sm" onclick="JB.openPlanModal('${tab === 'roadmap' ? 'Roadmap' : 'RAB'}')">+ Tambah ${tab === 'roadmap' ? 'Tugas' : 'Item RAB'}</button>
          </div>
        </div>
        ${filtered.length === 0 ? `<div class="empty-state"><div class="empty-ico">🗂️</div><strong>Belum ada data ${tab === 'roadmap' ? 'roadmap' : 'RAB / belanja'}</strong><p>Input manual sesuai penawaran kontraktor dan kebutuhan belanja Anda.</p><button class="btn btn-primary btn-sm" onclick="JB.openPlanModal('${tab === 'roadmap' ? 'Roadmap' : 'RAB'}')">+ Tambah Sekarang</button></div>`
        : tab === 'roadmap'
          ? `<div class="table-wrap"><table>
              <thead><tr><th>Tugas / Milestone</th><th>Kategori</th><th>PIC</th><th>Deadline</th><th>Status</th><th class="actions">Aksi</th></tr></thead>
              <tbody>${filtered.map(p => `<tr>
                <td><b>${esc(p.name)}</b>${p.notes ? `<br><small class="text-muted">${esc(p.notes)}</small>` : ''}</td>
                <td>${esc(p.category || '-')}</td>
                <td>${esc(p.pic || '-')}</td>
                <td>${formatDateID(p.dueDate)}</td>
                <td>${statusBadge(p.status)}</td>
                <td class="actions">
                  <button class="btn btn-secondary btn-sm" onclick="JB.openPlanModal('Roadmap','${esc(p.id)}')">Edit</button>
                  <button class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Planning','${esc(p.id)}')">Hapus</button>
                </td>
              </tr>`).join('')}</tbody></table></div>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Item</th><th>Tipe / Kategori</th><th class="num">Qty</th><th class="num">Estimasi</th><th class="num">Aktual</th><th class="num">Selisih</th><th>Status</th><th class="actions">Aksi</th></tr></thead>
              <tbody>${filtered.map(p => {
                const estT = num(p.qty) * num(p.estPrice);
                const actT = num(p.qty) * num(p.actPrice || p.estPrice);
                const diff = actT - estT;
                return `<tr>
                  <td><b>${esc(p.name)}</b>${p.notes ? `<br><small class="text-muted">${esc(p.notes)}</small>` : ''}</td>
                  <td><span class="badge badge-neutral">${esc(p.type)}</span> ${esc(p.category || '')}</td>
                  <td class="num">${num(p.qty)}</td>
                  <td class="num">${rp(estT)}</td>
                  <td class="num"><b>${rp(actT)}</b></td>
                  <td class="num ${diff < 0 ? 'text-ok' : diff > 0 ? 'text-danger' : ''}">${diff === 0 ? '-' : (diff > 0 ? '+' : '') + rp(diff)}</td>
                  <td>${statusBadge(p.status)}</td>
                  <td class="actions">
                    <button class="btn btn-secondary btn-sm" onclick="JB.openPlanModal('${esc(p.type)}','${esc(p.id)}')">Edit</button>
                    <button class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Planning','${esc(p.id)}')">Hapus</button>
                  </td>
                </tr>`;
              }).join('')}
              <tr class="row-total"><td colspan="3">TOTAL${cancelledMoney > 0 ? ` <small class="text-muted">(kecuali ${cancelledMoney} batal)</small>` : ''}</td><td class="num">${rp(estSum)}</td><td class="num">${rp(actSum)}</td><td class="num">${rp(actSum - estSum)}</td><td colspan="2"></td></tr>
              </tbody></table></div>`}
      </div>
    `;
  }
  function statusBadge(st) {
    if (['Lunas','Selesai','Terpasang','Baik'].includes(st)) return `<span class="badge badge-ok">${esc(st)}</span>`;
    if (['DP Dibayar','Proses','Nego','Dikerjakan'].includes(st)) return `<span class="badge badge-warn">${esc(st)}</span>`;
    if (['Batal','Rusak'].includes(st)) return `<span class="badge badge-danger">${esc(st)}</span>`;
    return `<span class="badge badge-neutral">${esc(st || 'Belum Mulai')}</span>`;
  }
  function openPlanModal(defaultType, id = null) {
    const p = id ? db.Planning.find(x => x.id === id) : { type: defaultType, category: '', name: '', qty: 1, estPrice: 0, actPrice: 0, status: 'Belum Mulai', dueDate: '', pic: '', notes: '' };
    const isRoad = p.type === 'Roadmap';
    openModal(id ? 'Edit Perencanaan' : `Tambah ${isRoad ? 'Tugas Roadmap' : 'Item RAB / Belanja'}`, `
      <div class="form-grid">
        <div>
          <label class="field-label">Tipe</label>
          <select id="plType">
            <option value="RAB" ${p.type === 'RAB' ? 'selected' : ''}>RAB Renovasi</option>
            <option value="Belanja" ${p.type === 'Belanja' ? 'selected' : ''}>Belanja Barang/Alat</option>
            <option value="Roadmap" ${p.type === 'Roadmap' ? 'selected' : ''}>Roadmap / To-Do</option>
          </select>
        </div>
        <div>
          <label class="field-label">Kategori</label>
          <input id="plCat" value="${esc(p.category)}" placeholder="mis. Sipil / Listrik / Legalitas" />
        </div>
        <div class="span-2">
          <label class="field-label">Nama Item / Tugas *</label>
          <input id="plName" value="${esc(p.name)}" placeholder="Tulis nama item atau tugas" />
        </div>
        <div>
          <label class="field-label">Qty (utk RAB/Belanja)</label>
          <input id="plQty" type="number" step="0.01" value="${num(p.qty || 1)}" />
        </div>
        <div>
          <label class="field-label">Status</label>
          <select id="plStatus">
            ${['Belum Mulai','Klarifikasi','Nego','DP Dibayar','Proses','Lunas','Selesai','Batal'].map(s => `<option ${p.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="field-label">Harga Estimasi / Satuan (Rp)</label>
          <input id="plEst" type="number" value="${num(p.estPrice)}" />
        </div>
        <div>
          <label class="field-label">Harga Aktual / Nego (Rp)</label>
          <input id="plAct" type="number" value="${num(p.actPrice)}" placeholder="0 = ikut estimasi" />
        </div>
        <div>
          <label class="field-label">Deadline</label>
          <input id="plDue" type="date" value="${esc(p.dueDate)}" />
        </div>
        <div>
          <label class="field-label">PIC</label>
          <input id="plPic" value="${esc(p.pic)}" placeholder="Nama penanggung jawab" />
        </div>
        <div class="span-2">
          <label class="field-label">Catatan / Vendor</label>
          <textarea id="plNotes">${esc(p.notes)}</textarea>
        </div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#plName').value.trim();
        if (!name) { toast('Nama item wajib diisi.', 'err'); return; }
        await upsertRecord('Planning', {
          id: id || uid('pln'), type: $('#plType').value, category: $('#plCat').value.trim(),
          name, qty: Math.max(0.01, num($('#plQty').value) || 1), estPrice: nonNeg($('#plEst').value),
          actPrice: nonNeg($('#plAct').value), status: $('#plStatus').value,
          dueDate: $('#plDue').value, pic: $('#plPic').value.trim(), notes: $('#plNotes').value.trim()
        });
        closeModal(); renderPlanning($('#viewContainer')); toast('Tersimpan!', 'ok');
      }}
    ]);
  }

  // ================= 4. PEMBELIAN & OPEX =================
  function renderExpenses(root) {
    const monthList = db.Expenses.filter(e => String(e.date).startsWith(ui.month)).slice().reverse();
    const q = (ui.expSearch || '').trim().toLowerCase();
    const list = q
      ? monthList.filter(e => `${e.category} ${e.description} ${e.vendor} ${e.notes}`.toLowerCase().includes(q))
      : monthList;
    const sum = list.reduce((a, e) => a + num(e.amount), 0);
    root.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <input type="month" value="${ui.month}" onchange="JB.setMonth(this.value)" />
            <input id="expSearch" type="search" placeholder="Cari keterangan / vendor..." value="${esc(ui.expSearch)}" />
            <span class="badge badge-navy">Total ${monthLabel(ui.month)}: ${rp(sum)}</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-secondary btn-sm" onclick="JB.exportExpenses()">Export CSV</button>
            <button type="button" class="btn btn-primary btn-sm" onclick="JB.openExpenseModal()">+ Catat Pembelian / Biaya</button>
          </div>
        </div>
        ${list.length === 0 ? `<div class="empty-state"><div class="empty-ico">🧾</div><strong>${q ? 'Tidak ada hasil pencarian' : `Belum ada pengeluaran di ${monthLabel(ui.month)}`}</strong><p>Catat listrik, air, WiFi, laundry, gaji, atau restok produk retail (stok otomatis bertambah!).</p><button type="button" class="btn btn-primary btn-sm" onclick="JB.openExpenseModal()">+ Catat Sekarang</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Tanggal</th><th>Kategori</th><th>Keterangan</th><th>Vendor</th><th>Bayar</th><th class="num">Nominal</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${list.map(e => `<tr>
              <td>${formatDateID(e.date)}</td>
              <td><span class="badge badge-neutral">${esc(e.category)}</span></td>
              <td><b>${esc(e.description)}</b>${num(e.qty) > 0 ? ` <small class="text-muted">(+${num(e.qty)} stok)</small>` : ''}</td>
              <td>${esc(e.vendor || '-')}</td>
              <td>${esc(e.paymentMethod || '-')}</td>
              <td class="num"><b>${rp(e.amount)}</b></td>
              <td class="actions">
                <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openExpenseModal('${esc(e.id)}')">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delExpense('${esc(e.id)}')">Hapus</button>
              </td>
            </tr>`).join('')}
            <tr class="row-total"><td colspan="5">TOTAL PENGELUARAN</td><td class="num">${rp(sum)}</td><td></td></tr>
            </tbody></table></div>`}
      </div>
    `;
    const sInp = $('#expSearch');
    if (sInp) {
      sInp.addEventListener('input', e => {
        ui.expSearch = e.target.value;
        const caret = e.target.selectionStart;
        renderExpenses(root);
        const inp = $('#expSearch');
        if (inp) { inp.focus(); inp.setSelectionRange(caret, caret); }
      });
    }
  }
  function delExpense(id) {
    const e = db.Expenses.find(x => x.id === id);
    if (!e) return;
    const isRestock = e.inventoryId && num(e.qty) > 0;
    const inv = isRestock ? db.Inventory.find(x => x.id === e.inventoryId) : null;
    const msg = inv
      ? `Hapus "${e.description}"? Stok "${inv.name}" akan dikurangi kembali sebanyak ${num(e.qty)} ${inv.unit || 'pcs'}.`
      : `Yakin ingin menghapus pengeluaran "${e.description}"?`;
    confirmDialog('Hapus Pengeluaran', msg, async () => {
      let invUpdated = null;
      if (inv) {
        inv.stock = Math.max(0, num(inv.stock) - num(e.qty));
        invUpdated = inv;
      }
      db.Expenses = db.Expenses.filter(x => x.id !== id);
      saveLocalDB();
      if (cfg.gasUrl) {
        const payload = { action: 'deleteExpenseBundle', expenseId: id, inventory: invUpdated };
        try {
          const out = await gasCall(payload);
          if (!out?.ok) throw new Error(out?.error || 'Gagal hapus');
          setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
        } catch (err) {
          if (isNetworkOrRetryableError(err)) enqueueAction(payload);
          setSyncPill('error', 'Hapus Lokal');
          toast(`Terhapus lokal (GAS: ${err.message})`, 'err');
        }
      }
      renderExpenses($('#viewContainer'));
      toast(invUpdated ? 'Pengeluaran dihapus & stok dikembalikan.' : 'Pengeluaran dihapus.', 'ok');
    });
  }
  function openExpenseModal(id = null) {
    const e = id ? db.Expenses.find(x => x.id === id) : { date: todayStr(), type: 'OpEx', category: 'Listrik PLN', description: '', inventoryId: '', qty: 0, amount: 0, paymentMethod: 'Tunai', vendor: '', notes: '' };
    openModal(id ? 'Edit Pengeluaran' : 'Catat Pembelian / Pengeluaran', `
      <div class="form-grid">
        <div><label class="field-label">Tanggal</label><input id="exDate" type="date" value="${esc(e.date)}" /></div>
        <div>
          <label class="field-label">Kategori</label>
          <select id="exCat">${EXPENSE_CATEGORIES.map(c => `<option ${e.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
        </div>
        <div class="span-2"><label class="field-label">Keterangan *</label><input id="exDesc" value="${esc(e.description)}" placeholder="mis. Token PLN 3.500 VA / Restok Pomade" /></div>
        <div><label class="field-label">Total Nominal (Rp) *</label><input id="exAmt" type="number" min="0" value="${num(e.amount)}" /></div>
        <div>
          <label class="field-label">Metode Bayar</label>
          <select id="exPay">${['Tunai','Transfer','QRIS'].map(m => `<option ${e.paymentMethod === m ? 'selected' : ''}>${m}</option>`).join('')}</select>
        </div>
        <div>
          <label class="field-label">Tautkan Restok Inventaris (opsional)</label>
          <select id="exInv">
            <option value="">-- Tidak ada --</option>
            ${db.Inventory.map(i => `<option value="${esc(i.id)}" ${e.inventoryId === i.id ? 'selected' : ''}>${esc(i.name)} (Stok: ${num(i.stock)})</option>`).join('')}
          </select>
        </div>
        <div><label class="field-label">Qty Restok (jika dipilih)</label><input id="exQty" type="number" min="0" value="${num(e.qty)}" /></div>
        <div><label class="field-label">Vendor / Toko</label><input id="exVendor" value="${esc(e.vendor)}" /></div>
        <div><label class="field-label">Catatan</label><input id="exNotes" value="${esc(e.notes)}" /></div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const desc = $('#exDesc').value.trim();
        const amt = nonNeg($('#exAmt').value);
        if (!desc || amt <= 0) { toast('Keterangan & nominal (>0) wajib diisi.', 'err'); return; }
        const invId = $('#exInv').value;
        const qty = nonNeg($('#exQty').value);
        const item = {
          id: id || uid('exp'), date: $('#exDate').value || todayStr(),
          type: invId ? 'Pembelian' : 'OpEx', category: $('#exCat').value,
          description: desc, inventoryId: invId, qty: invId ? qty : 0, amount: amt,
          paymentMethod: $('#exPay').value, vendor: $('#exVendor').value.trim(),
          notes: $('#exNotes').value.trim(), createdBy: (id && e.createdBy) ? e.createdBy : session.user.id
        };
        let invUpdated = null;
        if (!id && invId && qty > 0) {
          const inv = db.Inventory.find(x => x.id === invId);
          if (inv) {
            inv.stock = num(inv.stock) + qty;
            inv.costPrice = Math.round(amt / qty);
            invUpdated = inv;
          }
        }
        const idx = db.Expenses.findIndex(x => x.id === item.id);
        if (idx >= 0) db.Expenses[idx] = item; else db.Expenses.push(item);
        saveLocalDB();
        let expGasOk = true;
        if (cfg.gasUrl) {
          const payload = { action: 'saveExpenseBundle', expense: item, inventory: invUpdated };
          try {
            setSyncPill('syncing', 'Menyimpan...');
            const out = await gasCall(payload);
            if (!out?.ok) throw new Error(out?.error || 'Gagal menyimpan pengeluaran');
            setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
          } catch (err) {
            expGasOk = false;
            if (isNetworkOrRetryableError(err)) enqueueAction(payload);
            setSyncPill('error', 'Tersimpan Lokal');
            toast(`Tersimpan lokal (GAS: ${err.message})`, 'err');
          }
        }
        closeModal(); renderExpenses($('#viewContainer'));
        if (expGasOk) {
          toast(invUpdated ? 'Pengeluaran disimpan & stok otomatis bertambah!' : 'Pengeluaran tersimpan!', 'ok');
        }
      }}
    ]);
  }

  // ================= 5. INVENTARIS & ASET =================
  function renderInventory(root) {
    const tab = ui.subTab.inventory || 'stock';
    root.innerHTML = `
      <div class="tabs">
        <button type="button" class="tab-btn ${tab === 'stock' ? 'active' : ''}" onclick="JB.subTab('inventory','stock')">Stok Retail & Habis Pakai (${db.Inventory.length})</button>
        <button type="button" class="tab-btn ${tab === 'assets' ? 'active' : ''}" onclick="JB.subTab('inventory','assets')">Inventaris Aset Tetap (${db.Assets.length})</button>
      </div>
      ${tab === 'stock' ? renderStockTab() : renderAssetsTab()}
    `;
    const sInp = $('#invSearch');
    if (sInp) {
      sInp.addEventListener('input', e => {
        ui.invSearch = e.target.value;
        const caret = e.target.selectionStart;
        renderInventory(root);
        const inp = $('#invSearch');
        if (inp) { inp.focus(); inp.setSelectionRange(caret, caret); }
      });
    }
  }
  function renderStockTab() {
    const q = (ui.invSearch || '').trim().toLowerCase();
    const list = q
      ? db.Inventory.filter(i => `${i.sku} ${i.name} ${i.type}`.toLowerCase().includes(q))
      : db.Inventory;
    const totalVal = db.Inventory.filter(i => String(i.active) !== 'false').reduce((a, i) => a + num(i.stock) * num(i.costPrice), 0);
    return `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <input id="invSearch" type="search" placeholder="Cari SKU / nama barang..." value="${esc(ui.invSearch)}" />
            <span class="badge badge-navy">Nilai Stok Aktif (HPP): ${rp(totalVal)}</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-secondary btn-sm" onclick="JB.exportInventory()">Export CSV</button>
            <button type="button" class="btn btn-primary btn-sm" onclick="JB.openStockModal()">+ Tambah Barang / Stok</button>
          </div>
        </div>
        ${list.length === 0 ? `<div class="empty-state"><div class="empty-ico">📦</div><strong>${q ? 'Barang tidak ditemukan' : 'Belum ada daftar stok barang'}</strong><p>Produk bertipe <b>Retail</b> otomatis muncul di Kasir POS & stoknya terpotong otomatis saat terjual.</p><button type="button" class="btn btn-primary btn-sm" onclick="JB.openStockModal()">+ Tambah Barang</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>SKU</th><th>Nama Barang</th><th>Tipe</th><th class="num">Stok</th><th class="num">HPP</th><th class="num">Harga Jual</th><th>Status</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${list.map(i => {
              const isActive = String(i.active) !== 'false';
              const low = isActive && num(i.stock) <= num(i.minStock);
              return `<tr style="${isActive ? '' : 'opacity:0.6'}">
                <td><code>${esc(i.sku || '-')}</code></td>
                <td><b>${esc(i.name)}</b></td>
                <td><span class="badge ${i.type === 'Retail' ? 'badge-steel' : 'badge-neutral'}">${esc(i.type)}</span></td>
                <td class="num"><b>${num(i.stock)}</b> ${esc(i.unit)}</td>
                <td class="num">${rp(i.costPrice)}</td>
                <td class="num">${i.type === 'Retail' ? rp(i.sellPrice) : '-'}</td>
                <td>${!isActive ? '<span class="badge badge-neutral">Nonaktif</span>' : (low ? '<span class="badge badge-danger">Menipis</span>' : '<span class="badge badge-ok">Aman</span>')}</td>
                <td class="actions">
                  <button type="button" class="btn btn-secondary btn-sm" onclick="JB.adjustStock('${esc(i.id)}',1)">+1</button>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="JB.adjustStock('${esc(i.id)}',-1)">−1</button>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openStockModal('${esc(i.id)}')">Edit</button>
                  <button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Inventory','${esc(i.id)}')">Hapus</button>
                </td>
              </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function renderAssetsTab() {
    const q = (ui.invSearch || '').trim().toLowerCase();
    const list = q
      ? db.Assets.filter(a => `${a.code} ${a.name} ${a.category} ${a.location} ${a.condition}`.toLowerCase().includes(q))
      : db.Assets;
    const totalAsset = db.Assets.reduce((a, x) => a + num(x.buyPrice), 0);
    return `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <input id="invSearch" type="search" placeholder="Cari kode / nama aset..." value="${esc(ui.invSearch)}" />
            <span class="badge badge-navy">Total Nilai Aset: ${rp(totalAsset)}</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-secondary btn-sm" onclick="JB.exportAssets()">Export CSV</button>
            <button type="button" class="btn btn-primary btn-sm" onclick="JB.openAssetModal()">+ Tambah Aset Tetap</button>
          </div>
        </div>
        ${list.length === 0 ? `<div class="empty-state"><div class="empty-ico">🪑</div><strong>${q ? 'Aset tidak ditemukan' : 'Belum ada daftar aset tetap'}</strong><p>Catat kursi barber, AC, mesin clipper, CCTV, tablet POS, beserta jadwal servis & garansi.</p><button type="button" class="btn btn-primary btn-sm" onclick="JB.openAssetModal()">+ Tambah Aset</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Kode</th><th>Nama Aset</th><th>Kategori / Lokasi</th><th>Tgl Beli</th><th class="num">Harga Beli</th><th>Kondisi</th><th>Servis Berikutnya</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${list.map(a => `<tr>
              <td><code>${esc(a.code || '-')}</code></td>
              <td><b>${esc(a.name)}</b></td>
              <td>${esc(a.category || '-')} / ${esc(a.location || '-')}</td>
              <td>${formatDateID(a.buyDate)}</td>
              <td class="num">${rp(a.buyPrice)}</td>
              <td>${statusBadge(a.condition)}</td>
              <td>${formatDateID(a.nextService)}</td>
              <td class="actions">
                <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openAssetModal('${esc(a.id)}')">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Assets','${esc(a.id)}')">Hapus</button>
              </td>
            </tr>`).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function openStockModal(id = null) {
    const i = id ? db.Inventory.find(x => x.id === id) : { sku: '', name: '', type: 'Retail', unit: 'pcs', stock: 0, minStock: 3, costPrice: 0, sellPrice: 0, active: 'true' };
    openModal(id ? 'Edit Barang / Stok' : 'Tambah Barang / Stok', `
      <div class="form-grid">
        <div><label class="field-label">SKU / Kode</label><input id="ivSku" value="${esc(i.sku)}" placeholder="mis. PMD-01" /></div>
        <div>
          <label class="field-label">Tipe Barang</label>
          <select id="ivType">
            <option value="Retail" ${i.type === 'Retail' ? 'selected' : ''}>Retail (Dijual di POS)</option>
            <option value="Habis Pakai" ${i.type === 'Habis Pakai' ? 'selected' : ''}>Habis Pakai (Consumables)</option>
          </select>
        </div>
        <div class="span-2"><label class="field-label">Nama Barang *</label><input id="ivName" value="${esc(i.name)}" placeholder="mis. Pomade Water Based / Shampo / Silet" /></div>
        <div><label class="field-label">Stok Saat Ini</label><input id="ivStock" type="number" value="${num(i.stock)}" /></div>
        <div><label class="field-label">Stok Minimum (Alert)</label><input id="ivMin" type="number" value="${num(i.minStock)}" /></div>
        <div><label class="field-label">Satuan</label><input id="ivUnit" value="${esc(i.unit || 'pcs')}" placeholder="pcs / botol / pack" /></div>
        <div><label class="field-label">HPP / Harga Beli (Rp)</label><input id="ivCost" type="number" value="${num(i.costPrice)}" /></div>
        <div><label class="field-label">Harga Jual Retail (Rp — kosongkan jika Habis Pakai)</label><input id="ivSell" type="number" min="0" value="${num(i.sellPrice)}" /></div>
        <div>
          <label class="field-label">Status Barang</label>
          <select id="ivActive">
            <option value="true" ${String(i.active) !== 'false' ? 'selected' : ''}>Aktif</option>
            <option value="false" ${String(i.active) === 'false' ? 'selected' : ''}>Nonaktif (Arsip)</option>
          </select>
        </div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#ivName').value.trim();
        if (!name) { toast('Nama barang wajib diisi.', 'err'); return; }
        await upsertRecord('Inventory', {
          id: id || uid('inv'), sku: $('#ivSku').value.trim(), name,
          type: $('#ivType').value, unit: $('#ivUnit').value.trim() || 'pcs',
          stock: nonNeg($('#ivStock').value), minStock: nonNeg($('#ivMin').value),
          costPrice: nonNeg($('#ivCost').value), sellPrice: nonNeg($('#ivSell').value),
          active: $('#ivActive').value
        });
        closeModal(); renderInventory($('#viewContainer')); toast('Barang tersimpan!', 'ok');
      }}
    ]);
  }
  function openAssetModal(id = null) {
    const a = id ? db.Assets.find(x => x.id === id) : { code: '', name: '', category: '', location: '', buyDate: todayStr(), buyPrice: 0, condition: 'Baik', nextService: '', notes: '' };
    openModal(id ? 'Edit Aset Tetap' : 'Tambah Aset Tetap', `
      <div class="form-grid">
        <div><label class="field-label">Kode Aset</label><input id="asCode" value="${esc(a.code)}" placeholder="mis. AST-01" /></div>
        <div><label class="field-label">Kondisi</label>
          <select id="asCond">${['Baik','Perlu Servis','Rusak'].map(c => `<option ${a.condition === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
        </div>
        <div class="span-2"><label class="field-label">Nama Aset *</label><input id="asName" value="${esc(a.name)}" placeholder="mis. Kursi Barber #1 / AC 1,5 PK" /></div>
        <div><label class="field-label">Kategori</label><input id="asCat" value="${esc(a.category)}" placeholder="Furnitur / Elektronik / Alat" /></div>
        <div><label class="field-label">Lokasi</label><input id="asLoc" value="${esc(a.location)}" placeholder="Area Potong / Kasir" /></div>
        <div><label class="field-label">Tanggal Beli</label><input id="asDate" type="date" value="${esc(a.buyDate)}" /></div>
        <div><label class="field-label">Harga Beli (Rp)</label><input id="asPrice" type="number" value="${num(a.buyPrice)}" /></div>
        <div><label class="field-label">Jadwal Servis / Garansi</label><input id="asSrv" type="date" value="${esc(a.nextService)}" /></div>
        <div><label class="field-label">Catatan / No. Seri</label><input id="asNotes" value="${esc(a.notes)}" /></div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#asName').value.trim();
        if (!name) { toast('Nama aset wajib diisi.', 'err'); return; }
        await upsertRecord('Assets', {
          id: id || uid('ast'), code: $('#asCode').value.trim(), name,
          category: $('#asCat').value.trim(), location: $('#asLoc').value.trim(),
          buyDate: $('#asDate').value, buyPrice: nonNeg($('#asPrice').value),
          condition: $('#asCond').value, nextService: $('#asSrv').value, notes: $('#asNotes').value.trim()
        });
        closeModal(); renderInventory($('#viewContainer')); toast('Aset tersimpan!', 'ok');
      }}
    ]);
  }

  // ================= 6. PELANGGAN & BOOKING =================
  function renderCustomers(root) {
    const tab = ui.subTab.customers || 'list';
    root.innerHTML = `
      <div class="tabs">
        <button type="button" class="tab-btn ${tab === 'list' ? 'active' : ''}" onclick="JB.subTab('customers','list')">Database & Loyalty (${db.Customers.length})</button>
        <button type="button" class="tab-btn ${tab === 'booking' ? 'active' : ''}" onclick="JB.subTab('customers','booking')">Jadwal Booking (${db.Bookings.length})</button>
      </div>
      ${tab === 'list' ? renderCustomerListTab() : renderBookingTab()}
    `;
    const cInp = $('#custSearch');
    if (cInp) {
      cInp.addEventListener('input', e => {
        ui.custSearch = e.target.value;
        const caret = e.target.selectionStart;
        renderCustomers(root);
        const inp = $('#custSearch');
        if (inp) { inp.focus(); inp.setSelectionRange(caret, caret); }
      });
    }
  }
  function renderCustomerListTab() {
    const lt = Math.max(1, num(getSetting('loyaltyTarget', '8')));
    const q = (ui.custSearch || '').trim().toLowerCase();
    const cf = ui.custFilter || 'all';
    const readyCount = db.Customers.filter(c => num(c.stamps) >= lt).length;
    const idleCount = db.Customers.filter(c => c.lastVisit && daysSince(c.lastVisit) > 30).length;
    let list = db.Customers.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'id'));
    if (cf === 'ready') list = list.filter(c => num(c.stamps) >= lt);
    else if (cf === 'idle') list = list.filter(c => c.lastVisit && daysSince(c.lastVisit) > 30);
    if (q) list = list.filter(c => `${c.name} ${c.phone} ${c.notes}`.toLowerCase().includes(q));

    return `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <input id="custSearch" type="search" placeholder="Cari nama / WA / catatan..." value="${esc(ui.custSearch)}" />
            <button type="button" class="btn btn-sm ${cf === 'all' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.setCustFilter('all')">Semua (${db.Customers.length})</button>
            <button type="button" class="btn btn-sm ${cf === 'ready' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.setCustFilter('ready')">🎁 Siap Gratis (${readyCount})</button>
            <button type="button" class="btn btn-sm ${cf === 'idle' ? 'btn-primary' : 'btn-secondary'}" onclick="JB.setCustFilter('idle')">Pasif &gt;30hr (${idleCount})</button>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onclick="JB.openCustomerModal(false)">+ Tambah Pelanggan</button>
        </div>
        ${list.length === 0 ? `<div class="empty-state"><div class="empty-ico">👥</div><strong>${q || cf !== 'all' ? 'Tidak ada pelanggan sesuai filter' : 'Belum ada data pelanggan'}</strong><p>Simpan nama & No. WA pelanggan agar stempel loyalty otomatis terhitung (${lt}× cukur gratis 1×).</p><button type="button" class="btn btn-primary btn-sm" onclick="JB.openCustomerModal(false)">+ Tambah Pelanggan</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Pelanggan</th><th>No. WA</th><th>Stempel Loyalty</th><th class="num">Kunjungan</th><th class="num">Total Belanja</th><th>Terakhir</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${list.map(c => {
              const ready = num(c.stamps) >= lt;
              const idle = c.lastVisit && daysSince(c.lastVisit) > 30;
              return `<tr>
                <td><b>${esc(c.name)}</b> ${ready ? '<span class="badge badge-ok">Siap Gratis</span>' : ''} ${idle ? '<span class="badge badge-warn">Pasif</span>' : ''}${c.notes ? `<br><small class="text-muted">${esc(c.notes)}</small>` : ''}</td>
                <td>${esc(c.phone || '-')}</td>
                <td>
                  <div class="stamps-row">${Array.from({ length: lt }, (_, i) => `<span class="stamp-dot ${i < num(c.stamps) ? 'on' : ''}"></span>`).join('')}</div>
                  <small class="text-muted" style="margin-left:4px">${num(c.stamps)}/${lt}</small>
                </td>
                <td class="num">${num(c.visits)}</td>
                <td class="num">${rp(c.totalSpent)}</td>
                <td>${formatDateID(c.lastVisit)}</td>
                <td class="actions">
                  <button type="button" class="btn btn-ok btn-sm" onclick="JB.waRemind('${esc(c.id)}')">WA</button>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openCustomerModal(false,'${esc(c.id)}')">Edit</button>
                  ${isOwner() ? `<button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Customers','${esc(c.id)}')">Hapus</button>` : ''}
                </td>
              </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function renderBookingTab() {
    const list = db.Bookings.slice().sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    return `
      <div class="card">
        <div class="toolbar">
          <span class="badge badge-steel">Antrean & Reservasi WhatsApp</span>
          <button class="btn btn-primary btn-sm" onclick="JB.openBookingModal()">+ Tambah Booking</button>
        </div>
        ${list.length === 0 ? `<div class="empty-state"><div class="empty-ico">📅</div><strong>Belum ada jadwal booking</strong><p>Catat reservasi dari WhatsApp lalu tekan <b>→ POS</b> saat pelanggan datang.</p><button class="btn btn-primary btn-sm" onclick="JB.openBookingModal()">+ Tambah Booking</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Tanggal & Jam</th><th>Pelanggan</th><th>Layanan</th><th>Capster</th><th>Status</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${list.map(b => {
              const cap = db.Staff.find(s => s.id === b.capsterId);
              return `<tr>
                <td><b>${formatDateID(b.date)}</b><br><small>${esc(b.time)} WIB</small></td>
                <td><b>${esc(b.customerName)}</b><br><small class="text-muted">${esc(b.phone || '-')}</small></td>
                <td>${esc(b.serviceNames || '-')}</td>
                <td>${esc(cap ? cap.name : '-')}</td>
                <td>${statusBadge(b.status)}</td>
                <td class="actions">
                  ${b.status !== 'Selesai' && b.status !== 'Batal' ? `<button class="btn btn-primary btn-sm" onclick="JB.bookingToPOS('${esc(b.id)}')">→ POS</button>` : ''}
                  <button class="btn btn-ok btn-sm" onclick="JB.waBooking('${esc(b.id)}')">WA</button>
                  <button class="btn btn-secondary btn-sm" onclick="JB.openBookingModal('${esc(b.id)}')">Edit</button>
                  <button class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Bookings','${esc(b.id)}')">Hapus</button>
                </td>
              </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function openCustomerModal(fromPOS = false, id = null) {
    const c = id ? db.Customers.find(x => x.id === id) : { name: '', phone: '', stamps: 0, visits: 0, totalSpent: 0, lastVisit: '', notes: '' };
    openModal(id ? 'Edit Pelanggan' : 'Tambah Pelanggan', `
      <div class="form-grid">
        <div class="span-2"><label class="field-label">Nama Lengkap *</label><input id="cuName" value="${esc(c.name)}" /></div>
        <div><label class="field-label">No. WhatsApp</label><input id="cuPhone" value="${esc(c.phone)}" placeholder="0812xxxxxxxx" /></div>
        <div><label class="field-label">Stempel Loyalty</label><input id="cuStamps" type="number" min="0" value="${num(c.stamps)}" /></div>
        <div class="span-2"><label class="field-label">Catatan Gaya Rambut Favorit</label><input id="cuNotes" value="${esc(c.notes)}" placeholder="mis. Mid fade, atas gunting tipis" /></div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#cuName').value.trim();
        if (!name) { toast('Nama pelanggan wajib diisi.', 'err'); return; }
        const saved = await upsertRecord('Customers', {
          id: id || uid('cst'), name, phone: $('#cuPhone').value.trim(),
          stamps: nonNeg($('#cuStamps').value), visits: nonNeg(c.visits),
          totalSpent: nonNeg(c.totalSpent), lastVisit: c.lastVisit || '', notes: $('#cuNotes').value.trim()
        });
        closeModal();
        if (fromPOS) { ui.posCustomerId = saved.id; renderPOS($('#viewContainer')); }
        else renderCustomers($('#viewContainer'));
        toast('Pelanggan tersimpan!', 'ok');
      }}
    ]);
  }
  function openBookingModal(id = null) {
    const b = id ? db.Bookings.find(x => x.id === id) : { date: todayStr(), time: '16:00', customerId: '', customerName: '', phone: '', serviceIds: '', serviceNames: '', capsterId: '', status: 'Menunggu', notes: '' };
    const sortedCusts = db.Customers.slice().sort((a, b2) => String(a.name).localeCompare(String(b2.name), 'id'));
    const svcOptions = db.Services.filter(s => String(s.active) !== 'false' || s.id === b.serviceIds);
    const staffOptions = db.Staff.filter(s => String(s.active) !== 'false' || s.id === b.capsterId);
    openModal(id ? 'Edit Booking' : 'Tambah Booking', `
      <div class="form-grid">
        <div class="span-2">
          <label class="field-label">Pilih dari Pelanggan Terdaftar (opsional)</label>
          <select id="bkCustPick">
            <option value="">-- Input manual / Pelanggan baru --</option>
            ${sortedCusts.map(c => `<option value="${esc(c.id)}" ${b.customerId === c.id ? 'selected' : ''}>${esc(c.name)}${c.phone ? ' (' + esc(c.phone) + ')' : ''}</option>`).join('')}
          </select>
        </div>
        <div><label class="field-label">Tanggal</label><input id="bkDate" type="date" value="${esc(b.date)}" /></div>
        <div><label class="field-label">Jam</label><input id="bkTime" type="time" value="${esc(b.time)}" /></div>
        <div><label class="field-label">Nama Pelanggan *</label><input id="bkName" value="${esc(b.customerName)}" /></div>
        <div><label class="field-label">No. WA</label><input id="bkPhone" value="${esc(b.phone)}" placeholder="0812..." /></div>
        <div>
          <label class="field-label">Layanan</label>
          <select id="bkSvc">
            <option value="">-- Bebas / Tulis manual --</option>
            ${svcOptions.map(s => `<option value="${esc(s.id)}" ${b.serviceIds === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="field-label">Layanan Manual (jika bebas)</label>
          <input id="bkSvcManual" value="${b.serviceIds ? '' : esc(b.serviceNames)}" placeholder="mis. Potong + Cuci" />
        </div>
        <div>
          <label class="field-label">Capster</label>
          <select id="bkCap">
            <option value="">-- Siapa saja --</option>
            ${staffOptions.map(s => `<option value="${esc(s.id)}" ${b.capsterId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
          </select>
        </div>
        <div><label class="field-label">Status</label>
          <select id="bkStatus">${['Menunggu','Dikerjakan','Selesai','Batal'].map(s => `<option ${b.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
        </div>
        <div class="span-2"><label class="field-label">Catatan</label><input id="bkNotes" value="${esc(b.notes)}" /></div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#bkName').value.trim();
        if (!name) { toast('Nama pelanggan wajib diisi.', 'err'); return; }
        const svcId = $('#bkSvc').value;
        const svc = db.Services.find(s => s.id === svcId);
        const manualName = $('#bkSvcManual').value.trim();
        await upsertRecord('Bookings', {
          id: id || uid('bkg'), date: $('#bkDate').value, time: $('#bkTime').value,
          customerId: $('#bkCustPick').value || '', customerName: name, phone: $('#bkPhone').value.trim(),
          serviceIds: svcId, serviceNames: svc ? svc.name : manualName,
          capsterId: $('#bkCap').value, status: $('#bkStatus').value, notes: $('#bkNotes').value.trim()
        });
        closeModal(); renderCustomers($('#viewContainer')); toast('Booking tersimpan!', 'ok');
      }}
    ]);
    $('#bkCustPick')?.addEventListener('change', e => {
      const cust = db.Customers.find(c => c.id === e.target.value);
      if (cust) {
        $('#bkName').value = cust.name;
        if (cust.phone) $('#bkPhone').value = cust.phone;
      }
    });
  }
  function bookingToPOS(id) {
    const b = db.Bookings.find(x => x.id === id);
    if (!b) return;
    ui.posCart = [];
    ui.posDiscount = 0;
    ui.posRedeemLoyalty = false;
    ui.posPaid = '';
    if (b.serviceIds) {
      const svc = db.Services.find(s => s.id === b.serviceIds);
      if (svc) ui.posCart.push({ id: svc.id, kind: 'service', name: svc.name, price: getServicePrice(svc), cost: num(svc.varCost), qty: 1 });
    }
    const matchedCust = b.customerId
      ? db.Customers.find(c => c.id === b.customerId)
      : (b.phone ? db.Customers.find(c => cleanPhone(c.phone) && cleanPhone(c.phone) === cleanPhone(b.phone)) : null);
    ui.posCustomerId = matchedCust ? matchedCust.id : '';
    if (b.capsterId) ui.posCapsterId = b.capsterId;
    ui.posBookingId = b.id;
    navigate('pos');
    toast(`Booking ${b.customerName} dimuat ke Kasir POS`, 'ok');
  }

  // ================= 7. SDM, ABSENSI & GAJI =================
  function renderStaff(root) {
    if (!isOwner()) {
      const payroll = calcStaffPayroll(ui.month).filter(p => !session.user.capsterId || p.id === session.user.capsterId);
      root.innerHTML = `
        <div class="card">
          <div class="toolbar"><input type="month" value="${ui.month}" onchange="JB.setMonth(this.value)" /><span class="badge badge-navy">${monthLabel(ui.month)}</span></div>
          ${payroll.length === 0 ? `<div class="empty-state"><p>Data capster Anda belum ditautkan oleh Owner.</p></div>`
          : payroll.map(p => {
            const pct = num(p.targetHeads) > 0 ? Math.min(100, Math.round((p.heads / num(p.targetHeads)) * 100)) : 0;
            return `<div class="kpi-card" style="margin-bottom:12px">
              <div class="kpi-label">${esc(p.name)} • ${esc(p.level)}</div>
              <div class="kpi-value">${p.heads} <span style="font-size:15px;color:var(--muted)">/ ${num(p.targetHeads)} kepala</span></div>
              <div class="progress-bar ${p.heads >= num(p.targetHeads) ? 'ok' : ''}" style="margin:8px 0"><span style="width:${pct}%"></span></div>
              <div class="kpi-sub">${p.excess > 0 ? `Selamat! +${p.excess} kepala di atas target` : `${Math.max(0, num(p.targetHeads) - p.heads)} kepala lagi menuju bonus`}</div>
            </div>`;
          }).join('')}
        </div>`;
      return;
    }

    const tab = ui.subTab.staff || 'roster';
    root.innerHTML = `
      <div class="tabs">
        <button class="tab-btn ${tab === 'roster' ? 'active' : ''}" onclick="JB.subTab('staff','roster')">Data Capster (${db.Staff.length})</button>
        <button class="tab-btn ${tab === 'att' ? 'active' : ''}" onclick="JB.subTab('staff','att')">Absensi Harian</button>
        <button class="tab-btn ${tab === 'pay' ? 'active' : ''}" onclick="JB.subTab('staff','pay')">Gaji & Bonus Otomatis</button>
      </div>
      ${tab === 'roster' ? renderStaffRoster() : tab === 'att' ? renderAttendanceTab() : renderPayrollTab()}
    `;
  }
  function renderStaffRoster() {
    return `
      <div class="card">
        <div class="toolbar">
          <span class="badge badge-navy">Skema Gaji & Target Bonus per Orang</span>
          <button class="btn btn-primary btn-sm" onclick="JB.openStaffModal()">+ Tambah Capster</button>
        </div>
        ${db.Staff.length === 0 ? `<div class="empty-state"><div class="empty-ico">🪪</div><strong>Belum ada data capster</strong><p>Tambahkan Capster Senior & Junior beserta gaji pokok, target kepala & bonus per kepala.</p><button class="btn btn-primary btn-sm" onclick="JB.openStaffModal()">+ Tambah Capster</button></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Nama</th><th>Level</th><th class="num">Gaji Pokok</th><th class="num">Target Kepala/Bln</th><th class="num">Bonus/Kepala</th><th>No. WA</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${db.Staff.map(s => {
              const isAct = String(s.active) !== 'false';
              return `<tr style="${isAct ? '' : 'opacity:0.6'}">
              <td><b>${esc(s.name)}</b> ${isAct ? '' : '<span class="badge badge-neutral">Nonaktif</span>'}</td>
              <td><span class="badge ${s.level === 'Senior' ? 'badge-navy' : 'badge-steel'}">${esc(s.level)}</span></td>
              <td class="num">${rp(s.baseSalary)}</td>
              <td class="num">${num(s.targetHeads)}</td>
              <td class="num">${rp(s.bonusPerHead)}</td>
              <td>${esc(s.phone || '-')}</td>
              <td class="actions">
                <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openStaffModal('${esc(s.id)}')">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Staff','${esc(s.id)}')">Hapus</button>
              </td>
            </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function renderAttendanceTab() {
    const active = db.Staff.filter(s => String(s.active) !== 'false');
    const recMonth = db.Attendance.filter(a => String(a.date).startsWith(ui.month));
    return `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <label class="field-label" style="margin:0">Tanggal:</label>
            <input type="date" value="${ui.attDate}" onchange="JB.setAttDate(this.value)" />
            <label class="field-label" style="margin:0">Rekap:</label>
            <input type="month" value="${ui.month}" onchange="JB.setMonth(this.value)" />
          </div>
        </div>
        ${active.length === 0 ? `<div class="empty-state"><p>Tambahkan data capster terlebih dahulu.</p></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Capster</th><th>Status (${formatDateID(ui.attDate)})</th><th class="center">Hadir</th><th class="center">Libur</th><th class="center">Izin/Sakit</th></tr></thead>
            <tbody>${active.map(s => {
              const cur = db.Attendance.find(a => a.date === ui.attDate && a.capsterId === s.id);
              const myMonth = recMonth.filter(a => a.capsterId === s.id);
              const h = myMonth.filter(a => a.status === 'Hadir').length;
              const l = myMonth.filter(a => a.status === 'Libur').length;
              const iz = myMonth.filter(a => ['Izin','Sakit'].includes(a.status)).length;
              return `<tr>
                <td><b>${esc(s.name)}</b></td>
                <td>
                  <div class="toolbar-group">
                    ${['Hadir','Libur','Izin','Sakit'].map(st => `<button class="btn btn-sm ${cur && cur.status === st ? 'btn-primary' : 'btn-secondary'}" onclick="JB.markAtt('${esc(s.id)}','${st}')">${st}</button>`).join('')}
                  </div>
                </td>
                <td class="center"><b>${h}</b></td>
                <td class="center">${l}</td>
                <td class="center">${iz}</td>
              </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>
    `;
  }
  function renderPayrollTab() {
    const payroll = calcStaffPayroll(ui.month);
    const totalPay = payroll.reduce((a, p) => a + p.totalPay, 0);
    return `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <input type="month" value="${ui.month}" onchange="JB.setMonth(this.value)" />
            <span class="badge badge-navy">Total Gaji & Bonus: ${rp(totalPay)}</span>
          </div>
        </div>
        ${payroll.length === 0 ? `<div class="empty-state"><p>Belum ada capster terdaftar.</p></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Capster</th><th class="num">Kepala Aktual</th><th class="num">Target</th><th class="num">Kelebihan</th><th class="num">Gaji Pokok</th><th class="num">Bonus</th><th class="num">Total Terima</th><th class="actions">Slip</th></tr></thead>
            <tbody>${payroll.map(p => {
              const recorded = isPayrollRecorded(p.name, ui.month);
              return `<tr>
              <td><b>${esc(p.name)}</b> <span class="badge badge-neutral">${esc(p.level)}</span> ${recorded ? '<span class="badge badge-ok">Dicatat</span>' : ''}</td>
              <td class="num"><b>${p.heads}</b></td>
              <td class="num">${num(p.targetHeads)}</td>
              <td class="num text-ok">${p.excess > 0 ? '+' + p.excess : '0'}</td>
              <td class="num">${rp(p.baseSalary)}</td>
              <td class="num text-ok">${rp(p.bonus)}</td>
              <td class="num"><b>${rp(p.totalPay)}</b></td>
              <td class="actions">
                <button type="button" class="btn btn-ok btn-sm" onclick="JB.waSlip('${esc(p.id)}')">WA</button>
                <button type="button" class="btn ${recorded ? 'btn-secondary' : 'btn-primary'} btn-sm" onclick="JB.recordPayrollExpense('${esc(p.id)}')">${recorded ? 'Catat Lagi' : 'Catat Biaya'}</button>
              </td>
            </tr>`;
            }).join('')}
            <tr class="row-total"><td colspan="6">TOTAL BEBAN GAJI & BONUS (${monthLabel(ui.month)})</td><td class="num">${rp(totalPay)}</td><td></td></tr>
            </tbody></table></div>`}
      </div>
    `;
  }
  function openStaffModal(id = null) {
    const s = id ? db.Staff.find(x => x.id === id) : { name: '', level: 'Senior', baseSalary: 0, targetHeads: 0, bonusPerHead: 5000, phone: '', joinDate: todayStr(), active: 'true' };
    openModal(id ? 'Edit Capster' : 'Tambah Capster', `
      <div class="form-grid">
        <div><label class="field-label">Nama Capster *</label><input id="stName" value="${esc(s.name)}" /></div>
        <div><label class="field-label">Level</label>
          <select id="stLevel">${['Senior','Junior','Freelance'].map(l => `<option ${s.level === l ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </div>
        <div><label class="field-label">Gaji Tetap / Pokok (Rp)</label><input id="stBase" type="number" value="${num(s.baseSalary)}" /></div>
        <div><label class="field-label">Target Kepala / Bulan</label><input id="stTarget" type="number" value="${num(s.targetHeads)}" /></div>
        <div><label class="field-label">Bonus per Kepala (Rp)</label><input id="stBonus" type="number" value="${num(s.bonusPerHead)}" /></div>
        <div><label class="field-label">No. WhatsApp</label><input id="stPhone" value="${esc(s.phone)}" /></div>
        <div><label class="field-label">Tanggal Bergabung</label><input id="stJoin" type="date" value="${esc(s.joinDate)}" /></div>
        <div>
          <label class="field-label">Status Capster</label>
          <select id="stActive">
            <option value="true" ${String(s.active) !== 'false' ? 'selected' : ''}>Aktif</option>
            <option value="false" ${String(s.active) === 'false' ? 'selected' : ''}>Nonaktif (Arsip)</option>
          </select>
        </div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#stName').value.trim();
        if (!name) { toast('Nama capster wajib diisi.', 'err'); return; }
        await upsertRecord('Staff', {
          id: id || uid('stf'), name, level: $('#stLevel').value,
          baseSalary: nonNeg($('#stBase').value), targetHeads: nonNeg($('#stTarget').value),
          bonusPerHead: nonNeg($('#stBonus').value), phone: $('#stPhone').value.trim(),
          joinDate: $('#stJoin').value, active: $('#stActive').value
        });
        closeModal(); renderStaff($('#viewContainer')); toast('Capster tersimpan!', 'ok');
      }}
    ]);
  }

  // ================= 8. LAPORAN & BEP =================
  function renderReports(root) {
    const m = calcMonthMetrics(ui.month);
    const payroll = calcStaffPayroll(ui.month);
    const accruedPayroll = payroll.reduce((a, p) => a + p.totalPay, 0);
    const effSvcRev = Math.max(0, m.serviceRev - (m.grossRev > 0 ? m.discount * (m.serviceRev / m.grossRev) : 0));
    const avgTicket = m.heads > 0 ? effSvcRev / m.heads : 0;
    const avgVar = m.heads > 0 ? m.varCost / m.heads : 0;
    const contrib = avgTicket - avgVar;
    const fixedRef = m.expOpex + (m.expPayroll || accruedPayroll);
    const bepHeads = contrib > 0 ? Math.ceil(fixedRef / contrib) : 0;
    const { topItems, peakHours } = calcTopServicesAndPeakHours(ui.month);
    const maxPeak = Math.max(1, ...peakHours.map(x => x.count));

    root.innerHTML = `
      <div class="toolbar">
        <div class="toolbar-group">
          <input type="month" value="${ui.month}" onchange="JB.setMonth(this.value)" />
        </div>
        <div class="toolbar-group">
          <button class="btn btn-secondary btn-sm" onclick="JB.exportSalesCSV()">Export Penjualan CSV</button>
          <button class="btn btn-primary btn-sm" onclick="JB.printReport()">🖨️ Cetak / Simpan PDF</button>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-label">Pendapatan Bersih</div><div class="kpi-value">${rp(m.netRevenue)}</div><div class="kpi-sub">Jasa ${rp(m.serviceRev)} • Retail ${rp(m.retailRev)}</div></div>
        <div class="kpi-card steel"><div class="kpi-label">Laba Kotor</div><div class="kpi-value">${rp(m.grossProfit)}</div><div class="kpi-sub">Setelah HPP & habis pakai</div></div>
        <div class="kpi-card ${m.netProfit < 0 ? 'accent' : 'ok'}"><div class="kpi-label">Laba Bersih</div><div class="kpi-value ${m.netProfit < 0 ? 'text-danger' : 'text-ok'}">${rp(m.netProfit)}</div><div class="kpi-sub">Margin: ${m.netRevenue > 0 ? ((m.netProfit / m.netRevenue) * 100).toFixed(1) : '0.0'}%</div></div>
        <div class="kpi-card"><div class="kpi-label">Estimasi BEP Live</div><div class="kpi-value">${bepHeads > 0 ? bepHeads + ' kpl' : '-'}</div><div class="kpi-sub">${bepHeads > 0 ? `~${(bepHeads / 30).toFixed(1)} plg/hr (30 hr)` : 'Butuh data transaksi'}</div></div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><h3 class="card-title">Laporan Laba Rugi — ${monthLabel(ui.month)}</h3></div>
          <div class="table-wrap"><table>
            <tbody>
              <tr><td>Pendapatan Jasa Cukur</td><td class="num">${rp(m.serviceRev)}</td></tr>
              <tr><td>Pendapatan Produk Retail</td><td class="num">${rp(m.retailRev)}</td></tr>
              <tr><td>Diskon / Tukar Loyalty</td><td class="num text-danger">−${rp(m.discount)}</td></tr>
              <tr class="row-total"><td>Total Pendapatan Bersih</td><td class="num">${rp(m.netRevenue)}</td></tr>
              <tr><td>Biaya Variabel Jasa (Consumables)</td><td class="num">−${rp(m.varCost)}</td></tr>
              <tr><td>HPP Produk Retail Terjual</td><td class="num">−${rp(m.retailCost)}</td></tr>
              <tr class="row-total"><td>Laba Kotor</td><td class="num">${rp(m.grossProfit)}</td></tr>
              <tr><td>Biaya Operasional (OpEx Rutin)</td><td class="num">−${rp(m.expOpex)}</td></tr>
              <tr><td>Gaji & Bonus Capster (Tercatat)</td><td class="num">−${rp(m.expPayroll)}</td></tr>
              <tr class="row-total"><td>LABA / (RUGI) BERSIH</td><td class="num ${m.netProfit < 0 ? 'text-danger' : 'text-ok'}">${rp(m.netProfit)}</td></tr>
            </tbody>
          </table></div>
          <p style="font-size:11.5px;color:var(--muted);margin:8px 0 0">Referensi gaji+bonus berjalan dari SDM: <b>${rp(accruedPayroll)}</b> (klik "Catat Biaya" di tab Gaji agar masuk Laba Rugi).</p>
        </div>

        <div class="card">
          <div class="card-header"><h3 class="card-title">Rincian Metode Pembayaran & Pengeluaran</h3></div>
          <div class="table-wrap" style="margin-bottom:14px"><table>
            <thead><tr><th>Metode Bayar</th><th class="num">Nominal Masuk</th></tr></thead>
            <tbody>
              <tr><td>Tunai</td><td class="num">${rp(m.paySplit.Tunai || 0)}</td></tr>
              <tr><td>QRIS</td><td class="num">${rp(m.paySplit.QRIS || 0)}</td></tr>
              <tr><td>Transfer</td><td class="num">${rp(m.paySplit.Transfer || 0)}</td></tr>
              <tr class="row-total"><td>Total Penerimaan Kas</td><td class="num">${rp(m.netRevenue)}</td></tr>
            </tbody>
          </table></div>
          <div class="table-wrap"><table>
            <thead><tr><th>Ringkasan Kas Bulan Ini</th><th class="num">Nominal</th></tr></thead>
            <tbody>
              <tr><td>Total Uang Masuk (POS)</td><td class="num text-ok">+${rp(m.netRevenue)}</td></tr>
              <tr><td>Total Uang Keluar (Semua Belanja & OpEx)</td><td class="num text-danger">−${rp(m.totalExpenses)}</td></tr>
              <tr class="row-total"><td>Arus Kas Bersih Bulan Ini</td><td class="num">${rp(m.netRevenue - m.totalExpenses)}</td></tr>
            </tbody>
          </table></div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:16px">
        <div class="card">
          <div class="card-header"><h3 class="card-title">Layanan & Produk Terlaris — ${monthLabel(ui.month)}</h3></div>
          ${topItems.length === 0 ? `<div class="empty-state" style="padding:18px"><p>Belum ada transaksi bulan ini.</p></div>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Item</th><th>Tipe</th><th class="num">Qty</th><th class="num">Omzet Kotor</th></tr></thead>
              <tbody>${topItems.slice(0, 8).map(it => `<tr>
                <td><b>${esc(it.name)}</b></td>
                <td><span class="badge ${it.kind === 'retail' ? 'badge-steel' : 'badge-neutral'}">${it.kind === 'retail' ? 'Retail' : 'Jasa'}</span></td>
                <td class="num">${it.qty}</td>
                <td class="num">${rp(it.revenue)}</td>
              </tr>`).join('')}</tbody>
            </table></div>`}
        </div>

        <div class="card">
          <div class="card-header"><h3 class="card-title">Jam Ramai (Peak Hours) — ${monthLabel(ui.month)}</h3></div>
          ${m.sales.length === 0 ? `<div class="empty-state" style="padding:18px"><p>Belum ada transaksi bulan ini.</p></div>`
          : `<div class="peak-list">${peakHours.map(h => {
              const pct = Math.round((h.count / maxPeak) * 100);
              return `<div class="peak-row">
                <span class="peak-label">${h.hour}</span>
                <div class="progress-bar" style="flex:1"><span style="width:${pct}%"></span></div>
                <span class="peak-val">${h.count} trx</span>
              </div>`;
            }).join('')}</div>`}
        </div>
      </div>
    `;
  }
  function printReport() {
    const m = calcMonthMetrics(ui.month);
    $('#reportPrintArea').innerHTML = `
      <h2 style="margin:0">${esc(getSetting('shopName', "Jim's Barber"))} — Laporan Keuangan</h2>
      <p style="margin:2px 0 12px">${esc(getSetting('address',''))} • Periode: <b>${monthLabel(ui.month)}</b></p>
      <table>
        <tr><th>Pos Keuangan</th><th class="num">Nominal</th></tr>
        <tr><td>Pendapatan Jasa</td><td class="num">${rp(m.serviceRev)}</td></tr>
        <tr><td>Pendapatan Retail</td><td class="num">${rp(m.retailRev)}</td></tr>
        <tr><td>Diskon / Loyalty</td><td class="num">-${rp(m.discount)}</td></tr>
        <tr><td><b>Total Pendapatan Bersih</b></td><td class="num"><b>${rp(m.netRevenue)}</b></td></tr>
        <tr><td>Biaya Variabel & HPP Retail</td><td class="num">-${rp(m.varCost + m.retailCost)}</td></tr>
        <tr><td>OpEx Rutin</td><td class="num">-${rp(m.expOpex)}</td></tr>
        <tr><td>Gaji & Bonus Capster</td><td class="num">-${rp(m.expPayroll)}</td></tr>
        <tr><td><b>Laba / (Rugi) Bersih</b></td><td class="num"><b>${rp(m.netProfit)}</b></td></tr>
      </table>
      <p><b>Metode Bayar:</b> Tunai ${rp(m.paySplit.Tunai||0)} | QRIS ${rp(m.paySplit.QRIS||0)} | Transfer ${rp(m.paySplit.Transfer||0)}</p>
      <p style="font-size:11px;color:#64748B">Dicetak pada ${formatDateID(todayStr())} ${nowTimeStr()} WIB</p>
    `;
    document.body.classList.add('print-report');
    window.print();
    setTimeout(() => document.body.classList.remove('print-report'), 500);
  }

  // ================= 9. PENGATURAN =================
  function renderSettings(root) {
    const s = k => esc(getSetting(k, ''));
    root.innerHTML = `
      <div class="grid-2" style="margin-bottom:16px">
        <div class="card">
          <div class="card-header"><h3 class="card-title">Profil Toko & Aturan Operasional</h3></div>
          <div class="form-grid">
            <div class="span-2"><label class="field-label">Nama Toko</label><input id="stShopName" value="${s('shopName')}" /></div>
            <div class="span-2"><label class="field-label">Alamat</label><input id="stAddr" value="${s('address')}" /></div>
            <div><label class="field-label">No. WA Toko</label><input id="stPhone" value="${s('phone')}" placeholder="0812..." /></div>
            <div><label class="field-label">Jam Buka</label><input id="stHours" value="${s('openHours')}" /></div>
            <div><label class="field-label">Plafon Modal Awal (Rp)</label><input id="stCap" type="number" value="${num(getSetting('capitalBudget','0'))}" /></div>
            <div><label class="field-label">Target Stempel Loyalty</label><input id="stLoy" type="number" min="1" value="${num(getSetting('loyaltyTarget','8'))}" /></div>
            <div>
              <label class="field-label">Mode Harga Kasir (POS)</label>
              <select id="stPmode">
                <option value="normal" ${getSetting('priceMode') === 'normal' ? 'selected' : ''}>Normal</option>
                <option value="promo" ${getSetting('priceMode') === 'promo' ? 'selected' : ''}>Promo Pembukaan</option>
              </select>
            </div>
            <div><label class="field-label">Teks Penutup Struk</label><input id="stRcpt" value="${s('receiptFooter')}" /></div>
            <div class="span-2"><label class="field-label">Link Ulasan Google Maps (tampil di Struk & WA)</label><input id="stMaps" value="${s('mapsUrl')}" placeholder="https://g.page/r/..." /></div>
          </div>
          <button type="button" class="btn btn-primary" style="margin-top:12px" onclick="JB.saveSettings()">Simpan Pengaturan</button>
        </div>

        <div class="card">
          <div class="card-header"><h3 class="card-title">Sinkronisasi Google Sheets & Backup</h3></div>
          <p style="margin-top:0;font-size:12.5px;color:var(--muted)">Koneksi backend Google Sheets sudah dikunci langsung di kode aplikasi (tidak dapat diubah dari tampilan web).</p>
          <div class="toolbar-group" style="margin-top:10px">
            <button class="btn btn-primary btn-sm" onclick="JB.testGas()">Tes Koneksi</button>
            <button class="btn btn-secondary btn-sm" onclick="JB.syncNow()">↻ Tarik Data dari Sheets</button>
          </div>
          <div class="nav-divider" style="background:var(--border);margin:14px 0"></div>
          <div class="toolbar-group">
            <button class="btn btn-secondary btn-sm" onclick="JB.backupJSON()">⬇ Backup JSON</button>
            <label class="btn btn-secondary btn-sm" style="margin:0;cursor:pointer">
              ⬆ Restore JSON <input type="file" accept=".json" style="display:none" onchange="JB.restoreJSON(this)" />
            </label>
            <button class="btn btn-danger-outline btn-sm" onclick="JB.resetAllData()">Reset Kosong</button>
          </div>
          <p style="font-size:11.5px;color:var(--muted);margin-top:10px">Saat offline, data tetap tersimpan sementara di browser dan akan tersinkronisasi saat koneksi kembali aktif.</p>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-header">
          <h3 class="card-title">Daftar Menu Layanan (Muncul di Kasir POS)</h3>
          <button class="btn btn-primary btn-sm" onclick="JB.openServiceModal()">+ Tambah Layanan</button>
        </div>
        ${db.Services.length === 0 ? `<div class="empty-state" style="padding:20px"><p>Belum ada menu layanan. Tambahkan layanan seperti Reguler Cut, Kids Cut, atau Full Grooming.</p></div>`
        : `<div class="table-wrap"><table>
            <thead><tr><th>Layanan</th><th>Kategori</th><th class="num">Harga Normal</th><th class="num">Harga Promo</th><th class="num">Biaya Variabel</th><th class="num">Durasi</th><th class="actions">Aksi</th></tr></thead>
            <tbody>${db.Services.map(sv => {
              const isAct = String(sv.active) !== 'false';
              return `<tr style="${isAct ? '' : 'opacity:0.6'}">
              <td><b>${esc(sv.name)}</b> ${isAct ? '' : '<span class="badge badge-neutral">Nonaktif</span>'}</td>
              <td>${esc(sv.category || '-')}</td>
              <td class="num">${rp(sv.priceNormal)}</td>
              <td class="num">${num(sv.pricePromo) > 0 ? rp(sv.pricePromo) : '-'}</td>
              <td class="num">${rp(sv.varCost)}</td>
              <td class="num">${num(sv.duration)} mnt</td>
              <td class="actions">
                <button type="button" class="btn btn-secondary btn-sm" onclick="JB.openServiceModal('${esc(sv.id)}')">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Services','${esc(sv.id)}')">Hapus</button>
              </td>
            </tr>`;
            }).join('')}</tbody></table></div>`}
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Akun Pengguna & PIN Login</h3>
          <button class="btn btn-primary btn-sm" onclick="JB.openUserModal()">+ Tambah Akun</button>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Nama</th><th>Role</th><th>Capster Tertaut</th><th>Status</th><th class="actions">Aksi</th></tr></thead>
          <tbody>${db.Users.map(u => {
            const cap = db.Staff.find(st => st.id === u.capsterId);
            return `<tr>
              <td><b>${esc(u.name)}</b></td>
              <td><span class="badge ${u.role === 'owner' ? 'badge-navy' : 'badge-steel'}">${esc(u.role)}</span></td>
              <td>${esc(cap ? cap.name : '-')}</td>
              <td>${String(u.active) !== 'false' ? '<span class="badge badge-ok">Aktif</span>' : '<span class="badge badge-danger">Nonaktif</span>'}</td>
              <td class="actions">
                <button class="btn btn-secondary btn-sm" onclick="JB.openUserModal('${esc(u.id)}')">Edit / Ganti PIN</button>
                ${u.id !== 'usr_owner' ? `<button class="btn btn-danger-outline btn-sm" onclick="JB.delItem('Users','${esc(u.id)}')">Hapus</button>` : ''}
              </td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>
      </div>
    `;
  }
  function openServiceModal(id = null) {
    const sv = id ? db.Services.find(x => x.id === id) : { name: '', category: 'Potong', priceNormal: 30000, pricePromo: 0, varCost: 0, duration: 30, active: 'true' };
    openModal(id ? 'Edit Menu Layanan' : 'Tambah Menu Layanan', `
      <div class="form-grid">
        <div class="span-2"><label class="field-label">Nama Layanan *</label><input id="svName" value="${esc(sv.name)}" placeholder="mis. Reguler Cut + Cuci + Pijat" /></div>
        <div><label class="field-label">Kategori</label><input id="svCat" value="${esc(sv.category)}" placeholder="Potong / Grooming / Treatment" /></div>
        <div><label class="field-label">Durasi (menit)</label><input id="svDur" type="number" value="${num(sv.duration || 30)}" /></div>
        <div><label class="field-label">Harga Normal (Rp) *</label><input id="svNorm" type="number" value="${num(sv.priceNormal)}" /></div>
        <div><label class="field-label">Harga Promo (Rp — 0 = sama)</label><input id="svPromo" type="number" value="${num(sv.pricePromo)}" /></div>
        <div><label class="field-label">Biaya Variabel / Consumables per Sesi (Rp)</label><input id="svVar" type="number" min="0" value="${num(sv.varCost)}" placeholder="mis. 2000 (shampo, silet, neck strip)" /></div>
        <div>
          <label class="field-label">Status Layanan</label>
          <select id="svActive">
            <option value="true" ${String(sv.active) !== 'false' ? 'selected' : ''}>Aktif (Tampil di POS)</option>
            <option value="false" ${String(sv.active) === 'false' ? 'selected' : ''}>Nonaktif (Arsip)</option>
          </select>
        </div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#svName').value.trim();
        if (!name) { toast('Nama layanan wajib diisi.', 'err'); return; }
        await upsertRecord('Services', {
          id: id || uid('svc'), name, category: $('#svCat').value.trim() || 'Potong',
          priceNormal: nonNeg($('#svNorm').value), pricePromo: nonNeg($('#svPromo').value),
          varCost: nonNeg($('#svVar').value), duration: Math.max(1, nonNeg($('#svDur').value) || 30),
          active: $('#svActive').value
        });
        closeModal(); renderSettings($('#viewContainer')); toast('Layanan tersimpan!', 'ok');
      }}
    ]);
  }
  function openUserModal(id = null) {
    const u = id ? db.Users.find(x => x.id === id) : { name: '', role: 'staff', capsterId: '', active: 'true' };
    openModal(id ? 'Edit Akun / Ganti PIN' : 'Tambah Akun', `
      <div class="form-grid">
        <div><label class="field-label">Nama Akun *</label><input id="usName" value="${esc(u.name)}" /></div>
        <div><label class="field-label">Role</label>
          <select id="usRole" ${id === 'usr_owner' ? 'disabled' : ''}>
            <option value="owner" ${u.role === 'owner' ? 'selected' : ''}>Owner (Akses Penuh)</option>
            <option value="staff" ${u.role === 'staff' ? 'selected' : ''}>Staff / Capster</option>
          </select>
        </div>
        <div><label class="field-label">PIN Baru (${id ? 'kosongkan jika tidak ganti' : '4–6 digit'})</label><input id="usPin" type="password" inputmode="numeric" placeholder="****" /></div>
        <div><label class="field-label">Tautkan ke Capster</label>
          <select id="usCap">
            <option value="">-- Tidak ada --</option>
            ${db.Staff.map(st => `<option value="${esc(st.id)}" ${u.capsterId === st.id ? 'selected' : ''}>${esc(st.name)}</option>`).join('')}
          </select>
        </div>
        <div class="span-2">
          <label class="field-label">Status Akun</label>
          <select id="usActive" ${id === 'usr_owner' ? 'disabled' : ''}>
            <option value="true" ${String(u.active) !== 'false' ? 'selected' : ''}>Aktif</option>
            <option value="false" ${String(u.active) === 'false' ? 'selected' : ''}>Nonaktif</option>
          </select>
        </div>
      </div>
    `, [
      { label: 'Batal', cls: 'btn-secondary', onClick: closeModal },
      { label: 'Simpan', cls: 'btn-primary', onClick: async () => {
        const name = $('#usName').value.trim();
        const newPin = $('#usPin').value.trim();
        if (!name) { toast('Nama akun wajib diisi.', 'err'); return; }
        if (!id && !newPin) { toast('PIN wajib diisi untuk akun baru.', 'err'); return; }
        if (newPin && !PIN_REGEX.test(newPin)) { toast('PIN harus 4–6 digit angka.', 'err'); return; }
        if (newPin && !cfg.gasUrl) {
          const dup = db.Users.find(x => String(x.id) !== String(id || '') && String(x.pin) === newPin);
          if (dup) { toast(`PIN sudah dipakai oleh akun "${dup.name}".`, 'err'); return; }
        }
        const rec = {
          id: id || uid('usr'), name, role: id === 'usr_owner' ? 'owner' : $('#usRole').value,
          capsterId: $('#usCap').value, active: id === 'usr_owner' ? 'true' : $('#usActive').value
        };
        if (newPin) {
          if (cfg.gasUrl) rec.newPin = newPin;
          else rec.pin = newPin;
        }
        await upsertRecord('Users', rec);
        if (!lastUpsertGasOk && cfg.gasUrl) {
          renderSettings($('#viewContainer'));
          return;
        }
        if (id && session.user && session.user.id === id && newPin) session.pin = newPin;
        closeModal(); renderSettings($('#viewContainer')); toast('Akun tersimpan!', 'ok');
      }}
    ]);
  }

  // ================= PUBLIC ACTIONS (window.JB) =================
  window.JB = {
    go: navigate,
    subTab(mod, tab) { ui.subTab[mod] = tab; renderCurrentView(); },
    setMonth(ym) { ui.month = ym; renderCurrentView(); },
    setAttDate(d) { ui.attDate = d; renderStaff($('#viewContainer')); },
    posFilter(f) { ui.posFilter = f; renderPOS($('#viewContainer')); },
    setPos(k, v, rerender = false) { ui[k] = k === 'posDiscount' ? nonNeg(v) : v; if (rerender) renderPOS($('#viewContainer')); },
    setCustFilter(f) { ui.custFilter = f; renderCustomers($('#viewContainer')); },
    setPosCustomer(cid) { ui.posCustomerId = cid; ui.posRedeemLoyalty = false; renderPOS($('#viewContainer')); },
    toggleRedeem() { ui.posRedeemLoyalty = !ui.posRedeemLoyalty; renderPOS($('#viewContainer')); },
    setPayMethod(m) { ui.posPayMethod = m; ui.posPaid = ''; renderPOS($('#viewContainer')); },
    quickCash(amt) { ui.posPaid = String(amt); const inp = $('#posPaid'); if (inp) inp.value = amt; this.updateChange(); },
    updateChange() {
      const inp = $('#posPaid'); if (inp) ui.posPaid = inp.value;
      const subtotal = ui.posCart.reduce((a, it) => a + it.price * it.qty, 0);
      const cust = db.Customers.find(c => c.id === ui.posCustomerId);
      const lt = Math.max(1, num(getSetting('loyaltyTarget', '8')));
      const loyaltyTargetItem = getLoyaltyTargetItem(ui.posCart);
      const loyDisc = (ui.posRedeemLoyalty && cust && num(cust.stamps) >= lt && loyaltyTargetItem) ? num(loyaltyTargetItem.price) : 0;
      const total = Math.max(0, subtotal - nonNeg(ui.posDiscount) - loyDisc);
      const ch = Math.max(0, nonNeg(ui.posPaid) - total);
      const el = $('#posChangeDisp'); if (el) el.textContent = rp(ch);
    },
    addCart(kind, id) {
      const existing = ui.posCart.find(x => x.kind === kind && x.id === id);
      if (kind === 'retail') {
        const inv = db.Inventory.find(x => x.id === id);
        if (!inv) return;
        const avail = num(inv.stock);
        const nextQty = existing ? existing.qty + 1 : 1;
        if (nextQty > avail) {
          toast(`Stok ${inv.name} tidak mencukupi (sisa ${avail} ${inv.unit || 'pcs'}).`, 'err');
          return;
        }
      }
      if (existing) { existing.qty += 1; }
      else if (kind === 'service') {
        const s = db.Services.find(x => x.id === id);
        if (s) ui.posCart.push({ id: s.id, kind, name: s.name, price: getServicePrice(s), cost: num(s.varCost), qty: 1 });
      } else {
        const i = db.Inventory.find(x => x.id === id);
        if (i) ui.posCart.push({ id: i.id, kind, name: i.name, price: num(i.sellPrice), cost: num(i.costPrice), qty: 1 });
      }
      renderPOS($('#viewContainer'));
    },
    cartQty(idx, delta) {
      const item = ui.posCart[idx];
      if (!item) return;
      if (delta > 0 && item.kind === 'retail') {
        const inv = db.Inventory.find(x => x.id === item.id);
        const avail = inv ? num(inv.stock) : 0;
        if (item.qty + delta > avail) {
          toast(`Stok ${item.name} tersisa ${avail} ${inv?.unit || 'pcs'}.`, 'err');
          return;
        }
      }
      item.qty += delta;
      if (item.qty <= 0) ui.posCart.splice(idx, 1);
      renderPOS($('#viewContainer'));
    },
    clearCart() { ui.posCart = []; ui.posDiscount = 0; ui.posPaid = ''; ui.posNotes = ''; ui.posRedeemLoyalty = false; ui.posBookingId = ''; renderPOS($('#viewContainer')); },
    checkout: checkoutPOS,
    voidSale,
    openShiftClosing,
    delExpense,
    printReceipt, waReceipt,
    delSale: voidSale,
    delItem(table, id) { confirmDialog('Hapus Data', 'Yakin ingin menghapus data ini?', async () => { await deleteRecord(table, id); renderCurrentView(); toast('Data dihapus.', 'ok'); }); },
    openPlanModal, openExpenseModal, openStockModal, openAssetModal, openCustomerModal, openBookingModal, openStaffModal, openServiceModal, openUserModal,
    bookingToPOS,
    async adjustStock(id, delta) {
      const i = db.Inventory.find(x => x.id === id); if (!i) return;
      i.stock = Math.max(0, num(i.stock) + delta);
      await upsertRecord('Inventory', i, true);
      renderInventory($('#viewContainer'));
    },
    async markAtt(capId, status) {
      const st = db.Staff.find(x => x.id === capId); if (!st) return;
      const existing = db.Attendance.find(a => a.date === ui.attDate && a.capsterId === capId);
      await upsertRecord('Attendance', { id: existing ? existing.id : uid('att'), date: ui.attDate, capsterId: capId, capsterName: st.name, status, notes: '' }, true);
      renderStaff($('#viewContainer'));
    },
    waRemind(id) {
      const c = db.Customers.find(x => x.id === id); if (!c) return;
      const msg = `Halo kak ${c.name}, terima kasih sudah pernah berkunjung ke ${getSetting('shopName',"Jim's Barber")}! Stempel loyalty kakak sekarang ${num(c.stamps)}/${getSetting('loyaltyTarget','8')}. Yuk mampir lagi kalau butuh potong rambut rapi (${getSetting('openHours','09.00 - 22.00 WIB')}).`;
      openWA(c.phone, msg);
    },
    waBooking(id) {
      const b = db.Bookings.find(x => x.id === id); if (!b) return;
      const msg = `Halo kak ${b.customerName}, booking di *${getSetting('shopName',"Jim's Barber")}* terkonfirmasi:\nTanggal: ${formatDateID(b.date)}\nJam: ${b.time} WIB\nLayanan: ${b.serviceNames || '-'}\nDitunggu ya kak!`;
      openWA(b.phone, msg);
    },
    waSlip(capId) {
      const p = calcStaffPayroll(ui.month).find(x => x.id === capId); if (!p) return;
      const msg = `*SLIP GAJI — ${getSetting('shopName',"Jim's Barber")}*\nPeriode: ${monthLabel(ui.month)}\nNama: ${p.name} (${p.level})\n\nKepala dilayani: ${p.heads} (target ${num(p.targetHeads)})\nGaji Pokok: ${rp(p.baseSalary)}\nBonus (+${p.excess} kpl): ${rp(p.bonus)}\n*TOTAL TERIMA: ${rp(p.totalPay)}*`;
      openWA(p.phone, msg);
    },
    async recordPayrollExpense(capId) {
      const p = calcStaffPayroll(ui.month).find(x => x.id === capId); if (!p) return;
      const savePayroll = async () => {
        await upsertRecord('Expenses', {
          id: uid('exp'), date: todayStr(), type: 'OpEx', category: 'Gaji & Bonus Capster',
          description: `Gaji & Bonus ${p.name} (${monthLabel(ui.month)})`, inventoryId: '', qty: 0,
          amount: p.totalPay, paymentMethod: 'Transfer', vendor: p.name, notes: `${p.heads} kepala`, createdBy: session.user.id
        });
        renderStaff($('#viewContainer'));
        toast(`Gaji ${p.name} (${rp(p.totalPay)}) dicatat ke Pembelian & OpEx!`, 'ok');
      };
      if (isPayrollRecorded(p.name, ui.month)) {
        confirmDialog('Gaji Sudah Dicatat', `Gaji & bonus ${p.name} untuk periode ${monthLabel(ui.month)} sudah pernah dicatat. Tetap catat ulang?`, savePayroll);
      } else {
        await savePayroll();
      }
    },
    async saveSettings() {
      const pairs = {
        shopName: $('#stShopName').value.trim() || "Jim's Barber",
        address: $('#stAddr').value.trim(),
        phone: $('#stPhone').value.trim(),
        openHours: $('#stHours').value.trim(),
        capitalBudget: String(nonNeg($('#stCap').value)),
        loyaltyTarget: String(Math.max(1, nonNeg($('#stLoy').value))),
        priceMode: $('#stPmode').value,
        receiptFooter: $('#stRcpt').value.trim(),
        mapsUrl: $('#stMaps').value.trim()
      };
      const items = Object.entries(pairs).map(([key, value]) => ({ key, value }));
      items.forEach(item => {
        const idx = db.Settings.findIndex(r => String(r.key) === item.key);
        if (idx >= 0) db.Settings[idx] = item; else db.Settings.push(item);
      });
      saveLocalDB();

      let ok = true;
      if (cfg.gasUrl) {
        const payload = { action: 'batchUpsertSettings', items };
        try {
          setSyncPill('syncing', 'Menyimpan pengaturan...');
          const out = await gasCall(payload);
          if (!out?.ok) throw new Error(out?.error || 'Gagal menyimpan pengaturan');
          setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
        } catch (err) {
          ok = false;
          if (isNetworkOrRetryableError(err)) enqueueAction(payload);
          setSyncPill('error', 'Tersimpan Lokal');
          toast(`Tersimpan lokal (GAS: ${err.message})`, 'err');
        }
      }
      syncCartPricesToMode();
      applyHeaderChrome();
      if (ok) toast('Pengaturan tersimpan!', 'ok');
    },
    async testGas() {
      setSyncPill('syncing', 'Menguji...');
      try {
        const out = await gasCall({ action: 'ping' });
        if (!out?.ok) throw new Error(out?.error || 'Respon gagal');
        setSyncPill('online', 'Google Sheets Terhubung');
        toast('Terhubung ke Google Sheets!', 'ok');
      } catch (e) { setSyncPill('error', 'Gagal Koneksi'); toast(`Gagal: ${e.message}`, 'err'); }
    },
    syncNow: () => syncFromGAS(false),
    printReport,
    exportPlanning() { exportCSV('RAB_Perencanaan_Jims_Barber.csv', ['Tipe','Kategori','Nama','Qty','Estimasi','Aktual','Status','Deadline','PIC','Catatan'], db.Planning.map(p => [p.type,p.category,p.name,p.qty,p.estPrice,p.actPrice,p.status,p.dueDate,p.pic,p.notes])); },
    exportExpenses() { exportCSV(`Pengeluaran_${ui.month}.csv`, ['Tanggal','Kategori','Keterangan','Vendor','Metode','Nominal','Catatan'], db.Expenses.filter(e => String(e.date).startsWith(ui.month)).map(e => [e.date,e.category,e.description,e.vendor,e.paymentMethod,e.amount,e.notes])); },
    exportInventory() { exportCSV('Stok_Inventaris_Jims_Barber.csv', ['SKU','Nama','Tipe','Stok','Min','Satuan','HPP','HargaJual'], db.Inventory.map(i => [i.sku,i.name,i.type,i.stock,i.minStock,i.unit,i.costPrice,i.sellPrice])); },
    exportAssets() { exportCSV('Aset_Tetap_Jims_Barber.csv', ['Kode','Nama','Kategori','Lokasi','TglBeli','HargaBeli','Kondisi','ServisBerikutnya'], db.Assets.map(a => [a.code,a.name,a.category,a.location,a.buyDate,a.buyPrice,a.condition,a.nextService])); },
    exportSalesCSV() { exportCSV(`Penjualan_${ui.month}.csv`, ['ID','Tanggal','Jam','Pelanggan','Capster','Metode','Diskon','Total','Catatan'], db.Sales.filter(s => String(s.date).startsWith(ui.month)).map(s => [s.id,s.date,s.time,s.customerName,s.capsterName,s.paymentMethod,s.discount,s.total,s.notes])); },
    backupJSON() {
      const safe = JSON.parse(JSON.stringify(db));
      downloadFile(`Backup_Jims_Barber_${todayStr()}.json`, JSON.stringify(safe, null, 2), 'application/json');
      toast('Backup JSON diunduh!', 'ok');
    },
    restoreJSON(input) {
      const file = input.files && input.files[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const parsed = JSON.parse(reader.result);
          const candidate = JSON.parse(JSON.stringify(db));
          TABLES.forEach(t => { if (Array.isArray(parsed[t])) candidate[t] = parsed[t]; });
          if (cfg.gasUrl) {
            setSyncPill('syncing', 'Mengunggah backup...');
            const out = await gasCall({ action: 'bulkImport', data: candidate });
            if (!out?.ok) throw new Error(out?.error || 'Restore ke Google Sheets ditolak');
            db = candidate;
            // Hapus field PIN teks biasa di memori lokal lalu tarik ulang versi bersih dari Sheets
            await syncFromGAS(true);
            setSyncPill('online', `Google Sheets • ${nowTimeStr()}`);
          } else {
            db = candidate;
            saveLocalDB();
          }
          applyHeaderChrome(); renderCurrentView(); toast('Restore data berhasil!', 'ok');
        } catch (err) {
          if (cfg.gasUrl) setSyncPill('error', 'Restore Gagal');
          toast(`Restore gagal: ${err.message}`, 'err');
        } finally {
          input.value = '';
        }
      };
      reader.readAsText(file);
    },
    resetAllData() {
      confirmDialog('Reset Data Lokal?', 'Semua transaksi, RAB, inventaris & pelanggan di penyimpanan browser ini akan dikosongkan (data di Google Sheets tidak berubah). Pastikan sudah Backup JSON dulu!', () => {
        db = emptyDB(); saveLocalDB(); applyHeaderChrome(); renderCurrentView(); toast('Data lokal direset bersih.', 'ok');
      });
    }
  };

  // ================= BOOTSTRAP & EVENTS =================
  function init() {
    applyTheme(localStorage.getItem(LS_THEME_KEY) || 'light');
    applyHeaderChrome();
    setSyncPill(cfg.gasUrl ? 'online' : 'local', cfg.gasUrl ? 'Google Sheets Siap' : 'Penyimpanan Lokal');

    // PIN Keypad
    $$('.pin-btn').forEach(btn => btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      if (k === 'clear') pinBuffer = '';
      else if (k === 'back') pinBuffer = pinBuffer.slice(0, -1);
      else if (pinBuffer.length < 6) pinBuffer += k;
      renderPinDots();
    }));
    $('#btnLoginSubmit').addEventListener('click', attemptLogin);
    document.addEventListener('keydown', e => {
      if ($('#loginScreen').classList.contains('hidden')) return;
      if (!$('#modalOverlay').classList.contains('hidden')) return;
      if (e.key >= '0' && e.key <= '9' && pinBuffer.length < 6) { pinBuffer += e.key; renderPinDots(); }
      else if (e.key === 'Backspace') { pinBuffer = pinBuffer.slice(0, -1); renderPinDots(); }
      else if (e.key === 'Enter') attemptLogin();
    });

    // Shell buttons
    $$('#sideNav .nav-item').forEach(b => b.addEventListener('click', () => navigate(b.dataset.view)));
    $('#btnLogout').addEventListener('click', logout);
    $('#btnSyncNow').addEventListener('click', () => syncFromGAS(false));
    $('#btnThemeToggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      if (ui.view === 'dashboard') renderDashboard($('#viewContainer'));
    });
    $('#btnPriceModeToggle').addEventListener('click', async () => {
      if (!isOwner()) return;
      const next = getSetting('priceMode', 'normal') === 'promo' ? 'normal' : 'promo';
      await upsertRecord('Settings', { key: 'priceMode', value: next }, true);
      syncCartPricesToMode();
      applyHeaderChrome();
      if (ui.view === 'pos') renderPOS($('#viewContainer'));
      toast(`Mode harga diubah ke: ${next.toUpperCase()}`, 'ok');
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('#modalOverlay').classList.contains('hidden')) closeModal();
    });
    window.addEventListener('online', () => {
      if (session.user && pendingQueue.length > 0) {
        syncFromGAS(false);
      }
    });
    $('#btnMenuToggle').addEventListener('click', () => { $('#sidebar').classList.add('open'); $('#sidebarBackdrop').classList.remove('hidden'); });
    $('#btnCloseSidebar').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebarBackdrop').classList.add('hidden'); });
    $('#sidebarBackdrop').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebarBackdrop').classList.add('hidden'); });
    $('#btnModalClose').addEventListener('click', closeModal);
    $('#modalOverlay').addEventListener('click', e => { if (e.target.id === 'modalOverlay') closeModal(); });

    // Live WIB clock + deteksi ganti hari otomatis (midnight rollover)
    const tick = () => {
      const today = todayStr();
      if (today !== ui.lastToday) {
        ui.lastToday = today;
        ui.month = currentMonth();
        ui.attDate = today;
        if (session.user) renderCurrentView();
      }
      $('#liveClock').textContent = `${formatDateID(today)} • ${nowTimeStr()} WIB`;
    };
    tick(); setInterval(tick, 30000);
    animLoginCard();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
