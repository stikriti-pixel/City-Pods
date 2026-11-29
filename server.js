// City Pods web server.
// Serves the static site from dist/ (or the repo root during local dev) and adds two API routes:
//   POST /api/visualize  -> sends a customer's room photo to Google Gemini and returns a redesigned image
//   POST /api/lead       -> saves a visualizer lead and emails it to the office (if SMTP is configured)
//
// Environment variables (set them in Hostinger: Websites > your Node.js app > Environment variables):
//   GEMINI_API_KEY      required for /api/visualize (Google AI Studio key)
//   GEMINI_MODEL        optional, default "gemini-3.1-flash-image"
//   RENDERS_PER_HOUR    optional, default 24  (per visitor IP)
//   RENDERS_PER_DAY     optional, default 60  (per visitor IP)
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS   optional, to email leads (Hostinger mail: smtp.hostinger.com, 465)
//   LEAD_TO             optional, default info@citypodsphilly.com
//   PORT                provided by Hostinger

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = fs.existsSync(path.join(__dirname, 'dist', 'index.html')) ? path.join(__dirname, 'dist') : __dirname;
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-image';
const API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const PER_HOUR = Number(process.env.RENDERS_PER_HOUR || 24);
const PER_DAY = Number(process.env.RENDERS_PER_DAY || 60);
const LEAD_TO = process.env.LEAD_TO || 'info@citypodsphilly.com';
const DATA_DIR = path.join(__dirname, 'data');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.pdf': 'application/pdf'
};
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

/* ---------------- design prompt ---------------- */
const ROOMS = {
  bathroom: {
    name: 'bathroom',
    elements: 'vanity and countertop, sink and faucet, floor tile, shower or tub wall tile, shower glass or tub, toilet, mirror, lighting, hardware and accessories, paint',
    layout: 'You may change the layout: for example convert a tub to a walk-in shower, widen or move the vanity, add a niche or bench, or switch to a double vanity where the space allows.'
  },
  kitchen: {
    name: 'kitchen',
    elements: 'cabinets, countertops, backsplash, sink and faucet, appliances, cabinet hardware, flooring, lighting (pendants, recessed, under-cabinet), paint',
    layout: 'You may change the layout: for example add or enlarge an island, open a non-structural wall, run cabinets to the ceiling, or rearrange the appliances into a better work triangle.'
  },
  living: {
    name: 'living room',
    elements: 'flooring, wall color and finishes, trim and moldings, fireplace surround if present, built-ins, ceiling and lighting, furniture, rug, window treatments, art and decor',
    layout: 'You may change the layout: for example add built-ins, a feature wall, a new fireplace surround, a coffered or beamed ceiling, or rearrange the furniture for a better flow.'
  }
};
const STYLES = {
  'warm-modern':  'Warm Modern: walnut or white-oak wood, warm whites, matte black or bronze fixtures, clean lines, soft warm lighting',
  'classic-white':'Classic White: white shaker cabinetry, marble or marble-look surfaces, polished nickel, subway or herringbone tile, timeless and bright',
  'transitional': 'Transitional: greige and soft gray palette, mix of traditional and modern shapes, brushed nickel, quartz, layered textures',
  'scandinavian': 'Scandinavian: light oak, white and pale gray, minimal decor, matte finishes, lots of natural light, simple functional pieces',
  'industrial':   'Industrial Loft: exposed brick or concrete, black steel, reclaimed wood, Edison-style lighting, raw textures',
  'spa':          'Spa Organic: natural stone, sage and earthy neutrals, warm wood, brushed gold or champagne fixtures, plants, calm and serene',
  'bold-moody':   'Bold and Moody: deep navy, forest green or charcoal, brass accents, dramatic lighting, rich textures, high contrast',
  'farmhouse':    'Modern Farmhouse: white and warm wood, shiplap or board-and-batten accents, black fixtures, apron-front details, cozy and relaxed'
};
const BUDGETS = {
  value:   'Value budget: durable, good-looking standard materials such as ceramic tile, laminate or entry quartz, stock cabinetry and builder-grade fixtures.',
  mid:     'Mid-range budget: quality materials such as porcelain tile, quartz, semi-custom cabinetry and name-brand fixtures.',
  premium: 'Premium budget: high-end materials such as natural stone, custom cabinetry, designer lighting and luxury fixtures.'
};

