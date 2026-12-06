import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

const {
  PORT = '8000',
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  APP_SECRET,
  OWNER_NUMBER,
  GEMINI_API_KEY,
  GEMINI_MODEL = 'gemini-3.5-flash-lite',
  BRAVE_API_KEY,
  DATABASE_URL,
} = process.env;

const GRAPH = 'https://graph.facebook.com/v21.0';
const MAX_FILE_BYTES = 15 * 1024 * 1024;

for (const k of ['VERIFY_TOKEN', 'WHATSAPP_TOKEN', 'OWNER_NUMBER', 'GEMINI_API_KEY']) {
  if (!process.env[k]) console.warn(`WARNING: env ${k} is not set`);
}
if (!APP_SECRET) console.warn('WARNING: APP_SECRET not set, webhook signatures are NOT verified');

// ---------- storage (Postgres, falls back to memory) ----------
const pool = DATABASE_URL
  ? new pg.Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 })
  : null;
const mem = { facts: [], nextId: 1, history: new Map() };

async function initDb() {
  if (!pool) return console.warn('No DATABASE_URL: memory is kept in RAM only');
  await pool.query(`CREATE TABLE IF NOT EXISTS memories (id SERIAL PRIMARY KEY, fact TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS chat_history (id SERIAL PRIMARY KEY, day TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
}
async function loadFacts() {
  if (!pool) return mem.facts;
  return (await pool.query('SELECT id, fact FROM memories ORDER BY id')).rows;
}
async function addFact(fact) {
  if (!pool) { mem.facts.push({ id: mem.nextId++, fact }); return; }
  await pool.query('INSERT INTO memories (fact) VALUES ($1)', [fact]);
}
async function deleteFact(id) {
  if (!pool) { mem.facts = mem.facts.filter(f => f.id !== id); return; }
  await pool.query('DELETE FROM memories WHERE id = $1', [id]);
}
async function loadHistory(day) {
  if (!pool) return mem.history.get(day) ?? [];
  const r = await pool.query('SELECT role, text FROM (SELECT id, role, text FROM chat_history WHERE day = $1 ORDER BY id DESC LIMIT 20) t ORDER BY id', [day]);
  return r.rows;
}
async function addHistory(day, role, text) {
  if (!pool) {
    const h = mem.history.get(day) ?? [];
    h.push({ role, text });
    mem.history.set(day, h.slice(-20));
    return;
  }
  await pool.query('INSERT INTO chat_history (day, role, text) VALUES ($1,$2,$3)', [day, role, text]);
  await pool.query("DELETE FROM chat_history WHERE created_at < now() - interval '3 days'");
}

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
function istNow() {
  const d = new Date();
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
  const text = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short' }).format(d);
  return { day, text };
}

async function sendText(phoneNumberId, to, text) {
  const body = String(text ?? '').replace(/[*`#]/g, '').slice(0, 4000) || '...';
  const r = await fetch(`${GRAPH}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }),
  });
  if (!r.ok) console.error('send failed', r.status, (await r.text()).slice(0, 300));
}

async function downloadMedia(mediaId) {
  const meta = await fetch(`${GRAPH}/${mediaId}`, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
  if (!meta.ok) throw new Error(`media meta ${meta.status}`);
  const { url, mime_type, file_size } = await meta.json();
  if (file_size && file_size > MAX_FILE_BYTES) throw new Error('TOO_BIG');
  const file = await fetch(url, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
  if (!file.ok) throw new Error(`media download ${file.status}`);
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > MAX_FILE_BYTES) throw new Error('TOO_BIG');
  return { mime: String(mime_type || '').split(';')[0].trim(), data: buf.toString('base64') };
}

// ---------- tools ----------
const functionDeclarations = [
  {
    name: 'save_memory',
    description: 'Save one lasting fact or preference about the user so it is remembered in future chats.',
    parameters: { type: 'OBJECT', properties: { fact: { type: 'STRING', description: 'One short sentence about the user, third person' } }, required: ['fact'] },
  },
  {
    name: 'forget_memory',
    description: 'Delete one remembered fact by its numeric id when the user asks to forget it.',
    parameters: { type: 'OBJECT', properties: { memory_id: { type: 'NUMBER', description: 'Numeric id shown as [id N] in the remembered list' } }, required: ['memory_id'] },
  },
];
if (BRAVE_API_KEY) {
  functionDeclarations.push({
    name: 'web_search',
    description: 'Search the web for latest news, prices, weather, sports scores and anything current.',
    parameters: { type: 'OBJECT', properties: { query: { type: 'STRING', description: 'Short search query' } }, required: ['query'] },
  });
}

async function runTool(name, args) {
  try {
    if (name === 'save_memory') {
      const fact = String(args.fact ?? '').trim().slice(0, 300);
      if (!fact) return { error: 'empty fact' };
      await addFact(fact);
      return { ok: true };
    }
    if (name === 'forget_memory') {
      await deleteFact(Number(args.memory_id));
      return { ok: true };
    }
    if (name === 'web_search') {
      const u = new URL('https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', String(args.query ?? ''));
      u.searchParams.set('count', '5');
      u.searchParams.set('country', 'IN');
      const r = await fetch(u, { headers: { 'X-Subscription-Token': BRAVE_API_KEY, Accept: 'application/json' } });
      if (!r.ok) return { error: `search failed ${r.status}` };
      const j = await r.json();
      return { results: (j.web?.results ?? []).slice(0, 5).map(x => ({ title: x.title, url: x.url, snippet: x.description })) };
    }
    return { error: 'unknown tool' };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// ---------- Gemini ----------
async function geminiCall(payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (r.ok) return r.json();
    const t = await r.text();
    if ([429, 500, 502, 503, 504].includes(r.status) && attempt <= 3) {
      await sleep(Math.min(2 ** attempt, 20) * 1000);
      continue;
    }
    throw new Error(`gemini ${r.status}: ${t.slice(0, 300)}`);
  }
}

function systemPrompt(facts) {
  const { text } = istNow();
  const mem = facts.length ? '\n\nRemembered about the user:\n' + facts.map(f => `- ${f.fact} [id ${f.id}]`).join('\n') : '';
  return `You are a smart, helpful personal AI assistant on WhatsApp for Dr. Anand Bhardwaj. Reply clearly and concisely in Hinglish or English, matching the user's language. Current date and time (India): ${text}. ` +
    `${BRAVE_API_KEY ? 'Use web_search for latest news, prices, weather and anything current. ' : ''}` +
    `If the user sends a voice note, photo or PDF, listen to or read it fully and answer what they ask; for a photo or document with no question, briefly say what it contains and key values. ` +
    `Use remembered facts silently when they help. When the user shares a lasting preference or fact about themselves, or asks you to remember something, call save_memory with one short sentence. When asked to forget something, call forget_memory with its id. ` +
    `Never save passwords, card, bank or ID numbers, or private details about patients or other people. Never show memory ids. ` +
    `You cannot send emails or read Gmail, Drive, Calendar or Notion in this version; say so if asked. ` +
    `Reply in plain text only: no Markdown, no asterisks, no headings. Use short lines and simple dashes or emojis for lists.${mem}`;
}

async function answer(userParts, historyText) {
  const { day } = istNow();
  const facts = await loadFacts();
  const history = await loadHistory(day);
  const contents = [
    ...history.map(h => ({ role: h.role, parts: [{ text: h.text }] })),
    { role: 'user', parts: userParts },
  ];
  for (let i = 0; i < 6; i++) {
    const res = await geminiCall({
      systemInstruction: { parts: [{ text: systemPrompt(facts) }] },
      contents,
      tools: [{ functionDeclarations }],
    });
    const content = res.candidates?.[0]?.content;
    if (!content) throw new Error('empty response: ' + JSON.stringify(res).slice(0, 200));
    const calls = (content.parts ?? []).filter(p => p.functionCall);
    if (!calls.length) {
      const text = (content.parts ?? []).map(p => p.text ?? '').join('').trim();
      await addHistory(day, 'user', historyText);
      await addHistory(day, 'model', text);
      return text || 'Samajh nahi aaya, dobara bhejo.';
    }
    contents.push(content);
    const responses = [];
    for (const c of calls) {
      const out = await runTool(c.functionCall.name, c.functionCall.args ?? {});
      responses.push({ functionResponse: { name: c.functionCall.name, response: out } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  return 'Thoda complicated ho gaya, simple tareeke se dobara poochho.';
}

// ---------- webhook handling ----------
const seen = new Set();
let chain = Promise.resolve();

async function handleMessage(msg, phoneNumberId) {
  if (msg.from !== OWNER_NUMBER) return;
  if (seen.has(msg.id)) return;
  seen.add(msg.id);
  if (seen.size > 500) seen.delete(seen.values().next().value);

  try {
    let parts, historyText;
    if (msg.type === 'text') {
      parts = [{ text: msg.text?.body ?? '' }];
      historyText = msg.text?.body ?? '';
    } else if (['audio', 'image', 'document'].includes(msg.type)) {
      const m = msg[msg.type];
      let media;
      try {
        media = await downloadMedia(m.id);
      } catch (e) {
        const text = e.message === 'TOO_BIG' ? 'File bahut badi hai (15 MB se kam bhejo).' : 'File padh nahi paya, dobara bhejo ya likh ke batao.';
        return sendText(phoneNumberId, msg.from, text);
      }
      const label = { audio: 'voice message', image: 'photo', document: `document${m.filename ? ' ' + m.filename : ''}` }[msg.type];
      const caption = m.caption ? ` Caption: ${m.caption}` : '';
      parts = [{ text: `The user sent a ${label}.${caption}` }, { inlineData: { mimeType: media.mime, data: media.data } }];
      historyText = `[User sent a ${label}.${caption}]`;
    } else {
      return;
    }
    const reply = await answer(parts, historyText);
    await sendText(phoneNumberId, msg.from, reply);
  } catch (e) {
    console.error('handle error', e);
    await sendText(phoneNumberId, msg.from, 'Abhi AI service mein dikkat aa rahi hai. Thodi der baad dobara try karo.');
  }
}

function verifySignature(raw, header) {
  if (!APP_SECRET) return true;
  if (!header?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');
  const got = header.slice(7);
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') { res.end('ok'); return; }

  if (url.pathname === '/webhook' && req.method === 'GET') {
    if (url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY_TOKEN) {
      res.end(url.searchParams.get('hub.challenge') ?? '');
    } else { res.statusCode = 403; res.end('forbidden'); }
    return;
  }

  if (url.pathname === '/webhook' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (!verifySignature(raw, req.headers['x-hub-signature-256'])) { res.statusCode = 401; res.end('bad signature'); return; }
    res.end('ok');
    try {
      const body = JSON.parse(raw.toString('utf8'));
      for (const entry of body.entry ?? []) for (const ch of entry.changes ?? []) {
        const v = ch.value ?? {};
        for (const m of v.messages ?? []) {
          chain = chain.then(() => handleMessage(m, v.metadata?.phone_number_id)).catch(e => console.error(e));
        }
      }
    } catch (e) { console.error('bad payload', e); }
    return;
  }

  res.statusCode = 404; res.end('not found');
});

await initDb();
server.listen(Number(PORT), () => console.log(`listening on ${PORT}`));
