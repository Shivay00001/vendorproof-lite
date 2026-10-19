/* VendorProof Lite — static frontend (localStorage, no backend required).
 *
 * LEGAL: date tracker only. Status labels are pure date arithmetic.
 * This app NEVER judges whether coverage is sufficient — humans confirm dates.
 */
'use strict';

/* ---------------- helpers ---------------- */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2));
const todayISO = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const fmtDate = (iso) => { if (!iso) return '—'; const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), 3200);
}
function makeToken(bytes = 24) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => chars[b % 64]).join('');
}

/* ---------------- date logic (mirrors worker/core.js semantics) ---------------- */
const REMINDER_SCHEDULE = [60, 30, 7];     // days before expiry
const OVERDUE_FOLLOWUPS = [-1, -7, -14, -30]; // days after expiry
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function daysUntil(expiryDate, now = new Date()) {
  if (!expiryDate) return null;
  const exp = startOfDay(new Date(expiryDate + 'T00:00:00'));
  if (isNaN(exp.getTime())) return null;
  return Math.round((exp - startOfDay(now)) / 86400000);
}
/* 'current' | 'expiring' | 'expired' | 'missing' — date arithmetic only */
function certStatus(expiryDate, now = new Date()) {
  const d = daysUntil(expiryDate, now);
  if (d === null) return 'missing';
  if (d < 0) return 'expired';
  if (d <= 60) return 'expiring';
  return 'current';
}
function daysLabel(d) {
  if (d === null || d === undefined) return 'no date';
  if (d < 0) return `${-d}d overdue`;
  if (d === 0) return 'expires today';
  return `${d}d left`;
}
function bucketLabel(b) { return b > 0 ? `${b}-day reminder` : `${-b}d overdue follow-up`; }
/** Buckets due for a cert given already-handled buckets (mirrors core.dueReminders). */
function dueBuckets(expiryDate, handled, now = new Date()) {
  const d = daysUntil(expiryDate, now);
  if (d === null) return [];
  const done = new Set(handled);
  const due = [];
  for (const b of REMINDER_SCHEDULE) if (d <= b && d >= 0 && !done.has(b)) due.push(b);
  for (const b of OVERDUE_FOLLOWUPS) if (d <= b && !done.has(b)) due.push(b);
  return due;
}

/* ---------------- store ---------------- */
const LS_KEY = 'vpl_v1';
const store = {
  data: null,
  load() {
    try { this.data = JSON.parse(localStorage.getItem(LS_KEY)) || null; } catch { this.data = null; }
    if (!this.data || typeof this.data !== 'object') {
      this.data = { vendors: [], certs: [], pending: [], links: [], remindersDone: {}, audit: [], settings: { notifyEmail: '', company: '' } };
      this.save();
    }
    for (const k of ['vendors', 'certs', 'pending', 'links', 'audit']) if (!Array.isArray(this.data[k])) this.data[k] = [];
    if (!this.data.remindersDone) this.data.remindersDone = {};
    if (!this.data.settings) this.data.settings = { notifyEmail: '', company: '' };
    return this.data;
  },
  save() { try { localStorage.setItem(LS_KEY, JSON.stringify(this.data)); } catch { toast('Storage full — PDFs are large; delete old files or export a backup.'); } },
  reset() { localStorage.removeItem(LS_KEY); this.load(); },
};
const DB = () => store.data;

/* ---------------- audit ---------------- */
function audit(action, entity, detail) {
  DB().audit.unshift({ ts: new Date().toISOString(), actor: 'owner', action, entity: entity || '', detail: detail || '' });
  if (DB().audit.length > 1000) DB().audit.length = 1000;
  store.save();
}

/* ---------------- tabs ---------------- */
function goto(tab) {
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('main .panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tab));
}
$$('#tabs .tab').forEach((b) => b.addEventListener('click', () => goto(b.dataset.tab)));
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]');
  if (g) goto(g.dataset.goto);
  const c = e.target.closest('[data-close]');
  if (c) c.closest('.modal').hidden = true;
});

