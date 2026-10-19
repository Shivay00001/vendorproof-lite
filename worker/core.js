/**
 * VendorProof Lite — core business logic (pure, no I/O).
 * Shared by the Cloudflare Worker and unit tests.
 *
 * LEGAL: this module NEVER judges coverage sufficiency. Status is a
 * date-arithmetic label only. Humans confirm all dates.
 */

export const REMINDER_SCHEDULE = [60, 30, 7]; // days before expiry
export const OVERDUE_FOLLOWUPS = [-1, -7, -14, -30]; // days after expiry

/**
 * Compute certificate status from expiry date.
 * @param {string|null} expiryDate ISO date (YYYY-MM-DD) or null
 * @param {Date} [now]
 * @returns {'current'|'expiring'|'expired'|'missing'}
 */
export function certStatus(expiryDate, now = new Date()) {
  if (!expiryDate) return 'missing';
  const today = startOfDay(now);
  const exp = startOfDay(new Date(expiryDate + 'T00:00:00Z'));
  if (isNaN(exp.getTime())) return 'missing';
  const diffDays = Math.round((exp - today) / 86400000);
  if (diffDays < 0) return 'expired';
  if (diffDays <= 60) return 'expiring';
  return 'current';
}

/** Days until expiry. Negative = overdue. null when no date. */
export function daysUntil(expiryDate, now = new Date()) {
  if (!expiryDate) return null;
  const today = startOfDay(now);
  const exp = startOfDay(new Date(expiryDate + 'T00:00:00Z'));
  if (isNaN(exp.getTime())) return null;
  return Math.round((exp - today) / 86400000);
}

/**
 * Which reminder buckets are due for a certificate, given already-sent buckets.
 * Returns array of days_before values that should be sent today.
 */
export function dueReminders(expiryDate, sentBuckets, now = new Date()) {
  const d = daysUntil(expiryDate, now);
  if (d === null) return [];
  const sent = new Set((sentBuckets || []).map(Number));
  const due = [];
  for (const b of REMINDER_SCHEDULE) {
    if (d <= b && d >= 0 && !sent.has(b)) due.push(b);
  }
  // overdue follow-ups: send once each threshold is crossed
  for (const b of OVERDUE_FOLLOWUPS) {
    if (d <= b && !sent.has(b)) due.push(b);
  }
  return due;
}

/** Vendor-level rollup status: worst of its certificates, or 'missing'. */
export function vendorStatus(certificates, now = new Date()) {
  if (!certificates || certificates.length === 0) return 'missing';
  const rank = { current: 0, expiring: 1, expired: 2, missing: 3 };
  let worst = 'current';
  for (const c of certificates) {
    const s = certStatus(c.expiry_date, now);
    if (rank[s] > rank[worst]) worst = s;
  }
  return worst;
}

export function dashboardCounts(vendors, certificates, now = new Date()) {
  const counts = { current: 0, expiring: 0, expired: 0, missing: 0, total: vendors.length };
  for (const v of vendors) {
    const certs = certificates.filter((c) => c.vendor_id === v.id);
    counts[vendorStatus(certs, now)]++;
  }
  return counts;
}

/** Generate a random upload token (URL-safe). */
export function makeToken(bytes = 24) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  const buf = new Uint8Array(bytes);
  // works in browser, worker, node>=19
  (globalThis.crypto || require('crypto').webcrypto).getRandomValues(buf);
  for (const b of buf) out += chars[b % 64];
  return out;
}

/** Parse CSV text into rows. Handles quotes + commas. Returns {headers, rows}. */
export function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip UTF-8 BOM
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  if (rows.length === 0) return { headers: [], rows: [] };
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  return { headers, rows: rows.slice(1) };
}

/** Map a CSV row to a vendor object using flexible header matching. */
export function rowToVendor(headers, row) {
  const get = (...names) => {
    for (const n of names) {
      const i = headers.indexOf(n);
      if (i !== -1 && row[i] !== undefined) return row[i].trim();
    }
    return '';
  };
  return {
    name: get('name', 'vendor', 'vendor name', 'company'),
    contact_name: get('contact name', 'contact', 'contact person'),
    contact_email: get('contact email', 'email', 'e-mail'),
    contact_phone: get('contact phone', 'phone', 'telephone'),
    project: get('project', 'job', 'site'),
    notes: get('notes', 'note'),
  };
}

/** Serialize vendors to CSV. Guards against spreadsheet formula injection. */
export function toCSV(vendors) {
  const esc = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralize formula injection
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const header = 'name,contact_name,contact_email,contact_phone,project,notes';
  const lines = vendors.map((v) =>
    [v.name, v.contact_name, v.contact_email, v.contact_phone, v.project, v.notes].map(esc).join(',')
  );
  return [header, ...lines].join('\n');
}

/** Validate vendor payload. Returns array of error strings (empty = ok). */
export function validateVendor(v) {
  const errs = [];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['Invalid vendor payload.'];
  const str = (k) => v[k];
  if (typeof str('name') !== 'string' || !str('name').trim()) errs.push('Vendor name is required.');
  else if (str('name').trim().length > 200) errs.push('Vendor name must be under 200 characters.');
  if (str('contact_name') !== undefined && str('contact_name') !== null && String(str('contact_name')).length > 200)
    errs.push('Contact name must be under 200 characters.');
  if (str('contact_email') !== undefined && str('contact_email') !== null && String(str('contact_email')).trim() !== '') {
    const em = String(str('contact_email')).trim();
    if (em.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) errs.push('Contact email looks invalid.');
  }
  if (str('contact_phone') !== undefined && str('contact_phone') !== null && String(str('contact_phone')).trim() !== '') {
    const ph = String(str('contact_phone')).trim();
    if (ph.length > 40 || !/^[+()\-.\s\d]+$/.test(ph)) errs.push('Contact phone looks invalid.');
  }
  if (str('project') !== undefined && str('project') !== null && String(str('project')).length > 200)
    errs.push('Project must be under 200 characters.');
  if (str('notes') !== undefined && str('notes') !== null && String(str('notes')).length > 2000)
    errs.push('Notes must be under 2000 characters.');
  return errs;
}

/** Strict YYYY-MM-DD check: rejects rollover dates like 2026-02-30. */
export function isValidISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Validate certificate payload. */
export function validateCertificate(c) {
  const errs = [];
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['Invalid certificate payload.'];
  if (!c.vendor_id || !UUID_RE.test(String(c.vendor_id))) errs.push('A valid vendor is required.');
  if (!c.expiry_date) errs.push('Expiry date is required.');
  else if (!isValidISODate(c.expiry_date))
    errs.push('Expiry date must be a real calendar date (YYYY-MM-DD).');
  const cap = (k, n, label) => {
    if (c[k] !== undefined && c[k] !== null && String(c[k]).length > n)
      errs.push(`${label} must be under ${n} characters.`);
  };
  cap('policy_type', 60, 'Policy type');
  cap('policy_number', 80, 'Policy number');
  cap('carrier', 120, 'Carrier');
  cap('coverage_minimum', 200, 'Coverage minimum');
  cap('file_name', 255, 'File name');
  return errs;
}

/** Plan limits. */
export const PLANS = {
  free: { label: 'Free', vendor_limit: 10, price: 0 },
  pro: { label: 'Pro', vendor_limit: 100, price: 49 },
  team: { label: 'Team', vendor_limit: 500, price: 99 },
};

export function canAddVendor(planTier, currentCount) {
  const plan = PLANS[planTier] || PLANS.free;
  return currentCount < plan.vendor_limit;
}

function startOfDay(d) {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x;
}
