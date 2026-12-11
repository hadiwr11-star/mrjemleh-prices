/* Mr Jemleh price checker - tablet app.
   Reads data.enc (made by the sync script on the Paradox PC), unlocks it with the shop PIN,
   and looks items up by barcode, item number, short code or name. Works offline with the last saved data. */
'use strict';
{
const APP_VERSION = '1.0';
const REFRESH_MIN = 20;               // check for new prices every 20 minutes
const STALE_HOURS = 24;               // warn when prices are older than a day
const $ = id => document.getElementById(id);

/* ---------------- small helpers ---------------- */
const store = {
  get(k, d){ try{ const v = localStorage.getItem('mjp.' + k); return v === null ? d : JSON.parse(v); }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem('mjp.' + k, JSON.stringify(v)); }catch(e){} },
  del(k){ try{ localStorage.removeItem('mjp.' + k); }catch(e){} }
};
function idb(){
  return new Promise((res, rej) => {
    let r; try{ r = indexedDB.open('mjprices', 1); }catch(e){ return rej(e); }
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function saveBytes(buf){ try{ const d = await idb(); await new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(buf, 'enc'); t.oncomplete = res; t.onerror = () => rej(t.error); }); }catch(e){} }
async function loadBytes(){ try{ const d = await idb(); return await new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get('enc'); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error); }); }catch(e){ return null; } }
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const norm = s => String(s == null ? '' : s).trim().toLowerCase();
const noZeros = s => /^\d+$/.test(s) ? (s.replace(/^0+/, '') || '0') : s;
const fmtNum = x => Number(x).toLocaleString('en-US', {maximumFractionDigits: 2});
const fmtDate = d => d.toLocaleDateString('en-GB', {day: 'numeric', month: 'short'}) + ' ' + d.toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'});
let toastTimer = 0;
function toast(msg){ const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 3500); }

/* ---------------- state ---------------- */
const settings = { showStock: store.get('showStock', true), beep: store.get('beep', true) };
let pin = store.get('pin', '');
let data = null, items = [], exact = new Map(), current = null, lastCheck = 0, refreshing = false;