/* ---------------- vendor status ---------------- */
function vendorCerts(vendorId) { return DB().certs.filter((c) => c.vendorId === vendorId); }
function vendorStatus(vendorId) {
  const certs = vendorCerts(vendorId);
  if (!certs.length) return { status: 'missing', minDays: null };
  const rank = { current: 0, expiring: 1, expired: 2 };
  let worst = 'current', minD = Infinity;
  for (const c of certs) {
    const s = certStatus(c.expiry);
    if (rank[s] > rank[worst]) worst = s;
    const d = daysUntil(c.expiry);
    if (d !== null && d < minD) minD = d;
  }
  return { status: worst, minDays: minD === Infinity ? null : minD };
}
function vendorName(id) { return (DB().vendors.find((v) => v.id === id) || {}).name || '—'; }
function pill(status) {
  const map = { current: 'current', expiring: 'expiring', expiring30: 'expiring30', expired: 'expired', missing: 'missing', pending: 'pending', active: 'active', used: 'used', revoked: 'revoked' };
  const labels = { current: 'Current', expiring: 'Expiring ≤60d', expiring30: 'Expiring ≤30d', expired: 'Expired', missing: 'Missing docs', pending: 'Pending review', active: 'Active', used: 'Used', revoked: 'Revoked' };
  return `<span class="pill ${map[status] || status}">${labels[status] || esc(status)}</span>`;
}

/* ---------------- vendors ---------------- */
function renderVendors() {
  const q = ($('#vendorSearch').value || '').toLowerCase();
  const list = DB().vendors.filter((v) =>
    (v.name + ' ' + (v.contact || '') + ' ' + (v.email || '') + ' ' + (v.project || '')).toLowerCase().includes(q));
  $('#vendorList').innerHTML = list.map((v) => {
    const vs = vendorStatus(v.id);
    const certN = vendorCerts(v.id).length;
    return `<div class="item">${pill(vs.status)}
      <div class="grow"><div class="t">${esc(v.name)}</div>
      <div class="s">${esc(v.contact || '')}${v.email ? ' · ' + esc(v.email) : ''}${v.phone ? ' · ' + esc(v.phone) : ''}${v.project ? ' · 📁 ' + esc(v.project) : ''} · ${certN} cert${certN === 1 ? '' : 's'}</div></div>
      <div class="acts">
        <button class="btn small" onclick="openCertFor('${v.id}')">+ Cert</button>
        <button class="btn small" onclick="editVendor('${v.id}')">Edit</button>
        <button class="btn small" onclick="delVendor('${v.id}')" style="color:#b91c1c">Delete</button>
      </div></div>`;
  }).join('') || `<div class="empty">No vendors yet. <button class="btn small primary" onclick="document.getElementById('btnAddVendor').click()">Add your first vendor</button></div>`;
  const opts = DB().vendors.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('');
  $('#linkVendor').innerHTML = opts || '<option value="">— add a vendor first —</option>';
  $('#cVendor').innerHTML = opts || '<option value="">— add a vendor first —</option>';
}
$('#vendorSearch').addEventListener('input', renderVendors);

function openVendorModal(v) {
  $('#vendorModalTitle').textContent = v ? 'Edit vendor' : 'Add vendor';
  $('#vId').value = v ? v.id : '';
  $('#vName').value = v ? v.name : ''; $('#vContact').value = v ? v.contact || '' : '';
  $('#vEmail').value = v ? v.email || '' : ''; $('#vPhone').value = v ? v.phone || '' : '';
  $('#vProject').value = v ? v.project || '' : ''; $('#vNotes').value = v ? v.notes || '' : '';
  $('#vendorModal').hidden = false;
  setTimeout(() => $('#vName').focus(), 50);
}
$('#btnAddVendor').onclick = () => openVendorModal(null);
window.editVendor = (id) => openVendorModal(DB().vendors.find((v) => v.id === id));
$('#vendorForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const id = $('#vId').value;
  const data = { name: $('#vName').value.trim(), contact: $('#vContact').value.trim(), email: $('#vEmail').value.trim(), phone: $('#vPhone').value.trim(), project: $('#vProject').value.trim(), notes: $('#vNotes').value.trim() };
  if (!data.name) return toast('Company name is required.');
  if (id) {
    Object.assign(DB().vendors.find((v) => v.id === id), data);
    audit('vendor.edit', data.name, `Updated ${data.name}`);
    toast('Vendor updated.');
  } else {
    DB().vendors.push({ id: uid(), ...data, createdAt: new Date().toISOString() });
    audit('vendor.add', data.name, `Added ${data.name}`);
    toast('Vendor added.');
  }
  store.save(); $('#vendorModal').hidden = true; renderAll();
});
window.delVendor = (id) => {
  const v = DB().vendors.find((x) => x.id === id); if (!v) return;
  const n = vendorCerts(id).length;
  if (!confirm(`Delete "${v.name}" and its ${n} certificate(s)? This cannot be undone.`)) return;
  DB().vendors = DB().vendors.filter((x) => x.id !== id);
  DB().certs = DB().certs.filter((c) => c.vendorId !== id);
  DB().pending = DB().pending.filter((p) => p.vendorId !== id);
  DB().links = DB().links.filter((l) => l.vendorId !== id);
  audit('vendor.delete', v.name, `Deleted ${v.name} (+${n} certs)`);
  store.save(); renderAll(); toast('Vendor deleted.');
};

