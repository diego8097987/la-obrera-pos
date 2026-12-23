import type { DesktopPrinterInfo, TicketPaperFormat } from '../types/desktop';
import type { Order } from '../types/pos';
import { readPersistentItem, writePersistentItem } from './persistentStorage';
import {
  calculateDinerBreakdowns,
  formatMXN,
  formatTicketNumber,
  getLocalDateKey,
} from './posCalculations';

export const PRINTER_SETTINGS_STORAGE_KEY = 'la-obrera:printer-settings:v1';

export interface TicketPrinterSettings {
  deviceName: string;
  paperFormat: TicketPaperFormat;
  silentPrint: boolean;
  autoPrintOnPayment: boolean;
}

export const DEFAULT_PRINTER_SETTINGS: TicketPrinterSettings = {
  deviceName: '',
  paperFormat: '80mm',
  silentPrint: false,
  autoPrintOnPayment: false,
};

export function readStoredPrinterSettings(): TicketPrinterSettings {
  const raw = readPersistentItem(PRINTER_SETTINGS_STORAGE_KEY);
  if (!raw) return { ...DEFAULT_PRINTER_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<TicketPrinterSettings>;
    const paperFormat: TicketPaperFormat =
      parsed.paperFormat === '58mm' || parsed.paperFormat === 'standard'
        ? parsed.paperFormat
        : '80mm';
    return {
      deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName.slice(0, 180) : '',
      paperFormat,
      silentPrint: Boolean(parsed.silentPrint),
      autoPrintOnPayment: Boolean(parsed.autoPrintOnPayment),
    };
  } catch {
    return { ...DEFAULT_PRINTER_SETTINGS };
  }
}

export function saveStoredPrinterSettings(next: TicketPrinterSettings): void {
  writePersistentItem(PRINTER_SETTINGS_STORAGE_KEY, JSON.stringify(next));
}

export function escapeHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface BuildPrintableTicketOptions {
  dinerId?: string;
  paperFormat?: TicketPaperFormat;
}

/**
 * Generates a standalone, high-contrast, pure black-on-white HTML receipt
 * optimized for 58mm thermal, 80mm thermal, and standard Carta/A4 printers.
 */
