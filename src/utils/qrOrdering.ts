import {
  DELIVERY_SERVICE_TYPE,
  TAKEOUT_SERVICE_TYPE,
  type MenuItem,
  type OrderLineItem,
  type QrOrderRequestItem,
  type RestaurantTable,
  type ServiceType,
  type TableId,
  type TableSession,
} from '../types/pos';
import {
  MAX_DISPLAY_NAME_LENGTH,
  MAX_LINE_NOTES_LENGTH,
  MAX_ORDER_NOTES_LENGTH,
  roundMoney,
  sanitizeText,
} from './posCalculations';

export const DEFAULT_TABLE_COUNT = 18;
export const MAX_RESTAURANT_TABLES = 100;

export const DEFAULT_QR_TABLE_IDS: readonly TableId[] = Array.from(
  { length: DEFAULT_TABLE_COUNT },
  (_, idx) => `mesa-${idx + 1}`
);

/** Alias preserved for backwards compatibility with existing imports/tests. */
export const QR_TABLE_IDS: readonly TableId[] = DEFAULT_QR_TABLE_IDS;

export const DEFAULT_RESTAURANT_TABLES: readonly RestaurantTable[] = DEFAULT_QR_TABLE_IDS.map(
  (tableId, idx) => ({
    tableId,
    serviceType: `Mesa ${idx + 1}`,
    isDefault: true,
  })
);

/** 10 years in milliseconds — keeps activated QR codes saved & active permanently until Admin revokes them. */
export const PERMANENT_QR_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export const DEFAULT_QR_SESSION_LIMITS = {
  maxOrdersPerSession: 8,
  maxItemsPerOrder: 15,
  cooldownSeconds: 20,
  /** 0 = Permanente (no expira al cerrar el POS). */
  ttlHours: 0,
} as const;

export function computeQrSessionExpiresAtMs(ttlHours: number | undefined, nowMs: number = Date.now()): number {
  const numeric = Number(ttlHours ?? DEFAULT_QR_SESSION_LIMITS.ttlHours);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return nowMs + PERMANENT_QR_TTL_MS;
  }
  const clampedHours = Math.min(24 * 365, Math.max(1, numeric));
  return nowMs + clampedHours * 60 * 60 * 1000;
}

export function isPermanentQrSession(expiresAtMs: number, nowMs: number = Date.now()): boolean {
  // Sessions with > 180 days remaining are treated as permanent/non-expiring
  return expiresAtMs - nowMs > 180 * 24 * 60 * 60 * 1000;
}

const DYNAMIC_TABLE_ID_REGEX = /^mesa-[a-z0-9][a-z0-9-]{0,26}$/;
const NUMERIC_TABLE_ID_REGEX = /^mesa-([1-9][0-9]{0,2})$/;
const TABLE_SERVICE_NAME_REGEX = /^[a-zA-Z0-9ÁÉÍÓÚÜÑáéíóúüñ .#-]{2,36}$/;

export function isValidTableId(value: string | null | undefined): value is TableId {
  return (
    typeof value === 'string' &&
    value.length >= 6 &&
    value.length <= 32 &&
    DYNAMIC_TABLE_ID_REGEX.test(value)
  );
}

export function isValidTableServiceName(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === TAKEOUT_SERVICE_TYPE || trimmed === DELIVERY_SERVICE_TYPE) return false;
  return TABLE_SERVICE_NAME_REGEX.test(trimmed);
}

export function isTableServiceType(serviceType: ServiceType | null | undefined): boolean {
  if (typeof serviceType !== 'string') return false;
  const trimmed = serviceType.trim();
  if (!trimmed) return false;
  return trimmed !== TAKEOUT_SERVICE_TYPE && trimmed !== DELIVERY_SERVICE_TYPE;
}

/**
 * Converts a human table name (e.g. "Mesa 19", "Terraza 1", "VIP Norte")
 * into a safe, deterministic Firestore document ID (`mesa-19`, `mesa-terraza-1`, `mesa-vip-norte`).
 */
