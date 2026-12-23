import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, CheckCircle2, ChefHat, Clock, Sparkles, Truck } from 'lucide-react';
import { doc, onSnapshot, Timestamp } from 'firebase/firestore';
import { db } from '../firebasePublic';
import {
  DELIVERY_SERVICE_TYPE,
  TAKEOUT_SERVICE_TYPE,
  type OrderStatus,
  type OrderTrackingInfo,
} from '../types/pos';
import {
  getBrowserNotificationPermission,
  listenForegroundPushNotifications,
  registerCustomerServiceWorker,
  subscribeCustomerOrderNotifications,
  triggerLocalOrderReadyAlert,
  type CustomerNotificationMode,
  type CustomerNotificationPermission,
} from '../utils/customerNotifications';
import { formatMXN, formatTicketNumber, ORDER_STATUS_META } from '../utils/posCalculations';
import { BrandLogo } from './BrandLogo';

interface OrderTrackingPortalProps {
  orderId: string;
  trackingToken: string;
  fallbackTableId?: string;
}

function tsToMs(value: unknown, fallback: number = Date.now()): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

const STEPS = [
  { key: 'pending', label: 'Recibido' },
  { key: 'preparing', label: 'En Cocina' },
  { key: 'ready', label: '¡Listo!' },
  { key: 'served', label: 'Entregado' },
  { key: 'paid', label: 'Completado' },
] as const;