function buildPrompt(o) {
  const room = ROOMS[o.room];
  const keep = o.mode === 'redesign'
    ? 'Keep the same camera angle, the room\'s outer walls, windows, doors and ceiling height. ' + room.layout
    : 'Keep the exact same camera angle, room size, walls, windows, doors and ceiling height, and keep plumbing fixtures and appliances in the same positions. Change only finishes, cabinetry, fixtures, lighting, flooring, paint and decor.';
  return [
    'You are a senior interior designer at City Pods, a Philadelphia design-build remodeling company.',
    'Redesign the ' + room.name + ' in this photo as if it was just professionally remodeled.',
    keep,
    'Style: ' + STYLES[o.style] + '.',
    BUDGETS[o.budget],
    'Update these elements: ' + room.elements + '.',
    o.notes ? 'Customer requests: ' + o.notes : '',
    'Make it a single photorealistic photograph with natural light, accurate materials, realistic scale and proportions, and believable construction details.',
    'Do not add text, logos, watermarks or people. Do not distort the room or change the photo\'s framing.'
  ].filter(Boolean).join('\n');
}

/* ---------------- helpers ---------------- */
function send(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, SEC_HEADERS, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(new Error('bad_json'), { code: 400 })); } });
    req.on('error', reject);
  });
}
function clientIp(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || 'unknown';
}
const hits = new Map();
function rateLimit(ip) {
  const now = Date.now(); const list = (hits.get(ip) || []).filter(t => now - t < 86400000);
  const hour = list.filter(t => now - t < 3600000).length;
  if (hour >= PER_HOUR || list.length >= PER_DAY) { hits.set(ip, list); return false; }
  list.push(now); hits.set(ip, list); return true;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter(t => now - t < 86400000); if (f.length) hits.set(k, f); else hits.delete(k); } }, 3600000).unref();

function parseDataUrl(s) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(s || '');
  return m ? { mime: m[1], data: m[2] } : null;
}

/* ---------------- Gemini ---------------- */
async function callGemini(prompt, img, aspectRatio, withImageConfig) {
  const gen = { responseModalities: ['TEXT', 'IMAGE'] };
  if (withImageConfig) gen.imageConfig = { aspectRatio, imageSize: '1K' };
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: img.mime, data: img.data } }] }], generationConfig: gen };
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const r = await fetch(API_BASE + '/models/' + encodeURIComponent(MODEL) + ':generateContent', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, json: j };
  } finally { clearTimeout(timer); }
}
function extractImage(j) {
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  for (const p of parts) {
    if (p.thought) continue;
    const d = p.inline_data || p.inlineData;
    if (d && d.data) return 'data:' + (d.mime_type || d.mimeType || 'image/png') + ';base64,' + d.data;
  }
  return null;
}

