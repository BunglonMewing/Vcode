// AI transport for AI Chatku: talks to the Node proxy when one is configured,
// otherwise straight to an OpenAI-compatible endpoint with a key kept on device.

const SETTINGS_KEY = 'codevideo.ai.v1';
const HISTORY_KEY = 'codevideo.ai.chat.v1';
const SKILLS_KEY = 'codevideo.ai.skills.v1';
export const DEFAULT_MODEL = 'deepseek-v4.1-flash';
// Gateway menolak permintaan tanpa batas token bila saldo pas-pasan, dan model
// reasoning tanpa batas bisa berpikir melewati batas waktu fungsi server.
export const MAX_OUTPUT_TOKENS = 4096;
export const MAX_SKILL_BYTES = 64 * 1024;
const MAX_HISTORY = 40;
// The proxy sends a keep-alive comment every 15 seconds, so silence longer than
// that means a dead connection rather than a model still thinking. Panggilan
// langsung dari ponsel tidak punya heartbeat, jadi batasnya sendiri: gagal
// dalam 45 detik dengan alasan yang jelas lebih baik daripada menunggu kosong.
const SERVER_CONNECT_MS = 60000;
const SERVER_IDLE_MS = 45000;
const DIRECT_CONNECT_MS = 45000;
const DIRECT_IDLE_MS = 45000;

export function readSettings() {
  const fallback = { baseUrl: '', apiKey: '', model: DEFAULT_MODEL };
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...fallback, ...raw };
  } catch {
    return fallback;
  }
}

export function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the caller still gets the merged values.
  }
  return next;
}

export function normalizeBaseUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

export async function serverConfig() {
  try {
    const response = await fetch('api/ai/config', { cache: 'no-store', signal: timeoutSignal(4000) });
    if (!response.ok) return { configured: false };
    return await response.json();
  } catch {
    return { configured: false };
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'penyedia AI';
  }
}

// Proxy server didahulukan begitu punya kunci: kunci tetap di server dan
// sambungannya diberi heartbeat, jadi model yang lambat tidak memutus chat.
// Kunci yang tersimpan di perangkat hanya dipakai bila server tidak siap,
// misalnya di aplikasi Android tanpa backend.
export async function resolveTransport() {
  const settings = readSettings();
  const server = await serverConfig();
  if (server.configured) {
    return { mode: 'server', model: server.model || settings.model || DEFAULT_MODEL, label: 'server' };
  }

  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  if (settings.apiKey && baseUrl) {
    return {
      mode: 'direct',
      model: settings.model || DEFAULT_MODEL,
      baseUrl,
      host: hostOf(baseUrl),
      apiKey: settings.apiKey,
      label: 'perangkat',
    };
  }

  return { mode: 'none', model: settings.model || DEFAULT_MODEL };
}

function describeStatus(transport) {
  if (transport.mode === 'server') return { ready: true, text: 'AI siap · proxy server', detail: transport.model };
  if (transport.mode === 'direct') return { ready: true, text: 'AI siap · perangkat', detail: transport.model };
  return { ready: false, text: 'AI belum dikonfigurasi' };
}

export async function aiStatus() {
  return describeStatus(await resolveTransport());
}

function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value.message === 'string') return value.message.trim();
  if (typeof value.code === 'string') return value.code.trim();
  try {
    return JSON.stringify(value).slice(0, 400);
  } catch {
    return '';
  }
}

async function readError(response) {
  const text = await response.text().catch(() => '');
  try {
    const data = JSON.parse(text);
    const detail = data?.error?.message || data?.error || data?.message;
    const message = errorText(detail);
    if (message) return message;
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return text.trim().slice(0, 400) || `HTTP ${response.status}`;
}

async function* sseLines(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '').trim();
        buffer = buffer.slice(index + 1);
        if (line) yield line;
      }
    }
    const tail = buffer.trim();
    if (tail) yield tail;
  } finally {
    reader.releaseLock?.();
  }
}

function userContent(text, images) {
  if (!images?.length) return text;
  return [
    { type: 'text', text: text || 'Pakai gambar ini sebagai referensi visual.' },
    ...images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
  ];
}