/* ---------------- CSV ---------------- */
function csvEsc(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralize spreadsheet formula injection
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function parseCSV(text) {
  text = String(text);
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // strip BOM
  const rows = []; let row = [], cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('#btnImport').onclick = () => $('#csvFile').click();
$('#csvFile').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const rows = parseCSV(String(rd.result));
      if (rows.length < 2) throw new Error('empty');
      const headers = rows[0].map((h) => String(h).toLowerCase().trim());
      const idx = (names) => headers.findIndex((h) => names.includes(h));
      const iName = idx(['name', 'company', 'vendor', 'vendor name']);
      if (iName < 0) throw new Error('need a "name" column');
      const iContact = idx(['contact', 'contact name', 'contact_name']);
      const iEmail = idx(['email', 'contact email', 'contact_email']);
      const iPhone = idx(['phone', 'contact phone', 'contact_phone']);
      const iProj = idx(['project', 'property', 'site']);
      const iNotes = idx(['notes', 'note']);
      let added = 0, skipped = 0;
      for (const r of rows.slice(1)) {
        const name = (r[iName] || '').trim();
        if (!name) { skipped++; continue; }
        DB().vendors.push({ id: uid(), name, contact: iContact >= 0 ? (r[iContact] || '').trim() : '', email: iEmail >= 0 ? (r[iEmail] || '').trim() : '', phone: iPhone >= 0 ? (r[iPhone] || '').trim() : '', project: iProj >= 0 ? (r[iProj] || '').trim() : '', notes: iNotes >= 0 ? (r[iNotes] || '').trim() : '', createdAt: new Date().toISOString() });
        added++;
      }
      audit('vendor.import', 'CSV', `Imported ${added} vendor(s), skipped ${skipped}`);
      store.save(); renderAll();
      toast(`Imported ${added} vendor(s)${skipped ? `, skipped ${skipped}` : ''}.`);
    } catch { toast('Import failed — CSV needs at least a "name" column.'); }
  };
  rd.readAsText(f); e.target.value = '';
});
$('#btnExportV').onclick = () => {
  const rows = [['name', 'contact', 'email', 'phone', 'project', 'notes'],
    ...DB().vendors.map((v) => [v.name, v.contact, v.email, v.phone, v.project, v.notes].map(csvEsc))];
  download('vendors-' + todayISO() + '.csv', rows.map((r) => r.join(',')).join('\n'), 'text/csv');
  audit('vendor.export', 'CSV', `Exported ${DB().vendors.length} vendor(s)`);
  store.save(); toast('Vendors exported.');
};
$('#btnExportC').onclick = () => {
  const rows = [['vendor', 'policy_type', 'carrier', 'policy_number', 'expiry_date', 'coverage', 'status', 'file'],
    ...DB().certs.map((c) => [vendorName(c.vendorId), c.type, c.carrier, c.policyNo, c.expiry, c.coverage, certStatus(c.expiry), c.fileName || ''].map(csvEsc))];
  download('certificates-' + todayISO() + '.csv', rows.map((r) => r.join(',')).join('\n'), 'text/csv');
  audit('cert.export', 'CSV', `Exported ${DB().certs.length} certificate(s)`);
  store.save(); toast('Certificates exported.');
};
$('#btnExportAudit').onclick = () => {
  const rows = [['timestamp', 'actor', 'action', 'entity', 'detail'],
    ...DB().audit.map((a) => [a.ts, a.actor, a.action, a.entity, a.detail].map(csvEsc))];
  download('audit-' + todayISO() + '.csv', rows.map((r) => r.join(',')).join('\n'), 'text/csv');
  toast('Audit log exported.');
};

