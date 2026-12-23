import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOrderTrackingUrl,
  buildTableIdFromName,
  buildTableQrUrl,
  computeQrSessionExpiresAtMs,
  evaluateQrAntiAbuseGuards,
  formatTableNameFromId,
  generateSessionToken,
  generateTablePin,
  getNextDefaultTableNumber,
  isPermanentQrSession,
  normalizeQrOrigin,
  parseOrderTrackingUrlParams,
  parseQrUrlParams,
  QR_TABLE_IDS,
  resolveAuthoritativeQrItems,
  serviceTypeFromTableId,
  sortRestaurantTables,
  tableIdFromServiceType,
  validateQrSubmissionClient,
} from './qrOrdering';
import {
  buildQrCardFilename,
  formatTableCardDisplayNumber,
  isValidTablePin,
} from './qrCardGenerator';
import type { MenuItem, TableSession } from '../types/pos';

const SAMPLE_CATALOG: MenuItem[] = [
  {
    id: 'rib-eye',
    categoryId: 'cortes',
    name: 'Rib Eye 350g',
    price: 380,
    desc: 'Corte fino a las brasas',
    station: 'parrilla',
    available: true,
  },
  {
    id: 'guacamole',
    categoryId: 'compartir',
    name: 'Guacamole con Chicharrón',
    price: 135,
    desc: 'Al centro',
    station: 'cocina',
    available: true,
  },
  {
    id: 'mixote-soldout',
    categoryId: 'mixotes',
    name: 'Mixote de Carnero',
    price: 210,
    desc: 'Agotado',
    station: 'cocina',
    available: false,
  },
];

const ACTIVE_SESSION: TableSession = {
  tableId: 'mesa-3',
  serviceType: 'Mesa 3',
  active: true,
  sessionToken: 'AbCdEfGhJkMnPqRsTuVwXy23',
  pin: '4829',
  maxOrdersPerSession: 5,
  ordersCount: 1,
  maxItemsPerOrder: 10,
  cooldownSeconds: 30,
  lastOrderAtMs: 1_000_000,
  expiresAtMs: 5_000_000,
  openedByUid: 'staff-1',
  openedByName: 'Mesero Uno',
  updatedAtMs: 1_000_000,
};

test('tableId and ServiceType mapping handles Mesa 1-18, dynamic custom tables, and rejects takeout/delivery or unsafe paths', () => {
  assert.equal(QR_TABLE_IDS.length, 18);
  assert.equal(tableIdFromServiceType('Mesa 1'), 'mesa-1');
  assert.equal(tableIdFromServiceType('Mesa 10'), 'mesa-10');
  assert.equal(tableIdFromServiceType('Mesa 11'), 'mesa-11');
  assert.equal(tableIdFromServiceType('Mesa 18'), 'mesa-18');
  assert.equal(tableIdFromServiceType('Mesa 19'), 'mesa-19');
  assert.equal(tableIdFromServiceType('Terraza 1'), 'mesa-terraza-1');
  assert.equal(tableIdFromServiceType('Para Llevar'), null);
  assert.equal(tableIdFromServiceType('Servicio a Domicilio'), null);

  assert.equal(serviceTypeFromTableId('mesa-4'), 'Mesa 4');
  assert.equal(serviceTypeFromTableId('mesa-11'), 'Mesa 11');
  assert.equal(serviceTypeFromTableId('mesa-18'), 'Mesa 18');
  assert.equal(serviceTypeFromTableId('mesa-19'), 'Mesa 19');
  assert.equal(serviceTypeFromTableId('mesa-terraza-1'), 'Terraza 1');
  assert.equal(formatTableNameFromId('mesa-vip-2'), 'Vip 2');
  assert.equal(buildTableIdFromName('Jardín #3'), 'mesa-jardin-3');
  assert.equal(buildTableIdFromName('Para Llevar'), null);
  assert.equal(serviceTypeFromTableId('../admin'), null);
  assert.equal(serviceTypeFromTableId('mesa-../evil'), null);

  const nextNum = getNextDefaultTableNumber([
    { tableId: 'mesa-19' },
    { tableId: 'mesa-terraza-1' },
  ]);
  assert.equal(nextNum, 20);

  const sorted = sortRestaurantTables([
    { tableId: 'mesa-terraza-1', serviceType: 'Terraza 1', isDefault: false },
    { tableId: 'mesa-20', serviceType: 'Mesa 20', isDefault: false },
    { tableId: 'mesa-2', serviceType: 'Mesa 2', isDefault: true },
    { tableId: 'mesa-10', serviceType: 'Mesa 10', isDefault: true },
  ]);
  assert.deepEqual(
    sorted.map((t) => t.tableId),
    ['mesa-2', 'mesa-10', 'mesa-20', 'mesa-terraza-1']
  );
});

