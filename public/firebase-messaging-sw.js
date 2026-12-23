/* eslint-disable no-undef */
/**
 * LA OBRERA Grill Asadero — Service Worker for Background Order-Ready Notifications
 * Handles Web Push (FCM) messages even after the customer closes the browser page,
 * plus foreground/background notification clicks and local SW notification triggers.
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function buildNotificationFromPayload(raw) {
  const payload = raw && typeof raw === 'object' ? raw : {};
  const notif = payload.notification && typeof payload.notification === 'object' ? payload.notification : {};
  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};

  const ficha = data.ticketNumber ? `Ficha #${String(data.ticketNumber).padStart(2, '0')}` : '';
  const serviceType = data.serviceType || '';
  const defaultTitle = ficha
    ? `¡Tu pedido ${ficha} está listo!`
    : '¡Tu pedido de LA OBRERA está listo!';
  const defaultBody =
    serviceType === 'Servicio a Domicilio'
      ? 'Tu pedido a domicilio ya salió de cocina y está listo para envío.'
      : serviceType === 'Para Llevar'
        ? 'Tu pedido para llevar ya está listo para recoger.'
        : serviceType
          ? `Tu orden para ${serviceType} ya está lista en cocina.`
          : 'Tu orden de LA OBRERA Grill Asadero ya está lista.';

  const title = notif.title || data.title || defaultTitle;
  const body = notif.body || data.body || defaultBody;
  const targetUrl = data.url || notif.click_action || '/';
  const tag = data.tag || (data.orderId ? `la-obrera-ready-${data.orderId}` : 'la-obrera-order-ready');

  return {
    title,
    options: {
      body,
      icon: '/icon.png',
      badge: '/icon.png',
      tag,
      renotify: true,
      requireInteraction: true,
      vibrate: [220, 100, 220, 100, 320],
      data: {
        url: targetUrl,
        orderId: data.orderId || '',
        ticketNumber: data.ticketNumber || '',
      },
    },
  };
}

// Background Web Push (Firebase Cloud Messaging / Push API) — runs even when all tabs are closed!
self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { notification: { body: event.data.text() } };
      } catch {
        payload = {};
      }
    }
  }
  const { title, options } = buildNotificationFromPayload(payload);
  event.waitUntil(self.registration.showNotification(title, options));
});

// Direct notification trigger from active page via Service Worker registration
self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'SHOW_ORDER_READY_NOTIFICATION') {
    const { title, options } = buildNotificationFromPayload(msg.payload || {});
    event.waitUntil(self.registration.showNotification(title, options));
  }
});

// Tap notification -> focus existing tracking tab or open the customer's order tracking URL
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client && client.url.includes(self.location.origin)) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

// Keep push subscription active if browser rotates keys in the background
self.addEventListener('pushsubscriptionchange', (event) => {
  const oldSub = event.oldSubscription;
  if (!oldSub || !oldSub.options || !self.registration.pushManager) return;
  event.waitUntil(
    self.registration.pushManager
      .subscribe(oldSub.options)
      .then((newSub) =>
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
          for (const client of clients) {
            client.postMessage({
              type: 'PUSH_SUBSCRIPTION_CHANGED',
              endpoint: newSub.endpoint,
            });
          }
        })
      )
      .catch(() => undefined)
  );
});
