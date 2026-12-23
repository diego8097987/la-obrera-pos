import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const rulesContent = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
const blueprint = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
);

test('Global safety net default-deny catch-all exists at top of firestore.rules', () => {
  assert.match(rulesContent, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
});

test('All blueprint collections (including QR, public catalog, tracking & push notifications) are explicitly matched in firestore.rules', () => {
  const paths = Object.keys(blueprint.firestore);
  assert.ok(paths.length >= 14);
  assert.ok(rulesContent.includes('match /staff/{uid}'));
  assert.ok(rulesContent.includes('match /private/contact'));
  assert.ok(rulesContent.includes('match /menu_items/{itemId}'));
  assert.ok(rulesContent.includes('match /public_menu/{catalogId}'));
  assert.ok(rulesContent.includes('match /cash_register/{registerId}'));
  assert.ok(rulesContent.includes('match /table_sessions/{tableId}'));
  assert.ok(rulesContent.includes('match /table_qr_status/{tableId}'));
  assert.ok(rulesContent.includes('match /qr_order_requests/{requestId}'));
  assert.ok(rulesContent.includes('match /orders/{orderId}'));
  assert.ok(rulesContent.includes('match /private/customer'));
  assert.ok(rulesContent.includes('match /daily_reports/{reportId}'));
  assert.ok(rulesContent.includes('match /audit_logs/{logId}'));
  assert.ok(rulesContent.includes('match /order_tracking/{orderId}'));
  assert.ok(rulesContent.includes('match /order_notifications/{subId}'));
});

test('All allow list rules are statically provable bounded queries (no resource.data filters that break Firestore queries)', () => {
  const listLines = rulesContent
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('allow list:'));
  assert.ok(listLines.length >= 10);
  for (const line of listLines) {
    assert.ok(
      !line.includes('resource.data'),
      `allow list must not use resource.data predicate (breaks collection queries): ${line}`
    );
    if (line !== 'allow list: if false;') {
      assert.ok(
        line.includes('request.query.limit <='),
        `non-false allow list must enforce request.query.limit <= N: ${line}`
      );
    }
  }
});

test('Bootstrap admin email check is case-insensitive and requires verified email', () => {
  assert.ok(rulesContent.includes('request.auth.token.email_verified == true'));
  assert.ok(
    rulesContent.includes("request.auth.token.email.lower() == 'd.olivares.imilenio@gmail.com'")
  );
  assert.ok(rulesContent.includes("incoming().role == 'pending' && incoming().active == false"));
  assert.ok(rulesContent.includes("affectedKeys().hasOnly(['displayName', 'updatedAt'])"));
});

test('Shadow fields, ID poisoning, dynamic tables, add-only edits, and array exhaustion are validated across POS & QR schemas', () => {
  assert.ok(rulesContent.includes('data.keys().hasOnly('));
  assert.ok(rulesContent.includes("id.matches('^[a-zA-Z0-9_\\\\-]+$')"));
  assert.ok(rulesContent.includes("tableId.matches('^mesa-[a-z0-9][a-z0-9\\\\-]{0,26}$')"));
  assert.ok(rulesContent.includes('function isValidTableServiceName(val)'));
  assert.ok(rulesContent.includes('incoming().subtotal > existing().subtotal'));
  assert.ok(rulesContent.includes('incoming().items.size() >= existing().items.size()'));
  assert.ok(rulesContent.includes("'ticketNumber'"));
  assert.ok(rulesContent.includes("'ticketCycle'"));
  assert.ok(rulesContent.includes('hasValidNotificationProof(incoming())'));
  assert.ok(rulesContent.includes('diners.size() <= 12'));
  assert.ok(rulesContent.includes('items.size() <= 50'));
});

test('Customer PII split collection is isolated from Kitchen', () => {
  const customerMatchIdx = rulesContent.indexOf('match /private/customer');
  assert.ok(customerMatchIdx > 0);
  const customerBlock = rulesContent.slice(customerMatchIdx, customerMatchIdx + 1000);
  assert.ok(customerBlock.includes('allow list: if false;'));
  assert.ok(!customerBlock.includes('isStrictKitchen()'));
  assert.ok(customerBlock.includes('isAdmin()'));
  assert.ok(customerBlock.includes('isStrictCashier()'));
});

test('Strict independent role separation across Waiter, Kitchen, Cashier, and Admin', () => {
  assert.ok(rulesContent.includes("function isStrictWaiter() {\n      return hasActiveRole('mesero');"));
  assert.ok(rulesContent.includes("function isStrictKitchen() {\n      return hasActiveRole('cocina');"));
  assert.ok(rulesContent.includes("function isStrictCashier() {\n      return hasActiveRole('cajero');"));
  assert.ok(rulesContent.includes("!(existing().status in ['paid', 'cancelled'])"));
  assert.ok(rulesContent.includes('isStrictCashier()\n              && isCashRegisterOpen()'));
  assert.ok(rulesContent.includes('incoming().amountReceived >= incoming().total'));
  assert.ok(rulesContent.includes('math.abs(data.total - (data.subtotal + data.tip)) <= 0.01'));
});