export const OrderTrackingPortal: React.FC<OrderTrackingPortalProps> = ({
  orderId,
  trackingToken,
  fallbackTableId,
}) => {
  const [tracking, setTracking] = useState<OrderTrackingInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [notifPermission, setNotifPermission] = useState<CustomerNotificationPermission>(
    getBrowserNotificationPermission
  );
  const [notifMode, setNotifMode] = useState<CustomerNotificationMode>('none');
  const [notifFeedback, setNotifFeedback] = useState<string | null>(null);
  const [enablingNotif, setEnablingNotif] = useState<boolean>(false);

  const prevStatusRef = useRef<OrderStatus | null>(null);
  const notifiedKeyRef = useRef<string>('');

  useEffect(() => {
    document.title = 'Seguimiento de Pedido — LA OBRERA Grill Asadero';
    void registerCustomerServiceWorker();
    let active = true;
    let unsubPush: (() => void) | null = null;
    void listenForegroundPushNotifications().then((unsub) => {
      if (active) {
        unsubPush = unsub;
      } else {
        unsub();
      }
    });
    return () => {
      active = false;
      if (unsubPush) unsubPush();
    };
  }, []);

  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'order_tracking', orderId),
      (snap) => {
        setLoading(false);
        if (!snap.exists()) {
          setTracking(null);
          setErrorMsg('No encontramos este pedido o el enlace expiró.');
          return;
        }
        const d = snap.data();
        if (String(d.trackingToken || '') !== trackingToken) {
          setTracking(null);
          setErrorMsg('El enlace de seguimiento no es válido.');
          return;
        }
        setErrorMsg(null);
        const nextInfo: OrderTrackingInfo = {
          orderId,
          trackingToken: String(d.trackingToken || ''),
          folio: String(d.folio || ''),
          ticketNumber:
            typeof d.ticketNumber === 'number' && Number.isInteger(d.ticketNumber) && d.ticketNumber >= 1
              ? d.ticketNumber
              : undefined,
          serviceType: String(d.serviceType || 'Pedido'),
          orderStatus: (d.orderStatus || 'pending') as OrderStatus,
          itemsCount: Number(d.itemsCount || 1),
          subtotal: Number(d.subtotal || 0),
          updatedAtMs: tsToMs(d.updatedAt),
        };
        setTracking(nextInfo);

        const readyKey = `${nextInfo.orderId}:${nextInfo.updatedAtMs}`;
        if (
          nextInfo.orderStatus === 'ready' &&
          prevStatusRef.current !== 'ready' &&
          notifiedKeyRef.current !== readyKey
        ) {
          notifiedKeyRef.current = readyKey;
          void triggerLocalOrderReadyAlert({
            orderId: nextInfo.orderId,
            folio: nextInfo.folio,
            serviceType: nextInfo.serviceType,
            ticketNumber: nextInfo.ticketNumber,
            url: typeof window !== 'undefined' ? window.location.href : '/',
          });
        }
        prevStatusRef.current = nextInfo.orderStatus;
      },
      () => {
        if (fallbackTableId) {
          fallbackUnsub = onSnapshot(
            doc(db, 'table_qr_status', fallbackTableId),
            (tableSnap) => {
              setLoading(false);
              if (!tableSnap.exists()) {
                setTracking(null);
                setErrorMsg('No encontramos este pedido o el enlace expiró.');
                return;
              }
              const td = tableSnap.data();
              if (td.activeOrderId && String(td.activeOrderId) !== orderId) {
                setTracking(null);
                setErrorMsg('Este pedido ya concluyó o cambió en la mesa.');
                return;
              }
              const rawStatus = String(td.orderStatus || 'pending');
              const mappedStatus: OrderStatus =
                rawStatus === 'idle' ? 'pending' : (rawStatus as OrderStatus);
              setErrorMsg(null);
              const nextInfo: OrderTrackingInfo = {
                orderId,
                trackingToken,
                folio: String(td.folio || ''),
                ticketNumber:
                  typeof td.ticketNumber === 'number' &&
                  Number.isInteger(td.ticketNumber) &&
                  td.ticketNumber >= 1
                    ? td.ticketNumber
                    : undefined,
                serviceType: String(td.serviceType || 'Mesa'),
                orderStatus: mappedStatus,
                itemsCount: 1,
                subtotal: Number(td.subtotal || 0),
                updatedAtMs: tsToMs(td.updatedAt),
              };
              setTracking(nextInfo);

              const readyKey = `${nextInfo.orderId}:${nextInfo.updatedAtMs}`;
              if (
                nextInfo.orderStatus === 'ready' &&
                prevStatusRef.current !== 'ready' &&
                notifiedKeyRef.current !== readyKey
              ) {
                notifiedKeyRef.current = readyKey;
                void triggerLocalOrderReadyAlert({
                  orderId: nextInfo.orderId,
                  folio: nextInfo.folio,
                  serviceType: nextInfo.serviceType,
                  ticketNumber: nextInfo.ticketNumber,
                  url: typeof window !== 'undefined' ? window.location.href : '/',
                });
              }
              prevStatusRef.current = nextInfo.orderStatus;
            },
            () => {
              setLoading(false);
              setErrorMsg(
                'No se pudo conectar con el seguimiento del pedido. Verifica tu conexión.'
              );
            }
          );
          return;
        }
        setLoading(false);
        setErrorMsg('No se pudo conectar con el seguimiento del pedido. Verifica tu conexión.');
      }
    );

    let fallbackUnsub: (() => void) | null = null;
    return () => {
      unsub();
      if (fallbackUnsub) fallbackUnsub();
    };
  }, [orderId, trackingToken, fallbackTableId]);

  // Auto-register push subscription once tracking loads if permission was already granted
  useEffect(() => {
    if (!tracking || getBrowserNotificationPermission() !== 'granted') return;
    void subscribeCustomerOrderNotifications({
      targetType: 'order',
      orderId: tracking.orderId,
      trackingToken: tracking.trackingToken,
      serviceType: tracking.serviceType,
      ticketNumber: tracking.ticketNumber,
    }).then((res) => {
      setNotifPermission(res.permission);
      if (res.ok) setNotifMode(res.mode);
    });
  }, [tracking?.orderId, tracking?.trackingToken, tracking?.serviceType, tracking?.ticketNumber]);

  const handleEnableNotifications = async () => {
    if (!tracking || enablingNotif) return;
    setEnablingNotif(true);
    setNotifFeedback(null);
    try {
      const res = await subscribeCustomerOrderNotifications({
        targetType: 'order',
        orderId: tracking.orderId,
        trackingToken: tracking.trackingToken,
        serviceType: tracking.serviceType,
        ticketNumber: tracking.ticketNumber,
      });
      setNotifPermission(res.permission);
      setNotifMode(res.mode);
      setNotifFeedback(res.message);
    } finally {
      setEnablingNotif(false);
    }
  };

  const fichaLabel = formatTicketNumber(tracking?.ticketNumber);
  const stepIdx = tracking ? STEPS.findIndex((s) => s.key === tracking.orderStatus) : -1;
  const isDelivery = tracking?.serviceType === DELIVERY_SERVICE_TYPE;
  const isTakeout = tracking?.serviceType === TAKEOUT_SERVICE_TYPE;

  return (
    <div className="min-h-screen bg-[#0e0c0b] text-[#f5efe6] flex flex-col">
      <header className="sticky top-0 z-30 bg-[#0e0c0b]/95 backdrop-blur-md border-b border-stone-800">
        <div className="max-w-lg mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BrandLogo className="w-8 h-8 shrink-0" />
            <div className="min-w-0">
              <p className="font-display font-bold text-sm tracking-wider text-white truncate">
                LA OBRERA GRILL ASADERO
              </p>
              <p className="text-[11px] text-amber-400 truncate">
                Seguimiento de Pedido en Tiempo Real
              </p>
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-lg w-full mx-auto px-4 py-6 space-y-5">
        {loading ? (
          <div className="bg-[#161210] border border-stone-800 rounded-2xl p-8 text-center space-y-2">
            <Clock className="w-7 h-7 text-amber-400 mx-auto animate-pulse" />
            <p className="text-sm text-stone-300">Cargando estado de tu pedido...</p>
          </div>
        ) : errorMsg || !tracking ? (
          <div className="bg-[#161210] border border-red-800/70 rounded-2xl p-6 text-center space-y-2">
            <p className="text-sm font-semibold text-red-200">
              {errorMsg || 'Pedido no disponible.'}
            </p>
            <p className="text-xs text-stone-400">
              Si tienes dudas sobre tu pedido, comunícate directamente con LA OBRERA Grill Asadero.
            </p>
          </div>
        ) : (
          <>
            {/* Prominent Random Shift Ticket Number (Ficha) Card */}
            <section className="bg-[#161210] border border-stone-800 rounded-2xl p-6 text-center space-y-3">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#1f1a17] border border-stone-700 text-xs font-semibold text-amber-300">
                {isDelivery ? (
                  <Truck className="w-3.5 h-3.5" />
                ) : (
                  <ChefHat className="w-3.5 h-3.5" />
                )}
                <span>{tracking.serviceType}</span>
              </div>

              {fichaLabel && (
                <div className="space-y-0.5">
                  <p className="text-[11px] uppercase tracking-widest text-stone-400">
                    Tu Ficha de Pedido
                  </p>
                  <p className="font-mono-tabular text-5xl font-extrabold text-amber-400 tracking-wider">
                    {fichaLabel}
                  </p>
                </div>
              )}

              <p className="text-xs text-stone-400">
                Folio <strong className="text-stone-200 font-mono-tabular">{tracking.folio}</strong> ·{' '}
                {tracking.itemsCount} {tracking.itemsCount === 1 ? 'platillo' : 'platillos'} ·{' '}
                <strong className="text-white font-mono-tabular">
                  {formatMXN(tracking.subtotal)}
                </strong>
              </p>

              {/* Ready Banner */}
              {tracking.orderStatus === 'ready' && (
                <div
                  role="alert"
                  className="p-4 rounded-xl bg-emerald-950/75 border-2 border-emerald-500 text-left space-y-1"
                >
                  <p className="font-heading text-lg uppercase tracking-wide text-white flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-emerald-300 shrink-0" />
                    <span>¡Tu pedido ya está listo!</span>
                  </p>
                  <p className="text-xs text-emerald-200">
                    {isDelivery
                      ? 'Tu orden salió de cocina y está lista para envío a tu domicilio.'
                      : isTakeout
                        ? 'Tu orden para llevar ya está lista para recoger en barra.'
                        : `Tu orden ya salió de cocina hacia ${tracking.serviceType}.`}
                  </p>
                </div>
              )}

              {/* Live Stepper */}
              {tracking.orderStatus !== 'cancelled' ? (
                <div className="pt-2 space-y-2">
                  <div className="grid grid-cols-5 gap-1.5">
                    {STEPS.map((step, idx) => {
                      const done = stepIdx >= idx;
                      return (
                        <div key={step.key} className="space-y-1 text-center">
                          <div
                            className={`h-2 rounded-full transition-all ${
                              done ? 'bg-orange-500' : 'bg-stone-800'
                            }`}
                          />
                          <p
                            className={`text-[10px] leading-tight ${
                              done ? 'text-stone-100 font-semibold' : 'text-stone-500'
                            }`}
                          >
                            {step.label}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                  <p
                    className={`text-xs font-semibold ${ORDER_STATUS_META[tracking.orderStatus].colorClass}`}
                  >
                    Estado actual: {ORDER_STATUS_META[tracking.orderStatus].label}
                  </p>
                </div>
              ) : (
                <p className="text-xs font-semibold text-red-400">
                  Este pedido fue cancelado por el restaurante.
                </p>
              )}
            </section>

            {/* Automatic Closed-Page Push Notification Card */}
            {tracking.orderStatus !== 'paid' &&
              tracking.orderStatus !== 'cancelled' &&
              notifPermission !== 'unsupported' && (
                <section
                  className={`rounded-2xl border p-5 space-y-3 ${
                    notifPermission === 'granted' && notifMode !== 'none'
                      ? 'bg-emerald-950/40 border-emerald-700/70'
                      : 'bg-[#161210] border-orange-500/70'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {notifPermission === 'granted' && notifMode !== 'none' ? (
                      <BellRing className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <Bell className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                    )}
                    <div className="space-y-1">
                      <h2 className="font-heading text-base uppercase tracking-wide text-white">
                        {notifPermission === 'granted' && notifMode === 'web-push'
                          ? 'Aviso automático activo (aunque cierres la página)'
                          : notifPermission === 'granted' && notifMode === 'browser-sw'
                            ? 'Notificación automática activada'
                            : 'Activa tu aviso automático cuando esté listo'}
                      </h2>
                      <p className="text-xs text-stone-300 leading-relaxed">
                        {notifFeedback ||
                          'En cuanto Cocina termine tu pedido te enviaremos una notificación automática, sin importar si ya cerraste esta página.'}
                      </p>
                    </div>
                  </div>

                  {notifPermission === 'granted' && notifMode === 'web-push' ? (
                    <div className="flex items-center gap-2 text-xs text-emerald-300 font-semibold">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>Listo · Ya puedes cerrar esta pestaña con tranquilidad.</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={enablingNotif}
                      onClick={() => void handleEnableNotifications()}
                      className="w-full py-3 px-4 rounded-xl bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer transition"
                    >
                      <Bell className="w-4 h-4 shrink-0" />
                      <span>
                        {enablingNotif
                          ? 'Activando notificaciones...'
                          : 'Activar Aviso Automático'}
                      </span>
                    </button>
                  )}
                </section>
              )}
          </>
        )}
      </main>

      <footer className="border-t border-stone-800/70 py-4 px-4 text-center text-xs text-stone-500">
        LA OBRERA Grill Asadero · Sabor, Fuego y Pasión · Desde 1996
      </footer>
    </div>
  );
};
