import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Check,
  CheckCircle2,
  ClipboardList,
  Copy,
  Lock,
  MapPin,
  MessageCircle,
  Minus,
  Plus,
  PlusCircle,
  QrCode,
  Search,
  Send,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { usePos } from '../context/PosContext';
import { QrTablesPanel, readStoredQrOrigin } from './QrTablesPanel';
import { extractFriendlyErrorMessage, OFFICIAL_HOSTING_ORIGIN } from '../firebase';
import { COOKING_NOTE_PRESETS, MENU_CATEGORIES } from '../data/menuCatalog';
import {
  DELIVERY_SERVICE_TYPE,
  TAKEOUT_SERVICE_TYPE,
  type MenuCategoryId,
  type MenuItem,
  type Order,
  type OrderDiner,
  type OrderLineItem,
  type ServiceType,
} from '../types/pos';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  calculateDinerBreakdowns,
  calculateItemsSubtotal,
  formatMXN,
  formatTicketNumber,
  MAX_COLONY_LENGTH,
  MAX_CUSTOMER_NAME_LENGTH,
  MAX_DINERS_PER_ORDER,
  MAX_ITEMS_PER_ORDER,
  MAX_LINE_NOTES_LENGTH,
  MAX_ORDER_NOTES_LENGTH,
  MAX_PHONE_LENGTH,
  MAX_REFERENCE_LENGTH,
  MAX_STREET_LENGTH,
  ORDER_STATUS_META,
  roundMoney,
  validateAddOnlyOrderAppend,
  validateNewOrderInput,
} from '../utils/posCalculations';
import {
  buildOrderTrackingUrl,
  buildTableQrUrl,
  getNextDefaultTableNumber,
  isTableServiceType,
  normalizeQrOrigin,
  tableIdFromServiceType,
} from '../utils/qrOrdering';
import {
  downloadQrTableCardImage,
  readStoredCardWifi,
} from '../utils/qrCardGenerator';
import {
  readPersistentItem,
  removePersistentItem,
  writePersistentItem,
} from '../utils/persistentStorage';

const WAITER_DRAFT_STORAGE_KEY = 'la-obrera:waiter-draft:v1';

interface SavedWaiterDraft {
  serviceType: ServiceType;
  diners: OrderDiner[];
  activeDinerId: string;
  draftItems: OrderLineItem[];
  splitSharedEqually: boolean;
  orderNotes: string;
  customerName: string;
  phone: string;
  street: string;
  colony: string;
  reference: string;
}

function createInitialDiners(): OrderDiner[] {
  return [
    { id: 'diner-1', label: 'Persona 1', isShared: false },
    { id: 'shared-center', label: 'Al Centro / Compartido', isShared: true },
  ];
}

function readSavedWaiterDraft(): SavedWaiterDraft | null {
  const raw = readPersistentItem(WAITER_DRAFT_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedWaiterDraft>;
    if (!parsed || !Array.isArray(parsed.draftItems) || parsed.draftItems.length === 0) {
      return null;
    }
    if (!parsed.serviceType || typeof parsed.serviceType !== 'string') {
      return null;
    }
    const diners =
      Array.isArray(parsed.diners) && parsed.diners.length > 0
        ? parsed.diners
        : createInitialDiners();
    return {
      serviceType: parsed.serviceType,
      diners,
      activeDinerId:
        typeof parsed.activeDinerId === 'string' && diners.some((d) => d.id === parsed.activeDinerId)
          ? parsed.activeDinerId
          : diners[0].id,
      draftItems: parsed.draftItems,
      splitSharedEqually: parsed.splitSharedEqually !== false,
      orderNotes: typeof parsed.orderNotes === 'string' ? parsed.orderNotes : '',
      customerName: typeof parsed.customerName === 'string' ? parsed.customerName : '',
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      street: typeof parsed.street === 'string' ? parsed.street : '',
      colony: typeof parsed.colony === 'string' ? parsed.colony : '',
      reference: typeof parsed.reference === 'string' ? parsed.reference : '',
    };
  } catch {
    return null;
  }
}

function buildWhatsAppShareUrl(params: {
  phone?: string;
  serviceType: ServiceType;
  folio: string;
  ticketNumber?: number;
  trackingUrl: string;
}): string {
  const digits = (params.phone || '').replace(/[^0-9]/g, '');
  const ficha = formatTicketNumber(params.ticketNumber);
  const text = [
    `LA OBRERA Grill Asadero`,
    `Tu pedido (${params.serviceType}) fue recibido.`,
    ...(ficha ? [`Tu Ficha de Pedido: ${ficha}`] : []),
    `Folio: ${params.folio}`,
    `Activa aqui tu aviso automatico para saber en cuanto este listo (incluso si cierras la pagina):`,
    params.trackingUrl,
  ].join('\n');
  const encoded = encodeURIComponent(text);
  return digits.length >= 10
    ? `https://wa.me/${digits.length === 10 ? `52${digits}` : digits}?text=${encoded}`
    : `https://wa.me/?text=${encoded}`;
}

