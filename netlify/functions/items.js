/* =========================================================================
   netlify/functions/items.js — presentaciones compartidas del Centro de
   Presentaciones Popsy (Netlify Blobs)
   =========================================================================
   v2 (nov-2026): cada presentación se guarda en su PROPIO blob.
   Antes todo vivía en un único "items.json" con el html completo de cada
   informe; con ~110 informes ese archivo pasó de 100 MB y cada subida tenía
   que leerlo, parsearlo y reescribirlo entero -> la function se quedaba sin
   tiempo/memoria y el panel mostraba "no se pudo compartir a la nube".

   Claves en el store "popsy-presentaciones":
     v2/meta/<id>   -> metadatos livianos (sin html ni miniatura)
     v2/full/<id>   -> la presentación completa (con html y miniatura)
     v2/thumb/<id>  -> miniatura (data URL) servida como imagen
     v2/migrated    -> marca de que items.json ya se repartió en v2
     items.json     -> formato viejo; se conserva intacto como respaldo

   GET    ?                 -> listado liviano; "thumb" es una URL a ?thumb=<id>
   GET    ?id=<id>          -> una presentación completa (con html)
   GET    ?thumb=<id>       -> la miniatura como imagen (cacheable)
   PUT    (body = item)     -> guarda/actualiza una presentación
   DELETE ?id=<id>          -> elimina una presentación
   ========================================================================= */

const { connectLambda, getStore } = require("@netlify/blobs");

const STORE_NAME = "popsy-presentaciones";
const OLD_KEY = "items.json";
const MIGRATED_KEY = "v2/migrated";
const META = "v2/meta/";
const FULL = "v2/full/";
const THUMB = "v2/thumb/";
const MAX_ITEM_BYTES = 6 * 1024 * 1024; // límite práctico de una function síncrona

exports.handler = async (event) => {
  // Firma clásica de Lambda: hay que conectar Blobs explícitamente.
  connectLambda(event);
  const store = getStore(STORE_NAME);
  const q = event.queryStringParameters || {};

  try {
    if (event.httpMethod === "GET") {
      if (q.thumb) return await serveThumb(store, q.thumb);
      await ensureMigrated(store);
      if (q.id) {
        const item = await store.get(FULL + q.id, { type: "json" });
        if (!item) return json(404, { error: "No se encontró esa presentación." });
        return json(200, item);
      }
      return json(200, await listMeta(store));
    }

    if (event.httpMethod === "PUT") {
      const body = event.body || "";
      if (Buffer.byteLength(body, "utf8") > MAX_ITEM_BYTES) {
        return json(413, { error: "Esta presentación es demasiado grande para guardarse." });
      }
      let item;
      try {
        item = JSON.parse(body);
      } catch (e) {
        return json(400, { error: "El cuerpo debe ser JSON válido." });
      }
      if (!item || typeof item.id !== "string" || !validId(item.id)) {
        return json(400, { error: "Falta el id de la presentación." });
      }
      await ensureMigrated(store);
      // Si el panel re-guarda un informe (mover / restaurar) puede venir sin html
      // o con la miniatura como URL: se conservan los que ya estaban guardados.
      if (!item.html || !isDataUrl(item.thumb)) {
        const prev = await store.get(FULL + item.id, { type: "json" });
        if (prev) {
          if (!item.html) item.html = prev.html;
          if (!isDataUrl(item.thumb)) item.thumb = prev.thumb || "";
        } else if (!isDataUrl(item.thumb)) {
          item.thumb = "";
        }
      }
      await saveItem(store, item);
      return json(200, { ok: true });
    }

    if (event.httpMethod === "DELETE") {
      if (!q.id || !validId(q.id)) return json(400, { error: "Falta el id a eliminar." });
      await ensureMigrated(store);
      const existed = !!(await store.getMetadata(META + q.id));
      await Promise.all([store.delete(META + q.id), store.delete(FULL + q.id), store.delete(THUMB + q.id)]);
      return json(200, { ok: true, removed: existed });
    }

    return json(405, { error: "Método no soportado." });
  } catch (err) {
    console.error("[popsy items function] error inesperado:", err);
    return json(500, { error: "Error inesperado guardando/leyendo las presentaciones." });
  }
};

async function saveItem(store, item) {
  const { html, thumb, ...meta } = item;
  meta.hasThumb = isDataUrl(thumb);
  // primero el contenido completo y la miniatura; el meta (lo que hace visible
  // al informe en el listado) al final, para nunca listar algo a medio guardar.
  await Promise.all([
    store.set(FULL + item.id, JSON.stringify(item)),
    meta.hasThumb ? store.set(THUMB + item.id, thumb) : store.delete(THUMB + item.id),
  ]);
  await store.set(META + item.id, JSON.stringify(meta));
}

async function listMeta(store) {
  const { blobs } = await store.list({ prefix: META });
  const items = await mapLimit(blobs, 16, (b) => store.get(b.key, { type: "json" }));
  return items
    .filter(Boolean)
    .map(({ hasThumb, ...it }) => ({
      ...it,
      thumb: hasThumb
        ? `/.netlify/functions/items?thumb=${encodeURIComponent(it.id)}&v=${encodeURIComponent(it.cargado || "")}`
        : "",
    }))
    .sort((a, b) => String(a.cargado || "").localeCompare(String(b.cargado || "")));
}

async function serveThumb(store, id) {
  if (!validId(id)) return { statusCode: 400, body: "" };
  const data = await store.get(THUMB + id);
  const m = data && /^data:([^;,]+);base64,(.*)$/s.exec(data);
  if (!m) return { statusCode: 404, headers: { "Cache-Control": "no-store" }, body: "" };
  return {
    statusCode: 200,
    headers: { "Content-Type": m[1], "Cache-Control": "public, max-age=31536000, immutable" },
    body: m[2],
    isBase64Encoded: true,
  };
}

/* Reparte una sola vez el items.json viejo en blobs individuales. No pisa
   informes que ya existan en v2 y deja items.json intacto como respaldo. */
async function ensureMigrated(store) {
  if (await store.getMetadata(MIGRATED_KEY)) return;
  const raw = await store.get(OLD_KEY);
  let old = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) old = parsed;
    } catch (e) {
      throw new Error("items.json viejo ilegible; no se migra para no perder datos");
    }
  }
  const { blobs } = await store.list({ prefix: META });
  const have = new Set(blobs.map((b) => b.key.slice(META.length)));
  const pending = old.filter((it) => it && typeof it.id === "string" && validId(it.id) && !have.has(it.id));
  await mapLimit(pending, 8, (it) => saveItem(store, it));
  await store.set(MIGRATED_KEY, JSON.stringify({ at: new Date().toISOString(), count: old.length }));
}

function validId(id) {
  return /^[A-Za-z0-9_.-]{1,120}$/.test(id);
}

function isDataUrl(s) {
  return typeof s === "string" && s.startsWith("data:");
}

async function mapLimit(arr, limit, fn) {
  const out = new Array(arr.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, arr.length) }, async () => {
    while (i < arr.length) {
      const idx = i++;
      out[idx] = await fn(arr[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(obj),
  };
}