/* ---------------- certificates ---------------- */
let certFilter = 'all', certEditId = null;

function certBucket(c) {
  // fine-grained bucket for the ≤30d split
  const d = daysUntil(c.expiry);
  if (d === null) return 'missing';
  if (d < 0) return 'expired';
  if (d <= 30) return 'expiring30';
  if (d <= 60) return 'expiring';
  return 'current';
}
function renderCerts() {
  const list = DB().certs
    .filter((c) => certFilter === 'all' || certBucket(c) === certFilter)
    .sort((a, b) => (daysUntil(a.expiry) ?? 99999) - (daysUntil(b.expiry) ?? 99999));
  $('#certList').innerHTML = list.map((c) => {
    const d = daysUntil(c.expiry), b = certBucket(c);
    return `<div class="item">${pill(b)}
      <div class="grow"><div class="t">${esc(vendorName(c.vendorId))} — ${esc(c.type)}</div>
      <div class="s">Expires ${esc(fmtDate(c.expiry))} (${daysLabel(d)})${c.policyNo ? ' · #' + esc(c.policyNo) : ''}${c.carrier ? ' · ' + esc(c.carrier) : ''}${c.coverage ? ' · ' + esc(c.coverage) : ''}</div>
      ${c.fileName ? `<div class="s"><a class="pdf-link" href="${esc(c.fileDataUrl)}" target="_blank" rel="noopener">📄 ${esc(c.fileName)}</a></div>` : ''}</div>
      <div class="acts">
        <button class="btn small" onclick="editCert('${c.id}')">Edit</button>
        <button class="btn small" onclick="delCert('${c.id}')" style="color:#b91c1c">Delete</button>
      </div></div>`;
  }).join('') || '<div class="empty">No certificates match this filter.</div>';
}
$$('#certChips .chip').forEach((ch) => ch.addEventListener('click', () => {
  $$('#certChips .chip').forEach((x) => x.classList.remove('active'));
  ch.classList.add('active'); certFilter = ch.dataset.f; renderCerts();
}));

function openCertModal(vendorId, cert) {
  certEditId = cert ? cert.id : null;
  if (!DB().vendors.length) { toast('Add a vendor first.'); return; }
  $('#cVendor').value = vendorId || (cert ? cert.vendorId : DB().vendors[0].id);
  $('#cType').value = cert ? cert.type : 'General Liability';
  $('#cCarrier').value = cert ? cert.carrier || '' : '';
  $('#cPolicyNo').value = cert ? cert.policyNo || '' : '';
  $('#cExpiry').value = cert ? cert.expiry : '';
  $('#cCoverage').value = cert ? cert.coverage || '' : '';
  $('#cFile').value = '';
  $('#certModal').hidden = false;
}
$('#btnAddCert').onclick = () => openCertModal(null, null);
window.openCertFor = (vendorId) => openCertModal(vendorId, null);
window.editCert = (id) => openCertModal(null, DB().certs.find((c) => c.id === id));

