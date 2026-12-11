import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const chunkSize = 4 * 1024 * 1024;
const maxPdf = 20 * 1024 * 1024;
const maxChunks = maxPdf / chunkSize;
const idPattern = /^[a-f0-9-]{36}$/;
const pdfHeaders = {
  'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment',
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
};
const categories = ['Зарлал', 'ХАБЭА', 'Засварын ажил', 'Хуваарь', 'Бусад'];
const prefix = 'post/';
const cookieName = '__Host-turbin-admin';
const lifetime = 12 * 60 * 60;
const json = (data, status = 200, headers = {}) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store', ...headers }
});
const conflict = () => json({ error: 'Мэдээлэл шинэчлэгдсэн байна. Дахин нээнэ үү.' }, 409);
const missing = () => json({ error: 'Мэдээлэл олдсонгүй.' }, 404);
const hash = (value) => createHash('sha256').update(value).digest();
const signature = (expiry, password) => createHmac('sha256', password)
  .update('turbin-session-v1:' + expiry).digest('base64url');

function sessionCookie(value, maxAge, secure) {
  const name = secure ? cookieName : 'turbin-admin';
  return name + '=' + value + '; Max-Age=' + maxAge + '; Path=/; HttpOnly; SameSite=Strict' +
    (secure ? '; Secure' : '');
}
function authenticated(request, password, secure) {
  if (password.length < 24) return false;
  const name = secure ? cookieName : 'turbin-admin';
  const cookie = request.headers.get('cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(name + '='));
  const match = /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(cookie?.slice(name.length + 1) || '');
  if (!match || Number(match[1]) <= Date.now() / 1000) return false;
  return timingSafeEqual(hash(match[2]), hash(signature(match[1], password)));
}

const timingKey = 'settings/playback';
const defaultTiming = { speed: 45, start: 1, end: 0.5, fitting: 10 };
const timingBounds = { speed: [10, 200], start: [0, 20], end: [0, 20], fitting: [2, 120] };
const weatherUrl = 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=47.9185&lon=106.9177';
const forecastDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ulaanbaatar', year: 'numeric', month: '2-digit', day: '2-digit'
});
let cachedWeather;
let weatherRequest;

function validTiming(value) {
  return value && Object.entries(timingBounds).every(([key, [min, max]]) =>
    Number.isFinite(value[key]) && value[key] >= min && value[key] <= max);
}
async function boardTiming(request, store) {
  if (request.method === 'GET') {
    const saved = await store.get(timingKey, { type: 'json' });
    return json(validTiming(saved) ? saved : defaultTiming);
  }
  if (request.method !== 'PUT') return json({ error: 'Үйлдэл дэмжигдэхгүй.' }, 405);
  const submitted = await request.json().catch(() => null);
  if (!validTiming(submitted)) return json({ error: 'Гүйлтийн хугацаа болон хурдны утгаа шалгана уу.' }, 400);
  const { speed, start, end, fitting } = submitted;
  const saved = { speed, start, end, fitting };
  await store.setJSON(timingKey, saved);
  return json(saved);
}
async function fetchWeather() {
  const response = await fetch(weatherUrl, {
    headers: { 'User-Agent': 'TurbinBoard/1.0 https://turbinmedeelel.netlify.app' },
    signal: AbortSignal.timeout(6500)
  });
  if (!response.ok) throw new Error('MET Norway returned HTTP ' + response.status);
  const forecast = await response.json();
  const series = forecast.properties?.timeseries || [];
  const now = Date.now();
  const point = series.find((entry) => Date.parse(entry.time) >= now) || series[0];
  const temperature = point?.data?.instant?.details?.air_temperature;
  if (!Number.isFinite(temperature)) throw new Error('Missing weather temperature');
  const symbol = point.data.next_1_hours?.summary?.symbol_code ||
    point.data.next_6_hours?.summary?.symbol_code || '';
  const today = forecastDate.format(now);
  const todayTemperatures = series.flatMap((entry) => {
    const timestamp = Date.parse(entry.time);
    const value = entry.data?.instant?.details?.air_temperature;
    return Number.isFinite(timestamp) && timestamp >= now && forecastDate.format(timestamp) === today &&
      Number.isFinite(value) ? [value] : [];
  });
  const high = todayTemperatures.length ? Math.max(...todayTemperatures) : null;
  const low = todayTemperatures.length ? Math.min(...todayTemperatures) : null;
  const updatedAt = forecast.properties?.meta?.updated_at || null;
  const expiry = Date.parse(response.headers.get('expires'));
  cachedWeather = {
    value: { temperature, symbol, time: point.time, high, low, updatedAt },
    until: Number.isFinite(expiry) && expiry > now ? expiry : now + 10 * 60 * 1000
  };
  return cachedWeather;
}
async function boardWeather() {
  try {
    if (!cachedWeather || cachedWeather.until <= Date.now()) {
      weatherRequest ||= fetchWeather().finally(() => { weatherRequest = null; });
      await weatherRequest;
    }
    const seconds = Math.max(1, Math.floor((cachedWeather.until - Date.now()) / 1000));
    return Response.json(cachedWeather.value, {
      headers: {
        'Cache-Control': 'public, max-age=' + Math.min(300, seconds),
        'Netlify-CDN-Cache-Control': 'public, s-maxage=' + seconds + ', stale-while-revalidate=600'
      }
    });
  } catch {
    if (cachedWeather) return json({ ...cachedWeather.value, stale: true });
    return json({ error: 'Цаг агаарын мэдээлэл түр алга.' }, 503);
  }
}

