/**
 * VendorProof Lite — Cloudflare Worker
 * REST API + daily reminder cron (Resend email).
 *
 * Env bindings:
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY (secrets)
 *   RESEND_API_KEY (secret), REMINDER_FROM (e.g. reminders@visionquantech.com)
 *   OWNER_EMAIL (who receives owner-side reminders)
 *   APP_BASE_URL (public URL for vendor upload links)
 *
 * LEGAL: this app tracks dates and sends reminders. It NEVER judges whether
 * coverage is sufficient. Every email/UI carries the disclaimer.
 */

import {
  certStatus, daysUntil, dueReminders, vendorStatus, dashboardCounts,
  makeToken, parseCSV, rowToVendor, toCSV,
  validateVendor, validateCertificate, canAddVendor, PLANS, UUID_RE,
} from './core.js';

const DISCLAIMER = 'VendorProof Lite tracks certificate dates and sends reminders. It does not determine whether coverage is sufficient — always confirm with the vendor and your own records.';
const TOKEN_RE = /^[A-Za-z0-9\-_]{16,64}$/;
const UUID_PATH_RE = /^[0-9a-fA-F-]{36}$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------------- Supabase REST helper ---------------- */
function sb(env, path, opts = {}) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(opts.headers || {}),
    },
  });
}
const q = (o) => new URLSearchParams(o).toString();