// Earlier turns go out as text only: replaying every base64 photo would exceed
// the proxy body limit after a couple of messages.
function apiTurn(item) {
  const text = typeof item.content === 'string' ? item.content.trim() : '';
  const hadImage = item.images?.length || item.imageCount;
  return { role: item.role, content: text || (hadImage ? 'Pengguna melampirkan gambar referensi.' : '') };
}

function timeoutFailure(phase, ms, transport) {
  const seconds = Math.round(ms / 1000);
  let error;

  if (phase === 'connect') {
    error = transport.mode === 'server'
      ? new Error(`Proxy AI tidak menjawab dalam ${seconds} detik. Coba lagi; bila tetap gagal, periksa Environment Variables Vercel (AI_API_KEY dan AI_BASE_URL).`)
      : new Error(`${transport.host || 'Penyedia AI'} tidak menjawab dalam ${seconds} detik. Jaringan seluler sering memutus panggilan langsung ke penyedia AI; coba lagi atau pakai kunci lewat proxy server.`);
  } else {
    error = new Error(`AI berhenti mengirim data selama ${seconds} detik. Coba lagi atau pilih permintaan yang lebih pendek.`);
  }

  // Hanya permintaan yang belum mengirim satu token pun yang aman diulang.
  error.retryable = phase === 'connect';
  return error;
}

function isTransportError(error) {
  return error?.name === 'AbortError' || error?.name === 'TypeError' || error?.name === 'FetchError';
}

async function chatOnce({ transport, url, headers, body, connectMs, idleMs, signal, onDelta, onReasoning }) {
  const controller = new AbortController();
  let stoppedByUser = false;
  const stop = () => {
    stoppedByUser = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  }

  let watchdog = null;
  let phase = 'connect';
  let timeoutError = null;
  const armWatchdog = (ms, nextPhase) => {
    phase = nextPhase;
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      timeoutError = timeoutFailure(phase, ms, transport);
      controller.abort();
    }, ms);
  };
  armWatchdog(connectMs, 'connect');

  const explain = error => {
    if (timeoutError) return timeoutError;
    if (!isTransportError(error)) return error;
    if (error?.name === 'AbortError') {
      if (stoppedByUser) return error;
      return timeoutFailure(phase, phase === 'connect' ? connectMs : idleMs, transport);
    }

    const network = new Error(transport.mode === 'server'
      ? 'Tidak bisa menghubungi proxy AI. Periksa koneksi internet, lalu coba lagi.'
      : `Tidak bisa menghubungi ${transport.host || 'penyedia AI'} dari browser ini. Jaringan atau pemblokir konten bisa menolaknya; coba lagi atau pakai kunci lewat proxy server.`);
    network.retryable = true;
    network.cause = error;
    return network;
  };

  try {
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
    } catch (error) {
      throw explain(error);
    }

    if (!response.ok) throw new Error(await readError(response));
    if (!response.body) throw new Error('Penyedia AI mengirim respons tanpa isi.');

    armWatchdog(idleMs, 'idle');

    const type = response.headers.get('content-type') || '';
    if (type.includes('application/json')) {
      const data = await response.json();
      const failure = errorText(data?.error);
      if (failure) throw new Error(failure);
      const text = data?.choices?.[0]?.message?.content || data?.content || '';
      if (text) onDelta?.(text);
      return { text: typeof text === 'string' ? text : '', reasoning: '', finishReason: null, notice: '' };
    }

    let text = '';
    let reasoning = '';
    let finishReason = null;
    let notice = '';

    try {
      for await (const line of sseLines(response.body)) {
        armWatchdog(idleMs, 'idle');
        // Proxy keep-alive comments and blank frames.
        if (line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;

        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') break;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        // The proxy reports its own timeouts as an SSE error frame so the chat
        // can show a reason instead of an empty answer.
        const failure = errorText(parsed?.error);
        if (failure) throw new Error(failure);
        if (typeof parsed?.warning === 'string' && parsed.warning.trim()) {
          notice = parsed.warning.trim();
          continue;
        }

        const choice = parsed?.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || choice.message || {};

        const think = typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
        if (think) {
          reasoning += think;
          onReasoning?.(think);
        }

        const chunk = typeof delta.content === 'string' ? delta.content : '';
        if (chunk) {
          text += chunk;
          onDelta?.(chunk);
        }

        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    } catch (error) {
      throw explain(error);
    }

    return { text, reasoning, finishReason, notice };
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener?.('abort', stop);
  }
}

