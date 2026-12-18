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

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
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
        if (u.protocol !== 'https:' || !/(^|\.)canva(-[a-z]+)?\.com$|amazonaws\.com$|cloudfront\.net$/.test(u.hostname)) return json({ ok: false, error: 'bad_url' }, 400);
        const r = await fetch(u.toString());
        return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('Content-Type') || 'image/png', ...CORS } });
      }
      if (p === '/autofill' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (b.key !== env.APP_KEY) return json({ ok: false, error: 'bad_key' }, 403);
        if (!b.template) return json({ ok: false, error: 'no_template' }, 400);
        // only send the fields this template really has (matched by name, ignoring case)
        const ds = await canva(env, '/brand-templates/' + encodeURIComponent(b.template) + '/dataset');
        const fields = (ds && ds.dataset) || {}, given = {};
        for (const [k, v] of Object.entries(b.data || {})) if (v != null && String(v).trim()) given[norm(k)] = String(v);
        const data = {}, missing = [];
        for (const [name, f] of Object.entries(fields)) {
          if (f && f.type && f.type !== 'text') continue;
          const v = given[norm(name)]; if (v) data[name] = { type: 'text', text: v }; else missing.push(name);
        }
        if (!Object.keys(data).length) return json({ ok: false, error: 'no_matching_fields', template_fields: Object.keys(fields) }, 400);
        const job = await canva(env, '/autofills', { method: 'POST', body: JSON.stringify({ brand_template_id: b.template, title: b.title || 'Rosaline order', data }) });
        const done = await poll(env, '/autofills/' + job.job.id);
        const design = (done.result && done.result.design) || {};
        const edit = design.url || (design.urls && design.urls.edit_url) || '';
        const did = design.id || ((edit.match(/\/design\/([^/]+)/) || [])[1]) || '';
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
              // print quality: 'pro' export, ~300 dpi for A6 (2480 px on the long side), falls back to normal quality
              const H = Math.min(Math.max(Number(b.height) || 2480, 800), 6000);
              let exd = null;
              for (const f of [{ type: 'png', export_quality: 'pro', height: H }, { type: 'png', export_quality: 'pro' }, { type: 'png', export_quality: 'regular', height: H }]) {
                try { const ex = await canva(env, '/exports', { method: 'POST', body: JSON.stringify({ design_id: did, format: f }) }); exd = await poll(env, '/exports/' + ex.job.id, 40); break; } catch (e) { exportError = String(e.message || e); }
              }
              png = (exd && exd.urls && exd.urls[0]) || '';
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
