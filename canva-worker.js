// Rosaline ⇄ Canva autofill bridge (Cloudflare Worker)
// Bindings needed in the Worker settings:
//   KV            → a KV namespace (stores the Canva tokens)
//   CLIENT_ID     → Canva integration Client ID (text)
//   CLIENT_SECRET → Canva integration Client secret (secret)
//   APP_KEY       → any long password you invent (secret) — the Rosaline app sends it with every request
// Endpoints:
//   GET  /login?key=APP_KEY   → connect your Canva account (open once in the browser)
//   GET  /callback            → Canva sends you back here (register this URL in Canva)
//   GET  /status?key=APP_KEY  → is Canva connected?
//   POST /autofill            → {key, template, data:{name:value}, format:'png'|'mp4'} → {edit_url, png | video}
//   POST /pubtpl              → {key, card, template} allow customer previews of one design
//   POST /preview             → {card, data} low-resolution preview for customers (rate limited)
//   GET  /png?key=..&u=..     → returns the exported PNG or MP4 (Canva download links can't be read by the app directly)

const API = 'https://api.canva.com/rest/v1';
const SCOPES = 'brandtemplate:meta:read brandtemplate:content:read design:content:read design:content:write design:meta:read asset:read asset:write';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
const html = (t, s = 200) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;direction:rtl;padding:30px;font-size:18px">' + t + '</body>', { status: s, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const basic = env => 'Basic ' + btoa(env.CLIENT_ID + ':' + env.CLIENT_SECRET);