export function buildPrintableTicketHtml(
  order: Order,
  options: BuildPrintableTicketOptions = {}
): string {
  const paperFormat: TicketPaperFormat = options.paperFormat || '80mm';
  const breakdowns = calculateDinerBreakdowns(
    order.diners,
    order.items,
    order.splitSharedEqually
  );
  const activeDiner = options.dinerId
    ? breakdowns.find((b) => b.diner.id === options.dinerId) || null
    : null;

  const timestampLabel = new Date(order.paidAtMs || order.createdAtMs).toLocaleString('es-MX', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
  const fichaLabel = formatTicketNumber(order.ticketNumber);

  const is58 = paperFormat === '58mm';
  const isStandard = paperFormat === 'standard';

  const pageCss = isStandard
    ? `@page { size: auto; margin: 12mm; }`
    : `@page { margin: 0; }`;

  const containerWidth = is58 ? '52mm' : isStandard ? '86mm' : '72mm';
  const baseFontSize = is58 ? '10px' : isStandard ? '12.5px' : '11.5px';
  const titleFontSize = is58 ? '13px' : isStandard ? '16px' : '14.5px';
  const totalFontSize = is58 ? '13px' : isStandard ? '15.5px' : '14px';
  const containerPadding = is58 ? '2mm 1.5mm' : isStandard ? '6mm' : '3mm 2.5mm';
  const containerBorder = isStandard ? '1px solid #222; border-radius: 6px; margin: 0 auto;' : 'margin: 0;';

  let itemsHtml = '';
  if (activeDiner) {
    const rows = activeDiner.items
      .map(
        (item) => `
          <div class="row item-row">
            <span class="item-name">${item.qty}x ${escapeHtml(item.name)}${
              item.notes ? `<div class="note">(${escapeHtml(item.notes)})</div>` : ''
            }</span>
            <span class="item-price">${escapeHtml(formatMXN(item.unitPrice * item.qty))}</span>
          </div>`
      )
      .join('');

    const sharedHtml =
      activeDiner.sharedAllocation > 0
        ? `<div class="row sub-row"><span>Proporción Al Centro</span><span>${escapeHtml(
            formatMXN(activeDiner.sharedAllocation)
          )}</span></div>`
        : '';

    itemsHtml = `
      <div class="section">
        <div class="group-title">CUENTA INDIVIDUAL: ${escapeHtml(activeDiner.diner.label)}</div>
        ${rows}
        ${sharedHtml}
      </div>
      <div class="section totals">
        <div class="row grand-total">
          <span>TOTAL PERSONA</span>
          <span>${escapeHtml(formatMXN(activeDiner.finalTotal))}</span>
        </div>
      </div>`;
  } else {
    const groupsHtml = breakdowns
      .filter((g) => g.items.length > 0 || g.sharedAllocation > 0)
      .map((group) => {
        const rows = group.items
          .map(
            (item) => `
              <div class="row item-row">
                <span class="item-name">${item.qty}x ${escapeHtml(item.name)}${
                  item.notes ? `<div class="note">(${escapeHtml(item.notes)})</div>` : ''
                }</span>
                <span class="item-price">${escapeHtml(formatMXN(item.unitPrice * item.qty))}</span>
              </div>`
          )
          .join('');

        const sharedHtml =
          group.sharedAllocation > 0
            ? `<div class="row sub-row"><span>+ Parte Al Centro</span><span>${escapeHtml(
                formatMXN(group.sharedAllocation)
              )}</span></div>`
            : '';

        return `
          <div class="group">
            <div class="group-title">${escapeHtml(group.diner.label)}</div>
            ${rows}
            ${sharedHtml}
          </div>`;
      })
      .join('');

    const paymentDetailsHtml =
      order.status === 'paid'
        ? `
          <div class="section payment-info">
            <div class="row"><span>Estado:</span><strong>PAGADO</strong></div>
            <div class="row"><span>Método de pago:</span><strong class="upper">${escapeHtml(
              order.paymentMethod
            )}</strong></div>
            <div class="row"><span>Recibido:</span><span>${escapeHtml(
              formatMXN(order.amountReceived)
            )}</span></div>
            ${
              order.paymentMethod === 'efectivo'
                ? `<div class="row bold"><span>Cambio entregado:</span><span>${escapeHtml(
                    formatMXN(order.changeGiven)
                  )}</span></div>`
                : ''
            }
          </div>`
        : `
          <div class="section payment-info">
            <div class="row"><span>Estado:</span><strong>PRE-CUENTA (NO PAGADO)</strong></div>
          </div>`;

    itemsHtml = `
      <div class="section">
        ${groupsHtml}
      </div>
      <div class="section totals">
        <div class="row"><span>Subtotal</span><span>${escapeHtml(formatMXN(order.subtotal))}</span></div>
        ${
          order.tip > 0
            ? `<div class="row"><span>Propina</span><span>${escapeHtml(formatMXN(order.tip))}</span></div>`
            : ''
        }
        <div class="row grand-total">
          <span>TOTAL MXN</span>
          <span>${escapeHtml(formatMXN(order.total))}</span>
        </div>
      </div>
      ${paymentDetailsHtml}`;
  }

  const deliveryHtml =
    order.hasDeliveryInfo && order.privateCustomer?.street
      ? `<div class="delivery">
           <div><strong>Entrega:</strong> ${escapeHtml(order.privateCustomer.street)}${
             order.privateCustomer.colony ? `, Col. ${escapeHtml(order.privateCustomer.colony)}` : ''
           }</div>
           ${
             order.privateCustomer.reference
               ? `<div>Ref: ${escapeHtml(order.privateCustomer.reference)}</div>`
               : ''
           }
         </div>`
      : '';

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <title>Ticket ${escapeHtml(order.folio)} — LA OBRERA</title>
  <style>
    ${pageCss}
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #000000;
      font-family: 'Courier New', Consolas, 'Lucida Console', monospace;
      font-size: ${baseFontSize};
      line-height: 1.35;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .ticket {
      width: ${containerWidth};
      max-width: 100%;
      padding: ${containerPadding};
      ${containerBorder}
    }
    .center { text-align: center; }
    .bold { font-weight: 700; }
    .upper { text-transform: uppercase; }
    .brand {
      font-family: Arial, Helvetica, sans-serif;
      font-weight: 800;
      font-size: ${titleFontSize};
      letter-spacing: 0.4px;
      margin: 0;
    }
    .tagline { font-size: 0.85em; margin: 2px 0 4px; }
    .ficha-box {
      margin: 5px auto;
      padding: 3px 6px;
      border: 1.5px solid #000000;
      font-weight: 800;
      font-size: 1.12em;
      display: inline-block;
    }
    .meta-line { margin: 2px 0; font-size: 0.92em; }
    .section {
      border-top: 1px dashed #000000;
      padding-top: 6px;
      margin-top: 6px;
    }
    .group { margin-bottom: 6px; }
    .group:last-child { margin-bottom: 0; }
    .group-title {
      font-weight: 700;
      text-transform: uppercase;
      font-size: 0.92em;
      margin-bottom: 2px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 6px;
      margin: 2px 0;
    }
    .item-name { flex: 1 1 auto; word-break: break-word; }
    .item-price { flex: 0 0 auto; white-space: nowrap; font-weight: 600; }
    .note { font-size: 0.85em; padding-left: 6px; }
    .sub-row { font-size: 0.9em; }
    .grand-total {
      font-weight: 800;
      font-size: ${totalFontSize};
      border-top: 1px solid #000000;
      padding-top: 4px;
      margin-top: 4px;
    }
    .delivery { font-size: 0.88em; margin-top: 4px; }
    .footer {
      border-top: 1px dashed #000000;
      margin-top: 8px;
      padding-top: 6px;
      text-align: center;
      font-size: 0.88em;
    }
    .feed-spacer { height: ${isStandard ? '0' : '8mm'}; }
  </style>
</head>
<body>
  <div class="ticket">
    <div class="center">
      <p class="brand">LA OBRERA GRILL ASADERO</p>
      <p class="tagline">Sabor, Fuego y Pasión · Desde 1996</p>
      ${fichaLabel ? `<div class="ficha-box">FICHA: ${escapeHtml(fichaLabel)}</div>` : ''}
      <p class="meta-line"><strong>Folio: ${escapeHtml(order.folio)}</strong> · ${escapeHtml(order.serviceType)}</p>
      <p class="meta-line">${escapeHtml(timestampLabel)}</p>
    </div>

    <div class="section">
      <div class="row"><span>Atendió:</span><span>${escapeHtml(order.waiterName)}</span></div>
      ${
        order.privateCustomer?.customerName
          ? `<div class="row"><span>Cliente:</span><span>${escapeHtml(
              order.privateCustomer.customerName
            )}</span></div>`
          : ''
      }
      ${
        order.privateCustomer?.phone
          ? `<div class="row"><span>Teléfono:</span><span>${escapeHtml(
              order.privateCustomer.phone
            )}</span></div>`
          : ''
      }
      ${deliveryHtml}
    </div>

    ${itemsHtml}

    <div class="footer">
      <div class="bold">¡Gracias por su visita!</div>
      <div>@asadero_la_obrera</div>
    </div>
    <div class="feed-spacer"></div>
  </div>
</body>
</html>`;
}

export async function listInstalledPrinters(): Promise<DesktopPrinterInfo[]> {
  if (typeof window === 'undefined' || !window.obreraDesktop?.printer?.list) {
    return [];
  }
  try {
    const list = await window.obreraDesktop.printer.list();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function printHtmlViaHiddenIframe(html: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    try {
      const iframe = document.createElement('iframe');
      iframe.style.position = 'fixed';
      iframe.style.right = '0';
      iframe.style.bottom = '0';
      iframe.style.width = '0';
      iframe.style.height = '0';
      iframe.style.border = '0';
      iframe.setAttribute('aria-hidden', 'true');
      document.body.appendChild(iframe);

      const cleanup = () => {
        window.setTimeout(() => {
          if (iframe.parentNode) {
            iframe.parentNode.removeChild(iframe);
          }
        }, 1200);
      };

      const doc = iframe.contentWindow?.document;
      if (!doc || !iframe.contentWindow) {
        cleanup();
        resolve({ ok: false, error: 'El navegador bloqueó la vista de impresión.' });
        return;
      }

      doc.open();
      doc.write(html);
      doc.close();

      window.setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          cleanup();
          resolve({ ok: true });
        } catch (err) {
          cleanup();
          resolve({
            ok: false,
            error: err instanceof Error ? err.message : 'No se pudo abrir el diálogo de impresión.',
          });
        }
      }, 150);
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : 'Error al preparar impresión.',
      });
    }
  });
}

export interface PrintOrderTicketOptions {
  dinerId?: string;
  paperFormat?: TicketPaperFormat;
  deviceName?: string;
  silent?: boolean;
  copies?: number;
}

export interface PrintOrderTicketResult {
  ok: boolean;
  message: string;
}

/**
 * Prints a customer purchase ticket to ANY printer (58mm thermal, 80mm thermal,
 * laser, inkjet, multifunction, network, or virtual PDF printer) without exceptions.
 */
export async function printOrderTicket(
  order: Order,
  options: PrintOrderTicketOptions = {}
): Promise<PrintOrderTicketResult> {
  const stored = readStoredPrinterSettings();
  const paperFormat = options.paperFormat ?? stored.paperFormat;
  const deviceName = options.deviceName !== undefined ? options.deviceName : stored.deviceName;
  const silent = options.silent !== undefined ? options.silent : stored.silentPrint;

  const html = buildPrintableTicketHtml(order, {
    dinerId: options.dinerId,
    paperFormat,
  });

  const desktopPrinter = typeof window !== 'undefined' ? window.obreraDesktop?.printer : undefined;
  if (desktopPrinter?.printTicket) {
    const res = await desktopPrinter.printTicket({
      html,
      deviceName: deviceName || undefined,
      paperFormat,
      silent,
      copies: options.copies ?? 1,
    });
    if (res.ok) {
      return {
        ok: true,
        message:
          res.mode === 'silent'
            ? `Ticket enviado directamente a ${res.deviceName || 'la impresora'}.`
            : 'Ticket enviado al diálogo de impresión.',
      };
    }
    return {
      ok: false,
      message: res.error || 'No se pudo imprimir el ticket.',
    };
  }

  const webRes = await printHtmlViaHiddenIframe(html);
  if (webRes.ok) {
    return { ok: true, message: 'Ventana de impresión abierta.' };
  }
  return {
    ok: false,
    message: webRes.error || 'No se pudo abrir la impresión en el navegador.',
  };
}

export async function printTestTicket(
  options: Omit<PrintOrderTicketOptions, 'dinerId'> = {}
): Promise<PrintOrderTicketResult> {
  const now = Date.now();
  const sampleOrder: Order = {
    id: 'test-print',
    folio: 'OBR-PRUEBA',
    ticketNumber: 1,
    serviceType: 'Mesa 1',
    status: 'paid',
    dateKey: getLocalDateKey(new Date(now)),
    waiterUid: 'test',
    waiterName: 'Prueba de Impresora',
    diners: [{ id: 'd1', label: 'Prueba de Ticket', isShared: false }],
    items: [
      {
        lineId: 'test-1',
        dishId: 'test-dish',
        name: 'Corte Rib Eye 350g (Prueba)',
        categoryId: 'cortes',
        station: 'parrilla',
        unitPrice: 380,
        qty: 1,
        dinerId: 'd1',
        notes: 'Alineación correcta',
      },
    ],
    splitSharedEqually: false,
    subtotal: 380,
    tip: 0,
    total: 380,
    paymentMethod: 'efectivo',
    amountReceived: 400,
    changeGiven: 20,
    hasDeliveryInfo: false,
    orderNotes: '',
    createdAtMs: now,
    updatedAtMs: now,
    paidAtMs: now,
  };
  return printOrderTicket(sampleOrder, options);
}
