import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const maxPdf = 4 * 1024 * 1024;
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
async function savePost(request, store, key, previous) {
  if (Number(request.headers.get('content-length')) > maxPdf + 500000) {
    return json({ error: 'PDF файл 4 МБ-аас их байна.' }, 413);
  }
  const form = await request.formData();
  const title = String(form.get('title') || '').trim();
  const category = String(form.get('category') || '');
  const body = String(form.get('body') || '').trim();
  const file = form.get('pdf');
  if (!title || title.length > 160 || !categories.includes(category) || body.length > 40000) {
    return json({ error: 'Гарчиг, ангилал болон бичвэрээ шалгана уу.' }, 400);
  }
  let pdf = null;
  let filename = '';
  if (file instanceof Blob && file.size) {
    if (file.size > maxPdf) return json({ error: 'PDF файл 4 МБ-аас их байна.' }, 413);
    if (await file.slice(0, 5).text() !== '%PDF-') return json({ error: 'PDF файл сонгоно уу.' }, 400);
    pdf = file;
    filename = file.name?.slice(0, 160) || 'attachment.pdf';
  } else if (previous?.metadata.filename && form.get('removePdf') !== 'yes') {
    pdf = previous.data.slice(previous.metadata.textBytes);
    filename = previous.metadata.filename;
  }
  if (!body && !pdf) return json({ error: 'Бичвэр эсвэл PDF оруулна уу.' }, 400);
  const details = new TextEncoder().encode(JSON.stringify({ body, revision: randomUUID() }));
  const updated = new Date().toISOString();
  const metadata = { title, category, filename, textBytes: details.length,
    created: previous?.metadata.created || updated, updated };
  const result = await store.set(key, new Blob(pdf ? [details, pdf] : [details]), {
    metadata, ...(previous ? { onlyIfMatch: previous.etag } : { onlyIfNew: true })
  });
  return result.modified ? json({ id: key.slice(prefix.length) }, previous ? 200 : 201) : conflict();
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
  if (pathname === '/api/posts') {
    const store = openStore();
    if (method === 'GET') return json(await listPosts(store));
    if (method === 'POST') return savePost(request, store, prefix + randomUUID());
    return json({ error: 'Үйлдэл дэмжигдэхгүй.' }, 405);
  }
  const match = /^\/api\/posts\/([a-f0-9-]{36})(\/pdf)?$/.exec(pathname);
  if (!match) return missing();
  const store = openStore();
  const key = prefix + match[1];
  const entry = await store.getWithMetadata(key, { type: 'blob' });
  if (!entry || entry.metadata.deleted) return missing();
  const { data, metadata, etag } = entry;
  if (match[2]) {
    if (method !== 'GET' || !metadata.filename) return missing();
    return new Response(data.slice(metadata.textBytes), {
      headers: {
        'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
      }
    });
  }
  if (method === 'GET') {
    const { body } = JSON.parse(await data.slice(0, metadata.textBytes).text());
    return json({ ...metadata, id: match[1], body, etag });
  }
  if (request.headers.get('if-match') !== etag) return conflict();
  if (method === 'PUT') return savePost(request, store, key, entry);
  if (method === 'DELETE') {
    const result = await store.set(key, randomUUID(), {
      metadata: { deleted: true }, onlyIfMatch: etag
    });
    return result.modified ? new Response(null, { status: 204 }) : conflict();
  }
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
