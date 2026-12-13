/**
 * Hybrid Price Sync Worker — Web Supermarkets + Google Sheets CSV -> latest_prices.json (Node.js 18+)
 *
 * Combina dos fuentes reales en un solo `latest_prices.json`:
 *  1. Extracción automática desde catálogos web públicos de supermercados RD:
 *     - La Sirena (VTEX Catalog API + fallback HTML/JSON-LD)
 *     - Mercajumbo (Magento GraphQL + fallback catalogsearch HTML/JSON-LD)
 *     - Bravo (WooCommerce Store API + fallback HTML/JSON-LD)
 *     - Olé, Garrido y PriceSmart (JSON-LD / __NEXT_DATA__ / WooCommerce si está disponible)
 *     * Si alguna tienda bloquea bots (Cloudflare/403) o solo es informativa, se omite sin romper el job.
 *  2. Filas aprobadas desde Google Sheets / Google Forms (`INSTAGRAM_CSV_URL` o `GOOGLE_SHEET_CSV_URL`):
 *     - Regla de aprobación estricta: ignora cualquier fila cuyo `estado` no sea `aprobado`.
 *     - Validación de precio numérico estricto: > 0.
 *     - Filtro anti-precios falsos (±50%) comparando contra el `latest_prices.json` anterior
 *       por `barcode` o `producto + tienda`, registrando `[RECHAZADO POR RANGO]`.
 *     - Prioridad: si una fila aprobada de Google Sheets coincide con un item web, gana la fila aprobada.
 */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------
const GOOGLE_SHEET_CSV_URL = (
  process.env.GOOGLE_SHEET_CSV_URL ||
  process.env.INSTAGRAM_CSV_URL ||
  ''
).trim();

const ENABLE_WEB_SCRAPERS = String(process.env.ENABLE_WEB_SCRAPERS ?? 'true').toLowerCase() !== 'false';
const MAX_RESULTS_PER_QUERY = Math.max(1, Math.min(12, Number(process.env.MAX_RESULTS_PER_QUERY || 5)));
const WEB_TIMEOUT_MS = Math.max(4_000, Number(process.env.WEB_TIMEOUT_MS || 12_000));
const REQUEST_DELAY_MS = Math.max(0, Number(process.env.REQUEST_DELAY_MS || 250));
const MAX_PRICE_VARIATION_RATIO = 0.50; // ±50%

const isInsideBackendWorkerDir =
  path.basename(__dirname) === 'price-sync-worker' &&
  path.basename(path.dirname(__dirname)) === 'backend';

const OUTPUT_JSON_PATH = process.env.OUTPUT_JSON_PATH
  ? path.resolve(process.env.OUTPUT_JSON_PATH)
  : isInsideBackendWorkerDir
    ? path.resolve(__dirname, '../../latest_prices.json')
    : path.resolve(__dirname, 'latest_prices.json');

// Términos base de productos (alimentos, limpieza, ropa, muebles y electrodomésticos)
const DEFAULT_SEARCH_TERMS = [
  'arroz',
  'leche',
  'huevos',
  'aceite',
  'pollo',
  'pan',
  'azucar',
  'cafe',
  'habichuelas',
  'pasta',
  'detergente',
  'papel higienico',
  'jabon',
  'camiseta',
  'tenis',
  'abanico',
  'licuadora',
  'televisor',
  'nevera',
  'colchon',
];

