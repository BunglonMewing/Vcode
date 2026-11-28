// Proxy AI Chatku yang dipakai dua tempat: server.js dan fungsi Vercel di api/.
// Cocok untuk Node http biasa maupun runtime Node Vercel (yang sudah mem-parse body JSON).

// Gateway OpenAI-compatible yang dipakai aplikasi ini (Runcomputer, Jakarta/Tokyo).
const DEFAULT_BASE_URL = 'https://api.runcomputer.cloud/v1';
const DEFAULT_MODEL = 'deepseek-v4.1-flash';
// Gateway menagih berdasarkan perkiraan biaya request. Tanpa batas token,
// permintaan normal bisa ditolak "saldo tidak mencukupi" walau saldo ada,
// dan model reasoning bisa berpikir sampai platform mematikan fungsi.
const DEFAULT_MAX_TOKENS = 4096;
// Foto ikut terkirim sebagai base64, jadi body jauh lebih besar dari chat teks.
const MAX_AI_BODY = 4 * 1024 * 1024;
const HEARTBEAT_MS = 15000;

// Vercel Hobby mematikan fungsi setelah 60 detik. Proxy berhenti sedikit lebih
// awal dan mengirim alasan yang jelas, bukan sambungan yang putus mendadak.
const VERCEL_TIMEOUT_MS = 55000;

// Dibaca per permintaan, bukan saat modul dimuat, agar variabel lingkungan
// (termasuk Environment Variables Vercel) langsung terpakai.
function config() {
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS) || (process.env.VERCEL ? VERCEL_TIMEOUT_MS : 180000);
  return {
    apiKey: process.env.AI_API_KEY || '',
    baseUrl: (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: process.env.AI_MODEL || DEFAULT_MODEL,
    maxTokens: Math.min(Math.max(Number(process.env.AI_MAX_TOKENS) || DEFAULT_MAX_TOKENS, 256), 16000),
    timeoutMs,
    connectMs: Math.min(Number(process.env.AI_CONNECT_TIMEOUT_MS) || 45000, Math.max(5000, timeoutMs - 3000)),
    idleMs: Math.min(Number(process.env.AI_IDLE_TIMEOUT_MS) || 60000, Math.max(5000, timeoutMs - 3000)),
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function safeHost(url) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).host;
  } catch {
    return '';
  }
}

function sendConfig(res) {
  const { apiKey, baseUrl, model } = config();
  return sendJson(res, 200, {
    configured: Boolean(apiKey && baseUrl),
    model,
    baseUrl: safeHost(baseUrl),
  });
}

async function readBody(req, limit) {
  // Vercel sudah mengisi req.body untuk content-type JSON.
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body) > limit) throw Object.assign(new Error('Permintaan terlalu besar'), { status: 413 });
      return JSON.parse(req.body);
    }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Permintaan terlalu besar'), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function providerMessage(raw, status) {
  const text = String(raw || '').trim();
  try {
    const data = JSON.parse(text);
    const detail = data?.error?.message || data?.error || data?.message;
    if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 600);
  } catch {
    // Bukan JSON: body mentah lebih berguna daripada tidak ada apa-apa.
  }
  return text.slice(0, 600) || `Penyedia AI menolak permintaan (HTTP ${status})`;
}

const IMAGE_DATA_URL = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const IMAGE_REMOTE_URL = /^https:\/\/[^\s]+$/i;

function sanitizePart(part) {
  if (!part || typeof part !== 'object') return null;

  if (part.type === 'text') {
    const text = typeof part.text === 'string' ? part.text.trim() : '';
    return text ? { type: 'text', text: text.slice(0, 20000) } : null;
  }

  if (part.type === 'image_url') {
    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    if (typeof url !== 'string') return null;
    if (!IMAGE_DATA_URL.test(url) && !IMAGE_REMOTE_URL.test(url)) return null;
    return { type: 'image_url', image_url: { url } };
  }

  return null;
}

function sanitizeMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];

  for (const item of raw.slice(-40)) {
    if (!item || !['system', 'user', 'assistant'].includes(item.role)) continue;

    if (typeof item.content === 'string') {
      if (!item.content.trim()) continue;
      out.push({ role: item.role, content: item.content });
      continue;
    }

    if (Array.isArray(item.content)) {
      const parts = item.content.slice(0, 8).map(sanitizePart).filter(Boolean);
      if (parts.length) out.push({ role: item.role, content: parts });
    }
  }

  return out;
}

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