async function listPosts(store) {
  const records = [];
  for await (const { blobs } of store.list({ prefix, paginate: true })) {
    for (let i = 0; i < blobs.length; i += 12) {
      const batch = await Promise.all(blobs.slice(i, i + 12).map(async ({ key }) => {
        const entry = await store.getMetadata(key);
        const info = entry?.metadata;
        if (!info?.title || info.deleted) return null;
        const { title, category, filename, created, updated } = info;
        return { id: key.slice(prefix.length), title, category, filename, created, updated };
      }));
      records.push(...batch.filter(Boolean));
    }
  }
  return records.sort((a, b) => b.created.localeCompare(a.created));
}
function partKey(id, uploadId, part) {
  return 'upload/' + id + '/' + uploadId + '/' + part;
}
async function removeParts(store, id, attachment) {
  if (!attachment?.uploadId) return;
  const results = await Promise.allSettled(Array.from({ length: attachment.count }, (_, i) =>
    store.delete(partKey(id, attachment.uploadId, i))));
  for (const result of results) {
    if (result.status === 'rejected') console.error(result.reason);
  }
}
async function savePart(request, store, id, uploadId, part) {
  if (part >= maxChunks || Number(request.headers.get('content-length')) > chunkSize) {
    return json({ error: 'PDF файлын хэсэг хэт том байна.' }, 413);
  }
  const blob = await request.blob();
  if (!blob.size || blob.size > chunkSize) return json({ error: 'PDF файлын хэсгийн хэмжээ буруу байна.' }, 400);
  if (part === 0 && await blob.slice(0, 5).text() !== '%PDF-') {
    return json({ error: 'PDF файл сонгоно уу.' }, 400);
  }
  const result = await store.set(partKey(id, uploadId, part), blob, {
    metadata: { size: blob.size }, onlyIfNew: true
  });
  return result.modified ? json({ uploaded: true }, 201) : conflict();
}
async function savePost(request, store, id, previous, form) {
  if (previous && (!previous.etag || (form.get('revision') || request.headers.get('if-match')) !== previous.etag)) {
    return conflict();
  }
  const title = String(form.get('title') || '').trim();
  const category = String(form.get('category') || '');
  const body = String(form.get('body') || '').trim();
  const file = form.get('pdf');
  const uploadId = form.get('uploadId');
  if (!title || title.length > 160 || !categories.includes(category) || body.length > 40000) {
    return json({ error: 'Гарчиг, ангилал болон бичвэрээ шалгана уу.' }, 400);
  }
  let pdf = null;
  let attachment = null;
  let filename = '';
  if (uploadId) {
    const size = Number(form.get('pdfSize'));
    if (!idPattern.test(uploadId) || !Number.isSafeInteger(size) || size < 5 || size > maxPdf) {
      return json({ error: 'PDF файл 20 МБ хүртэл хэмжээтэй байна.' }, 400);
    }
    const count = Math.ceil(size / chunkSize);
    const parts = await Promise.all(Array.from({ length: count }, (_, i) =>
      store.getMetadata(partKey(id, uploadId, i))));
    if (parts.some((part, i) => part?.metadata.size !== Math.min(chunkSize, size - i * chunkSize))) {
      return json({ error: 'PDF файл дутуу байршуулсан байна. Дахин оролдоно уу.' }, 400);
    }
    attachment = { uploadId, count };
    filename = String(form.get('pdfName') || 'attachment.pdf').slice(0, 160);
  } else if (file instanceof Blob && file.size) {
    if (file.size > chunkSize) return json({ error: 'Том PDF оруулахын тулд самбараа шинэчилнэ үү.' }, 413);
    if (await file.slice(0, 5).text() !== '%PDF-') return json({ error: 'PDF файл сонгоно уу.' }, 400);
    pdf = file;
    filename = file.name?.slice(0, 160) || 'attachment.pdf';
  } else if (previous?.metadata.filename && form.get('removePdf') !== 'yes') {
    attachment = previous.metadata.attachment || null;
    if (!attachment) pdf = previous.data.slice(previous.metadata.textBytes);
    filename = previous.metadata.filename;
  }
  if (!body && !filename) return json({ error: 'Бичвэр эсвэл PDF оруулна уу.' }, 400);
  const details = new TextEncoder().encode(JSON.stringify({ body, revision: randomUUID() }));
  const updated = new Date().toISOString();
  const metadata = { title, category, filename, textBytes: details.length,
    created: previous?.metadata.created || updated, updated, ...(attachment ? { attachment } : {}) };
  const result = await store.set(prefix + id, new Blob(pdf ? [details, pdf] : [details]), {
    metadata, ...(previous ? { onlyIfMatch: previous.etag } : { onlyIfNew: true })
  });
  if (!result.modified) return conflict();
  const old = previous?.metadata.attachment;
  if (old?.uploadId !== attachment?.uploadId) await removeParts(store, id, old);
  return json({ id }, previous ? 200 : 201);
}