const SEARCH_TERMS = (process.env.WEB_SEARCH_TERMS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ACTIVE_SEARCH_TERMS = SEARCH_TERMS.length > 0 ? SEARCH_TERMS : DEFAULT_SEARCH_TERMS;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json, text/html, application/xhtml+xml, */*;q=0.8',
  'Accept-Language': 'es-DO,es;q=0.9,en;q=0.8',
};

// ---------------------------------------------------------------------------
// Utilidades de normalización y parseo
// ---------------------------------------------------------------------------
function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function normalizeText(value = '') {
  return String(value)
    .replace(/^\uFEFF/, '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeBarcode(value = '') {
  return String(value || '').replace(/[^a-zA-Z0-9]/g, '').trim().toLowerCase();
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlTags(str = '') {
  return decodeHtmlEntities(String(str).replace(/<[^>]*>/g, ' '));
}

/**
 * Parsea un precio desde texto o número ("RD$ 1,250.50", "$89.00", "89,50", 125).
 * Devuelve null si no es un número finito mayor a 0.
 */
function parseValidPrice(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? round2(raw) : null;
  }
  const text = String(raw || '').trim();
  if (!text) return null;

  const cleaned = text
    .replace(/RD\$/gi, '')
    .replace(/US\$/gi, '')
    .replace(/\bDOP\b/gi, '')
    .replace(/\bUSD\b/gi, '')
    .replace(/\$/g, '')
    .replace(/\s+/g, '')
    .trim();

  if (!cleaned) return null;

  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized =
      cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    normalized =
      parts.length === 2 && parts[1].length <= 2
        ? cleaned.replace(',', '.')
        : cleaned.replace(/,/g, '');
  }

  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return round2(numeric);
}

/**
 * Parser CSV compatible con RFC-4180.
 */
function parseCsv(csvText) {
  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;

  const input = String(csvText || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    rows.push(currentRow);
  }

  return rows.filter((row) => row.some((cell) => cell.trim() !== ''));
}

