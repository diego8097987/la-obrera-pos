import crypto from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import {
  FieldValue,
  getFirestore,
  type DocumentReference,
  type QueryDocumentSnapshot,
  type Transaction,
} from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';

const app = initializeApp();
const FIRESTORE_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-82795e6f-57ac-476c-9b69-aea045949825';
const db = getFirestore(app, FIRESTORE_DATABASE_ID);

const BOOTSTRAP_ADMIN_EMAIL = 'd.olivares.imilenio@gmail.com';
const DYNAMIC_TABLE_ID_REGEX = /^mesa-[a-z0-9][a-z0-9-]{0,26}$/;
const NUMERIC_TABLE_ID_REGEX = /^mesa-([1-9][0-9]{0,2})$/;
const TABLE_SERVICE_NAME_REGEX = /^[a-zA-Z0-9ÁÉÍÓÚÜÑáéíóúüñ .#-]{2,36}$/;

interface IncomingQrItem {
  dishId: string;
  qty: number;
  notes?: string;
  isShared?: boolean;
}

interface CatalogDish {
  id: string;
  categoryId: string;
  name: string;
  price: number;
  available: boolean;
  station: 'parrilla' | 'cocina' | 'barra';
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function isValidTableId(tableId: string): boolean {
  return tableId.length >= 6 && tableId.length <= 32 && DYNAMIC_TABLE_ID_REGEX.test(tableId);
}

function isValidTableServiceName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === 'Para Llevar' || trimmed === 'Servicio a Domicilio') return false;
  return TABLE_SERVICE_NAME_REGEX.test(trimmed);
}

function formatTableNameFromId(tableId: string): string | null {
  if (!isValidTableId(tableId)) return null;
  const numMatch = NUMERIC_TABLE_ID_REGEX.exec(tableId);
  if (numMatch) return `Mesa ${numMatch[1]}`;
  const suffix = tableId.slice(5);
  const words = suffix
    .split('-')
    .filter(Boolean)
    .map((part) => (/^[0-9]+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)));
  return words.length > 0 ? words.join(' ').slice(0, 36) : null;
}

