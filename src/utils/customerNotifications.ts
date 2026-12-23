import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  getMessaging,
  getToken,
  isSupported as isMessagingSupported,
  onMessage,
  type MessagePayload,
} from 'firebase/messaging';
import { db, firebaseApp, FIREBASE_VAPID_KEY } from '../firebasePublic';
import { DELIVERY_SERVICE_TYPE, TAKEOUT_SERVICE_TYPE, type ServiceType, type TableId } from '../types/pos';
import { formatTicketNumber } from './posCalculations';

export type CustomerNotificationPermission = NotificationPermission | 'unsupported';
export type CustomerNotificationMode = 'web-push' | 'browser-sw' | 'none';

export interface CustomerNotificationCopy {
  title: string;
  body: string;
  tag: string;
}

export function buildOrderReadyNotificationCopy(params: {
  orderId?: string;
  folio?: string;
  serviceType: ServiceType;
  ticketNumber?: number;
}): CustomerNotificationCopy {
  const ficha = formatTicketNumber(params.ticketNumber);
  const title = ficha
    ? `¡Tu pedido Ficha ${ficha} está listo!`
    : params.folio
      ? `¡Tu pedido ${params.folio} está listo!`
      : '¡Tu pedido de LA OBRERA está listo!';

  let body: string;
  if (params.serviceType === DELIVERY_SERVICE_TYPE) {
    body = ficha
      ? `Tu pedido a domicilio (${ficha}) ya salió de cocina y está listo para envío.`
      : 'Tu pedido a domicilio ya salió de cocina y está listo para envío.';
  } else if (params.serviceType === TAKEOUT_SERVICE_TYPE) {
    body = ficha
      ? `Tu pedido para llevar (${ficha}) ya está listo para recoger en barra.`
      : 'Tu pedido para llevar ya está listo para recoger en barra.';
  } else {
    body = ficha
      ? `Tu pedido (${ficha}) ya salió de cocina y va hacia ${params.serviceType}.`
      : `Tu pedido ya salió de cocina y va hacia ${params.serviceType}.`;
  }

  return {
    title,
    body,
    tag: params.orderId ? `la-obrera-ready-${params.orderId}` : `la-obrera-ready-${params.serviceType}`,
  };
}

export function isBrowserNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function getBrowserNotificationPermission(): CustomerNotificationPermission {
  if (!isBrowserNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

export function isSecureNotificationContext(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.isSecureContext) return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

export async function registerCustomerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !isSecureNotificationContext()
  ) {
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
      scope: '/',
    });
    await navigator.serviceWorker.ready;
    return reg;
  } catch {
    return null;
  }
}

export function playCustomerReadyChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [587.33, 880, 1046.5];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + idx * 0.14;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.09, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.25);
      if (idx === notes.length - 1) {
        osc.onended = () => {
          void ctx.close().catch(() => undefined);
        };
      }
    });
  } catch {
    // Ignore autoplay restrictions
  }
}

export async function triggerLocalOrderReadyAlert(params: {
  orderId?: string;
  folio?: string;
  serviceType: ServiceType;
  ticketNumber?: number;
  url?: string;
}): Promise<boolean> {
  playCustomerReadyChime();
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate([220, 100, 220, 100, 320]);
    }
  } catch {
    // Ignore unsupported vibration
  }

  if (!isBrowserNotificationSupported() || Notification.permission !== 'granted') {
    return false;
  }

  const copy = buildOrderReadyNotificationCopy(params);
  const targetUrl = params.url || (typeof window !== 'undefined' ? window.location.href : '/');

  try {
    const reg = await registerCustomerServiceWorker();
    if (reg && typeof reg.showNotification === 'function') {
      await reg.showNotification(copy.title, {
        body: copy.body,
        icon: '/icon.png',
        badge: '/icon.png',
        tag: copy.tag,
        requireInteraction: true,
        data: {
          url: targetUrl,
          orderId: params.orderId || '',
          ticketNumber: params.ticketNumber ? String(params.ticketNumber) : '',
        },
      });
      return true;
    }
  } catch {
    // Fall back to direct Notification constructor below
  }

  try {
    new Notification(copy.title, {
      body: copy.body,
      icon: '/icon.png',
      tag: copy.tag,
    });
    return true;
  } catch {
    return false;
  }
}

export interface SubscribeOrderPushInput {
  targetType: 'table' | 'order';
  tableId?: TableId;
  sessionToken?: string;
  orderId?: string;
  trackingToken?: string;
  serviceType: ServiceType;
  ticketNumber?: number;
}