function readFileAsDataURL(file) {
  return new Promise((res, rej) => {
    const rd = new FileReader();
    rd.onload = () => res(rd.result);
    rd.onerror = rej;
    rd.readAsDataURL(file);
  });
}
$('#certForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const expiry = $('#cExpiry').value;
  if (!expiry) return toast('Expiry date is required.');
  if (!$('#cVendor').value) return toast('Choose a vendor.');
  let fileName = '', fileDataUrl = '';
  const f = $('#cFile').files[0];
  if (f) {
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) return toast('Only PDF files are accepted.');
    if (f.size > 4 * 1024 * 1024) return toast('PDF must be under 4 MB (browser storage limit).');
    try { fileDataUrl = await readFileAsDataURL(f); fileName = f.name; }
    catch { return toast('Could not read the PDF file.'); }
  }
  const data = { vendorId: $('#cVendor').value, type: $('#cType').value, carrier: $('#cCarrier').value.trim(), policyNo: $('#cPolicyNo').value.trim(), expiry, coverage: $('#cCoverage').value.trim() };
  if (certEditId) {
    const c = DB().certs.find((x) => x.id === certEditId);
    Object.assign(c, data);
    if (fileDataUrl) { c.fileName = fileName; c.fileDataUrl = fileDataUrl; }
    audit('cert.edit', vendorName(c.vendorId), `Updated ${c.type} cert (exp ${c.expiry})`);
    toast('Certificate updated.');
  } else {
    DB().certs.push({ id: uid(), ...data, fileName, fileDataUrl, createdAt: new Date().toISOString() });
    audit('cert.add', vendorName(data.vendorId), `Added ${data.type} cert, expires ${data.expiry}${fileName ? ' + PDF' : ''}`);
    toast('Certificate saved — confirm the expiry date from the document.');
  }
  certEditId = null;
  store.save(); $('#certModal').hidden = true; renderAll();
});
window.delCert = (id) => {
  const c = DB().certs.find((x) => x.id === id); if (!c) return;
  if (!confirm(`Delete the ${c.type} certificate for ${vendorName(c.vendorId)}?`)) return;
  DB().certs = DB().certs.filter((x) => x.id !== id);
  audit('cert.delete', vendorName(c.vendorId), `Deleted ${c.type} cert (exp ${c.expiry})`);
  store.save(); renderAll(); toast('Certificate deleted.');
};

/* ---------------- dashboard ---------------- */
function bucketize() {
  // disjoint vendor buckets: expired > expiring30 (0-30d) > expiring60 (31-60d) > current > missing
  const b = { current: 0, expiring60: 0, expiring30: 0, expired: 0, missing: 0 };
  for (const v of DB().vendors) {
    const vs = vendorStatus(v.id);
    if (vs.status === 'missing') { b.missing++; continue; }
    if (vs.status === 'expired') { b.expired++; continue; }
    if (vs.minDays !== null && vs.minDays <= 30) { b.expiring30++; continue; }
    if (vs.status === 'expiring') { b.expiring60++; continue; }
    b.current++;
  }
  return b;
}
function renderDashboard() {
  const b = bucketize();
  const total = DB().vendors.length;
  $('#buckets').innerHTML = `
    <div class="bucket ok"><div class="n">${b.current}</div><div class="l">Current</div><div class="r">&gt;60 days to expiry</div></div>
    <div class="bucket warn"><div class="n">${b.expiring60}</div><div class="l">Expiring ≤60d</div><div class="r">31–60 days left</div></div>
    <div class="bucket orange"><div class="n">${b.expiring30}</div><div class="l">Expiring ≤30d</div><div class="r">0–30 days left</div></div>
    <div class="bucket bad"><div class="n">${b.expired}</div><div class="l">Expired</div><div class="r">action required</div></div>
    <div class="bucket gray"><div class="n">${b.missing}</div><div class="l">Missing docs</div><div class="r">no certificate on file</div></div>`;

  const rank = { expired: 0, expiring30: 1, expiring: 2, missing: 3 };
  const att = DB().certs
    .map((c) => ({ c, b: certBucket(c) }))
    .filter((x) => x.b !== 'current')
    .sort((a, b2) => (rank[a.b] - rank[b2.b]) || ((daysUntil(a.c.expiry) ?? 9999) - (daysUntil(b2.c.expiry) ?? 9999)))
    .slice(0, 12);
  const missing = DB().vendors.filter((v) => vendorStatus(v.id).status === 'missing').slice(0, 6);
  $('#attentionList').innerHTML =
    att.map((x) => `<div class="item">${pill(x.b)}<div class="grow"><div class="t">${esc(vendorName(x.c.vendorId))}</div><div class="s">${esc(x.c.type)} · expires ${esc(fmtDate(x.c.expiry))} (${daysLabel(daysUntil(x.c.expiry))})</div></div></div>`).join('') +
    missing.map((v) => `<div class="item">${pill('missing')}<div class="grow"><div class="t">${esc(v.name)}</div><div class="s">No certificate on file</div></div><div class="acts"><button class="btn small" onclick="openCertFor('${v.id}')">+ Cert</button></div></div>`).join('') ||
    '<div class="empty">All clear — nothing needs attention. 🎉</div>';

  const due = computeDueReminders().slice(0, 5);
  $('#dashReminders').innerHTML = due.map(reminderHTML).join('') ||
    '<div class="empty">No reminders due today.</div>';
  $('#countReminders').textContent = computeDueReminders().length || '';
  $('#countPending').textContent = DB().pending.length || '';
}