/* ---------------- decrypt ---------------- */
async function decrypt(buf, key){
  const u = new Uint8Array(buf);
  if (u.length < 48 || String.fromCharCode(u[0], u[1], u[2], u[3]) !== 'MJP1') throw {code: 'format'};
  const salt = u.slice(4, 20), iv = u.slice(20, 32), ct = u.slice(32);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), 'PBKDF2', false, ['deriveKey']);
  const k = await crypto.subtle.deriveKey({name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256'}, base, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
  let gz;
  try{ gz = await crypto.subtle.decrypt({name: 'AES-GCM', iv}, k, ct); }catch(e){ throw {code: 'pin'}; }
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}
async function download(){
  let r;
  try{ r = await fetch('data.enc?t=' + Date.now(), {cache: 'no-store'}); }catch(e){ throw {code: 'net'}; }
  if (r.status === 404) throw {code: 'missing'};
  if (!r.ok) throw {code: 'net'};
  return await r.arrayBuffer();
}

/* ---------------- data + index ---------------- */
function apply(d){
  data = d;
  items = d.items.map(a => ({id: a[0], name: a[1], bc: a[2], bcs: a[3] || [], price: a[4], unit: a[5], pcs: a[6] || 1, stock: a[7]}));
  exact = new Map();
  const add = (k, i) => {
    k = norm(k); if (!k) return;
    for (const key of new Set([k, noZeros(k)])){ const a = exact.get(key); if (!a) exact.set(key, [i]); else if (!a.includes(i)) a.push(i); }
  };
  items.forEach((it, i) => {
    it.lname = norm(it.name);
    add(it.id, i); add(it.bc, i); it.bcs.forEach(b => add(b, i));
    const first = it.lname.split(/[\s(]+/)[0];          // short code at the start of the name, like W1801
    if (first && /\d/.test(first) && first.length >= 2) add(first, i);
  });
  showUpdated();
  if (current){ const again = items.find(x => x.id === current.id); if (again) showItem(again); }
}
function showUpdated(){
  if (!data){ $('updated').textContent = ''; $('stale').hidden = true; return; }
  const g = new Date(data.generated);
  $('updated').textContent = 'Prices ' + fmtDate(g);
  const old = (Date.now() - g.getTime()) / 3600000 > STALE_HOURS;
  $('stale').hidden = !old;
  if (old) $('stale').innerHTML = '<p>These prices are from ' + esc(fmtDate(g)) + ', more than a day old. Check that the shop PC with Paradox is on.</p>';
}

/* ---------------- unlock ---------------- */
function showLock(msg, isErr){
  $('lock').hidden = false;
  $('pinMsg').textContent = msg || 'Ask the owner for the PIN. Each tablet needs it only once.';
  $('pinMsg').className = isErr ? 'err' : '';
  $('pinIn').value = '';
  setTimeout(() => $('pinIn').focus(), 50);
}
$('pinShow').addEventListener('click', () => {
  const on = $('pinIn').type === 'password';
  $('pinIn').type = on ? 'text' : 'password';
  $('pinShow').textContent = on ? 'Hide' : 'Show';
  $('pinShow').setAttribute('aria-pressed', String(on));
});
$('pinForm').addEventListener('submit', async e => {
  e.preventDefault();
  const p = $('pinIn').value.trim(); if (!p) return;
  $('pinGo').disabled = true; $('pinGo').textContent = 'Unlocking…';
  try{
    let buf = null, d = null;
    try{ buf = await download(); }catch(err){ buf = await loadBytes(); if (!buf) throw err; }
    d = await decrypt(buf, p);
    pin = p; store.set('pin', p); await saveBytes(buf);
    apply(d); lastCheck = Date.now();
    $('lock').hidden = true; renderEmpty();
  }catch(err){
    const m = {pin: 'That PIN is not right. Try again.', net: 'No internet. Connect the tablet and try again.',
               missing: 'The prices are not uploaded yet. Run the sync on the shop PC first.', format: 'The price file is damaged. Run the sync on the shop PC again.'}[err && err.code] || 'Could not unlock. Try again.';
    showLock(m, true);
  }finally{ $('pinGo').disabled = false; $('pinGo').textContent = 'Unlock'; }
});

/* ---------------- refresh ---------------- */
async function refresh(manual){
  if (!pin || refreshing) return;
  refreshing = true;
  try{
    const buf = await download();
    const d = await decrypt(buf, pin);
    lastCheck = Date.now();
    if (!data || d.generated !== data.generated){ apply(d); await saveBytes(buf); if (manual) toast('Prices updated'); }
    else if (manual) toast('Prices are up to date');
  }catch(err){
    if (err && err.code === 'pin'){ pin = ''; store.del('pin'); data = null; items = []; exact = new Map(); showUpdated(); renderEmpty(); showLock('The shop PIN was changed. Enter the new PIN.', true); }
    else if (manual) toast(err && err.code === 'net' ? 'No internet. Showing the saved prices.' : 'Could not refresh. Showing the saved prices.');
  }finally{ refreshing = false; }
}
setInterval(() => refresh(false), REFRESH_MIN * 60000);
setInterval(showUpdated, 5 * 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastCheck > 5 * 60000) refresh(false); });
window.addEventListener('online', () => refresh(false));