// Meneruskan SSE penyedia apa adanya supaya browser bisa mengetik token per token.
async function handleChat(req, res) {
  const { apiKey, baseUrl, model, maxTokens, timeoutMs, connectMs, idleMs } = config();
  if (!apiKey || !baseUrl) {
    return sendJson(res, 503, {
      error: 'Proxy AI server belum lengkap: isi AI_API_KEY dan AI_BASE_URL di berkas .env atau di variabel lingkungan (termasuk Environment Variables Vercel), atau pakai Pengaturan AI di aplikasi.',
    });
  }

  let body;
  try {
    body = await readBody(req, MAX_AI_BODY);
  } catch (error) {
    return sendJson(res, error.status || 400, {
      error: error.status === 413
        ? 'Permintaan terlalu besar. Kurangi jumlah atau ukuran gambar, lalu coba lagi.'
        : 'Body JSON tidak valid',
    });
  }

  const messages = sanitizeMessages(body?.messages);
  if (!messages.length) return sendJson(res, 400, { error: 'messages kosong' });

  const controller = new AbortController();
  const timers = new Set();
  let closingReason = '';
  let heartbeat = null;

  const add = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timers.add(timer);
    return timer;
  };
  const drop = timer => {
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(timer);
  };
  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };

  res.on('close', () => {
    clearTimers();
    if (!res.writableFinished) controller.abort();
  });

  // Batas total: beri tahu klien sebelum platform mematikan fungsi.
  add(() => {
    closingReason = `Permintaan melebihi batas waktu ${Math.round(timeoutMs / 1000)} detik.`;
    controller.abort();
  }, timeoutMs);

  add(() => {
    if (res.headersSent && !res.writableEnded) {
      res.write(sseFrame({
        warning: 'Jawaban mendekati batas waktu server. Jawaban yang sudah tampil bisa disimpan, lalu kirim "lanjutkan".',
      }));
    }
  }, Math.max(1000, timeoutMs - 5000));

  const connectTimer = add(() => {
    closingReason = 'Penyedia AI tidak menjawab dalam batas waktu';
    controller.abort();
  }, connectMs);

  let upstream;
  try {
    upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : model,
        messages,
        stream: true,
        temperature: 0.7,
        max_tokens: Math.min(Math.max(Number(body.max_tokens) || maxTokens, 256), 16000),
      }),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimers();
    const reason = closingReason
      || (error?.name === 'AbortError'
        ? 'Penyedia AI tidak menjawab dalam batas waktu'
        : `Tidak bisa menghubungi ${safeHost(baseUrl)}`);
    return sendJson(res, 502, { error: `${reason}. Periksa AI_BASE_URL dan koneksi server.` });
  }

  drop(connectTimer);

  if (!upstream.ok || !upstream.body) {
    clearTimers();
    const detail = await upstream.text().catch(() => '');
    return sendJson(res, upstream.status || 502, { error: providerMessage(detail, upstream.status) });
  }

  res.writeHead(200, {
    'Content-Type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let idleTimer = null;
  const bumpIdle = () => {
    drop(idleTimer);
    idleTimer = add(() => {
      closingReason = `Penyedia AI berhenti mengirim data selama ${Math.round(idleMs / 1000)} detik.`;
      controller.abort();
    }, idleMs);
  };
  bumpIdle();

  // Komentar SSE menjaga proxy dan browser tetap terbuka selama model berpikir.
  heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': keep-alive\n\n');
    } catch {
      // Sambungan sudah tertutup; loop di bawah akan berhenti sendiri.
    }
  }, HEARTBEAT_MS);

  try {
    for await (const chunk of upstream.body) {
      if (res.writableEnded || res.destroyed) break;
      bumpIdle();
      res.write(chunk);
    }
  } catch {
    // Klien memutus sambungan atau penyedia menghentikan aliran di tengah jawaban.
  } finally {
    clearTimers();
    if (res.writableEnded || res.destroyed) return;

    // Sebelumnya koneksi hanya ditutup, sehingga chat menerima jawaban kosong.
    // Sekarang klien menerima alasan yang bisa ditampilkan.
    if (closingReason) {
      res.write(sseFrame({ error: `${closingReason} Jawaban yang sudah tampil tetap disimpan.` }));
    }
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

module.exports = { config, sendJson, sendConfig, handleChat, DEFAULT_MODEL };