function findColumnIndex(headers, candidates) {
  for (const candidate of candidates) {
    const idx = headers.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Claves de identidad e índice del snapshot anterior
// ---------------------------------------------------------------------------
function makeProductStoreKey(producto, tienda) {
  return `ps::${normalizeText(producto)}::${normalizeText(tienda)}`;
}

function makeBarcodeStoreKey(barcode, tienda) {
  const normBarcode = normalizeBarcode(barcode);
  if (!normBarcode) return '';
  return `bs::${normBarcode}::${normalizeText(tienda)}`;
}

function makeBarcodeOnlyKey(barcode) {
  const normBarcode = normalizeBarcode(barcode);
  if (!normBarcode) return '';
  return `b::${normBarcode}`;
}

function makeDedupKey(item) {
  const bs = makeBarcodeStoreKey(item.barcode, item.tienda);
  return bs || makeProductStoreKey(item.producto, item.tienda);
}

async function loadPreviousPrices(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return [];
    return parsed.items;
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    console.warn(`[PriceSync] No se pudo leer latest_prices.json anterior (${err.message}).`);
    return [];
  }
}

function buildPreviousIndex(previousItems) {
  const byBarcodeAndStore = new Map();
  const byProductAndStore = new Map();
  const byBarcodeOnly = new Map();

  for (const item of previousItems) {
    const validPrice = parseValidPrice(item?.precio);
    if (validPrice === null) continue;

    const normalizedItem = {
      tienda: String(item.tienda || '').trim(),
      producto: String(item.producto || '').trim(),
      precio: validPrice,
      ...(parseValidPrice(item?.precioOferta) ? { precioOferta: parseValidPrice(item.precioOferta) } : {}),
      barcode: String(item.barcode || '').trim(),
      ...(item.marca ? { marca: String(item.marca).trim() } : {}),
      ...(item.url ? { url: String(item.url).trim() } : {}),
      fecha: String(item.fecha || '').trim(),
      ...(item.fuente ? { fuente: String(item.fuente).trim() } : {}),
    };

    const bsKey = makeBarcodeStoreKey(normalizedItem.barcode, normalizedItem.tienda);
    const bKey = makeBarcodeOnlyKey(normalizedItem.barcode);
    const psKey = makeProductStoreKey(normalizedItem.producto, normalizedItem.tienda);

    if (bsKey) byBarcodeAndStore.set(bsKey, normalizedItem);
    if (bKey) byBarcodeOnly.set(bKey, normalizedItem);
    if (normalizedItem.producto && normalizedItem.tienda) {
      byProductAndStore.set(psKey, normalizedItem);
    }
  }

  return { byBarcodeAndStore, byProductAndStore, byBarcodeOnly };
}

function findPreviousMatch(candidate, prevIndex) {
  const bsKey = makeBarcodeStoreKey(candidate.barcode, candidate.tienda);
  if (bsKey && prevIndex.byBarcodeAndStore.has(bsKey)) {
    return prevIndex.byBarcodeAndStore.get(bsKey);
  }

  const psKey = makeProductStoreKey(candidate.producto, candidate.tienda);
  if (prevIndex.byProductAndStore.has(psKey)) {
    return prevIndex.byProductAndStore.get(psKey);
  }

  const bKey = makeBarcodeOnlyKey(candidate.barcode);
  if (bKey && prevIndex.byBarcodeOnly.has(bKey)) {
    return prevIndex.byBarcodeOnly.get(bKey);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Conectores Web de Supermercados (La Sirena, Mercajumbo, Bravo, Olé, Garrido, PriceSmart)
// ---------------------------------------------------------------------------
function extractJsonLdProducts(html, storeName, baseUrl, nowIso) {
  const results = [];
  const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;

  while ((match = ldRegex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const queue = Array.isArray(parsed) ? [...parsed] : [parsed];

      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);
        if (Array.isArray(node.itemListElement)) {
          for (const el of node.itemListElement) {
            if (el?.item) queue.push(el.item);
            else queue.push(el);
          }
        }

        const typeStr = Array.isArray(node['@type'])
          ? node['@type'].join(' ')
          : String(node['@type'] || '');
        if (!typeStr.toLowerCase().includes('product')) continue;

        const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
        const price = parseValidPrice(offer?.price ?? offer?.lowPrice ?? node.price);
        const name = decodeHtmlEntities(node.name || '');
        if (!name || !price) continue;

        const barcode = String(node.gtin13 || node.gtin14 || node.gtin12 || node.gtin || node.sku || '')
          .replace(/\D/g, '');
        const brand = typeof node.brand === 'string' ? node.brand : (node.brand?.name || '');
        const url = node.url
          ? (String(node.url).startsWith('http') ? String(node.url) : new URL(String(node.url), baseUrl).href)
          : baseUrl;

        results.push({
          tienda: storeName,
          producto: name,
          precio: price,
          barcode,
          ...(brand ? { marca: decodeHtmlEntities(brand) } : {}),
          url,
          fecha: nowIso,
          fuente: 'web',
        });
      }
    } catch {
      // Ignora bloques JSON-LD malformados
    }
  }
  return results;
}

/**
 * 1. La Sirena (VTEX Catalog API + fallback HTML JSON-LD)
 */
async function fetchLaSirenaTerm(term, nowIso) {
  const baseUrl = 'https://www.sirena.do/';
  const vtexUrl =
    `https://www.sirena.do/api/catalog_system/pub/products/search` +
    `?ft=${encodeURIComponent(term)}&_from=0&_to=${MAX_RESULTS_PER_QUERY - 1}`;

  const res = await fetch(vtexUrl, {
    headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
  });

  if (res.ok) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const list = await res.json();
      if (Array.isArray(list)) {
        const items = [];
        for (const p of list.slice(0, MAX_RESULTS_PER_QUERY)) {
          const sku = p?.items?.[0];
          const offer = sku?.sellers?.[0]?.commertialOffer;
          if (!offer) continue;

          const listPrice = parseValidPrice(offer.ListPrice);
          const spotPrice = parseValidPrice(offer.Price);
          const regular = listPrice || spotPrice;
          if (!regular) continue;

          const promo = spotPrice && spotPrice < regular ? spotPrice : null;
          const barcode = String(sku?.ean || p?.productReferenceCode || '').replace(/\D/g, '');
          const name = decodeHtmlEntities(p?.productName || sku?.nameComplete || '');
          if (!name) continue;

          items.push({
            tienda: 'La Sirena',
            producto: name,
            precio: regular,
            ...(promo ? { precioOferta: promo } : {}),
            barcode,
            ...(p?.brand ? { marca: decodeHtmlEntities(p.brand) } : {}),
            url: p?.link || baseUrl,
            fecha: nowIso,
            fuente: 'web',
          });
        }
        return items;
      }
    }
  }

  // Fallback a búsqueda HTML JSON-LD
  const htmlRes = await fetch(`https://www.sirena.do/s?q=${encodeURIComponent(term)}`, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
  });
  if (!htmlRes.ok) throw new Error(`HTTP ${res.status} / fallback HTTP ${htmlRes.status}`);
  const html = await htmlRes.text();
  return extractJsonLdProducts(html, 'La Sirena', baseUrl, nowIso).slice(0, MAX_RESULTS_PER_QUERY);
}