/* ---------------- lookup ---------------- */
function money(n){ const c = (data && data.cur) || '$'; return c.length <= 1 ? c + fmtNum(n) : fmtNum(n) + ' ' + c; }
function unitOf(it){ return it.unit || (it.pcs > 1 ? 'PACK' : 'PCS'); }
function renderEmpty(){
  current = null;
  $('out').innerHTML = '<div class="empty"><svg viewBox="0 0 200 150" aria-hidden="true"><ellipse cx="100" cy="138" rx="58" ry="7" fill="#F4BFD0" opacity=".6"/><rect x="52" y="66" width="96" height="68" rx="10" fill="#FF9DBE" stroke="#D9467A" stroke-width="3"/><rect x="44" y="50" width="112" height="24" rx="8" fill="#FFB8CF" stroke="#D9467A" stroke-width="3"/><rect x="92" y="50" width="16" height="84" fill="#FFE27A" stroke="#E9B93A" stroke-width="2"/><path d="M100 50c-10-22-36-20-30-4 4 9 22 6 30 4zM100 50c10-22 36-20 30-4-4 9-22 6-30 4z" fill="#FFE27A" stroke="#E9B93A" stroke-width="2.5"/><circle cx="82" cy="98" r="4" fill="#3B1E2C"/><circle cx="118" cy="98" r="4" fill="#3B1E2C"/><path d="M92 106q8 7 16 0" fill="none" stroke="#3B1E2C" stroke-width="3" stroke-linecap="round"/><circle cx="74" cy="106" r="5" fill="#FF7FA8" opacity=".7"/><circle cx="126" cy="106" r="5" fill="#FF7FA8" opacity=".7"/><path d="M160 30l3 8 8 3-8 3-3 8-3-8-8-3 8-3z" fill="#FFE27A"/><path d="M36 70l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="#FF7FA8"/></svg><b>Scan a barcode or type a code</b>' +
    (data ? esc(items.length.toLocaleString('en-US')) + ' items ready' : '') + '</div>';
}
function showNote(title, text){ current = null; $('out').innerHTML = '<div class="note"><b>' + esc(title) + '</b>' + esc(text || '') + '</div>'; }
function showItem(it){
  current = it;
  const u = unitOf(it), pcs = it.pcs > 1 ? it.pcs : 1;
  const chips = '<span class="chip">Item ' + esc(it.id) + '</span>' + (it.bc && it.bc.toLowerCase() !== it.id.toLowerCase() ? '<span class="chip">Barcode ' + esc(it.bc) + '</span>' : '');
  let price;
  if (it.price == null) price = '<p class="noprice">No price in Paradox</p>';
  else price = '<div class="price">' + esc(money(it.price)) + '<span class="per"> / ' + esc(u) + '</span></div>' +
    (pcs > 1 ? '<div class="piece">1 ' + esc(u) + ' = ' + esc(fmtNum(pcs)) + ' pieces, ' + esc(money(Math.round(it.price / pcs * 100) / 100)) + ' per piece</div>' : '');
  let stock = '';
  if (settings.showStock){
    const q = it.stock;
    if (q == null) stock = '<div class="stock"><span class="lbl">No stock record</span><span class="q">–</span></div>';
    else{
      const out = q <= 0, cls = out ? 'bad' : 'ok';
      let big, unitTxt, sub = '';
      if (pcs > 1 && !out && q >= pcs){
        const packs = Math.floor(q / pcs), rest = Math.round((q - packs * pcs) * 100) / 100;
        big = fmtNum(packs); unitTxt = u + (rest ? ' + ' + fmtNum(rest) + ' pcs' : '');
        sub = fmtNum(q) + ' pieces';
      } else { big = fmtNum(q); unitTxt = pcs > 1 ? 'pieces' : u; }
      stock = '<div class="stock ' + cls + '"><span class="lbl">' + (out ? 'Out of stock' : 'In stock') + '</span><span><span class="q">' + esc(big) + '</span> <span class="u">' + esc(unitTxt) + '</span>' +
        (sub ? '<span class="sub">' + esc(sub) + '</span>' : '') + '</span></div>';
    }
  }
  $('out').innerHTML = '<div class="tag"><p class="name">' + esc(it.name || '(no name)') + '</p><div class="chips">' + chips + '</div>' + price + '</div>' + stock;
}
function showList(list, title){
  current = null;
  $('out').innerHTML = '<p class="count">' + esc(title) + '</p><ul class="list">' + list.map((it, k) =>
    '<li><button type="button" data-k="' + k + '"><span><span class="n">' + esc(it.name || '(no name)') + '</span><span class="c">Item ' + esc(it.id) + '</span></span><span class="r">' +
    (it.price == null ? '–' : esc(money(it.price)) + ' / ' + esc(unitOf(it))) +
    (settings.showStock && it.stock != null ? '<span class="c">' + esc(fmtNum(it.stock)) + ' pcs in stock</span>' : '') + '</span></button></li>').join('') + '</ul>';
  $('out').querySelectorAll('button[data-k]').forEach(b => b.addEventListener('click', () => { showItem(list[+b.dataset.k]); window.scrollTo({top: 0, behavior: 'smooth'}); }));
}
function lookup(raw){
  const q = norm(raw);
  if (!data){ showNote('No prices yet', ' Unlock the tablet first.'); return; }
  if (!q){ renderEmpty(); return; }
  const hit = exact.get(q) || exact.get(noZeros(q));
  if (hit){ if (hit.length === 1) showItem(items[hit[0]]); else showList(hit.map(i => items[i]), hit.length + ' items share this code. Pick one.'); return; }
  const words = q.split(/\s+/).filter(Boolean);
  const found = [];
  for (const it of items){
    if (words.every(w => it.lname.includes(w) || norm(it.id).includes(w) || norm(it.bc).includes(w))){ found.push(it); if (found.length >= 80) break; }
  }
  if (!found.length){ showNote('Nothing found for “' + raw.trim() + '”', ' Check the code, or try a word from the name.'); return; }
  if (found.length === 1){ showItem(found[0]); return; }
  showList(found, found.length >= 80 ? 'First 80 matches' : found.length + ' matches');
}