async function handleVisualize(req, res) {
  if (!process.env.GEMINI_API_KEY) return send(res, 503, { error: 'The design engine is not set up yet. Add GEMINI_API_KEY in the hosting settings.' });
  let b;
  try { b = await readBody(req, 12 * 1024 * 1024); } catch (e) { return send(res, e.code || 400, { error: e.code === 413 ? 'That photo is too large. Try a smaller one.' : 'Bad request.' }); }
  const o = {
    room: ROOMS[b.room] ? b.room : null,
    style: STYLES[b.style] ? b.style : null,
    budget: BUDGETS[b.budget] ? b.budget : 'mid',
    mode: b.mode === 'redesign' ? 'redesign' : 'refresh',
    notes: String(b.notes || '').replace(/[\r\n]+/g, ' ').slice(0, 300)
  };
  const img = parseDataUrl(b.image);
  const ar = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9'].includes(b.aspectRatio) ? b.aspectRatio : '4:3';
  if (!o.room || !o.style || !img) return send(res, 400, { error: 'Please choose a room, a style and a photo.' });
  if (!rateLimit(clientIp(req))) return send(res, 429, { error: 'You have reached the design limit for now. Please try again later or contact us for more options.' });

  const prompt = buildPrompt(o);
  try {
    let r = await callGemini(prompt, img, ar, true);
    // If this API version rejects the image size/aspect settings, retry once without them.
    if (!r.ok && r.status === 400 && /imageConfig|image_config|Unknown name|Invalid JSON payload/i.test(JSON.stringify(r.json))) r = await callGemini(prompt, img, ar, false);
    if (!r.ok) {
      console.error('[visualize] Gemini error', r.status, JSON.stringify(r.json).slice(0, 500));
      const msg = r.status === 429 ? 'The design engine is busy. Please try again in a minute.' : 'The design engine could not create this option. Please try again.';
      return send(res, 502, { error: msg });
    }
    const out = extractImage(r.json);
    if (!out) {
      const reason = (((r.json.candidates || [])[0] || {}).finishReason) || (r.json.promptFeedback && r.json.promptFeedback.blockReason) || 'no_image';
      console.error('[visualize] no image returned:', reason);
      return send(res, 502, { error: 'No design came back for this option. Please try again or use a different photo.' });
    }
    return send(res, 200, { image: out, style: o.style });
  } catch (e) {
    console.error('[visualize] request failed', e && e.message);
    return send(res, 504, { error: 'The design engine took too long. Please try again.' });
  }
}

/* ---------------- leads ---------------- */
let mailer = null;
function getMailer() {
  if (mailer !== null) return mailer;
  mailer = false;
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    try {
      const nodemailer = require('nodemailer');
      const port = Number(process.env.SMTP_PORT || 465);
      mailer = nodemailer.createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
    } catch (e) { console.error('[lead] nodemailer not available:', e.message); }
  }
  return mailer;
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function handleLead(req, res) {
  let b;
  try { b = await readBody(req, 14 * 1024 * 1024); } catch (e) { return send(res, e.code || 400, { error: 'Bad request.' }); }
  const c = b.contact || {};
  const name = String(c.name || '').trim().slice(0, 120), email = String(c.email || '').trim().slice(0, 160), phone = String(c.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || phone.replace(/\D/g, '').length < 10) return send(res, 400, { error: 'Please enter your name, a valid email and a 10-digit phone number.' });
  const id = new Date().toISOString().slice(0, 10) + '-' + crypto.randomBytes(3).toString('hex');
  const rec = {
    id, received: new Date().toISOString(), source: 'room-visualizer', ip: clientIp(req),
    contact: { name, email, phone, zip: String(c.zip || '').slice(0, 10) }, timeline: String(b.timeline || '').slice(0, 20),
    room: String(b.room || ''), mode: String(b.mode || ''), budget: String(b.budget || ''), size: String(b.size || ''),
    style: String(b.style || ''), styleName: String(b.styleName || '').slice(0, 60), notes: String(b.notes || '').slice(0, 300),
    estimate: b.estimate && { low: Number(b.estimate.low) || 0, high: Number(b.estimate.high) || 0 }, designsViewed: Number(b.designsViewed) || 0
  };
  // Save the lead (and its images) on the server.
  try {
    fs.mkdirSync(path.join(DATA_DIR, 'leads'), { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'leads.jsonl'), JSON.stringify(rec) + '\n');
    for (const [k, v] of [['before', b.beforeImage], ['design', b.designImage]]) {
      const im = parseDataUrl(v); if (im) fs.writeFileSync(path.join(DATA_DIR, 'leads', id + '-' + k + (im.mime === 'image/png' ? '.png' : '.jpg')), Buffer.from(im.data, 'base64'));
    }
  } catch (e) { console.error('[lead] could not save:', e.message); }

  // Email it to the office.
  let emailed = false; const m = getMailer();
  if (m) {
    const atts = [];
    for (const [k, v] of [['before', b.beforeImage], ['design', b.designImage]]) { const im = parseDataUrl(v); if (im) atts.push({ filename: id + '-' + k + (im.mime === 'image/png' ? '.png' : '.jpg'), content: Buffer.from(im.data, 'base64') }); }
    const money = n => '$' + Math.round(n).toLocaleString('en-US');
    const rows = [['Name', name], ['Phone', phone], ['Email', email], ['Zip', rec.contact.zip], ['Timeline', rec.timeline], ['Room', rec.room], ['Mode', rec.mode], ['Budget', rec.budget], ['Size', rec.size],
      ['Chosen design', rec.styleName], ['Estimate', rec.estimate ? money(rec.estimate.low) + ' – ' + money(rec.estimate.high) : ''], ['Designs viewed', rec.designsViewed], ['Customer notes', rec.notes]];
    try {
      await m.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER, to: LEAD_TO, replyTo: email,
        subject: 'Visualizer lead: ' + name + ' · ' + rec.room + (rec.estimate ? ' · ' + money(rec.estimate.low) + '–' + money(rec.estimate.high) : ''),
        html: '<h2>New Room Visualizer lead</h2><table cellpadding="6" style="border-collapse:collapse">' + rows.map(r => '<tr><td style="color:#666">' + esc(r[0]) + '</td><td><b>' + esc(r[1]) + '</b></td></tr>').join('') + '</table><p>Before photo and chosen design are attached.</p>',
        attachments: atts
      });
      emailed = true;
    } catch (e) { console.error('[lead] email failed:', e.message); }
  }
  console.log('[lead]', id, name, rec.room, emailed ? 'emailed' : 'saved');
  return send(res, 200, { ok: true, id });
}