export async function handle(request, openStore, password = '') {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/^\/\.netlify\/functions\/board(?=\/|$)/, '/api');
  const { method } = request;
  const secure = url.protocol === 'https:';
  const canManage = authenticated(request, password, secure);
  if (method !== 'GET' && request.headers.get('origin') !== url.origin) {
    return json({ error: 'Хүсэлтийг зөвшөөрөхгүй.' }, 403);
  }
  if (pathname === '/api/session' && method === 'GET') return json({ canManage });
  if (pathname === '/api/login' && method === 'POST') {
    if (password.length < 24) return json({ error: 'Удирдлагын нууц үгийг Netlify дээр тохируулна уу.' }, 503);
    const supplied = (await request.formData()).get('password');
    if (typeof supplied !== 'string' || !timingSafeEqual(hash(supplied), hash(password))) {
      return json({ error: 'Нууц үг буруу байна.' }, 401);
    }
    const expiry = String(Math.floor(Date.now() / 1000) + lifetime);
    return json({ canManage: true }, 200, {
      'Set-Cookie': sessionCookie(expiry + '.' + signature(expiry, password), lifetime, secure)
    });
  }
  if (pathname === '/api/logout' && method === 'POST') {
    return json({ canManage: false }, 200, { 'Set-Cookie': sessionCookie('', 0, secure) });
  }
  if (method !== 'GET' && !canManage) return json({ error: 'Удирдлагаар нэвтэрнэ үү.' }, 403);
  if (pathname === '/api/settings') return boardTiming(request, openStore());
  if (pathname === '/api/weather' && method === 'GET') return boardWeather();
  const upload = /^\/api\/uploads\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/([0-4])$/.exec(pathname);
  if (upload && method === 'PUT') {
    return savePart(request, openStore(), upload[1], upload[2], Number(upload[3]));
  }
  if (pathname === '/api/posts') {
    const store = openStore();
    if (method === 'GET') return json(await listPosts(store));
    if (method === 'POST') {
      const form = await request.formData();
      const id = form.get('postId') || randomUUID();
      if (!idPattern.test(id)) return missing();
      return savePost(request, store, id, null, form);
    }
    return json({ error: 'Үйлдэл дэмжигдэхгүй.' }, 405);
  }
  const match = /^\/api\/posts\/([a-f0-9-]{36})(?:(\/pdf)(?:\/([a-f0-9-]{36})\/([0-4]))?)?$/.exec(pathname);
  if (!match) return missing();
  const store = openStore();
  const key = prefix + match[1];
  if (method === 'DELETE' && !match[2]) {
    const previous = await store.getMetadata(key);
    await store.delete(key);
    await removeParts(store, match[1], previous?.metadata.attachment);
    return new Response(null, { status: 204 });
  }
  const entry = await store.getWithMetadata(key, { type: 'blob' });
  if (!entry || entry.metadata.deleted) return missing();
  const { data, metadata, etag } = entry;
  if (match[2]) {
    if (method !== 'GET' || !metadata.filename) return missing();
    const attachment = metadata.attachment;
    if (match[3]) {
      const part = Number(match[4]);
      if (match[3] !== attachment?.uploadId || part >= attachment.count) return missing();
      const bytes = await store.get(partKey(match[1], attachment.uploadId, part), { type: 'blob' });
      return bytes ? new Response(bytes, { headers: pdfHeaders }) : missing();
    }
    if (attachment) return json({
      parts: Array.from({ length: attachment.count }, (_, i) =>
        '/api/posts/' + match[1] + '/pdf/' + attachment.uploadId + '/' + i)
    });
    return new Response(data.slice(metadata.textBytes), { headers: pdfHeaders });
  }
  if (method === 'GET') {
    const { body } = JSON.parse(await data.slice(0, metadata.textBytes).text());
    return json({ ...metadata, id: match[1], body, etag });
  }
  if (method === 'PUT') return savePost(request, store, match[1], entry, await request.formData());
  return json({ error: 'Үйлдэл дэмжигдэхгүй.' }, 405);
}

export default async (request) => {
  try {
    return await handle(request, () => getStore({ name: 'turbin-board', consistency: 'strong' }),
      process.env.BOARD_ADMIN_PASSWORD);
  } catch (error) {
    console.error(error);
    return json({ error: 'Үйлдлийг гүйцэтгэж чадсангүй. Дахин оролдоно уу.' }, 500);
  }
};
