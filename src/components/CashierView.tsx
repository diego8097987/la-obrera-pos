import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Banknote,
  Building2,
  CheckCircle2,
  Clock,
  CreditCard,
  Download,
  History,
  Lock,
  Printer,
  QrCode,
  Receipt,
  RefreshCw,
  Search,
  Unlock,
  Wallet,
} from 'lucide-react';
import { usePos } from '../context/PosContext';
import { extractFriendlyErrorMessage } from '../firebase';
import type { DesktopPrinterInfo, TicketPaperFormat } from '../types/desktop';
import type { CashierPaymentRecord, Order, PaymentMethod } from '../types/pos';
import { STORAGE_HYDRATED_EVENT } from '../utils/persistentStorage';
import {
  buildCashierPaymentsCsv,
  calculateCheckoutPayment,
  calculateDinerBreakdowns,
  formatMXN,
  formatTicketNumber,
  getLocalDateKey,
  ORDER_STATUS_META,
  roundMoney,
} from '../utils/posCalculations';
import {
  listInstalledPrinters,
  printOrderTicket,
  printTestTicket,
  readStoredPrinterSettings,
  saveStoredPrinterSettings,
  type TicketPrinterSettings,
} from '../utils/ticketPrinter';
import { TicketModal } from './TicketModal';

type PaymentScopeFilter = 'today' | 'all' | 'date';
type PaymentMethodFilter = 'all' | Exclude<PaymentMethod, 'none'>;

function buildFallbackOrderFromPaymentRecord(rec: CashierPaymentRecord): Order {
  return {
    id: rec.id,
    folio: rec.folio,
    ticketNumber: rec.ticketNumber,
    serviceType: rec.serviceType,
    status: 'paid',
    dateKey: rec.orderDateKey,
    waiterUid: '',
    waiterName: rec.waiterName,
    cashierUid: rec.cashierUid,
    diners: [{ id: 'diner-1', label: 'Cuenta General', isShared: false }],
    items: [
      {
        lineId: `hist-${rec.id}`,
        dishId: 'hist-summary',
        name: rec.itemsSummary || 'Consumo registrado',
        categoryId: 'individual',
        station: 'parrilla',
        unitPrice: rec.subtotal,
        qty: 1,
        dinerId: 'diner-1',
        notes: '',
      },
    ],
    splitSharedEqually: false,
    subtotal: rec.subtotal,
    tip: rec.tip,
    total: rec.total,
    paymentMethod: rec.paymentMethod,
    amountReceived: rec.amountReceived,
    changeGiven: rec.changeGiven,
    hasDeliveryInfo: false,
    orderNotes: '',
    orderSource: rec.orderSource,
    createdAtMs: rec.paidAtMs,
    updatedAtMs: rec.paidAtMs,
    paidAtMs: rec.paidAtMs,
  };
}