/**
 * 2. Mercajumbo (Magento / Adobe Commerce GraphQL + fallback catalogsearch HTML)
 */
async function fetchMercajumboTerm(term, nowIso) {
  const baseUrl = 'https://jumbo.com.do/';

  // Intento 1: Magento 2 public GraphQL
  try {
    const gqlRes = await fetch('https://jumbo.com.do/graphql', {
      method: 'POST',
      headers: {
        ...BROWSER_HEADERS,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query: `query ($q: String!, $n: Int!) {
          products(search: $q, pageSize: $n) {
            items {
              name
              sku
              url_key
              price_range {
                minimum_price {
                  regular_price { value }
                  final_price { value }
                }
              }
            }
          }
        }`,
        variables: { q: term, n: MAX_RESULTS_PER_QUERY },
      }),
      signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
    });

    if (gqlRes.ok) {
      const json = await gqlRes.json();
      const nodes = json?.data?.products?.items;
      if (Array.isArray(nodes) && nodes.length > 0) {
        const items = [];
        for (const p of nodes.slice(0, MAX_RESULTS_PER_QUERY)) {
          const minPrice = p?.price_range?.minimum_price;
          const regular = parseValidPrice(minPrice?.regular_price?.value);
          const finalPrice = parseValidPrice(minPrice?.final_price?.value);
          const effectiveRegular = regular || finalPrice;
          const name = decodeHtmlEntities(p?.name || '');
          if (!name || !effectiveRegular) continue;

          const promo = finalPrice && finalPrice < effectiveRegular ? finalPrice : null;
          items.push({
            tienda: 'Mercajumbo',
            producto: name,
            precio: effectiveRegular,
            ...(promo ? { precioOferta: promo } : {}),
            barcode: String(p?.sku || '').replace(/\D/g, ''),
            url: p?.url_key ? `https://jumbo.com.do/${p.url_key}.html` : baseUrl,
            fecha: nowIso,
            fuente: 'web',
          });
        }
        if (items.length > 0) return items;
      }
    }
  } catch {
    // Continuar con fallback HTML
  }

  // Intento 2: Magento catalogsearch HTML (JSON-LD + tarjetas .product-item)
  const htmlRes = await fetch(
    `https://jumbo.com.do/catalogsearch/result/?q=${encodeURIComponent(term)}`,
    {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
    }
  );
  if (!htmlRes.ok) throw new Error(`HTTP ${htmlRes.status}`);
  const html = await htmlRes.text();

  const ldItems = extractJsonLdProducts(html, 'Mercajumbo', baseUrl, nowIso);
  if (ldItems.length > 0) return ldItems.slice(0, MAX_RESULTS_PER_QUERY);

  // Fallback ligero sobre tarjetas Magento estándar (`product-item-link` + `data-price-amount`)
  const cards = [];
  const cardBlocks = html.split(/class=["'][^"']*product-item-info[^"']*["']/i).slice(1, MAX_RESULTS_PER_QUERY + 3);
  for (const block of cardBlocks) {
    const linkMatch = block.match(/<a[^>]*class=["'][^"']*product-item-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/<a[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*product-item-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const priceMatch = block.match(/data-price-amount=["']([0-9.,]+)["']/i);
    if (!linkMatch || !priceMatch) continue;

    const name = stripHtmlTags(linkMatch[2]);
    const price = parseValidPrice(priceMatch[1]);
    if (!name || !price) continue;

    cards.push({
      tienda: 'Mercajumbo',
      producto: name,
      precio: price,
      barcode: '',
      url: linkMatch[1].startsWith('http') ? linkMatch[1] : new URL(linkMatch[1], baseUrl).href,
      fecha: nowIso,
      fuente: 'web',
    });
    if (cards.length >= MAX_RESULTS_PER_QUERY) break;
  }

  return cards;
}

/**
 * 3. WooCommerce Store API genérico (Bravo y tiendas WordPress/WooCommerce) + fallback JSON-LD
 */
async function fetchWooCommerceOrHtmlTerm(storeName, baseUrl, term, nowIso) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const wcUrl = `${cleanBase}/wp-json/wc/store/v1/products?search=${encodeURIComponent(term)}&per_page=${MAX_RESULTS_PER_QUERY}`;

  try {
    const wcRes = await fetch(wcUrl, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
      signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
    });
    if (wcRes.ok && (wcRes.headers.get('content-type') || '').includes('application/json')) {
      const list = await wcRes.json();
      if (Array.isArray(list) && list.length > 0) {
        const items = [];
        for (const p of list.slice(0, MAX_RESULTS_PER_QUERY)) {
          const minorUnit = Number(p?.prices?.currency_minor_unit ?? 2);
          const divisor = 10 ** minorUnit;
          const regularRaw = Number(p?.prices?.regular_price || p?.prices?.price || 0) / divisor;
          const saleRaw = Number(p?.prices?.sale_price || p?.prices?.price || 0) / divisor;

          const regular = parseValidPrice(regularRaw) || parseValidPrice(saleRaw);
          const name = decodeHtmlEntities(p?.name || '');
          if (!name || !regular) continue;

          const promo = parseValidPrice(saleRaw) && saleRaw < regular ? round2(saleRaw) : null;
          items.push({
            tienda: storeName,
            producto: name,
            precio: regular,
            ...(promo ? { precioOferta: promo } : {}),
            barcode: String(p?.sku || '').replace(/\D/g, ''),
            url: p?.permalink || baseUrl,
            fecha: nowIso,
            fuente: 'web',
          });
        }
        if (items.length > 0) return items;
      }
    }
  } catch {
    // Continuar con fallback HTML JSON-LD
  }

  const searchUrl = `${cleanBase}/?s=${encodeURIComponent(term)}&post_type=product`;
  const htmlRes = await fetch(searchUrl, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
  });
  if (!htmlRes.ok) throw new Error(`HTTP ${htmlRes.status}`);
  const html = await htmlRes.text();
  return extractJsonLdProducts(html, storeName, baseUrl, nowIso).slice(0, MAX_RESULTS_PER_QUERY);
}

