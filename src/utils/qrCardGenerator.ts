import QRCode from 'qrcode';
import { readPersistentItem, writePersistentItem } from './persistentStorage';

export const QR_CARD_TEMPLATE_URL = '/qr-card-template.jpg';
export const QR_CARD_BASE_WIDTH = 686;
export const QR_CARD_BASE_HEIGHT = 1024;
export const QR_CARD_RENDER_SCALE = 2; // 1372x2048 crisp print resolution

export const QR_WIFI_NAME_STORAGE_KEY = 'la-obrera:qr-card-wifi-name:v1';
export const QR_WIFI_PASS_STORAGE_KEY = 'la-obrera:qr-card-wifi-pass:v1';

export interface QrCardRenderInput {
  serviceType: string;
  qrUrl: string;
  pin: string;
  wifiName?: string;
  wifiPassword?: string;
}

export interface QrCardDownloadResult {
  ok: boolean;
  filename: string;
  savedPath?: string;
  folderPath?: string;
  dataUrl?: string;
  error?: string;
}

export function readStoredCardWifi(): { wifiName: string; wifiPassword: string } {
  return {
    wifiName: readPersistentItem(QR_WIFI_NAME_STORAGE_KEY) || '',
    wifiPassword: readPersistentItem(QR_WIFI_PASS_STORAGE_KEY) || '',
  };
}

export function saveStoredCardWifi(wifiName: string, wifiPassword: string): void {
  writePersistentItem(QR_WIFI_NAME_STORAGE_KEY, wifiName.trim().slice(0, 32));
  writePersistentItem(QR_WIFI_PASS_STORAGE_KEY, wifiPassword.trim().slice(0, 32));
}

export function isValidTablePin(pin: string): boolean {
  return /^[0-9]{4}$/.test((pin || '').trim());
}

/**
 * Formats a table label for the "MESA N°" steel plate on the LA OBRERA card:
 * - "Mesa 1" -> "01"
 * - "Mesa 18" -> "18"
 * - "Terraza 1" -> "TERRAZA 1"
 */
export function formatTableCardDisplayNumber(serviceType: string): string {
  const trimmed = (serviceType || '').trim();
  const numericMatch = /^mesa\s*#?\s*0*([1-9][0-9]{0,2})$/i.exec(trimmed);
  if (numericMatch) {
    return numericMatch[1].padStart(2, '0');
  }
  return (trimmed || '01').toUpperCase().slice(0, 16);
}

/**
 * Builds a clean, Windows-safe PNG filename identifying both the table and its current NIP.
 * Example: "Tarjeta-QR-Mesa-01-NIP-4829.png"
 */
export function buildQrCardFilename(serviceType: string, pin: string): string {
  const cleanPin = (pin || '0000').replace(/[^0-9]/g, '').padStart(4, '0').slice(0, 4);
  const numericMatch = /^mesa\s*#?\s*0*([1-9][0-9]{0,2})$/i.exec((serviceType || '').trim());
  const tableSlug = numericMatch
    ? `Mesa-${numericMatch[1].padStart(2, '0')}`
    : (serviceType || 'Mesa')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28) || 'Mesa';
  return `Tarjeta-QR-${tableSlug}-NIP-${cleanPin}.png`;
}

let cachedTemplateImagePromise: Promise<HTMLImageElement> | null = null;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`No se pudo cargar la plantilla de tarjeta (${src}).`));
    img.src = src;
  });
}

