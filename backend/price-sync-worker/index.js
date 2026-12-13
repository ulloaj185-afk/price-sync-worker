/**
 * Price Sync Worker — Google Sheets CSV -> latest_prices.json (Node.js 18+)
 *
 * Incluye:
 *  1. Lectura de CSV publicado desde Google Sheets (`tienda, producto, precio, barcode, fecha, estado`).
 *  2. Regla de aprobación estricta: ignora cualquier fila cuyo `estado` no sea exactamente `aprobado`
 *     (sin importar mayúsculas/minúsculas ni espacios).
 *  3. Validación de precio numérico estricto: rechaza cualquier valor que no sea número > 0.
 *  4. Filtro anti-precios falsos (±50%): compara contra el `latest_prices.json` anterior (si existe)
 *     usando `barcode` o `producto + tienda`. Si varía más de 50% arriba o abajo, lo rechaza
 *     automáticamente y lo registra en consola como `[RECHAZADO POR RANGO]`.
 *
 * Uso:
 *   GOOGLE_SHEET_CSV_URL="https://docs.google.com/spreadsheets/d/.../export?format=csv" node index.js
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

const isInsideBackendWorkerDir =
  path.basename(__dirname) === 'price-sync-worker' &&
  path.basename(path.dirname(__dirname)) === 'backend';

const OUTPUT_JSON_PATH = process.env.OUTPUT_JSON_PATH
  ? path.resolve(process.env.OUTPUT_JSON_PATH)
  : isInsideBackendWorkerDir
    ? path.resolve(__dirname, '../../latest_prices.json')
    : path.resolve(__dirname, 'latest_prices.json');

const MAX_PRICE_VARIATION_RATIO = 0.50; // ±50%

// ---------------------------------------------------------------------------
// Utilidades de normalización y parseo
// ---------------------------------------------------------------------------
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
 * Parser CSV compatible con RFC-4180 (soporta comillas, comas dentro de celdas y comillas escapadas "").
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
    if (err && err.code === 'ENOENT') {
      return [];
    }
    console.warn(`[PriceSync] No se pudo leer latest_prices.json anterior (${err.message}). Se continuará sin historial previo.`);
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
      barcode: String(item.barcode || '').trim(),
      fecha: String(item.fecha || '').trim(),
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
// Procesamiento principal con filtros anti-precios falsos
// ---------------------------------------------------------------------------
function processCsvRows(csvText, previousItems = [], nowIso = new Date().toISOString()) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw new Error('El CSV no contiene encabezados ni filas de datos.');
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
      `Faltan columnas obligatorias en el CSV (se requieren al menos: tienda, producto, precio). Encabezados detectados: ${headers.join(', ')}`
    );
  }

  if (idxEstado === -1) {
    throw new Error(
      `Falta la columna obligatoria "estado" en el CSV para la regla de aprobación. Encabezados detectados: ${headers.join(', ')}`
    );
  }

  const prevIndex = buildPreviousIndex(previousItems);
  const acceptedByKey = new Map();

  const stats = {
    totalRows: rows.length - 1,
    ignoredByStatus: 0,
    rejectedByPrice: 0,
    rejectedByRange: 0,
    accepted: 0,
  };

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const lineNum = i + 1;

    // 1. Regla de aprobación estricta: estado === "aprobado" (case-insensitive)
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

    const candidate = { tienda, producto, precio, barcode, fecha };
    const dedupKey = makeDedupKey(candidate);

    // 3. Regla de validación de rango (±50%) contra latest_prices.json anterior
    const previousMatch = findPreviousMatch(candidate, prevIndex);
    if (previousMatch && previousMatch.precio > 0) {
      const variationRatio = Math.abs(candidate.precio - previousMatch.precio) / previousMatch.precio;
      if (variationRatio > MAX_PRICE_VARIATION_RATIO) {
        stats.rejectedByRange += 1;
        const pct = ((candidate.precio - previousMatch.precio) / previousMatch.precio) * 100;
        const sign = pct >= 0 ? '+' : '';
        console.warn(
          `[RECHAZADO POR RANGO] Fila ${lineNum}: "${candidate.producto}" (${candidate.tienda}` +
            `${candidate.barcode ? `, barcode=${candidate.barcode}` : ''}) ` +
            `anterior=${previousMatch.precio} -> nuevo=${candidate.precio} (${sign}${pct.toFixed(1)}% excede ±50%)`
        );

        // Si no había otra fila válida en este CSV para el mismo producto/tienda, conservamos el precio anterior seguro
        if (!acceptedByKey.has(dedupKey)) {
          acceptedByKey.set(dedupKey, previousMatch);
        }
        continue;
      }
    }

    acceptedByKey.set(dedupKey, candidate);
    stats.accepted += 1;
  }

  const items = Array.from(acceptedByKey.values());
  return {
    payload: {
      updatedAt: nowIso,
      total: items.length,
      items,
    },
    stats,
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
  if (!GOOGLE_SHEET_CSV_URL) {
    throw new Error(
      'Define la variable de entorno GOOGLE_SHEET_CSV_URL con el enlace CSV publicado de tu hoja de Google Sheets.'
    );
  }

  console.log(`[PriceSync] Leyendo latest_prices.json anterior desde: ${OUTPUT_JSON_PATH}`);
  const previousItems = await loadPreviousPrices(OUTPUT_JSON_PATH);
  console.log(`[PriceSync] Productos previos cargados para validación de rango: ${previousItems.length}`);

  console.log('[PriceSync] Descargando CSV desde Google Sheets...');
  const csvText = await fetchSheetCsv(GOOGLE_SHEET_CSV_URL);

  const { payload, stats } = processCsvRows(csvText, previousItems);

  await fs.mkdir(path.dirname(OUTPUT_JSON_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_JSON_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  console.log(
    `[PriceSync] Completado -> total=${payload.total} | filas=${stats.totalRows} | ` +
      `aprobadas=${stats.accepted} | ignoradas_estado=${stats.ignoredByStatus} | ` +
      `rechazadas_precio=${stats.rejectedByPrice} | rechazadas_rango=${stats.rejectedByRange}`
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
  processCsvRows,
  loadPreviousPrices,
  main,
};