/* ---------------- reminder engine ---------------- */
function handledBuckets(certId) {
  return Object.keys(DB().remindersDone)
    .filter((k) => k.startsWith(certId + ':'))
    .map((k) => Number(k.split(':')[1]));
}
function computeDueReminders() {
  const out = [];
  for (const c of DB().certs) {
    const due = dueBuckets(c.expiry, handledBuckets(c.id));
    for (const b of due) out.push({ cert: c, bucket: b, days: daysUntil(c.expiry) });
  }
  out.sort((a, b) => a.days - b.days);
  return out;
}
function reminderHTML(r) {
  const v = vendorName(r.cert.vendorId);
  const overdue = r.days < 0;
  return `<div class="rem${overdue ? ' overdue' : ''}">
    <div class="rt">${overdue ? '🔴' : '🟡'} ${esc(v)} — ${esc(r.cert.type)}</div>
    <div class="rs"><b>${esc(bucketLabel(r.bucket))}</b> · expires ${esc(fmtDate(r.cert.expiry))} (${daysLabel(r.days)})${r.cert.carrier ? ' · ' + esc(r.cert.carrier) : ''}</div>
    <div class="row gap">
      <button class="btn small primary" onclick="reminderAct('${r.cert.id}',${r.bucket},'sent')">✓ Mark sent</button>
      <button class="btn small" onclick="reminderAct('${r.cert.id}',${r.bucket},'dismissed')">Dismiss</button>
    </div></div>`;
}
function renderReminders() {
  const due = computeDueReminders();
  $('#reminderList').innerHTML = due.map(reminderHTML).join('') ||
    '<div class="empty">No reminders due. The engine re-checks every time you open the app — reminders fire at 60, 30 and 7 days before expiry, plus 1/7/14/30 days overdue.</div>';
}
window.reminderAct = (certId, bucket, action) => {
  DB().remindersDone[`${certId}:${bucket}`] = { action, ts: new Date().toISOString() };
  const c = DB().certs.find((x) => x.id === certId);
  audit('reminder.' + action, vendorName(c ? c.vendorId : ''), `${bucketLabel(bucket)} for ${c ? c.type : 'cert'} ${action}`);
  store.save(); renderAll();
  toast(action === 'sent' ? 'Marked as sent.' : 'Reminder dismissed.');
};

