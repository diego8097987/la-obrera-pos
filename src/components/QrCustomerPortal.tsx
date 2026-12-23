import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  CheckCircle2,
  ChefHat,
  Clock,
  KeyRound,
  Minus,
  Plus,
  Search,
  Send,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Users,
  Utensils,
} from 'lucide-react';
import { doc, onSnapshot, serverTimestamp, setDoc, Timestamp } from 'firebase/firestore';
import { INITIAL_MENU_ITEMS, MENU_CATEGORIES } from '../data/menuCatalog';
import { db } from '../firebasePublic';
import type {
  MenuCategoryId,
  MenuItem,
  QrOrderRequestItem,
  ServiceType,
  TableId,
  TableQrStatus,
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
import {
  formatMXN,
  formatTicketNumber,
  MAX_LINE_NOTES_LENGTH,
  MAX_ORDER_NOTES_LENGTH,
  ORDER_STATUS_META,
  roundMoney,
  sanitizeText,
} from '../utils/posCalculations';
import {
  serviceTypeFromTableId,
  validateQrSubmissionClient,
} from '../utils/qrOrdering';
import { BrandLogo } from './BrandLogo';

interface QrCustomerPortalProps {
  tableId: TableId;
  initialToken: string;
  initialServiceType?: ServiceType;
}

interface CartEntry {
  dish: MenuItem;
  qty: number;
  notes: string;
  isShared: boolean;
}

function tsToMs(value: unknown, fallback: number = Date.now()): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

function makeRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `qrreq-${Date.now()}-${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

const KDS_STEPS = [
  { key: 'pending', label: 'Recibido' },
  { key: 'preparing', label: 'En Cocina' },
  { key: 'ready', label: 'Listo' },
  { key: 'served', label: 'Servido' },
  { key: 'paid', label: 'Pagado' },
] as const;

export const QrCustomerPortal: React.FC<QrCustomerPortalProps> = ({
  tableId,
  initialToken,
  initialServiceType,
}) => {
  const fallbackServiceType = initialServiceType || serviceTypeFromTableId(tableId) || 'Mesa 1';

  const [catalog, setCatalog] = useState<MenuItem[]>(INITIAL_MENU_ITEMS);
  const [tableStatus, setTableStatus] = useState<TableQrStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState<boolean>(true);

  const [selectedCategory, setSelectedCategory] = useState<MenuCategoryId | 'all'>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [showCheckout, setShowCheckout] = useState<boolean>(false);

  const [dinerName, setDinerName] = useState<string>('');
  const [pin, setPin] = useState<string>('');
  const [splitSharedEqually, setSplitSharedEqually] = useState<boolean>(true);
  const [orderNotes, setOrderNotes] = useState<string>('');
  const [autoNotifyOnSubmit, setAutoNotifyOnSubmit] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Customer Push / Service Worker Notification State
  const [notifPermission, setNotifPermission] = useState<CustomerNotificationPermission>(
    getBrowserNotificationPermission
  );
  const [notifMode, setNotifMode] = useState<CustomerNotificationMode>('none');
  const [notifFeedback, setNotifFeedback] = useState<string | null>(null);
  const [enablingNotif, setEnablingNotif] = useState<boolean>(false);
  const lastNotifiedReadyKeyRef = useRef<string>('');
  const prevOrderStatusRef = useRef<string>('idle');

  const serviceType = tableStatus?.serviceType || fallbackServiceType;

  useEffect(() => {
    document.title = `Menú Digital · ${serviceType} — LA OBRERA Grill Asadero`;
  }, [serviceType]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  // Register Service Worker early, listen for real-time foreground push, and auto-subscribe if granted
  useEffect(() => {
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
    if (getBrowserNotificationPermission() === 'granted' && initialToken) {
      void subscribeCustomerOrderNotifications({
        targetType: 'table',
        tableId,
        sessionToken: initialToken,
        serviceType: fallbackServiceType,
      }).then((res) => {
        setNotifPermission(res.permission);
        if (res.ok) setNotifMode(res.mode);
      });
    }
    return () => {
      active = false;
      if (unsubPush) unsubPush();
    };
  }, [tableId, initialToken, fallbackServiceType]);

  useEffect(() => {
    if (!showCheckout) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        setShowCheckout(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showCheckout, submitting]);

  // 1-document real-time listener for public menu catalog (live 86/price updates)
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'public_menu', 'catalog'),
      (snap) => {
        if (!snap.exists()) return;
        const rawItems = snap.data().items;
        if (Array.isArray(rawItems) && rawItems.length > 0) {
          const parsed: MenuItem[] = rawItems
            .filter((it) => it && typeof it.id === 'string' && typeof it.name === 'string')
            .map((it) => ({
              id: String(it.id),
              categoryId: (it.categoryId || 'individual') as MenuCategoryId,
              name: String(it.name),
              desc: String(it.desc || ''),
              price: Number(it.price || 0),
              available: Boolean(it.available),
              station: (it.station || 'parrilla') as MenuItem['station'],
            }));
          if (parsed.length > 0) {
            setCatalog(parsed);
          }
        }
      },
      () => {
        // Fallback silently to bundled INITIAL_MENU_ITEMS for resilient mobile UX
      }
    );
    return () => unsub();
  }, []);

  // Single-document real-time listener for non-sensitive table KDS status (zero PII, zero PIN/token)
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'table_qr_status', tableId),
      (snap) => {
        setStatusLoading(false);
        if (!snap.exists()) {
          setTableStatus(null);
          return;
        }
        const d = snap.data();
        const nextStatus: TableQrStatus = {
          tableId,
          serviceType: (d.serviceType || fallbackServiceType) as ServiceType,
          active: Boolean(d.active),
          activeOrderId: d.activeOrderId ? String(d.activeOrderId) : undefined,
          folio: d.folio ? String(d.folio) : undefined,
          ticketNumber:
            typeof d.ticketNumber === 'number' && Number.isInteger(d.ticketNumber) && d.ticketNumber >= 1
              ? d.ticketNumber
              : undefined,
          orderStatus: (d.orderStatus || 'idle') as TableQrStatus['orderStatus'],
          subtotal: Number(d.subtotal || 0),
          expiresAtMs: Number(d.expiresAtMs || 0),
          updatedAtMs: tsToMs(d.updatedAt),
        };
        setTableStatus(nextStatus);

        // Trigger local SW notification + chime + vibration when order transitions to READY
        const readyKey = `${nextStatus.activeOrderId || nextStatus.folio || tableId}:${nextStatus.updatedAtMs}`;
        if (
          nextStatus.orderStatus === 'ready' &&
          prevOrderStatusRef.current !== 'ready' &&
          lastNotifiedReadyKeyRef.current !== readyKey
        ) {
          lastNotifiedReadyKeyRef.current = readyKey;
          void triggerLocalOrderReadyAlert({
            orderId: nextStatus.activeOrderId,
            folio: nextStatus.folio,
            serviceType: nextStatus.serviceType,
            ticketNumber: nextStatus.ticketNumber,
            url: typeof window !== 'undefined' ? window.location.href : '/',
          });
        }
        prevOrderStatusRef.current = nextStatus.orderStatus;
      },
      () => {
        setStatusLoading(false);
      }
    );
    return () => unsub();
  }, [tableId, fallbackServiceType]);

  const catalogById = useMemo(
    () => new Map(catalog.map((item) => [item.id, item])),
    [catalog]
  );

  // Keep cart prices/availability synchronized with live catalog
  const liveCart = useMemo(
    () =>
      cart.map((entry) => {
        const liveDish = catalogById.get(entry.dish.id);
        return liveDish ? { ...entry, dish: liveDish } : entry;
      }),
    [cart, catalogById]
  );

  const filteredMenu = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return catalog.filter((item) => {
      if (!q && selectedCategory !== 'all' && item.categoryId !== selectedCategory) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q);
    });
  }, [catalog, selectedCategory, searchTerm]);

  const totalItemsCount = useMemo(
    () => liveCart.reduce((sum, entry) => sum + entry.qty, 0),
    [liveCart]
  );

  const estimatedSubtotal = useMemo(
    () => roundMoney(liveCart.reduce((sum, entry) => sum + entry.dish.price * entry.qty, 0)),
    [liveCart]
  );

  const sharedSubtotal = useMemo(
    () =>
      roundMoney(
        liveCart.filter((e) => e.isShared).reduce((sum, e) => sum + e.dish.price * e.qty, 0)
      ),
    [liveCart]
  );

  const personalSubtotal = useMemo(
    () => roundMoney(estimatedSubtotal - sharedSubtotal),
    [estimatedSubtotal, sharedSubtotal]
  );

  const sessionExpired = Boolean(
    tableStatus && tableStatus.expiresAtMs > 0 && tableStatus.expiresAtMs <= nowMs
  );
  const isTableActive = Boolean(tableStatus?.active && !sessionExpired);

  const handleEnableNotifications = async () => {
    if (enablingNotif) return;
    setEnablingNotif(true);
    setNotifFeedback(null);
    try {
      const res = await subscribeCustomerOrderNotifications({
        targetType: 'table',
        tableId,
        sessionToken: initialToken,
        serviceType,
        ticketNumber: tableStatus?.ticketNumber,
      });
      setNotifPermission(res.permission);
      setNotifMode(res.mode);
      setNotifFeedback(res.message);
    } finally {
      setEnablingNotif(false);
    }
  };

  const addDish = (dish: MenuItem) => {
    if (!dish.available) return;
    setSubmitError(null);
    setSubmittedNotice(null);
    setCart((prev) => {
      const idx = prev.findIndex((e) => e.dish.id === dish.id && !e.isShared && e.notes === '');
      if (idx >= 0) {
        return prev.map((e, i) => (i === idx ? { ...e, qty: Math.min(20, e.qty + 1) } : e));
      }
      return [...prev, { dish, qty: 1, notes: '', isShared: false }];
    });
  };

  const updateCartEntry = (index: number, patch: Partial<CartEntry>) => {
    setCart((prev) =>
      prev
        .map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry))
        .filter((entry) => entry.qty > 0)
    );
  };

  const handleSubmitQrOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setSubmittedNotice(null);

    const soldOutItem = liveCart.find((entry) => !entry.dish.available);
    if (soldOutItem) {
      setSubmitError(
        `"${soldOutItem.dish.name}" acaba de agotarse en cocina. Quítalo de tu pedido para continuar.`
      );
      return;
    }

    const requestItems: QrOrderRequestItem[] = liveCart.map((entry) => ({
      dishId: entry.dish.id,
      qty: entry.qty,
      notes: sanitizeText(entry.notes, MAX_LINE_NOTES_LENGTH),
      isShared: entry.isShared,
    }));

    const check = validateQrSubmissionClient({
      tableId,
      sessionToken: initialToken,
      pin,
      dinerLabel: dinerName,
      items: requestItems,
      orderNotes,
    });

    if (!check.valid) {
      setSubmitError(check.error || 'Revisa los datos de tu pedido.');
      return;
    }

    setSubmitting(true);
    try {
      // Automatically subscribe push notifications on order submission if requested
      if (autoNotifyOnSubmit && notifPermission !== 'denied') {
        const pushRes = await subscribeCustomerOrderNotifications({
          targetType: 'table',
          tableId,
          sessionToken: initialToken,
          serviceType,
        });
        setNotifPermission(pushRes.permission);
        if (pushRes.ok) {
          setNotifMode(pushRes.mode);
          setNotifFeedback(pushRes.message);
        }
      }

      const requestId = makeRequestId();
      await setDoc(doc(db, 'qr_order_requests', requestId), {
        tableId,
        sessionToken: initialToken,
        pin: pin.trim(),
        dinerLabel: sanitizeText(dinerName, 60),
        items: requestItems,
        splitSharedEqually,
        orderNotes: sanitizeText(orderNotes, MAX_ORDER_NOTES_LENGTH),
        status: 'queued',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      setCart([]);
      setOrderNotes('');
      setShowCheckout(false);
      setSubmittedNotice(
        `¡Pedido enviado desde ${serviceType}! En segundos aparecerá tu Ficha de Pedido aleatoria arriba y te avisaremos automáticamente en cuanto salga de cocina.`
      );
    } catch (err) {
      const raw = err instanceof Error ? err.message.toLowerCase() : '';
      if (raw.includes('permission-denied') || raw.includes('insufficient permissions')) {
        setSubmitError(
          'Validación rechazada: verifica el PIN de 4 dígitos, que la sesión QR de la mesa siga activa o espera unos segundos antes de enviar otra ronda.'
        );
      } else {
        setSubmitError('No se pudo enviar tu pedido. Revisa tu conexión móvil e intenta de nuevo.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const currentStepIdx = KDS_STEPS.findIndex((s) => s.key === tableStatus?.orderStatus);
  const fichaLabel = formatTicketNumber(tableStatus?.ticketNumber);

  return (
    <div className="min-h-screen bg-[#0e0c0b] text-[#f5efe6] pb-28">
      {/* Compact Lightweight Mobile Header */}
      <header className="sticky top-0 z-30 bg-[#0e0c0b]/95 backdrop-blur-md border-b border-stone-800">
        <div className="max-w-xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BrandLogo className="w-8 h-8 shrink-0" />
            <div className="min-w-0">
              <p className="font-display font-bold text-sm tracking-wider text-white truncate">
                LA OBRERA · {serviceType}
              </p>
              <p className="text-[11px] text-amber-400 truncate">
                {statusLoading
                  ? 'Conectando mesa...'
                  : isTableActive
                    ? 'Sesión QR Activa · Pedido directo'
                    : 'Sesión pendiente de activar por mesero'}
              </p>
            </div>
          </div>

          <span
            aria-label="Menú digital oficial de LA OBRERA"
            className="text-[11px] font-semibold text-emerald-300 bg-emerald-950/50 border border-emerald-800/70 px-2.5 py-1 rounded-full inline-flex items-center gap-1 shrink-0"
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>Menú Oficial</span>
          </span>
        </div>
      </header>

      <main className="max-w-xl mx-auto px-4 pt-4 space-y-4">
        {/* Order Ready Celebration Alert */}
        {tableStatus?.orderStatus === 'ready' && (
          <section
            role="alert"
            className="p-4 rounded-xl bg-emerald-950/75 border-2 border-emerald-500 text-emerald-100 space-y-1.5 shadow-lg"
          >
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-emerald-300 shrink-0" />
              <h2 className="font-heading text-lg uppercase tracking-wide text-white">
                ¡Tu pedido {fichaLabel ? `Ficha ${fichaLabel}` : ''} está listo!
              </h2>
            </div>
            <p className="text-xs text-emerald-200">
              Tus platillos ya salieron de cocina y van en camino hacia <strong>{serviceType}</strong>.
            </p>
          </section>
        )}

        {/* Live KDS Status Tracker + Random Shift Ticket (Ficha) */}
        {tableStatus && tableStatus.folio && tableStatus.orderStatus !== 'idle' && (
          <section
            aria-label="Seguimiento en vivo de tu pedido"
            className="bg-[#161210] border border-stone-800 rounded-xl p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center flex-wrap gap-2">
                <ChefHat className="w-4 h-4 text-amber-400 shrink-0" />
                {fichaLabel && (
                  <span className="px-2.5 py-0.5 rounded-md bg-amber-500 text-stone-950 font-mono-tabular text-xs font-extrabold">
                    FICHA {fichaLabel}
                  </span>
                )}
                <span className="text-xs font-semibold text-white">
                  Comanda {tableStatus.folio}
                </span>
              </div>
              <span className="font-mono-tabular text-xs font-bold text-amber-400">
                {formatMXN(tableStatus.subtotal)}
              </span>
            </div>

            {tableStatus.orderStatus !== 'cancelled' ? (
              <div className="grid grid-cols-5 gap-1">
                {KDS_STEPS.map((step, idx) => {
                  const done = currentStepIdx >= idx;
                  return (
                    <div key={step.key} className="space-y-1 text-center">
                      <div
                        className={`h-1.5 rounded-full ${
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
            ) : (
              <p className="text-xs text-red-400">
                {ORDER_STATUS_META.cancelled.label}
              </p>
            )}
          </section>
        )}

        {/* Automatic Push Notification Opt-In Card (works even after closing page) */}
        {isTableActive && notifPermission !== 'unsupported' && (
          <section
            aria-label="Avisos automáticos cuando tu pedido esté listo"
            className={`p-3.5 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              notifPermission === 'granted' && notifMode !== 'none'
                ? 'bg-emerald-950/35 border-emerald-800/70 text-emerald-200'
                : 'bg-[#161210] border-orange-600/50 text-stone-200'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {notifPermission === 'granted' && notifMode !== 'none' ? (
                <BellRing className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <Bell className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5">
                <p className="font-semibold text-white">
                  {notifPermission === 'granted' && notifMode === 'web-push'
                    ? 'Aviso automático activo (incluso si cierras la página)'
                    : notifPermission === 'granted' && notifMode === 'browser-sw'
                      ? 'Aviso automático activado en tu navegador'
                      : 'Recibe aviso automático cuando tu pedido esté listo'}
                </p>
                <p className="text-[11px] text-stone-400">
                  {notifFeedback ||
                    'Activa las notificaciones para enterarte al instante aunque cierres esta pestaña.'}
                </p>
              </div>
            </div>

            {!(notifPermission === 'granted' && notifMode === 'web-push') && (
              <button
                type="button"
                disabled={enablingNotif}
                onClick={() => void handleEnableNotifications()}
                className="px-3 py-2 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition"
              >
                {enablingNotif ? 'Activando...' : 'Activar Aviso'}
              </button>
            )}
          </section>
        )}

        {submittedNotice && (
          <div
            role="status"
            className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-700/70 text-xs text-emerald-200 flex items-start gap-2.5"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            <span>{submittedNotice}</span>
          </div>
        )}

        {!statusLoading && !isTableActive && (
          <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-800/60 text-xs text-amber-200 flex items-start gap-2.5">
            <Clock className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>
              Puedes explorar el menú ahora. Para enviar tu pedido a cocina, solicita a tu mesero
              activar la sesión QR y darte el PIN de 4 dígitos de {serviceType}.
            </span>
          </div>
        )}

        {/* Lightweight Mobile Search + Categories */}
        <div className="space-y-2.5">
          <div className="relative">
            <Search className="w-4 h-4 text-stone-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <label htmlFor="qr-menu-search" className="sr-only">
              Buscar platillo
            </label>
            <input
              id="qr-menu-search"
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar cortes, parrilladas, bebidas..."
              className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#161210] border border-stone-800 text-sm text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1">
            <button
              type="button"
              onClick={() => setSelectedCategory('all')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition ${
                selectedCategory === 'all'
                  ? 'bg-orange-600 text-white'
                  : 'bg-[#161210] text-stone-400 border border-stone-800'
              }`}
            >
              Todos
            </button>
            {MENU_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setSelectedCategory(cat.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition ${
                  selectedCategory === cat.id
                    ? 'bg-orange-600 text-white'
                    : 'bg-[#161210] text-stone-400 border border-stone-800'
                }`}
              >
                {cat.title}
              </button>
            ))}
          </div>
        </div>

        {/* Menu List */}
        <section aria-label="Menú digital" className="space-y-2.5">
          {filteredMenu.length === 0 ? (
            <div className="py-12 text-center text-xs text-stone-500 bg-[#161210] border border-stone-800 rounded-xl">
              No encontramos platillos con &ldquo;{searchTerm}&rdquo;.
            </div>
          ) : (
            filteredMenu.map((dish) => {
              const inCartQty = liveCart
                .filter((c) => c.dish.id === dish.id)
                .reduce((acc, c) => acc + c.qty, 0);

              return (
                <article
                  key={dish.id}
                  className={`p-3.5 rounded-xl border flex items-center justify-between gap-3 ${
                    !dish.available
                      ? 'bg-[#120f0d] border-stone-800/60 opacity-55'
                      : inCartQty > 0
                        ? 'bg-[#1e1815] border-orange-600/60'
                        : 'bg-[#161210] border-stone-800'
                  }`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-baseline gap-2">
                      <h2 className="text-sm font-semibold text-white leading-snug">
                        {dish.name}
                      </h2>
                      {!dish.available && (
                        <span className="text-[11px] font-semibold text-red-400">Agotado</span>
                      )}
                    </div>
                    {dish.desc && (
                      <p className="text-xs text-stone-400 line-clamp-2">{dish.desc}</p>
                    )}
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono-tabular font-bold text-amber-400">
                        {formatMXN(dish.price)}
                      </span>
                      {inCartQty > 0 && (
                        <span className="text-orange-400 font-medium">· {inCartQty} en tu orden</span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={!dish.available}
                    onClick={() => addDish(dish)}
                    aria-label={`Agregar ${dish.name}`}
                    className={`px-3 py-2 rounded-lg text-xs font-semibold shrink-0 inline-flex items-center gap-1 transition ${
                      dish.available
                        ? 'bg-orange-600 hover:bg-orange-500 text-white cursor-pointer'
                        : 'bg-stone-900 text-stone-600 cursor-not-allowed'
                    }`}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Agregar</span>
                  </button>
                </article>
              );
            })
          )}
        </section>
      </main>

      {/* Official Restaurant Trust Footer */}
      <footer className="max-w-xl mx-auto px-4 pt-8 pb-4 text-center space-y-1 text-[11px] text-stone-500">
        <p className="text-stone-400 font-medium">
          LA OBRERA Grill Asadero · Menú Digital Oficial · Desde 1996
        </p>
        <p>
          Solo te pedimos tu nombre y el NIP de tu tarjeta de mesa. Nunca solicitamos contraseñas, correos ni datos bancarios.
        </p>
      </footer>

      {/* Sticky Bottom Cart Bar */}
      {totalItemsCount > 0 && !showCheckout && (
        <div className="fixed bottom-0 inset-x-0 z-40 bg-[#14100e]/95 backdrop-blur-md border-t border-stone-800 p-3">
          <div className="max-w-xl mx-auto">
            <button
              type="button"
              onClick={() => setShowCheckout(true)}
              className="w-full py-3 px-4 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-sm font-semibold flex items-center justify-between cursor-pointer shadow-lg"
            >
              <span className="inline-flex items-center gap-2">
                <ShoppingBag className="w-4 h-4" />
                <span>Ver mi Pedido ({totalItemsCount})</span>
              </span>
              <span className="font-mono-tabular font-bold">{formatMXN(estimatedSubtotal)}</span>
            </button>
          </div>
        </div>
      )}

      {/* Checkout & PIN Verification Sheet */}
      {showCheckout && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirmar pedido QR"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div className="w-full max-w-lg max-h-[92vh] overflow-y-auto bg-[#161210] border border-stone-800 rounded-t-2xl sm:rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-stone-800">
              <div>
                <h2 className="font-heading text-xl uppercase tracking-wide text-white flex items-center gap-2">
                  <Utensils className="w-4 h-4 text-amber-400" />
                  <span>Confirmar Pedido · {serviceType}</span>
                </h2>
                <p className="text-xs text-stone-400">
                  Recibirás tu Ficha de Pedido aleatoria y aviso automático cuando esté listo.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCheckout(false)}
                className="px-3 py-1.5 rounded-lg bg-stone-800 text-xs text-stone-200 cursor-pointer"
              >
                Seguir viendo
              </button>
            </div>

            {/* Cart Items with Split-Bill (Personal vs Al Centro) */}
            <div className="space-y-3">
              {liveCart.map((entry, idx) => (
                <div
                  key={`${entry.dish.id}-${idx}`}
                  className="p-3 rounded-xl bg-[#110e0c] border border-stone-800 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {entry.dish.name}
                        {!entry.dish.available && (
                          <span className="ml-2 text-xs text-red-400">(Agotado)</span>
                        )}
                      </p>
                      <p className="text-xs font-mono-tabular text-amber-400">
                        {formatMXN(entry.dish.price * entry.qty)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        aria-label={`Quitar uno de ${entry.dish.name}`}
                        onClick={() => updateCartEntry(idx, { qty: entry.qty - 1 })}
                        className="w-7 h-7 rounded-md bg-stone-800 text-white flex items-center justify-center cursor-pointer"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <span className="w-5 text-center font-mono-tabular text-xs font-bold">
                        {entry.qty}
                      </span>
                      <button
                        type="button"
                        aria-label={`Agregar uno de ${entry.dish.name}`}
                        onClick={() => updateCartEntry(idx, { qty: Math.min(20, entry.qty + 1) })}
                        className="w-7 h-7 rounded-md bg-orange-600 text-white flex items-center justify-center cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      maxLength={MAX_LINE_NOTES_LENGTH}
                      value={entry.notes}
                      onChange={(e) => updateCartEntry(idx, { notes: e.target.value })}
                      placeholder="Término / nota (ej. 3/4, sin cebolla)..."
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                    />
                    <label className="inline-flex items-center gap-1.5 text-xs text-stone-300 px-2.5 py-1.5 rounded-lg bg-[#191411] border border-stone-800 cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        checked={entry.isShared}
                        onChange={(e) => updateCartEntry(idx, { isShared: e.target.checked })}
                        className="accent-orange-600"
                      />
                      <span>Al Centro</span>
                    </label>
                  </div>
                </div>
              ))}
            </div>

            {/* Split-Bill Preview */}
            <div className="p-3 rounded-xl bg-[#110e0c] border border-stone-800 space-y-1 text-xs">
              <div className="flex justify-between text-stone-300">
                <span className="inline-flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-amber-400" />
                  <span>Tu cuenta personal</span>
                </span>
                <span className="font-mono-tabular font-semibold">{formatMXN(personalSubtotal)}</span>
              </div>
              {sharedSubtotal > 0 && (
                <div className="flex justify-between text-stone-400">
                  <span>Platillos Al Centro (para dividir)</span>
                  <span className="font-mono-tabular">{formatMXN(sharedSubtotal)}</span>
                </div>
              )}
              <div className="flex justify-between pt-1.5 border-t border-stone-800 text-sm font-bold text-white">
                <span>Subtotal estimado</span>
                <span className="font-mono-tabular text-amber-400">{formatMXN(estimatedSubtotal)}</span>
              </div>
            </div>

            <form onSubmit={(e) => void handleSubmitQrOrder(e)} noValidate className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="qr-diner-name" className="block text-xs text-stone-300">
                    Tu nombre (para dividir cuenta)
                  </label>
                  <input
                    id="qr-diner-name"
                    name="diner_name"
                    type="text"
                    autoComplete="given-name"
                    maxLength={60}
                    value={dinerName}
                    onChange={(e) => setDinerName(e.target.value)}
                    placeholder="Ej. Sofía"
                    className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-sm text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="qr-table-pin" className="block text-xs text-stone-300">
                    NIP de Mesa (4 dígitos en tu tarjeta)
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-amber-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="qr-table-pin"
                      name="table_verification_code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={4}
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
                      placeholder="0000"
                      className="w-full pl-9 pr-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular tracking-widest text-sm text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-stone-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={splitSharedEqually}
                  onChange={(e) => setSplitSharedEqually(e.target.checked)}
                  className="accent-orange-600"
                />
                <span>Dividir los platillos &ldquo;Al Centro&rdquo; equitativamente en la cuenta</span>
              </label>

              {notifPermission !== 'unsupported' && notifPermission !== 'denied' && (
                <label className="flex items-center gap-2 text-xs text-amber-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoNotifyOnSubmit}
                    onChange={(e) => setAutoNotifyOnSubmit(e.target.checked)}
                    className="accent-orange-600"
                  />
                  <span>Notificarme automáticamente cuando mi pedido esté listo (aunque cierre esta página)</span>
                </label>
              )}

              <div className="space-y-1">
                <label htmlFor="qr-order-notes" className="block text-xs text-stone-300">
                  Nota general para cocina (opcional)
                </label>
                <input
                  id="qr-order-notes"
                  type="text"
                  maxLength={MAX_ORDER_NOTES_LENGTH}
                  value={orderNotes}
                  onChange={(e) => setOrderNotes(e.target.value)}
                  placeholder="Ej. Salsas aparte, todo al mismo tiempo..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                />
              </div>

              {submitError && (
                <div
                  role="alert"
                  className="p-3 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200 leading-relaxed"
                >
                  {submitError}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-3 px-4 rounded-xl bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer transition"
              >
                <Send className="w-4 h-4 shrink-0" />
                <span>{submitting ? 'Validando y enviando...' : 'Enviar Pedido a Cocina'}</span>
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