/**
 * 4. Extractor genérico JSON-LD para PriceSmart / Garrido / Olé
 */
async function fetchGenericSearchJsonLd(storeName, baseUrl, searchUrlTemplate, term, nowIso) {
  const url = searchUrlTemplate.replace('{q}', encodeURIComponent(term));
  const res = await fetch(url, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  return extractJsonLdProducts(html, storeName, baseUrl, nowIso).slice(0, MAX_RESULTS_PER_QUERY);
}

const WEB_STORE_CONNECTORS = [
  {
    name: 'La Sirena',
    fetchTerm: (term, nowIso) => fetchLaSirenaTerm(term, nowIso),
  },
  {
    name: 'Mercajumbo',
    fetchTerm: (term, nowIso) => fetchMercajumboTerm(term, nowIso),
  },
  {
    name: 'Bravo',
    fetchTerm: (term, nowIso) =>
      fetchWooCommerceOrHtmlTerm('Bravo', 'https://superbravo.com.do/', term, nowIso),
  },
  {
    name: 'Olé',
    fetchTerm: (term, nowIso) =>
      fetchWooCommerceOrHtmlTerm('Olé', 'https://www.hiperole.com.do/', term, nowIso),
  },
  {
    name: 'Garrido',
    fetchTerm: (term, nowIso) =>
      fetchGenericSearchJsonLd(
        'Garrido',
        'https://www.garrido.com.do/',
        'https://www.garrido.com.do/?s={q}',
        term,
        nowIso
      ),
  },
  {
    name: 'PriceSmart',
    fetchTerm: (term, nowIso) =>
      fetchGenericSearchJsonLd(
        'PriceSmart',
        'https://www.pricesmart.com/es-do',
        'https://www.pricesmart.com/es-do/busqueda?_sq={q}',
        term,
        nowIso
      ),
  },
];

async function fetchAllSupermarketWebPrices(nowIso) {
  if (!ENABLE_WEB_SCRAPERS) {
    console.log('[PriceSync] Conectores web desactivados por ENABLE_WEB_SCRAPERS=false.');
    return [];
  }

  const collected = [];
  for (const connector of WEB_STORE_CONNECTORS) {
    let storeCount = 0;
    let consecutiveFailures = 0;

    for (const term of ACTIVE_SEARCH_TERMS) {
      try {
        const items = await connector.fetchTerm(term, nowIso);
        consecutiveFailures = 0;
        if (Array.isArray(items) && items.length > 0) {
          collected.push(...items);
          storeCount += items.length;
        }
      } catch (err) {
        consecutiveFailures += 1;
        if (consecutiveFailures === 1) {
          console.warn(`[WEB OMITIDO] ${connector.name} ("${term}"): ${err.message}`);
        }
        // Si falla 2 veces seguidas (p.ej. Cloudflare 403 o sitio informativo sin catálogo), salta a la siguiente tienda
        if (consecutiveFailures >= 2) {
          console.warn(
            `[WEB OMITIDO] ${connector.name}: bloqueado o sin catálogo público accesible; se usarán reportes de Google Sheets.`
          );
          break;
        }
      }
      await sleep(REQUEST_DELAY_MS);
    }

    console.log(`[WEB RESUMEN] ${connector.name}: ${storeCount} artículos extraídos.`);
  }

  return collected;
}

// ---------------------------------------------------------------------------
// Procesamiento de filas CSV de Google Sheets (reglas de seguridad estrictas)
// ---------------------------------------------------------------------------
function extractApprovedSheetCandidates(csvText, nowIso) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    return {
      candidates: [],
      stats: { totalRows: 0, ignoredByStatus: 0, rejectedByPrice: 0 },
    };
  }

  const headers = rows[0].map((h) => normalizeText(h));

  const idxTienda = findColumnIndex(headers, ['tienda', 'supermercado', 'store', 'comercio']);
  const idxProducto = findColumnIndex(headers, ['producto', 'nombre', 'product', 'item', 'articulo']);
  const idxPrecio = findColumnIndex(headers, ['precio', 'price', 'monto', 'valor']);
  const idxBarcode = findColumnIndex(headers, ['barcode', 'codigo_barras', 'codigobarras', 'codigo de barras', 'ean', 'upc']);
  const idxFecha = findColumnIndex(headers, ['fecha', 'marca temporal', 'timestamp', 'updatedat', 'date']);
  const idxEstado = findColumnIndex(headers, ['estado', 'status', 'aprobacion', 'verificacion']);

  if (idxTienda === -1 || idxProducto === -1 || idxPrecio === -1) {
    throw new Error(
      `Faltan columnas obligatorias en el CSV (tienda, producto, precio). Encabezados: ${headers.join(', ')}`
    );
  }
  if (idxEstado === -1) {
    throw new Error(
      `Falta la columna obligatoria "estado" en el CSV para la regla de aprobación. Encabezados: ${headers.join(', ')}`
    );
  }

  const candidates = [];
  const stats = {
    totalRows: rows.length - 1,
    ignoredByStatus: 0,
    rejectedByPrice: 0,
  };

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const lineNum = i + 1;

    // 1. Regla de aprobación estricta: estado === "aprobado" (sin importar mayúsculas/minúsculas)
    const estadoRaw = String(row[idxEstado] || '').trim().toLowerCase();
    if (estadoRaw !== 'aprobado') {
      stats.ignoredByStatus += 1;
      continue;
    }

    const tienda = String(row[idxTienda] || '').trim();
    const producto = String(row[idxProducto] || '').trim();
    const barcode = idxBarcode !== -1 ? String(row[idxBarcode] || '').trim() : '';
    const fecha = (idxFecha !== -1 ? String(row[idxFecha] || '').trim() : '') || nowIso;

    if (!tienda || !producto) {
      stats.rejectedByPrice += 1;
      console.warn(`[OMITIDO] Fila ${lineNum}: falta tienda o producto.`);
      continue;
    }

    // 2. Validación estricta de precio numérico > 0
    const precio = parseValidPrice(row[idxPrecio]);
    if (precio === null || precio <= 0) {
      stats.rejectedByPrice += 1;
      console.warn(
        `[RECHAZADO POR PRECIO INVÁLIDO] Fila ${lineNum}: "${producto}" (${tienda}) precio="${row[idxPrecio]}"`
      );
      continue;
    }

    candidates.push({
      tienda,
      producto,
      precio,
      barcode,
      fecha,
      fuente: 'sheets',
      _lineNum: lineNum,
    });
  }

  return { candidates, stats };
}

