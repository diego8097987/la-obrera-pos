import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrintableTicketHtml, escapeHtml } from './ticketPrinter';
import type { Order } from '../types/pos';

const SAMPLE_ORDER: Order = {
  id: 'ord-1',
  folio: 'OBR-1042',
  ticketNumber: 27,
  serviceType: 'Mesa 4',
  status: 'paid',
  dateKey: '2026-12-05',
  waiterUid: 'w-1',
  waiterName: 'Carlos <Mesero>',
  cashierUid: 'c-1',
  diners: [
    { id: 'd1', label: 'Ana', isShared: false },
    { id: 'd2', label: 'Luis', isShared: false },
    { id: 'shared', label: 'Al Centro', isShared: true },
  ],
  items: [
    {
      lineId: 'l1',
      dishId: 'rib-eye',
      name: 'Rib Eye 350g',
      categoryId: 'cortes',
      station: 'parrilla',
      unitPrice: 380,
      qty: 1,
      dinerId: 'd1',
      notes: 'Término 3/4',
    },
    {
      lineId: 'l2',
      dishId: 'guac',
      name: 'Guacamole',
      categoryId: 'compartir',
      station: 'cocina',
      unitPrice: 120,
      qty: 1,
      dinerId: 'shared',
      notes: '',
    },
  ],
  splitSharedEqually: true,
  subtotal: 500,
  tip: 50,
  total: 550,
  paymentMethod: 'efectivo',
  amountReceived: 600,
  changeGiven: 50,
  hasDeliveryInfo: false,
  orderNotes: '',
  createdAtMs: 1_765_000_000_000,
  updatedAtMs: 1_765_000_000_000,
  paidAtMs: 1_765_000_000_000,
};

test('escapeHtml neutralizes HTML injection characters safely', () => {
  assert.equal(
    escapeHtml('<script>alert("x")</script>'),
    '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
  );
});

test('buildPrintableTicketHtml formats 80mm thermal, 58mm thermal, and Carta/A4 standard receipts cleanly', () => {
  const html80 = buildPrintableTicketHtml(SAMPLE_ORDER, { paperFormat: '80mm' });
  assert.match(html80, /width: 72mm/);
  assert.match(html80, /@page \{ margin: 0; \}/);
  assert.match(html80, /LA OBRERA GRILL ASADERO/);
  assert.match(html80, /OBR-1042/);
  assert.match(html80, /Carlos &lt;Mesero&gt;/);
  assert.match(html80, /PAGADO/);
  assert.match(html80, /Cambio entregado/);

  const html58 = buildPrintableTicketHtml(SAMPLE_ORDER, { paperFormat: '58mm' });
  assert.match(html58, /width: 52mm/);
  assert.match(html58, /@page \{ margin: 0; \}/);

  const htmlStd = buildPrintableTicketHtml(SAMPLE_ORDER, { paperFormat: 'standard' });
  assert.match(htmlStd, /@page \{ size: auto; margin: 12mm; \}/);
  assert.match(htmlStd, /width: 86mm/);

  const htmlSplit = buildPrintableTicketHtml(SAMPLE_ORDER, {
    paperFormat: '80mm',
    dinerId: 'd1',
  });
  assert.match(htmlSplit, /CUENTA INDIVIDUAL: Ana/);
  assert.match(htmlSplit, /TOTAL PERSONA/);
});