export const WaiterView: React.FC = () => {
  const {
    orders,
    menuItems,
    allTables,
    allServiceTypes,
    qrOrderRequests,
    createOrder,
    appendItemsToOrder,
    updateOrderStatus,
    addCustomTable,
    notify,
  } = usePos();

  const [showQrPanel, setShowQrPanel] = useState<boolean>(false);
  const [addingQuickTable, setAddingQuickTable] = useState<boolean>(false);
  const pendingQrCount = useMemo(
    () => qrOrderRequests.filter((r) => r.status === 'queued').length,
    [qrOrderRequests]
  );

  const initialDraft = useMemo(() => readSavedWaiterDraft(), []);
  const [serviceType, setServiceType] = useState<ServiceType>(
    () => initialDraft?.serviceType || 'Mesa 1'
  );
  // When set, Waiter is in strict ADD-ONLY mode for an existing active order
  const [addingToOrderId, setAddingToOrderId] = useState<string | null>(null);
  const [diners, setDiners] = useState<OrderDiner[]>(
    () => initialDraft?.diners || createInitialDiners()
  );
  const [activeDinerId, setActiveDinerId] = useState<string>(
    () => initialDraft?.activeDinerId || 'diner-1'
  );
  const [newDinerName, setNewDinerName] = useState<string>('');
  const [draftItems, setDraftItems] = useState<OrderLineItem[]>(
    () => initialDraft?.draftItems || []
  );
  const [stagedAddedItems, setStagedAddedItems] = useState<OrderLineItem[]>([]);
  const [splitSharedEqually, setSplitSharedEqually] = useState<boolean>(
    () => initialDraft?.splitSharedEqually ?? true
  );
  const [orderNotes, setOrderNotes] = useState<string>(() => initialDraft?.orderNotes || '');

  // Isolated PII fields (saved only to /orders/{id}/private/customer)
  const [customerName, setCustomerName] = useState<string>(() => initialDraft?.customerName || '');
  const [phone, setPhone] = useState<string>(() => initialDraft?.phone || '');
  const [street, setStreet] = useState<string>(() => initialDraft?.street || '');
  const [colony, setColony] = useState<string>(() => initialDraft?.colony || '');
  const [reference, setReference] = useState<string>(() => initialDraft?.reference || '');

  // Recently created order banner (displays Ficha + shareable Customer Ready Notification Link)
  const [lastCreatedOrder, setLastCreatedOrder] = useState<{
    order: Order;
    phone: string;
  } | null>(null);
  const [copiedTrackingOrderId, setCopiedTrackingOrderId] = useState<string | null>(null);
  const [lanOrigins, setLanOrigins] = useState<string[]>([]);
  const [officialHostingLive, setOfficialHostingLive] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    const bridge = typeof window !== 'undefined' ? window.obreraDesktop : undefined;
    if (!bridge?.getNetworkInfo) return;
    void bridge
      .getNetworkInfo()
      .then((info) => {
        if (active && info && Array.isArray(info.lanOrigins)) {
          setLanOrigins(info.lanOrigins);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!OFFICIAL_HOSTING_ORIGIN) return;
    let active = true;
    void fetch(OFFICIAL_HOSTING_ORIGIN, { method: 'GET', cache: 'no-store' })
      .then((res) => {
        if (active) setOfficialHostingLive(res.ok);
      })
      .catch(() => {
        if (active) setOfficialHostingLive(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const effectivePublicOrigin = useMemo(() => {
    const browserOrigin =
      typeof window !== 'undefined' ? window.location.origin : 'https://laobrera.pos';
    const fallback =
      OFFICIAL_HOSTING_ORIGIN && officialHostingLive
        ? OFFICIAL_HOSTING_ORIGIN
        : lanOrigins.length > 0 && /^https?:\/\/(localhost|127\.|169\.254\.)/i.test(browserOrigin)
          ? lanOrigins[0]
          : browserOrigin;
    const stored = readStoredQrOrigin().trim();
    const isPrivateOrLocal =
      /^https?:\/\/(localhost|127\.|169\.254\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
        stored
      );
    if (OFFICIAL_HOSTING_ORIGIN && officialHostingLive && (!stored || isPrivateOrLocal)) {
      return OFFICIAL_HOSTING_ORIGIN;
    }
    if (
      lanOrigins.length > 0 &&
      stored &&
      /^https?:\/\/(localhost|127\.|169\.254\.)/i.test(stored)
    ) {
      return lanOrigins[0];
    }
    if (
      OFFICIAL_HOSTING_ORIGIN &&
      stored.replace(/\/+$/, '') === OFFICIAL_HOSTING_ORIGIN &&
      !officialHostingLive
    ) {
      return fallback;
    }
    return normalizeQrOrigin(stored, fallback);
  }, [showQrPanel, lanOrigins, officialHostingLive]);

  // Persist unsent NEW order draft automatically so update restarts never lose in-progress orders
  useEffect(() => {
    if (addingToOrderId) return;
    if (draftItems.length === 0) {
      removePersistentItem(WAITER_DRAFT_STORAGE_KEY);
      return;
    }
    const snapshot: SavedWaiterDraft = {
      serviceType,
      diners,
      activeDinerId,
      draftItems,
      splitSharedEqually,
      orderNotes,
      customerName,
      phone,
      street,
      colony,
      reference,
    };
    try {
      writePersistentItem(WAITER_DRAFT_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore storage write errors
    }
  }, [
    addingToOrderId,
    serviceType,
    diners,
    activeDinerId,
    draftItems,
    splitSharedEqually,
    orderNotes,
    customerName,
    phone,
    street,
    colony,
    reference,
  ]);

  // Menu filters
  const [selectedCategory, setSelectedCategory] = useState<MenuCategoryId | 'all'>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [editingNoteLineId, setEditingNoteLineId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [servingOrderId, setServingOrderId] = useState<string | null>(null);

  const activeOrders = useMemo(
    () =>
      orders
        .filter((o) => o.status !== 'paid' && o.status !== 'cancelled')
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [orders]
  );

  const activeOrdersByTable = useMemo(() => {
    const map = new Map<ServiceType, Order>();
    for (const order of activeOrders) {
      if (!map.has(order.serviceType)) {
        map.set(order.serviceType, order);
      }
    }
    return map;
  }, [activeOrders]);

  const targetAddOrder = useMemo(
    () => (addingToOrderId ? orders.find((o) => o.id === addingToOrderId) || null : null),
    [addingToOrderId, orders]
  );

  const lockedDinerIds = useMemo(() => {
    const ids = new Set<string>();
    if (!targetAddOrder) return ids;
    for (const d of targetAddOrder.diners) {
      ids.add(d.id);
    }
    return ids;
  }, [targetAddOrder]);

  const readyToServeOrders = useMemo(
    () => orders.filter((o) => o.status === 'ready'),
    [orders]
  );

  const filteredMenu = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return menuItems.filter((item) => {
      if (!q && selectedCategory !== 'all' && item.categoryId !== selectedCategory) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q);
    });
  }, [menuItems, selectedCategory, searchTerm]);

  const nextDefaultTableNumber = useMemo(
    () => getNextDefaultTableNumber(allTables),
    [allTables]
  );

  const activeEditableItems = addingToOrderId ? stagedAddedItems : draftItems;
  const stagedAddedSubtotal = useMemo(
    () => calculateItemsSubtotal(stagedAddedItems),
    [stagedAddedItems]
  );
  const draftSubtotal = useMemo(() => calculateItemsSubtotal(draftItems), [draftItems]);
  const dinerBreakdowns = useMemo(
    () =>
      calculateDinerBreakdowns(
        diners,
        addingToOrderId && targetAddOrder
          ? [...targetAddOrder.items, ...stagedAddedItems]
          : draftItems,
        splitSharedEqually
      ),
    [diners, addingToOrderId, targetAddOrder, stagedAddedItems, draftItems, splitSharedEqually]
  );

  const resetDraft = (nextService: ServiceType = serviceType) => {
    setAddingToOrderId(null);
    setStagedAddedItems([]);
    setServiceType(nextService);
    const fresh = createInitialDiners();
    setDiners(fresh);
    setActiveDinerId(fresh[0].id);
    setDraftItems([]);
    setSplitSharedEqually(true);
    setOrderNotes('');
    setCustomerName('');
    setPhone('');
    setStreet('');
    setColony('');
    setReference('');
    setFormError(null);
    setEditingNoteLineId(null);
  };

  // Auto-exit add-only mode ONLY if order was paid or cancelled in real time
  useEffect(() => {
    if (!addingToOrderId) return;
    const liveOrder = orders.find((o) => o.id === addingToOrderId);
    if (!liveOrder || liveOrder.status === 'paid' || liveOrder.status === 'cancelled') {
      setAddingToOrderId(null);
      setStagedAddedItems([]);
      const fresh = createInitialDiners();
      setDiners(fresh);
      setActiveDinerId(fresh[0].id);
      setOrderNotes('');
      setFormError(null);
      notify('La orden fue cobrada o cerrada; se salió del modo agregar platillos.', 'info');
    }
  }, [addingToOrderId, orders, notify]);

  const enterAddOnlyModeForOrder = (order: Order) => {
    setAddingToOrderId(order.id);
    setServiceType(order.serviceType);
    const nextDiners = order.diners.length > 0 ? order.diners : createInitialDiners();
    setDiners(nextDiners);
    setActiveDinerId(nextDiners.find((d) => !d.isShared)?.id || nextDiners[0]?.id || 'diner-1');
    setStagedAddedItems([]);
    setSplitSharedEqually(order.splitSharedEqually);
    setOrderNotes(order.orderNotes);
    setFormError(null);
    setEditingNoteLineId(null);
    const fichaTag = formatTicketNumber(order.ticketNumber);
    notify(
      `Modo solo adición: ${order.serviceType} · ${order.folio}${fichaTag ? ` (Ficha ${fichaTag})` : ''}. Selecciona nuevos platillos para enviar a Cocina.`,
      'info'
    );
  };

  const handleMarkServed = async (orderId: string) => {
    if (servingOrderId) return;
    setServingOrderId(orderId);
    try {
      await updateOrderStatus(orderId, 'served');
    } finally {
      setServingOrderId(null);
    }
  };

  const handleQuickAddTable = async () => {
    if (addingQuickTable) return;
    setAddingQuickTable(true);
    try {
      const { table, session } = await addCustomTable();
      setServiceType(table.serviceType);
      const qrUrl = buildTableQrUrl(
        effectivePublicOrigin,
        session.tableId,
        session.sessionToken,
        table.serviceType
      );
      const { wifiName, wifiPassword } = readStoredCardWifi();
      const cardRes = await downloadQrTableCardImage({
        serviceType: table.serviceType,
        qrUrl,
        pin: session.pin,
        wifiName,
        wifiPassword,
      });
      if (cardRes.ok) {
        notify(
          `${table.serviceType} agregada (NIP ${session.pin}) · Tarjeta PNG descargada: ${cardRes.filename}`,
          'success'
        );
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'No se pudo agregar la nueva mesa.', 'error');
    } finally {
      setAddingQuickTable(false);
    }
  };

  const handleCopyOrderTrackingLink = async (order: Order) => {
    if (!order.trackingToken) return;
    const orderTableId = tableIdFromServiceType(order.serviceType, allTables);
    const url = buildOrderTrackingUrl(
      effectivePublicOrigin,
      order.id,
      order.trackingToken,
      orderTableId
    );
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedTrackingOrderId(order.id);
      notify(
        `Enlace de seguimiento y aviso de ${order.serviceType} (${formatTicketNumber(order.ticketNumber) || order.folio}) copiado.`,
        'success'
      );
      window.setTimeout(() => {
        setCopiedTrackingOrderId((prev) => (prev === order.id ? null : prev));
      }, 2400);
    } else {
      notify('No se pudo copiar el enlace al portapapeles.', 'error');
    }
  };

  const handleSelectTableFromMap = (slot: ServiceType) => {
    const existing = activeOrdersByTable.get(slot);
    setServiceType(slot);
    setFormError(null);

    // For restaurant tables with any unpaid active order, open strict add-only mode directly!
    if (existing && isTableServiceType(slot)) {
      enterAddOnlyModeForOrder(existing);
    } else {
      resetDraft(slot);
    }
  };

  const handleAddDiner = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newDinerName.trim().slice(0, 80);
    if (clean.length < 2) {
      setFormError('Escribe al menos 2 caracteres para el nombre del comensal.');
      return;
    }
    if (diners.length >= MAX_DINERS_PER_ORDER) {
      setFormError(`Máximo ${MAX_DINERS_PER_ORDER} cuentas por orden.`);
      return;
    }
    const id = `diner-${Date.now()}`;
    const newDiner: OrderDiner = { id, label: clean, isShared: false };
    const sharedIdx = diners.findIndex((d) => d.isShared);
    const nextDiners =
      sharedIdx >= 0
        ? [...diners.slice(0, sharedIdx), newDiner, ...diners.slice(sharedIdx)]
        : [...diners, newDiner];

    setDiners(nextDiners);
    setActiveDinerId(id);
    setNewDinerName('');
    setFormError(null);
  };

  const handleRemoveDiner = (dinerId: string) => {
    // In add-only mode, diners that already exist on the order are locked and cannot be removed
    if (addingToOrderId && lockedDinerIds.has(dinerId)) {
      return;
    }
    const personal = diners.filter((d) => !d.isShared);
    if (personal.length <= 1) return;
    const remaining = diners.filter((d) => d.id !== dinerId);
    setDiners(remaining);
    if (addingToOrderId) {
      setStagedAddedItems((prev) => prev.filter((i) => i.dinerId !== dinerId));
    } else {
      setDraftItems((prev) => prev.filter((i) => i.dinerId !== dinerId));
    }
    if (activeDinerId === dinerId) {
      const next = remaining.find((d) => !d.isShared) || remaining[0];
      if (next) setActiveDinerId(next.id);
    }
  };

  const handleAddDish = (dish: MenuItem) => {
    if (!dish.available) {
      notify(`${dish.name} está marcado como Agotado (86).`, 'error');
      return;
    }
    const existingCount = addingToOrderId && targetAddOrder ? targetAddOrder.items.length : 0;
    const currentList = addingToOrderId ? stagedAddedItems : draftItems;
    const willMerge = currentList.some(
      (line) => line.dishId === dish.id && line.dinerId === activeDinerId && line.notes === ''
    );
    if (!willMerge && existingCount + currentList.length >= MAX_ITEMS_PER_ORDER) {
      setFormError(`Máximo ${MAX_ITEMS_PER_ORDER} líneas de platillos por comanda.`);
      return;
    }
    setFormError(null);

    const updater = (prev: OrderLineItem[]): OrderLineItem[] => {
      const existingIdx = prev.findIndex(
        (line) => line.dishId === dish.id && line.dinerId === activeDinerId && line.notes === ''
      );
      if (existingIdx >= 0) {
        return prev.map((line, idx) =>
          idx === existingIdx ? { ...line, qty: Math.min(99, line.qty + 1) } : line
        );
      }
      const newLine: OrderLineItem = {
        lineId: `ln-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        dishId: dish.id,
        name: dish.name,
        categoryId: dish.categoryId,
        station: dish.station,
        unitPrice: dish.price,
        qty: 1,
        dinerId: activeDinerId,
        notes: '',
      };
      return [...prev, newLine];
    };

    if (addingToOrderId) {
      setStagedAddedItems(updater);
    } else {
      setDraftItems(updater);
    }
  };

  const handleChangeLineQty = (lineId: string, delta: number) => {
    const updater = (prev: OrderLineItem[]) =>
      prev
        .map((line) => (line.lineId === lineId ? { ...line, qty: Math.min(99, line.qty + delta) } : line))
        .filter((line) => line.qty > 0);
    if (addingToOrderId) {
      setStagedAddedItems(updater);
    } else {
      setDraftItems(updater);
    }
  };

  const handleUpdateLineNote = (lineId: string, notes: string) => {
    const updater = (prev: OrderLineItem[]) =>
      prev.map((line) =>
        line.lineId === lineId ? { ...line, notes: notes.slice(0, MAX_LINE_NOTES_LENGTH) } : line
      );
    if (addingToOrderId) {
      setStagedAddedItems(updater);
    } else {
      setDraftItems(updater);
    }
  };

  const handleSubmitOrder = async () => {
    setFormError(null);

    const itemsToCheck = addingToOrderId ? stagedAddedItems : draftItems;
    const unavailableItem = itemsToCheck.find((line) => {
      const catalogDish = menuItems.find((m) => m.id === line.dishId);
      return catalogDish && !catalogDish.available;
    });
    if (unavailableItem) {
      setFormError(
        `"${unavailableItem.name}" fue marcado como Agotado (86) por Administración. Quítalo antes de enviar.`
      );
      return;
    }

    if (addingToOrderId && targetAddOrder) {
      const addCheck = validateAddOnlyOrderAppend({
        existingOrder: targetAddOrder,
        addedItems: stagedAddedItems,
      });
      if (!addCheck.valid) {
        setFormError(addCheck.error || 'Selecciona al menos un platillo nuevo para agregar.');
        return;
      }

      setSubmitting(true);
      try {
        await appendItemsToOrder({
          orderId: targetAddOrder.id,
          diners,
          addedItems: stagedAddedItems,
          splitSharedEqually,
          orderNotes,
        });
        resetDraft(serviceType);
      } catch (err) {
        setFormError(extractFriendlyErrorMessage(err, 'No se pudieron agregar los platillos.'));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const validationError = validateNewOrderInput({
      serviceType,
      diners,
      items: draftItems,
      customerName,
      phone,
      street,
      colony,
      reference,
    });
    if (validationError) {
      setFormError(validationError);
      return;
    }

    const capturedPhone = phone;
    setSubmitting(true);
    try {
      const created = await createOrder({
        serviceType,
        diners,
        items: draftItems,
        splitSharedEqually,
        orderNotes,
        customerName,
        phone,
        street,
        colony,
        reference,
      });
      setLastCreatedOrder({ order: created, phone: capturedPhone });
      resetDraft(serviceType);
    } catch (err) {
      setFormError(extractFriendlyErrorMessage(err, 'No se pudo enviar la comanda.'));
    } finally {
      setSubmitting(false);
    }
  };

  const activeDiner = diners.find((d) => d.id === activeDinerId) || diners[0];
  const stagedUnitsCount = useMemo(
    () => stagedAddedItems.reduce((sum, i) => sum + i.qty, 0),
    [stagedAddedItems]
  );

  return (
    <div className="space-y-6">
      {/* Newly Created Order Confirmation with Random Ficha & Automatic Ready Notification Link */}
      {lastCreatedOrder && (
        <section
          role="status"
          aria-label="Ficha de pedido generada"
          className="bg-emerald-950/50 border border-emerald-700/70 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-md bg-amber-500 text-stone-950 font-mono-tabular text-xs font-extrabold">
                FICHA {formatTicketNumber(lastCreatedOrder.order.ticketNumber) || '#--'}
              </span>
              <span className="text-sm font-semibold text-white">
                {lastCreatedOrder.order.serviceType} · {lastCreatedOrder.order.folio}
              </span>
              <span className="text-xs text-emerald-300 font-medium">
                Enviado a Cocina en tiempo real
              </span>
            </div>
            <p className="text-xs text-emerald-200/90">
              Comparte el enlace de seguimiento para que el cliente reciba notificación automática en cuanto su pedido esté listo (aunque cierre la página).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {lastCreatedOrder.order.trackingToken && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyOrderTrackingLink(lastCreatedOrder.order)}
                  className="px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
                >
                  {copiedTrackingOrderId === lastCreatedOrder.order.id ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Enlace Copiado</span>
                    </>
                  ) : (
                    <>
                      <Bell className="w-3.5 h-3.5" />
                      <span>Copiar Enlace de Aviso</span>
                    </>
                  )}
                </button>
                <a
                  href={buildWhatsAppShareUrl({
                    phone: lastCreatedOrder.phone,
                    serviceType: lastCreatedOrder.order.serviceType,
                    folio: lastCreatedOrder.order.folio,
                    ticketNumber: lastCreatedOrder.order.ticketNumber,
                    trackingUrl: buildOrderTrackingUrl(
                      effectivePublicOrigin,
                      lastCreatedOrder.order.id,
                      lastCreatedOrder.order.trackingToken,
                      tableIdFromServiceType(lastCreatedOrder.order.serviceType, allTables)
                    ),
                  })}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-2 rounded-lg bg-[#1c2b22] hover:bg-[#24392d] border border-emerald-700/70 text-emerald-200 text-xs font-semibold inline-flex items-center gap-1.5 transition"
                >
                  <MessageCircle className="w-3.5 h-3.5" />
                  <span>Enviar por WhatsApp</span>
                </a>
              </>
            )}
            <button
              type="button"
              onClick={() => setLastCreatedOrder(null)}
              className="px-2.5 py-2 rounded-lg text-xs text-stone-300 hover:text-white cursor-pointer"
            >
              Cerrar
            </button>
          </div>
        </section>
      )}

      {/* Live Kitchen-Ready Banner for Waiters */}
      {readyToServeOrders.length > 0 && (
        <section
          aria-label="Órdenes listas en cocina para entregar"
          className="bg-[#181412] border border-emerald-700/50 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
        >
          <div className="space-y-0.5">
            <h2 className="font-heading text-base uppercase tracking-wide text-emerald-400">
              Listas para Recoger en Cocina ({readyToServeOrders.length})
            </h2>
            <p className="text-xs text-stone-400">
              Marca como servida en cuanto entregues los platillos en la mesa para habilitar caja.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {readyToServeOrders.map((order) => {
              const isBusy = servingOrderId === order.id;
              const fichaTag = formatTicketNumber(order.ticketNumber);
              return (
                <button
                  key={order.id}
                  type="button"
                  disabled={servingOrderId !== null}
                  onClick={() => void handleMarkServed(order.id)}
                  className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {isBusy
                      ? 'Actualizando...'
                      : `Servir ${order.serviceType}${fichaTag ? ` (${fichaTag})` : ''} · ${order.folio}`}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Restaurant Floor Map */}
      <section
        aria-label="Mapa de mesas en tiempo real"
        className="bg-[#161210] border border-stone-800 rounded-xl p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-heading text-base uppercase tracking-wide text-white">
              Mapa de Mesas y Servicio ({allTables.length} Mesas)
            </h2>
            <p className="text-xs text-stone-400">
              Toca una mesa libre para tomar comanda nueva, o una mesa ocupada para ver su pedido y solo agregar más platillos.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-xs text-stone-400">
            <button
              type="button"
              disabled={addingQuickTable}
              onClick={() => void handleQuickAddTable()}
              className="px-3 py-1.5 rounded-lg bg-orange-600/20 hover:bg-orange-600/30 disabled:opacity-60 border border-orange-500/60 text-amber-300 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>
                {addingQuickTable
                  ? 'Creando mesa...'
                  : `+ Mesa ${nextDefaultTableNumber} (QR Auto)`}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowQrPanel((prev) => !prev)}
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition ${
                showQrPanel || pendingQrCount > 0
                  ? 'bg-orange-600/20 border-orange-500 text-amber-300'
                  : 'bg-[#120f0d] border-stone-700 text-stone-200 hover:border-stone-500'
              }`}
            >
              <QrCode className="w-3.5 h-3.5" />
              <span>
                {showQrPanel
                  ? 'Ocultar Panel QR'
                  : pendingQrCount > 0
                    ? `Mesas QR (${pendingQrCount} pendientes)`
                    : 'Mesas QR y PIN'}
              </span>
            </button>
            <span className="hidden md:inline">Libre</span>
            <span className="hidden md:inline" aria-hidden="true">·</span>
            <span className="hidden md:inline text-amber-400">En Cocina</span>
            <span className="hidden md:inline" aria-hidden="true">·</span>
            <span className="hidden md:inline text-emerald-400">Lista</span>
            <span className="hidden md:inline" aria-hidden="true">·</span>
            <span className="hidden md:inline text-sky-400">Por Cobrar</span>
          </div>
        </div>

        {showQrPanel && (
          <div className="pt-2">
            <QrTablesPanel />
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 xl:grid-cols-10 gap-2">
          {allServiceTypes.map((slot) => {
            const active = activeOrdersByTable.get(slot);
            const isSelected = serviceType === slot;
            const statusMeta = active ? ORDER_STATUS_META[active.status] : null;
            const isTable = isTableServiceType(slot);
            const fichaTag = active ? formatTicketNumber(active.ticketNumber) : '';

            return (
              <button
                key={slot}
                type="button"
                onClick={() => handleSelectTableFromMap(slot)}
                className={`p-2.5 rounded-lg border text-left transition cursor-pointer ${
                  isSelected
                    ? 'bg-orange-600/15 border-orange-500 text-white'
                    : active
                      ? 'bg-[#1f1a17] border-stone-700 hover:border-amber-500/70 text-stone-100'
                      : 'bg-[#120f0d] border-stone-800/90 hover:border-stone-700 text-stone-300'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold truncate">
                    {isTable
                      ? slot
                      : slot === TAKEOUT_SERVICE_TYPE
                        ? 'Llevar'
                        : 'Domicilio'}
                  </span>
                  {fichaTag && (
                    <span className="text-[10px] font-mono-tabular font-bold text-amber-300 shrink-0">
                      {fichaTag}
                    </span>
                  )}
                </div>
                <div
                  className={`text-[11px] mt-0.5 truncate ${
                    statusMeta ? statusMeta.colorClass : 'text-stone-500'
                  }`}
                >
                  {statusMeta ? statusMeta.shortLabel : 'Libre'}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Active Orders List (Waiter can inspect table orders ONLY to add more dishes) */}
      {activeOrders.length > 0 && (
        <section
          aria-label="Pedidos activos en mesas para agregar más platillos"
          className="bg-[#161210] border border-stone-800 rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-heading text-base uppercase tracking-wide text-white flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Pedidos Activos ({activeOrders.length}) · Solo Agregar Más Platillos</span>
              </h2>
              <p className="text-xs text-stone-400">
                Consulta cualquier pedido activo para agregar platillos extra que pida el cliente; los cambios llegan automáticamente a Cocina resaltando lo nuevo.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {activeOrders.map((order) => {
              const meta = ORDER_STATUS_META[order.status];
              const isSelectedForAdd = addingToOrderId === order.id;
              const fichaTag = formatTicketNumber(order.ticketNumber);
              return (
                <div
                  key={order.id}
                  className={`p-3.5 rounded-lg border flex flex-col justify-between gap-3 ${
                    isSelectedForAdd
                      ? 'bg-orange-600/15 border-orange-500'
                      : 'bg-[#120f0d] border-stone-800'
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                        <span className="font-heading text-base uppercase tracking-wide text-white">
                          {order.serviceType}
                        </span>
                        {fichaTag && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 font-mono-tabular text-[11px] font-bold text-amber-300">
                            Ficha {fichaTag}
                          </span>
                        )}
                      </div>
                      <span className="font-mono-tabular text-sm font-bold text-amber-400 shrink-0">
                        {formatMXN(order.subtotal)}
                      </span>
                    </div>

                    <p className="text-[11px] text-stone-400">
                      <span className={meta.colorClass}>{meta.label}</span> · {order.folio}
                      {order.orderSource === 'qr' ? ' · QR' : ''}
                    </p>

                    <p className="text-xs text-stone-300 line-clamp-2">
                      {order.items.map((i) => `${i.qty}x ${i.name}`).join(' · ')}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-stone-800/80">
                    <button
                      type="button"
                      onClick={() => enterAddOnlyModeForOrder(order)}
                      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition ${
                        isSelectedForAdd
                          ? 'bg-orange-600 text-white'
                          : 'bg-stone-800 hover:bg-orange-600 text-stone-100'
                      }`}
                    >
                      <PlusCircle className="w-3.5 h-3.5" />
                      <span>
                        {isSelectedForAdd ? 'Agregando a este pedido' : 'Ver y Agregar Platillos'}
                      </span>
                    </button>

                    {order.trackingToken && (
                      <button
                        type="button"
                        onClick={() => void handleCopyOrderTrackingLink(order)}
                        title="Copiar enlace de aviso automático para el cliente"
                        className="px-2.5 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-800 border border-stone-700 text-stone-200 text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                      >
                        {copiedTrackingOrderId === order.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span>Aviso</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Main Split Workspace: Menu Catalog (Left) + Order Ticket Builder / Add-Only Composer (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Menu Catalog */}
        <section className="xl:col-span-7 bg-[#161210] border border-stone-800 rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-heading text-xl uppercase tracking-wide text-white">
                Menú Oficial LA OBRERA
              </h2>
              <p className="text-xs text-stone-400">
                {addingToOrderId && targetAddOrder ? (
                  <>
                    Agregando <strong className="text-orange-400">platillos nuevos</strong> a{' '}
                    <strong className="text-white">{targetAddOrder.serviceType}</strong> · Comensal:{' '}
                    <strong className="text-amber-400">{activeDiner?.label}</strong>
                  </>
                ) : (
                  <>
                    Agregando a la cuenta de{' '}
                    <strong className="text-amber-400">{activeDiner?.label}</strong>
                  </>
                )}
              </p>
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-stone-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <label htmlFor="waiter-menu-search" className="sr-only">
                Buscar platillo
              </label>
              <input
                id="waiter-menu-search"
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar corte, mixote, bebida..."
                className="w-full pl-9 pr-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 focus:border-orange-500 focus:outline-none text-sm text-white placeholder-stone-500"
              />
            </div>
          </div>

          {/* Interactive Category Filter Bar */}
          <div className="flex items-center sm:flex-wrap gap-1.5 overflow-x-auto no-scrollbar pb-2.5 border-b border-stone-800">
            <button
              type="button"
              onClick={() => setSelectedCategory('all')}
              className={`px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition ${
                selectedCategory === 'all'
                  ? 'bg-orange-600 text-white'
                  : 'text-stone-400 hover:text-white hover:bg-stone-800/80'
              }`}
            >
              Todos ({menuItems.length})
            </button>
            {MENU_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setSelectedCategory(cat.id)}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition ${
                  selectedCategory === cat.id
                    ? 'bg-orange-600 text-white'
                    : 'text-stone-400 hover:text-white hover:bg-stone-800/80'
                }`}
              >
                {cat.title}
              </button>
            ))}
          </div>

          {/* Menu Grid */}
          {filteredMenu.length === 0 ? (
            <div className="py-12 text-center text-sm text-stone-400">
              No se encontraron platillos con &ldquo;{searchTerm}&rdquo;.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[620px] overflow-y-auto pr-1">
              {filteredMenu.map((dish) => {
                const qtyForActive = activeEditableItems
                  .filter((i) => i.dishId === dish.id && i.dinerId === activeDinerId)
                  .reduce((acc, i) => acc + i.qty, 0);

                return (
                  <div
                    key={dish.id}
                    className={`p-3.5 rounded-lg border transition flex items-start justify-between gap-3 ${
                      !dish.available
                        ? 'bg-[#120f0d] border-stone-800/60 opacity-60'
                        : qtyForActive > 0
                          ? 'bg-[#1f1916] border-orange-600/60'
                          : 'bg-[#1a1613] border-stone-800 hover:border-stone-600'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-baseline gap-2">
                        <h3 className="text-sm font-semibold text-white leading-snug">
                          {dish.name}
                        </h3>
                        {!dish.available && (
                          <span className="text-[11px] font-semibold text-red-400">Agotado</span>
                        )}
                      </div>
                      <p className="text-xs text-stone-400 line-clamp-2">{dish.desc}</p>
                      <div className="text-xs text-stone-500 flex items-center gap-2 pt-0.5">
                        <span className="font-mono-tabular text-sm font-semibold text-amber-400">
                          {formatMXN(dish.price)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="capitalize">{dish.station}</span>
                        {qtyForActive > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-orange-400 font-medium">
                              {addingToOrderId ? `+${qtyForActive} nuevo` : `${qtyForActive} en cuenta`}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={!dish.available}
                      onClick={() => handleAddDish(dish)}
                      aria-label={`Agregar ${dish.name}`}
                      className={`px-3 py-2 rounded-lg text-xs font-semibold shrink-0 flex items-center gap-1 transition ${
                        dish.available
                          ? 'bg-stone-800 hover:bg-orange-600 text-white cursor-pointer'
                          : 'bg-stone-900 text-stone-600 cursor-not-allowed'
                      }`}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Agregar</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Active Order (Strict Add-Only) OR New Order Builder */}
        <section
          className={`xl:col-span-5 bg-[#161210] border rounded-xl p-4 sm:p-5 space-y-4 ${
            addingToOrderId ? 'border-orange-500/70' : 'border-stone-800'
          }`}
        >
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-stone-800">
            <div>
              <div className="flex items-center flex-wrap gap-2">
                <h2 className="font-heading text-xl uppercase tracking-wide text-white">
                  {addingToOrderId && targetAddOrder
                    ? `Agregar Platillos · ${targetAddOrder.serviceType}`
                    : `Nueva Comanda · ${serviceType}`}
                </h2>
                {addingToOrderId && targetAddOrder?.ticketNumber && (
                  <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 font-mono-tabular text-xs font-bold text-amber-300">
                    Ficha {formatTicketNumber(targetAddOrder.ticketNumber)}
                  </span>
                )}
              </div>
              <p className="text-xs text-stone-400 mt-0.5">
                {addingToOrderId && targetAddOrder
                  ? `Solo adición (${targetAddOrder.folio}) · Los platillos ya ordenados están bloqueados y los nuevos llegan resaltados a Cocina.`
                  : 'Cuentas separadas por persona · Se asigna Ficha aleatoria automática al enviar'}
              </p>
            </div>
            {addingToOrderId && (
              <button
                type="button"
                onClick={() => resetDraft(serviceType)}
                className="px-2.5 py-1.5 rounded-md border border-stone-700 text-xs text-stone-300 hover:text-white shrink-0 cursor-pointer"
              >
                Salir / Nueva
              </button>
            )}
          </div>

          {/* Diners / Per-Person Accounts Bar */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-stone-200 flex items-center gap-1.5">
                <Users className="w-4 h-4 text-amber-400" />
                <span>Comensales (Cuentas por Persona)</span>
              </span>
              <label className="flex items-center gap-1.5 text-stone-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={splitSharedEqually}
                  onChange={(e) => setSplitSharedEqually(e.target.checked)}
                  className="accent-orange-600"
                />
                <span>Dividir Al Centro</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {diners.map((diner) => {
                const isSelected = activeDinerId === diner.id;
                const breakdown = dinerBreakdowns.find((b) => b.diner.id === diner.id);
                const isLockedDiner = Boolean(addingToOrderId && lockedDinerIds.has(diner.id));
                return (
                  <div key={diner.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setActiveDinerId(diner.id)}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                        isSelected
                          ? 'bg-orange-600 text-white'
                          : 'bg-[#1f1a17] text-stone-300 hover:bg-stone-800 border border-stone-800'
                      }`}
                    >
                      {diner.label}
                      {breakdown && breakdown.ownSubtotal > 0
                        ? ` · ${formatMXN(breakdown.ownSubtotal)}`
                        : ''}
                    </button>
                    {!diner.isShared &&
                      !isLockedDiner &&
                      diners.filter((d) => !d.isShared).length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveDiner(diner.id)}
                          aria-label={`Quitar cuenta de ${diner.label}`}
                          className="p-1.5 rounded-md text-stone-500 hover:text-red-400 hover:bg-stone-900 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                  </div>
                );
              })}
            </div>

            <form onSubmit={handleAddDiner} className="flex items-center gap-2">
              <label htmlFor="new-diner-input" className="sr-only">
                Nombre del comensal
              </label>
              <input
                id="new-diner-input"
                type="text"
                maxLength={80}
                value={newDinerName}
                onChange={(e) => setNewDinerName(e.target.value)}
                placeholder="Agregar persona (ej. Carlos Mendoza)..."
                className="flex-1 px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 focus:border-orange-500 focus:outline-none text-xs text-white placeholder-stone-500"
              />
              <button
                type="submit"
                className="px-3 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 text-stone-100 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition"
              >
                <UserPlus className="w-3.5 h-3.5 text-amber-400" />
                <span>Agregar</span>
              </button>
            </form>
          </div>

          {/* Delivery / Takeout Private Customer Fields (PII Isolated, new orders only) */}
          {!addingToOrderId &&
            (serviceType === DELIVERY_SERVICE_TYPE || serviceType === TAKEOUT_SERVICE_TYPE) && (
              <div className="p-3.5 rounded-lg bg-[#120f0d] border border-stone-800 space-y-2.5">
                <p className="text-xs font-semibold text-amber-400 flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5" />
                  <span>
                    Datos Privados del Cliente (
                    {serviceType === DELIVERY_SERVICE_TYPE ? 'Requerido' : 'Opcional'})
                  </span>
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    maxLength={MAX_CUSTOMER_NAME_LENGTH}
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Nombre completo del cliente"
                    aria-label="Nombre completo del cliente"
                    className="px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                  <input
                    type="tel"
                    maxLength={MAX_PHONE_LENGTH}
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="Teléfono / WhatsApp"
                    aria-label="Teléfono del cliente"
                    className="px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                </div>
                {serviceType === DELIVERY_SERVICE_TYPE && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        maxLength={MAX_STREET_LENGTH}
                        value={street}
                        onChange={(e) => setStreet(e.target.value)}
                        placeholder="Calle y número *"
                        aria-label="Calle y número"
                        className="px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                      />
                      <input
                        type="text"
                        maxLength={MAX_COLONY_LENGTH}
                        value={colony}
                        onChange={(e) => setColony(e.target.value)}
                        placeholder="Colonia *"
                        aria-label="Colonia"
                        className="px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                      />
                    </div>
                    <input
                      type="text"
                      maxLength={MAX_REFERENCE_LENGTH}
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                      placeholder="Referencia del domicilio *"
                      aria-label="Referencia del domicilio"
                      className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                    />
                  </>
                )}
                <p className="text-[11px] text-stone-500">
                  Privacidad protegida: Cocina no visualiza teléfono ni dirección. Al enviar se generará un enlace de aviso automático para el cliente.
                </p>
              </div>
            )}

          {/* ADD-ONLY MODE: Existing Locked Items + Newly Staged Items */}
          {addingToOrderId && targetAddOrder ? (
            <div className="space-y-3">
              {/* Locked Existing Items (Read-Only) */}
              <div className="p-3 rounded-lg bg-[#110e0c] border border-stone-800 space-y-2 max-h-[180px] overflow-y-auto">
                <div className="flex items-center justify-between text-[11px] text-stone-400">
                  <span className="font-semibold uppercase tracking-wide inline-flex items-center gap-1.5 text-stone-300">
                    <Lock className="w-3 h-3 text-amber-400" />
                    <span>Ya pedidos ({targetAddOrder.items.reduce((s, i) => s + i.qty, 0)}) · Bloqueados</span>
                  </span>
                  <span className="font-mono-tabular font-semibold text-stone-300">
                    {formatMXN(targetAddOrder.subtotal)}
                  </span>
                </div>
                <ul className="space-y-1 text-xs">
                  {targetAddOrder.items.map((item) => {
                    const dinerName =
                      targetAddOrder.diners.find((d) => d.id === item.dinerId)?.label || '';
                    return (
                      <li
                        key={item.lineId}
                        className="flex items-center justify-between gap-2 text-stone-400"
                      >
                        <span className="truncate">
                          <strong className="text-stone-300 font-mono-tabular">{item.qty}x</strong>{' '}
                          {item.name}
                          {dinerName ? ` · ${dinerName}` : ''}
                          {item.notes ? ` (${item.notes})` : ''}
                        </span>
                        <span className="font-mono-tabular shrink-0">
                          {formatMXN(item.unitPrice * item.qty)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>

              {/* Newly Staged Additions to Send to Kitchen */}
              <div className="p-3 rounded-lg bg-orange-950/20 border border-orange-600/50 space-y-2.5 max-h-[240px] overflow-y-auto">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-amber-300 uppercase tracking-wide flex items-center gap-1.5">
                    <PlusCircle className="w-3.5 h-3.5 text-orange-400" />
                    <span>Nuevos platillos por agregar ({stagedUnitsCount})</span>
                  </span>
                  <span className="font-mono-tabular font-bold text-orange-300">
                    +{formatMXN(stagedAddedSubtotal)}
                  </span>
                </div>

                {stagedAddedItems.length === 0 ? (
                  <p className="py-6 text-center text-xs text-stone-400 border border-dashed border-orange-900/60 rounded-lg">
                    Toca platillos del menú a la izquierda para agregarlos a este pedido.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {stagedAddedItems.map((line) => {
                      const dinerName = diners.find((d) => d.id === line.dinerId)?.label || '';
                      return (
                        <div key={line.lineId} className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="min-w-0 flex-1">
                              <p className="text-white font-medium truncate">
                                <span className="text-orange-400 font-bold mr-1">NUEVO</span>
                                {line.name}
                              </p>
                              <div className="text-[11px] text-stone-400 flex items-center gap-2">
                                <span>{dinerName}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditingNoteLineId(
                                      editingNoteLineId === line.lineId ? null : line.lineId
                                    )
                                  }
                                  className="text-amber-400 hover:underline cursor-pointer"
                                >
                                  {line.notes ? `Nota: ${line.notes}` : '+ Término / Nota'}
                                </button>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleChangeLineQty(line.lineId, -1)}
                                aria-label={`Quitar uno de ${line.name}`}
                                className="w-7 h-7 rounded-md bg-stone-800 hover:bg-stone-700 text-white flex items-center justify-center cursor-pointer"
                              >
                                <Minus className="w-3 h-3" />
                              </button>
                              <span className="font-mono-tabular w-5 text-center font-semibold text-white">
                                {line.qty}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleChangeLineQty(line.lineId, 1)}
                                aria-label={`Aumentar ${line.name}`}
                                className="w-7 h-7 rounded-md bg-orange-600 hover:bg-orange-500 text-white flex items-center justify-center cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                              </button>
                            </div>

                            <span className="font-mono-tabular text-xs font-semibold text-amber-300 w-16 text-right shrink-0">
                              +{formatMXN(line.unitPrice * line.qty)}
                            </span>
                          </div>

                          {editingNoteLineId === line.lineId && (
                            <div className="p-2.5 rounded-lg bg-[#0e0c0b] border border-stone-800 space-y-2">
                              <div className="flex flex-wrap gap-1">
                                {COOKING_NOTE_PRESETS.map((preset) => (
                                  <button
                                    key={preset}
                                    type="button"
                                    onClick={() => handleUpdateLineNote(line.lineId, preset)}
                                    className="px-2 py-1 rounded bg-stone-800 hover:bg-stone-700 text-[11px] text-stone-200 cursor-pointer"
                                  >
                                    {preset}
                                  </button>
                                ))}
                              </div>
                              <input
                                type="text"
                                maxLength={MAX_LINE_NOTES_LENGTH}
                                value={line.notes}
                                onChange={(e) => handleUpdateLineNote(line.lineId, e.target.value)}
                                placeholder="Ej. Término medio, sin cebolla..."
                                className="w-full px-2.5 py-1.5 rounded bg-[#161210] border border-stone-700 text-xs text-white focus:border-orange-500 focus:outline-none"
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* NEW ORDER MODE: Ordered Items Grouped by Diner */
            <div className="space-y-3 max-h-[340px] overflow-y-auto pr-1">
              {draftItems.length === 0 ? (
                <div className="py-10 text-center border border-dashed border-stone-800 rounded-lg text-xs text-stone-500">
                  Selecciona platillos del menú para armar la comanda de {serviceType}.
                </div>
              ) : (
                dinerBreakdowns.map((group) => {
                  if (group.items.length === 0 && group.sharedAllocation === 0) return null;
                  return (
                    <div
                      key={group.diner.id}
                      className="border-t border-stone-800 pt-3 first:border-t-0 first:pt-0 space-y-2"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-amber-400">{group.diner.label}</span>
                        <span className="font-mono-tabular text-stone-300 font-semibold">
                          {formatMXN(group.finalTotal)}
                        </span>
                      </div>

                      {group.items.map((line) => (
                        <div key={line.lineId} className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="min-w-0 flex-1">
                              <p className="text-stone-100 font-medium truncate">{line.name}</p>
                              <div className="text-[11px] text-stone-500 flex items-center gap-2">
                                <span className="font-mono-tabular">
                                  {formatMXN(line.unitPrice)} c/u
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditingNoteLineId(
                                      editingNoteLineId === line.lineId ? null : line.lineId
                                    )
                                  }
                                  className="text-amber-400 hover:underline cursor-pointer"
                                >
                                  {line.notes ? `Nota: ${line.notes}` : '+ Término / Nota'}
                                </button>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleChangeLineQty(line.lineId, -1)}
                                aria-label={`Disminuir ${line.name}`}
                                className="w-7 h-7 rounded-md bg-stone-800 hover:bg-stone-700 text-white flex items-center justify-center cursor-pointer"
                              >
                                <Minus className="w-3 h-3" />
                              </button>
                              <span className="font-mono-tabular w-5 text-center font-semibold text-white">
                                {line.qty}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleChangeLineQty(line.lineId, 1)}
                                aria-label={`Aumentar ${line.name}`}
                                className="w-7 h-7 rounded-md bg-orange-600 hover:bg-orange-500 text-white flex items-center justify-center cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                              </button>
                            </div>

                            <span className="font-mono-tabular text-xs font-semibold text-stone-200 w-16 text-right shrink-0">
                              {formatMXN(line.unitPrice * line.qty)}
                            </span>
                          </div>

                          {editingNoteLineId === line.lineId && (
                            <div className="p-2.5 rounded-lg bg-[#0e0c0b] border border-stone-800 space-y-2">
                              <div className="flex flex-wrap gap-1">
                                {COOKING_NOTE_PRESETS.map((preset) => (
                                  <button
                                    key={preset}
                                    type="button"
                                    onClick={() => handleUpdateLineNote(line.lineId, preset)}
                                    className="px-2 py-1 rounded bg-stone-800 hover:bg-stone-700 text-[11px] text-stone-200 cursor-pointer"
                                  >
                                    {preset}
                                  </button>
                                ))}
                              </div>
                              <input
                                type="text"
                                maxLength={MAX_LINE_NOTES_LENGTH}
                                value={line.notes}
                                onChange={(e) => handleUpdateLineNote(line.lineId, e.target.value)}
                                placeholder="Ej. Término medio, sin cebolla..."
                                className="w-full px-2.5 py-1.5 rounded bg-[#161210] border border-stone-700 text-xs text-white focus:border-orange-500 focus:outline-none"
                              />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* General Kitchen Note */}
          <div>
            <label htmlFor="order-general-notes" className="block text-xs text-stone-400 mb-1">
              Nota general para cocina (opcional)
            </label>
            <input
              id="order-general-notes"
              type="text"
              maxLength={MAX_ORDER_NOTES_LENGTH}
              value={orderNotes}
              onChange={(e) => setOrderNotes(e.target.value)}
              placeholder="Ej. Sacar entradas primero, salsas aparte..."
              className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 focus:border-orange-500 focus:outline-none text-xs text-white placeholder-stone-500"
            />
          </div>

          {formError && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
            >
              {formError}
            </div>
          )}

          {/* Footer Total + Send Button */}
          <div className="pt-3 border-t border-stone-800 space-y-3">
            {addingToOrderId && targetAddOrder ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs text-stone-400">
                  <span>Subtotal previo</span>
                  <span className="font-mono-tabular">{formatMXN(targetAddOrder.subtotal)}</span>
                </div>
                <div className="flex items-center justify-between text-xs text-orange-300 font-semibold">
                  <span>+ Nuevos platillos ({stagedUnitsCount})</span>
                  <span className="font-mono-tabular">+{formatMXN(stagedAddedSubtotal)}</span>
                </div>
                <div className="flex items-center justify-between pt-1 border-t border-stone-800">
                  <span className="text-xs font-semibold text-stone-200">Nuevo subtotal mesa</span>
                  <span className="font-mono-tabular text-2xl font-bold text-amber-400">
                    {formatMXN(roundMoney(targetAddOrder.subtotal + stagedAddedSubtotal))}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between">
                <span className="text-xs text-stone-400">Subtotal de comanda</span>
                <span className="font-mono-tabular text-2xl font-bold text-amber-400">
                  {formatMXN(draftSubtotal)}
                </span>
              </div>
            )}

            <button
              type="button"
              disabled={submitting || (Boolean(addingToOrderId) && stagedAddedItems.length === 0)}
              onClick={() => void handleSubmitOrder()}
              className="w-full py-3 px-4 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer transition"
            >
              <Send className="w-4 h-4" />
              <span>
                {submitting
                  ? 'Enviando a Cocina...'
                  : addingToOrderId
                    ? `Agregar +${stagedUnitsCount} Platillo(s) y Enviar a Cocina`
                    : 'Enviar Pedido a Cocina (Generar Ficha)'}
              </span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