async function sbJson(env, path, opts) {
  const r = await sb(env, path, opts);
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

function storageHeaders(env) {
  return {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    'Content-Type': 'application/json',
  };
}

async function audit(env, actor, action, entity, entity_id, details) {
  try {
    await sbJson(env, 'audit_log', {
      method: 'POST',
      body: JSON.stringify([{ actor, action, entity, entity_id: String(entity_id || ''), details: details || {} }]),
    });
  } catch (e) { console.error('audit failed', e); }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const err = (message, status = 400) => json({ error: message }, status);

/** Parse JSON body, 400 on malformed input instead of a 500. */
async function readJson(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
  if (body !== null && typeof body !== 'object') throw new HttpError(400, 'JSON body must be an object.');
  return body || {};
}

/** Resolve plan tier safely — unknown/missing tiers fall back to free. */
function planFor(tier) {
  return PLANS[tier] || PLANS.free;
}
async function currentPlan(env) {
  const rows = await sbJson(env, 'settings?' + q({ select: 'value', key: 'eq.plan' }));
  const tier = rows?.[0]?.value?.tier;
  return { tier: PLANS[tier] ? tier : 'free', plan: planFor(tier) };
}
async function vendorCount(env) {
  return (await sbJson(env, 'vendors?' + q({ select: 'id', limit: 10000 }))).length;
}

/**
 * Validate a public upload token. Throws HttpError with an honest,
 * specific status: 400 missing/malformed, 404 unknown, 410 used/expired.
 */
async function getUploadToken(env, token) {
  if (!token) throw new HttpError(400, 'Upload token is required.');
  if (!TOKEN_RE.test(token)) throw new HttpError(404, 'Invalid upload link.');
  const rows = await sbJson(env, 'upload_tokens?' + q({ select: '*,vendors(name)', token: 'eq.' + token }));
  const t = rows?.[0];
  if (!t) throw new HttpError(404, 'Invalid upload link.');
  if (t.used_at) throw new HttpError(410, 'This upload link was already used.');
  if (new Date(t.expires_at) < new Date()) throw new HttpError(410, 'This upload link has expired.');
  return t;
}

function sanitizeFileName(name, fallback = 'coi.pdf') {
  const s = String(name || fallback).slice(0, 100).replace(/[^a-zA-Z0-9._-]/g, '_');
  return s || fallback;
}

/** Signed Storage upload URL for a namespaced object path. */
async function signedUploadUrl(env, objectPath) {
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/upload/sign/coi-docs/${objectPath}`, {
    method: 'POST',
    headers: storageHeaders(env),
    body: JSON.stringify({}),
  });
  if (!r.ok) throw new Error('storage sign failed: ' + (await r.text()));
  const { url: signedUrl } = await r.json();
  if (!signedUrl) throw new Error('storage sign returned no URL');
  return { signedUrl: env.SUPABASE_URL + signedUrl, objectPath };
}

/** Optional string field: coerce, trim, null when empty. */
const optStr = (v) => (v === undefined || v === null ? null : String(v).trim() || null);

/* ---------------- Resend ---------------- */
async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) { console.log('RESEND_API_KEY missing — skipping email to', to); return { skipped: true }; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.REMINDER_FROM || 'VendorProof <reminders@visionquantech.com>', to: [to], subject, html }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
  return r.json();
}

function reminderEmail(vendor, cert, daysBefore) {
  const d = daysUntil(cert.expiry_date);
  const when = d < 0 ? `expired ${-d} day(s) ago` : d === 0 ? 'expires TODAY' : `expires in ${d} day(s)`;
  return {
    subject: `COI ${d < 0 ? 'EXPIRED' : 'expiring'}: ${vendor.name} — ${cert.policy_type}`,
    html: `<p>Hi${vendor.contact_name ? ' ' + esc(vendor.contact_name) : ''},</p>
<p>This is an automated reminder from <b>VendorProof Lite</b>.</p>
<p><b>${esc(vendor.name)}</b>'s <b>${esc(cert.policy_type)}</b> certificate <b>${when}</b> (expiry: ${esc(cert.expiry_date)}).</p>
${cert.policy_number ? `<p>Policy #: ${esc(cert.policy_number)}</p>` : ''}
<p>Please upload a renewed certificate before the expiry date.</p>
<hr><p style="font-size:12px;color:#666">${DISCLAIMER}</p>`,
  };
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- Router ---------------- */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    try {
      // ---- dashboard ----
      if (path === '/api/dashboard' && method === 'GET') {
        const vendors = await sbJson(env, 'vendors?' + q({ select: 'id,name,project', order: 'name' }));
        const certs = await sbJson(env, 'certificates?' + q({ select: 'id,vendor_id,policy_type,expiry_date', order: 'expiry_date' }));
        return json({ counts: dashboardCounts(vendors, certs), disclaimer: DISCLAIMER });
      }

      // ---- vendors ----
      if (path === '/api/vendors' && method === 'GET') {
        const vendors = await sbJson(env, 'vendors?' + q({ select: '*', order: 'name' }));
        const certs = await sbJson(env, 'certificates?' + q({ select: 'id,vendor_id,policy_type,expiry_date' }));
        return json(vendors.map((v) => ({ ...v, status: vendorStatus(certs.filter((c) => c.vendor_id === v.id)) })));
      }
      if (path === '/api/vendors' && method === 'POST') {
        const body = await readJson(req);
        const errs = validateVendor(body);
        if (errs.length) return err(errs.join(' '));
        const { tier, plan } = await currentPlan(env);
        const count = await vendorCount(env);
        if (!canAddVendor(tier, count))
          return err(`Vendor limit reached for the ${plan.label} plan (${plan.vendor_limit} vendors). Upgrade to add more.`, 402);
        const [v] = await sbJson(env, 'vendors', { method: 'POST', body: JSON.stringify([{ name: body.name.trim(), contact_name: optStr(body.contact_name), contact_email: optStr(body.contact_email), contact_phone: optStr(body.contact_phone), project: optStr(body.project), notes: optStr(body.notes) }]) });
        await audit(env, 'owner', 'vendor.created', 'vendor', v.id, { name: v.name });
        return json(v, 201);
      }
      const vm = path.match(/^\/api\/vendors\/([0-9a-fA-F-]{36})$/);
      if (vm) {
        const id = vm[1];
        if (!UUID_PATH_RE.test(id) || !UUID_RE.test(id)) return err('Invalid vendor id.', 400);
        if (method === 'PUT') {
          const body = await readJson(req);
          const errs = validateVendor(body);
          if (errs.length) return err(errs.join(' '));
          const [v] = await sbJson(env, `vendors?${q({ id: 'eq.' + id })}`, { method: 'PATCH', body: JSON.stringify({ name: body.name.trim(), contact_name: optStr(body.contact_name), contact_email: optStr(body.contact_email), contact_phone: optStr(body.contact_phone), project: optStr(body.project), notes: optStr(body.notes), updated_at: new Date().toISOString() }) });
          if (!v) return err('Vendor not found.', 404);
          await audit(env, 'owner', 'vendor.updated', 'vendor', id, { name: body.name });
          return json(v);
        }
        if (method === 'DELETE') {
          const deleted = await sbJson(env, `vendors?${q({ id: 'eq.' + id })}`, { method: 'DELETE' });
          if (!deleted || !deleted.length) return err('Vendor not found.', 404);
          await audit(env, 'owner', 'vendor.deleted', 'vendor', id, {});
          return json({ ok: true });
        }
      }

      // ---- certificates ----
      if (path === '/api/certificates' && method === 'GET') {
        const vendorId = url.searchParams.get('vendor_id');
        const sel = q({ select: '*,vendors(name)', order: 'expiry_date' }) + (vendorId ? '&vendor_id=eq.' + vendorId : '');
        const certs = await sbJson(env, 'certificates?' + sel);
        return json(certs.map((c) => ({ ...c, status: certStatus(c.expiry_date), days_until: daysUntil(c.expiry_date) })));
      }
      if (path === '/api/certificates' && method === 'POST') {
        const body = await readJson(req);
        const errs = validateCertificate(body);
        if (errs.length) return err(errs.join(' '));
        const vs = await sbJson(env, 'vendors?' + q({ select: 'id', id: 'eq.' + body.vendor_id }));
        if (!vs.length) return err('Vendor not found.', 404);
        // Optional file reference from a signed upload (owner or vendor flow):
        // file_path is the Storage object path inside the private coi-docs bucket.
        let file_path = null;
        let file_url = body.file_url || null;
        if (body.objectPath) {
          const op = body.objectPath;
          if (typeof op !== 'string' || op.length > 300 || op.includes('..') || !op.startsWith(body.vendor_id + '/'))
            return err('Invalid file reference.', 400);
          file_path = op;
          file_url = null;
        }
        const [c] = await sbJson(env, 'certificates', { method: 'POST', body: JSON.stringify([{ vendor_id: body.vendor_id, policy_type: body.policy_type || 'General Liability', policy_number: body.policy_number || null, carrier: body.carrier || null, expiry_date: body.expiry_date, coverage_minimum: body.coverage_minimum || null, file_url, file_path, file_name: body.file_name || null, uploaded_by: body.uploaded_by || 'owner' }]) });
        await audit(env, body.uploaded_by === 'vendor' ? 'vendor' : 'owner', 'certificate.uploaded', 'certificate', c.id, { vendor_id: body.vendor_id, expiry_date: body.expiry_date, policy_type: body.policy_type });
        return json({ ...c, status: certStatus(c.expiry_date) }, 201);
      }
      const cm = path.match(/^\/api\/certificates\/([0-9a-fA-F-]{36})$/);
      if (cm && method === 'DELETE') {
        if (!UUID_RE.test(cm[1])) return err('Invalid certificate id.', 400);
        const deleted = await sbJson(env, `certificates?${q({ id: 'eq.' + cm[1] })}`, { method: 'DELETE' });
        if (!deleted || !deleted.length) return err('Certificate not found.', 404);
        await audit(env, 'owner', 'certificate.deleted', 'certificate', cm[1], {});
        return json({ ok: true });
      }
      // time-limited signed download for the private coi-docs bucket
      const dm = path.match(/^\/api\/certificates\/([0-9a-fA-F-]{36})\/download$/);
      if (dm && method === 'GET') {
        if (!UUID_RE.test(dm[1])) return err('Invalid certificate id.', 400);
        const rows = await sbJson(env, 'certificates?' + q({ select: 'id,file_path,file_url', id: 'eq.' + dm[1] }));
        const c = rows?.[0];
        if (!c) return err('Certificate not found.', 404);
        if (c.file_path) {
          const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/sign/coi-docs/${c.file_path}`, {
            method: 'POST',
            headers: storageHeaders(env),
            body: JSON.stringify({ expiresIn: 3600 }),
          });
          if (!r.ok) throw new Error('storage sign failed: ' + (await r.text()));
          const { signedURL } = await r.json();
          if (!signedURL) throw new Error('storage sign returned no URL');
          const full = signedURL.startsWith('http') ? signedURL : env.SUPABASE_URL + signedURL;
          return Response.redirect(full, 302);
        }
        if (c.file_url && /^https?:\/\//i.test(c.file_url)) return Response.redirect(c.file_url, 302);
        return err('No file stored for this certificate.', 404);
      }

      // ---- owner signed upload URL (no token; owner flow) ----
      if (path === '/api/upload-url' && method === 'POST') {
        const body = await readJson(req);
        const { vendor_id, file_name } = body;
        if (!vendor_id || !UUID_RE.test(String(vendor_id))) return err('A valid vendor_id is required.', 400);
        const vs = await sbJson(env, 'vendors?' + q({ select: 'id', id: 'eq.' + vendor_id }));
        if (!vs.length) return err('Vendor not found.', 404);
        const objectPath = `${vendor_id}/${Date.now()}-${sanitizeFileName(file_name)}`;
        const out = await signedUploadUrl(env, objectPath);
        await audit(env, 'owner', 'upload_url.created', 'vendor', vendor_id, { objectPath });
        return json(out);
      }

      // ---- vendor upload token ----
      if (path === '/api/upload-links' && method === 'POST') {
        const body = await readJson(req);
        const { vendor_id, days_valid = 14 } = body;
        if (!vendor_id || !UUID_RE.test(String(vendor_id))) return err('A valid vendor_id is required.', 400);
        const dv = Number(days_valid);
        if (!Number.isInteger(dv) || dv < 1 || dv > 60)
          return err('days_valid must be an integer between 1 and 60.', 400);
        const vs = await sbJson(env, 'vendors?' + q({ select: 'id', id: 'eq.' + vendor_id }));
        if (!vs.length) return err('Vendor not found.', 404);
        const token = makeToken();
        const expires_at = new Date(Date.now() + dv * 86400000).toISOString();
        await sbJson(env, 'upload_tokens', { method: 'POST', body: JSON.stringify([{ token, vendor_id, expires_at }]) });
        await audit(env, 'owner', 'upload_link.created', 'vendor', vendor_id, { expires_at });
        const base = (env.APP_BASE_URL || url.origin).replace(/\/$/, '');
        return json({ token, url: `${base}/upload.html?token=${token}`, expires_at }, 201);
      }
      // public: validate token
      if (path === '/api/public/token' && method === 'GET') {
        try {
          const t = await getUploadToken(env, url.searchParams.get('token'));
          return json({ vendor_name: t.vendors?.name || 'Vendor', expires_at: t.expires_at });
        } catch (e) {
          if (e instanceof HttpError) return err(e.message, e.status);
          throw e;
        }
      }
      // public: vendor gets a signed upload URL for their PDF
      if (path === '/api/public/upload-url' && method === 'POST') {
        try {
          const body = await readJson(req);
          const t = await getUploadToken(env, body.token);
          const objectPath = `${t.vendor_id}/${Date.now()}-${sanitizeFileName(body.file_name)}`;
          return json(await signedUploadUrl(env, objectPath));
        } catch (e) {
          if (e instanceof HttpError) return err(e.message, e.status);
          throw e;
        }
      }
      if (path === '/api/public/submit' && method === 'POST') {
        try {
          const body = await readJson(req);
          const t = await getUploadToken(env, body.token);
          const { policy_type, policy_number, carrier, expiry_date, coverage_minimum, objectPath, file_name } = body;
          const errs = validateCertificate({ vendor_id: t.vendor_id, expiry_date, policy_type, policy_number, carrier, coverage_minimum, file_name });
          if (errs.length) return err(errs.join(' '));
          if (!objectPath || typeof objectPath !== 'string' || objectPath.length > 300 ||
              objectPath.includes('..') || !objectPath.startsWith(t.vendor_id + '/'))
            return err('Invalid file reference. Upload the PDF first, then submit.', 400);
          // Atomic single-use claim: only the first submit wins the race.
          const nowIso = new Date().toISOString();
          const claimed = await sbJson(env, 'upload_tokens?' + q({ token: 'eq.' + body.token, used_at: 'is.null' }), {
            method: 'PATCH',
            body: JSON.stringify({ used_at: nowIso }),
          });
          if (!claimed.length) return err('This upload link was already used.', 410);
          let c;
          try {
            [c] = await sbJson(env, 'certificates', { method: 'POST', body: JSON.stringify([{ vendor_id: t.vendor_id, policy_type: policy_type || 'General Liability', policy_number: policy_number || null, carrier: carrier || null, expiry_date, coverage_minimum: coverage_minimum || null, file_url: null, file_path: objectPath, file_name: file_name || null, uploaded_by: 'vendor' }]) });
          } catch (e) {
            console.error('certificate save failed after token claim', e);
            return err('Certificate could not be saved. Ask the property manager for a new upload link.', 500);
          }
          await audit(env, 'vendor:' + String(body.token).slice(0, 8), 'certificate.uploaded', 'certificate', c.id, { vendor_id: t.vendor_id, expiry_date });
          return json({ ok: true, certificate_id: c.id, disclaimer: DISCLAIMER }, 201);
        } catch (e) {
          if (e instanceof HttpError) return err(e.message, e.status);
          throw e;
        }
      }

      // ---- CSV import / export ----
      if (path === '/api/import' && method === 'POST') {
        const text = await req.text();
        if (text.length > 2 * 1024 * 1024) return err('CSV too large (max 2 MB).', 413);
        const { headers, rows } = parseCSV(text);
        if (!headers.length) return err('Empty or invalid CSV.', 400);
        const { plan } = await currentPlan(env);
        let count = await vendorCount(env);
        let added = 0; const errors = [];
        for (let i = 0; i < rows.length; i++) {
          const label = `Row ${i + 2}`;
          if (count >= plan.vendor_limit) {
            errors.push(`${label}: vendor limit reached for the ${plan.label} plan (${plan.vendor_limit} vendors). Upgrade to import more.`);
            continue;
          }
          const v = rowToVendor(headers, rows[i]);
          const errs = validateVendor(v);
          if (errs.length) { errors.push(`${label}: ${errs.join(' ')}`); continue; }
          try {
            await sbJson(env, 'vendors', { method: 'POST', body: JSON.stringify([{ name: v.name.trim(), contact_name: optStr(v.contact_name), contact_email: optStr(v.contact_email), contact_phone: optStr(v.contact_phone), project: optStr(v.project), notes: optStr(v.notes) }]) });
            added++; count++;
          } catch (e) { errors.push(`${label}: could not save vendor (${e.message.slice(0, 120)})`); }
        }
        await audit(env, 'owner', 'vendors.imported', 'vendor', '', { added, errors: errors.length });
        return json({ added, errors });
      }
      if (path === '/api/export' && method === 'GET') {
        const vendors = await sbJson(env, 'vendors?' + q({ select: 'name,contact_name,contact_email,contact_phone,project,notes', order: 'name' }));
        return new Response(toCSV(vendors), { headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="vendors.csv"' } });
      }

      // ---- audit log ----
      if (path === '/api/audit' && method === 'GET') {
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 500);
        const rows = await sbJson(env, 'audit_log?' + q({ select: '*', order: 'created_at.desc', limit }));
        return json(rows);
      }

      // ---- settings / plan ----
      if (path === '/api/plan' && method === 'GET') {
        const { tier, plan } = await currentPlan(env);
        const count = await vendorCount(env);
        return json({ tier, label: plan.label, vendor_limit: plan.vendor_limit, price: plan.price, used: count });
      }

      return err('Not found', 404);
    } catch (e) {
      if (e instanceof HttpError) return err(e.message, e.status);
      console.error('worker error:', e);
      return err('Internal server error.', 500);
    }
  },

  /* ---------------- daily cron: reminders ---------------- */
  async scheduled(event, env, ctx) {
    const certs = await sbJson(env, 'certificates?' + q({ select: '*,vendors(name,contact_name,contact_email)' }));
    let sent = 0;
    for (const c of certs) {
      try {
        const sentRows = await sbJson(env, 'reminders?' + q({ select: 'days_before', certificate_id: 'eq.' + c.id }));
        const due = dueReminders(c.expiry_date, sentRows.map((r) => r.days_before));
        for (const b of due) {
          // Claim the bucket first: the unique (certificate_id, days_before)
          // constraint makes this atomic — a concurrent run that loses the
          // race gets a conflict and skips instead of double-sending.
          const recipients = [env.OWNER_EMAIL, c.vendors?.contact_email].filter(Boolean);
          try {
            await sbJson(env, 'reminders', { method: 'POST', body: JSON.stringify([{ certificate_id: c.id, days_before: b, recipient: recipients.join(',') }]) });
          } catch (e) {
            console.error(`reminder bucket already claimed: cert ${c.id} bucket ${b} (${e.message})`);
            continue;
          }
          const vendor = c.vendors || {};
          const { subject, html } = reminderEmail(vendor, c, b);
          for (const to of recipients) {
            try { await sendEmail(env, to, subject, html); } catch (e) { console.error('email failed', e); }
          }
          await audit(env, 'system', 'reminder.sent', 'certificate', c.id, { days_before: b, to: recipients });
          sent++;
        }
      } catch (e) {
        // One bad certificate must not abort the whole sweep.
        console.error('reminder sweep failed for cert', c.id, e);
      }
    }
    console.log(`reminder cron: ${sent} reminders sent`);
  },
};