export function buildTableIdFromName(rawName: string): TableId | null {
  const cleaned = sanitizeText(rawName, 36);
  if (!isValidTableServiceName(cleaned)) return null;

  const numericMatch = /^mesa\s*#?\s*0*([1-9][0-9]{0,2})$/i.exec(cleaned);
  if (numericMatch) {
    return `mesa-${numericMatch[1]}`;
  }

  const normalized = cleaned
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^mesa[\s#-]+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);

  if (!normalized) return null;
  const candidate = `mesa-${normalized}`;
  return isValidTableId(candidate) ? candidate : null;
}

export function formatTableNameFromId(tableId: string): ServiceType | null {
  if (!isValidTableId(tableId)) return null;
  const numMatch = NUMERIC_TABLE_ID_REGEX.exec(tableId);
  if (numMatch) {
    return `Mesa ${numMatch[1]}`;
  }
  const suffix = tableId.slice(5);
  const words = suffix
    .split('-')
    .filter(Boolean)
    .map((part) => (/^[0-9]+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)));
  return words.length > 0 ? words.join(' ').slice(0, 36) : null;
}

export function serviceTypeFromTableId(
  tableId: string | null | undefined,
  knownTables?: readonly { tableId: string; serviceType: string }[]
): ServiceType | null {
  if (!isValidTableId(tableId)) return null;
  if (knownTables) {
    const found = knownTables.find((t) => t.tableId === tableId);
    if (found && isValidTableServiceName(found.serviceType)) {
      return found.serviceType;
    }
  }
  return formatTableNameFromId(tableId);
}

export function tableIdFromServiceType(
  serviceType: ServiceType,
  knownTables?: readonly { tableId: string; serviceType: string }[]
): TableId | null {
  if (!isTableServiceType(serviceType)) return null;
  if (knownTables) {
    const lower = serviceType.trim().toLowerCase();
    const found = knownTables.find((t) => t.serviceType.trim().toLowerCase() === lower);
    if (found && isValidTableId(found.tableId)) {
      return found.tableId;
    }
  }
  return buildTableIdFromName(serviceType);
}

export function getNextDefaultTableNumber(
  existingTables: readonly { tableId: string; serviceType?: string }[]
): number {
  const usedNums = new Set<number>();
  for (let i = 1; i <= DEFAULT_TABLE_COUNT; i += 1) {
    usedNums.add(i);
  }
  for (const t of existingTables) {
    const match = NUMERIC_TABLE_ID_REGEX.exec(t.tableId);
    if (match) {
      usedNums.add(Number.parseInt(match[1], 10));
    }
  }
  let next = DEFAULT_TABLE_COUNT + 1;
  while (usedNums.has(next) && next < 999) {
    next += 1;
  }
  return next;
}

export function sortRestaurantTables(tables: readonly RestaurantTable[]): RestaurantTable[] {
  return [...tables].sort((a, b) => {
    const numA = NUMERIC_TABLE_ID_REGEX.exec(a.tableId);
    const numB = NUMERIC_TABLE_ID_REGEX.exec(b.tableId);
    if (numA && numB) {
      return Number.parseInt(numA[1], 10) - Number.parseInt(numB[1], 10);
    }
    if (numA) return -1;
    if (numB) return 1;
    return a.serviceType.localeCompare(b.serviceType, 'es-MX', { numeric: true });
  });
}

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

/**
 * Generates a high-entropy URL-safe session token (24 chars, >= 140 bits entropy)
 * that rotates whenever staff opens, refreshes, or closes a table.
 */
export function generateSessionToken(length: number = 24): string {
  const safeLen = Math.min(48, Math.max(16, Math.floor(length)));
  const bytes = randomBytes(safeLen);
  let out = '';
  for (let i = 0; i < safeLen; i++) {
    out += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  }
  return out;
}

/**
 * Generates a 4-digit numeric table PIN (0000-9999) shown by the waiter
 * or table tent to block remote fake orders even if a QR photo leaks.
 */
export function generateTablePin(): string {
  const bytes = randomBytes(2);
  const value = ((bytes[0] << 8) | bytes[1]) % 10000;
  return String(value).padStart(4, '0');
}

export function normalizeQrOrigin(raw: string, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback.replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fallback.replace(/\/+$/, '');
    }
    return parsed.origin;
  } catch {
    return fallback.replace(/\/+$/, '');
  }
}

export function buildTableQrUrl(
  origin: string,
  tableId: TableId,
  sessionToken: string,
  customLabel?: string
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const params = new URLSearchParams({
    mesa: tableId,
    token: sessionToken,
  });
  const defaultLabel = formatTableNameFromId(tableId);
  const cleanLabel = customLabel ? sanitizeText(customLabel, 36) : '';
  if (cleanLabel && cleanLabel !== defaultLabel) {
    params.set('nombre', cleanLabel);
  }
  return `${cleanOrigin}/?${params.toString()}`;
}

