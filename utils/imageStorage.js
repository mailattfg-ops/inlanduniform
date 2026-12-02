// Catalogue pictures live in Supabase Storage (public bucket); tables keep only links.
//
// storeImages(table) is route middleware for create/update/delete of products,
// fabrics and trims:
//   - before the handler: any embedded picture (data:image/...;base64) in
//     image / images / remarks[].images is uploaded and replaced by its public link,
//     so pages can keep sending pictures the way they always have.
//   - after a successful update/delete: pictures that the row no longer uses are
//     removed from storage, unless another product/fabric/trim still uses them.
const crypto = require('crypto');
const supabase = require('../config/supabase');

const BUCKET = 'catalog-images';
const MAX_BYTES = 8 * 1024 * 1024;
const EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic' };
const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i;

let bucketReady = null;
function ensureBucket() {
  if (!bucketReady) {
    bucketReady = (async () => {
      const { data } = await supabase.storage.getBucket(BUCKET);
      if (data) return;
      const { error } = await supabase.storage.createBucket(BUCKET, { public: true, fileSizeLimit: MAX_BYTES });
      if (error && !/already exists/i.test(error.message)) throw error;
    })().catch((err) => { bucketReady = null; throw err; });
  }
  return bucketReady;
}

const publicPrefix = () => `${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;
const isStoredUrl = (v) => typeof v === 'string' && v.startsWith(publicPrefix());
const pathOf = (url) => decodeURIComponent(url.slice(publicPrefix().length));

// Upload one data URL and return its public link. The file name is the content
// hash, so the same picture is stored once however many times it is saved.
async function uploadDataUrl(dataUrl, folder) {
  const m = DATA_URL_RE.exec(dataUrl.trim());
  if (!m) return dataUrl;
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (!buf.length || buf.length > MAX_BYTES) throw new Error(`Picture is empty or larger than ${MAX_BYTES / 1048576} MB`);
  await ensureBucket();
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  const path = `${folder}/${hash}.${EXT[mime] || 'img'}`;
  const { error } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: mime, upsert: true, cacheControl: '31536000' });
  if (error) throw new Error(`Picture upload failed: ${error.message}`);
  return supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

// image/images may be a string, an array, or a JSON-encoded array; keep the same shape.
async function convertValue(v, folder) {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('[') && t.endsWith(']')) {
      try {
        const arr = JSON.parse(t);
        if (Array.isArray(arr)) return JSON.stringify(await convertValue(arr, folder));
      } catch (_) { /* not JSON */ }
    }
    return DATA_URL_RE.test(t) ? uploadDataUrl(t, folder) : v;
  }
  if (Array.isArray(v)) return Promise.all(v.map((x) => convertValue(x, folder)));
  return v;
}

async function convertRecord(obj, folder) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = { ...obj };
  for (const k of ['image', 'images']) if (out[k] != null) out[k] = await convertValue(out[k], folder);
  if (Array.isArray(out.remarks)) {
    out.remarks = await Promise.all(out.remarks.map(async (r) => (r && typeof r === 'object' && r.images != null
      ? { ...r, images: await convertValue(r.images, folder) } : r)));
  }
  return out;
}

// Every stored link in a row (image, images, remarks[].images)
function storedUrls(row) {
  if (!row) return [];
  const found = new Set();
  const walk = (v) => {
    if (typeof v === 'string') {
      const t = v.trim();
      if (isStoredUrl(t)) found.add(t);
      else if (t.startsWith('[')) { try { walk(JSON.parse(t)); } catch (_) { /* ignore */ } }
    } else if (Array.isArray(v)) v.forEach(walk);
  };
  walk(row.image); walk(row.images);
  if (Array.isArray(row.remarks)) row.remarks.forEach((r) => r && walk(r.images));
  return [...found];
}

const TABLE_COLS = { products: 'id,images,remarks', fabrics: 'id,image,images', trims: 'id,images' };

async function fetchRow(table, id) {
  const { data } = await supabase.from(table).select(TABLE_COLS[table]).eq('id', id).maybeSingle();
  return data || null;
}

// Remove files no row uses any more. Tables are small and hold links only, so a
// full scan of the picture columns is cheap and keeps shared pictures safe.
async function removeUnused(urls) {
  if (!urls.length) return;
  const inUse = new Set();
  for (const [t, cols] of Object.entries(TABLE_COLS)) {
    const { data, error } = await supabase.from(t).select(cols);
    if (error) return; // unsure what is in use: keep everything
    (data || []).forEach((row) => storedUrls(row).forEach((u) => inUse.add(u)));
  }
  const paths = urls.filter((u) => !inUse.has(u)).map(pathOf);
  if (paths.length) {
    const { error } = await supabase.storage.from(BUCKET).remove(paths);
    if (error) console.warn('[imageStorage] cleanup failed:', error.message);
  }
}

function storeImages(table) {
  const folder = table;
  return async (req, res, next) => {
    try {
      const id = req.params && req.params.id;
      const isRowWrite = id && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE');
      const before = isRowWrite && TABLE_COLS[table] ? await fetchRow(table, id).catch(() => null) : null;

      if (req.body && typeof req.body === 'object' && req.method !== 'DELETE') {
        req.body = await convertRecord(req.body, folder);
      }

      if (before) {
        res.on('finish', () => {
          if (res.statusCode >= 400) return;
          const oldUrls = storedUrls(before);
          if (!oldUrls.length) return;
          removeUnused(oldUrls).catch((err) => console.warn('[imageStorage] cleanup failed:', err.message));
        });
      }
      next();
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
}

module.exports = { storeImages, convertRecord, storedUrls, uploadDataUrl, ensureBucket, BUCKET, TABLE_COLS };
