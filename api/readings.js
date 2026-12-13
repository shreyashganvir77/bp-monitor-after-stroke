// Stores the BP log in Upstash Redis (added from the Vercel Marketplace).
// GET  /api/readings          -> { settings, readings }   (anyone with the link)
// POST /api/readings          -> changes data; needs header x-edit-pin = EDIT_PIN env var

const KEY = 'bp:data';

const DEFAULT_SETTINGS = { name: '', doctor: '', interval: 2, sysMax: 140, diaMax: 90, sysMin: 90, diaMin: 60 };

// History entered by the family before the online log existed (local wall-clock times).
const SEED = [
  ['2026-12-11T22:00', 144, 92],
  ['2026-12-12T00:00', 141, 86], ['2026-12-12T02:00', 128, 82], ['2026-12-12T08:00', 120, 74],
  ['2026-12-12T09:00', 138, 97], ['2026-12-12T12:00', 134, 92], ['2026-12-12T14:00', 138, 89],
  ['2026-12-12T16:00', 147, 88], ['2026-12-12T18:00', 136, 87], ['2026-12-12T20:00', 144, 95],
  ['2026-12-12T22:00', 132, 92],
  ['2026-12-13T00:00', 138, 92], ['2026-12-13T04:00', 139, 91], ['2026-12-13T11:00', 133, 88],
  ['2026-12-13T13:00', 135, 94],
].map(([time, sys, dia], i) => ({ id: `seed${i}`, time, sys, dia, pulse: null, arm: '', pos: '', notes: '' }));

// Vercel may add a custom prefix to the Upstash variables (e.g. STORAGE_KV_REST_API_URL), so match by suffix.
const findEnv = suffixes => {
  for (const s of suffixes) {
    const k = Object.keys(process.env).find(k => k === s || k.endsWith('_' + s));
    if (k && process.env[k]) return process.env[k];
  }
};

async function redis(command) {
  const url = findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL', 'REDIS_REST_URL']);
  const token = findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN', 'REDIS_REST_TOKEN']);
  if (!url || !token) {
    const seen = Object.keys(process.env).filter(k => /KV|REDIS|UPSTASH/.test(k)).join(', ') || 'none';
    throw new Error(`Storage is not connected (database settings found: ${seen}). In Vercel open Storage, connect Upstash Redis to this project for Production, then Redeploy.`);
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = await r.json();
  if (!r.ok || body.error) throw new Error(body.error || `Storage error ${r.status}`);
  return body.result;
}

async function load() {
  const raw = await redis(['GET', KEY]);
  if (raw) {
    const data = JSON.parse(raw);
    return { settings: { ...DEFAULT_SETTINGS, ...data.settings }, readings: data.readings || [] };
  }
  const data = { settings: DEFAULT_SETTINGS, readings: SEED };
  await redis(['SET', KEY, JSON.stringify(data), 'NX']);
  return data;
}

const store = data => redis(['SET', KEY, JSON.stringify(data)]);

const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };

function cleanReading(r) {
  const time = str(r.time, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time)) throw new Error('Invalid date/time');
  const sys = int(r.sys, 50, 300), dia = int(r.dia, 30, 200);
  if (sys == null || dia == null) throw new Error('Blood pressure numbers look wrong');
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    time, sys, dia, pulse: int(r.pulse, 20, 250),
    arm: str(r.arm, 20), pos: str(r.pos, 20), notes: str(r.notes),
  };
}

function cleanSettings(s) {
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
  return {
    name: str(s.name, 80), doctor: str(s.doctor, 80),
    interval: n(s.interval, 2, 0.5, 24),
    sysMax: n(s.sysMax, 140, 80, 250), diaMax: n(s.diaMax, 90, 40, 150),
    sysMin: n(s.sysMin, 90, 50, 200), diaMin: n(s.diaMin, 60, 30, 120),
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') return res.status(200).json(await load());
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const pin = process.env.EDIT_PIN;
    if (!pin) return res.status(500).json({ error: 'EDIT_PIN is not set in Vercel environment variables.' });
    if (req.headers['x-edit-pin'] !== pin) return res.status(401).json({ error: 'Wrong PIN' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (body.action === 'check') return res.status(200).json({ ok: true });

    const data = await load();
    if (body.action === 'add') data.readings.push(cleanReading(body.reading || {}));
    else if (body.action === 'edit') {
      const i = data.readings.findIndex(r => r.id === body.id);
      if (i < 0) return res.status(404).json({ error: 'Reading not found. Refresh the page.' });
      data.readings[i] = { ...cleanReading(body.reading || {}), id: body.id };
    }
    else if (body.action === 'delete') data.readings = data.readings.filter(r => r.id !== body.id);
    else if (body.action === 'settings') data.settings = cleanSettings(body.settings || {});
    else return res.status(400).json({ error: 'Unknown action' });

    await store(data);
    return res.status(200).json(data);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