async function tokenRequest(env, params) {
  const r = await fetch(API + '/oauth/token', { method: 'POST', headers: { Authorization: basic(env), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('token: ' + (d.error_description || d.message || d.error || r.status));
  const t = { access: d.access_token, refresh: d.refresh_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  await env.KV.put('tok', JSON.stringify(t));
  return t;
}
async function accessToken(env) {
  const raw = await env.KV.get('tok'); if (!raw) throw new Error('not_connected');
  let t = JSON.parse(raw);
  if (t.exp - Date.now() < 120000) t = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh }); // refresh tokens are single-use: the new one is saved
  return t.access;
}
async function canva(env, path, opt = {}) {
  const tok = await accessToken(env);
  const r = await fetch(API + path, { ...opt, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(path + ': ' + (d.message || d.code || r.status));
  return d;
}
async function poll(env, path, tries = 18) {
  for (let i = 0; i < tries; i++) {
    const d = await canva(env, path); const s = d.job && d.job.status;
    if (s === 'success') return d.job;
    if (s === 'failed') throw new Error(path + ': ' + ((d.job.error && (d.job.error.message || d.job.error.code)) || 'failed'));
    await sleep(1500);
  }
  throw new Error(path + ': timeout');
}
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');


// fill a brand template with data (matched by field name) → {did, edit, missing, filled} or {error, template_fields}
async function fillTemplate(env, template, dataIn, title) {
  const ds = await canva(env, '/brand-templates/' + encodeURIComponent(template) + '/dataset');
  const fields = (ds && ds.dataset) || {}, given = {};
  for (const [k, v] of Object.entries(dataIn || {})) if (v != null && String(v).trim()) given[norm(k)] = String(v);
  const data = {}, missing = [], imgs = [];
  for (const [name, f] of Object.entries(fields)) {
    const v = given[norm(name)];
    const qr = v && v.startsWith('\u25A6 '); // «▦ link» = location: only ever placed as a QR image
    if (f && f.type === 'image') { if (v) imgs.push([name, qr ? v.slice(2).trim() : v]); else missing.push(name); continue; }
    if (f && f.type && f.type !== 'text') continue;
    if (v && !qr) data[name] = { type: 'text', text: v }; else missing.push(name);
  }
  for (const [name, v] of imgs) { // image field → QR code of the value (e.g. the venue's map link)
    try { data[name] = { type: 'image', asset_id: await qrAsset(env, v) }; } catch (e) { missing.push(name); }
  }
  if (!Object.keys(data).length) return { error: 'no_matching_fields', template_fields: Object.keys(fields) };
  const job = await canva(env, '/autofills', { method: 'POST', body: JSON.stringify({ brand_template_id: template, title: title || 'Rosaline order', data }) });
  const done = await poll(env, '/autofills/' + job.job.id);
  const design = (done.result && done.result.design) || {};
  const edit = design.url || (design.urls && design.urls.edit_url) || '';
  const did = design.id || ((edit.match(/\/design\/([^/]+)/) || [])[1]) || '';
  return { did, edit, missing, filled: Object.keys(data) };
}
async function exportPng(env, did, height, pro) {
  const fmts = pro ? [{ type: 'png', export_quality: 'pro', height }, { type: 'png', export_quality: 'pro' }, { type: 'png', export_quality: 'regular', height }] : [{ type: 'png', export_quality: 'regular', height }, { type: 'png', export_quality: 'regular' }];
  let err = '';
  for (const f of fmts) {
    try { const ex = await canva(env, '/exports', { method: 'POST', body: JSON.stringify({ design_id: did, format: f }) }); const exd = await poll(env, '/exports/' + ex.job.id, 40); return (exd.urls && exd.urls[0]) || ''; } catch (e) { err = String(e.message || e); }
  }
  throw new Error(err || 'export_failed');
}

// make a QR code PNG for a text/link and upload it to Canva as an asset → asset id
async function qrAsset(env, text) {
  const key = 'qr:' + await sha(text), hit = await env.KV.get(key); if (hit) return hit;
  const img = await fetch('https://api.qrserver.com/v1/create-qr-code/?size=1000x1000&margin=12&format=png&data=' + encodeURIComponent(text));
  if (!img.ok) throw new Error('qr_failed');
  const tok = await accessToken(env);
  const r = await fetch(API + '/asset-uploads', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/octet-stream', 'Asset-Upload-Metadata': JSON.stringify({ name_base64: btoa('Rosaline QR') }) }, body: await img.arrayBuffer() });
  const d = await r.json().catch(() => ({})); if (!r.ok || !d.job) throw new Error('asset_upload: ' + (d.message || r.status));
  const job = d.job.status === 'success' ? d.job : await poll(env, '/asset-uploads/' + d.job.id);
  const id = job.asset && job.asset.id; if (!id) throw new Error('asset_upload: no id');
  await env.KV.put(key, id, { expirationTtl: 86400 * 30 });
  return id;
}
const okHost = h => /(^|\.)canva(-[a-z]+)?\.com$|amazonaws\.com$|cloudfront\.net$/.test(h);
async function sha(t) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 32); }


// ---------- WhatsApp preview for e-invitations: /i/<id> (card + redirect) and /i/<id>.jpg (the picture) ----------
const FS = 'https://firestore.googleapis.com/v1/projects/rosalinestore-sy/databases/(default)/documents/invites/';
const SITE = 'https://rosalinesyria26.github.io/rosaline/app.html';
const escH = t => String(t || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function invDoc(id) { const r = await fetch(FS + id); if (!r.ok) return null; const d = await r.json(); const f = d.fields || {}; const g = k => (f[k] && (f[k].stringValue ?? f[k].integerValue)) || ''; return { title: g('title'), sub: g('sub'), dateText: g('dateText'), hall: g('hall'), img: g('img'), upd: d.updateTime || '' }; }
async function invite(url, id, pic) {
  if (!/^[A-Za-z0-9]{6,40}$/.test(id)) return new Response('not found', { status: 404 });
  const d = await invDoc(id); if (!d) return new Response('not found', { status: 404 });
  if (pic) { const m = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(d.img || ''); if (!m) return new Response('no image', { status: 404 });
    const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0)); return new Response(bin, { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400' } }); }
  const r = url.searchParams.get('r') === 'no' ? 'no' : (url.searchParams.get('r') === 'yes' ? 'yes' : '');
  const to = SITE + '?inv=' + id + (r ? '&r=' + r : '');
  const desc = [d.dateText && '📅 ' + d.dateText, d.hall && '📍 ' + d.hall].filter(Boolean).join(' · ') || d.sub || 'دعوة من روزالين';
  const img = url.origin + '/i/' + id + '.jpg?v=' + encodeURIComponent(d.upd.slice(0, 19));
  const page = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escH(d.title || 'دعوة')}</title><meta property="og:type" content="website"><meta property="og:site_name" content="روزالين">
<meta property="og:title" content="${escH('💌 ' + (d.title || 'دعوة'))}"><meta property="og:description" content="${escH(desc)}">
<meta property="og:image" content="${escH(img)}"><meta property="og:image:alt" content="${escH(d.title)}"><meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${escH(to)}"></head><body style="font-family:sans-serif;text-align:center;padding:40px">
<script>location.replace(${JSON.stringify(to)})</script><a href="${escH(to)}">فتح الدعوة 💌</a></body></html>`;
  return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      { const m = /^\/i\/([A-Za-z0-9]+)(\.jpg)?$/.exec(p); if (m && req.method === 'GET') return await invite(url, m[1], !!m[2]); }
      if (p === '/login') {
        if (url.searchParams.get('key') !== env.APP_KEY) return html('المفتاح غير صحيح', 403);
        const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
        const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
        const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
        await env.KV.put('pkce:' + state, verifier, { expirationTtl: 900 });
        const a = new URL('https://www.canva.com/api/oauth/authorize');
        a.searchParams.set('code_challenge', challenge); a.searchParams.set('code_challenge_method', 's256');
        a.searchParams.set('scope', SCOPES); a.searchParams.set('response_type', 'code');
        a.searchParams.set('client_id', env.CLIENT_ID); a.searchParams.set('state', state);
        a.searchParams.set('redirect_uri', url.origin + '/callback');
        return Response.redirect(a.toString(), 302);
      }
      if (p === '/callback') {
        const code = url.searchParams.get('code'), state = url.searchParams.get('state');
        if (!code) return html('لم تتم الموافقة: ' + (url.searchParams.get('error') || ''), 400);
        const verifier = await env.KV.get('pkce:' + state); if (!verifier) return html('انتهت صلاحية الطلب، افتح رابط الربط من جديد', 400);
        await tokenRequest(env, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: url.origin + '/callback' });
        await env.KV.delete('pkce:' + state);
        return html('✅ تم ربط Canva بتطبيق روزالين. يمكنك إغلاق هذه الصفحة.');
      }
      if (p === '/status') {
        if (url.searchParams.get('key') !== env.APP_KEY) return json({ ok: false, error: 'bad_key' }, 403);
        try { await accessToken(env); return json({ ok: true, connected: true }); } catch (e) { return json({ ok: true, connected: false, error: String(e.message || e) }); }
      }
      if (p === '/png') {
        if (url.searchParams.get('key') !== env.APP_KEY) return json({ ok: false, error: 'bad_key' }, 403);
        const u = new URL(url.searchParams.get('u') || '');
        if (u.protocol !== 'https:' || !okHost(u.hostname)) return json({ ok: false, error: 'bad_url' }, 400);
        const r = await fetch(u.toString());
        return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('Content-Type') || 'image/png', ...CORS } });
      }
      if (p === '/pubtpl' && req.method === 'POST') { // owner: allow customer previews for one design
        const b = await req.json().catch(() => ({}));
        if (b.key !== env.APP_KEY) return json({ ok: false, error: 'bad_key' }, 403);
        const card = String(b.card || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80); if (!card) return json({ ok: false, error: 'no_card' }, 400);
        const t = String(b.template || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
        if (t) await env.KV.put('pt:' + card, t); else await env.KV.delete('pt:' + card);
        return json({ ok: true });
      }
      if (p === '/preview' && req.method === 'POST') { // customer: low-resolution preview (the app adds the watermark)
        return json({ ok: false, error: 'disabled' }, 410); // customer preview turned off: no designs are created in Canva
        const b = await req.json().catch(() => ({}));
        const card = String(b.card || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
        const template = card && await env.KV.get('pt:' + card);
        if (!template) return json({ ok: false, error: 'no_preview' }, 404);
        const data = {}; for (const [k, v] of Object.entries(b.data || {}).slice(0, 40)) if (v != null) data[String(k).slice(0, 60)] = String(v).slice(0, 200);
        const key = 'pc:' + await sha(card + JSON.stringify(data));
        const cached = await env.KV.get(key); if (cached) return json({ ok: true, png: cached, cached: true });
        const ip = req.headers.get('CF-Connecting-IP') || 'x', hour = Math.floor(Date.now() / 3600000), day = Math.floor(hour / 24);
        const rk = 'rl:' + ip + ':' + hour, gk = 'rg:' + day;
        const n = Number(await env.KV.get(rk)) || 0, g = Number(await env.KV.get(gk)) || 0;
        if (n >= 8) return json({ ok: false, error: 'rate_limited' }, 429);
        if (g >= 300) return json({ ok: false, error: 'busy' }, 429);
        await env.KV.put(rk, String(n + 1), { expirationTtl: 3700 }); await env.KV.put(gk, String(g + 1), { expirationTtl: 90000 });
        const f = await fillTemplate(env, template, data, 'معاينة عميل');
        if (f.error) return json({ ok: false, error: f.error }, 400);
        const png = f.did ? await exportPng(env, f.did, 1000, false) : '';
        if (!png) return json({ ok: false, error: 'export_failed' }, 500);
        await env.KV.put(key, png, { expirationTtl: 3000 });
        return json({ ok: true, png });
      }
      if (p === '/pimg') { // customer preview image (only Canva download links)
        const u = new URL(url.searchParams.get('u') || '');
        if (u.protocol !== 'https:' || !okHost(u.hostname)) return json({ ok: false, error: 'bad_url' }, 400);
        const r = await fetch(u.toString());
        return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('Content-Type') || 'image/png', 'Cache-Control': 'no-store', ...CORS } });
      }
      if (p === '/autofill' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (b.key !== env.APP_KEY) return json({ ok: false, error: 'bad_key' }, 403);
        if (!b.template) return json({ ok: false, error: 'no_template' }, 400);
        const f = await fillTemplate(env, b.template, b.data, b.title);
        if (f.error) return json({ ok: false, error: f.error, template_fields: f.template_fields }, 400);
        const edit = f.edit, did = f.did, missing = f.missing, data = {}; f.filled.forEach(k => data[k] = 1);
        let png = '', video = '', exportError = '';
        if (did) {
          try {
            if (b.format === 'mp4') { // video invitation: try portrait first, then landscape
              let exd = null;
              for (const q of ['vertical_1080p', 'horizontal_1080p']) {
                try { const ex = await canva(env, '/exports', { method: 'POST', body: JSON.stringify({ design_id: did, format: { type: 'mp4', quality: q } }) }); exd = await poll(env, '/exports/' + ex.job.id, 100); break; } catch (e) { exportError = String(e.message || e); }
              }
              video = (exd && exd.urls && exd.urls[0]) || '';
            } else {
              png = await exportPng(env, did, Math.min(Math.max(Number(b.height) || 2480, 800), 6000), true); // print quality (~300 dpi for A6)
            }
          } catch (e) { exportError = String(e.message || e); }
        }
        return json({ ok: true, edit_url: edit, png, video, export_error: (png || video) ? '' : exportError, missing, filled: Object.keys(data) });
      }
      return json({ ok: true, service: 'rosaline-canva' });
    } catch (e) {
      const m = String(e.message || e);
      return json({ ok: false, error: m.includes('not_connected') ? 'not_connected' : m }, m.includes('not_connected') ? 401 : 500);
    }
  }
};