export async function streamChat({ messages, model, signal, onDelta, onReasoning }) {
  const transport = await resolveTransport();
  if (transport.mode === 'none') {
    throw new Error('Belum ada kunci AI. Isi AI_API_KEY di Environment Variables server, atau buka Pengaturan AI dan isi base URL serta API key.');
  }

  let url;
  const headers = { 'Content-Type': 'application/json' };
  if (transport.mode === 'server') {
    url = 'api/ai/chat';
  } else {
    url = `${transport.baseUrl}/chat/completions`;
    headers.Authorization = `Bearer ${transport.apiKey}`;
  }

  const body = JSON.stringify({
    model: model || transport.model,
    messages,
    stream: true,
    temperature: 0.7,
    max_tokens: MAX_OUTPUT_TOKENS,
  });

  const connectMs = transport.mode === 'server' ? SERVER_CONNECT_MS : DIRECT_CONNECT_MS;
  const idleMs = transport.mode === 'server' ? SERVER_IDLE_MS : DIRECT_IDLE_MS;

  let delivered = false;
  const emitDelta = value => {
    delivered = true;
    onDelta?.(value);
  };
  const emitReasoning = value => {
    delivered = true;
    onReasoning?.(value);
  };

  // Satu percobaan ulang diam-diam saat sambungan mati sebelum ada token:
  // jaringan seluler jauh lebih sering menjatuhkan permintaan pertama.
  // Jawaban yang sudah mulai tampil tidak pernah diulang, jadi tidak ada teks ganda.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await chatOnce({
        transport,
        url,
        headers,
        body,
        connectMs,
        idleMs,
        signal,
        onDelta: emitDelta,
        onReasoning: emitReasoning,
      });
    } catch (error) {
      const canRetry = attempt === 0
        && !delivered
        && error?.retryable === true
        && error?.name !== 'AbortError'
        && !signal?.aborted;
      if (!canRetry) throw error;
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  }
}

function clampHistory(list) {
  // Images stay in memory for the current session only; persisting base64
  // photos would fill the localStorage quota after a couple of messages.
  return list.slice(-MAX_HISTORY).map(item => {
    if (!item.images?.length) return item;
    const { images, ...rest } = item;
    return { ...rest, imageCount: images.length };
  });
}

export function readHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    return list.filter(item => item && typeof item.content === 'string' && !item.error);
  } catch {
    return [];
  }
}

export function writeHistory(messages) {
  const trimmed = messages.slice(-MAX_HISTORY);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(clampHistory(trimmed)));
  } catch {
    // Ignore quota errors; the conversation still works in memory.
  }
  return trimmed;
}

export function clearHistory() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Nothing to clear.
  }
}

// --- Uploaded skills -------------------------------------------------------

function skillId(name) {
  const stem = String(name || 'skill')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'skill';
  return `up-${stem}-${Date.now().toString(36)}`;
}