/* ---------------- search box + barcode gun ---------------- */
let keyTimes = [];
$('q').addEventListener('keydown', () => { const t = performance.now(); if (keyTimes.length && t - keyTimes[keyTimes.length - 1] > 300) keyTimes = []; keyTimes.push(t); });
$('findForm').addEventListener('submit', e => {
  e.preventDefault();
  const k = keyTimes; keyTimes = [];
  const fromGun = k.length >= 6 && (k[k.length - 1] - k[0]) / (k.length - 1) < 50;
  lookup($('q').value);
  if (fromGun){ beep(); $('q').select(); } else $('q').blur();
});
// A gun typing while nothing is focused (keyboard hidden): collect fast keys, Enter = scan.
let gunBuf = '', gunLast = 0;
document.addEventListener('keydown', e => {
  const a = document.activeElement;
  if (!$('lock').hidden || $('settings').open || (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT'))) return;
  const t = performance.now();
  if (t - gunLast > 120) gunBuf = '';
  gunLast = t;
  if (e.key === 'Enter'){ if (gunBuf.length >= 3){ e.preventDefault(); $('q').value = gunBuf; beep(); lookup(gunBuf); } gunBuf = ''; return; }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) gunBuf += e.key;
});

/* ---------------- beep ---------------- */
let actx = null;
function beep(){
  if (!settings.beep) return;
  try{
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = 'square'; o.frequency.value = 1500; g.gain.value = 0.08;
    o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + 0.09);
  }catch(e){}
  if (navigator.vibrate) navigator.vibrate(40);
}