// ---------------------------------------------------------------------------
// Motor híbrido de fusión + filtro anti-precios falsos (±50%)
// ---------------------------------------------------------------------------
function mergeWithRangeGuard(webItems = [], sheetCandidates = [], previousItems = [], nowIso = new Date().toISOString()) {
  const prevIndex = buildPreviousIndex(previousItems);
  const acceptedByKey = new Map();

  const stats = {
    webAccepted: 0,
    sheetAccepted: 0,
    rejectedByRange: 0,
    rejectedByPrice: 0,
  };

  function tryInsert(rawCandidate, sourceLabel) {
    const precio = parseValidPrice(rawCandidate?.precio);
    if (precio === null || precio <= 0) {
      stats.rejectedByPrice += 1;
      return;
    }

    const candidate = {
      tienda: String(rawCandidate.tienda || '').trim(),
      producto: String(rawCandidate.producto || '').trim(),
      precio,
      ...(parseValidPrice(rawCandidate?.precioOferta) &&
      parseValidPrice(rawCandidate.precioOferta) < precio
        ? { precioOferta: parseValidPrice(rawCandidate.precioOferta) }
        : {}),
      barcode: String(rawCandidate.barcode || '').trim(),
      ...(rawCandidate.marca ? { marca: String(rawCandidate.marca).trim() } : {}),
      ...(rawCandidate.url ? { url: String(rawCandidate.url).trim() } : {}),
      fecha: String(rawCandidate.fecha || '').trim() || nowIso,
      fuente: rawCandidate.fuente || sourceLabel,
    };

    if (!candidate.tienda || !candidate.producto) return;

    const dedupKey = makeDedupKey(candidate);
    const previousMatch = findPreviousMatch(candidate, prevIndex);

    if (previousMatch && previousMatch.precio > 0) {
      const variationRatio = Math.abs(candidate.precio - previousMatch.precio) / previousMatch.precio;
      if (variationRatio > MAX_PRICE_VARIATION_RATIO) {
        stats.rejectedByRange += 1;
        const pct = ((candidate.precio - previousMatch.precio) / previousMatch.precio) * 100;
        const sign = pct >= 0 ? '+' : '';
        const refTag = rawCandidate._lineNum ? `Fila ${rawCandidate._lineNum}` : `Fuente ${sourceLabel}`;
        console.warn(
          `[RECHAZADO POR RANGO] ${refTag}: "${candidate.producto}" (${candidate.tienda}` +
            `${candidate.barcode ? `, barcode=${candidate.barcode}` : ''}) ` +
            `anterior=${previousMatch.precio} -> nuevo=${candidate.precio} (${sign}${pct.toFixed(1)}% excede ±50%)`
        );

        if (!acceptedByKey.has(dedupKey)) {
          acceptedByKey.set(dedupKey, previousMatch);
        }
        return;
      }
    }

    acceptedByKey.set(dedupKey, candidate);
    if (sourceLabel === 'sheets') stats.sheetAccepted += 1;
    else stats.webAccepted += 1;
  }

  // 1. Insertamos primero los precios extraídos de las páginas web de supermercados
  for (const item of webItems) {
    tryInsert(item, 'web');
  }

  // 2. Insertamos después las filas aprobadas de Google Sheets (tienen prioridad si coinciden)
  for (const item of sheetCandidates) {
    tryInsert(item, 'sheets');
  }

  const items = Array.from(acceptedByKey.values());
  return {
    payload: {
      updatedAt: nowIso,
      total: items.length,
      sources: {
        web: stats.webAccepted,
        sheets: stats.sheetAccepted,
      },
      items,
    },
    stats,
  };
}