export function readUploadedSkills() {
  try {
    const list = JSON.parse(localStorage.getItem(SKILLS_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    return list.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string');
  } catch {
    return [];
  }
}

export function saveUploadedSkill(skill) {
  const list = readUploadedSkills().filter(item => item.id !== skill.id);
  list.unshift(skill);
  try {
    localStorage.setItem(SKILLS_KEY, JSON.stringify(list));
  } catch {
    throw new Error('Penyimpanan browser penuh. Hapus skill lama dulu.');
  }
  return list;
}

export function deleteUploadedSkill(id) {
  const list = readUploadedSkills().filter(item => item.id !== id);
  try {
    localStorage.setItem(SKILLS_KEY, JSON.stringify(list));
  } catch {
    // Nothing else to do; the removed skill stays out of this session.
  }
  return list;
}

export function createUploadedSkill(fileName, text) {
  const body = String(text || '').slice(0, MAX_SKILL_BYTES).trim();
  if (!body) throw new Error('Berkas skill kosong.');

  const stem = String(fileName || 'skill').replace(/\.[^.]+$/, '').trim() || 'Skill';
  const name = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').slice(0, 48);
  const description = body
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line && !line.startsWith('#') && !line.startsWith('---') && !line.includes(':'))
    || 'Skill yang kamu unggah.';

  return {
    id: skillId(fileName),
    name,
    group: 'Unggahan',
    description: description.slice(0, 140),
    text: body,
    uploaded: true,
    size: body.length,
  };
}

const CODE_FENCE = /```([a-zA-Z0-9+#-]*)\n([\s\S]*?)```/g;

export function extractCode(text) {
  if (typeof text !== 'string') return null;
  const blocks = [];
  let match;
  CODE_FENCE.lastIndex = 0;
  while ((match = CODE_FENCE.exec(text)) !== null) {
    const language = (match[1] || '').toLowerCase();
    const body = match[2].trim();
    if (!body) continue;
    blocks.push({ language, body });
  }
  if (!blocks.length) return null;

  const preferred = blocks.find(block => ['js', 'javascript', 'mjs', 'jsx'].includes(block.language))
    || blocks.find(block => !!block.language === false)
    || blocks[blocks.length - 1];
  return preferred.body;
}

const BASE_PROMPT = `Kamu adalah mesin composition untuk aplikasi "Code → Video". Aplikasi ini menggambar
setiap frame ke canvas 2D lalu meng-encode-nya jadi MP4 di browser.

Kontrak composition (body fungsi):
- Variabel tersedia: ctx (CanvasRenderingContext2D), t (detik), W, H (piksel), D (durasi detik), P (props).
- Helper tersedia langsung: interpolate(), spring(), Easing, Sequence(), random(), clamp(), lerp().
- FPS tersedia sebagai konstanta angka. frame = Math.round(t * FPS).
- Props dideklarasikan di baris pertama: /* props [ {"key","label","type","value"} ] */ dengan type
  text | color | range | number | checkbox.
- Metadata opsional: /* meta {"duration":6,"fps":30,"ratio":"16:9","width":1080} */.

Aturan keras:
1. Deterministik: hanya bergantung pada t/frame. Tanpa Math.random(), Date, performance.
2. Render harus mulai dari latar penuh, tidak bergantung frame sebelumnya.
3. Semua ukuran relatif terhadap W, H, atau U = Math.min(W, H).
4. Reset globalAlpha, shadow, filter, letterSpacing setelah dipakai.
5. Dilarang: import, require, fetch, document, window, Image dari URL luar.
6. Jangan mendeklarasikan ulang ctx, t, W, H, D, P, atau FPS.

Gambar lampiran dari pengguna:
- Gambar adalah referensi visual: logo, poster, screenshot, atau moodboard.
- Kamu tidak bisa menyisipkan file gambar ke canvas. Terjemahkan isinya lewat warna, bentuk,
  tipografi, dan komposisi.
- Sebutkan singkat penggantian yang kamu lakukan bila elemen foto tidak bisa ditiru persis.

Format jawaban:
- Satu blok kode JavaScript yang siap ditempel, lalu maksimal tiga kalimat penjelasan.
- Blok kode pertama harus lengkap dan bisa dirender tanpa edit.`;

export function buildMessages({ skills, history, currentCode, userText, images = [] }) {
  const parts = [BASE_PROMPT];

  for (const skill of skills) {
    parts.push(`\n--- SKILL: ${skill.name} ---\nIkuti aturan dan gaya di bawah ini bila relevan.\n${skill.text.trim()}`);
  }

  if (currentCode && currentCode.trim()) {
    parts.push(`\n--- COMPOSITION SAAT INI DI EDITOR ---\n${currentCode.trim().slice(0, 6000)}`);
  }

  const system = { role: 'system', content: parts.join('\n') };
  const turns = history
    .filter(item => item && !item.error && ['user', 'assistant'].includes(item.role))
    .filter(item => (typeof item.content === 'string' && item.content.trim()) || item.images?.length || item.imageCount)
    .slice(-16)
    .map(apiTurn);

  return [system, ...turns, { role: 'user', content: userContent(userText, images) }];
}