/* ---------------- camera ---------------- */
let scanner = null, scanning = false, lastCode = '', lastCodeAt = 0;
function lib(){ return window.__Html5QrcodeLibrary__ || null; }
function formats(L){ const F = L.Html5QrcodeSupportedFormats; return ['EAN_13','EAN_8','UPC_A','UPC_E','CODE_128','CODE_39','CODE_93','ITF','QR_CODE'].map(n => F[n]).filter(v => v != null); }
async function stopScan(){
  $('scanArea').hidden = true; $('scanLabel').textContent = 'Scan barcode';
  if (scanner && scanning){ try{ await scanner.stop(); }catch(e){} }
  scanning = false;
}
async function startScan(){
  const L = lib();
  if (!L){ $('photo').click(); return; }
  $('scanArea').hidden = false; $('scanLabel').textContent = 'Stop scanning';
  try{
    if (!scanner) scanner = new L.Html5Qrcode('reader', {verbose: false, formatsToSupport: formats(L), experimentalFeatures: {useBarCodeDetectorIfSupported: true}});
    await scanner.start({facingMode: 'environment'},
      {fps: 15, qrbox: (w, h) => ({width: Math.floor(w * 0.9), height: Math.max(90, Math.floor(Math.min(w, h) * 0.5))})},
      text => {
        const now = Date.now();
        if (text === lastCode && now - lastCodeAt < 1500) return;
        lastCode = text; lastCodeAt = now;
        beep(); stopScan(); $('q').value = text; lookup(text);
      }, () => {});
    scanning = true;
  }catch(e){
    stopScan();
    showNote('The camera did not open', ' Allow the camera for this app (tap the lock icon next to the address, then Permissions). You can also take a photo of the barcode, type the code, or use a barcode gun.');
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn'; b.style.marginTop = '12px'; b.textContent = 'Take a photo of the barcode';
    b.addEventListener('click', () => $('photo').click()); $('out').firstChild.appendChild(b);
  }
}
$('scanBtn').addEventListener('click', () => { if (actx === null && settings.beep){ try{ actx = new (window.AudioContext || window.webkitAudioContext)(); }catch(e){} } scanning ? stopScan() : startScan(); });
$('closeScan').addEventListener('click', stopScan);
$('photo').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const L = lib(); showNote('Reading the barcode…', '');
  let code = null;
  if ('BarcodeDetector' in window){ try{ const r = await new BarcodeDetector().detect(await createImageBitmap(f)); if (r.length) code = r[0].rawValue; }catch(err){} }
  if (!code && L){ const t = new L.Html5Qrcode('photoReader', {verbose: false, formatsToSupport: formats(L)}); try{ code = await t.scanFile(f, false); }catch(err){} try{ t.clear(); }catch(err){} }
  if (code){ beep(); $('q').value = code; lookup(code); }
  else showNote('No barcode found in the photo', ' Hold the tablet closer so the barcode fills most of the photo, then try again.');
});

/* ---------------- settings ---------------- */
function fillSettings(){
  $('optStock').checked = settings.showStock; $('optBeep').checked = settings.beep;
  $('info').textContent = data ? (items.length.toLocaleString('en-US') + ' items. Prices from Paradox at ' + fmtDate(new Date(data.generated)) + '. Last checked ' + (lastCheck ? fmtDate(new Date(lastCheck)) : 'never') + '. App ' + APP_VERSION + '.') : 'No prices loaded.';
  $('lockBtn').textContent = 'Lock this tablet'; lockArmed = false;
}
let lockArmed = false;
$('gear').addEventListener('click', () => { fillSettings(); $('settings').showModal(); });
$('optStock').addEventListener('change', e => { settings.showStock = e.target.checked; store.set('showStock', settings.showStock); if (current) showItem(current); });
$('optBeep').addEventListener('change', e => { settings.beep = e.target.checked; store.set('beep', settings.beep); if (settings.beep) beep(); });
$('refreshBtn').addEventListener('click', async () => { $('refreshBtn').textContent = 'Checking…'; await refresh(true); $('refreshBtn').textContent = 'Refresh prices now'; fillSettings(); });
$('lockBtn').addEventListener('click', () => {
  if (!lockArmed){ lockArmed = true; $('lockBtn').textContent = 'Tap again to lock'; setTimeout(() => { if (lockArmed){ lockArmed = false; $('lockBtn').textContent = 'Lock this tablet'; } }, 4000); return; }
  pin = ''; store.del('pin'); data = null; items = []; exact = new Map(); $('q').value = '';
  $('settings').close(); stopScan(); showUpdated(); renderEmpty(); showLock();
});

/* ---------------- start ---------------- */
(async () => {
  if ('serviceWorker' in navigator){ navigator.serviceWorker.register('sw.js').catch(() => {}); }
  renderEmpty();
  if (!pin){ showLock(); return; }
  const saved = await loadBytes();
  if (saved){ try{ apply(await decrypt(saved, pin)); renderEmpty(); }catch(e){} }
  await refresh(false);
  if (!data && pin) showNote('No prices yet', ' Connect the tablet to the internet. The prices download by themselves.');
})();
}