/**
 * Helper compatible para pruebas directas de CSV + historial previo.
 */
function processCsvRows(csvText, previousItems = [], nowIso = new Date().toISOString()) {
  const { candidates, stats: csvStats } = extractApprovedSheetCandidates(csvText, nowIso);
  const { payload, stats: mergeStats } = mergeWithRangeGuard([], candidates, previousItems, nowIso);
  return {
    payload,
    stats: {
      totalRows: csvStats.totalRows,
      ignoredByStatus: csvStats.ignoredByStatus,
      rejectedByPrice: csvStats.rejectedByPrice + mergeStats.rejectedByPrice,
      rejectedByRange: mergeStats.rejectedByRange,
      accepted: mergeStats.sheetAccepted,
    },
  };
}

async function fetchSheetCsv(url) {
  const separator = url.includes('?') ? '&' : '?';
  const cacheBustedUrl = `${url}${separator}t=${Date.now()}`;
  const response = await fetch(cacheBustedUrl, {
    headers: {
      Accept: 'text/csv, text/plain, */*',
      'Cache-Control': 'no-cache',
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Error al descargar Google Sheet CSV: HTTP ${response.status}`);
  }
  return response.text();
}

async function main() {
  const nowIso = new Date().toISOString();

  console.log(`[PriceSync] Leyendo latest_prices.json anterior desde: ${OUTPUT_JSON_PATH}`);
  const previousItems = await loadPreviousPrices(OUTPUT_JSON_PATH);
  console.log(`[PriceSync] Productos previos cargados para validación de rango: ${previousItems.length}`);

  // 1. Extraer catálogo web automático de supermercados RD
  const webItems = await fetchAllSupermarketWebPrices(nowIso);

  // 2. Leer filas aprobadas de Google Sheets (si está configurado el enlace CSV)
  let sheetCandidates = [];
  let csvStats = { totalRows: 0, ignoredByStatus: 0, rejectedByPrice: 0 };

  if (GOOGLE_SHEET_CSV_URL) {
    try {
      console.log('[PriceSync] Descargando CSV desde Google Sheets...');
      const csvText = await fetchSheetCsv(GOOGLE_SHEET_CSV_URL);
      const parsed = extractApprovedSheetCandidates(csvText, nowIso);
      sheetCandidates = parsed.candidates;
      csvStats = parsed.stats;
    } catch (err) {
      console.warn(`[PriceSync] Error leyendo Google Sheets CSV: ${err.message}`);
      if (webItems.length === 0) throw err;
    }
  } else if (webItems.length === 0) {
    throw new Error(
      'Define la variable de entorno INSTAGRAM_CSV_URL o GOOGLE_SHEET_CSV_URL con el enlace CSV de tu hoja de Google Sheets.'
    );
  }

  // 3. Combinar ambas fuentes aplicando el filtro anti-precios falsos (±50%)
  const { payload, stats: mergeStats } = mergeWithRangeGuard(
    webItems,
    sheetCandidates,
    previousItems,
    nowIso
  );

  // Salvaguarda: si ambas fuentes vinieron vacías por fallo de red, no sobrescribir catálogo previo con lista vacía
  if (payload.total === 0 && previousItems.length > 0) {
    console.warn('[PriceSync] Ninguna fuente devolvió artículos nuevos; se conserva el latest_prices.json anterior.');
    return;
  }

  await fs.mkdir(path.dirname(OUTPUT_JSON_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_JSON_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  console.log(
    `[PriceSync] Completado -> total=${payload.total} (web=${mergeStats.webAccepted}, sheets=${mergeStats.sheetAccepted}) | ` +
      `filas_csv=${csvStats.totalRows} | ignoradas_estado=${csvStats.ignoredByStatus} | ` +
      `rechazadas_precio=${csvStats.rejectedByPrice + mergeStats.rejectedByPrice} | ` +
      `rechazadas_rango=${mergeStats.rejectedByRange}`
  );
  console.log(`[PriceSync] Archivo actualizado: ${OUTPUT_JSON_PATH}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[PriceSync] Error fatal:', error.message || error);
    process.exitCode = 1;
  });
}

module.exports = {
  parseCsv,
  parseValidPrice,
  extractJsonLdProducts,
  extractApprovedSheetCandidates,
  mergeWithRangeGuard,
  processCsvRows,
  loadPreviousPrices,
  main,
};