function tableIdFromServiceType(serviceType: string): string | null {
  const cleaned = sanitizeText(serviceType, 36);
  if (!cleaned || cleaned === 'Para Llevar' || cleaned === 'Servicio a Domicilio') return null;
  const numericMatch = /^mesa\s*#?\s*0*([1-9][0-9]{0,2})$/i.exec(cleaned);
  if (numericMatch) return `mesa-${numericMatch[1]}`;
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

function generateCryptoToken(length: number = 24): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function generateCryptoPin(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function getLocalDateKey(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}

function generateFolio(): string {
  return `OBR-${crypto.randomInt(100000, 999999)}`;
}

function formatTicketNumber(ticketNumber: number | undefined): string {
  if (!ticketNumber || !Number.isInteger(ticketNumber) || ticketNumber < 1) return '';
  return `#${String(ticketNumber).padStart(2, '0')}`;
}

/**
 * Picks a unique random shift ticket number (1..99, expanding to 100..999 if needed)
 * anchored to the current cash_register/current ticketCycle/ticketResetAtMs (resets on every Cash Cut).
 */
async function allocateRandomShiftTicketNumber(): Promise<{
  ticketNumber: number;
  ticketCycle: number;
}> {
  const regSnap = await db.doc('cash_register/current').get();
  const regData = regSnap.exists ? regSnap.data() : undefined;
  const ticketCycle =
    typeof regData?.ticketCycle === 'number' && regData.ticketCycle >= 1
      ? Math.floor(regData.ticketCycle)
      : 1;
  const closedAtMs =
    regData?.closedAt && typeof regData.closedAt.toMillis === 'function'
      ? regData.closedAt.toMillis()
      : 0;
  const resetAtMs = Math.max(Number(regData?.ticketResetAtMs || 0), closedAtMs);

  const recentSnap = await db.collection('orders').orderBy('createdAt', 'desc').limit(120).get();
  const used = new Set<number>();
  for (const docSnap of recentSnap.docs) {
    const d = docSnap.data();
    const num = Number(d.ticketNumber || 0);
    if (!Number.isInteger(num) || num < 1) continue;
    const ordCycle = Number(d.ticketCycle || 0);
    const createdMs =
      d.createdAt && typeof d.createdAt.toMillis === 'function' ? d.createdAt.toMillis() : 0;
    if ((ordCycle > 0 && ordCycle === ticketCycle) || (ordCycle === 0 && createdMs >= resetAtMs)) {
      used.add(num);
    }
  }

  const pickRange = (min: number, max: number): number | null => {
    const avail: number[] = [];
    for (let n = min; n <= max; n += 1) {
      if (!used.has(n)) avail.push(n);
    }
    if (avail.length === 0) return null;
    return avail[crypto.randomInt(0, avail.length)];
  };

  const ticketNumber =
    pickRange(1, 99) ?? pickRange(100, 999) ?? pickRange(1000, 9999) ?? crypto.randomInt(1, 100);
  return { ticketNumber, ticketCycle };
}

async function assertStaffRole(
  uid: string | undefined,
  email: string | undefined,
  emailVerified: boolean | undefined,
  allowedRoles: readonly string[]
): Promise<{ uid: string; role: string; displayName: string }> {
  if (!uid || !emailVerified) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión con un correo verificado.');
  }
  if ((email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL && allowedRoles.includes('admin')) {
    return { uid, role: 'admin', displayName: 'Administrador' };
  }
  const snap = await db.doc(`staff/${uid}`).get();
  if (!snap.exists) {
    throw new HttpsError('permission-denied', 'Perfil de personal no encontrado.');
  }
  const data = snap.data()!;
  if (!data.active || !allowedRoles.includes(String(data.role))) {
    throw new HttpsError('permission-denied', 'Tu perfil no tiene permisos para esta operación.');
  }
  return {
    uid,
    role: String(data.role),
    displayName: sanitizeText(data.displayName, 80) || 'Personal',
  };
}

/**
 * Resolves authoritative dish prices and availability from 1-doc /public_menu/catalog
 * (falling back to /menu_items/{dishId}), completely ignoring client-supplied prices.
 */
async function resolveAuthoritativeCatalogItems(
  tx: Transaction,
  rawItems: IncomingQrItem[],
  dinerId: string
): Promise<{ items: Record<string, unknown>[]; subtotal: number }> {
  const catalogSnap = await tx.get(db.doc('public_menu/catalog'));
  const catalogMap = new Map<string, CatalogDish>();

  if (catalogSnap.exists) {
    const list = catalogSnap.data()?.items;
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (entry && typeof entry.id === 'string') {
          catalogMap.set(entry.id, {
            id: entry.id,
            categoryId: String(entry.categoryId || 'individual'),
            name: sanitizeText(entry.name, 80) || 'Platillo',
            price: roundMoney(Number(entry.price || 0)),
            available: Boolean(entry.available),
            station:
              entry.station === 'cocina' || entry.station === 'barra' ? entry.station : 'parrilla',
          });
        }
      }
    }
  }

  const now = Date.now();
  const resolved: Record<string, unknown>[] = [];
  let subtotal = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const reqItem = rawItems[i];
    const dishId = sanitizeText(reqItem.dishId, 64);
    const qty = Math.floor(Number(reqItem.qty));
    if (!dishId || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new HttpsError('invalid-argument', 'Platillo o cantidad inválida en el pedido QR.');
    }

    let dish = catalogMap.get(dishId);
    if (!dish) {
      const itemSnap = await tx.get(db.doc(`menu_items/${dishId}`));
      if (itemSnap.exists) {
        const d = itemSnap.data()!;
        dish = {
          id: itemSnap.id,
          categoryId: String(d.categoryId || 'individual'),
          name: sanitizeText(d.name, 80) || 'Platillo',
          price: roundMoney(Number(d.price || 0)),
          available: Boolean(d.available),
          station: d.station === 'cocina' || d.station === 'barra' ? d.station : 'parrilla',
        };
      }
    }

    if (!dish || dish.price < 1) {
      throw new HttpsError('failed-precondition', `Platillo no disponible en catálogo: ${dishId}`);
    }
    if (!dish.available) {
      throw new HttpsError('failed-precondition', `"${dish.name}" está agotado (86) en cocina.`);
    }

    resolved.push({
      lineId: `qr-${now}-${i + 1}`,
      dishId: dish.id,
      name: dish.name,
      categoryId: dish.categoryId,
      station: dish.station,
      unitPrice: dish.price,
      qty,
      dinerId: reqItem.isShared ? 'shared-center' : dinerId,
      notes: sanitizeText(reqItem.notes, 120),
    });
    subtotal = roundMoney(subtotal + dish.price * qty);
  }

  if (resolved.length === 0 || subtotal < 1) {
    throw new HttpsError('invalid-argument', 'Agrega al menos un platillo válido.');
  }

  return { items: resolved, subtotal };
}