function getTemplateImage(): Promise<HTMLImageElement> {
  if (!cachedTemplateImagePromise) {
    cachedTemplateImagePromise = loadImage(QR_CARD_TEMPLATE_URL).catch((err) => {
      cachedTemplateImagePromise = null;
      throw err;
    });
  }
  return cachedTemplateImagePromise;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Covers the original "[ ___ ]" / "[ ____ ]" placeholder cleanly inside the riveted iron plate
 * using a recessed dark-steel brushed finish that blends seamlessly into the original texture.
 */
function paintSteelValuePlate(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  ctx.save();
  drawRoundedRectPath(ctx, x, y, w, h, 8);
  const grad = ctx.createLinearGradient(x, y, x, y + h);
  grad.addColorStop(0, '#322b25');
  grad.addColorStop(0.45, '#3e3731');
  grad.addColorStop(0.55, '#38312b');
  grad.addColorStop(1, '#2a231e');
  ctx.fillStyle = grad;
  ctx.fill();

  // Subtle horizontal brushed-steel micro-lines for native iron texture continuity
  ctx.clip();
  ctx.strokeStyle = 'rgba(255, 232, 198, 0.04)';
  ctx.lineWidth = 1;
  for (let ly = y + 3; ly < y + h; ly += 4) {
    ctx.beginPath();
    ctx.moveTo(x, ly);
    ctx.lineTo(x + w, ly);
    ctx.stroke();
  }

  // Soft recessed inner shadow along top/bottom edges
  const insetGrad = ctx.createLinearGradient(x, y, x, y + h);
  insetGrad.addColorStop(0, 'rgba(0, 0, 0, 0.45)');
  insetGrad.addColorStop(0.16, 'rgba(0, 0, 0, 0)');
  insetGrad.addColorStop(0.84, 'rgba(0, 0, 0, 0)');
  insetGrad.addColorStop(1, 'rgba(0, 0, 0, 0.4)');
  ctx.fillStyle = insetGrad;
  ctx.fillRect(x, y, w, h);

  ctx.strokeStyle = 'rgba(18, 12, 8, 0.72)';
  ctx.lineWidth = 2;
  drawRoundedRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, 8);
  ctx.stroke();
  ctx.restore();
}

function drawEmbossedPlateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  maxWidth: number,
  preferredFontSize: number,
  fontFamily: string
): void {
  ctx.save();
  let fontSize = preferredFontSize;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  while (fontSize > 22) {
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    fontSize -= 2;
  }

  // Deep embossed iron shadow
  ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
  ctx.shadowBlur = 7;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 3;

  // Warm cream-gold gradient matching the template's header & bracket palette
  const textGrad = ctx.createLinearGradient(cx, cy - fontSize * 0.55, cx, cy + fontSize * 0.55);
  textGrad.addColorStop(0, '#fff4dc');
  textGrad.addColorStop(0.55, '#f5d9a6');
  textGrad.addColorStop(1, '#d9ab68');
  ctx.fillStyle = textGrad;
  ctx.fillText(text, cx, cy);

  ctx.restore();
}

/**
 * Renders the full branded LA OBRERA table card PNG (1372x2048) with:
 * - Official charred wood + fire + logo template
 * - High-contrast scannable QR code inside the fiery central frame
 * - Table number/name inside the "MESA N°" riveted plate
 * - 4-digit NIP inside the "NIP DE ACCESO" riveted plate
 * - Optional Wi-Fi name and password on the bottom footer line
 */
