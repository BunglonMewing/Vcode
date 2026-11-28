import {
  DEFAULT_MODEL,
  MAX_SKILL_BYTES,
  aiStatus,
  buildMessages,
  clearHistory,
  createUploadedSkill,
  deleteUploadedSkill,
  extractCode,
  readHistory,
  readSettings,
  readUploadedSkills,
  saveUploadedSkill,
  streamChat,
  writeHistory,
  writeSettings,
} from './ai.js';

const QUICK_PROMPTS = [
  { label: 'Logo reveal', text: 'Buat logo reveal 5 detik: lingkaran aksen tumbuh dengan spring, nama brand muncul dari bawah. Latar gelap.' },
  { label: 'Caption bergerak', text: 'Buat caption bergerak 9:16 durasi 8 detik dengan empat baris teks yang masuk bergantian, teks besar dan mudah dibaca di ponsel.' },
  { label: 'Data viz', text: 'Buat video bar chart 5 detik yang batangnya tumbuh satu per satu dengan angka di atas tiap batang.' },
  { label: 'Intro produk', text: 'Buat intro produk 10 detik dengan tiga adegan: nama, tiga keunggulan, lalu penutup. Gaya bersih, satu warna aksen.' },
];

const MAX_IMAGES = 3;
const MAX_IMAGE_EDGE = 1024;
const MAX_IMAGE_CHARS = 1.1e6;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function initAiPage(api) {
  const $ = id => document.getElementById(id);
  const log = $('chatLog');
  const form = $('chatForm');
  const input = $('chatInput');
  const sendBtn = $('chatSend');
  const stopBtn = $('chatStop');
  const attachBtn = $('chatAttach');
  const imageInput = $('chatImage');
  const attachList = $('attachList');
  const statusEl = $('aiStatus');
  const hintEl = $('aiSetupHint');
  const skillSummaryText = $('skillSummaryText');
  const aiDialog = $('aiDialog');
  const skillDialog = $('skillDialog');
  const skillListEl = $('skillList');
  const skillFile = $('skillFile');
  const card = $('page-ai').querySelector('.card--chat');

  let messages = readHistory();
  let skills = [];
  let activeSkills = new Set();
  let attachments = [];
  let sending = false;
  let controller = null;
  let status = { ready: false, text: 'Memeriksa AI…' };
  let lastPrompt = null;

  function setStatus(next) {
    status = next;
    statusEl.textContent = next.text;
    statusEl.title = next.detail || next.text;
    statusEl.classList.toggle('is-off', !next.ready);

    const wasHidden = hintEl.hidden;
    hintEl.hidden = next.ready;
    // Showing the setup banner shrinks the log; keep the conversation pinned.
    if (wasHidden !== hintEl.hidden) requestAnimationFrame(scrollToEnd);
  }

  async function refreshStatus() {
    try {
      setStatus(await aiStatus());
    } catch {
      setStatus({ ready: false, text: 'AI tidak bisa diperiksa' });
    }
  }

  function atBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 96;
  }

  function scrollToEnd() {
    log.scrollTop = log.scrollHeight;
  }

  function formatContent(text) {
    const fragment = document.createDocumentFragment();
    let buffer = [];
    let inFence = false;

    const flushProse = () => {
      const prose = buffer.join('\n').trim();
      buffer = [];
      if (!prose) return;
      fragment.appendChild(el('p', null, prose));
    };

    const flushCode = () => {
      const body = buffer.join('\n').replace(/\s+$/, '');
      buffer = [];
      if (!body.trim()) return;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = body;
      pre.appendChild(code);
      fragment.appendChild(pre);
    };

    for (const line of String(text).split('\n')) {
      if (line.trimStart().startsWith('```')) {
        if (inFence) {
          flushCode();
          inFence = false;
        } else {
          flushProse();
          inFence = true;
        }
        continue;
      }
      buffer.push(line);
    }

    if (inFence) flushCode();
    else flushProse();
    return fragment;
  }

  function shotsNode(images) {
    const wrap = el('div', 'msg__shots');
    images.forEach(image => {
      const img = document.createElement('img');
      img.src = image.dataUrl;
      img.alt = `Lampiran ${image.name}`;
      img.width = 108;
      img.height = 108;
      img.loading = 'lazy';
      wrap.appendChild(img);
    });
    return wrap;
  }

  function thinkBlock(text, open) {
    const details = document.createElement('details');
    details.className = 'msg__think';
    details.open = Boolean(open);
    const summary = el('summary', null, thinkLabel(text));
    const pre = document.createElement('pre');
    pre.textContent = text;
    details.append(summary, pre);
    return details;
  }

  function thinkLabel(text) {
    return `Proses berpikir · ${text.length.toLocaleString('id-ID')} karakter`;
  }

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    }
  }

  function iconButton(icon, label, onClick, extra = '') {
    const button = el('button', `icon-btn ${extra}`.trim());
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = `<span class="ms" aria-hidden="true">${icon}</span>`;
    button.addEventListener('click', onClick);
    return button;
  }

  function messageActions(message) {
    const text = typeof message.content === 'string' ? message.content : '';
    const code = message.code || extractCode(text);
    const row = el('div', 'msg__actions');

    if (code) {
      const applyBtn = el('button', 'btn btn--tonal');
      applyBtn.type = 'button';
      applyBtn.innerHTML = '<span class="ms" aria-hidden="true">code</span> Pakai kode';
      applyBtn.addEventListener('click', () => {
        api.applyCode(code);
        api.toast('Kode AI dipasang di editor', 'success', 'smart_toy');
      });

      const renderBtn = el('button', 'btn btn--filled');
      renderBtn.type = 'button';
      renderBtn.innerHTML = '<span class="ms" aria-hidden="true">movie</span> Render';
      renderBtn.addEventListener('click', () => {
        api.applyCode(code);
        api.renderNow();
      });

      row.append(applyBtn, renderBtn);
    }

    const copyTarget = code || text;
    if (copyTarget) {
      row.appendChild(iconButton('content_copy', code ? 'Salin kode' : 'Salin jawaban', async () => {
        const ok = await writeClipboard(copyTarget);
        api.toast(ok ? 'Disalin' : 'Browser menolak akses clipboard', ok ? 'success' : 'warn', 'content_copy');
      }));
    }

    return row.childNodes.length ? row : null;
  }

  function messageNode(message, index) {
    const isError = Boolean(message.error);
    const article = el('article', `msg msg--${message.role}${isError ? ' msg--error' : ''}`);
    article.dataset.index = String(index);

    if (message.role === 'assistant') {
      const avatar = el('div', 'msg__avatar');
      avatar.innerHTML = `<span class="ms" aria-hidden="true">${isError ? 'report' : 'smart_toy'}</span>`;
      const stack = el('div', 'msg__stack');

      if (message.reasoning) stack.appendChild(thinkBlock(message.reasoning));

      if (message.content) {
        const body = el('div', 'msg__body');
        body.appendChild(formatContent(message.content));
        stack.appendChild(body);
      }

      if (message.note) stack.appendChild(el('p', 'msg__note', message.note));

      const actions = messageActions(message);
      if (actions) stack.appendChild(actions);

      if (message.canRetry && lastPrompt) {
        const retry = el('button', 'btn btn--tonal');
        retry.type = 'button';
        retry.innerHTML = '<span class="ms" aria-hidden="true">refresh</span> Coba lagi';
        retry.addEventListener('click', retryLast);
        if (!actions) stack.appendChild(retry);
        else actions.appendChild(retry);
      }

      article.append(avatar, stack);
      return article;
    }

    const body = el('div', 'msg__body');
    if (message.images?.length) body.appendChild(shotsNode(message.images));
    if (message.content) body.appendChild(formatContent(message.content));
    if (body.childNodes.length) article.appendChild(body);

    if (message.imageCount) {
      article.appendChild(el('p', 'msg__note', `${message.imageCount} gambar tidak ikut tersimpan di riwayat`));
    }

    return article;
  }

  function emptyNode() {
    const box = el('div', 'empty');
    box.innerHTML = '<span class="ms" aria-hidden="true">smart_toy</span>'
      + '<div class="empty__title">Mulai dari kalimat atau gambar</div>'
      + '<p class="body">Contoh: "buat logo reveal 5 detik dengan warna ungu". Kamu juga bisa melampirkan poster atau screenshot sebagai referensi visual.</p>';
    return box;
  }

  function renderMessages() {
    log.innerHTML = '';
    if (!messages.length) log.appendChild(emptyNode());
    else messages.forEach((message, index) => log.appendChild(messageNode(message, index)));
    scrollToEnd();
  }

  function pendingNode() {
    const article = el('article', 'msg msg--assistant');
    article.id = 'msgPending';
    const avatar = el('div', 'msg__avatar');
    avatar.innerHTML = '<span class="ms" aria-hidden="true">smart_toy</span>';
    const stack = el('div', 'msg__stack');
    const body = el('div', 'msg__body');
    const wait = el('span', 'msg__wait');
    const typing = el('span', 'typing');
    typing.setAttribute('aria-label', 'AI sedang menulis');
    for (let i = 0; i < 3; i++) typing.appendChild(document.createElement('span'));
    const phase = el('span', 'msg__phase', 'Menghubungi AI…');
    wait.append(typing, phase);
    body.appendChild(wait);
    stack.appendChild(body);
    article.append(avatar, stack);

    log.querySelector('.empty')?.remove();
    log.appendChild(article);
    scrollToEnd();

    return { article, stack, body, wait, phase, details: null, detailsPre: null, detailsSummary: null, answerBody: null };
  }

  function setBusy(value) {
    sending = value;
    input.disabled = value;
    sendBtn.hidden = value;
    stopBtn.hidden = !value;
    attachBtn.disabled = value;
    form.classList.toggle('is-busy', value);
    if (!value) autoGrow();
  }

  function loadSkillText(ids) {
    const chosen = skills.filter(skill => ids.has(skill.id));
    return Promise.all(chosen.map(async skill => {
      if (skill.uploaded) return { ...skill, text: skill.text };
      try {
        const response = await fetch(`skills/${skill.file}`, { cache: 'no-store' });
        if (!response.ok) return null;
        return { ...skill, text: await response.text() };
      } catch {
        return null;
      }
    })).then(list => list.filter(Boolean));
  }

  function failureNote(result) {
    const notes = [];
    if (result?.notice) notes.push(result.notice);
    if (result?.finishReason === 'length') notes.push('Jawaban terpotong karena batas panjang model. Kirim "lanjutkan" untuk meneruskan.');
    return notes.join(' ') || undefined;
  }

  async function run({ prompt, images, history }) {
    if (sending) return;
    const pending = pendingNode();
    setBusy(true);
    controller = new AbortController();
    lastPrompt = { prompt, images };

    const stick = atBottom();
    let answer = '';
    let thought = '';
    let frame = null;
    let lastPaint = 0;

    const paint = () => {
      if (thought) {
        if (!pending.details) {
          pending.details = thinkBlock('', true);
          pending.detailsPre = pending.details.querySelector('pre');
          pending.detailsSummary = pending.details.querySelector('summary');
          pending.stack.insertBefore(pending.details, pending.stack.firstChild);
        }
        pending.detailsPre.textContent = thought;
        pending.detailsSummary.textContent = thinkLabel(thought);
        if (answer) pending.details.open = false;
      }

      if (answer.trim()) {
        if (!pending.answerBody) {
          pending.wait.remove();
          pending.answerBody = el('div', 'msg__body');
          pending.stack.appendChild(pending.answerBody);
        }
        pending.answerBody.replaceChildren(formatContent(answer));
      } else {
        pending.phase.textContent = thought ? 'Menyusun jawaban…' : 'Menunggu AI…';
      }

      if (stick) scrollToEnd();
    };

    const schedulePaint = () => {
      if (frame) return;
      frame = requestAnimationFrame(now => {
        frame = null;
        if (now - lastPaint < 80) {
          schedulePaint();
          return;
        }
        lastPaint = now;
        paint();
      });
    };

    try {
      const skillDocs = await loadSkillText(activeSkills);
      if (activeSkills.size && !skillDocs.length) {
        api.toast('Skill tidak bisa dimuat. AI tetap jalan tanpa skill.', 'warn', 'auto_awesome');
      }

      const payload = buildMessages({
        skills: skillDocs,
        history,
        currentCode: api.getCode(),
        userText: prompt,
        images,
      });

      const result = await streamChat({
        messages: payload,
        model: readSettings().model || DEFAULT_MODEL,
        signal: controller.signal,
        onDelta: delta => {
          answer += delta;
          schedulePaint();
        },
        onReasoning: delta => {
          thought += delta;
          schedulePaint();
        },
      });

      if (!answer.trim() && result?.text) answer = result.text;
      if (!thought.trim() && result?.reasoning) thought = result.reasoning;

      if (answer.trim()) {
        messages.push({
          role: 'assistant',
          content: answer,
          code: extractCode(answer) || undefined,
          reasoning: thought.trim() ? thought.trim() : undefined,
          note: failureNote(result),
        });
        lastPrompt = null;
      } else if (thought.trim()) {
        // Long reasoning requests sometimes return only reasoning tokens.
        // Showing them beats saving an empty answer.
        messages.push({
          role: 'assistant',
          content: thought.trim(),
          code: extractCode(thought) || undefined,
          note: 'Model mengirim proses berpikir tanpa jawaban akhir. Coba lagi, atau pakai model lain di Pengaturan AI.',
        });
        lastPrompt = null;
      } else {
        throw new Error(result?.finishReason === 'length'
          ? 'Jawaban terpotong sebelum ada isi. Coba permintaan yang lebih pendek.'
          : 'AI menutup sambungan tanpa mengirim jawaban.');
      }

      messages = writeHistory(messages);
    } catch (error) {
      const aborted = error?.name === 'AbortError';
      const detail = aborted ? 'Dihentikan sebelum AI menjawab.' : (error?.message || 'Permintaan gagal.');

      if (answer.trim()) {
        messages.push({
          role: 'assistant',
          content: answer,
          code: extractCode(answer) || undefined,
          reasoning: thought.trim() ? thought.trim() : undefined,
        });
        messages.push({
          role: 'assistant',
          content: aborted ? 'Dihentikan. Jawaban di atas disimpan sebagian.' : `Terputus: ${detail}`,
          error: true,
        });
      } else if (thought.trim() && !aborted) {
        messages.push({ role: 'assistant', content: thought.trim(), note: `Jawaban kosong: ${detail}` });
      } else {
        messages.push({
          role: 'assistant',
          content: aborted ? 'Dihentikan.' : detail,
          error: true,
          canRetry: !aborted,
        });
      }

      messages = writeHistory(messages);
      if (!aborted) api.toast(detail, 'error', 'error');
    } finally {
      if (frame) cancelAnimationFrame(frame);
      pending.article.remove();
      controller = null;
      setBusy(false);
      renderMessages();
      input.focus();
    }
  }

  async function send(text) {
    if (sending) return;
    const prompt = text.trim();
    const images = attachments.slice();
    if (!prompt && !images.length) return;

    attachments = [];
    renderAttachments();

    messages.push({ role: 'user', content: prompt, images: images.length ? images : undefined });
    messages = writeHistory(messages);
    renderMessages();
    lastPrompt = { prompt, images };

    await run({ prompt, images, history: messages.slice(0, -1) });
  }

  function retryLast() {
    if (sending || !lastPrompt) return;
    while (messages.length && messages[messages.length - 1].error) messages.pop();
    messages = writeHistory(messages);
    renderMessages();
    run({ prompt: lastPrompt.prompt, images: lastPrompt.images, history: messages.slice(0, -1) });
  }

  // --- Composer ------------------------------------------------------------

  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value;
    input.value = '';
    autoGrow();
    send(text);
  });

  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });

  function autoGrow() {
    input.style.height = 'auto';
    // scrollHeight excludes the border, and the field is border-box.
    input.style.height = `${Math.min(132, input.scrollHeight + 2)}px`;
  }
  input.addEventListener('input', autoGrow);

  stopBtn.addEventListener('click', () => controller?.abort());

  // --- Image attachments ---------------------------------------------------

  function renderAttachments() {
    attachList.innerHTML = '';
    attachList.hidden = attachments.length === 0;

    attachments.forEach(image => {
      const box = el('div', 'attach');
      const img = document.createElement('img');
      img.src = image.dataUrl;
      img.alt = image.name;
      img.width = 62;
      img.height = 62;
      box.appendChild(img);

      const remove = el('button', 'attach__remove');
      remove.type = 'button';
      remove.title = 'Hapus gambar';
      remove.setAttribute('aria-label', 'Hapus gambar');
      remove.innerHTML = '<span class="ms" aria-hidden="true">close</span>';
      remove.addEventListener('click', () => {
        attachments = attachments.filter(item => item.id !== image.id);
        renderAttachments();
      });
      box.appendChild(remove);
      attachList.appendChild(box);
    });
  }

  function loadImageElement(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('format gambar tidak didukung'));
      img.src = url;
    });
  }

  async function prepareImage(file) {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('ukuran lebih dari 12 MB');
    const url = URL.createObjectURL(file);

    try {
      const img = await loadImageElement(url);
      let edge = MAX_IMAGE_EDGE;
      let dataUrl = '';

      for (let attempt = 0; attempt < 3; attempt++) {
        const scale = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
        const width = Math.max(1, Math.round(img.naturalWidth * scale));
        const height = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        dataUrl = canvas.toDataURL('image/jpeg', attempt === 0 ? 0.82 : 0.62);
        if (dataUrl.length <= MAX_IMAGE_CHARS) break;
        edge = Math.round(edge * 0.72);
      }

      if (!dataUrl || dataUrl.length > MAX_IMAGE_CHARS) throw new Error('gambar masih terlalu besar setelah dikompres');

      return {
        id: `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'gambar',
        dataUrl,
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function addImageFiles(files) {
    const list = [...files].filter(file => file && file.type.startsWith('image/'));
    if (!list.length) {
      api.toast('Hanya berkas gambar yang bisa dilampirkan', 'warn', 'image');
      return;
    }

    const room = MAX_IMAGES - attachments.length;
    if (room <= 0) {
      api.toast(`Maksimal ${MAX_IMAGES} gambar per pesan`, 'warn', 'image');
      return;
    }

    attachBtn.disabled = true;
    for (const file of list.slice(0, room)) {
      try {
        attachments.push(await prepareImage(file));
      } catch (error) {
        api.toast(`${file.name}: ${error.message}`, 'error', 'broken_image');
      }
    }
    if (!sending) attachBtn.disabled = false;

    renderAttachments();
    if (list.length > room) api.toast(`Hanya ${room} gambar pertama yang dilampirkan`, 'warn', 'image');
  }

  attachBtn.addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {
    addImageFiles([...imageInput.files]);
    imageInput.value = '';
  });

  input.addEventListener('paste', event => {
    const items = [...(event.clipboardData?.items || [])];
    const files = items
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    addImageFiles(files);
  });

  ['dragenter', 'dragover'].forEach(type => {
    card.addEventListener(type, event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      card.classList.add('is-dropping');
    });
  });
  ['dragleave', 'dragend'].forEach(type => {
    card.addEventListener(type, () => card.classList.remove('is-dropping'));
  });
  card.addEventListener('drop', event => {
    event.preventDefault();
    card.classList.remove('is-dropping');
    if (event.dataTransfer?.files?.length) addImageFiles(event.dataTransfer.files);
  });

  // --- Skills --------------------------------------------------------------

  function renderSkillSummary() {
    if (!skills.length) {
      skillSummaryText.textContent = 'Skill AI';
      return;
    }
    const active = skills.filter(skill => activeSkills.has(skill.id)).length;
    skillSummaryText.textContent = `${active} dari ${skills.length} skill aktif`;
  }

  function renderSkills() {
    skillListEl.innerHTML = '';

    if (!skills.length) {
      skillListEl.appendChild(el('p', 'support', 'Daftar skill bawaan tidak bisa dimuat. Kamu masih bisa mengunggah skill sendiri.'));
      return;
    }

    let group = '';
    skills.forEach(skill => {
      if (skill.group !== group) {
        group = skill.group || 'Skill';
        skillListEl.appendChild(el('div', 'skill-group', group));
      }

      const row = el('div', 'skill-item');
      const text = el('div', 'skill-item__text');
      text.appendChild(el('div', 'skill-item__name', skill.name));
      if (skill.description) text.appendChild(el('div', 'skill-item__desc', skill.description));
      row.appendChild(text);

      const toggle = document.createElement('label');
      toggle.className = 'switch';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = activeSkills.has(skill.id);
      checkbox.setAttribute('aria-label', `Pakai skill ${skill.name}`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) activeSkills.add(skill.id);
        else activeSkills.delete(skill.id);
        renderSkillSummary();
      });
      const track = el('span', 'switch__track');
      track.setAttribute('aria-hidden', 'true');
      toggle.append(checkbox, track);
      row.appendChild(toggle);

      if (skill.uploaded) {
        row.appendChild(iconButton('delete', `Hapus skill ${skill.name}`, () => {
          deleteUploadedSkill(skill.id);
          skills = skills.filter(item => item.id !== skill.id);
          activeSkills.delete(skill.id);
          renderSkills();
          renderSkillSummary();
          api.toast('Skill dihapus', 'warn', 'delete');
        }, 'icon-btn--error'));
      }

      skillListEl.appendChild(row);
    });
  }

  async function handleSkillFiles(files) {
    let added = 0;

    for (const file of files) {
      if (file.size > MAX_SKILL_BYTES) {
        api.toast(`${file.name} lebih dari 64 KB`, 'warn', 'error');
        continue;
      }

      const text = await file.text().catch(() => '');
      if (!text.trim()) {
        api.toast(`${file.name} kosong`, 'warn', 'error');
        continue;
      }

      try {
        const skill = createUploadedSkill(file.name, text);
        saveUploadedSkill(skill);
        skills.push(skill);
        activeSkills.add(skill.id);
        added++;
      } catch (error) {
        api.toast(`${file.name}: ${error.message}`, 'error', 'error');
      }
    }

    skillFile.value = '';
    if (!added) return;

    renderSkills();
    renderSkillSummary();
    api.toast(`${added} skill ditambahkan dan langsung aktif`, 'success', 'auto_awesome');
  }

  async function loadSkills() {
    let builtin = [];
    try {
      const response = await fetch('skills/index.json', { cache: 'no-store' });
      if (response.ok) builtin = await response.json();
    } catch {
      builtin = [];
    }

    skills = [...builtin, ...readUploadedSkills()];
    activeSkills = new Set(skills.map(skill => skill.id));
    renderSkills();
    renderSkillSummary();
  }

  $('skillSummary').addEventListener('click', () => {
    renderSkills();
    skillDialog.showModal();
  });
  $('skillPick').addEventListener('click', () => skillFile.click());
  $('skillClose').addEventListener('click', () => skillDialog.close());
  $('skillDone').addEventListener('click', () => skillDialog.close());
  skillDialog.addEventListener('click', event => {
    if (event.target === skillDialog) skillDialog.close();
  });
  skillFile.addEventListener('change', () => handleSkillFiles([...skillFile.files]));

  // --- Quick prompts and settings -----------------------------------------

  function renderQuickPrompts() {
    const row = $('aiQuick');
    row.innerHTML = '';
    QUICK_PROMPTS.forEach(item => {
      const chip = el('button', 'chip chip--quick', item.label);
      chip.type = 'button';
      chip.title = item.text;
      chip.addEventListener('click', () => {
        input.value = item.text;
        autoGrow();
        input.focus();
      });
      row.appendChild(chip);
    });
  }

  $('chatClear').addEventListener('click', () => {
    if (!messages.length && !attachments.length) return;
    clearHistory();
    messages = [];
    attachments = [];
    lastPrompt = null;
    renderAttachments();
    renderMessages();
    api.toast('Riwayat chat dihapus', 'warn', 'delete');
  });

  function fillDialog() {
    const settings = readSettings();
    $('aiBase').value = settings.baseUrl || '';
    $('aiKey').value = settings.apiKey || '';
    $('aiModel').value = settings.model || DEFAULT_MODEL;
  }

  $('aiConfigure').addEventListener('click', () => {
    fillDialog();
    aiDialog.showModal();
  });

  $('aiSave').addEventListener('click', async event => {
    event.preventDefault();
    writeSettings({
      baseUrl: $('aiBase').value.trim(),
      apiKey: $('aiKey').value.trim(),
      model: $('aiModel').value.trim() || DEFAULT_MODEL,
    });
    aiDialog.close();
    await refreshStatus();
    api.toast(status.ready ? 'Pengaturan AI disimpan' : 'Pengaturan disimpan, tapi kunci belum lengkap', status.ready ? 'success' : 'warn', 'settings');
  });

  $('aiCancel').addEventListener('click', () => aiDialog.close());

  renderQuickPrompts();
  renderMessages();
  renderAttachments();
  renderSkillSummary();
  loadSkills();
  refreshStatus();
  autoGrow();

  return { refreshStatus };
}