export function buildOrderTrackingUrl(
  origin: string,
  orderId: string,
  trackingToken: string,
  tableId?: TableId | null
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const params = new URLSearchParams({
    pedido: orderId,
    k: trackingToken,
  });
  if (tableId && isValidTableId(tableId)) {
    params.set('t', tableId);
  }
  return `${cleanOrigin}/?${params.toString()}`;
}

export interface ParsedQrParams {
  tableId: TableId;
  serviceType: ServiceType;
  token: string;
}

export function parseQrUrlParams(search: string): ParsedQrParams | null {
  const params = new URLSearchParams(search);
  const rawMesa = (params.get('mesa') || '').trim().toLowerCase();
  if (!isValidTableId(rawMesa)) return null;
  const rawName = sanitizeText(params.get('nombre') || '', 36);
  const serviceType = isValidTableServiceName(rawName)
    ? rawName
    : formatTableNameFromId(rawMesa) || 'Mesa 1';
  const rawToken = (params.get('token') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return {
    tableId: rawMesa,
    serviceType,
    token: rawToken,
  };
}

export interface ParsedOrderTrackingParams {
  orderId: string;
  trackingToken: string;
  tableId?: TableId;
}

export function parseOrderTrackingUrlParams(search: string): ParsedOrderTrackingParams | null {
  const params = new URLSearchParams(search);
  const rawOrderId = (params.get('pedido') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const rawToken = (params.get('k') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!rawOrderId || rawOrderId.length < 4 || !rawToken || rawToken.length < 12) {
    return null;
  }
  const rawTableId = (params.get('t') || '').trim().toLowerCase();
  return {
    orderId: rawOrderId,
    trackingToken: rawToken,
    ...(isValidTableId(rawTableId) ? { tableId: rawTableId } : {}),
  };
}

export interface QrSubmissionValidationInput {
  tableId: string;
  sessionToken: string;
  pin: string;
  dinerLabel: string;
  items: QrOrderRequestItem[];
  orderNotes: string;
}

export interface QrValidationResult {
  valid: boolean;
  error?: string;
}

export function validateQrSubmissionClient(input: QrSubmissionValidationInput): QrValidationResult {
  if (!isValidTableId(input.tableId)) {
    return { valid: false, error: 'El código QR no corresponde a una mesa válida.' };
  }
  if (!/^[a-zA-Z0-9_-]{16,64}$/.test(input.sessionToken)) {
    return {
      valid: false,
      error: 'El token dinámico de la mesa expiró o es inválido. Escanea de nuevo el QR en tu mesa.',
    };
  }
  if (!/^[0-9]{4}$/.test(input.pin.trim())) {
    return { valid: false, error: 'Ingresa el PIN de 4 dígitos que te proporcionó tu mesero.' };
  }
  const cleanDiner = sanitizeText(input.dinerLabel, Math.min(60, MAX_DISPLAY_NAME_LENGTH));
  if (cleanDiner.length < 2) {
    return { valid: false, error: 'Escribe tu nombre (mínimo 2 caracteres) para separar tu cuenta.' };
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { valid: false, error: 'Agrega al menos un platillo antes de enviar tu pedido.' };
  }
  if (input.items.length > 30) {
    return { valid: false, error: 'Máximo 30 líneas de platillos por pedido QR.' };
  }
  for (const item of input.items) {
    if (!item.dishId || item.dishId.length > 64) {
      return { valid: false, error: 'Uno de los platillos seleccionados no es válido.' };
    }
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 20) {
      return { valid: false, error: 'La cantidad por platillo debe estar entre 1 y 20.' };
    }
    if (item.notes.length > MAX_LINE_NOTES_LENGTH) {
      return { valid: false, error: 'Una nota de platillo excede el máximo de caracteres.' };
    }
  }
  if (input.orderNotes.length > MAX_ORDER_NOTES_LENGTH) {
    return { valid: false, error: 'La nota general del pedido excede el límite permitido.' };
  }
  return { valid: true };
}

export interface QrAntiAbuseCheckInput {
  session: TableSession | null;
  token: string;
  pin: string;
  itemsCount: number;
  nowMs: number;
}

export interface QrAntiAbuseResult {
  allowed: boolean;
  reason?: string;
  retryAfterSeconds?: number;
}

/**
 * Pure mirror of the server-side anti-abuse checks enforced in firestore.rules
 * and Cloud Functions v2 (active session, token, PIN, TTL, max orders, max items, cooldown).
 */
export function evaluateQrAntiAbuseGuards(input: QrAntiAbuseCheckInput): QrAntiAbuseResult {
  const { session, token, pin, itemsCount, nowMs } = input;
  if (!session || !session.active) {
    return { allowed: false, reason: 'La mesa no tiene una sesión QR activa en este momento.' };
  }
  if (session.expiresAtMs <= nowMs) {
    return { allowed: false, reason: 'La sesión QR de esta mesa expiró. Pide al mesero renovarla.' };
  }
  if (session.sessionToken !== token) {
    return { allowed: false, reason: 'Token dinámico QR inválido o rotado por el restaurante.' };
  }
  if (session.pin !== pin.trim()) {
    return { allowed: false, reason: 'PIN de mesa incorrecto. Solicita el PIN actual a tu mesero.' };
  }
  if (session.ordersCount >= session.maxOrdersPerSession) {
    return {
      allowed: false,
      reason: `Se alcanzó el límite anti-abuso de ${session.maxOrdersPerSession} rondas QR para esta mesa.`,
    };
  }
  if (itemsCount < 1 || itemsCount > session.maxItemsPerOrder) {
    return {
      allowed: false,
      reason: `Cada pedido QR permite máximo ${session.maxItemsPerOrder} platillos.`,
    };
  }
  const cooldownMs = session.cooldownSeconds * 1000;
  const elapsedMs = nowMs - session.lastOrderAtMs;
  if (session.lastOrderAtMs > 0 && elapsedMs < cooldownMs) {
    const remainingSec = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
    return {
      allowed: false,
      reason: `Espera ${remainingSec} segundos antes de enviar otra ronda desde esta mesa.`,
      retryAfterSeconds: remainingSec,
    };
  }
  return { allowed: true };
}

export interface ResolvedQrItemsResult {
  valid: boolean;
  items: OrderLineItem[];
  subtotal: number;
  error?: string;
}

/**
 * Zero-trust authoritative price resolver: ignores any client-submitted price
 * and reconstructs every OrderLineItem exclusively from the live menu catalog.
 */
export function resolveAuthoritativeQrItems(params: {
  requestedItems: QrOrderRequestItem[];
  catalog: MenuItem[];
  dinerId: string;
  sharedDinerId: string;
  nowMs?: number;
  addedBatch?: number;
}): ResolvedQrItemsResult {
  const {
    requestedItems,
    catalog,
    dinerId,
    sharedDinerId,
    nowMs = Date.now(),
    addedBatch,
  } = params;
  const catalogById = new Map(catalog.map((dish) => [dish.id, dish]));
  const resolved: OrderLineItem[] = [];
  let subtotal = 0;

  for (let i = 0; i < requestedItems.length; i++) {
    const req = requestedItems[i];
    const dish = catalogById.get(req.dishId);
    if (!dish) {
      return {
        valid: false,
        items: [],
        subtotal: 0,
        error: `El platillo "${req.dishId}" ya no existe en el menú oficial.`,
      };
    }
    if (!dish.available) {
      return {
        valid: false,
        items: [],
        subtotal: 0,
        error: `"${dish.name}" está marcado como Agotado (86) en cocina.`,
      };
    }
    const safeQty = Math.min(20, Math.max(1, Math.floor(req.qty)));
    const safePrice = roundMoney(dish.price);
    const safeNotes = sanitizeText(req.notes || '', MAX_LINE_NOTES_LENGTH);
    const linePrefix = addedBatch && addedBatch > 0 ? `add-b${addedBatch}-${nowMs}` : `qr-${nowMs}`;
    const lineItem: OrderLineItem = {
      lineId: `${linePrefix}-${i + 1}`,
      dishId: dish.id,
      name: dish.name,
      categoryId: dish.categoryId,
      station: dish.station,
      unitPrice: safePrice,
      qty: safeQty,
      dinerId: req.isShared ? sharedDinerId : dinerId,
      notes: safeNotes,
    };
    if (addedBatch && addedBatch > 0) {
      lineItem.addedBatch = addedBatch;
    }
    resolved.push(lineItem);
    subtotal = roundMoney(subtotal + safePrice * safeQty);
  }

  if (resolved.length === 0 || subtotal < 1) {
    return {
      valid: false,
      items: [],
      subtotal: 0,
      error: 'El pedido QR no contiene platillos válidos.',
    };
  }

  return { valid: true, items: resolved, subtotal };
}