export async function renderQrTableCardDataUrl(input: QrCardRenderInput): Promise<string> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready.catch(() => undefined),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1000)),
    ]);
  }
  const [templateImg, qrCodeDataUrl] = await Promise.all([
    getTemplateImage(),
    QRCode.toDataURL(input.qrUrl, {
      width: 560,
      margin: 4,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#ffffff' },
    }),
  ]);
  const qrImg = await loadImage(qrCodeDataUrl);

  const canvas = document.createElement('canvas');
  canvas.width = QR_CARD_BASE_WIDTH * QR_CARD_RENDER_SCALE;
  canvas.height = QR_CARD_BASE_HEIGHT * QR_CARD_RENDER_SCALE;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('No se pudo inicializar el lienzo para generar la tarjeta QR.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Work in 1x template coordinate space (686x1024), scaled cleanly to 2x (1372x2048)
  ctx.scale(QR_CARD_RENDER_SCALE, QR_CARD_RENDER_SCALE);
  ctx.drawImage(templateImg, 0, 0, QR_CARD_BASE_WIDTH, QR_CARD_BASE_HEIGHT);

  // 1. Replace inner QR placeholder box (x: 199..487, y: 388..658) preserving fiery orange border
  ctx.fillStyle = '#140f0c';
  ctx.fillRect(199, 388, 288, 270);

  // High-contrast crisp white rounded container centered inside the fiery frame for instant scanning
  const qrBoxSize = 248;
  const qrBoxX = Math.round(199 + (288 - qrBoxSize) / 2); // 219
  const qrBoxY = Math.round(388 + (270 - qrBoxSize) / 2); // 399
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 12;
  drawRoundedRectPath(ctx, qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 12);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();

  // Draw scannable QR code cleanly inside white panel
  const qrPad = 6;
  ctx.drawImage(qrImg, qrBoxX + qrPad, qrBoxY + qrPad, qrBoxSize - qrPad * 2, qrBoxSize - qrPad * 2);

  // 2. Paint MESA N° value inside left riveted steel plate (symmetrical 219x82 recessed panel)
  paintSteelValuePlate(ctx, 95, 756, 219, 82);
  const tableDisplay = formatTableCardDisplayNumber(input.serviceType);
  const tableFontSize = tableDisplay.length <= 3 ? 60 : tableDisplay.length <= 6 ? 42 : 31;
  drawEmbossedPlateText(
    ctx,
    tableDisplay,
    204.5,
    798,
    196,
    tableFontSize,
    '"Oswald", "Arial Black", "Segoe UI", sans-serif'
  );

  // 3. Paint NIP DE ACCESO value inside right riveted steel plate (symmetrical 219x82 recessed panel)
  paintSteelValuePlate(ctx, 373, 756, 219, 82);
  const cleanPin = (input.pin || '0000').replace(/[^0-9]/g, '').padStart(4, '0').slice(0, 4);
  const spacedPin = cleanPin.split('').join(' ');
  drawEmbossedPlateText(
    ctx,
    spacedPin,
    482.5,
    798,
    198,
    52,
    '"JetBrains Mono", "Consolas", "Courier New", monospace'
  );

  // 4. Optional Wi-Fi credentials neatly placed above the template's bottom underlines
  const cleanWifiName = (input.wifiName || '').trim().slice(0, 24);
  const cleanWifiPass = (input.wifiPassword || '').trim().slice(0, 24);
  if (cleanWifiName || cleanWifiPass) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#f8e6c4';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
    ctx.shadowBlur = 3;

    const fitSmallText = (val: string, cx: number, maxW: number) => {
      let sz = 14;
      while (sz > 9) {
        ctx.font = `600 ${sz}px "Plus Jakarta Sans", "Segoe UI", sans-serif`;
        if (ctx.measureText(val).width <= maxW) break;
        sz -= 1;
      }
      ctx.fillText(val, cx, 972);
    };

    if (cleanWifiName) {
      fitSmallText(cleanWifiName, 191, 94);
    }
    if (cleanWifiPass) {
      fitSmallText(cleanWifiPass, 355, 86);
    }
    ctx.restore();
  }

  return canvas.toDataURL('image/png');
}

function triggerBrowserPngDownload(dataUrl: string, filename: string): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * Generates and immediately downloads/saves the branded PNG Table Card.
 * - In Electron Desktop: saves silently to "Descargas\Tarjetas QR LA OBRERA\<filename>" via IPC.
 * - In Web Browser: triggers instant PNG file download.
 */
export async function downloadQrTableCardImage(
  input: QrCardRenderInput
): Promise<QrCardDownloadResult> {
  const filename = buildQrCardFilename(input.serviceType, input.pin);
  try {
    const dataUrl = await renderQrTableCardDataUrl(input);
    const bridge = typeof window !== 'undefined' ? window.obreraDesktop : undefined;

    if (bridge?.files?.saveQrCardImage) {
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const saved = await bridge.files.saveQrCardImage(filename, base64);
      if (saved.ok) {
        return {
          ok: true,
          filename: saved.filename || filename,
          savedPath: saved.savedPath,
          folderPath: saved.folderPath,
          dataUrl,
        };
      }
    }

    triggerBrowserPngDownload(dataUrl, filename);
    return { ok: true, filename, dataUrl };
  } catch (err) {
    return {
      ok: false,
      filename,
      error: err instanceof Error ? err.message : 'No se pudo generar la imagen de la tarjeta QR.',
    };
  }
}