export interface SubscribeOrderPushResult {
  ok: boolean;
  permission: CustomerNotificationPermission;
  mode: CustomerNotificationMode;
  message: string;
}

function makeSubId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `sub-${Date.now()}-${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

const NOTIF_DEDUPE_PREFIX = 'la-obrera:push-sub:v1:';

export async function subscribeCustomerOrderNotifications(
  input: SubscribeOrderPushInput
): Promise<SubscribeOrderPushResult> {
  if (!isBrowserNotificationSupported()) {
    return {
      ok: false,
      permission: 'unsupported',
      mode: 'none',
      message: 'Este navegador no soporta notificaciones nativas; mantén esta pantalla para ver el estado en vivo.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = Notification.permission;
    }
  }

  if (permission !== 'granted') {
    return {
      ok: false,
      permission,
      mode: 'none',
      message:
        permission === 'denied'
          ? 'Bloqueaste las notificaciones en tu navegador. Actívalas en los ajustes del sitio para recibir avisos automáticos.'
          : 'Acepta el permiso de notificaciones para avisarte automáticamente cuando tu pedido esté listo.',
    };
  }

  const swReg = await registerCustomerServiceWorker();

  // Attempt full background Web Push (FCM) so notifications arrive EVEN AFTER the customer closes the page
  if (swReg && FIREBASE_VAPID_KEY) {
    try {
      const supported = await isMessagingSupported();
      if (supported) {
        const messaging = getMessaging(firebaseApp);
        const fcmToken = await getToken(messaging, {
          vapidKey: FIREBASE_VAPID_KEY,
          serviceWorkerRegistration: swReg,
        });

        if (fcmToken && fcmToken.length >= 20) {
          const targetKey =
            input.targetType === 'table'
              ? `table:${input.tableId}:${input.sessionToken}`
              : `order:${input.orderId}:${input.trackingToken}`;
          const storageKey = `${NOTIF_DEDUPE_PREFIX}${targetKey}`;
          const alreadySavedToken =
            typeof window !== 'undefined' ? window.localStorage.getItem(storageKey) : null;

          if (alreadySavedToken !== fcmToken) {
            const subId = makeSubId();
            const docData: Record<string, unknown> = {
              subId,
              targetType: input.targetType,
              serviceType: input.serviceType,
              fcmToken,
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            if (input.targetType === 'table' && input.tableId && input.sessionToken) {
              docData.tableId = input.tableId;
              docData.sessionToken = input.sessionToken;
            }
            if (input.targetType === 'order' && input.orderId && input.trackingToken) {
              docData.orderId = input.orderId;
              docData.trackingToken = input.trackingToken;
            }
            if (input.ticketNumber && Number.isInteger(input.ticketNumber) && input.ticketNumber >= 1) {
              docData.ticketNumber = input.ticketNumber;
            }

            await setDoc(doc(db, 'order_notifications', subId), docData);
            if (typeof window !== 'undefined') {
              window.localStorage.setItem(storageKey, fcmToken);
            }
          }

          return {
            ok: true,
            permission: 'granted',
            mode: 'web-push',
            message:
              '¡Aviso Push automático activado! Te notificaremos cuando tu pedido esté listo aunque cierres esta página.',
          };
        }
      }
    } catch {
      // Fall back gracefully to local Service Worker notification mode
    }
  }

  return {
    ok: true,
    permission: 'granted',
    mode: 'browser-sw',
    message:
      '¡Aviso automático activado! Recibirás notificación y sonido en cuanto tu pedido esté listo.',
  };
}

/**
 * Listens for real-time Firebase Cloud Messaging (FCM) push payloads while the web app
 * is open in the foreground, triggering sound + local notification automatically.
 */
export async function listenForegroundPushNotifications(
  onPayload?: (payload: MessagePayload) => void
): Promise<() => void> {
  if (typeof window === 'undefined') return () => undefined;
  try {
    const supported = await isMessagingSupported();
    if (!supported) return () => undefined;
    const messaging = getMessaging(firebaseApp);
    return onMessage(messaging, (payload) => {
      const data = payload.data || {};
      const parsedTicket = data.ticketNumber ? Number.parseInt(data.ticketNumber, 10) : undefined;
      void triggerLocalOrderReadyAlert({
        orderId: data.orderId,
        folio: data.folio,
        serviceType: data.serviceType || 'Mesa',
        ticketNumber:
          parsedTicket && Number.isInteger(parsedTicket) && parsedTicket >= 1
            ? parsedTicket
            : undefined,
        url: data.url || window.location.href,
      });
      if (onPayload) {
        onPayload(payload);
      }
    });
  } catch {
    return () => undefined;
  }
}