/**
 * 1. Admin / Waiter activates, creates, or rotates ANY Table QR Session (dynamic token + 4-digit PIN).
 */
export const createOrRotateTableSession = onCall({ region: 'us-central1' }, async (request) => {
  const actor = await assertStaffRole(
    request.auth?.uid,
    request.auth?.token.email,
    request.auth?.token.email_verified,
    ['admin', 'mesero']
  );

  const tableId = sanitizeText(request.data?.tableId, 32).toLowerCase();
  const requestedServiceType = sanitizeText(request.data?.serviceType, 36);
  const serviceType = isValidTableServiceName(requestedServiceType)
    ? requestedServiceType
    : formatTableNameFromId(tableId);

  if (!isValidTableId(tableId) || !serviceType) {
    throw new HttpsError('invalid-argument', 'Identificador o nombre de mesa inválido.');
  }

  const maxOrdersPerSession = Math.min(25, Math.max(1, Number(request.data?.maxOrdersPerSession ?? 8)));
  const maxItemsPerOrder = Math.min(30, Math.max(1, Number(request.data?.maxItemsPerOrder ?? 15)));
  const cooldownSeconds = Math.min(600, Math.max(0, Number(request.data?.cooldownSeconds ?? 20)));
  const ttlHours = Math.min(12, Math.max(1, Number(request.data?.ttlHours ?? 4)));
  const expiresAtMs = Date.now() + ttlHours * 60 * 60 * 1000;
  const sessionToken = generateCryptoToken(24);
  const pin = generateCryptoPin();

  const batch = db.batch();
  batch.set(db.doc(`table_sessions/${tableId}`), {
    tableId,
    serviceType,
    active: true,
    sessionToken,
    pin,
    maxOrdersPerSession,
    ordersCount: 0,
    maxItemsPerOrder,
    cooldownSeconds,
    lastOrderAtMs: 0,
    expiresAtMs,
    openedByUid: actor.uid,
    openedByName: actor.displayName,
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`table_qr_status/${tableId}`), {
    tableId,
    serviceType,
    active: true,
    orderStatus: 'idle',
    subtotal: 0,
    expiresAtMs,
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`audit_logs/aud-${Date.now()}-${generateCryptoToken(6)}`), {
    action: 'QR_SESSION_UPDATED',
    actorUid: actor.uid,
    actorRole: actor.role,
    targetId: tableId,
    summary: `Sesión QR activada/rotada en ${serviceType} (máx ${maxOrdersPerSession} rondas)`,
    createdAt: FieldValue.serverTimestamp(),
  });

  await batch.commit();
  return { tableId, serviceType, sessionToken, pin, expiresAtMs };
});

/**
 * 2. Zero-Trust QR Order Submission (HTTPS Callable):
 * Validates token + PIN + TTL + maxOrders + maxItems + cooldown + authoritative catalog prices,
 * assigns a unique random shift Ficha, and dispatches to KDS (/orders).
 */