/* ---------------- upload links ---------------- */
function linkStatus(l) {
  if (l.revoked) return 'revoked';
  if (l.usedAt) return 'used';
  if (new Date(l.expiresAt) < new Date()) return 'expired';
  return 'active';
}
function uploadPageURL(token) {
  const base = location.href.split(/[?#]/)[0].replace(/index\.html?$/, '');
  return base + 'upload.html?token=' + token;
}
$('#btnMakeLink').onclick = () => {
  const vendorId = $('#linkVendor').value;
  if (!vendorId) return toast('Add a vendor first.');
  const token = makeToken();
  const expiresAt = new Date(Date.now() + 14 * 86400000).toISOString();
  DB().links.unshift({ token, vendorId, createdAt: new Date().toISOString(), expiresAt, usedAt: null, revoked: false });
  audit('link.create', vendorName(vendorId), `Upload link created, expires ${expiresAt.slice(0, 10)}`);
  store.save(); renderAll();
  const url = uploadPageURL(token);
  const box = $('#linkResult');
  box.hidden = false;
  box.innerHTML = `<b>Share this link with ${esc(vendorName(vendorId))}</b> (expires ${esc(expiresAt.slice(0, 10))}, single use):<br>
    <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a><br><br>
    <button class="btn small primary" id="copyLinkBtn">📋 Copy link</button>`;
  $('#copyLinkBtn').onclick = async () => {
    try { await navigator.clipboard.writeText(url); toast('Link copied.'); }
    catch { toast('Copy failed — long-press the link to copy.'); }
  };
};
function renderLinks() {
  $('#linkList').innerHTML = DB().links.map((l) => {
    const st = linkStatus(l);
    return `<div class="item">${pill(st)}
      <div class="grow"><div class="t">${esc(vendorName(l.vendorId))}</div>
      <div class="s">Created ${esc(fmtDate(l.createdAt.slice(0, 10)))} · expires ${esc(fmtDate(l.expiresAt.slice(0, 10)))}${l.usedAt ? ' · used ' + esc(fmtDate(l.usedAt.slice(0, 10))) : ''}</div>
      ${st === 'active' ? `<div class="s"><a class="pdf-link" href="${esc(uploadPageURL(l.token))}" target="_blank" rel="noopener">Open link ↗</a></div>` : ''}</div>
      <div class="acts">${st === 'active' ? `<button class="btn small" onclick="revokeLink('${l.token}')" style="color:#b91c1c">Revoke</button>` : ''}</div>
    </div>`;
  }).join('') || '<div class="empty">No upload links issued yet.</div>';
}
window.revokeLink = (token) => {
  const l = DB().links.find((x) => x.token === token); if (!l) return;
  if (!confirm('Revoke this upload link? The vendor will no longer be able to use it.')) return;
  l.revoked = true;
  audit('link.revoke', vendorName(l.vendorId), 'Upload link revoked');
  store.save(); renderAll(); toast('Link revoked.');
};

/* ---------------- pending review ---------------- */
function renderPending() {
  $('#pendingList').innerHTML = DB().pending.map((p) => `
    <div class="item">${pill('pending')}
      <div class="grow"><div class="t">${esc(vendorName(p.vendorId))} — ${esc(p.type)}</div>
      <div class="s">Submitted ${esc(fmtDate((p.submittedAt || '').slice(0, 10)))} · expires ${esc(fmtDate(p.expiry))} (${daysLabel(daysUntil(p.expiry))})${p.policyNo ? ' · #' + esc(p.policyNo) : ''}${p.carrier ? ' · ' + esc(p.carrier) : ''}${p.coverage ? ' · ' + esc(p.coverage) : ''}</div>
      ${p.fileName ? `<div class="s">📄 <a class="pdf-link" href="${esc(p.fileDataUrl)}" target="_blank" rel="noopener">${esc(p.fileName)}</a> — <b>verify the expiry date against this PDF</b></div>` : '<div class="s" style="color:#b91c1c">No PDF attached</div>'}</div>
      <div class="acts">
        <button class="btn small primary" onclick="approvePending('${p.id}')">✓ Approve</button>
        <button class="btn small" onclick="rejectPending('${p.id}')" style="color:#b91c1c">Reject</button>
      </div></div>`).join('') ||
    '<div class="empty">Nothing waiting for review. Vendor submissions from upload links will appear here.</div>';
}
window.approvePending = (id) => {
  const p = DB().pending.find((x) => x.id === id); if (!p) return;
  DB().certs.push({ id: uid(), vendorId: p.vendorId, type: p.type, carrier: p.carrier, policyNo: p.policyNo, expiry: p.expiry, coverage: p.coverage, fileName: p.fileName, fileDataUrl: p.fileDataUrl, createdAt: new Date().toISOString() });
  DB().pending = DB().pending.filter((x) => x.id !== id);
  audit('pending.approve', vendorName(p.vendorId), `Approved ${p.type} cert, expires ${p.expiry}`);
  store.save(); renderAll(); toast('Certificate approved and activated.');
};
window.rejectPending = (id) => {
  const p = DB().pending.find((x) => x.id === id); if (!p) return;
  if (!confirm(`Reject the ${p.type} submission from ${vendorName(p.vendorId)}?`)) return;
  DB().pending = DB().pending.filter((x) => x.id !== id);
  audit('pending.reject', vendorName(p.vendorId), `Rejected ${p.type} submission`);
  store.save(); renderAll(); toast('Submission rejected.');
};

/* ---------------- audit log ---------------- */
function renderAudit() {
  $('#auditList').innerHTML = DB().audit.slice(0, 200).map((a) => `
    <div class="item"><div class="grow">
      <div class="t">${esc(a.action)}${a.entity ? ' — ' + esc(a.entity) : ''}</div>
      <div class="s">${a.detail ? esc(a.detail) + ' · ' : ''}${esc(a.actor)}</div></div>
      <div class="audit-ts">${esc(new Date(a.ts).toLocaleString())}</div>
    </div>`).join('') || '<div class="empty">No audit entries yet.</div>';
}

/* ---------------- settings ---------------- */
function renderSettings() {
  $('#setEmail').value = DB().settings.notifyEmail || '';
  $('#setCompany').value = DB().settings.company || '';
}
$('#setSave').onclick = () => {
  DB().settings.notifyEmail = $('#setEmail').value.trim();
  DB().settings.company = $('#setCompany').value.trim();
  audit('settings.save', '', `Notification email: ${DB().settings.notifyEmail || '(none)'}`);
  store.save(); toast('Settings saved.');
};
$('#btnBackup').onclick = () => {
  download('vendorproof-backup-' + todayISO() + '.json', JSON.stringify(DB(), null, 2), 'application/json');
  toast('Backup downloaded.');
};
$('#btnRestoreBtn').onclick = () => $('#restoreFile').click();
$('#restoreFile').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const j = JSON.parse(rd.result);
      if (!j || !Array.isArray(j.vendors) || !Array.isArray(j.certs)) throw new Error('bad file');
      store.data = j; store.load(); store.save();
      audit('data.restore', '', 'Restored from backup file');
      store.save(); renderAll(); toast('Backup restored.');
    } catch { toast('Restore failed — not a valid backup file.'); }
  };
  rd.readAsText(f); e.target.value = '';
});
$('#btnWipe').onclick = () => {
  if (!confirm('Delete ALL vendors, certificates, links and history? Export a backup first!')) return;
  if (!confirm('Really wipe everything? This cannot be undone.')) return;
  store.reset(); renderAll(); toast('All data wiped.');
};
$('#btnDemo').onclick = () => {
  if (DB().vendors.length && !confirm('Load demo data on top of your existing data?')) return;
  const d = (days) => { const t = new Date(); t.setDate(t.getDate() + days); return t.toISOString().slice(0, 10); };
  const demo = [
    { name: 'Acme Plumbing Co.', contact: 'Ravi Nair', email: 'ravi@acmeplumbing.example', phone: '555-0101', project: 'Maple Heights', exp: -12, type: 'General Liability' },
    { name: 'BrightSpark Electric', contact: 'Dana Cole', email: 'dana@brightspark.example', phone: '555-0102', project: 'Maple Heights', exp: 18, type: 'General Liability' },
    { name: 'GreenScape Landscaping', contact: 'Leo Park', email: 'leo@greenscape.example', phone: '555-0103', project: 'Cedar Court', exp: 45, type: 'Commercial Auto' },
    { name: 'Summit Roofing LLC', contact: 'Mia Torres', email: 'mia@summitroof.example', phone: '555-0104', project: 'Cedar Court', exp: 200, type: 'Workers Compensation' },
    { name: 'Northline HVAC', contact: 'Sam Reed', email: 'sam@northline.example', phone: '555-0105', project: 'Maple Heights', exp: null, type: null },
  ];
  for (const x of demo) {
    const id = uid();
    DB().vendors.push({ id, name: x.name, contact: x.contact, email: x.email, phone: x.phone, project: x.project, notes: 'Demo data', createdAt: new Date().toISOString() });
    if (x.exp !== null) DB().certs.push({ id: uid(), vendorId: id, type: x.type, carrier: 'Demo Mutual', policyNo: 'DEMO-' + Math.floor(Math.random() * 9000 + 1000), expiry: d(x.exp), coverage: '$1M per occurrence / $2M aggregate', fileName: '', fileDataUrl: '', createdAt: new Date().toISOString() });
  }
  audit('data.demo', '', 'Loaded demo dataset');
  store.save(); renderAll(); toast('Demo data loaded — delete it anytime from Settings.');
};

/* ---------------- boot ---------------- */
function renderAll() {
  renderDashboard(); renderVendors(); renderCerts(); renderPending(); renderLinks(); renderReminders(); renderAudit(); renderSettings();
}
store.load();
renderAll();
