const $ = (id) => document.getElementById(id);
const form = $('form');
const field = (name) => form.elements.namedItem(name);
const items = [];
const chunkSize = 4 * 1024 * 1024;
const maxPdfSize = 20 * 1024 * 1024;
let index = 0;
let slide = 0;
let slides = [];
let playing = true;
let elapsed = 0;
let duration = 0;
let lastTick = performance.now();
let renderVersion = 0;
let timing = { speed: 45, start: 1, end: 0.5, fitting: 10 };
let generation = 0;
let editing = null;
let pdfDocument = null;
let pdfSlideActive = false;
let viewportMode = false;
let pdfObserver = null;
const renderedPages = new Map();
let pdfModule;
let noticeTimer;
let refreshGeneration = 0;

const clock = new Intl.DateTimeFormat('mn-MN', {
  timeZone: 'Asia/Ulaanbaatar', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const date = new Intl.DateTimeFormat('mn-MN', {
  timeZone: 'Asia/Ulaanbaatar', month: 'long', day: 'numeric', weekday: 'long'
});
const shortDate = new Intl.DateTimeFormat('mn-MN', {
  timeZone: 'Asia/Ulaanbaatar', year: 'numeric', month: '2-digit', day: '2-digit'
});
const path = (id) => '/api/posts/' + id;
function element(tag, value, className) {
  const el = document.createElement(tag);
  if (value) el.textContent = value;
  if (className) el.className = className;
  return el;
}
function button(text, action, className) {
  const el = element('button', text, className);
  el.type = 'button';
  el.addEventListener('click', action);
  return el;
}
function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 5500);
}
async function api(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || 'Сервертэй холбогдож чадсангүй.');
  }
  return response.status === 204 ? null : response.json();
}
async function loadPdf(source) {
  pdfModule ||= import('/pdf.mjs').then((module) => {
    module.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';
    return module;
  }).catch((error) => {
    pdfModule = null;
    throw error;
  });
  const module = await pdfModule;
  return module.getDocument({ ...source, isEvalSupported: false }).promise;
}
async function savedPdfBlob(id, updated) {
  const url = path(id) + '/pdf?v=' + encodeURIComponent(updated || '');
  const response = await fetch(url);
  if (!response.ok) throw new Error('PDF файлыг татаж чадсангүй.');
  const type = response.headers.get('content-type') || '';
  if (type.startsWith('application/pdf')) return response.blob();
  if (!type.startsWith('application/json')) throw new Error('PDF файлын хариу танигдсангүй.');
  const { parts } = await response.json();
  const blobs = await Promise.all(parts.map(async (part) => {
    const result = await fetch(part);
    if (!result.ok || !result.headers.get('content-type')?.startsWith('application/pdf')) {
      throw new Error('PDF файлын хэсгийг татаж чадсангүй.');
    }
    return result.blob();
  }));
  return new Blob(blobs, { type: 'application/pdf' });
}
async function loadSavedPdf(id, updated) {
  const blob = await savedPdfBlob(id, updated);
  return loadPdf({ data: new Uint8Array(await blob.arrayBuffer()) });
}
async function uploadPdfParts(file, postId, data) {
  const uploadId = crypto.randomUUID();
  const count = Math.ceil(file.size / chunkSize);
  for (let i = 0; i < count; i++) {
    $('extract-note').textContent = 'PDF байршуулж байна · ' + (i + 1) + ' / ' + count;
    await api('/api/uploads/' + postId + '/' + uploadId + '/' + i, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file.slice(i * chunkSize, (i + 1) * chunkSize)
    });
  }
  data.delete('pdf');
  data.set('uploadId', uploadId);
  data.set('pdfSize', String(file.size));
  data.set('pdfName', file.name);
}
function renderLists() {
  const queue = $('queue');
  const records = $('records');
  queue.replaceChildren();
  records.replaceChildren();
  if (!items.length) {
    queue.append(element('p', 'Одоогоор мэдээлэл алга.', 'empty'));
    records.append(element('p', 'Мэдээлэл нэмэх товчоор эхний зарлалаа оруулна уу.', 'empty'));
  }
  items.forEach((post, i) => {
    const entry = button('', () => openPost(i), 'queue-item');
    entry.setAttribute('aria-current', String(i === index));
    entry.append(element('small', post.category), element('strong', post.title));
    queue.append(entry);
    const row = element('div', '', 'record');
    const description = element('div');
    const label = [post.category, shortDate.format(new Date(post.created)), post.filename ? 'PDF' : ''].filter(Boolean);
    description.append(element('small', label.join(' · ')), element('strong', post.title));
    const actions = element('div', '', 'row-buttons');
    actions.append(button('Засах', () => openEditor(post.id)), button('Устгах', () => removePost(post), 'danger'));
    row.append(description, actions);
    records.append(row);
  });
}
function bodySlides(body) {
  const result = [];
  const limit = window.innerWidth < 700 ? 235 : 440;
  let chunk = '';
  for (const word of body.match(/\S+\s*/gu) || []) {
    if (chunk && (chunk.length + word.length > limit || chunk.split('\n').length > 7)) {
      result.push({ text: chunk.trim() });
      chunk = '';
    }
    chunk += word;
  }
  if (chunk.trim()) result.push({ text: chunk.trim() });
  return result;
}
async function openPost(i) {
  const token = ++generation;
  index = i;
  slide = 0;
  slides = [];
  duration = 0;
  clearPdfView();
  if (pdfDocument) pdfDocument.destroy().catch(() => {});
  pdfDocument = null;
  $('pdf-view').hidden = true;
  pdfSlideActive = false;
  syncPresentation();
  $('position').textContent = '';
  const post = items[i];
  $('headline').textContent = post?.title || 'Одоогоор мэдээлэл алга';
  $('category').textContent = post?.category || '';
  $('published').textContent = post ? shortDate.format(new Date(post.created)) : '';
  $('message').textContent = post ? 'Ачаалж байна…' : 'Мэдээлэл удирдах хэсгээс зарлал эсвэл PDF нэмнэ үү.';
  $('prev').disabled = !post;
  $('next').disabled = !post;
  Array.from($('queue').children).forEach((entry, n) => {
    if (entry.tagName === 'BUTTON') entry.setAttribute('aria-current', String(n === i));
  });
  if (!post) return;
  try {
    const detail = await api(path(post.id));
    if (token !== generation) return;
    const textSlides = bodySlides(detail.body);
    if (detail.filename) {
      try {
        const pdf = await loadSavedPdf(post.id, detail.updated);
        if (token !== generation) {
          await pdf.destroy();
          return;
        }
        pdfDocument = pdf;
        slides.push({ pdf: true });
      } catch {
        if (token !== generation) return;
        slides.push({ text: 'PDF хуудсыг нээж чадсангүй. Файлаа шалгана уу.' });
      }
    }
    if (token !== generation) return;
    slides.push(...textSlides);
    showSlide(0);
  } catch (error) {
    if (token === generation) {
      slides = [{ text: error.message }];
      showSlide(0);
    }
  }
}
function startSlide(milliseconds) {
  elapsed = 0;
  lastTick = performance.now();
  duration = milliseconds;
  $('progress').style.width = '0%';
}
function scrollLimit() {
  const view = $('pdf-view');
  return view.hidden ? 0 : Math.max(0, view.scrollHeight - view.clientHeight);
}
function releasePdfPage(slot) {
  const entry = renderedPages.get(slot);
  if (!entry) return;
  renderedPages.delete(slot);
  entry.task.cancel();
  slot.replaceChildren();
  entry.canvas.width = 0;
  entry.canvas.height = 0;
}
function clearPdfView() {
  pdfObserver?.disconnect();
  pdfObserver = null;
  for (const slot of renderedPages.keys()) releasePdfPage(slot);
  $('pdf-pages').replaceChildren();
}
async function renderPdfPage({ slot, page, natural }) {
  if (renderedPages.has(slot)) return;
  const viewport = page.getViewport({
    scale: Math.min(2400 / natural.width, 4000 / natural.height)
  });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
  const entry = { task, canvas };
  renderedPages.set(slot, entry);
  try {
    await task.promise;
    if (renderedPages.get(slot) === entry) slot.replaceChildren(canvas);
  } catch (error) {
    if (renderedPages.get(slot) !== entry) return;
    releasePdfPage(slot);
    slot.textContent = 'Энэ PDF хуудсыг харуулж чадсангүй.';
    throw error;
  }
}
async function mountPdf(pdf, isCurrent) {
  const pages = new Map();
  const fragment = document.createDocumentFragment();
  for (let first = 1; first <= pdf.numPages; first += 8) {
    const count = Math.min(8, pdf.numPages - first + 1);
    const batch = await Promise.all(Array.from({ length: count }, (_, i) => pdf.getPage(first + i)));
    if (!isCurrent()) return;
    for (const [i, page] of batch.entries()) {
      const natural = page.getViewport({ scale: 1 });
      const slot = document.createElement('div');
      slot.className = 'pdf-page';
      slot.style.aspectRatio = natural.width + ' / ' + natural.height;
      slot.setAttribute('role', 'img');
      slot.setAttribute('aria-label', 'PDF-ийн ' + (first + i) + '-р хуудас');
      pages.set(slot, { slot, page, natural });
      fragment.append(slot);
    }
  }
  $('pdf-pages').replaceChildren(fragment);
  await renderPdfPage(pages.values().next().value);
  if (!isCurrent()) return;
  const view = $('pdf-view');
  view.hidden = false;
  view.scrollTop = 0;
  pdfObserver = new IntersectionObserver((entries) => {
    if (!isCurrent()) return;
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) renderPdfPage(pages.get(target)).catch(() => {});
      else releasePdfPage(target);
    }
  }, { root: view, rootMargin: '100% 0px' });
  for (const slot of pages.keys()) pdfObserver.observe(slot);
}
async function showSlide(i) {
  const current = slides[i];
  if (!current) return;
  slide = i;
  const token = generation;
  const version = ++renderVersion;
  const isCurrent = () => token === generation && version === renderVersion;
  clearPdfView();
  $('pdf-view').hidden = true;
  pdfSlideActive = Boolean(current.pdf);
  syncPresentation();
  $('message').textContent = current.text ?? 'PDF ачаалж байна…';
  $('position').textContent = (index + 1) + ' / ' + items.length +
    (slides.length > 1 ? ' · ' + (slide + 1) + ' / ' + slides.length : '');
  startSlide(current.pdf ? 0 : 12000);
  if (!current.pdf) return;
  try {
    await mountPdf(pdfDocument, isCurrent);
    if (!isCurrent()) return;
    $('message').textContent = '';
    startSlide(timing.fitting * 1000);
  } catch {
    if (!isCurrent()) return;
    clearPdfView();
    $('pdf-view').hidden = true;
    pdfSlideActive = false;
    syncPresentation();
    $('message').textContent = 'PDF хуудсыг харуулж чадсангүй.';
    startSlide(7000);
  }
}
function move(step) {
  if (!items.length) return;
  const next = slide + step;
  if (next >= 0 && next < slides.length) {
    showSlide(next);
  } else if (items.length > 1) {
    openPost((index + step + items.length) % items.length);
  } else if (slides.length > 1) {
    showSlide(next < 0 ? slides.length - 1 : 0);
  } else {
    if (slides[slide]?.pdf) $('pdf-view').scrollTop = 0;
    startSlide(duration);
  }
}
async function refresh() {
  const token = ++refreshGeneration;
  try {
    const updated = await api('/api/posts');
    if (token !== refreshGeneration) return;
    const active = items[index];
    if (JSON.stringify(items) === JSON.stringify(updated) && active) return;
    items.splice(0, items.length, ...updated);
    index = Math.max(0, items.findIndex((post) => post.id === active?.id));
    renderLists();
    if (!active || items[index]?.id !== active.id || items[index]?.updated !== active.updated) {
      await openPost(index);
    }
  } catch (error) {
    if (token !== refreshGeneration) return;
    if (!items.length) $('headline').textContent = error.message;
    else notice(error.message);
  }
}
function mode(admin) {
  $('board').hidden = admin;
  $('admin').hidden = !admin;
  $('manage').textContent = admin ? 'Дэлгэц рүү' : 'Мэдээлэл удирдах';
  $('full').hidden = admin;
  syncPresentation();
  lastTick = performance.now();
}
async function openEditor(id) {
  if ($('editor').open) return;
  try {
    const post = id ? await api(path(id)) : null;
    if ($('editor').open) return;
    editing = post;
    form.reset();
    $('form-error').hidden = true;
    $('extract-note').textContent = 'PDF-ийн хуудсуудыг залгаж, тасралтгүй гүйлгэнэ. Файлын дээд хэмжээ 20 МБ.';
    $('editor-title').textContent = post ? 'Мэдээлэл засах' : 'Мэдээлэл нэмэх';
    $('attachment').hidden = !post?.filename;
    if (post) {
      field('title').value = post.title;
      field('category').value = post.category;
      field('body').value = post.body;
      if (post.filename) {
        $('download').href = path(post.id) + '/pdf';
        $('download').download = post.filename;
        $('download').textContent = post.filename;
      }
    }
    $('editor').showModal();
  } catch (error) {
    notice(error.message);
  }
}
async function removePost(post) {
  try {
    const current = await api(path(post.id));
    if (!window.confirm('“' + current.title + '” мэдээллийг устгах уу?')) return;
    await api(path(post.id), { method: 'DELETE' });
    notice('Мэдээллийг устгалаа.');
    await refresh();
  } catch (error) {
    notice(error.message);
  }
}
$('download').addEventListener('click', async (event) => {
  if (!editing?.attachment) return;
  event.preventDefault();
  const { id, updated, filename } = editing;
  try {
    const blobUrl = URL.createObjectURL(await savedPdfBlob(id, updated));
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  } catch (error) {
    notice(error.message);
  }
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  $('save').disabled = true;
  $('form-error').hidden = true;
  try {
    const file = field('pdf').files[0];
    if (file?.size > maxPdfSize) throw new Error('PDF файл 20 МБ-аас их байна.');
    const post = editing;
    const data = new FormData(form);
    const postId = post?.id || crypto.randomUUID();
    if (!post) data.set('postId', postId);
    if (post?.etag) data.set('revision', post.etag);
    if (file?.size > chunkSize) await uploadPdfParts(file, postId, data);
    await api(post ? path(postId) : '/api/posts', {
      method: post ? 'PUT' : 'POST', body: data
    });
    $('editor').close();
    notice('Мэдээллийг хадгаллаа.');
    await refresh();
  } catch (error) {
    $('form-error').textContent = error.message;
    $('form-error').hidden = false;
  } finally {
    $('save').disabled = false;
  }
});
field('pdf').addEventListener('change', () => {
  const file = field('pdf').files[0];
  if (file && !field('title').value) field('title').value = file.name.replace(/\.pdf$/i, '').slice(0, 160);
});
$('extract').addEventListener('click', async () => {
  const file = field('pdf').files[0];
  const existing = editing?.filename && !field('removePdf').checked;
  const status = $('extract-note');
  if (!file && !existing) {
    status.textContent = 'PDF файл сонгоно уу.';
    return;
  }
  if (file?.size > maxPdfSize) {
    status.textContent = 'PDF файл 20 МБ-аас их байна.';
    return;
  }
  if (field('body').value.trim() && !window.confirm('Одоогийн бичвэрийг PDF-ийн бичвэрээр солих уу?')) return;
  $('extract').disabled = true;
  const editorToken = editing;
  status.textContent = 'Бичвэрийг уншиж байна…';
  let pdf;
  try {
    pdf = file ? await loadPdf({ data: new Uint8Array(await file.arrayBuffer()) })
      : await loadSavedPdf(editing.id, editing.updated);
    let text = '';
    for (let n = 1; n <= pdf.numPages && text.length < 40000; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      text += content.items.map((item) => (item.str || '') + (item.hasEOL ? '\n' : ' ')).join('').trim() + '\n\n';
    }
    if (!$('editor').open || editing !== editorToken || field('pdf').files[0] !== file) return;
    if (text.trim()) {
      field('body').value = text.trim().slice(0, 40000);
      status.textContent = 'Татсан бичвэрээ шалгаад, дэлгэцэд харуулах хэсгийг засна уу.';
    } else {
      status.textContent = 'Сонгож авах бичвэр олдсонгүй. PDF-ийг эх хуудсаар нь харуулж болно.';
    }
  } catch {
    status.textContent = 'PDF-ийн бичвэрийг уншиж чадсангүй.';
  } finally {
    if (pdf) await pdf.destroy().catch(() => {});
    $('extract').disabled = false;
  }
});
function setAccess(canManage) {
  $('manage').hidden = !canManage;
  $('owner-login').hidden = canManage;
}
async function loadAccess() {
  try {
    const { canManage } = await api('/api/session');
    setAccess(canManage);
  } catch {
    setAccess(false);
  }
}
$('owner-login').onclick = () => {
  $('login-form').reset();
  $('login-error').hidden = true;
  $('login').showModal();
};
$('close-login').onclick = () => $('login').close();
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('submit-login').disabled = true;
  $('login-error').hidden = true;
  try {
    const result = await api('/api/login', { method: 'POST', body: new FormData(event.currentTarget) });
    setAccess(result.canManage);
    $('login').close();
    mode(true);
  } catch (error) {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  } finally {
    $('submit-login').disabled = false;
  }
});
$('logout').onclick = async () => {
  try {
    await api('/api/logout', { method: 'POST' });
    setAccess(false);
    mode(false);
  } catch (error) {
    notice(error.message);
  }
};
$('manage').onclick = () => mode($('admin').hidden);
$('add').onclick = () => openEditor();
$('close').onclick = $('cancel').onclick = () => $('editor').close();
$('prev').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('play').onclick = () => {
  playing = !playing;
  lastTick = performance.now();
  $('play').textContent = playing ? 'Түр зогсоох' : 'Үргэлжлүүлэх';
  $('play').setAttribute('aria-pressed', String(playing));
};
function syncPresentation() {
  const full = Boolean(document.fullscreenElement) || viewportMode;
  const pdfFull = full && pdfSlideActive && $('admin').hidden;
  document.body.classList.toggle('pdf-presentation', pdfFull);
  $('exit-pdf-full').hidden = !pdfFull;
  $('full').textContent = full ? 'Бүтэн дэлгэцээс гарах' : 'Бүтэн дэлгэц';
}
function resetPresentationScroll() {
  if ($('pdf-view').hidden) return;
  $('pdf-view').scrollTop = 0;
  startSlide(duration);
}
async function toggleFullScreen() {
  if (viewportMode) {
    viewportMode = false;
  } else if (document.fullscreenElement) {
    await document.exitFullscreen();
  } else {
    try {
      await document.body.requestFullscreen();
    } catch {
      viewportMode = true;
    }
  }
  syncPresentation();
  resetPresentationScroll();
}
$('full').onclick = $('exit-pdf-full').onclick = toggleFullScreen;
document.addEventListener('fullscreenchange', () => {
  syncPresentation();
  resetPresentationScroll();
});
document.addEventListener('keydown', (event) => {
  if (!$('admin').hidden || $('editor').open) return;
  if (event.key === 'Escape' && viewportMode) toggleFullScreen();
  if (event.key === 'ArrowRight') move(1);
  if (event.key === 'ArrowLeft') move(-1);
});
function applyTiming(next) {
  const keys = Object.keys(timing);
  if (!keys.every((key) => Number.isFinite(next?.[key]))) return;
  if (keys.every((key) => timing[key] === next[key])) return;
  const view = $('pdf-view');
  if (!view.hidden && duration) {
    if (scrollLimit()) {
      elapsed = elapsed < timing.start * 1000
        ? Math.min(elapsed, next.start * 1000)
        : next.start * 1000 + view.scrollTop * 1000 / next.speed;
    }
    duration = next.fitting * 1000;
  }
  timing = next;
}
let timingRequest = 0;
async function loadTiming() {
  const request = ++timingRequest;
  try {
    const current = await api('/api/settings');
    if (request === timingRequest) applyTiming(current);
  } catch {
    // Keep the last known timing if the request fails.
  }
}
const settingsForm = $('settings-form');
$('settings').onclick = () => {
  for (const [name, value] of Object.entries(timing)) {
    settingsForm.elements.namedItem(name).value = value;
  }
  $('settings-error').hidden = true;
  $('settings-dialog').showModal();
};
$('settings-close').onclick = () => $('settings-dialog').close();
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  $('settings-save').disabled = true;
  $('settings-error').hidden = true;
  const submitted = Object.fromEntries(Object.keys(timing).map((name) =>
    [name, settingsForm.elements.namedItem(name).valueAsNumber]));
  try {
    const saved = await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(submitted)
    });
    timingRequest++;
    applyTiming(saved);
    $('settings-dialog').close();
    notice('Гүйлтийн тохиргоог хадгаллаа.');
  } catch (error) {
    $('settings-error').textContent = error.message;
    $('settings-error').hidden = false;
  } finally {
    $('settings-save').disabled = false;
  }
});
function weatherDisplay(symbol) {
  if (symbol.includes('thunder')) return ['⛈️', 'Дуу цахилгаантай'];
  if (symbol.includes('sleet')) return ['🌨️', 'Нойтон цастай'];
  if (symbol.includes('snow')) return ['🌨️', 'Цастай'];
  if (symbol.includes('rain')) return ['🌧️', 'Бороотой'];
  if (symbol.includes('fog')) return ['🌫️', 'Манантай'];
  const night = symbol.endsWith('_night');
  if (symbol.startsWith('clearsky')) return [night ? '🌙' : '☀️', 'Цэлмэг'];
  if (symbol.startsWith('fair')) return [night ? '☁️' : '🌤️', 'Багавтар үүлтэй'];
  if (symbol.startsWith('partlycloudy')) return [night ? '☁️' : '⛅', 'Хэсэгчлэн үүлтэй'];
  if (symbol.startsWith('cloudy')) return ['☁️', 'Үүлэрхэг'];
  return ['', 'Цаг агаарын төлөв'];
}
async function refreshWeather() {
  const label = $('weather-label');
  const temp = $('weather-temp');
  const icon = $('weather-icon');
  const range = $('weather-range');
  const updated = $('weather-updated');
  try {
    const { temperature, symbol, time, stale, high, low, updatedAt } = await api('/api/weather');
    if (!Number.isFinite(temperature) || !Number.isFinite(Date.parse(time)) ||
        Date.now() - Date.parse(time) > 2 * 60 * 60 * 1000) throw new Error();
    const [glyph, description] = weatherDisplay(symbol || '');
    icon.textContent = glyph;
    label.textContent = description;
    temp.textContent = String(Math.round(temperature));
    range.textContent = Number.isFinite(high) && Number.isFinite(low)
      ? 'Үлдсэн өдөр ' + Math.round(high) + '° / ' + Math.round(low) + '°' : '';
    updated.textContent = stale ? 'Өмнөх төлөв' :
      (Number.isFinite(Date.parse(updatedAt)) ? 'Шинэчилсэн ' + clock.format(new Date(updatedAt)) : '');
    $('weather').title = clock.format(new Date(time)) + ' цагийн төлөв';
  } catch {
    temp.textContent = '—';
    label.textContent = 'Мэдээ түр алга';
    icon.textContent = range.textContent = updated.textContent = '';
    $('weather').removeAttribute('title');
  }
}
function updateClock() {
  const now = new Date();
  $('time').textContent = clock.format(now);
  $('date').textContent = date.format(now);
}
function tick(now) {
  const step = Math.min(250, now - lastTick);
  lastTick = now;
  if (playing && $('admin').hidden && !document.hidden && duration) {
    elapsed += Math.max(0, step);
    const distance = scrollLimit();
    const scrollStart = timing.start * 1000;
    const scrollSpeed = timing.speed / 1000;
    const total = distance ? scrollStart + distance / scrollSpeed + timing.end * 1000 : duration;
    if (distance) $('pdf-view').scrollTop = Math.min(distance, Math.max(0, elapsed - scrollStart) * scrollSpeed);
    $('progress').style.width = Math.min(100, 100 * elapsed / total) + '%';
    if (elapsed >= total) move(1);
  }
  requestAnimationFrame(tick);
}
updateClock();
setInterval(updateClock, 1000);
requestAnimationFrame(tick);
setInterval(refresh, 20000);
setInterval(loadTiming, 20000);
setInterval(refreshWeather, 10 * 60 * 1000);
refresh();
loadAccess();
loadTiming();
refreshWeather();