export const submitQrOrder = onCall({ region: 'us-central1' }, async (request) => {
  const tableId = sanitizeText(request.data?.tableId, 32).toLowerCase();
  const sessionToken = sanitizeText(request.data?.sessionToken, 64);
  const pin = sanitizeText(request.data?.pin, 4);
  const dinerLabel = sanitizeText(request.data?.dinerLabel, 60);
  const splitSharedEqually = Boolean(request.data?.splitSharedEqually ?? true);
  const orderNotes = sanitizeText(request.data?.orderNotes, 240);
  const rawItems = Array.isArray(request.data?.items) ? (request.data.items as IncomingQrItem[]) : [];

  if (!isValidTableId(tableId)) {
    throw new HttpsError('invalid-argument', 'Mesa QR inválida.');
  }
  if (!/^[a-zA-Z0-9_-]{16,64}$/.test(sessionToken) || !/^[0-9]{4}$/.test(pin)) {
    throw new HttpsError('permission-denied', 'Token dinámico o PIN de 4 dígitos inválido.');
  }
  if (dinerLabel.length < 2 || rawItems.length < 1 || rawItems.length > 30) {
    throw new HttpsError('invalid-argument', 'Verifica tu nombre y la lista de platillos.');
  }

  const now = Date.now();
  const sessionRef = db.doc(`table_sessions/${tableId}`);
  const statusRef = db.doc(`table_qr_status/${tableId}`);
  const orderId = `ord-${now}-${generateCryptoToken(6)}`;
  const folio = generateFolio();
  const trackingToken = generateCryptoToken(20);
  const dinerId = `qr-${now.toString(36)}`;
  const { ticketNumber, ticketCycle } = await allocateRandomShiftTicketNumber();

  const result = await db.runTransaction(async (tx) => {
    const sessionSnap = await tx.get(sessionRef);
    if (!sessionSnap.exists) {
      throw new HttpsError('permission-denied', 'La mesa no tiene sesión QR activa.');
    }
    const sess = sessionSnap.data()!;
    const serviceType =
      sanitizeText(sess.serviceType, 36) || formatTableNameFromId(tableId) || 'Mesa 1';

    if (!sess.active || Number(sess.expiresAtMs || 0) <= now) {
      throw new HttpsError('permission-denied', 'La sesión QR expiró o fue cerrada.');
    }
    if (sess.sessionToken !== sessionToken || sess.pin !== pin) {
      throw new HttpsError('permission-denied', 'Token QR o PIN de 4 dígitos incorrecto.');
    }
    const ordersCount = Number(sess.ordersCount || 0);
    const maxOrders = Number(sess.maxOrdersPerSession || 8);
    if (ordersCount >= maxOrders) {
      throw new HttpsError('resource-exhausted', `Límite de ${maxOrders} rondas QR alcanzado.`);
    }
    const maxItems = Number(sess.maxItemsPerOrder || 15);
    if (rawItems.length > maxItems) {
      throw new HttpsError('invalid-argument', `Máximo ${maxItems} platillos por pedido QR.`);
    }
    const lastOrderAtMs = Number(sess.lastOrderAtMs || 0);
    const cooldownMs = Number(sess.cooldownSeconds || 20) * 1000;
    if (lastOrderAtMs > 0 && now - lastOrderAtMs < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (now - lastOrderAtMs)) / 1000);
      throw new HttpsError(
        'resource-exhausted',
        `Espera ${waitSec} segundos antes de enviar otro pedido desde esta mesa.`
      );
    }

    const { items, subtotal } = await resolveAuthoritativeCatalogItems(tx, rawItems, dinerId);
    const itemsCount = items.reduce((sum, it) => sum + Number(it.qty || 0), 0);

    const diners = [
      { id: dinerId, label: dinerLabel, isShared: false },
      { id: 'shared-center', label: 'Al Centro / Compartido', isShared: true },
    ];

    tx.set(db.doc(`orders/${orderId}`), {
      folio,
      ticketNumber,
      ticketCycle,
      trackingToken,
      serviceType,
      status: 'pending',
      dateKey: getLocalDateKey(),
      waiterUid: String(sess.openedByUid || 'qr-system'),
      waiterName: sanitizeText(sess.openedByName, 80) || 'Mesa QR',
      diners,
      items,
      splitSharedEqually,
      subtotal,
      tip: 0,
      total: subtotal,
      paymentMethod: 'none',
      amountReceived: 0,
      changeGiven: 0,
      hasDeliveryInfo: false,
      orderNotes,
      orderSource: 'qr',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.update(sessionRef, {
      ordersCount: ordersCount + 1,
      lastOrderAtMs: now,
      activeOrderId: orderId,
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.set(statusRef, {
      tableId,
      serviceType,
      active: true,
      activeOrderId: orderId,
      folio,
      ticketNumber,
      orderStatus: 'pending',
      subtotal,
      expiresAtMs: Number(sess.expiresAtMs),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.set(db.doc(`order_tracking/${orderId}`), {
      orderId,
      trackingToken,
      folio,
      ticketNumber,
      serviceType,
      orderStatus: 'pending',
      itemsCount: Math.max(1, itemsCount),
      subtotal,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { orderId, folio, ticketNumber, subtotal };
  });

  return result;
});

/**
 * 3. Firestore Trigger: Automatically promotes queued /qr_order_requests/{requestId}
 * into official KDS /orders/{orderId} using authoritative catalog pricing + random shift Ficha.
 */
export const onQrOrderRequestCreated = onDocumentCreated(
  {
    document: 'qr_order_requests/{requestId}',
    database: FIRESTORE_DATABASE_ID,
    region: 'us-central1',
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const req = snap.data();
    if (req.status !== 'queued') return;

    const tableId = sanitizeText(req.tableId, 32).toLowerCase();
    if (!isValidTableId(tableId)) {
      await snap.ref.update({
        status: 'rejected',
        rejectReason: 'Mesa QR inválida.',
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    const now = Date.now();
    const orderId = `ord-${now}-${generateCryptoToken(6)}`;
    const folio = generateFolio();
    const trackingToken = generateCryptoToken(20);
    const dinerId = `qr-${now.toString(36)}`;
    const sessionRef = db.doc(`table_sessions/${tableId}`);
    const statusRef = db.doc(`table_qr_status/${tableId}`);
    const { ticketNumber, ticketCycle } = await allocateRandomShiftTicketNumber();

    try {
      await db.runTransaction(async (tx) => {
        const freshReq = await tx.get(snap.ref);
        if (!freshReq.exists || freshReq.data()?.status !== 'queued') return;

        const sessionSnap = await tx.get(sessionRef);
        if (!sessionSnap.exists) {
          throw new Error('Sesión QR inexistente.');
        }
        const sess = sessionSnap.data()!;
        const serviceType =
          sanitizeText(sess.serviceType, 36) || formatTableNameFromId(tableId) || 'Mesa 1';

        if (
          !sess.active ||
          Number(sess.expiresAtMs || 0) <= now ||
          sess.sessionToken !== req.sessionToken ||
          sess.pin !== req.pin
        ) {
          throw new Error('Token QR o PIN inválido/expirado.');
        }
        if (Number(sess.ordersCount || 0) >= Number(sess.maxOrdersPerSession || 8)) {
          throw new Error('Límite máximo de rondas alcanzado.');
        }

        const rawItems = Array.isArray(req.items) ? (req.items as IncomingQrItem[]) : [];
        const { items, subtotal } = await resolveAuthoritativeCatalogItems(tx, rawItems, dinerId);
        const itemsCount = items.reduce((sum, it) => sum + Number(it.qty || 0), 0);

        tx.set(db.doc(`orders/${orderId}`), {
          folio,
          ticketNumber,
          ticketCycle,
          trackingToken,
          serviceType,
          status: 'pending',
          dateKey: getLocalDateKey(),
          waiterUid: String(sess.openedByUid || 'qr-system'),
          waiterName: sanitizeText(sess.openedByName, 80) || 'Mesa QR',
          diners: [
            { id: dinerId, label: sanitizeText(req.dinerLabel, 60) || 'Cliente QR', isShared: false },
            { id: 'shared-center', label: 'Al Centro / Compartido', isShared: true },
          ],
          items,
          splitSharedEqually: Boolean(req.splitSharedEqually),
          subtotal,
          tip: 0,
          total: subtotal,
          paymentMethod: 'none',
          amountReceived: 0,
          changeGiven: 0,
          hasDeliveryInfo: false,
          orderNotes: sanitizeText(req.orderNotes, 240),
          orderSource: 'qr',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.update(sessionRef, {
          ordersCount: Number(sess.ordersCount || 0) + 1,
          lastOrderAtMs: now,
          activeOrderId: orderId,
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.set(statusRef, {
          tableId,
          serviceType,
          active: true,
          activeOrderId: orderId,
          folio,
          ticketNumber,
          orderStatus: 'pending',
          subtotal,
          expiresAtMs: Number(sess.expiresAtMs),
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.set(db.doc(`order_tracking/${orderId}`), {
          orderId,
          trackingToken,
          folio,
          ticketNumber,
          serviceType,
          orderStatus: 'pending',
          itemsCount: Math.max(1, itemsCount),
          subtotal,
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.update(snap.ref, {
          status: 'accepted',
          processedOrderId: orderId,
          processedByUid: 'cloud-function',
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (err) {
      await snap.ref.update({
        status: 'rejected',
        rejectReason: sanitizeText(err instanceof Error ? err.message : 'Validación rechazada', 160),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  }
);

/**
 * Sends Web Push (FCM) notifications to subscribed customers when their order becomes READY
 * so they are notified automatically EVEN IF THEY ALREADY CLOSED THE BROWSER PAGE.
 */
async function dispatchOrderReadyPushNotifications(params: {
  orderId: string;
  folio: string;
  serviceType: string;
  ticketNumber?: number;
  tableId: string | null;
  trackingToken?: string;
}): Promise<void> {
  const { orderId, folio, serviceType, ticketNumber, tableId, trackingToken } = params;
  const subDocs: QueryDocumentSnapshot[] = [];

  // Single-field queries avoid requiring manual composite indexes in Firestore
  const orderSubsSnap = await db
    .collection('order_notifications')
    .where('orderId', '==', orderId)
    .limit(50)
    .get();
  subDocs.push(...orderSubsSnap.docs);

  if (tableId) {
    const tableSubsSnap = await db
      .collection('order_notifications')
      .where('tableId', '==', tableId)
      .limit(50)
      .get();
    subDocs.push(...tableSubsSnap.docs);
  }

  if (subDocs.length === 0) return;

  const tokenToRefs = new Map<string, DocumentReference[]>();
  for (const d of subDocs) {
    const data = d.data();
    if (data.active !== true) continue;
    const token = String(data.fcmToken || '').trim();
    if (token.length < 20) continue;
    const refs = tokenToRefs.get(token) || [];
    refs.push(d.ref);
    tokenToRefs.set(token, refs);
  }

  const tokens = Array.from(tokenToRefs.keys());
  if (tokens.length === 0) return;

  const ficha = formatTicketNumber(ticketNumber);
  const title = ficha
    ? `¡Tu pedido Ficha ${ficha} está listo!`
    : `¡Tu pedido ${folio} está listo!`;
  const body =
    serviceType === 'Servicio a Domicilio'
      ? `Tu pedido a domicilio${ficha ? ` (${ficha})` : ''} ya salió de cocina y está listo para envío.`
      : serviceType === 'Para Llevar'
        ? `Tu pedido para llevar${ficha ? ` (${ficha})` : ''} ya está listo para recoger.`
        : `Tu pedido${ficha ? ` (${ficha})` : ''} ya salió de cocina y va hacia ${serviceType}.`;

  const clickPath = trackingToken ? `/?pedido=${orderId}&k=${trackingToken}` : '/';

  const response = await getMessaging(app).sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: {
      orderId,
      folio,
      serviceType,
      ticketNumber: ticketNumber ? String(ticketNumber) : '',
      url: clickPath,
      tag: `la-obrera-ready-${orderId}`,
    },
    webpush: {
      headers: {
        TTL: '3600',
        Urgency: 'high',
      },
      notification: {
        title,
        body,
        icon: '/icon.png',
        badge: '/icon.png',
        tag: `la-obrera-ready-${orderId}`,
        requireInteraction: true,
      },
      fcmOptions: {
        link: clickPath,
      },
    },
  });

  // Automatically deactivate expired / unregistered tokens
  const staleBatch = db.batch();
  let staleCount = 0;
  response.responses.forEach((res, idx) => {
    if (!res.success) {
      const code = res.error?.code || '';
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        const refs = tokenToRefs.get(tokens[idx]) || [];
        for (const ref of refs) {
          staleBatch.update(ref, { active: false, updatedAt: FieldValue.serverTimestamp() });
          staleCount += 1;
        }
      }
    }
  });
  if (staleCount > 0) {
    await staleBatch.commit();
  }
}

/**
 * 4. Real-Time KDS / POS -> Customer Status Sync & Closed-Page Push Notification Trigger:
 * - Keeps /table_qr_status/{tableId} synced for ANY table (default or dynamic).
 * - Keeps /order_tracking/{orderId} synced for Delivery, Takeout, and Table orders.
 * - Automatically sends Web Push notifications when order transitions to READY (even when page is closed).
 */
export const onOrderWriteSyncTableStatus = onDocumentWritten(
  {
    document: 'orders/{orderId}',
    database: FIRESTORE_DATABASE_ID,
    region: 'us-central1',
  },
  async (event) => {
    const after = event.data?.after;
    if (!after || !after.exists) return;
    const beforeData = event.data?.before?.exists ? event.data.before.data() : undefined;
    const order = after.data()!;
    const serviceType = String(order.serviceType || '');
    const tableId = tableIdFromServiceType(serviceType);
    const ticketNumber =
      typeof order.ticketNumber === 'number' && Number.isInteger(order.ticketNumber)
        ? order.ticketNumber
        : undefined;
    const trackingToken = typeof order.trackingToken === 'string' ? order.trackingToken : undefined;
    const items = Array.isArray(order.items) ? order.items : [];
    const itemsCount = Math.max(
      1,
      items.reduce((sum: number, i: { qty?: number }) => sum + Number(i?.qty || 0), 0)
    );

    const batch = db.batch();
    let hasWrites = false;

    if (trackingToken && trackingToken.length >= 12) {
      const trackingDoc: Record<string, unknown> = {
        orderId: after.id,
        trackingToken,
        folio: String(order.folio || ''),
        serviceType,
        orderStatus: String(order.status || 'pending'),
        itemsCount,
        subtotal: roundMoney(Number(order.subtotal || 0)),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (ticketNumber) trackingDoc.ticketNumber = ticketNumber;
      batch.set(db.doc(`order_tracking/${after.id}`), trackingDoc);
      hasWrites = true;
    }

    if (tableId) {
      const sessionRef = db.doc(`table_sessions/${tableId}`);
      const sessionSnap = await sessionRef.get();
      if (sessionSnap.exists) {
        const sess = sessionSnap.data()!;
        const isPaid = order.status === 'paid';
        const statusDoc: Record<string, unknown> = {
          tableId,
          serviceType: String(sess.serviceType || serviceType),
          active: isPaid ? false : Boolean(sess.active),
          activeOrderId: after.id,
          folio: String(order.folio || ''),
          orderStatus: String(order.status || 'pending'),
          subtotal: roundMoney(Number(order.subtotal || 0)),
          expiresAtMs: isPaid ? Date.now() : Number(sess.expiresAtMs || 0),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (ticketNumber) statusDoc.ticketNumber = ticketNumber;
        batch.set(db.doc(`table_qr_status/${tableId}`), statusDoc);
        hasWrites = true;

        if (isPaid && sess.active) {
          batch.update(sessionRef, {
            active: false,
            sessionToken: generateCryptoToken(24),
            pin: generateCryptoPin(),
            expiresAtMs: Date.now(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    }

    if (hasWrites) {
      await batch.commit();
    }

    // Automatically push-notify customer when Kitchen marks order READY (table, delivery, or takeout)
    const beforeStatus = beforeData ? String(beforeData.status || '') : '';
    const afterStatus = String(order.status || '');
    if (afterStatus === 'ready' && beforeStatus !== 'ready') {
      await dispatchOrderReadyPushNotifications({
        orderId: after.id,
        folio: String(order.folio || ''),
        serviceType,
        ticketNumber,
        tableId,
        trackingToken,
      });
    }
  }
);

/**
 * 5. Atomic Server-Side Payment Recording (Cashier Only):
 * Verifies open cash register, recalculates total/change, and writes immutable audit log.
 */
export const processOrderPaymentFn = onCall({ region: 'us-central1' }, async (request) => {
  const actor = await assertStaffRole(
    request.auth?.uid,
    request.auth?.token.email,
    request.auth?.token.email_verified,
    ['cajero']
  );

  const orderId = sanitizeText(request.data?.orderId, 128);
  const paymentMethod = sanitizeText(request.data?.paymentMethod, 20);
  const tip = roundMoney(Number(request.data?.tip ?? 0));
  const amountReceivedInput = roundMoney(Number(request.data?.amountReceived ?? 0));

  if (!orderId || !['efectivo', 'tarjeta', 'transferencia'].includes(paymentMethod)) {
    throw new HttpsError('invalid-argument', 'Orden o método de pago inválido.');
  }
  if (!Number.isFinite(tip) || tip < 0 || tip > 50000) {
    throw new HttpsError('invalid-argument', 'Propina fuera de rango permitido.');
  }

  return db.runTransaction(async (tx) => {
    const regSnap = await tx.get(db.doc('cash_register/current'));
    if (!regSnap.exists || regSnap.data()?.isOpen !== true) {
      throw new HttpsError('failed-precondition', 'La caja está cerrada por Administración.');
    }

    const orderRef = db.doc(`orders/${orderId}`);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new HttpsError('not-found', 'Orden no encontrada.');
    }
    const order = orderSnap.data()!;
    if (order.status !== 'ready' && order.status !== 'served') {
      throw new HttpsError('failed-precondition', 'La orden aún no está lista para cobro.');
    }

    const subtotal = roundMoney(Number(order.subtotal || 0));
    const total = roundMoney(subtotal + tip);
    const amountReceived = paymentMethod === 'efectivo' ? amountReceivedInput : total;
    if (amountReceived < total) {
      throw new HttpsError('invalid-argument', 'El monto recibido es menor al total a cobrar.');
    }
    const changeGiven = roundMoney(amountReceived - total);

    tx.update(orderRef, {
      status: 'paid',
      paymentMethod,
      tip,
      total,
      amountReceived,
      changeGiven,
      cashierUid: actor.uid,
      paidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.set(db.doc(`audit_logs/aud-${Date.now()}-${generateCryptoToken(6)}`), {
      action: 'ORDER_PAID',
      actorUid: actor.uid,
      actorRole: 'cajero',
      targetId: orderId,
      summary: `Cobro ${order.folio} por $${total.toFixed(2)} vía ${paymentMethod}`,
      createdAt: FieldValue.serverTimestamp(),
    });

    return { orderId, total, changeGiven };
  });
});

/**
 * 6. Scheduled Anti-Abuse Cleanup (every 30 minutes):
 * Revokes and rotates expired QR table sessions across all dynamic tables.
 */
export const cleanupExpiredTableSessions = onSchedule(
  { schedule: 'every 30 minutes', region: 'us-central1' },
  async () => {
    const now = Date.now();
    const activeSnap = await db
      .collection('table_sessions')
      .where('active', '==', true)
      .limit(100)
      .get();

    const expiredDocs = activeSnap.docs.filter(
      (docSnap) => Number(docSnap.data().expiresAtMs || 0) <= now
    );
    if (expiredDocs.length === 0) return;

    const batch = db.batch();
    for (const docSnap of expiredDocs) {
      const tableId = docSnap.id;
      const serviceType =
        String(docSnap.data().serviceType || formatTableNameFromId(tableId) || 'Mesa 1');
      batch.update(docSnap.ref, {
        active: false,
        sessionToken: generateCryptoToken(24),
        pin: generateCryptoPin(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      batch.set(db.doc(`table_qr_status/${tableId}`), {
        tableId,
        serviceType,
        active: false,
        orderStatus: 'idle',
        subtotal: 0,
        expiresAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }
);

/**
 * 7. Admin-Only Automatic Staff Deletion (Firestore profile + private contact + Auth user):
 */
export const deleteStaffAccountFn = onCall({ region: 'us-central1' }, async (request) => {
  const actor = await assertStaffRole(
    request.auth?.uid,
    request.auth?.token.email,
    request.auth?.token.email_verified,
    ['admin']
  );

  const targetUid = sanitizeText(request.data?.uid, 128);
  if (!targetUid || !/^[a-zA-Z0-9_-]+$/.test(targetUid)) {
    throw new HttpsError('invalid-argument', 'Identificador de personal inválido.');
  }
  if (targetUid === actor.uid) {
    throw new HttpsError('failed-precondition', 'No puedes eliminar tu propia cuenta de Administrador.');
  }

  const contactSnap = await db.doc(`staff/${targetUid}/private/contact`).get();
  const targetEmail = String(contactSnap.data()?.email || '').toLowerCase();
  if (targetEmail === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'No se puede eliminar la cuenta del Administrador principal.');
  }

  const batch = db.batch();
  batch.delete(db.doc(`staff/${targetUid}/private/contact`));
  batch.delete(db.doc(`staff/${targetUid}`));
  await batch.commit();

  try {
    await getAuth(app).deleteUser(targetUid);
  } catch {
    // User might already be removed from Firebase Auth
  }

  return { ok: true, uid: targetUid };
});