export const CashierView: React.FC = () => {
  const {
    orders,
    paymentRecords,
    lastRecordedPaymentId,
    cashRegister,
    processOrderPayment,
    loadOrderPrivateCustomer,
    notify,
  } = usePos();

  const [todayKey, setTodayKey] = useState<string>(() => getLocalDateKey());
  useEffect(() => {
    const timer = window.setInterval(() => {
      const next = getLocalDateKey();
      setTodayKey((prev) => (prev === next ? prev : next));
    }, 60000);
    return () => window.clearInterval(timer);
  }, []);
  const isRegisterOpen = Boolean(cashRegister?.isOpen);

  const payableOrders = useMemo(
    () =>
      orders
        .filter((o) => o.status === 'served' || o.status === 'ready')
        .sort((a, b) => a.createdAtMs - b.createdAtMs),
    [orders]
  );

  // Real-time orders currently being prepared so Cashier sees live totals owed by customers
  const inProgressOrders = useMemo(
    () =>
      orders
        .filter((o) => o.status === 'pending' || o.status === 'preparing')
        .sort((a, b) => a.createdAtMs - b.createdAtMs),
    [orders]
  );

  const ordersById = useMemo(
    () => new Map(orders.map((o) => [o.id, o])),
    [orders]
  );

  const todayPaymentRecords = useMemo(
    () =>
      paymentRecords.filter(
        (rec) => rec.paidDateKey === todayKey || rec.orderDateKey === todayKey
      ),
    [paymentRecords, todayKey]
  );

  const todayCollectedTotal = useMemo(
    () => roundMoney(todayPaymentRecords.reduce((acc, r) => acc + r.total, 0)),
    [todayPaymentRecords]
  );

  const payableTotalAmount = useMemo(
    () => roundMoney(payableOrders.reduce((acc, o) => acc + o.subtotal, 0)),
    [payableOrders]
  );

  const inProgressTotalAmount = useMemo(
    () => roundMoney(inProgressOrders.reduce((acc, o) => acc + o.subtotal, 0)),
    [inProgressOrders]
  );

  // Checkout terminal state
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('efectivo');
  const [tipInput, setTipInput] = useState<string>('0');
  const [amountReceivedInput, setAmountReceivedInput] = useState<string>('');
  const [cashManuallyEdited, setCashManuallyEdited] = useState<boolean>(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [processing, setProcessing] = useState<boolean>(false);
  const [ticketOrder, setTicketOrder] = useState<Order | null>(null);
  const [recentAutoPayment, setRecentAutoPayment] = useState<Order | null>(null);

  // Universal Thermal & Standard Printer Configuration
  const [printerSettings, setPrinterSettings] = useState<TicketPrinterSettings>(
    readStoredPrinterSettings
  );
  const [installedPrinters, setInstalledPrinters] = useState<DesktopPrinterInfo[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState<boolean>(false);
  const [printingOrderId, setPrintingOrderId] = useState<string | null>(null);
  const isDesktopPrinterAvailable = Boolean(
    typeof window !== 'undefined' && window.obreraDesktop?.printer?.printTicket
  );

  const refreshInstalledPrinters = useCallback(async () => {
    if (!isDesktopPrinterAvailable) return;
    setLoadingPrinters(true);
    try {
      const list = await listInstalledPrinters();
      setInstalledPrinters(list);
    } finally {
      setLoadingPrinters(false);
    }
  }, [isDesktopPrinterAvailable]);

  useEffect(() => {
    void refreshInstalledPrinters();
    const onHydrated = () => setPrinterSettings(readStoredPrinterSettings());
    window.addEventListener(STORAGE_HYDRATED_EVENT, onHydrated);
    return () => window.removeEventListener(STORAGE_HYDRATED_EVENT, onHydrated);
  }, [refreshInstalledPrinters]);

  const updatePrinterSettings = (patch: Partial<TicketPrinterSettings>) => {
    setPrinterSettings((prev) => {
      const next = { ...prev, ...patch };
      saveStoredPrinterSettings(next);
      return next;
    });
  };

  const handleQuickPrintOrder = async (orderToPrint: Order) => {
    if (printingOrderId) return;
    setPrintingOrderId(orderToPrint.id);
    try {
      let enriched = orderToPrint;
      if (!orderToPrint.privateCustomer && orderToPrint.hasDeliveryInfo) {
        try {
          const priv = await loadOrderPrivateCustomer(orderToPrint.id);
          if (priv) enriched = { ...orderToPrint, privateCustomer: priv };
        } catch {
          // Print without optional delivery metadata
        }
      }
      const res = await printOrderTicket(enriched, {
        paperFormat: printerSettings.paperFormat,
        deviceName: printerSettings.deviceName,
        silent: printerSettings.silentPrint,
      });
      notify(res.message, res.ok ? 'success' : 'error');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'No se pudo imprimir el ticket.', 'error');
    } finally {
      setPrintingOrderId(null);
    }
  };

  const handlePrintTestTicket = async () => {
    if (printingOrderId) return;
    setPrintingOrderId('test');
    try {
      const res = await printTestTicket({
        paperFormat: printerSettings.paperFormat,
        deviceName: printerSettings.deviceName,
        silent: printerSettings.silentPrint,
      });
      notify(res.message, res.ok ? 'success' : 'error');
    } finally {
      setPrintingOrderId(null);
    }
  };

  // Persistent Payment Registry filters
  const [paymentScope, setPaymentScope] = useState<PaymentScopeFilter>('today');
  const [paymentDateFilter, setPaymentDateFilter] = useState<string>(() => todayKey);
  const [methodFilter, setMethodFilter] = useState<PaymentMethodFilter>('all');
  const [paymentSearch, setPaymentSearch] = useState<string>('');

  const selectedOrder = useMemo(
    () => payableOrders.find((o) => o.id === selectedOrderId) || payableOrders[0] || null,
    [payableOrders, selectedOrderId]
  );

  useEffect(() => {
    if (selectedOrder) {
      setSelectedOrderId(selectedOrder.id);
      setTipInput('0');
      setAmountReceivedInput(String(selectedOrder.subtotal));
      setCashManuallyEdited(false);
      setCheckoutError(null);
    } else {
      setSelectedOrderId(null);
    }
  }, [selectedOrder?.id, selectedOrder?.subtotal]);

  const numericTip = useMemo(() => {
    const parsed = Number.parseFloat(tipInput);
    return Number.isFinite(parsed) && parsed >= 0 ? roundMoney(parsed) : 0;
  }, [tipInput]);

  // Keep cash received synced with subtotal + tip automatically unless Cashier typed a custom bill
  useEffect(() => {
    if (!selectedOrder || paymentMethod !== 'efectivo' || cashManuallyEdited) return;
    setAmountReceivedInput(String(roundMoney(selectedOrder.subtotal + numericTip)));
  }, [selectedOrder, paymentMethod, numericTip, cashManuallyEdited]);

  const numericReceived = useMemo(() => {
    const parsed = Number.parseFloat(amountReceivedInput);
    return Number.isFinite(parsed) && parsed >= 0 ? roundMoney(parsed) : 0;
  }, [amountReceivedInput]);

  const checkoutPreview = useMemo(() => {
    if (!selectedOrder) return null;
    return calculateCheckoutPayment({
      subtotal: selectedOrder.subtotal,
      tip: numericTip,
      paymentMethod,
      amountReceivedInput: numericReceived,
    });
  }, [selectedOrder, numericTip, paymentMethod, numericReceived]);

  const selectedBreakdowns = useMemo(() => {
    if (!selectedOrder) return [];
    return calculateDinerBreakdowns(
      selectedOrder.diners,
      selectedOrder.items,
      selectedOrder.splitSharedEqually
    );
  }, [selectedOrder]);

  const filteredPaymentRecords = useMemo(() => {
    const q = paymentSearch.trim().toLowerCase();
    return paymentRecords.filter((rec) => {
      if (paymentScope === 'today') {
        if (rec.paidDateKey !== todayKey && rec.orderDateKey !== todayKey) return false;
      } else if (paymentScope === 'date') {
        if (rec.paidDateKey !== paymentDateFilter && rec.orderDateKey !== paymentDateFilter) {
          return false;
        }
      }
      if (methodFilter !== 'all' && rec.paymentMethod !== methodFilter) return false;
      if (!q) return true;
      return (
        rec.folio.toLowerCase().includes(q) ||
        formatTicketNumber(rec.ticketNumber).toLowerCase().includes(q) ||
        rec.serviceType.toLowerCase().includes(q) ||
        rec.waiterName.toLowerCase().includes(q) ||
        rec.cashierName.toLowerCase().includes(q) ||
        rec.itemsSummary.toLowerCase().includes(q)
      );
    });
  }, [paymentRecords, paymentScope, todayKey, paymentDateFilter, methodFilter, paymentSearch]);

  const registryStats = useMemo(() => {
    let total = 0;
    let cash = 0;
    let card = 0;
    let transfer = 0;
    let tips = 0;
    for (const r of filteredPaymentRecords) {
      total += r.total;
      tips += r.tip;
      if (r.paymentMethod === 'efectivo') cash += r.total;
      if (r.paymentMethod === 'tarjeta') card += r.total;
      if (r.paymentMethod === 'transferencia') transfer += r.total;
    }
    return {
      count: filteredPaymentRecords.length,
      total: roundMoney(total),
      cash: roundMoney(cash),
      card: roundMoney(card),
      transfer: roundMoney(transfer),
      tips: roundMoney(tips),
    };
  }, [filteredPaymentRecords]);

  const handleApplyTipPercent = (pct: number) => {
    if (!selectedOrder) return;
    const computedTip = roundMoney(selectedOrder.subtotal * pct);
    setTipInput(String(computedTip));
    setCashManuallyEdited(false);
    if (paymentMethod === 'efectivo') {
      setAmountReceivedInput(String(roundMoney(selectedOrder.subtotal + computedTip)));
    }
  };

  const handleSelectPaymentMethod = (method: PaymentMethod) => {
    setPaymentMethod(method);
    setCheckoutError(null);
    if (method === 'efectivo' && selectedOrder) {
      const minTotal = roundMoney(selectedOrder.subtotal + numericTip);
      if (numericReceived < minTotal) {
        setAmountReceivedInput(String(minTotal));
        setCashManuallyEdited(false);
      }
    }
  };

  const handleQuickCash = (amount: number) => {
    setAmountReceivedInput(String(roundMoney(amount)));
    setCashManuallyEdited(true);
    setCheckoutError(null);
  };

  const handleConfirmPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrder) return;
    setCheckoutError(null);

    if (!isRegisterOpen) {
      setCheckoutError(
        'La caja está cerrada. Solicita al Administrador abrir la caja antes de cobrar.'
      );
      return;
    }

    const calc = calculateCheckoutPayment({
      subtotal: selectedOrder.subtotal,
      tip: numericTip,
      paymentMethod,
      amountReceivedInput: numericReceived,
    });

    if (!calc.valid) {
      setCheckoutError(calc.error || 'Verifica los datos del cobro.');
      return;
    }

    setProcessing(true);
    try {
      const paidOrder = await processOrderPayment({
        orderId: selectedOrder.id,
        paymentMethod,
        tip: calc.tip,
        amountReceived: calc.amountReceived,
      });
      setRecentAutoPayment(paidOrder);
      setTicketOrder(paidOrder);
      setSelectedOrderId(null);
      if (printerSettings.autoPrintOnPayment) {
        void handleQuickPrintOrder(paidOrder);
      }
    } catch (err) {
      setCheckoutError(extractFriendlyErrorMessage(err, 'No se pudo procesar el cobro.'));
    } finally {
      setProcessing(false);
    }
  };

  const handleExportPaymentsCsv = () => {
    if (filteredPaymentRecords.length === 0) {
      notify('No hay pagos en el filtro actual para exportar.', 'info');
      return;
    }
    const csv = buildCashierPaymentsCsv(filteredPaymentRecords);
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const suffix =
      paymentScope === 'today'
        ? todayKey
        : paymentScope === 'date'
          ? paymentDateFilter
          : 'historial-completo';
    link.href = url;
    link.download = `registro-pagos-caja-${suffix}-la-obrera.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    notify('Registro de pagos exportado a CSV.', 'success');
  };

  const handleOpenPaymentTicket = (rec: CashierPaymentRecord) => {
    const liveOrder = ordersById.get(rec.id);
    setTicketOrder(liveOrder || buildFallbackOrderFromPaymentRecord(rec));
  };

  const currentTotalDue = selectedOrder ? roundMoney(selectedOrder.subtotal + numericTip) : 0;

  return (
    <div className="space-y-6">
      {/* Real-Time Cash Register Status & Customer Totals Strip */}
      <section
        aria-label="Estado de caja y cuentas en tiempo real"
        className={`bg-[#161210] border rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
          isRegisterOpen ? 'border-stone-800' : 'border-red-800/70'
        }`}
      >
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 flex-1">
          <div>
            <p className="text-xs text-stone-400">Estado de Caja (Tiempo Real)</p>
            <div className="mt-1 flex items-center gap-2">
              {isRegisterOpen ? (
                <>
                  <Unlock className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="font-heading text-lg uppercase tracking-wide text-emerald-400">
                    Caja Abierta
                  </span>
                </>
              ) : (
                <>
                  <Lock className="w-4 h-4 text-red-400 shrink-0" />
                  <span className="font-heading text-lg uppercase tracking-wide text-red-400">
                    Caja Cerrada
                  </span>
                </>
              )}
            </div>
            <p className="text-[11px] text-stone-500 mt-0.5">
              {isRegisterOpen
                ? `Autorizada por ${cashRegister?.openedByName || 'Administrador'}`
                : 'Solo el Administrador puede abrir o cerrar caja'}
            </p>
          </div>

          <div>
            <p className="text-xs text-stone-400">
              Por Cobrar Ahora ({payableOrders.length})
            </p>
            <p className="font-mono-tabular text-xl font-bold text-amber-400 mt-0.5">
              {formatMXN(payableTotalAmount)}
            </p>
            <p className="text-[11px] text-stone-500 mt-0.5">
              Cuentas listas y servidas en mesa
            </p>
          </div>

          <div>
            <p className="text-xs text-stone-400">
              En Cocina / Consumo ({inProgressOrders.length})
            </p>
            <p className="font-mono-tabular text-xl font-bold text-white mt-0.5">
              {formatMXN(inProgressTotalAmount)}
            </p>
            <p className="text-[11px] text-stone-500 mt-0.5">
              Totales en curso sincronizados en vivo
            </p>
          </div>

          <div>
            <p className="text-xs text-stone-400">
              Pagos Registrados Hoy ({todayPaymentRecords.length})
            </p>
            <p className="font-mono-tabular text-xl font-bold text-emerald-400 mt-0.5">
              {formatMXN(todayCollectedTotal)}
            </p>
            <p className="text-[11px] text-stone-500 mt-0.5">
              Registro automático permanente ({paymentRecords.length} total)
            </p>
          </div>
        </div>
      </section>

      {/* Universal Thermal & Standard Ticket Printer Bar */}
      <section
        aria-label="Configuración de impresora de tickets del cajero"
        className="bg-[#161210] border border-stone-800 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-heading text-sm uppercase tracking-wide text-amber-400 inline-flex items-center gap-1.5">
            <Printer className="w-4 h-4 shrink-0" />
            <span>Impresora de Tickets</span>
          </span>

          <div className="inline-flex items-center gap-1 bg-[#0e0c0b] border border-stone-800 rounded-lg p-0.5">
            {(
              [
                { id: '80mm', label: 'Térmica 80mm' },
                { id: '58mm', label: 'Térmica 58mm' },
                { id: 'standard', label: 'Carta / A4' },
              ] as { id: TicketPaperFormat; label: string }[]
            ).map((fmt) => (
              <button
                key={fmt.id}
                type="button"
                onClick={() => updatePrinterSettings({ paperFormat: fmt.id })}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer transition ${
                  printerSettings.paperFormat === fmt.id
                    ? 'bg-orange-600 text-white'
                    : 'text-stone-400 hover:text-white'
                }`}
              >
                {fmt.label}
              </button>
            ))}
          </div>

          {isDesktopPrinterAvailable && (
            <div className="flex items-center gap-1.5">
              <label htmlFor="cashier-printer-select" className="sr-only">
                Impresora para tickets
              </label>
              <select
                id="cashier-printer-select"
                value={printerSettings.deviceName}
                onChange={(e) => updatePrinterSettings({ deviceName: e.target.value })}
                className="max-w-[230px] px-2.5 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white focus:border-orange-500 focus:outline-none"
              >
                <option value="">Predeterminada de Windows</option>
                {installedPrinters.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.displayName}
                    {p.isDefault ? ' (Predet.)' : ''}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void refreshInstalledPrinters()}
                disabled={loadingPrinters}
                title="Detectar impresoras conectadas"
                aria-label="Detectar impresoras conectadas"
                className="px-2 py-1.5 rounded-lg bg-stone-800 hover:bg-stone-700 border border-stone-700 text-stone-200 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingPrinters ? 'animate-spin' : ''}`} />
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {isDesktopPrinterAvailable && (
            <label className="inline-flex items-center gap-1.5 text-stone-300 cursor-pointer">
              <input
                type="checkbox"
                checked={printerSettings.silentPrint}
                onChange={(e) => updatePrinterSettings({ silentPrint: e.target.checked })}
                className="accent-orange-600"
              />
              <span>Impresión directa</span>
            </label>
          )}
          <label className="inline-flex items-center gap-1.5 text-stone-300 cursor-pointer">
            <input
              type="checkbox"
              checked={printerSettings.autoPrintOnPayment}
              onChange={(e) => updatePrinterSettings({ autoPrintOnPayment: e.target.checked })}
              className="accent-orange-600"
            />
            <span>Auto-imprimir al cobrar</span>
          </label>
          <button
            type="button"
            disabled={printingOrderId !== null}
            onClick={() => void handlePrintTestTicket()}
            className="px-2.5 py-1.5 rounded-lg bg-stone-800 hover:bg-stone-700 disabled:opacity-60 border border-stone-700 text-stone-100 font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
          >
            <Printer className="w-3.5 h-3.5 text-amber-400" />
            <span>{printingOrderId === 'test' ? 'Imprimiendo...' : 'Ticket de Prueba'}</span>
          </button>
        </div>
      </section>

      {recentAutoPayment && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-700/70 text-xs text-emerald-200 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>
              <strong>¡Pago registrado automáticamente!</strong> Folio{' '}
              <span className="font-mono-tabular font-semibold">{recentAutoPayment.folio}</span> por{' '}
              <strong className="font-mono-tabular">{formatMXN(recentAutoPayment.total)}</strong>{' '}
              (<span className="capitalize">{recentAutoPayment.paymentMethod}</span>) guardado en el
              Registro Permanente de Pagos.
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={printingOrderId !== null}
              onClick={() => void handleQuickPrintOrder(recentAutoPayment)}
              className="px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>
                {printingOrderId === recentAutoPayment.id ? 'Imprimiendo...' : 'Imprimir Ticket'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setRecentAutoPayment(null)}
              className="text-[11px] text-emerald-300 hover:text-white underline cursor-pointer"
            >
              Ocultar aviso
            </button>
          </div>
        </div>
      )}

      {!isRegisterOpen && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-red-950/50 border border-red-800/70 text-xs text-red-200 flex items-center gap-3"
        >
          <Lock className="w-5 h-5 text-red-400 shrink-0" />
          <div>
            <p className="font-semibold text-sm text-red-100">
              La caja se encuentra cerrada en este momento
            </p>
            <p className="text-red-200/90 mt-0.5">
              Puedes consultar los totales de las mesas, el Registro de Pagos y emitir pre-cuentas, pero los
              cobros quedarán habilitados automáticamente cuando el Administrador abra la caja.
            </p>
          </div>
        </div>
      )}

      {/* Main Split: Live Queues (Left) + Checkout Terminal (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Payable Queue + Live In-Progress Totals */}
        <div className="xl:col-span-5 space-y-5">
          <section className="bg-[#161210] border border-stone-800 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-stone-800 pb-2.5">
              <h2 className="font-heading text-lg uppercase tracking-wide text-white">
                Por Cobrar ({payableOrders.length})
              </h2>
              <span className="text-xs text-stone-400">Listas y servidas</span>
            </div>

            {payableOrders.length === 0 ? (
              <div className="py-10 text-center text-xs text-stone-500 border border-dashed border-stone-800 rounded-lg">
                No hay cuentas pendientes de cobro en este momento.
              </div>
            ) : (
              <div className="space-y-2">
                {payableOrders.map((order) => {
                  const isSelected = selectedOrder?.id === order.id;
                  const meta = ORDER_STATUS_META[order.status];
                  return (
                    <button
                      key={order.id}
                      type="button"
                      onClick={() => setSelectedOrderId(order.id)}
                      className={`w-full p-3.5 rounded-lg border text-left transition flex items-center justify-between gap-3 cursor-pointer ${
                        isSelected
                          ? 'bg-orange-600/15 border-orange-500 text-white'
                          : 'bg-[#120f0d] border-stone-800 hover:border-stone-600 text-stone-200'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="font-heading text-base uppercase tracking-wide leading-tight flex items-center flex-wrap gap-1.5">
                          <span>
                            {order.serviceType} · {order.folio}
                          </span>
                          {order.ticketNumber && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-amber-300 font-mono-tabular text-[10px] font-bold">
                              Ficha {formatTicketNumber(order.ticketNumber)}
                            </span>
                          )}
                          {order.orderSource === 'qr' && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-sans text-[10px] font-semibold">
                              QR
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-stone-400 mt-0.5 truncate">
                          <span className={meta.colorClass}>{meta.shortLabel}</span> · Mesero: {order.waiterName} ·{' '}
                          {order.items.reduce((a, b) => a + b.qty, 0)} arts.
                        </p>
                      </div>
                      <span className="font-mono-tabular text-base font-bold text-amber-400 shrink-0">
                        {formatMXN(order.subtotal)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Real-Time Totals in Kitchen / Consumption */}
          <section className="bg-[#161210] border border-stone-800 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-stone-800 pb-2.5">
              <h2 className="font-heading text-lg uppercase tracking-wide text-white flex items-center gap-2">
                <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Totales en Consumo ({inProgressOrders.length})</span>
              </h2>
              <span className="text-xs text-stone-400">En cocina</span>
            </div>

            {inProgressOrders.length === 0 ? (
              <p className="text-xs text-stone-500 py-5 text-center">
                No hay órdenes activas en preparación.
              </p>
            ) : (
              <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                {inProgressOrders.map((order) => {
                  const meta = ORDER_STATUS_META[order.status];
                  return (
                    <div
                      key={order.id}
                      className="p-3 rounded-lg bg-[#120f0d] border border-stone-800 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-stone-100 truncate">
                          {order.serviceType} · {order.folio}
                          {order.ticketNumber ? ` · Ficha ${formatTicketNumber(order.ticketNumber)}` : ''}
                        </p>
                        <p className="text-xs text-stone-400 truncate">
                          <span className={meta.colorClass}>{meta.shortLabel}</span> · Mesero:{' '}
                          {order.waiterName}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <span className="font-mono-tabular text-sm font-bold text-amber-400">
                          {formatMXN(order.subtotal)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setTicketOrder(order)}
                          className="px-2.5 py-1 rounded-md bg-stone-800 hover:bg-stone-700 text-[11px] text-stone-200 font-medium cursor-pointer"
                        >
                          Pre-cuenta
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right: Checkout Terminal */}
        <section className="xl:col-span-7 bg-[#161210] border border-stone-800 rounded-xl p-5 space-y-5">
          {!selectedOrder ? (
            <div className="py-20 text-center space-y-2">
              <Wallet className="w-8 h-8 text-stone-600 mx-auto" />
              <h3 className="font-heading text-lg uppercase text-stone-300">
                Selecciona una orden para cobrar
              </h3>
              <p className="text-xs text-stone-500 max-w-md mx-auto">
                Cuando Cocina termine una orden o el Mesero la entregue, aparecerá lista a la izquierda. En cuanto el cliente pague, el cobro se registra automáticamente en tu historial de abajo.
              </p>
            </div>
          ) : (
            <form onSubmit={(e) => void handleConfirmPayment(e)} className="space-y-5">
              {/* Order Header */}
              <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-stone-800">
                <div>
                  <h2 className="font-heading text-2xl uppercase tracking-wide text-white flex items-center flex-wrap gap-2">
                    <span>
                      Cobro · {selectedOrder.serviceType} ({selectedOrder.folio})
                    </span>
                    {selectedOrder.ticketNumber && (
                      <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 font-mono-tabular text-xs font-bold text-amber-300">
                        Ficha {formatTicketNumber(selectedOrder.ticketNumber)}
                      </span>
                    )}
                  </h2>
                  <p className="text-xs text-stone-400 mt-0.5">
                    Mesero: {selectedOrder.waiterName} ·{' '}
                    {selectedOrder.splitSharedEqually
                      ? 'Al Centro dividido equitativamente'
                      : 'Sin división automática'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setTicketOrder(selectedOrder)}
                  className="px-3 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 border border-stone-700 text-xs font-medium text-stone-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5 text-amber-400" />
                  <span>Imprimir Pre-cuenta / Ticket</span>
                </button>
              </div>

              {/* Per-Person Breakdown */}
              <div className="space-y-3 max-h-[260px] overflow-y-auto pr-1">
                {selectedBreakdowns.map((group) => {
                  if (group.items.length === 0 && group.sharedAllocation === 0) return null;
                  return (
                    <div
                      key={group.diner.id}
                      className="p-3 rounded-lg bg-[#120f0d] border border-stone-800/80 space-y-1.5"
                    >
                      <div className="flex items-center justify-between text-xs border-b border-stone-800 pb-1.5">
                        <span className="font-semibold text-amber-400">{group.diner.label}</span>
                        <span className="font-mono-tabular font-bold text-white">
                          {formatMXN(group.finalTotal)}
                        </span>
                      </div>
                      {group.items.map((item) => (
                        <div key={item.lineId} className="flex justify-between text-xs text-stone-300">
                          <span>
                            {item.qty}x {item.name}
                            {item.notes ? ` (${item.notes})` : ''}
                          </span>
                          <span className="font-mono-tabular">
                            {formatMXN(item.unitPrice * item.qty)}
                          </span>
                        </div>
                      ))}
                      {group.sharedAllocation > 0 && (
                        <div className="flex justify-between text-[11px] text-stone-400">
                          <span>+ Parte proporcional Al Centro</span>
                          <span className="font-mono-tabular">{formatMXN(group.sharedAllocation)}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Payment Method */}
              <div className="space-y-2">
                <span className="block text-xs font-semibold text-stone-300">Método de Pago</span>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'efectivo', label: 'Efectivo', icon: Banknote },
                      { id: 'tarjeta', label: 'Tarjeta', icon: CreditCard },
                      { id: 'transferencia', label: 'Transferencia', icon: Building2 },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => handleSelectPaymentMethod(id)}
                      className={`py-2.5 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer transition ${
                        paymentMethod === id
                          ? 'bg-orange-600/20 border-orange-500 text-white'
                          : 'bg-[#120f0d] border-stone-800 text-stone-400 hover:text-white'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Tip & Cash Received */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label htmlFor="cashier-tip-input" className="text-xs font-semibold text-stone-300">
                      Propina (MXN)
                    </label>
                    <div className="flex items-center gap-1">
                      {[0, 0.1, 0.15].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => handleApplyTipPercent(pct)}
                          className="px-2 py-0.5 rounded bg-stone-800 hover:bg-stone-700 text-[11px] text-stone-200 cursor-pointer"
                        >
                          {pct === 0 ? '0%' : `${pct * 100}%`}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    id="cashier-tip-input"
                    type="number"
                    min="0"
                    max="50000"
                    step="0.50"
                    value={tipInput}
                    onChange={(e) => setTipInput(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-lg bg-[#0e0c0b] border border-stone-700 focus:border-orange-500 focus:outline-none font-mono-tabular text-sm text-white"
                  />
                </div>

                {paymentMethod === 'efectivo' && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="cashier-received-input"
                        className="block text-xs font-semibold text-stone-300"
                      >
                        Efectivo Recibido (MXN)
                      </label>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setCashManuallyEdited(false);
                            setAmountReceivedInput(String(currentTotalDue));
                          }}
                          className="px-1.5 py-0.5 rounded bg-stone-800 hover:bg-stone-700 text-[10px] text-amber-300 cursor-pointer"
                        >
                          Exacto
                        </button>
                        {[200, 500, 1000].map((bill) => (
                          <button
                            key={bill}
                            type="button"
                            onClick={() => handleQuickCash(bill)}
                            className="px-1.5 py-0.5 rounded bg-stone-800 hover:bg-stone-700 text-[10px] text-stone-200 font-mono-tabular cursor-pointer"
                          >
                            ${bill}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      id="cashier-received-input"
                      type="number"
                      min="0"
                      max="500000"
                      step="0.50"
                      value={amountReceivedInput}
                      onChange={(e) => {
                        setAmountReceivedInput(e.target.value);
                        setCashManuallyEdited(true);
                      }}
                      className="w-full px-3.5 py-2.5 rounded-lg bg-[#0e0c0b] border border-stone-700 focus:border-orange-500 focus:outline-none font-mono-tabular text-sm text-white"
                    />
                  </div>
                )}
              </div>

              {/* Totals Box */}
              <div className="p-4 rounded-lg bg-[#120f0d] border border-stone-800 space-y-1.5 text-sm">
                <div className="flex justify-between text-stone-400">
                  <span>Subtotal</span>
                  <span className="font-mono-tabular">{formatMXN(selectedOrder.subtotal)}</span>
                </div>
                <div className="flex justify-between text-stone-400">
                  <span>Propina</span>
                  <span className="font-mono-tabular">{formatMXN(numericTip)}</span>
                </div>
                <div className="flex justify-between text-lg font-bold text-white pt-2 border-t border-stone-800">
                  <span>Total a Cobrar</span>
                  <span className="font-mono-tabular text-amber-400">
                    {formatMXN(currentTotalDue)}
                  </span>
                </div>
                {paymentMethod === 'efectivo' && checkoutPreview && checkoutPreview.valid && (
                  <div className="flex justify-between text-sm font-semibold text-emerald-400 pt-1">
                    <span>Cambio a Entregar</span>
                    <span className="font-mono-tabular">{formatMXN(checkoutPreview.changeGiven)}</span>
                  </div>
                )}
              </div>

              {checkoutError && (
                <div
                  role="alert"
                  className="p-3 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
                >
                  {checkoutError}
                </div>
              )}

              <button
                type="submit"
                disabled={processing || !isRegisterOpen}
                className="w-full py-3.5 px-5 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer transition"
              >
                {isRegisterOpen ? (
                  <CheckCircle2 className="w-4 h-4" />
                ) : (
                  <Lock className="w-4 h-4" />
                )}
                <span>
                  {!isRegisterOpen
                    ? 'Caja Cerrada · Esperando Apertura del Administrador'
                    : processing
                      ? 'Registrando pago automáticamente...'
                      : 'Confirmar Cobro · Registrar Pago Automáticamente'}
                </span>
              </button>
            </form>
          )}
        </section>
      </div>

      {/* Permanent Automatic Cashier Payment Registry */}
      <section
        aria-label="Registro automático permanente de pagos del cajero"
        className="bg-[#161210] border border-stone-800 rounded-xl p-5 space-y-4"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-stone-800 pb-4">
          <div>
            <h2 className="font-heading text-xl uppercase tracking-wide text-white flex items-center gap-2">
              <History className="w-5 h-5 text-amber-400 shrink-0" />
              <span>Registro Automático de Pagos ({registryStats.count})</span>
            </h2>
            <p className="text-xs text-stone-400 mt-0.5">
              Cada pago que realiza un cliente en caja queda registrado automáticamente aquí de forma permanente (con reimpresión de Ticket PDF y exportación CSV).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#0e0c0b] border border-stone-800">
              {(
                [
                  { id: 'today', label: `Hoy (${todayPaymentRecords.length})` },
                  { id: 'all', label: `Historial (${paymentRecords.length})` },
                  { id: 'date', label: 'Por Fecha' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setPaymentScope(tab.id)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap cursor-pointer transition ${
                    paymentScope === tab.id
                      ? 'bg-orange-600 text-white'
                      : 'text-stone-400 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {paymentScope === 'date' && (
              <input
                type="date"
                aria-label="Filtrar pagos por fecha"
                value={paymentDateFilter}
                onChange={(e) => setPaymentDateFilter(e.target.value)}
                className="px-3 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs font-mono-tabular text-white focus:border-orange-500 focus:outline-none"
              />
            )}

            <button
              type="button"
              onClick={handleExportPaymentsCsv}
              className="px-3 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 border border-stone-700 text-xs font-semibold text-stone-100 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Download className="w-3.5 h-3.5 text-amber-400" />
              <span>Exportar CSV</span>
            </button>
          </div>
        </div>

        {/* Payment Summary Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
          <div className="p-3 rounded-lg bg-[#120f0d] border border-stone-800">
            <p className="text-stone-400">Total Registrado</p>
            <p className="font-mono-tabular text-base font-bold text-amber-400 mt-0.5">
              {formatMXN(registryStats.total)}
            </p>
          </div>
          <div className="p-3 rounded-lg bg-[#120f0d] border border-stone-800">
            <p className="text-stone-400">Efectivo</p>
            <p className="font-mono-tabular text-base font-bold text-emerald-400 mt-0.5">
              {formatMXN(registryStats.cash)}
            </p>
          </div>
          <div className="p-3 rounded-lg bg-[#120f0d] border border-stone-800">
            <p className="text-stone-400">Tarjeta</p>
            <p className="font-mono-tabular text-base font-bold text-sky-400 mt-0.5">
              {formatMXN(registryStats.card)}
            </p>
          </div>
          <div className="p-3 rounded-lg bg-[#120f0d] border border-stone-800">
            <p className="text-stone-400">Transferencia</p>
            <p className="font-mono-tabular text-base font-bold text-purple-300 mt-0.5">
              {formatMXN(registryStats.transfer)}
            </p>
          </div>
          <div className="p-3 rounded-lg bg-[#120f0d] border border-stone-800 col-span-2 sm:col-span-1">
            <p className="text-stone-400">Propinas</p>
            <p className="font-mono-tabular text-base font-bold text-stone-100 mt-0.5">
              {formatMXN(registryStats.tips)}
            </p>
          </div>
        </div>

        {/* Method Filter & Search */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'Todos los métodos' },
                { id: 'efectivo', label: 'Efectivo' },
                { id: 'tarjeta', label: 'Tarjeta' },
                { id: 'transferencia', label: 'Transferencia' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setMethodFilter(f.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer transition ${
                  methodFilter === f.id
                    ? 'bg-orange-600/25 border border-orange-500 text-amber-200'
                    : 'bg-[#120f0d] border border-stone-800 text-stone-400 hover:text-white'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-stone-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <label htmlFor="cashier-payment-search" className="sr-only">
              Buscar pago registrado
            </label>
            <input
              id="cashier-payment-search"
              type="text"
              value={paymentSearch}
              onChange={(e) => setPaymentSearch(e.target.value)}
              placeholder="Buscar folio, mesa, mesero..."
              className="w-full pl-9 pr-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Payments Table */}
        {filteredPaymentRecords.length === 0 ? (
          <div className="py-10 text-center text-xs text-stone-500 border border-dashed border-stone-800 rounded-lg">
            No hay pagos registrados para los filtros seleccionados. Cuando cobres una cuenta, aparecerá aquí automáticamente.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-[#161210] z-10">
                <tr className="border-b border-stone-800 text-stone-400">
                  <th className="py-2.5 pr-3 font-semibold">Folio</th>
                  <th className="py-2.5 pr-3 font-semibold">Mesa / Servicio</th>
                  <th className="py-2.5 pr-3 font-semibold">Fecha y Hora</th>
                  <th className="py-2.5 pr-3 font-semibold">Método</th>
                  <th className="py-2.5 pr-3 font-semibold text-right">Subtotal</th>
                  <th className="py-2.5 pr-3 font-semibold text-right">Propina</th>
                  <th className="py-2.5 pr-3 font-semibold text-right">Total Cobrado</th>
                  <th className="py-2.5 pr-3 font-semibold text-right">Recibido / Cambio</th>
                  <th className="py-2.5 font-semibold text-right">Ticket</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-800/70">
                {filteredPaymentRecords.map((rec) => {
                  const isNewest = lastRecordedPaymentId === rec.id;
                  const paidDateStr = new Date(rec.paidAtMs).toLocaleString('es-MX', {
                    dateStyle: 'short',
                    timeStyle: 'short',
                  });
                  return (
                    <tr
                      key={rec.id}
                      className={
                        isNewest
                          ? 'bg-emerald-950/25 hover:bg-emerald-950/35'
                          : 'hover:bg-stone-900/40'
                      }
                    >
                      <td className="py-2.5 pr-3 font-mono-tabular font-semibold text-stone-100 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span>{rec.folio}</span>
                          {rec.ticketNumber && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold">
                              {formatTicketNumber(rec.ticketNumber)}
                            </span>
                          )}
                          {isNewest && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-700/40 border border-emerald-600/60 text-emerald-200 font-sans text-[10px]">
                              Nuevo
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 text-white whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span>{rec.serviceType}</span>
                          {rec.orderSource === 'qr' && (
                            <QrCode className="w-3 h-3 text-amber-400 shrink-0" />
                          )}
                        </div>
                        <p className="text-[11px] text-stone-500 truncate max-w-[200px]">
                          {rec.itemsSummary || `Mesero: ${rec.waiterName}`}
                        </p>
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-stone-300 whitespace-nowrap">
                        {paidDateStr}
                      </td>
                      <td className="py-2.5 pr-3 capitalize text-stone-200 whitespace-nowrap">
                        {rec.paymentMethod}
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-stone-300 text-right whitespace-nowrap">
                        {formatMXN(rec.subtotal)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-stone-400 text-right whitespace-nowrap">
                        {formatMXN(rec.tip)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular font-bold text-amber-400 text-right whitespace-nowrap">
                        {formatMXN(rec.total)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono-tabular text-stone-300 text-right whitespace-nowrap">
                        <div>{formatMXN(rec.amountReceived)}</div>
                        {rec.paymentMethod === 'efectivo' && (
                          <div className="text-[10px] text-emerald-400">
                            Cambio: {formatMXN(rec.changeGiven)}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={printingOrderId !== null}
                            onClick={() =>
                              void handleQuickPrintOrder(
                                ordersById.get(rec.id) || buildFallbackOrderFromPaymentRecord(rec)
                              )
                            }
                            className="px-2.5 py-1.5 rounded-md bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-xs text-white font-semibold inline-flex items-center gap-1 cursor-pointer transition"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            <span>
                              {printingOrderId === rec.id ? 'Imprimiendo...' : 'Imprimir'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenPaymentTicket(rec)}
                            className="px-2.5 py-1.5 rounded-md bg-stone-800 hover:bg-stone-700 text-xs text-amber-400 font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Receipt className="w-3.5 h-3.5" />
                            <span>Ver</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {ticketOrder && (
        <TicketModal
          order={ticketOrder}
          onClose={() => setTicketOrder(null)}
          onLoadPrivateCustomer={loadOrderPrivateCustomer}
        />
      )}
    </div>
  );
};