test('Server timestamps enforced and audit logs block edits while permitting Admin-only purge', () => {
  assert.ok(rulesContent.includes('incoming().createdAt == request.time'));
  assert.ok(rulesContent.includes('incoming().updatedAt == request.time'));
  assert.ok(rulesContent.includes('allow update: if false;'));
  assert.ok(rulesContent.includes('allow delete: if isValidId(logId) && isAdmin();'));
});

test('QR sessions keep PIN/token strictly staff-only while verifying token, PIN, TTL, max orders, and cooldown on create', () => {
  const sessionsIdx = rulesContent.indexOf('match /table_sessions/{tableId}');
  const qrStatusIdx = rulesContent.indexOf('match /table_qr_status/{tableId}');
  const qrReqIdx = rulesContent.indexOf('match /qr_order_requests/{requestId}');
  assert.ok(sessionsIdx > 0 && qrStatusIdx > sessionsIdx && qrReqIdx > qrStatusIdx);

  const sessionsBlock = rulesContent.slice(sessionsIdx, qrStatusIdx);
  assert.ok(sessionsBlock.includes('allow get: if isValidTableId(tableId) && isActiveStaff();'));
  assert.ok(sessionsBlock.includes('(incoming().active == true || isAdmin())'));
  assert.ok(sessionsBlock.includes('allow delete: if isValidTableId(tableId) && isAdmin();'));

  const qrStatusBlock = rulesContent.slice(qrStatusIdx, qrReqIdx);
  assert.ok(qrStatusBlock.includes('allow get: if isValidTableId(tableId);'));
  assert.ok(qrStatusBlock.includes('allow list: if false;'));
  assert.ok(qrStatusBlock.includes('(incoming().active == true || isAdmin())'));
  assert.ok(qrStatusBlock.includes('allow delete: if isValidTableId(tableId) && isAdmin();'));

  const qrReqBlock = rulesContent.slice(qrReqIdx, qrReqIdx + 2400);
  assert.ok(qrReqBlock.includes('.data.active == true'));
  assert.ok(qrReqBlock.includes('.data.expiresAtMs > request.time.toMillis()'));
  assert.ok(qrReqBlock.includes('.data.sessionToken == incoming().sessionToken'));
  assert.ok(qrReqBlock.includes('.data.pin == incoming().pin'));
  assert.ok(qrReqBlock.includes('.data.ordersCount <'));
  assert.ok(qrReqBlock.includes('.data.maxItemsPerOrder'));
  assert.ok(qrReqBlock.includes('.data.cooldownSeconds * 1000'));
});

test('Cash Register open/close and Daily Sales Reports are exclusively Admin-controlled', () => {
  const regIdx = rulesContent.indexOf('match /cash_register/{registerId}');
  assert.ok(regIdx > 0);
  const regBlock = rulesContent.slice(regIdx, regIdx + 1100);
  assert.ok(regBlock.includes("registerId == 'current'"));
  assert.ok(regBlock.includes('&& isAdmin()'));
  assert.ok(!regBlock.includes('isStrictCashier()'));

  const reportsIdx = rulesContent.indexOf('match /daily_reports/{reportId}');
  assert.ok(reportsIdx > 0);
  const reportsBlock = rulesContent.slice(reportsIdx, reportsIdx + 1200);
  assert.ok(reportsBlock.includes('allow get: if isValidId(reportId) && isAdmin();'));
  assert.ok(reportsBlock.includes('&& isAdmin()'));
  assert.ok(!reportsBlock.includes('isStrictCashier()'));
  assert.ok(
    rulesContent.includes(
      'math.abs(data.cashDifference - (data.countedCash - (data.openingCash + data.cashTotal))) <= 0.01'
    )
  );
});

test('Admin-only Menu Item creation & 1-document public catalog caching validated in rules', () => {
  const menuIdx = rulesContent.indexOf('match /menu_items/{itemId}');
  assert.ok(menuIdx > 0);
  const menuBlock = rulesContent.slice(menuIdx, menuIdx + 950);
  assert.ok(menuBlock.includes('allow create:'));
  assert.ok(menuBlock.includes('&& isAdmin()'));
  assert.ok(menuBlock.includes("'desc'"));
  assert.ok(menuBlock.includes("'price'"));

  const pubIdx = rulesContent.indexOf('match /public_menu/{catalogId}');
  assert.ok(pubIdx > 0);
  const pubBlock = rulesContent.slice(pubIdx, pubIdx + 500);
  assert.ok(pubBlock.includes("catalogId == 'catalog'"));
  assert.ok(pubBlock.includes('allow list: if false;'));
  assert.ok(pubBlock.includes('&& isAdmin()'));
});