test('normalizeQrOrigin safely validates custom origins and falls back cleanly', () => {
  assert.equal(
    normalizeQrOrigin('https://pos.laobrera.com/menu?x=1', 'http://localhost:47832'),
    'https://pos.laobrera.com'
  );
  assert.equal(
    normalizeQrOrigin('http://192.168.1.40:47832/', 'http://localhost:47832'),
    'http://192.168.1.40:47832'
  );
  assert.equal(
    normalizeQrOrigin('javascript:alert(1)', 'http://localhost:47832'),
    'http://localhost:47832'
  );
  assert.equal(normalizeQrOrigin('', 'http://localhost:47832/'), 'http://localhost:47832');
});

test('generateSessionToken & generateTablePin produce valid high-entropy credentials', () => {
  const t1 = generateSessionToken(24);
  const t2 = generateSessionToken(24);
  assert.match(t1, /^[A-Za-z0-9]{24}$/);
  assert.notEqual(t1, t2);

  for (let i = 0; i < 20; i++) {
    const pin = generateTablePin();
    assert.match(pin, /^[0-9]{4}$/);
  }
});

test('buildTableQrUrl and parseQrUrlParams round-trip safely across default & dynamic mesas and delivery tracking links', () => {
  const url = buildTableQrUrl('https://laobrera.pos/', 'mesa-18', 'TokenValido1234567890');
  assert.equal(url, 'https://laobrera.pos/?mesa=mesa-18&token=TokenValido1234567890');
  const parsed = parseQrUrlParams(new URL(url).search);
  assert.deepEqual(parsed, {
    tableId: 'mesa-18',
    serviceType: 'Mesa 18',
    token: 'TokenValido1234567890',
  });

  const dynamicUrl = buildTableQrUrl(
    'https://laobrera.pos/',
    'mesa-vip-1',
    'TokenDinamico1234567890',
    'VIP 1'
  );
  const parsedDynamic = parseQrUrlParams(new URL(dynamicUrl).search);
  assert.deepEqual(parsedDynamic, {
    tableId: 'mesa-vip-1',
    serviceType: 'VIP 1',
    token: 'TokenDinamico1234567890',
  });

  assert.equal(parseQrUrlParams('?mesa=../admin&token=abc'), null);
  assert.equal(parseQrUrlParams(''), null);

  const trackUrl = buildOrderTrackingUrl('https://laobrera.pos/', 'ord-12345', 'TrackToken1234567890');
  const parsedTrack = parseOrderTrackingUrlParams(new URL(trackUrl).search);
  assert.deepEqual(parsedTrack, {
    orderId: 'ord-12345',
    trackingToken: 'TrackToken1234567890',
  });
  const trackWithTable = buildOrderTrackingUrl(
    'https://laobrera.pos/',
    'ord-12345',
    'TrackToken1234567890',
    'mesa-4'
  );
  assert.deepEqual(parseOrderTrackingUrlParams(new URL(trackWithTable).search), {
    orderId: 'ord-12345',
    trackingToken: 'TrackToken1234567890',
    tableId: 'mesa-4',
  });
  assert.equal(parseOrderTrackingUrlParams('?pedido=ord-1&k=short'), null);
});

test('validateQrSubmissionClient enforces PIN, token, diner name, and item bounds', () => {
  const valid = validateQrSubmissionClient({
    tableId: 'mesa-3',
    sessionToken: 'AbCdEfGhJkMnPqRsTuVwXy23',
    pin: '4829',
    dinerLabel: 'Sofía',
    items: [{ dishId: 'rib-eye', qty: 1, notes: 'Término medio', isShared: false }],
    orderNotes: '',
  });
  assert.equal(valid.valid, true);

  const badPin = validateQrSubmissionClient({
    tableId: 'mesa-3',
    sessionToken: 'AbCdEfGhJkMnPqRsTuVwXy23',
    pin: '12',
    dinerLabel: 'Sofía',
    items: [{ dishId: 'rib-eye', qty: 1, notes: '', isShared: false }],
    orderNotes: '',
  });
  assert.equal(badPin.valid, false);
  assert.match(badPin.error || '', /PIN de 4 dígitos/i);

  const emptyItems = validateQrSubmissionClient({
    tableId: 'mesa-3',
    sessionToken: 'AbCdEfGhJkMnPqRsTuVwXy23',
    pin: '4829',
    dinerLabel: 'Sofía',
    items: [],
    orderNotes: '',
  });
  assert.equal(emptyItems.valid, false);
});