/* ---------------- static files ---------------- */
function serveStatic(req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); return res.end(); }
  const safe = path.normalize(p).replace(/^(\.\.[\/\\])+/, '');
  let file = path.join(ROOT, safe);
  if (!file.startsWith(ROOT) || /(^|[\/\\])(\.|data[\/\\]|node_modules)/.test(path.relative(ROOT, file))) { res.writeHead(404); return res.end('Not found'); }
  const tryFiles = [file, file + '.html', path.join(file, 'index.html')];
  // Folder without trailing slash: redirect so relative links inside it work.
  if (!p.endsWith('/') && fs.existsSync(path.join(file, 'index.html')) && !(fs.existsSync(file) && fs.statSync(file).isFile())) {
    res.writeHead(301, { Location: p + '/' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '') }); return res.end();
  }
  for (const f of tryFiles) {
    try {
      const st = fs.statSync(f); if (!st.isFile()) continue;
      const ext = path.extname(f).toLowerCase();
      const headers = Object.assign({ 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size }, SEC_HEADERS);
      headers['Cache-Control'] = p.startsWith('/img/') ? 'public, max-age=31536000, immutable' : ext === '.html' ? 'no-cache' : 'public, max-age=3600';
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(f).pipe(res);
    } catch (e) { /* try next */ }
  }
  const nf = path.join(ROOT, '404.html');
  res.writeHead(404, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, SEC_HEADERS));
  res.end(fs.existsSync(nf) ? fs.readFileSync(nf) : '<h1>Page not found</h1><p><a href="/">City Pods home</a></p>');
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/visualize') return req.method === 'POST' ? handleVisualize(req, res) : send(res, 405, { error: 'Use POST.' });
  if (url === '/api/lead') return req.method === 'POST' ? handleLead(req, res) : send(res, 405, { error: 'Use POST.' });
  if (url === '/api/health') return send(res, 200, { ok: true, engine: !!process.env.GEMINI_API_KEY, model: MODEL, email: !!(process.env.SMTP_HOST && process.env.SMTP_USER) });
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res);
});
server.requestTimeout = 180000;
server.listen(PORT, () => console.log('City Pods site on port ' + PORT + ' (serving ' + ROOT + ')' + (process.env.GEMINI_API_KEY ? '' : ' — GEMINI_API_KEY not set, visualizer disabled')));

module.exports = { buildPrompt, extractImage };