test('evaluateQrAntiAbuseGuards blocks expired sessions, wrong PIN/token, cooldown spam, and order caps', () => {
  // Valid after cooldown
  assert.equal(
    evaluateQrAntiAbuseGuards({
      session: ACTIVE_SESSION,
      token: ACTIVE_SESSION.sessionToken,
      pin: '4829',
      itemsCount: 2,
      nowMs: 1_045_000,
    }).allowed,
    true
  );

  // Cooldown active (10s elapsed < 30s)
  const cooldownHit = evaluateQrAntiAbuseGuards({
    session: ACTIVE_SESSION,
    token: ACTIVE_SESSION.sessionToken,
    pin: '4829',
    itemsCount: 2,
    nowMs: 1_010_000,
  });
  assert.equal(cooldownHit.allowed, false);
  assert.equal(cooldownHit.retryAfterSeconds, 20);

  // Wrong PIN
  const wrongPin = evaluateQrAntiAbuseGuards({
    session: ACTIVE_SESSION,
    token: ACTIVE_SESSION.sessionToken,
    pin: '9999',
    itemsCount: 2,
    nowMs: 1_045_000,
  });
  assert.equal(wrongPin.allowed, false);

  // Expired TTL
  const expired = evaluateQrAntiAbuseGuards({
    session: ACTIVE_SESSION,
    token: ACTIVE_SESSION.sessionToken,
    pin: '4829',
    itemsCount: 2,
    nowMs: 5_000_001,
  });
  assert.equal(expired.allowed, false);

  // Max orders reached
  const maxOrders = evaluateQrAntiAbuseGuards({
    session: { ...ACTIVE_SESSION, ordersCount: 5 },
    token: ACTIVE_SESSION.sessionToken,
    pin: '4829',
    itemsCount: 1,
    nowMs: 1_045_000,
  });
  assert.equal(maxOrders.allowed, false);

  // Max items per order exceeded
  const maxItems = evaluateQrAntiAbuseGuards({
    session: ACTIVE_SESSION,
    token: ACTIVE_SESSION.sessionToken,
    pin: '4829',
    itemsCount: 11,
    nowMs: 1_045_000,
  });
  assert.equal(maxItems.allowed, false);
});

test('resolveAuthoritativeQrItems computes prices strictly from catalog and rejects 86d or nonexistent dishes', () => {
  const ok = resolveAuthoritativeQrItems({
    requestedItems: [
      { dishId: 'rib-eye', qty: 2, notes: '3/4', isShared: false },
      { dishId: 'guacamole', qty: 1, notes: 'Sin chile', isShared: true },
    ],
    catalog: SAMPLE_CATALOG,
    dinerId: 'diner-qr-1',
    sharedDinerId: 'shared-center',
    nowMs: 12345,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.subtotal, 895);
  assert.equal(ok.items[0].dinerId, 'diner-qr-1');
  assert.equal(ok.items[1].dinerId, 'shared-center');
  assert.equal(ok.items[0].unitPrice, 380);

  const soldOut = resolveAuthoritativeQrItems({
    requestedItems: [{ dishId: 'mixote-soldout', qty: 1, notes: '', isShared: false }],
    catalog: SAMPLE_CATALOG,
    dinerId: 'diner-qr-1',
    sharedDinerId: 'shared-center',
  });
  assert.equal(soldOut.valid, false);
  assert.match(soldOut.error || '', /Agotado/i);

  const missing = resolveAuthoritativeQrItems({
    requestedItems: [{ dishId: 'fake-dish-1-peso', qty: 1, notes: '', isShared: false }],
    catalog: SAMPLE_CATALOG,
    dinerId: 'diner-qr-1',
    sharedDinerId: 'shared-center',
  });
  assert.equal(missing.valid, false);
});

test('QR Table Card helpers format display numbers, validate 4-digit NIPs, and generate safe PNG filenames', () => {
  assert.equal(formatTableCardDisplayNumber('Mesa 1'), '01');
  assert.equal(formatTableCardDisplayNumber('Mesa 9'), '09');
  assert.equal(formatTableCardDisplayNumber('Mesa 18'), '18');
  assert.equal(formatTableCardDisplayNumber('Terraza 1'), 'TERRAZA 1');
  assert.equal(formatTableCardDisplayNumber('VIP 2'), 'VIP 2');

  assert.equal(isValidTablePin('4829'), true);
  assert.equal(isValidTablePin('0001'), true);
  assert.equal(isValidTablePin('123'), false);
  assert.equal(isValidTablePin('12345'), false);
  assert.equal(isValidTablePin('12ab'), false);

  assert.equal(buildQrCardFilename('Mesa 1', '4829'), 'Tarjeta-QR-Mesa-01-NIP-4829.png');
  assert.equal(buildQrCardFilename('Mesa 19', '0391'), 'Tarjeta-QR-Mesa-19-NIP-0391.png');
  assert.equal(buildQrCardFilename('Jardín #3', '9087'), 'Tarjeta-QR-Jardin-3-NIP-9087.png');
});

test('QR session TTL defaults to permanent so activated QR codes stay saved after closing POS', () => {
  const now = 1_700_000_000_000;
  const defaultExp = computeQrSessionExpiresAtMs(undefined, now);
  assert.equal(isPermanentQrSession(defaultExp, now), true);

  const zeroExp = computeQrSessionExpiresAtMs(0, now);
  assert.equal(isPermanentQrSession(zeroExp, now), true);

  const fourHourExp = computeQrSessionExpiresAtMs(4, now);
  assert.equal(fourHourExp, now + 4 * 60 * 60 * 1000);
  assert.equal(isPermanentQrSession(fourHourExp, now), false);
});
