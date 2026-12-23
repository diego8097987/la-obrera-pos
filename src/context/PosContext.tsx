import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  BOOTSTRAP_ADMIN_EMAIL,
  db,
  ensureFreshVerifiedAuthToken,
  extractFriendlyErrorMessage,
  googleProvider,
  logFirestoreError,
  OperationType,
  provisionStaffAuthAccount,
  resetFirestoreNetworkCredentials,
} from '../firebase';
import {
  mapFirebaseAuthError,
  normalizeEmail,
  validateEmail,
  validatePasswordForSignIn,
  validateStaffRegistration,
} from '../utils/authValidation';
import { INITIAL_MENU_ITEMS } from '../data/menuCatalog';
import {
  DELIVERY_SERVICE_TYPE,
  TAKEOUT_SERVICE_TYPE,
  type ActiveWorkspaceRole,
  type AuditAction,
  type AuditLog,
  type CashierPaymentRecord,
  type CashRegisterState,
  type DailyReport,
  type KitchenStation,
  type MenuCategoryId,
  type MenuItem,
  type Order,
  type OrderDiner,
  type OrderLineItem,
  type OrderPrivateCustomer,
  type OrderStatus,
  type PaymentMethod,
  type PublicMenuCatalogItem,
  type QrOrderRequest,
  type RestaurantTable,
  type ServiceType,
  type StaffProfile,
  type StaffRole,
  type TableId,
  type TableSession,
} from '../types/pos';
import {
  hydratePersistentStorageFromDesktop,
  readPersistentItem,
  writePersistentItem,
} from '../utils/persistentStorage';
import {
  buildTableIdFromName,
  computeQrSessionExpiresAtMs,
  DEFAULT_QR_SESSION_LIMITS,
  DEFAULT_RESTAURANT_TABLES,
  evaluateQrAntiAbuseGuards,
  generateSessionToken,
  generateTablePin,
  getNextDefaultTableNumber,
  isValidTableId,
  isValidTableServiceName,
  MAX_RESTAURANT_TABLES,
  resolveAuthoritativeQrItems,
  serviceTypeFromTableId,
  sortRestaurantTables,
  tableIdFromServiceType,
} from '../utils/qrOrdering';
import { isValidTablePin } from '../utils/qrCardGenerator';
import {
  calculateCashCutReconciliation,
  calculateCheckoutPayment,
  calculateItemsSubtotal,
  canTransitionOrderStatus,
  computeDailySalesSummary,
  decodeLegacyOrderNotesMetadata,
  encodeLegacyOrderNotesMetadata,
  formatMXN,
  formatTicketNumber,
  generateOrderFolio,
  generateRandomShiftTicketNumber,
  getLocalDateKey,
  getOrderAddedItemsInfo,
  isLegacyV10TableId,
  MAX_COLONY_LENGTH,
  MAX_CUSTOMER_NAME_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_LINE_NOTES_LENGTH,
  MAX_MENU_DESC_LENGTH,
  MAX_MENU_NAME_LENGTH,
  MAX_ORDER_NOTES_LENGTH,
  MAX_PHONE_LENGTH,
  MAX_REFERENCE_LENGTH,
  MAX_STREET_LENGTH,
  roundMoney,
  sanitizeText,
  validateAddOnlyOrderAppend,
  validateNewMenuItemInput,
} from '../utils/posCalculations';

export interface CreateOrderPayload {
  serviceType: ServiceType;
  diners: OrderDiner[];
  items: OrderLineItem[];
  splitSharedEqually: boolean;
  orderNotes: string;
  customerName: string;
  phone: string;
  street: string;
  colony: string;
  reference: string;
}

export interface AppendOrderPayload {
  orderId: string;
  diners: OrderDiner[];
  addedItems: OrderLineItem[];
  splitSharedEqually: boolean;
  orderNotes: string;
}

export interface AddCustomTablePayload {
  name?: string;
  maxOrdersPerSession?: number;
  maxItemsPerOrder?: number;
  cooldownSeconds?: number;
  ttlHours?: number;
}

export interface ProcessPaymentPayload {
  orderId: string;
  paymentMethod: PaymentMethod;
  tip: number;
  amountReceived: number;
}

export interface ToastNotice {
  id: number;
  message: string;
  tone: 'success' | 'info' | 'error';
}

export interface CreateStaffAccountPayload {
  displayName: string;
  email: string;
  password: string;
  role: ActiveWorkspaceRole;
}

export interface CreateMenuItemPayload {
  name: string;
  categoryId: MenuCategoryId;
  station: KitchenStation;
  price: number;
  desc: string;
}

export interface CloseCashRegisterPayload {
  dateKey: string;
  countedCash: number;
}

export interface ActivateTableSessionPayload {
  tableId: TableId;
  customPin?: string;
  maxOrdersPerSession?: number;
  maxItemsPerOrder?: number;
  cooldownSeconds?: number;
  ttlHours?: number;
}

interface PosContextValue {
  authReady: boolean;
  firebaseUser: User | null;
  needsEmailVerification: boolean;
  currentStaff: StaffProfile | null;
  activeWorkspace: ActiveWorkspaceRole;
  canAccessWorkspace: (role: ActiveWorkspaceRole) => boolean;
  signInWithEmail: (email: string, password: string) => Promise<boolean>;
  registerWithEmail: (
    displayName: string,
    email: string,
    password: string,
    confirmPassword: string
  ) => Promise<boolean>;
  sendPasswordReset: (email: string) => Promise<{ ok: boolean; message: string }>;
  resendVerificationEmail: () => Promise<{ ok: boolean; message: string }>;
  reloadEmailVerification: () => Promise<boolean>;
  signInWithGoogle: () => Promise<void>;
  retryLoadProfile: () => Promise<void>;
  exitSession: () => Promise<void>;
  authError: string | null;
  clearAuthError: () => void;
  loadingData: boolean;
  orders: Order[];
  menuItems: MenuItem[];
  staffList: StaffProfile[];
  cashRegister: CashRegisterState | null;
  dailyReports: DailyReport[];
  auditLogs: AuditLog[];
  paymentRecords: CashierPaymentRecord[];
  lastRecordedPaymentId: string | null;
  allTables: RestaurantTable[];
  allServiceTypes: ServiceType[];
  tableSessions: TableSession[];
  qrOrderRequests: QrOrderRequest[];
  autoAcceptQr: boolean;
  setAutoAcceptQr: (enabled: boolean) => void;
  createOrder: (payload: CreateOrderPayload) => Promise<Order>;
  appendItemsToOrder: (payload: AppendOrderPayload) => Promise<void>;
  updateOrderStatus: (orderId: string, nextStatus: OrderStatus) => Promise<void>;
  processOrderPayment: (payload: ProcessPaymentPayload) => Promise<Order>;
  loadOrderPrivateCustomer: (orderId: string) => Promise<OrderPrivateCustomer | null>;
  addMenuItem: (payload: CreateMenuItemPayload) => Promise<{ ok: boolean; message: string }>;
  deleteMenuItem: (itemId: string) => Promise<void>;
  toggleMenuAvailability: (itemId: string, available: boolean) => Promise<void>;
  updateMenuPrice: (itemId: string, price: number) => Promise<boolean>;
  syncPublicMenuCatalog: () => Promise<boolean>;
  addCustomTable: (
    payload?: AddCustomTablePayload
  ) => Promise<{ table: RestaurantTable; session: TableSession }>;
  removeCustomTable: (tableId: TableId) => Promise<void>;
  activateOrRotateTableSession: (payload: ActivateTableSessionPayload) => Promise<TableSession>;
  updateTableSessionPin: (tableId: TableId, customPin?: string) => Promise<TableSession>;
  activateAllInactiveTableSessions: (
    options?: Omit<ActivateTableSessionPayload, 'tableId'>
  ) => Promise<TableSession[]>;
  closeTableSession: (tableId: TableId) => Promise<void>;
  processQueuedQrRequest: (requestId: string) => Promise<Order | null>;
  rejectQueuedQrRequest: (requestId: string, reason?: string) => Promise<void>;
  createStaffAccount: (payload: CreateStaffAccountPayload) => Promise<{ ok: boolean; message: string }>;
  updateStaffRole: (uid: string, role: StaffRole, active: boolean) => Promise<void>;
  deleteStaffProfile: (uid: string) => Promise<void>;
  deletePendingStaff: (uid: string) => Promise<void>;
  clearAuditLogs: () => Promise<void>;
  openCashRegister: (openingCash: number) => Promise<CashRegisterState>;
  closeCashRegisterAndSaveCut: (payload: CloseCashRegisterPayload) => Promise<DailyReport>;
  toast: ToastNotice | null;
  notify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

const PosContext = createContext<PosContextValue | null>(null);

function tsToMs(value: unknown, fallback: number = Date.now()): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

function makeDocId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

const AUDIT_CLEARED_STORAGE_KEY = 'la-obrera:audit-cleared-before:v1';
const CASHIER_PAYMENTS_STORAGE_KEY = 'la-obrera:cashier-payments:v1';
const QR_AUTO_ACCEPT_STORAGE_KEY = 'la-obrera:qr-auto-accept:v1';
const CUSTOM_TABLES_STORAGE_KEY = 'la-obrera:custom-tables:v1';
const TABLE_SESSIONS_STORAGE_KEY = 'la-obrera:table-sessions:v1';
const TICKET_CYCLE_STORAGE_KEY = 'la-obrera:ticket-cycle:v1';
const ORDER_TICKETS_STORAGE_KEY = 'la-obrera:order-tickets:v1';
const MAX_STORED_PAYMENT_RECORDS = 500;

interface StoredTicketCycle {
  cycle: number;
  resetAtMs: number;
  usedNumbers: number[];
}

interface StoredCustomTable {
  tableId: TableId;
  serviceType: ServiceType;
}

function isPermissionDeniedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  return msg.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function readStoredCustomTables(): StoredCustomTable[] {
  const raw = readPersistentItem(CUSTOM_TABLES_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (t) =>
          t &&
          typeof t.tableId === 'string' &&
          typeof t.serviceType === 'string' &&
          isValidTableId(t.tableId) &&
          isValidTableServiceName(t.serviceType)
      )
      .slice(0, MAX_RESTAURANT_TABLES) as StoredCustomTable[];
  } catch {
    return [];
  }
}

function saveStoredCustomTables(tables: StoredCustomTable[]): void {
  try {
    writePersistentItem(
      CUSTOM_TABLES_STORAGE_KEY,
      JSON.stringify(tables.slice(0, MAX_RESTAURANT_TABLES))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function isValidStoredTableSession(raw: unknown): raw is TableSession {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Partial<TableSession>;
  return (
    typeof s.tableId === 'string' &&
    isValidTableId(s.tableId) &&
    typeof s.serviceType === 'string' &&
    isValidTableServiceName(s.serviceType) &&
    typeof s.active === 'boolean' &&
    typeof s.sessionToken === 'string' &&
    s.sessionToken.length >= 16 &&
    typeof s.pin === 'string' &&
    /^[0-9]{4}$/.test(s.pin) &&
    typeof s.expiresAtMs === 'number' &&
    Number.isFinite(s.expiresAtMs)
  );
}

function readStoredTableSessions(): TableSession[] {
  const raw = readPersistentItem(TABLE_SESSIONS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidStoredTableSession).slice(0, MAX_RESTAURANT_TABLES);
  } catch {
    return [];
  }
}

function saveStoredTableSessions(sessions: TableSession[]): void {
  try {
    writePersistentItem(
      TABLE_SESSIONS_STORAGE_KEY,
      JSON.stringify(sessions.slice(0, MAX_RESTAURANT_TABLES))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function mergeTableSessions(existing: TableSession[], incoming: TableSession[]): TableSession[] {
  const byId = new Map<TableId, TableSession>();
  for (const s of existing) {
    byId.set(s.tableId, s);
  }
  for (const s of incoming) {
    const prev = byId.get(s.tableId);
    if (!prev || (s.updatedAtMs || 0) >= (prev.updatedAtMs || 0)) {
      byId.set(s.tableId, s);
    }
  }
  return Array.from(byId.values()).slice(0, MAX_RESTAURANT_TABLES);
}

function readStoredTicketCycle(): StoredTicketCycle {
  const raw = readPersistentItem(TICKET_CYCLE_STORAGE_KEY);
  if (!raw) return { cycle: 1, resetAtMs: 0, usedNumbers: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredTicketCycle>;
    return {
      cycle: typeof parsed.cycle === 'number' && parsed.cycle >= 1 ? Math.floor(parsed.cycle) : 1,
      resetAtMs: typeof parsed.resetAtMs === 'number' && parsed.resetAtMs > 0 ? parsed.resetAtMs : 0,
      usedNumbers: Array.isArray(parsed.usedNumbers)
        ? parsed.usedNumbers.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 9999)
        : [],
    };
  } catch {
    return { cycle: 1, resetAtMs: 0, usedNumbers: [] };
  }
}

function saveStoredTicketCycle(state: StoredTicketCycle): void {
  try {
    writePersistentItem(TICKET_CYCLE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

function readStoredOrderTickets(): Record<string, number> {
  const raw = readPersistentItem(ORDER_TICKETS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 9999) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveStoredOrderTickets(map: Record<string, number>): void {
  try {
    const entries = Object.entries(map).slice(-300);
    writePersistentItem(ORDER_TICKETS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore storage errors
  }
}

function readAuditClearedBeforeMs(): number {
  const raw = readPersistentItem(AUDIT_CLEARED_STORAGE_KEY);
  const parsed = raw ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function saveAuditClearedBeforeMs(ms: number): void {
  writePersistentItem(AUDIT_CLEARED_STORAGE_KEY, String(ms));
}

function readStoredAutoAcceptQr(): boolean {
  const raw = readPersistentItem(QR_AUTO_ACCEPT_STORAGE_KEY);
  if (raw === null) return true;
  return raw === 'true';
}

function readStoredPaymentRecords(): CashierPaymentRecord[] {
  const raw = readPersistentItem(CASHIER_PAYMENTS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r) => r && typeof r.id === 'string' && typeof r.folio === 'string')
      .slice(0, MAX_STORED_PAYMENT_RECORDS) as CashierPaymentRecord[];
  } catch {
    return [];
  }
}

function saveStoredPaymentRecords(records: CashierPaymentRecord[]): void {
  try {
    writePersistentItem(
      CASHIER_PAYMENTS_STORAGE_KEY,
      JSON.stringify(records.slice(0, MAX_STORED_PAYMENT_RECORDS))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function buildPaymentRecordFromOrder(
  order: Order,
  cashierNameFallback: string = 'Cajero'
): CashierPaymentRecord | null {
  if (order.status !== 'paid' || order.paymentMethod === 'none') return null;
  const paidAtMs = order.paidAtMs || order.updatedAtMs || Date.now();
  return {
    id: order.id,
    folio: order.folio,
    ticketNumber: order.ticketNumber,
    serviceType: order.serviceType,
    orderDateKey: order.dateKey,
    paidDateKey: getLocalDateKey(new Date(paidAtMs)),
    paidAtMs,
    paymentMethod: order.paymentMethod,
    subtotal: roundMoney(order.subtotal),
    tip: roundMoney(order.tip),
    total: roundMoney(order.total),
    amountReceived: roundMoney(order.amountReceived),
    changeGiven: roundMoney(order.changeGiven),
    waiterName: order.waiterName || 'Mesero',
    cashierUid: order.cashierUid || '',
    cashierName: cashierNameFallback,
    itemsSummary: order.items.map((i) => `${i.qty}x ${i.name}`).join(' · '),
    orderSource: order.orderSource === 'qr' ? 'qr' : 'pos',
  };
}

function mergePaymentRecords(
  existing: CashierPaymentRecord[],
  incoming: CashierPaymentRecord[]
): CashierPaymentRecord[] {
  const byId = new Map<string, CashierPaymentRecord>();
  for (const rec of existing) {
    byId.set(rec.id, rec);
  }
  for (const rec of incoming) {
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, rec);
    } else {
      byId.set(rec.id, {
        ...prev,
        ...rec,
        // Keep known cashier display name if incoming snapshot only has generic fallback
        cashierName:
          rec.cashierName && rec.cashierName !== 'Cajero'
            ? rec.cashierName
            : prev.cashierName || 'Cajero',
        // Keep earliest accurate local timestamp if server timestamp is still settling
        paidAtMs: rec.paidAtMs || prev.paidAtMs,
        paidDateKey: getLocalDateKey(new Date(rec.paidAtMs || prev.paidAtMs)),
      });
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.paidAtMs - a.paidAtMs)
    .slice(0, MAX_STORED_PAYMENT_RECORDS);
}

function safePersonName(raw: string | undefined | null, fallback: string): string {
  const cleaned = sanitizeText(raw || '', MAX_DISPLAY_NAME_LENGTH);
  return cleaned.length >= 2 ? cleaned : fallback;
}

export const PosProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profileLoadedUid, setProfileLoadedUid] = useState<string | null>(null);
  const [needsEmailVerification, setNeedsEmailVerification] = useState<boolean>(false);
  const [staffList, setStaffList] = useState<StaffProfile[]>([]);
  const [currentStaff, setCurrentStaff] = useState<StaffProfile | null>(null);
  const [activeWorkspace, setActiveWorkspaceState] = useState<ActiveWorkspaceRole>('mesero');
  const [authError, setAuthError] = useState<string | null>(null);
  const [loadingData, setLoadingData] = useState<boolean>(false);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const [orders, setOrders] = useState<Order[]>([]);
  const [menuDocs, setMenuDocs] = useState<Record<string, Partial<MenuItem>>>({});
  const [cashRegister, setCashRegister] = useState<CashRegisterState | null>(null);
  const [dailyReports, setDailyReports] = useState<DailyReport[]>([]);
  const [rawAuditLogs, setRawAuditLogs] = useState<AuditLog[]>([]);
  const [auditClearedBeforeMs, setAuditClearedBeforeMs] = useState<number>(readAuditClearedBeforeMs);
  const [paymentRecords, setPaymentRecords] = useState<CashierPaymentRecord[]>(
    readStoredPaymentRecords
  );
  const [lastRecordedPaymentId, setLastRecordedPaymentId] = useState<string | null>(null);
  const [tableSessions, setTableSessions] = useState<TableSession[]>(readStoredTableSessions);
  const [customTables, setCustomTables] = useState<StoredCustomTable[]>(readStoredCustomTables);
  const [qrOrderRequests, setQrOrderRequests] = useState<QrOrderRequest[]>([]);
  const [autoAcceptQrState, setAutoAcceptQrState] = useState<boolean>(readStoredAutoAcceptQr);
  const ticketCycleRef = useRef<StoredTicketCycle>(readStoredTicketCycle());
  const localOrderTicketsRef = useRef<Record<string, number>>(readStoredOrderTickets());

  const [toast, setToast] = useState<ToastNotice | null>(null);
  const [listenerEpoch, setListenerEpoch] = useState<number>(0);
  const toastTimerRef = useRef<number | null>(null);
  const activeListenersRef = useRef<Set<() => void>>(new Set());
  const authSeqRef = useRef<number>(0);
  const legacyRulesModeRef = useRef<boolean>(false);
  const orderTrackingAvailableRef = useRef<boolean>(true);
  const listenerRetryUidRef = useRef<string | null>(null);
  const customTablesRef = useRef<StoredCustomTable[]>(customTables);
  customTablesRef.current = customTables;
  const staffSnapshotSeqRef = useRef<number>(0);
  const autoProcessingQrRef = useRef<Set<string>>(new Set());
  const paidAtCacheRef = useRef<Map<string, number>>(new Map());

  const setAutoAcceptQr = useCallback((enabled: boolean) => {
    setAutoAcceptQrState(enabled);
    writePersistentItem(QR_AUTO_ACCEPT_STORAGE_KEY, String(enabled));
  }, []);

  const defaultTableIdSet = useMemo(
    () => new Set(DEFAULT_RESTAURANT_TABLES.map((t) => t.tableId)),
    []
  );

  const allTables = useMemo<RestaurantTable[]>(() => {
    const byId = new Map<TableId, RestaurantTable>();
    for (const base of DEFAULT_RESTAURANT_TABLES) {
      byId.set(base.tableId, base);
    }
    for (const custom of customTables) {
      if (!byId.has(custom.tableId)) {
        byId.set(custom.tableId, {
          tableId: custom.tableId,
          serviceType: custom.serviceType,
          isDefault: false,
        });
      }
    }
    for (const sess of tableSessions) {
      if (isValidTableId(sess.tableId) && isValidTableServiceName(sess.serviceType)) {
        const existing = byId.get(sess.tableId);
        if (!existing) {
          byId.set(sess.tableId, {
            tableId: sess.tableId,
            serviceType: sess.serviceType,
            isDefault: defaultTableIdSet.has(sess.tableId),
          });
        } else if (!existing.isDefault && existing.serviceType !== sess.serviceType) {
          byId.set(sess.tableId, { ...existing, serviceType: sess.serviceType });
        }
      }
    }
    return sortRestaurantTables(Array.from(byId.values()));
  }, [customTables, tableSessions, defaultTableIdSet]);

  const allServiceTypes = useMemo<ServiceType[]>(
    () => [...allTables.map((t) => t.serviceType), TAKEOUT_SERVICE_TYPE, DELIVERY_SERVICE_TYPE],
    [allTables]
  );

  // Sync shift ticket cycle reset across all terminals whenever Admin performs a Cash Cut
  useEffect(() => {
    const remoteResetMs = Math.max(
      cashRegister?.ticketResetAtMs || 0,
      cashRegister?.closedAtMs || 0
    );
    const remoteCycle = cashRegister?.ticketCycle || 1;
    const cur = ticketCycleRef.current;
    if (remoteResetMs > cur.resetAtMs || remoteCycle > cur.cycle) {
      const next: StoredTicketCycle = {
        cycle: Math.max(remoteCycle, cur.cycle),
        resetAtMs: Math.max(remoteResetMs, cur.resetAtMs),
        usedNumbers: [],
      };
      ticketCycleRef.current = next;
      saveStoredTicketCycle(next);
    }
  }, [cashRegister?.ticketCycle, cashRegister?.ticketResetAtMs, cashRegister?.closedAtMs]);

  const allocateRandomShiftTicketNumber = useCallback((): {
    ticketNumber: number;
    ticketCycle: number;
  } => {
    const remoteResetMs = Math.max(
      cashRegister?.ticketResetAtMs || 0,
      cashRegister?.closedAtMs || 0
    );
    const remoteCycle = cashRegister?.ticketCycle || 1;
    let cur = ticketCycleRef.current;

    if (remoteResetMs > cur.resetAtMs || remoteCycle > cur.cycle) {
      cur = {
        cycle: Math.max(remoteCycle, cur.cycle),
        resetAtMs: Math.max(remoteResetMs, cur.resetAtMs),
        usedNumbers: [],
      };
    }

    const used = new Set<number>(cur.usedNumbers);
    for (const ord of orders) {
      const num = ord.ticketNumber ?? localOrderTicketsRef.current[ord.id];
      if (!num) continue;
      if (ord.ticketCycle && ord.ticketCycle === cur.cycle) {
        used.add(num);
      } else if (!ord.ticketCycle && ord.createdAtMs >= cur.resetAtMs) {
        used.add(num);
      }
    }

    const nextNumber = generateRandomShiftTicketNumber(used);
    const nextState: StoredTicketCycle = {
      cycle: cur.cycle,
      resetAtMs: cur.resetAtMs,
      usedNumbers: Array.from(new Set([...cur.usedNumbers, nextNumber])),
    };
    ticketCycleRef.current = nextState;
    saveStoredTicketCycle(nextState);
    return { ticketNumber: nextNumber, ticketCycle: nextState.cycle };
  }, [cashRegister?.ticketCycle, cashRegister?.ticketResetAtMs, cashRegister?.closedAtMs, orders]);

  // Hydrate persistent state from Electron AppData disk backup on startup (survives updates & port changes)
  useEffect(() => {
    let active = true;
    void hydratePersistentStorageFromDesktop().then((restored) => {
      if (!active) return;
      if (restored[AUDIT_CLEARED_STORAGE_KEY]) {
        const parsed = Number(restored[AUDIT_CLEARED_STORAGE_KEY]);
        if (Number.isFinite(parsed) && parsed > 0) {
          setAuditClearedBeforeMs((prev) => Math.max(prev, parsed));
        }
      }
      if (typeof restored[QR_AUTO_ACCEPT_STORAGE_KEY] === 'string') {
        setAutoAcceptQrState(restored[QR_AUTO_ACCEPT_STORAGE_KEY] === 'true');
      }
      if (restored[CASHIER_PAYMENTS_STORAGE_KEY]) {
        try {
          const parsed = JSON.parse(restored[CASHIER_PAYMENTS_STORAGE_KEY]);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const valid = parsed.filter(
              (r) => r && typeof r.id === 'string' && typeof r.folio === 'string'
            ) as CashierPaymentRecord[];
            if (valid.length > 0) {
              setPaymentRecords((prev) => {
                const merged = mergePaymentRecords(prev, valid);
                saveStoredPaymentRecords(merged);
                return merged;
              });
            }
          }
        } catch {
          // Ignore malformed disk backup
        }
      }
      if (restored[CUSTOM_TABLES_STORAGE_KEY]) {
        try {
          const parsed = JSON.parse(restored[CUSTOM_TABLES_STORAGE_KEY]);
          if (Array.isArray(parsed)) {
            const valid = parsed.filter(
              (t) =>
                t &&
                typeof t.tableId === 'string' &&
                typeof t.serviceType === 'string' &&
                isValidTableId(t.tableId) &&
                isValidTableServiceName(t.serviceType)
            ) as StoredCustomTable[];
            if (valid.length > 0) {
              setCustomTables((prev) => {
                const map = new Map(prev.map((t) => [t.tableId, t]));
                for (const item of valid) map.set(item.tableId, item);
                const merged = Array.from(map.values()).slice(0, MAX_RESTAURANT_TABLES);
                saveStoredCustomTables(merged);
                return merged;
              });
            }
          }
        } catch {
          // Ignore malformed custom tables backup
        }
      }
      if (restored[TABLE_SESSIONS_STORAGE_KEY]) {
        try {
          const parsed = JSON.parse(restored[TABLE_SESSIONS_STORAGE_KEY]);
          if (Array.isArray(parsed)) {
            const valid = parsed.filter(isValidStoredTableSession);
            if (valid.length > 0) {
              setTableSessions((prev) => {
                const merged = mergeTableSessions(prev, valid);
                saveStoredTableSessions(merged);
                return merged;
              });
            }
          }
        } catch {
          // Ignore malformed table sessions backup
        }
      }
      if (restored[TICKET_CYCLE_STORAGE_KEY]) {
        try {
          const parsed = JSON.parse(restored[TICKET_CYCLE_STORAGE_KEY]) as Partial<StoredTicketCycle>;
          if (parsed && typeof parsed.cycle === 'number') {
            const cur = ticketCycleRef.current;
            const restoredReset = typeof parsed.resetAtMs === 'number' ? parsed.resetAtMs : 0;
            if (restoredReset > cur.resetAtMs || parsed.cycle > cur.cycle) {
              ticketCycleRef.current = {
                cycle: Math.max(1, Math.floor(parsed.cycle)),
                resetAtMs: restoredReset,
                usedNumbers: Array.isArray(parsed.usedNumbers)
                  ? parsed.usedNumbers.filter((n): n is number => Number.isInteger(n) && n >= 1)
                  : [],
              };
            }
          }
        } catch {
          // Ignore malformed ticket cycle backup
        }
      }
      if (restored[ORDER_TICKETS_STORAGE_KEY]) {
        try {
          const parsed = JSON.parse(restored[ORDER_TICKETS_STORAGE_KEY]) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && !(k in localOrderTicketsRef.current)) {
                localOrderTicketsRef.current[k] = v;
              }
            }
          }
        } catch {
          // Ignore malformed order tickets backup
        }
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const auditLogs = useMemo(
    () => rawAuditLogs.filter((log) => log.createdAtMs > auditClearedBeforeMs),
    [rawAuditLogs, auditClearedBeforeMs]
  );

  const registerListener = useCallback((unsub: () => void) => {
    activeListenersRef.current.add(unsub);
    return () => {
      activeListenersRef.current.delete(unsub);
      unsub();
    };
  }, []);

  const unsubscribeAllListeners = useCallback(() => {
    activeListenersRef.current.forEach((unsub) => {
      try {
        unsub();
      } catch {
        // Ignore teardown errors
      }
    });
    activeListenersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      unsubscribeAllListeners();
    };
  }, [unsubscribeAllListeners]);

  const notify = useCallback((message: string, tone: 'success' | 'info' | 'error' = 'info') => {
    setToast({ id: Date.now(), message, tone });
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 3400);
  }, []);

  const menuItems = useMemo<MenuItem[]>(() => {
    const baseIds = new Set(INITIAL_MENU_ITEMS.map((i) => i.id));
    const mergedBase = INITIAL_MENU_ITEMS.map((item) => {
      const override = menuDocs[item.id];
      if (!override) return item;
      return {
        ...item,
        name: override.name ?? item.name,
        desc: typeof override.desc === 'string' ? override.desc : item.desc,
        categoryId: override.categoryId ?? item.categoryId,
        price: typeof override.price === 'number' ? override.price : item.price,
        available: typeof override.available === 'boolean' ? override.available : item.available,
        station: override.station ?? item.station,
      };
    });

    const customDishes: MenuItem[] = Object.entries(menuDocs)
      .filter(
        ([id, docData]) =>
          !baseIds.has(id) && typeof docData.name === 'string' && typeof docData.price === 'number'
      )
      .map(([id, d]) => ({
        id,
        categoryId: (d.categoryId || 'individual') as MenuCategoryId,
        name: String(d.name),
        price: Number(d.price),
        desc: String(d.desc || ''),
        station: (d.station || 'parrilla') as KitchenStation,
        available: typeof d.available === 'boolean' ? d.available : true,
        isCustom: true,
      }));

    return [...customDishes, ...mergedBase];
  }, [menuDocs]);

  // Strict independent accounts: every role accesses ONLY its own workspace
  const canAccessWorkspace = useCallback(
    (role: ActiveWorkspaceRole): boolean => {
      if (!currentStaff || !currentStaff.active || currentStaff.role === 'pending') return false;
      return currentStaff.role === role;
    },
    [currentStaff]
  );

  const writeAuditLog = useCallback(
    async (action: AuditAction, targetId: string, summary: string) => {
      if (!currentStaff || !currentStaff.active || currentStaff.role === 'pending') return;
      const safeRole: ActiveWorkspaceRole = currentStaff.role;
      const rawSummary = sanitizeText(summary, 200);
      const safeSummary = rawSummary.length >= 3 ? rawSummary : 'Evento POS';
      const safeTarget = targetId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'system';
      const logId = makeDocId('aud');

      try {
        await setDoc(doc(db, 'audit_logs', logId), {
          action,
          actorUid: currentStaff.uid,
          actorRole: safeRole,
          targetId: safeTarget,
          summary: safeSummary,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        logFirestoreError(err, OperationType.CREATE, `audit_logs/${logId}`);
      }
    },
    [currentStaff]
  );

  const loadVerifiedStaffProfile = useCallback(async (user: User) => {
    const seq = ++authSeqRef.current;
    listenerRetryUidRef.current = null;
    setLoadingData(true);
    setAuthError(null);
    const staffPath = `staff/${user.uid}`;
    const contactPath = `staff/${user.uid}/private/contact`;
    const withTimeout = <T,>(promise: Promise<T>, ms: number = 12000): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          reject(
            new Error(
              'Tiempo de espera agotado al conectar con Firebase. Verifica tu conexión e intenta nuevamente.'
            )
          );
        }, ms);
        promise.then(
          (val) => {
            window.clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            window.clearTimeout(timer);
            reject(err);
          }
        );
      });

    try {
      // Force-refresh the ID token before initial Firestore reads/writes so JWT `email_verified`
      // always matches `user.emailVerified` and Firestore's WebChannel rotates credentials first.
      await withTimeout(ensureFreshVerifiedAuthToken(true), 8000);
      if (seq !== authSeqRef.current) return;

      const staffRef = doc(db, 'staff', user.uid);
      let snap;
      try {
        // Read directly from the Firestore server first so cross-account IndexedDB cache
        // can never mount a workspace before server credentials and active role are verified.
        snap = await withTimeout(getDocFromServer(staffRef), 10000);
      } catch (serverReadErr) {
        if (isPermissionDeniedError(serverReadErr)) {
          await user.reload().catch(() => undefined);
          if (seq !== authSeqRef.current) return;
          if (!user.emailVerified) {
            setNeedsEmailVerification(true);
            setCurrentStaff(null);
            setProfileLoadedUid(null);
            return;
          }
          await withTimeout(ensureFreshVerifiedAuthToken(true), 8000);
          await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
          if (seq !== authSeqRef.current) return;
          snap = await withTimeout(getDocFromServer(staffRef), 10000);
        } else {
          // Offline / transient network fallback
          snap = await withTimeout(getDoc(staffRef), 8000);
        }
      }
      if (seq !== authSeqRef.current) return;

      const isBootstrap = (user.email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();

      if (!snap.exists()) {
        const initialRole: StaffRole = isBootstrap ? 'admin' : 'pending';
        const initialActive = isBootstrap;
        const safeDisplayName = safePersonName(
          user.displayName || (user.email ? user.email.split('@')[0] : 'Personal'),
          'Personal'
        );

        const commitInitialProfile = async () => {
          const batch = writeBatch(db);
          batch.set(staffRef, {
            uid: user.uid,
            displayName: safeDisplayName,
            role: initialRole,
            active: initialActive,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          batch.set(doc(db, 'staff', user.uid, 'private', 'contact'), {
            uid: user.uid,
            email: sanitizeText(user.email || 'sin-correo@local', 160),
            updatedAt: serverTimestamp(),
          });
          await withTimeout(batch.commit(), 12000);
        };

        try {
          await commitInitialProfile();
        } catch (createErr) {
          if (isPermissionDeniedError(createErr)) {
            await withTimeout(ensureFreshVerifiedAuthToken(true), 8000);
            await commitInitialProfile();
          } else {
            throw createErr;
          }
        }
        if (seq !== authSeqRef.current) return;

        const createdProfile: StaffProfile = {
          uid: user.uid,
          displayName: safeDisplayName,
          role: initialRole,
          active: initialActive,
          email: user.email || '',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        };
        setCurrentStaff(createdProfile);
        if (initialRole !== 'pending') {
          setActiveWorkspaceState(initialRole);
        }
      } else {
        const data = snap.data();
        const role = (isBootstrap ? 'admin' : data.role) as StaffRole;
        const active = isBootstrap ? true : Boolean(data.active);

        // Auto-heal bootstrap admin doc in Firestore if it was previously saved as pending/inactive
        if (isBootstrap && (data.role !== 'admin' || data.active !== true)) {
          await updateDoc(staffRef, {
            role: 'admin',
            active: true,
            updatedAt: serverTimestamp(),
          }).catch((healErr) => {
            logFirestoreError(healErr, OperationType.UPDATE, staffPath);
          });
        }
        if (seq !== authSeqRef.current) return;

        setCurrentStaff({
          uid: user.uid,
          displayName: String(data.displayName || 'Personal'),
          role,
          active,
          email: user.email || '',
          createdAtMs: tsToMs(data.createdAt),
          updatedAtMs: tsToMs(data.updatedAt),
        });
        if (active && role !== 'pending') {
          setActiveWorkspaceState(role);
        }
      }
      setProfileLoadedUid(user.uid);
    } catch (err) {
      if (seq !== authSeqRef.current) return;
      logFirestoreError(err, OperationType.WRITE, `${staffPath} | ${contactPath}`);
      setAuthError(
        extractFriendlyErrorMessage(
          err,
          'No se pudo cargar tu perfil de personal en la base de datos.'
        )
      );
      setCurrentStaff(null);
      setProfileLoadedUid(null);
    } finally {
      if (seq === authSeqRef.current) {
        setLoadingData(false);
        setAuthReady(true);
      }
    }
  }, []);

  // Firebase Auth state listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      setAuthError(null);

      if (!user) {
        authSeqRef.current += 1;
        listenerRetryUidRef.current = null;
        unsubscribeAllListeners();
        setProfileLoadedUid(null);
        setNeedsEmailVerification(false);
        setCurrentStaff(null);
        setOrders([]);
        setStaffList([]);
        setDailyReports([]);
        setRawAuditLogs([]);
        setCashRegister(null);
        setMenuDocs({});
        setTableSessions(readStoredTableSessions());
        setQrOrderRequests([]);
        setAuthReady(true);
        return;
      }

      if (!user.emailVerified) {
        authSeqRef.current += 1;
        listenerRetryUidRef.current = null;
        unsubscribeAllListeners();
        setProfileLoadedUid(null);
        setNeedsEmailVerification(true);
        setCurrentStaff(null);
        setAuthReady(true);
        return;
      }

      setNeedsEmailVerification(false);
      setProfileLoadedUid(null);
      await loadVerifiedStaffProfile(user);
    });

    return () => unsubscribe();
  }, [loadVerifiedStaffProfile, unsubscribeAllListeners]);

  // Live self-staff listener (attaches ONLY after initial loadVerifiedStaffProfile completes)
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified || profileLoadedUid !== firebaseUser.uid) {
      return;
    }

    const cleanupSelf = registerListener(
      onSnapshot(
        doc(db, 'staff', firebaseUser.uid),
        (snap) => {
          const isBootstrap =
            (firebaseUser.email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();
          if (!snap.exists()) {
            if (!isBootstrap) {
              // Profile was deleted by Admin: revoke access automatically and close session
              unsubscribeAllListeners();
              setCurrentStaff(null);
              setOrders([]);
              setStaffList([]);
              setDailyReports([]);
              setRawAuditLogs([]);
              setCashRegister(null);
              setTableSessions(readStoredTableSessions());
              setQrOrderRequests([]);
              setAuthError(
                'Tu perfil de personal fue eliminado por el Administrador. Tu sesión se cerró automáticamente.'
              );
              void signOut(auth).catch(() => undefined);
            }
            return;
          }
          const d = snap.data();
          const nextRole = (isBootstrap ? 'admin' : d.role) as StaffRole;
          const nextActive = isBootstrap ? true : Boolean(d.active);
          setCurrentStaff((prev) => ({
            uid: firebaseUser.uid,
            displayName: String(d.displayName || prev?.displayName || 'Personal'),
            role: nextRole,
            active: nextActive,
            email: prev?.email || firebaseUser.email || '',
            createdAtMs: prev?.createdAtMs || tsToMs(d.createdAt),
            updatedAtMs: tsToMs(d.updatedAt),
          }));
          if (nextActive && nextRole !== 'pending') {
            setActiveWorkspaceState(nextRole);
          }
        },
        (error) => {
          if (!auth.currentUser) return;
          logFirestoreError(error, OperationType.GET, `staff/${firebaseUser.uid}`);
          if (isPermissionDeniedError(error)) {
            void ensureFreshVerifiedAuthToken(true);
            return;
          }
          notify(extractFriendlyErrorMessage(error), 'error');
        }
      )
    );

    return () => {
      cleanupSelf();
    };
  }, [firebaseUser, profileLoadedUid, listenerEpoch, registerListener, unsubscribeAllListeners, notify]);

  // Real-time operational Firestore listeners (ONLY when signed in & active staff)
  useEffect(() => {
    if (!firebaseUser || !currentStaff || !currentStaff.active || currentStaff.role === 'pending') {
      return;
    }

    const unsubscribers: (() => void)[] = [];
    const onListenerError =
      (op: OperationType, path: string, isCritical: boolean = false) =>
      (error: unknown) => {
        const activeUser = auth.currentUser;
        if (!activeUser) return;
        logFirestoreError(error, op, path);

        if (isPermissionDeniedError(error)) {
          // Silently refresh token & re-subscribe once per session if WebChannel token lagged
          if (listenerRetryUidRef.current !== activeUser.uid) {
            listenerRetryUidRef.current = activeUser.uid;
            void ensureFreshVerifiedAuthToken(true).then(() => {
              if (auth.currentUser?.uid === activeUser.uid) {
                setListenerEpoch((prev) => prev + 1);
              }
            });
            return;
          }
          // Reconcile server staff profile quietly instead of popping up permission error toasts
          if (isCritical) {
            void getDocFromServer(doc(db, 'staff', activeUser.uid))
              .then((snap) => {
                if (!auth.currentUser || auth.currentUser.uid !== activeUser.uid) return;
                if (!snap.exists()) return;
                const d = snap.data();
                const isBootstrap =
                  (activeUser.email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();
                const nextRole = (isBootstrap ? 'admin' : d.role) as StaffRole;
                const nextActive = isBootstrap ? true : Boolean(d.active);
                setCurrentStaff((prev) =>
                  prev
                    ? {
                        ...prev,
                        role: nextRole,
                        active: nextActive,
                        updatedAtMs: tsToMs(d.updatedAt),
                      }
                    : prev
                );
                if (nextActive && nextRole !== 'pending') {
                  setActiveWorkspaceState(nextRole);
                }
              })
              .catch(() => undefined);
          }
          return;
        }

        if (isCritical) {
          notify(extractFriendlyErrorMessage(error), 'error');
        }
      };

    // 1. Live Cash Register Open/Close State (real-time for all active staff)
    unsubscribers.push(
      registerListener(
        onSnapshot(
          doc(db, 'cash_register', 'current'),
          (snap) => {
            if (!snap.exists()) {
              setCashRegister(null);
              return;
            }
            const d = snap.data();
            setCashRegister({
              id: 'current',
              isOpen: Boolean(d.isOpen),
              dateKey: String(d.dateKey || getLocalDateKey()),
              openingCash: Number(d.openingCash || 0),
              openedByUid: String(d.openedByUid || ''),
              openedByName: String(d.openedByName || 'Administrador'),
              openedAtMs: tsToMs(d.openedAt),
              closedByUid: d.closedByUid ? String(d.closedByUid) : undefined,
              closedByName: d.closedByName ? String(d.closedByName) : undefined,
              closedAtMs: d.closedAt ? tsToMs(d.closedAt) : undefined,
              lastCountedCash: typeof d.lastCountedCash === 'number' ? d.lastCountedCash : undefined,
              lastCashDifference:
                typeof d.lastCashDifference === 'number' ? d.lastCashDifference : undefined,
              ticketCycle:
                typeof d.ticketCycle === 'number' && d.ticketCycle >= 1
                  ? Math.floor(d.ticketCycle)
                  : undefined,
              ticketResetAtMs:
                typeof d.ticketResetAtMs === 'number' && d.ticketResetAtMs > 0
                  ? d.ticketResetAtMs
                  : undefined,
              updatedAtMs: tsToMs(d.updatedAt),
            });
          },
          onListenerError(OperationType.GET, 'cash_register/current', true)
        )
      )
    );

    // 2. Live Orders listener
    const ordersQ = query(collection(db, 'orders'), orderBy('createdAt', 'desc'), limit(200));
    unsubscribers.push(
      registerListener(
        onSnapshot(
          ordersQ,
          (snapshot) => {
            const list: Order[] = snapshot.docs.map((docSnap) => {
              const d = docSnap.data();
              const status = d.status as OrderStatus;
              const updatedAtMs = tsToMs(d.updatedAt);
              let paidAtMs: number | undefined;
              if (d.paidAt) {
                paidAtMs = tsToMs(d.paidAt, updatedAtMs);
                paidAtCacheRef.current.set(docSnap.id, paidAtMs);
              } else if (status === 'paid') {
                // Latency-compensated local write where serverTimestamp() is temporarily null
                paidAtMs = paidAtCacheRef.current.get(docSnap.id) ?? updatedAtMs;
              }
              const directTicket =
                typeof d.ticketNumber === 'number' &&
                Number.isInteger(d.ticketNumber) &&
                d.ticketNumber >= 1
                  ? d.ticketNumber
                  : undefined;
              const decodedMeta = decodeLegacyOrderNotesMetadata({
                rawServiceType: String(d.serviceType || 'Mesa 1'),
                rawOrderNotes: String(d.orderNotes || ''),
                rawTicketNumber: directTicket,
              });
              if (decodedMeta.hasLegacyPrefix) {
                legacyRulesModeRef.current = true;
              }
              const remoteTicket =
                decodedMeta.ticketNumber ?? localOrderTicketsRef.current[docSnap.id];
              return {
                id: docSnap.id,
                folio: String(d.folio || ''),
                ticketNumber: remoteTicket,
                ticketCycle:
                  typeof d.ticketCycle === 'number' && Number.isInteger(d.ticketCycle)
                    ? d.ticketCycle
                    : undefined,
                trackingToken: d.trackingToken ? String(d.trackingToken) : undefined,
                serviceType: decodedMeta.serviceType,
                status,
                dateKey: String(d.dateKey || getLocalDateKey()),
                waiterUid: String(d.waiterUid || ''),
                waiterName: String(d.waiterName || ''),
                kitchenUid: d.kitchenUid ? String(d.kitchenUid) : undefined,
                cashierUid: d.cashierUid ? String(d.cashierUid) : undefined,
                diners: Array.isArray(d.diners) ? (d.diners as OrderDiner[]) : [],
                items: Array.isArray(d.items) ? (d.items as OrderLineItem[]) : [],
                splitSharedEqually: Boolean(d.splitSharedEqually),
                subtotal: Number(d.subtotal || 0),
                tip: Number(d.tip || 0),
                total: Number(d.total || 0),
                paymentMethod: (d.paymentMethod || 'none') as PaymentMethod,
                amountReceived: Number(d.amountReceived || 0),
                changeGiven: Number(d.changeGiven || 0),
                hasDeliveryInfo: Boolean(d.hasDeliveryInfo),
                orderNotes: decodedMeta.orderNotes,
                orderSource: d.orderSource === 'qr' ? 'qr' : 'pos',
                additionCount:
                  typeof d.additionCount === 'number' && d.additionCount >= 0
                    ? Math.floor(d.additionCount)
                    : undefined,
                lastAddedAtMs:
                  typeof d.lastAddedAtMs === 'number' && d.lastAddedAtMs > 0
                    ? d.lastAddedAtMs
                    : undefined,
                lastAddedLineIds: Array.isArray(d.lastAddedLineIds)
                  ? d.lastAddedLineIds.filter((id): id is string => typeof id === 'string')
                  : undefined,
                createdAtMs: tsToMs(d.createdAt),
                updatedAtMs,
                paidAtMs,
              };
            });
            setOrders(list);

            // Automatically sync every paid order into the persistent Cashier Payment Registry
            const paidRecords: CashierPaymentRecord[] = [];
            for (const ord of list) {
              if (ord.status !== 'paid') continue;
              const fallbackName =
                ord.cashierUid && ord.cashierUid === currentStaff?.uid
                  ? currentStaff.displayName
                  : 'Cajero';
              const rec = buildPaymentRecordFromOrder(ord, fallbackName);
              if (rec) paidRecords.push(rec);
            }
            if (paidRecords.length > 0) {
              setPaymentRecords((prev) => {
                const merged = mergePaymentRecords(prev, paidRecords);
                saveStoredPaymentRecords(merged);
                return merged;
              });
            }
          },
          onListenerError(OperationType.LIST, 'orders', true)
        )
      )
    );

    // 3. Live Menu custom dishes, availability & price overrides (bounded query)
    const menuQ = query(collection(db, 'menu_items'), limit(200));
    unsubscribers.push(
      registerListener(
        onSnapshot(
          menuQ,
          (snapshot) => {
            const nextMap: Record<string, Partial<MenuItem>> = {};
            snapshot.docs.forEach((docSnap) => {
              const d = docSnap.data();
              nextMap[docSnap.id] = {
                id: docSnap.id,
                categoryId: d.categoryId as MenuCategoryId | undefined,
                name: typeof d.name === 'string' ? d.name : undefined,
                desc: typeof d.desc === 'string' ? d.desc : undefined,
                price: typeof d.price === 'number' ? d.price : undefined,
                available: typeof d.available === 'boolean' ? d.available : true,
                station: d.station as KitchenStation | undefined,
              };
            });
            setMenuDocs(nextMap);
          },
          onListenerError(OperationType.LIST, 'menu_items', false)
        )
      )
    );

    // 4. Live QR Table Sessions (limit(30) satisfies both v1.0 live rules <= 30 and v1.5 rules <= 100)
    const sessionsQ = query(collection(db, 'table_sessions'), limit(30));
    unsubscribers.push(
      registerListener(
        onSnapshot(
          sessionsQ,
          (snapshot) => {
            const list: TableSession[] = snapshot.docs.map((docSnap) => {
              const d = docSnap.data();
              return {
                tableId: docSnap.id as TableId,
                serviceType: d.serviceType as ServiceType,
                active: Boolean(d.active),
                sessionToken: String(d.sessionToken || ''),
                pin: String(d.pin || '0000'),
                maxOrdersPerSession: Number(
                  d.maxOrdersPerSession || DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession
                ),
                ordersCount: Number(d.ordersCount || 0),
                maxItemsPerOrder: Number(
                  d.maxItemsPerOrder || DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder
                ),
                cooldownSeconds: Number(
                  d.cooldownSeconds || DEFAULT_QR_SESSION_LIMITS.cooldownSeconds
                ),
                lastOrderAtMs: Number(d.lastOrderAtMs || 0),
                expiresAtMs: Number(d.expiresAtMs || 0),
                activeOrderId: d.activeOrderId ? String(d.activeOrderId) : undefined,
                openedByUid: String(d.openedByUid || ''),
                openedByName: String(d.openedByName || 'Personal'),
                updatedAtMs: tsToMs(d.updatedAt),
              };
            });
            setTableSessions((prev) => {
              if (snapshot.metadata.fromCache && list.length === 0 && prev.length > 0) {
                return prev;
              }
              const remoteIds = new Set(list.map((s) => s.tableId));
              const customIds = new Set(customTablesRef.current.map((t) => t.tableId));
              const preservedLocal = prev.filter(
                (s) =>
                  !remoteIds.has(s.tableId) &&
                  !isLegacyV10TableId(s.tableId) &&
                  (defaultTableIdSet.has(s.tableId) || customIds.has(s.tableId))
              );
              const next = [...list, ...preservedLocal].slice(0, MAX_RESTAURANT_TABLES);
              saveStoredTableSessions(next);
              return next;
            });
          },
          onListenerError(OperationType.LIST, 'table_sessions', false)
        )
      )
    );

    // 5. Live QR Order Requests queue (Waiter & Admin)
    if (currentStaff.role === 'admin' || currentStaff.role === 'mesero') {
      const qrReqQ = query(
        collection(db, 'qr_order_requests'),
        orderBy('createdAt', 'desc'),
        limit(50)
      );
      unsubscribers.push(
        registerListener(
          onSnapshot(
            qrReqQ,
            (snapshot) => {
              const list: QrOrderRequest[] = snapshot.docs.map((docSnap) => {
                const d = docSnap.data();
                return {
                  id: docSnap.id,
                  tableId: d.tableId as TableId,
                  sessionToken: String(d.sessionToken || ''),
                  pin: String(d.pin || ''),
                  dinerLabel: String(d.dinerLabel || 'Cliente QR'),
                  items: Array.isArray(d.items) ? d.items : [],
                  splitSharedEqually: Boolean(d.splitSharedEqually),
                  orderNotes: String(d.orderNotes || ''),
                  status: (d.status || 'queued') as QrOrderRequest['status'],
                  processedOrderId: d.processedOrderId ? String(d.processedOrderId) : undefined,
                  processedByUid: d.processedByUid ? String(d.processedByUid) : undefined,
                  rejectReason: d.rejectReason ? String(d.rejectReason) : undefined,
                  createdAtMs: tsToMs(d.createdAt),
                  updatedAtMs: tsToMs(d.updatedAt),
                };
              });
              setQrOrderRequests(list);
            },
            onListenerError(OperationType.LIST, 'qr_order_requests', false)
          )
        )
      );
    }

    // 6. Daily reports, Staff Directory & Audit Logs (Admin ONLY, all bounded)
    if (currentStaff.role === 'admin') {
      const reportsQ = query(
        collection(db, 'daily_reports'),
        orderBy('dateKey', 'desc'),
        limit(31)
      );
      unsubscribers.push(
        registerListener(
          onSnapshot(
            reportsQ,
            (snapshot) => {
              setDailyReports(
                snapshot.docs.map((docSnap) => {
                  const d = docSnap.data();
                  return {
                    dateKey: String(d.dateKey || docSnap.id),
                    totalSales: Number(d.totalSales || 0),
                    totalTips: Number(d.totalTips || 0),
                    orderCount: Number(d.orderCount || 0),
                    cancelledCount: Number(d.cancelledCount || 0),
                    cashTotal: Number(d.cashTotal || 0),
                    cardTotal: Number(d.cardTotal || 0),
                    transferTotal: Number(d.transferTotal || 0),
                    openingCash: Number(d.openingCash || 0),
                    countedCash: Number(d.countedCash || 0),
                    cashDifference: Number(d.cashDifference || 0),
                    generatedByUid: String(d.generatedByUid || ''),
                    generatedByName: String(d.generatedByName || ''),
                    updatedAtMs: tsToMs(d.updatedAt),
                  };
                })
              );
            },
            onListenerError(OperationType.LIST, 'daily_reports', false)
          )
        )
      );

      const staffQ = query(collection(db, 'staff'), limit(100));
      unsubscribers.push(
        registerListener(
          onSnapshot(
            staffQ,
            async (snapshot) => {
              const seq = ++staffSnapshotSeqRef.current;
              const profiles: StaffProfile[] = snapshot.docs.map((docSnap) => {
                const d = docSnap.data();
                return {
                  uid: docSnap.id,
                  displayName: String(d.displayName || 'Personal'),
                  role: d.role as StaffRole,
                  active: Boolean(d.active),
                  createdAtMs: tsToMs(d.createdAt),
                  updatedAtMs: tsToMs(d.updatedAt),
                };
              });

              // Immediately reflect adds/deletes before async private contact enrichment completes
              setStaffList((prev) => {
                const prevEmailMap = new Map(prev.map((p) => [p.uid, p.email]));
                return profiles.map((p) => ({
                  ...p,
                  email: prevEmailMap.get(p.uid),
                }));
              });

              const enriched = await Promise.all(
                profiles.map(async (p) => {
                  try {
                    const contactSnap = await getDoc(doc(db, 'staff', p.uid, 'private', 'contact'));
                    if (contactSnap.exists()) {
                      return { ...p, email: String(contactSnap.data().email || '') };
                    }
                  } catch {
                    // Ignore missing private contact doc
                  }
                  return p;
                })
              );
              // Drop stale async snapshot results so deleted profiles never reappear
              if (seq !== staffSnapshotSeqRef.current) return;
              setStaffList(enriched);
            },
            onListenerError(OperationType.LIST, 'staff', false)
          )
        )
      );

      const auditQ = query(collection(db, 'audit_logs'), orderBy('createdAt', 'desc'), limit(100));
      unsubscribers.push(
        registerListener(
          onSnapshot(
            auditQ,
            (snapshot) => {
              setRawAuditLogs(
                snapshot.docs.map((docSnap) => {
                  const d = docSnap.data();
                  return {
                    id: docSnap.id,
                    action: d.action as AuditAction,
                    actorUid: String(d.actorUid || ''),
                    actorRole: d.actorRole as ActiveWorkspaceRole,
                    targetId: String(d.targetId || ''),
                    summary: String(d.summary || ''),
                    createdAtMs: tsToMs(d.createdAt),
                  };
                })
              );
            },
            onListenerError(OperationType.LIST, 'audit_logs', false)
          )
        )
      );
    }

    return () => {
      unsubscribers.forEach((u) => u());
    };
  }, [
    firebaseUser,
    currentStaff?.uid,
    currentStaff?.role,
    currentStaff?.active,
    listenerEpoch,
    defaultTableIdSet,
    registerListener,
    notify,
  ]);

  const signInWithEmail = useCallback(async (email: string, password: string): Promise<boolean> => {
    setAuthError(null);
    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) {
      setAuthError(emailCheck.error || 'Correo inválido.');
      return false;
    }
    const passCheck = validatePasswordForSignIn(password);
    if (!passCheck.valid) {
      setAuthError(passCheck.error || 'Contraseña inválida.');
      return false;
    }

    try {
      await signInWithEmailAndPassword(auth, normalizeEmail(email), password);
      return true;
    } catch (err) {
      setAuthError(mapFirebaseAuthError(err));
      return false;
    }
  }, []);

  const registerWithEmail = useCallback(
    async (
      displayName: string,
      email: string,
      password: string,
      confirmPassword: string
    ): Promise<boolean> => {
      setAuthError(null);
      const check = validateStaffRegistration({
        displayName,
        email,
        password,
        confirmPassword,
      });
      if (!check.valid) {
        setAuthError(check.error || 'Revisa los datos del formulario.');
        return false;
      }

      const cleanName = safePersonName(displayName, 'Personal');
      const cleanEmail = normalizeEmail(email);
      try {
        const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        await updateProfile(cred.user, { displayName: cleanName });
        try {
          await sendEmailVerification(cred.user);
        } catch {
          // User can click resend on the verification screen
        }
        setNeedsEmailVerification(true);
        notify('Cuenta creada. Revisa tu correo para verificar tu acceso.', 'success');
        return true;
      } catch (err) {
        setAuthError(mapFirebaseAuthError(err));
        return false;
      }
    },
    [notify]
  );

  const sendPasswordReset = useCallback(
    async (email: string): Promise<{ ok: boolean; message: string }> => {
      setAuthError(null);
      const check = validateEmail(email);
      if (!check.valid) {
        return { ok: false, message: check.error || 'Correo inválido.' };
      }
      try {
        await sendPasswordResetEmail(auth, normalizeEmail(email));
        return {
          ok: true,
          message:
            'Si el correo está registrado, enviamos un enlace para restablecer tu contraseña.',
        };
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code || '')
            : '';
        // Prevent user enumeration on user-not-found
        if (code === 'auth/user-not-found') {
          return {
            ok: true,
            message:
              'Si el correo está registrado, enviamos un enlace para restablecer tu contraseña.',
          };
        }
        return { ok: false, message: mapFirebaseAuthError(err) };
      }
    },
    []
  );

  const resendVerificationEmail = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    const user = auth.currentUser;
    if (!user) {
      return { ok: false, message: 'No hay sesión activa para reenviar verificación.' };
    }
    try {
      await sendEmailVerification(user);
      return {
        ok: true,
        message: 'Enviamos un nuevo enlace de verificación. Revisa tu bandeja de entrada o spam.',
      };
    } catch (err) {
      return { ok: false, message: mapFirebaseAuthError(err) };
    }
  }, []);

  const reloadEmailVerification = useCallback(async (): Promise<boolean> => {
    const user = auth.currentUser;
    if (!user) return false;
    try {
      await user.reload();
      await user.getIdToken(true);
      if (user.emailVerified) {
        setNeedsEmailVerification(false);
        await loadVerifiedStaffProfile(user);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [loadVerifiedStaffProfile]);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(mapFirebaseAuthError(err));
    }
  }, []);

  const retryLoadProfile = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) {
      setAuthError('Tu sesión expiró. Vuelve a iniciar sesión.');
      return;
    }
    await loadVerifiedStaffProfile(user);
  }, [loadVerifiedStaffProfile]);

  const exitSession = useCallback(async () => {
    // Detach all Firestore real-time listeners synchronously BEFORE signOut
    // to prevent post-signout permission-denied callbacks.
    unsubscribeAllListeners();
    try {
      await signOut(auth);
    } catch (err) {
      logFirestoreError(err, OperationType.WRITE, 'auth/signOut');
    } finally {
      setFirebaseUser(null);
      setProfileLoadedUid(null);
      setNeedsEmailVerification(false);
      setAuthError(null);
      setCurrentStaff(null);
      setOrders([]);
      setStaffList([]);
      setRawAuditLogs([]);
      setDailyReports([]);
      setCashRegister(null);
      setMenuDocs({});
      setTableSessions(readStoredTableSessions());
      setQrOrderRequests([]);
      setAuthReady(true);
    }
  }, [unsubscribeAllListeners]);

  const syncTableQrStatusForOrder = useCallback(
    async (params: {
      serviceType: ServiceType;
      orderId: string;
      folio: string;
      ticketNumber?: number;
      status: OrderStatus;
      subtotal: number;
    }) => {
      const tableId = tableIdFromServiceType(params.serviceType, allTables);
      if (!tableId) return;
      if (legacyRulesModeRef.current && !isLegacyV10TableId(tableId)) return;

      let sessionServiceType: ServiceType = params.serviceType;
      let sessionActive = true;
      let sessionExpiresAtMs = 0;

      const existingSession = tableSessions.find((s) => s.tableId === tableId);
      if (existingSession) {
        sessionServiceType = existingSession.serviceType || params.serviceType;
        sessionActive = existingSession.active;
        sessionExpiresAtMs = existingSession.expiresAtMs;
      } else {
        try {
          const statusSnap = await getDoc(doc(db, 'table_qr_status', tableId));
          if (!statusSnap.exists()) return;
          const sd = statusSnap.data();
          sessionServiceType = (sd.serviceType as ServiceType) || params.serviceType;
          sessionActive = Boolean(sd.active);
          sessionExpiresAtMs = Number(sd.expiresAtMs || 0);
        } catch {
          return;
        }
      }

      const baseDoc: Record<string, unknown> = {
        tableId,
        serviceType: sessionServiceType,
        active: sessionActive,
        activeOrderId: params.orderId,
        folio: params.folio,
        orderStatus: params.status,
        subtotal: roundMoney(params.subtotal),
        expiresAtMs: sessionExpiresAtMs,
        updatedAt: serverTimestamp(),
      };
      const fullDoc =
        !legacyRulesModeRef.current && params.ticketNumber && params.ticketNumber >= 1
          ? { ...baseDoc, ticketNumber: params.ticketNumber }
          : baseDoc;
      try {
        await setDoc(doc(db, 'table_qr_status', tableId), fullDoc);
      } catch (err) {
        if (isPermissionDeniedError(err)) {
          legacyRulesModeRef.current = true;
          if (isLegacyV10TableId(tableId) && fullDoc !== baseDoc) {
            await setDoc(doc(db, 'table_qr_status', tableId), baseDoc).catch(() => undefined);
          }
        }
      }
    },
    [tableSessions, allTables]
  );

  const syncOrderTrackingForOrder = useCallback(
    async (params: {
      orderId: string;
      trackingToken?: string;
      folio: string;
      ticketNumber?: number;
      serviceType: ServiceType;
      status: OrderStatus;
      itemsCount: number;
      subtotal: number;
    }) => {
      if (!orderTrackingAvailableRef.current) return;
      if (!params.trackingToken || params.trackingToken.length < 12) return;
      const payload: Record<string, unknown> = {
        orderId: params.orderId,
        trackingToken: params.trackingToken,
        folio: params.folio,
        serviceType: params.serviceType,
        orderStatus: params.status,
        itemsCount: Math.max(1, Math.min(500, Math.floor(params.itemsCount))),
        subtotal: roundMoney(params.subtotal),
        updatedAt: serverTimestamp(),
      };
      if (params.ticketNumber && params.ticketNumber >= 1) {
        payload.ticketNumber = params.ticketNumber;
      }
      try {
        await setDoc(doc(db, 'order_tracking', params.orderId), payload);
      } catch (err) {
        if (isPermissionDeniedError(err)) {
          orderTrackingAvailableRef.current = false;
        }
      }
    },
    []
  );

  const createOrder = useCallback(
    async (payload: CreateOrderPayload): Promise<Order> => {
      if (
        !currentStaff ||
        !currentStaff.active ||
        (currentStaff.role !== 'mesero' && currentStaff.role !== 'admin')
      ) {
        throw new Error('Solo Mesero o Administrador pueden tomar órdenes de los clientes.');
      }

      const rawDiners: OrderDiner[] = payload.diners.slice(0, 12).map((d, idx) => ({
        id: d.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `diner-${idx + 1}`,
        label: safePersonName(d.label, 'Comensal'),
        isShared: Boolean(d.isShared),
      }));
      const sanitizedDiners =
        rawDiners.length > 0
          ? rawDiners
          : [{ id: 'diner-1', label: 'Persona 1', isShared: false }];

      const sanitizedItems: OrderLineItem[] = payload.items
        .slice(0, 50)
        .map((item, idx) => ({
          lineId: item.lineId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `ln-${idx + 1}`,
          dishId: item.dishId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `dish-${idx + 1}`,
          name: sanitizeText(item.name, 80) || 'Platillo',
          categoryId: item.categoryId,
          station: item.station,
          unitPrice: roundMoney(item.unitPrice),
          qty: Math.min(99, Math.max(1, Math.floor(item.qty))),
          dinerId:
            item.dinerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || sanitizedDiners[0].id,
          notes: sanitizeText(item.notes, MAX_LINE_NOTES_LENGTH),
        }))
        .filter((item) => item.unitPrice >= 1);

      const subtotal = calculateItemsSubtotal(sanitizedItems);
      if (sanitizedItems.length === 0 || subtotal < 1) {
        throw new Error('Agrega al menos un platillo válido antes de enviar la comanda.');
      }

      const orderId = makeDocId('ord');
      const folio = generateOrderFolio();
      const { ticketNumber, ticketCycle } = allocateRandomShiftTicketNumber();
      const trackingToken = generateSessionToken(20);
      const dateKey = getLocalDateKey();
      const now = Date.now();
      const hasDeliveryInfo = payload.serviceType === DELIVERY_SERVICE_TYPE;
      const safeOrderNotes = sanitizeText(payload.orderNotes, MAX_ORDER_NOTES_LENGTH);
      const safeWaiterName = safePersonName(currentStaff.displayName, 'Mesero');
      const itemsCount = sanitizedItems.reduce((sum, i) => sum + i.qty, 0);

      const rawCustomerName = sanitizeText(payload.customerName, MAX_CUSTOMER_NAME_LENGTH);
      const fallbackCustomerName = safePersonName(sanitizedDiners[0]?.label, 'Cliente');
      const safeCustomer: OrderPrivateCustomer | null =
        payload.customerName.trim() || payload.phone.trim() || hasDeliveryInfo
          ? {
              orderId,
              customerName: rawCustomerName.length >= 2 ? rawCustomerName : fallbackCustomerName,
              phone: sanitizeText(payload.phone, MAX_PHONE_LENGTH),
              street: sanitizeText(payload.street, MAX_STREET_LENGTH),
              colony: sanitizeText(payload.colony, MAX_COLONY_LENGTH),
              reference: sanitizeText(payload.reference, MAX_REFERENCE_LENGTH),
              waiterUid: currentStaff.uid,
            }
          : null;

      localOrderTicketsRef.current[orderId] = ticketNumber;
      saveStoredOrderTickets(localOrderTicketsRef.current);

      const newOrder: Order = {
        id: orderId,
        folio,
        ticketNumber,
        ticketCycle,
        trackingToken,
        serviceType: payload.serviceType,
        status: 'pending',
        dateKey,
        waiterUid: currentStaff.uid,
        waiterName: safeWaiterName,
        diners: sanitizedDiners,
        items: sanitizedItems,
        splitSharedEqually: Boolean(payload.splitSharedEqually),
        subtotal,
        tip: 0,
        total: subtotal,
        paymentMethod: 'none',
        amountReceived: 0,
        changeGiven: 0,
        hasDeliveryInfo,
        orderNotes: safeOrderNotes,
        orderSource: 'pos',
        createdAtMs: now,
        updatedAtMs: now,
        privateCustomer: safeCustomer,
      };

      const legacyMeta = encodeLegacyOrderNotesMetadata({
        serviceType: newOrder.serviceType,
        ticketNumber,
        orderNotes: newOrder.orderNotes,
      });

      const baseOrderDoc = {
        folio: newOrder.folio,
        serviceType: newOrder.serviceType,
        status: 'pending',
        dateKey: newOrder.dateKey,
        waiterUid: newOrder.waiterUid,
        waiterName: newOrder.waiterName,
        diners: newOrder.diners,
        items: newOrder.items,
        splitSharedEqually: newOrder.splitSharedEqually,
        subtotal: newOrder.subtotal,
        tip: 0,
        total: newOrder.total,
        paymentMethod: 'none',
        amountReceived: 0,
        changeGiven: 0,
        hasDeliveryInfo: newOrder.hasDeliveryInfo,
        orderNotes: newOrder.orderNotes,
        orderSource: 'pos',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const legacyCompatOrderDoc = {
        ...baseOrderDoc,
        serviceType: legacyMeta.firestoreServiceType,
        orderNotes: legacyMeta.firestoreOrderNotes,
      };

      const fullOrderDoc = {
        ...baseOrderDoc,
        ticketNumber,
        ticketCycle,
        trackingToken,
      };

      const commitOrderBatch = async (orderDocData: Record<string, unknown>) => {
        const batch = writeBatch(db);
        const orderRef = doc(db, 'orders', orderId);
        batch.set(orderRef, orderDocData);

        if (safeCustomer) {
          batch.set(doc(db, 'orders', orderId, 'private', 'customer'), {
            orderId: safeCustomer.orderId,
            customerName: safeCustomer.customerName,
            phone: safeCustomer.phone,
            street: safeCustomer.street,
            colony: safeCustomer.colony,
            reference: safeCustomer.reference,
            waiterUid: safeCustomer.waiterUid,
            createdAt: serverTimestamp(),
          });
        }

        await batch.commit();
      };

      const orderPath = `orders/${orderId}`;
      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current) {
          try {
            await commitOrderBatch(fullOrderDoc);
          } catch (firstErr) {
            if (isPermissionDeniedError(firstErr)) {
              legacyRulesModeRef.current = true;
              try {
                await commitOrderBatch(legacyCompatOrderDoc);
              } catch (secondErr) {
                if (isPermissionDeniedError(secondErr)) {
                  await auth.currentUser?.reload().catch(() => undefined);
                  await ensureFreshVerifiedAuthToken(true);
                  await commitOrderBatch(legacyCompatOrderDoc);
                } else {
                  throw secondErr;
                }
              }
            } else {
              throw firstErr;
            }
          }
        } else {
          try {
            await commitOrderBatch(legacyCompatOrderDoc);
          } catch (legacyErr) {
            if (isPermissionDeniedError(legacyErr)) {
              await auth.currentUser?.reload().catch(() => undefined);
              await ensureFreshVerifiedAuthToken(true);
              await commitOrderBatch(legacyCompatOrderDoc);
            } else {
              throw legacyErr;
            }
          }
        }

        void syncTableQrStatusForOrder({
          serviceType: newOrder.serviceType,
          orderId,
          folio,
          ticketNumber,
          status: 'pending',
          subtotal,
        });
        void syncOrderTrackingForOrder({
          orderId,
          trackingToken,
          folio,
          ticketNumber,
          serviceType: newOrder.serviceType,
          status: 'pending',
          itemsCount,
          subtotal,
        });

        const fichaTag = formatTicketNumber(ticketNumber);
        await writeAuditLog(
          'ORDER_CREATED',
          orderId,
          `Nueva comanda ${folio} (Ficha ${fichaTag} · ${payload.serviceType}) por $${subtotal.toFixed(2)}`
        );
        notify(
          `Comanda ${folio} · Ficha ${fichaTag} enviada en tiempo real a Cocina.`,
          'success'
        );
        return newOrder;
      } catch (err) {
        logFirestoreError(err, OperationType.CREATE, orderPath);
        throw new Error(
          extractFriendlyErrorMessage(err, 'No se pudo enviar la comanda a la base de datos.')
        );
      }
    },
    [
      currentStaff,
      notify,
      writeAuditLog,
      syncTableQrStatusForOrder,
      syncOrderTrackingForOrder,
      allocateRandomShiftTicketNumber,
    ]
  );

  const appendItemsToOrder = useCallback(
    async (payload: AppendOrderPayload): Promise<void> => {
      const target = orders.find((o) => o.id === payload.orderId);
      if (!target || !currentStaff || currentStaff.role !== 'mesero') {
        throw new Error('Solo el perfil Mesero puede agregar platillos a una comanda.');
      }

      const addCheck = validateAddOnlyOrderAppend({
        existingOrder: target,
        addedItems: payload.addedItems,
      });
      if (!addCheck.valid) {
        throw new Error(addCheck.error || 'Selecciona al menos un platillo nuevo para agregar.');
      }

      // Preserve all existing diners and append any new diners safely (never remove diners with items)
      const dinerMap = new Map<string, OrderDiner>();
      for (const d of target.diners) {
        dinerMap.set(d.id, d);
      }
      for (const d of payload.diners) {
        if (dinerMap.size >= 12) break;
        const cleanId = d.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        if (!cleanId) continue;
        if (!dinerMap.has(cleanId)) {
          dinerMap.set(cleanId, {
            id: cleanId,
            label: safePersonName(d.label, 'Comensal'),
            isShared: Boolean(d.isShared),
          });
        }
      }
      const mergedDiners =
        dinerMap.size > 0
          ? Array.from(dinerMap.values()).slice(0, 12)
          : [{ id: 'diner-1', label: 'Persona 1', isShared: false }];

      const now = Date.now();
      const existingInfo = getOrderAddedItemsInfo(target);
      const nextAdditionCount = Math.min(
        99,
        Math.max(target.additionCount || 0, existingInfo.latestBatch) + 1
      );

      // Keep every previously ordered item intact (immutable) and append brand-new tagged lines
      const preservedExistingItems: OrderLineItem[] = target.items.map((item, idx) => {
        const clean: OrderLineItem = {
          lineId: item.lineId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `ln-${idx + 1}`,
          dishId: item.dishId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `dish-${idx + 1}`,
          name: sanitizeText(item.name, 80) || 'Platillo',
          categoryId: item.categoryId,
          station: item.station,
          unitPrice: roundMoney(item.unitPrice),
          qty: Math.min(99, Math.max(1, Math.floor(item.qty))),
          dinerId: item.dinerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || mergedDiners[0].id,
          notes: sanitizeText(item.notes, MAX_LINE_NOTES_LENGTH),
        };
        if (typeof item.addedBatch === 'number' && item.addedBatch > 0) {
          clean.addedBatch = item.addedBatch;
        }
        return clean;
      });

      const remainingSlots = Math.max(0, 50 - preservedExistingItems.length);
      const sanitizedAddedItems: OrderLineItem[] = payload.addedItems
        .slice(0, remainingSlots)
        .map((item, idx) => ({
          lineId: `add-b${nextAdditionCount}-${now}-${idx + 1}`.slice(0, 64),
          dishId: item.dishId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `dish-add-${idx + 1}`,
          name: sanitizeText(item.name, 80) || 'Platillo',
          categoryId: item.categoryId,
          station: item.station,
          unitPrice: roundMoney(item.unitPrice),
          qty: Math.min(99, Math.max(1, Math.floor(item.qty))),
          dinerId: item.dinerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || mergedDiners[0].id,
          notes: sanitizeText(item.notes, MAX_LINE_NOTES_LENGTH),
          addedBatch: nextAdditionCount,
        }))
        .filter((item) => item.unitPrice >= 1);

      if (sanitizedAddedItems.length === 0) {
        throw new Error('No se pudieron agregar platillos nuevos (límite de 50 líneas por comanda).');
      }

      const mergedItems = [...preservedExistingItems, ...sanitizedAddedItems];
      const subtotal = calculateItemsSubtotal(mergedItems);
      if (subtotal <= target.subtotal) {
        throw new Error('Solo está permitido agregar nuevos platillos al pedido.');
      }

      const total = roundMoney(subtotal + target.tip);
      const safeOrderNotes = sanitizeText(payload.orderNotes, MAX_ORDER_NOTES_LENGTH);
      const lastAddedLineIds = sanitizedAddedItems.map((i) => i.lineId);
      const addedUnits = sanitizedAddedItems.reduce((sum, i) => sum + i.qty, 0);
      const totalItemsCount = mergedItems.reduce((sum, i) => sum + i.qty, 0);

      // If the order had already been marked ready or served, send it back to Kitchen automatically!
      const nextStatus: OrderStatus =
        target.status === 'ready' || target.status === 'served' ? 'pending' : target.status;

      const fullUpdatePayload: Record<string, unknown> = {
        diners: mergedDiners,
        items: mergedItems,
        splitSharedEqually: payload.splitSharedEqually,
        subtotal,
        total,
        orderNotes: safeOrderNotes,
        additionCount: nextAdditionCount,
        lastAddedAtMs: now,
        lastAddedLineIds,
        updatedAt: serverTimestamp(),
      };
      if (nextStatus !== target.status) {
        fullUpdatePayload.status = nextStatus;
      }

      const runLegacyAppendFallback = async () => {
        if (target.status === 'pending' || target.status === 'preparing') {
          const legacyItems = mergedItems.map(({ addedBatch: _unused, ...rest }) => rest);
          const legacyMeta = encodeLegacyOrderNotesMetadata({
            serviceType: target.serviceType,
            ticketNumber: target.ticketNumber,
            orderNotes: safeOrderNotes,
          });
          await updateDoc(doc(db, 'orders', payload.orderId), {
            diners: mergedDiners,
            items: legacyItems,
            splitSharedEqually: payload.splitSharedEqually,
            subtotal,
            total,
            orderNotes: legacyMeta.firestoreOrderNotes,
            updatedAt: serverTimestamp(),
          });
          return 'updated' as const;
        }
        // Under v1.0 live rules, ready/served orders cannot reopen to pending in-place:
        // automatically dispatch a linked supplementary pending order to Kitchen with 0 errors!
        const strippedAdded = sanitizedAddedItems.map(({ addedBatch: _unused, ...rest }) => rest);
        const linkedNotes = sanitizeText(
          `Adicional ${target.folio}${safeOrderNotes ? ` · ${safeOrderNotes}` : ''}`,
          MAX_ORDER_NOTES_LENGTH
        );
        await createOrder({
          serviceType: target.serviceType,
          diners: mergedDiners,
          items: strippedAdded,
          splitSharedEqually: payload.splitSharedEqually,
          orderNotes: linkedNotes,
          customerName: '',
          phone: '',
          street: '',
          colony: '',
          reference: '',
        });
        return 'supplementary' as const;
      };

      const path = `orders/${payload.orderId}`;
      try {
        await ensureFreshVerifiedAuthToken(false);
        let outcome: 'updated' | 'supplementary' = 'updated';

        if (!legacyRulesModeRef.current) {
          try {
            await updateDoc(doc(db, 'orders', payload.orderId), fullUpdatePayload);
          } catch (firstErr) {
            if (isPermissionDeniedError(firstErr)) {
              legacyRulesModeRef.current = true;
              await ensureFreshVerifiedAuthToken(true);
              outcome = await runLegacyAppendFallback();
            } else {
              throw firstErr;
            }
          }
        } else {
          try {
            outcome = await runLegacyAppendFallback();
          } catch (legacyErr) {
            if (isPermissionDeniedError(legacyErr)) {
              await ensureFreshVerifiedAuthToken(true);
              outcome = await runLegacyAppendFallback();
            } else {
              throw legacyErr;
            }
          }
        }

        if (outcome === 'supplementary') {
          return;
        }

        void syncTableQrStatusForOrder({
          serviceType: target.serviceType,
          orderId: payload.orderId,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          status: nextStatus,
          subtotal,
        });
        void syncOrderTrackingForOrder({
          orderId: payload.orderId,
          trackingToken: target.trackingToken,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          serviceType: target.serviceType,
          status: nextStatus,
          itemsCount: totalItemsCount,
          subtotal,
        });
        const addedNames = sanitizedAddedItems.map((i) => `${i.qty}x ${i.name}`).join(', ');
        await writeAuditLog(
          'ORDER_UPDATED',
          payload.orderId,
          `Agregó +${addedUnits} platillo(s) a ${target.folio} (${target.serviceType}): ${addedNames}`
        );
        notify(
          `+${addedUnits} platillo(s) nuevos enviados automáticamente a Cocina para ${target.serviceType} (${target.folio}).`,
          'success'
        );
      } catch (err) {
        logFirestoreError(err, OperationType.UPDATE, path);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo actualizar la comanda.'));
      }
    },
    [
      orders,
      currentStaff,
      createOrder,
      notify,
      writeAuditLog,
      syncTableQrStatusForOrder,
      syncOrderTrackingForOrder,
    ]
  );

  const updateOrderStatus = useCallback(
    async (orderId: string, nextStatus: OrderStatus): Promise<void> => {
      const target = orders.find((o) => o.id === orderId);
      if (!target || !currentStaff || currentStaff.role === 'pending') return;

      const effectiveRole: ActiveWorkspaceRole = currentStaff.role;

      if (!canTransitionOrderStatus(effectiveRole, target.status, nextStatus)) {
        notify('Esta orden ya cambió de estado en tiempo real.', 'info');
        return;
      }

      const isKitchenStep = nextStatus === 'preparing' || nextStatus === 'ready';
      const path = `orders/${orderId}`;
      const orderRef = doc(db, 'orders', orderId);
      const updatePayload: Record<string, unknown> = {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      };
      if (isKitchenStep) {
        updatePayload.kitchenUid = currentStaff.uid;
      }

      const STATUS_RANK: Record<OrderStatus, number> = {
        pending: 1,
        preparing: 2,
        ready: 3,
        served: 4,
        paid: 5,
        cancelled: 5,
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        try {
          await updateDoc(orderRef, updatePayload);
        } catch (firstErr) {
          if (!isPermissionDeniedError(firstErr)) {
            throw firstErr;
          }

          // Force Firestore WebChannel to reconnect with a freshly minted verified JWT token
          // so stale credentials or out-of-sync local IndexedDB orders resolve cleanly.
          await resetFirestoreNetworkCredentials();

          const [staffSnap, orderSnap] = await Promise.all([
            getDocFromServer(doc(db, 'staff', currentStaff.uid)).catch(() => null),
            getDocFromServer(orderRef).catch(() => null),
          ]);

          if (staffSnap) {
            if (!staffSnap.exists()) {
              setCurrentStaff(null);
              notify('Tu perfil de personal no se encuentra registrado en el servidor.', 'error');
              return;
            }
            const sd = staffSnap.data();
            const isBootstrap =
              (auth.currentUser?.email || '').toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();
            const liveRole = (isBootstrap ? 'admin' : sd.role) as StaffRole;
            const liveActive = isBootstrap ? true : Boolean(sd.active);
            if (!liveActive || liveRole === 'pending') {
              setCurrentStaff((prev) =>
                prev ? { ...prev, role: liveRole, active: liveActive } : prev
              );
              notify(
                'Tu cuenta de Cocina aún no está activada en el servidor. Pide al Administrador activarla.',
                'error'
              );
              return;
            }
            if (liveRole !== currentStaff.role) {
              setCurrentStaff((prev) =>
                prev ? { ...prev, role: liveRole, active: liveActive } : prev
              );
              setActiveWorkspaceState(liveRole);
              notify('Tu perfil de estación se sincronizó con el servidor.', 'info');
              return;
            }
          }

          if (orderSnap) {
            if (!orderSnap.exists()) {
              setOrders((prev) => prev.filter((o) => o.id !== orderId));
              notify('La orden ya fue cerrada o sincronizada en el servidor.', 'info');
              return;
            }
            const od = orderSnap.data();
            const serverStatus = od.status as OrderStatus;
            if (
              serverStatus === nextStatus ||
              (nextStatus !== 'cancelled' && STATUS_RANK[serverStatus] >= STATUS_RANK[nextStatus])
            ) {
              setOrders((prev) =>
                prev.map((o) =>
                  o.id === orderId ? { ...o, status: serverStatus, updatedAtMs: Date.now() } : o
                )
              );
              notify(`Orden ${target.folio} sincronizada en tiempo real.`, 'success');
              return;
            }
            if (!canTransitionOrderStatus(effectiveRole, serverStatus, nextStatus)) {
              setOrders((prev) =>
                prev.map((o) =>
                  o.id === orderId ? { ...o, status: serverStatus, updatedAtMs: Date.now() } : o
                )
              );
              notify('El estado de la orden ya fue actualizado por otra estación.', 'info');
              return;
            }

            try {
              await updateDoc(orderRef, updatePayload);
            } catch (retryErr) {
              if (isPermissionDeniedError(retryErr) && isKitchenStep) {
                try {
                  await updateDoc(orderRef, {
                    status: nextStatus,
                    updatedAt: serverTimestamp(),
                  });
                } catch (noKitchenUidErr) {
                  if (isPermissionDeniedError(noKitchenUidErr)) {
                    const tokenCheck = await auth.currentUser
                      ?.getIdTokenResult(false)
                      .catch(() => null);
                    if (tokenCheck && tokenCheck.claims?.email_verified !== true) {
                      throw new Error(
                        'Tu correo aún no aparece verificado en el servidor. Cierra sesión y vuelve a entrar tras verificar tu correo.'
                      );
                    }
                    const itemsArr = Array.isArray(od.items)
                      ? (od.items as Record<string, unknown>[])
                      : [];
                    const hasV13OrderFields =
                      'ticketNumber' in od ||
                      'ticketCycle' in od ||
                      'trackingToken' in od ||
                      'additionCount' in od ||
                      'lastAddedAtMs' in od ||
                      'lastAddedLineIds' in od ||
                      itemsArr.some((it) => it && typeof it === 'object' && 'addedBatch' in it) ||
                      /^Mesa\s+(1[1-9]|[2-9]\d+)/i.test(String(od.serviceType || ''));
                    if (hasV13OrderFields) {
                      throw new Error(
                        'Esta comanda contiene campos nuevos (Ficha/Mesa 11+) y Firebase aún tiene reglas antiguas. Publica firestore.rules en Firebase Console para habilitarla.'
                      );
                    }
                    const serverRole = staffSnap?.exists()
                      ? String(staffSnap.data().role || '')
                      : 'sin perfil';
                    const serverActive = staffSnap?.exists()
                      ? Boolean(staffSnap.data().active)
                      : false;
                    const docKeys = Object.keys(od).sort().join(', ');
                    throw new Error(
                      `Firestore rechazó ${target.folio} (rol: ${serverRole}, activo: ${serverActive ? 'Sí' : 'No'}, estado: ${serverStatus}, campos: ${docKeys}). Publica firestore.rules en Firebase Console.`
                    );
                  }
                  throw noKitchenUidErr;
                }
              } else {
                throw retryErr;
              }
            }
          } else {
            await updateDoc(orderRef, updatePayload);
          }
        }

        const now = Date.now();
        setOrders((prev) =>
          prev.map((o) =>
            o.id === orderId
              ? {
                  ...o,
                  status: nextStatus,
                  kitchenUid: isKitchenStep ? currentStaff.uid : o.kitchenUid,
                  updatedAtMs: now,
                }
              : o
          )
        );

        void syncTableQrStatusForOrder({
          serviceType: target.serviceType,
          orderId,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          status: nextStatus,
          subtotal: target.subtotal,
        });
        void syncOrderTrackingForOrder({
          orderId,
          trackingToken: target.trackingToken,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          serviceType: target.serviceType,
          status: nextStatus,
          itemsCount: target.items.reduce((sum, i) => sum + i.qty, 0),
          subtotal: target.subtotal,
        });
        await writeAuditLog(
          nextStatus === 'cancelled' ? 'ORDER_CANCELLED' : 'ORDER_STATUS_CHANGED',
          orderId,
          `${target.folio} (${target.serviceType}) cambió a ${nextStatus}`
        );
        notify(
          nextStatus === 'ready'
            ? `Orden ${target.folio} marcada LISTA. Aviso automático disparado al cliente.`
            : `Orden ${target.folio} actualizada en tiempo real.`,
          'success'
        );
      } catch (err) {
        logFirestoreError(err, OperationType.UPDATE, path);
        notify(
          extractFriendlyErrorMessage(err, 'No se pudo actualizar el estado de la orden.'),
          'error'
        );
      }
    },
    [orders, currentStaff, notify, writeAuditLog, syncTableQrStatusForOrder, syncOrderTrackingForOrder]
  );

  const processOrderPayment = useCallback(
    async (payload: ProcessPaymentPayload): Promise<Order> => {
      const target = orders.find((o) => o.id === payload.orderId);
      if (!target || !currentStaff || currentStaff.role !== 'cajero') {
        throw new Error('Solo el perfil Cajero puede cobrar cuentas de clientes.');
      }

      if (!cashRegister?.isOpen) {
        throw new Error(
          'La caja está cerrada. Espera a que el Administrador abra la caja para cobrar.'
        );
      }

      if (!canTransitionOrderStatus('cajero', target.status, 'paid')) {
        throw new Error('Esta orden aún no está lista para cobro o ya fue pagada.');
      }

      const calc = calculateCheckoutPayment({
        subtotal: target.subtotal,
        tip: payload.tip,
        paymentMethod: payload.paymentMethod,
        amountReceivedInput: payload.amountReceived,
      });

      if (!calc.valid) {
        throw new Error(calc.error || 'Error validando el pago.');
      }

      const now = Date.now();
      const updatedOrder: Order = {
        ...target,
        status: 'paid',
        paymentMethod: payload.paymentMethod,
        tip: calc.tip,
        total: calc.total,
        amountReceived: calc.amountReceived,
        changeGiven: calc.changeGiven,
        cashierUid: currentStaff.uid,
        paidAtMs: now,
        updatedAtMs: now,
      };

      const paymentUpdateDoc = {
        status: 'paid',
        paymentMethod: payload.paymentMethod,
        tip: calc.tip,
        total: calc.total,
        amountReceived: calc.amountReceived,
        changeGiven: calc.changeGiven,
        cashierUid: currentStaff.uid,
        paidAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const path = `orders/${payload.orderId}`;
      const orderRef = doc(db, 'orders', payload.orderId);
      try {
        await ensureFreshVerifiedAuthToken(false);
        paidAtCacheRef.current.set(payload.orderId, now);

        try {
          await updateDoc(orderRef, paymentUpdateDoc);
        } catch (firstErr) {
          if (!isPermissionDeniedError(firstErr)) {
            throw firstErr;
          }

          await resetFirestoreNetworkCredentials();

          const [regSnap, orderSnap] = await Promise.all([
            getDocFromServer(doc(db, 'cash_register', 'current')).catch(() => null),
            getDocFromServer(orderRef).catch(() => null),
          ]);

          if (regSnap && (!regSnap.exists() || !regSnap.data().isOpen)) {
            setCashRegister((prev) => (prev ? { ...prev, isOpen: false } : null));
            throw new Error(
              'La caja se encuentra cerrada en el servidor. Pide al Administrador abrir la caja para cobrar.'
            );
          }

          if (orderSnap) {
            if (!orderSnap.exists()) {
              setOrders((prev) => prev.filter((o) => o.id !== payload.orderId));
              throw new Error('La orden ya no se encuentra activa en el servidor.');
            }
            if (orderSnap.data().status === 'paid') {
              setOrders((prev) =>
                prev.map((o) => (o.id === updatedOrder.id ? updatedOrder : o))
              );
              return updatedOrder;
            }
          }

          await updateDoc(orderRef, paymentUpdateDoc);
        }

        // Optimistically reflect paid order & register immediately in Cashier Payment Registry
        setOrders((prev) =>
          prev.map((o) => (o.id === updatedOrder.id ? updatedOrder : o))
        );
        const newRecord = buildPaymentRecordFromOrder(
          updatedOrder,
          safePersonName(currentStaff.displayName, 'Cajero')
        );
        if (newRecord) {
          setPaymentRecords((prev) => {
            const merged = mergePaymentRecords(prev, [newRecord]);
            saveStoredPaymentRecords(merged);
            return merged;
          });
          setLastRecordedPaymentId(newRecord.id);
        }

        void syncTableQrStatusForOrder({
          serviceType: target.serviceType,
          orderId: target.id,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          status: 'paid',
          subtotal: target.subtotal,
        });
        void syncOrderTrackingForOrder({
          orderId: target.id,
          trackingToken: target.trackingToken,
          folio: target.folio,
          ticketNumber: target.ticketNumber,
          serviceType: target.serviceType,
          status: 'paid',
          itemsCount: target.items.reduce((sum, i) => sum + i.qty, 0),
          subtotal: target.subtotal,
        });
        await writeAuditLog(
          'ORDER_PAID',
          payload.orderId,
          `Cobro ${target.folio} (${target.serviceType}) por $${calc.total.toFixed(2)} vía ${payload.paymentMethod}`
        );
        notify(
          `Pago de ${target.folio} (${formatMXN(calc.total)}) registrado automáticamente en caja.`,
          'success'
        );
        return updatedOrder;
      } catch (err) {
        paidAtCacheRef.current.delete(payload.orderId);
        logFirestoreError(err, OperationType.UPDATE, path);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo procesar el cobro.'));
      }
    },
    [
      orders,
      currentStaff,
      cashRegister?.isOpen,
      notify,
      writeAuditLog,
      syncTableQrStatusForOrder,
      syncOrderTrackingForOrder,
    ]
  );

  const loadOrderPrivateCustomer = useCallback(
    async (orderId: string): Promise<OrderPrivateCustomer | null> => {
      const existing = orders.find((o) => o.id === orderId);
      if (
        !currentStaff ||
        (currentStaff.role !== 'admin' &&
          currentStaff.role !== 'cajero' &&
          existing?.waiterUid !== currentStaff.uid)
      ) {
        return null;
      }
      const path = `orders/${orderId}/private/customer`;
      try {
        const snap = await getDoc(doc(db, 'orders', orderId, 'private', 'customer'));
        if (!snap.exists()) return null;
        const d = snap.data();
        return {
          orderId,
          customerName: String(d.customerName || ''),
          phone: String(d.phone || ''),
          street: String(d.street || ''),
          colony: String(d.colony || ''),
          reference: String(d.reference || ''),
          waiterUid: String(d.waiterUid || ''),
        };
      } catch (err) {
        logFirestoreError(err, OperationType.GET, path);
        return null;
      }
    },
    [orders, currentStaff]
  );

  const publishPublicMenuCatalog = useCallback(
    async (itemsSnapshot: MenuItem[], silent: boolean = true): Promise<boolean> => {
      if (!currentStaff || currentStaff.role !== 'admin') return false;
      const compactItems: PublicMenuCatalogItem[] = itemsSnapshot.slice(0, 150).map((item) => ({
        id: item.id,
        categoryId: item.categoryId,
        name: sanitizeText(item.name, MAX_MENU_NAME_LENGTH) || 'Platillo',
        desc: sanitizeText(item.desc, MAX_MENU_DESC_LENGTH),
        price: roundMoney(item.price),
        available: Boolean(item.available),
        station: item.station,
      }));

      try {
        await setDoc(doc(db, 'public_menu', 'catalog'), {
          id: 'catalog',
          items: compactItems,
          updatedBy: currentStaff.uid,
          updatedAt: serverTimestamp(),
        });
        if (!silent) {
          notify(
            `Catálogo QR público sincronizado en 1 documento (${compactItems.length} platillos).`,
            'success'
          );
        }
        return true;
      } catch (err) {
        if (!silent) {
          logFirestoreError(err, OperationType.WRITE, 'public_menu/catalog');
          notify(extractFriendlyErrorMessage(err, 'No se pudo sincronizar el menú público QR.'), 'error');
        }
        return false;
      }
    },
    [currentStaff, notify]
  );

  const syncPublicMenuCatalog = useCallback(
    () => publishPublicMenuCatalog(menuItems, false),
    [publishPublicMenuCatalog, menuItems]
  );

  const addMenuItem = useCallback(
    async (payload: CreateMenuItemPayload): Promise<{ ok: boolean; message: string }> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        return { ok: false, message: 'Solo el Administrador puede agregar platillos al menú.' };
      }

      const validationError = validateNewMenuItemInput(payload);
      if (validationError) {
        return { ok: false, message: validationError };
      }

      const cleanName = sanitizeText(payload.name, MAX_MENU_NAME_LENGTH);
      const cleanDesc = sanitizeText(payload.desc, MAX_MENU_DESC_LENGTH);
      const safePrice = roundMoney(payload.price);
      const itemId = makeDocId('dish');

      const path = `menu_items/${itemId}`;
      try {
        await setDoc(doc(db, 'menu_items', itemId), {
          id: itemId,
          categoryId: payload.categoryId,
          name: cleanName,
          desc: cleanDesc,
          price: safePrice,
          available: true,
          station: payload.station,
          updatedBy: currentStaff.uid,
          updatedAt: serverTimestamp(),
        });
        await writeAuditLog(
          'MENU_UPDATED',
          itemId,
          `Nuevo platillo agregado: ${cleanName} ($${safePrice.toFixed(2)})`
        );
        const createdItem: MenuItem = {
          id: itemId,
          categoryId: payload.categoryId,
          name: cleanName,
          desc: cleanDesc,
          price: safePrice,
          available: true,
          station: payload.station,
          isCustom: true,
        };
        void publishPublicMenuCatalog([createdItem, ...menuItems], true);
        notify(`Platillo "${cleanName}" agregado en Firebase.`, 'success');
        return {
          ok: true,
          message: `Platillo "${cleanName}" publicado en tiempo real para Meseros y Menú QR.`,
        };
      } catch (err) {
        logFirestoreError(err, OperationType.CREATE, path);
        return {
          ok: false,
          message: extractFriendlyErrorMessage(err, 'No se pudo guardar el platillo en el menú.'),
        };
      }
    },
    [currentStaff, menuItems, notify, writeAuditLog, publishPublicMenuCatalog]
  );

  const deleteMenuItem = useCallback(
    async (itemId: string): Promise<void> => {
      const item = menuItems.find((i) => i.id === itemId);
      if (!item || !item.isCustom || !currentStaff || currentStaff.role !== 'admin') return;

      const path = `menu_items/${itemId}`;
      try {
        await deleteDoc(doc(db, 'menu_items', itemId));
        await writeAuditLog('MENU_UPDATED', itemId, `Platillo eliminado del menú: ${item.name}`);
        void publishPublicMenuCatalog(
          menuItems.filter((m) => m.id !== itemId),
          true
        );
        notify(`Platillo "${item.name}" eliminado de Firebase.`, 'info');
      } catch (err) {
        logFirestoreError(err, OperationType.DELETE, path);
        notify(
          extractFriendlyErrorMessage(err, 'No se pudo eliminar el platillo del menú.'),
          'error'
        );
      }
    },
    [menuItems, currentStaff, notify, writeAuditLog, publishPublicMenuCatalog]
  );

  const toggleMenuAvailability = useCallback(
    async (itemId: string, available: boolean): Promise<void> => {
      const item = menuItems.find((i) => i.id === itemId);
      if (!item || !currentStaff || currentStaff.role !== 'admin') return;

      const path = `menu_items/${itemId}`;
      try {
        await setDoc(doc(db, 'menu_items', itemId), {
          id: item.id,
          categoryId: item.categoryId,
          name: item.name,
          desc: sanitizeText(item.desc, MAX_MENU_DESC_LENGTH),
          price: item.price,
          available,
          station: item.station,
          updatedBy: currentStaff.uid,
          updatedAt: serverTimestamp(),
        });
        await writeAuditLog(
          'MENU_UPDATED',
          itemId,
          `${item.name} marcado como ${available ? 'Disponible' : 'Agotado'}`
        );
        void publishPublicMenuCatalog(
          menuItems.map((m) => (m.id === itemId ? { ...m, available } : m)),
          true
        );
        notify(`${item.name} actualizado en tiempo real.`, 'success');
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, path);
        notify(
          extractFriendlyErrorMessage(err, 'No se pudo actualizar la disponibilidad del platillo.'),
          'error'
        );
      }
    },
    [menuItems, currentStaff, notify, writeAuditLog, publishPublicMenuCatalog]
  );

  const updateMenuPrice = useCallback(
    async (itemId: string, price: number): Promise<boolean> => {
      const item = menuItems.find((i) => i.id === itemId);
      const safePrice = roundMoney(price);
      if (!item || !currentStaff || currentStaff.role !== 'admin') return false;
      if (!Number.isFinite(price) || safePrice < 1 || safePrice > 50000) {
        notify('El precio debe estar entre $1 y $50,000 MXN.', 'error');
        return false;
      }

      const path = `menu_items/${itemId}`;
      try {
        await setDoc(doc(db, 'menu_items', itemId), {
          id: item.id,
          categoryId: item.categoryId,
          name: item.name,
          desc: sanitizeText(item.desc, MAX_MENU_DESC_LENGTH),
          price: safePrice,
          available: item.available,
          station: item.station,
          updatedBy: currentStaff.uid,
          updatedAt: serverTimestamp(),
        });
        await writeAuditLog(
          'MENU_UPDATED',
          itemId,
          `Precio de ${item.name} actualizado a $${safePrice.toFixed(2)}`
        );
        void publishPublicMenuCatalog(
          menuItems.map((m) => (m.id === itemId ? { ...m, price: safePrice } : m)),
          true
        );
        notify(`Precio de ${item.name} actualizado en tiempo real.`, 'success');
        return true;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, path);
        notify(extractFriendlyErrorMessage(err, 'No se pudo actualizar el precio.'), 'error');
        return false;
      }
    },
    [menuItems, currentStaff, notify, writeAuditLog, publishPublicMenuCatalog]
  );

  const activateOrRotateTableSession = useCallback(
    async (payload: ActivateTableSessionPayload): Promise<TableSession> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) {
        throw new Error('Solo Mesero o Administrador puede activar sesiones QR de mesa.');
      }
      const serviceType = serviceTypeFromTableId(payload.tableId, allTables);
      if (!serviceType) {
        throw new Error('Mesa inválida para sesión QR.');
      }

      const maxOrdersPerSession = Math.min(
        25,
        Math.max(1, Math.floor(payload.maxOrdersPerSession ?? DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession))
      );
      const maxItemsPerOrder = Math.min(
        30,
        Math.max(1, Math.floor(payload.maxItemsPerOrder ?? DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder))
      );
      const cooldownSeconds = Math.min(
        600,
        Math.max(0, Math.floor(payload.cooldownSeconds ?? DEFAULT_QR_SESSION_LIMITS.cooldownSeconds))
      );
      const now = Date.now();
      const expiresAtMs = computeQrSessionExpiresAtMs(payload.ttlHours, now);
      const sessionToken = generateSessionToken(24);
      const existingSession = tableSessions.find((s) => s.tableId === payload.tableId);
      const normalizedCustomPin = payload.customPin?.trim();
      if (normalizedCustomPin && !isValidTablePin(normalizedCustomPin)) {
        throw new Error('El NIP debe ser exactamente de 4 dígitos numéricos (ej. 4829).');
      }
      let pin = normalizedCustomPin || generateTablePin();
      if (!normalizedCustomPin && existingSession) {
        for (let attempt = 0; attempt < 8 && pin === existingSession.pin; attempt += 1) {
          pin = generateTablePin();
        }
      }
      const staffName = safePersonName(currentStaff.displayName, 'Personal');

      const nextSession: TableSession = {
        tableId: payload.tableId,
        serviceType,
        active: true,
        sessionToken,
        pin,
        maxOrdersPerSession,
        ordersCount: 0,
        maxItemsPerOrder,
        cooldownSeconds,
        lastOrderAtMs: 0,
        expiresAtMs,
        openedByUid: currentStaff.uid,
        openedByName: staffName,
        updatedAtMs: now,
      };

      const commitTableSessionBatch = async () => {
        const batch = writeBatch(db);
        batch.set(doc(db, 'table_sessions', payload.tableId), {
          tableId: nextSession.tableId,
          serviceType: nextSession.serviceType,
          active: true,
          sessionToken: nextSession.sessionToken,
          pin: nextSession.pin,
          maxOrdersPerSession: nextSession.maxOrdersPerSession,
          ordersCount: 0,
          maxItemsPerOrder: nextSession.maxItemsPerOrder,
          cooldownSeconds: nextSession.cooldownSeconds,
          lastOrderAtMs: 0,
          expiresAtMs: nextSession.expiresAtMs,
          openedByUid: currentStaff.uid,
          openedByName: staffName,
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'table_qr_status', payload.tableId), {
          tableId: nextSession.tableId,
          serviceType: nextSession.serviceType,
          active: true,
          orderStatus: 'idle',
          subtotal: 0,
          expiresAtMs: nextSession.expiresAtMs,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current || isLegacyV10TableId(payload.tableId)) {
          try {
            await commitTableSessionBatch();
          } catch (cloudErr) {
            if (isPermissionDeniedError(cloudErr) && !isLegacyV10TableId(payload.tableId)) {
              legacyRulesModeRef.current = true;
            } else if (isPermissionDeniedError(cloudErr)) {
              await ensureFreshVerifiedAuthToken(true);
              await commitTableSessionBatch();
            } else {
              throw cloudErr;
            }
          }
        }
        setTableSessions((prev) => {
          const next = [
            ...prev.filter((s) => s.tableId !== payload.tableId),
            nextSession,
          ];
          saveStoredTableSessions(next);
          return next;
        });
        await writeAuditLog(
          'QR_SESSION_UPDATED',
          payload.tableId,
          `Sesión QR activada/rotada para ${serviceType} (NIP ${pin}, máx ${maxOrdersPerSession} rondas, cooldown ${cooldownSeconds}s)`
        );
        notify(`QR de ${serviceType} activado y guardado · NIP de mesa: ${pin}`, 'success');
        return nextSession;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, `table_sessions/${payload.tableId}`);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo activar la sesión QR de la mesa.'));
      }
    },
    [currentStaff, allTables, tableSessions, notify, writeAuditLog]
  );

  const updateTableSessionPin = useCallback(
    async (tableId: TableId, customPin?: string): Promise<TableSession> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) {
        throw new Error('Solo Mesero o Administrador puede cambiar el NIP de la mesa.');
      }
      const serviceType = serviceTypeFromTableId(tableId, allTables);
      if (!serviceType) {
        throw new Error('Mesa inválida para cambiar el NIP.');
      }

      const normalizedCustomPin = customPin?.trim();
      if (normalizedCustomPin && !isValidTablePin(normalizedCustomPin)) {
        throw new Error('El NIP debe ser exactamente de 4 dígitos numéricos (ej. 4829).');
      }

      const now = Date.now();
      const existing = tableSessions.find((s) => s.tableId === tableId);
      if (!existing || !existing.active || existing.expiresAtMs <= now) {
        return activateOrRotateTableSession({
          tableId,
          customPin: normalizedCustomPin,
        });
      }

      let nextPin = normalizedCustomPin || generateTablePin();
      if (!normalizedCustomPin) {
        for (let attempt = 0; attempt < 10 && nextPin === existing.pin; attempt += 1) {
          nextPin = generateTablePin();
        }
      }

      const updatedSession: TableSession = {
        ...existing,
        pin: nextPin,
        updatedAtMs: now,
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current || isLegacyV10TableId(tableId)) {
          try {
            await updateDoc(doc(db, 'table_sessions', tableId), {
              pin: nextPin,
              updatedAt: serverTimestamp(),
            });
          } catch (cloudErr) {
            if (isPermissionDeniedError(cloudErr) && !isLegacyV10TableId(tableId)) {
              legacyRulesModeRef.current = true;
            } else if (isPermissionDeniedError(cloudErr)) {
              await ensureFreshVerifiedAuthToken(true);
              await updateDoc(doc(db, 'table_sessions', tableId), {
                pin: nextPin,
                updatedAt: serverTimestamp(),
              });
            } else {
              throw cloudErr;
            }
          }
        }
        setTableSessions((prev) => {
          const next = prev.map((s) => (s.tableId === tableId ? updatedSession : s));
          saveStoredTableSessions(next);
          return next;
        });
        await writeAuditLog(
          'QR_SESSION_UPDATED',
          tableId,
          `NIP de ${serviceType} actualizado a ${nextPin}`
        );
        notify(`NIP de ${serviceType} cambiado a ${nextPin}.`, 'success');
        return updatedSession;
      } catch (err) {
        logFirestoreError(err, OperationType.UPDATE, `table_sessions/${tableId}`);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo actualizar el NIP de la mesa.'));
      }
    },
    [currentStaff, allTables, tableSessions, activateOrRotateTableSession, notify, writeAuditLog]
  );

  const addCustomTable = useCallback(
    async (
      payload?: AddCustomTablePayload
    ): Promise<{ table: RestaurantTable; session: TableSession }> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) {
        throw new Error('Solo Administrador o Mesero puede agregar nuevas mesas.');
      }
      if (allTables.length >= MAX_RESTAURANT_TABLES) {
        throw new Error(`Se alcanzó el máximo permitido de ${MAX_RESTAURANT_TABLES} mesas.`);
      }

      const rawName = sanitizeText(payload?.name || '', 36);
      const finalName = rawName || `Mesa ${getNextDefaultTableNumber(allTables)}`;
      if (!isValidTableServiceName(finalName)) {
        throw new Error(
          'Nombre de mesa inválido. Usa entre 2 y 36 caracteres (ej. "Mesa 19", "Terraza 1", "VIP 2").'
        );
      }

      const tableId = buildTableIdFromName(finalName);
      if (!tableId) {
        throw new Error('No se pudo generar un identificador válido para la nueva mesa.');
      }
      if (
        allTables.some(
          (t) => t.tableId === tableId || t.serviceType.toLowerCase() === finalName.toLowerCase()
        )
      ) {
        throw new Error(`Ya existe una mesa llamada "${finalName}". Usa otro nombre o número.`);
      }

      const maxOrdersPerSession = Math.min(
        25,
        Math.max(1, Math.floor(payload?.maxOrdersPerSession ?? DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession))
      );
      const maxItemsPerOrder = Math.min(
        30,
        Math.max(1, Math.floor(payload?.maxItemsPerOrder ?? DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder))
      );
      const cooldownSeconds = Math.min(
        600,
        Math.max(0, Math.floor(payload?.cooldownSeconds ?? DEFAULT_QR_SESSION_LIMITS.cooldownSeconds))
      );
      const now = Date.now();
      const expiresAtMs = computeQrSessionExpiresAtMs(payload?.ttlHours, now);
      const sessionToken = generateSessionToken(24);
      const pin = generateTablePin();
      const staffName = safePersonName(currentStaff.displayName, 'Personal');

      const newTable: RestaurantTable = {
        tableId,
        serviceType: finalName,
        isDefault: false,
      };
      const newSession: TableSession = {
        tableId,
        serviceType: finalName,
        active: true,
        sessionToken,
        pin,
        maxOrdersPerSession,
        ordersCount: 0,
        maxItemsPerOrder,
        cooldownSeconds,
        lastOrderAtMs: 0,
        expiresAtMs,
        openedByUid: currentStaff.uid,
        openedByName: staffName,
        updatedAtMs: now,
      };

      if (!legacyRulesModeRef.current || isLegacyV10TableId(tableId)) {
        const batch = writeBatch(db);
        batch.set(doc(db, 'table_sessions', tableId), {
          tableId,
          serviceType: finalName,
          active: true,
          sessionToken,
          pin,
          maxOrdersPerSession,
          ordersCount: 0,
          maxItemsPerOrder,
          cooldownSeconds,
          lastOrderAtMs: 0,
          expiresAtMs,
          openedByUid: currentStaff.uid,
          openedByName: staffName,
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'table_qr_status', tableId), {
          tableId,
          serviceType: finalName,
          active: true,
          orderStatus: 'idle',
          subtotal: 0,
          expiresAtMs,
          updatedAt: serverTimestamp(),
        });

        try {
          await ensureFreshVerifiedAuthToken(false);
          await batch.commit();
        } catch (err) {
          if (isPermissionDeniedError(err) && !isLegacyV10TableId(tableId)) {
            legacyRulesModeRef.current = true;
          } else {
            logFirestoreError(err, OperationType.CREATE, `table_sessions/${tableId}`);
            throw new Error(
              extractFriendlyErrorMessage(err, 'No se pudo crear la nueva mesa en la base de datos.')
            );
          }
        }
      }

      setCustomTables((prev) => {
        const next = [...prev.filter((t) => t.tableId !== tableId), { tableId, serviceType: finalName }];
        saveStoredCustomTables(next);
        return next;
      });
      setTableSessions((prev) => {
        const next = [...prev.filter((s) => s.tableId !== tableId), newSession];
        saveStoredTableSessions(next);
        return next;
      });

      await writeAuditLog(
        'QR_SESSION_UPDATED',
        tableId,
        `Nueva mesa creada con QR personalizado automático: ${finalName} (PIN ${pin})`
      );
      notify(
        `${finalName} creada con su código QR personalizado y PIN ${pin} activos.`,
        'success'
      );
      return { table: newTable, session: newSession };
    },
    [currentStaff, allTables, notify, writeAuditLog]
  );

  const removeCustomTable = useCallback(
    async (tableId: TableId): Promise<void> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        notify('Solo el Administrador puede eliminar mesas adicionales.', 'error');
        return;
      }
      if (defaultTableIdSet.has(tableId)) {
        notify('Las mesas base 1–18 no se pueden eliminar.', 'error');
        return;
      }
      const targetTable = allTables.find((t) => t.tableId === tableId);
      if (!targetTable) return;
      const hasOpenOrder = orders.some(
        (o) => o.serviceType === targetTable.serviceType && o.status !== 'paid' && o.status !== 'cancelled'
      );
      if (hasOpenOrder) {
        notify(
          `No puedes eliminar ${targetTable.serviceType} mientras tenga una orden activa sin cobrar.`,
          'error'
        );
        return;
      }

      if (!legacyRulesModeRef.current || isLegacyV10TableId(tableId)) {
        try {
          const batch = writeBatch(db);
          batch.delete(doc(db, 'table_sessions', tableId));
          batch.delete(doc(db, 'table_qr_status', tableId));
          await batch.commit();
        } catch (err) {
          if (isPermissionDeniedError(err) && !isLegacyV10TableId(tableId)) {
            legacyRulesModeRef.current = true;
          } else {
            logFirestoreError(err, OperationType.DELETE, `table_sessions/${tableId}`);
            notify(extractFriendlyErrorMessage(err, 'No se pudo eliminar la mesa.'), 'error');
            return;
          }
        }
      }

      setCustomTables((prev) => {
        const next = prev.filter((t) => t.tableId !== tableId);
        saveStoredCustomTables(next);
        return next;
      });
      setTableSessions((prev) => {
        const next = prev.filter((s) => s.tableId !== tableId);
        saveStoredTableSessions(next);
        return next;
      });
      await writeAuditLog('QR_SESSION_UPDATED', tableId, `Mesa adicional eliminada: ${targetTable.serviceType}`);
      notify(`${targetTable.serviceType} eliminada correctamente.`, 'info');
    },
    [currentStaff, defaultTableIdSet, allTables, orders, notify, writeAuditLog]
  );

  const activateAllInactiveTableSessions = useCallback(
    async (options?: Omit<ActivateTableSessionPayload, 'tableId'>): Promise<TableSession[]> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) {
        throw new Error('Solo Mesero o Administrador puede activar sesiones QR de mesa.');
      }

      const now = Date.now();
      const sessionById = new Map(tableSessions.map((s) => [s.tableId, s]));
      const inactiveTables = allTables.filter((t) => {
        const s = sessionById.get(t.tableId);
        return !s || !s.active || s.expiresAtMs <= now;
      });

      if (inactiveTables.length === 0) {
        notify(`Las ${allTables.length} mesas ya cuentan con sesiones QR activas.`, 'info');
        return [];
      }

      const maxOrdersPerSession = Math.min(
        25,
        Math.max(1, Math.floor(options?.maxOrdersPerSession ?? DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession))
      );
      const maxItemsPerOrder = Math.min(
        30,
        Math.max(1, Math.floor(options?.maxItemsPerOrder ?? DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder))
      );
      const cooldownSeconds = Math.min(
        600,
        Math.max(0, Math.floor(options?.cooldownSeconds ?? DEFAULT_QR_SESSION_LIMITS.cooldownSeconds))
      );
      const expiresAtMs = computeQrSessionExpiresAtMs(options?.ttlHours, now);
      const staffName = safePersonName(currentStaff.displayName, 'Personal');

      const activatedSessions: TableSession[] = inactiveTables.map((table) => ({
        tableId: table.tableId,
        serviceType: table.serviceType,
        active: true,
        sessionToken: generateSessionToken(24),
        pin: generateTablePin(),
        maxOrdersPerSession,
        ordersCount: 0,
        maxItemsPerOrder,
        cooldownSeconds,
        lastOrderAtMs: 0,
        expiresAtMs,
        openedByUid: currentStaff.uid,
        openedByName: staffName,
        updatedAtMs: now,
      }));

      const commitSessionsSubset = async (subset: TableSession[]) => {
        if (subset.length === 0) return;
        const batch = writeBatch(db);
        for (const sess of subset) {
          batch.set(doc(db, 'table_sessions', sess.tableId), {
            tableId: sess.tableId,
            serviceType: sess.serviceType,
            active: true,
            sessionToken: sess.sessionToken,
            pin: sess.pin,
            maxOrdersPerSession: sess.maxOrdersPerSession,
            ordersCount: 0,
            maxItemsPerOrder: sess.maxItemsPerOrder,
            cooldownSeconds: sess.cooldownSeconds,
            lastOrderAtMs: 0,
            expiresAtMs: sess.expiresAtMs,
            openedByUid: currentStaff.uid,
            openedByName: staffName,
            updatedAt: serverTimestamp(),
          });
          batch.set(doc(db, 'table_qr_status', sess.tableId), {
            tableId: sess.tableId,
            serviceType: sess.serviceType,
            active: true,
            orderStatus: 'idle',
            subtotal: 0,
            expiresAtMs: sess.expiresAtMs,
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current) {
          try {
            await commitSessionsSubset(activatedSessions);
          } catch (firstErr) {
            if (isPermissionDeniedError(firstErr)) {
              legacyRulesModeRef.current = true;
              await ensureFreshVerifiedAuthToken(true);
              const legacySubset = activatedSessions.filter((s) => isLegacyV10TableId(s.tableId));
              await commitSessionsSubset(legacySubset);
            } else {
              throw firstErr;
            }
          }
        } else {
          const legacySubset = activatedSessions.filter((s) => isLegacyV10TableId(s.tableId));
          try {
            await commitSessionsSubset(legacySubset);
          } catch (legacyErr) {
            if (isPermissionDeniedError(legacyErr)) {
              await ensureFreshVerifiedAuthToken(true);
              await commitSessionsSubset(legacySubset);
            } else {
              throw legacyErr;
            }
          }
        }

        setTableSessions((prev) => {
          const updatedIds = new Set(activatedSessions.map((s) => s.tableId));
          const next = [...prev.filter((s) => !updatedIds.has(s.tableId)), ...activatedSessions];
          saveStoredTableSessions(next);
          return next;
        });
        await writeAuditLog(
          'QR_SESSION_UPDATED',
          `mesas-${allTables.length}`,
          `Activación automática de QR en ${inactiveTables.length} mesa(s)`
        );
        notify(
          `Sistema automático QR activado en ${inactiveTables.length} mesa(s). Todas las ${allTables.length} mesas están listas.`,
          'success'
        );
        return activatedSessions;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, 'table_sessions/batch');
        throw new Error(
          extractFriendlyErrorMessage(err, 'No se pudieron activar las sesiones QR de las mesas.')
        );
      }
    },
    [currentStaff, tableSessions, allTables, notify, writeAuditLog]
  );

  const closeTableSession = useCallback(
    async (tableId: TableId): Promise<void> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        notify('Solo el Administrador puede borrar o revocar códigos QR.', 'error');
        return;
      }
      const serviceType = serviceTypeFromTableId(tableId, allTables);
      if (!serviceType) return;
      const existing = tableSessions.find((s) => s.tableId === tableId);
      const staffName = safePersonName(currentStaff.displayName, 'Personal');
      const now = Date.now();
      const closedSession: TableSession = {
        tableId,
        serviceType,
        active: false,
        sessionToken: generateSessionToken(24),
        pin: generateTablePin(),
        maxOrdersPerSession: existing?.maxOrdersPerSession ?? DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession,
        ordersCount: existing?.ordersCount ?? 0,
        maxItemsPerOrder: existing?.maxItemsPerOrder ?? DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder,
        cooldownSeconds: existing?.cooldownSeconds ?? DEFAULT_QR_SESSION_LIMITS.cooldownSeconds,
        lastOrderAtMs: existing?.lastOrderAtMs ?? 0,
        expiresAtMs: now,
        openedByUid: currentStaff.uid,
        openedByName: staffName,
        updatedAtMs: now,
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current || isLegacyV10TableId(tableId)) {
          const batch = writeBatch(db);
          batch.set(doc(db, 'table_sessions', tableId), {
            tableId,
            serviceType,
            active: false,
            // Rotate token & PIN on close so previously photographed QRs can never be reused
            sessionToken: closedSession.sessionToken,
            pin: closedSession.pin,
            maxOrdersPerSession: closedSession.maxOrdersPerSession,
            ordersCount: closedSession.ordersCount,
            maxItemsPerOrder: closedSession.maxItemsPerOrder,
            cooldownSeconds: closedSession.cooldownSeconds,
            lastOrderAtMs: closedSession.lastOrderAtMs,
            expiresAtMs: now,
            openedByUid: currentStaff.uid,
            openedByName: staffName,
            updatedAt: serverTimestamp(),
          });
          batch.set(doc(db, 'table_qr_status', tableId), {
            tableId,
            serviceType,
            active: false,
            orderStatus: 'idle',
            subtotal: 0,
            expiresAtMs: now,
            updatedAt: serverTimestamp(),
          });
          try {
            await batch.commit();
          } catch (cloudErr) {
            if (isPermissionDeniedError(cloudErr) && !isLegacyV10TableId(tableId)) {
              legacyRulesModeRef.current = true;
            } else {
              throw cloudErr;
            }
          }
        }
        setTableSessions((prev) => {
          const next = [...prev.filter((s) => s.tableId !== tableId), closedSession];
          saveStoredTableSessions(next);
          return next;
        });
        await writeAuditLog('QR_SESSION_UPDATED', tableId, `Sesión QR cerrada y revocada para ${serviceType}`);
        notify(`Código QR de ${serviceType} borrado y revocado por Administrador.`, 'info');
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, `table_sessions/${tableId}`);
        notify(extractFriendlyErrorMessage(err, 'No se pudo cerrar la sesión QR.'), 'error');
      }
    },
    [currentStaff, tableSessions, allTables, notify, writeAuditLog]
  );

  const rejectQueuedQrRequest = useCallback(
    async (requestId: string, reason: string = 'Rechazado por personal de piso'): Promise<void> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) return;
      const cleanReason = sanitizeText(reason, 160) || 'Rechazado por personal';
      try {
        await updateDoc(doc(db, 'qr_order_requests', requestId), {
          status: 'rejected',
          processedByUid: currentStaff.uid,
          rejectReason: cleanReason,
          updatedAt: serverTimestamp(),
        });
        notify('Solicitud QR marcada como rechazada.', 'info');
      } catch (err) {
        logFirestoreError(err, OperationType.UPDATE, `qr_order_requests/${requestId}`);
        notify(extractFriendlyErrorMessage(err, 'No se pudo rechazar la solicitud QR.'), 'error');
      }
    },
    [currentStaff, notify]
  );

  const processQueuedQrRequest = useCallback(
    async (requestId: string): Promise<Order | null> => {
      if (!currentStaff || (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero')) {
        throw new Error('Solo Mesero o Administrador puede validar pedidos QR hacia Cocina.');
      }
      const req = qrOrderRequests.find((r) => r.id === requestId && r.status === 'queued');
      if (!req) return null;

      const session = tableSessions.find((s) => s.tableId === req.tableId) || null;
      const now = Date.now();
      const guard = evaluateQrAntiAbuseGuards({
        session,
        token: req.sessionToken,
        pin: req.pin,
        itemsCount: req.items.length,
        nowMs: now,
      });

      if (!guard.allowed || !session) {
        await rejectQueuedQrRequest(requestId, guard.reason || 'Sesión QR inválida o expirada');
        notify(guard.reason || 'Pedido QR rechazado por seguridad.', 'error');
        return null;
      }

      const dinerId = `qr-${now.toString(36)}`;
      const sharedDinerId = 'shared-center';
      const resolved = resolveAuthoritativeQrItems({
        requestedItems: req.items,
        catalog: menuItems,
        dinerId,
        sharedDinerId,
        nowMs: now,
      });

      if (!resolved.valid) {
        await rejectQueuedQrRequest(requestId, resolved.error || 'Platillo agotado o inválido');
        notify(resolved.error || 'No se pudo procesar el pedido QR.', 'error');
        return null;
      }

      const serviceType = session.serviceType;
      const dinerName = safePersonName(req.dinerLabel, 'Cliente QR');
      const staffName = safePersonName(currentStaff.displayName, 'Personal');
      const diners: OrderDiner[] = [
        { id: dinerId, label: dinerName, isShared: false },
        { id: sharedDinerId, label: 'Al Centro / Compartido', isShared: true },
      ];
      const orderId = makeDocId('ord');
      const folio = generateOrderFolio();
      const { ticketNumber, ticketCycle } = allocateRandomShiftTicketNumber();
      const trackingToken = generateSessionToken(20);
      const dateKey = getLocalDateKey();
      const safeOrderNotes = sanitizeText(req.orderNotes, MAX_ORDER_NOTES_LENGTH);
      const itemsCount = resolved.items.reduce((sum, i) => sum + i.qty, 0);

      localOrderTicketsRef.current[orderId] = ticketNumber;
      saveStoredOrderTickets(localOrderTicketsRef.current);

      const createdOrder: Order = {
        id: orderId,
        folio,
        ticketNumber,
        ticketCycle,
        trackingToken,
        serviceType,
        status: 'pending',
        dateKey,
        waiterUid: currentStaff.uid,
        waiterName: staffName,
        diners,
        items: resolved.items,
        splitSharedEqually: Boolean(req.splitSharedEqually),
        subtotal: resolved.subtotal,
        tip: 0,
        total: resolved.subtotal,
        paymentMethod: 'none',
        amountReceived: 0,
        changeGiven: 0,
        hasDeliveryInfo: false,
        orderNotes: safeOrderNotes,
        orderSource: 'qr',
        createdAtMs: now,
        updatedAtMs: now,
      };

      const legacyMeta = encodeLegacyOrderNotesMetadata({
        serviceType: createdOrder.serviceType,
        ticketNumber,
        orderNotes: createdOrder.orderNotes,
      });

      const baseOrderDoc = {
        folio: createdOrder.folio,
        serviceType: createdOrder.serviceType,
        status: 'pending',
        dateKey: createdOrder.dateKey,
        waiterUid: createdOrder.waiterUid,
        waiterName: createdOrder.waiterName,
        diners: createdOrder.diners,
        items: createdOrder.items,
        splitSharedEqually: createdOrder.splitSharedEqually,
        subtotal: createdOrder.subtotal,
        tip: 0,
        total: createdOrder.total,
        paymentMethod: 'none',
        amountReceived: 0,
        changeGiven: 0,
        hasDeliveryInfo: false,
        orderNotes: createdOrder.orderNotes,
        orderSource: 'qr',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const legacyCompatQrOrderDoc = {
        ...baseOrderDoc,
        serviceType: legacyMeta.firestoreServiceType,
        orderNotes: legacyMeta.firestoreOrderNotes,
      };

      const commitQrBatch = async (includeV13Fields: boolean) => {
        const batch = writeBatch(db);
        batch.set(
          doc(db, 'orders', orderId),
          includeV13Fields
            ? { ...baseOrderDoc, ticketNumber, ticketCycle, trackingToken }
            : legacyCompatQrOrderDoc
        );
        batch.update(doc(db, 'qr_order_requests', requestId), {
          status: 'accepted',
          processedOrderId: orderId,
          processedByUid: currentStaff.uid,
          updatedAt: serverTimestamp(),
        });
        if (includeV13Fields || isLegacyV10TableId(session.tableId)) {
          batch.update(doc(db, 'table_sessions', session.tableId), {
            ordersCount: session.ordersCount + 1,
            lastOrderAtMs: now,
            activeOrderId: orderId,
            updatedAt: serverTimestamp(),
          });
          batch.set(
            doc(db, 'table_qr_status', session.tableId),
            includeV13Fields
              ? {
                  tableId: session.tableId,
                  serviceType,
                  active: true,
                  activeOrderId: orderId,
                  folio,
                  ticketNumber,
                  orderStatus: 'pending',
                  subtotal: resolved.subtotal,
                  expiresAtMs: session.expiresAtMs,
                  updatedAt: serverTimestamp(),
                }
              : {
                  tableId: session.tableId,
                  serviceType,
                  active: true,
                  activeOrderId: orderId,
                  folio,
                  orderStatus: 'pending',
                  subtotal: resolved.subtotal,
                  expiresAtMs: session.expiresAtMs,
                  updatedAt: serverTimestamp(),
                }
          );
        }
        await batch.commit();
      };

      try {
        await ensureFreshVerifiedAuthToken(false);
        if (!legacyRulesModeRef.current) {
          try {
            await commitQrBatch(true);
          } catch (firstErr) {
            if (isPermissionDeniedError(firstErr)) {
              legacyRulesModeRef.current = true;
              await ensureFreshVerifiedAuthToken(true);
              await commitQrBatch(false);
            } else {
              throw firstErr;
            }
          }
        } else {
          await commitQrBatch(false);
        }
        void syncOrderTrackingForOrder({
          orderId,
          trackingToken,
          folio,
          ticketNumber,
          serviceType,
          status: 'pending',
          itemsCount,
          subtotal: resolved.subtotal,
        });
        const fichaTag = formatTicketNumber(ticketNumber);
        await writeAuditLog(
          'QR_ORDER_ACCEPTED',
          orderId,
          `Pedido QR ${folio} (Ficha ${fichaTag} · ${serviceType} · ${dinerName}) enviado a Cocina por $${resolved.subtotal.toFixed(2)}`
        );
        notify(`Pedido QR ${folio} · Ficha ${fichaTag} (${serviceType}) enviado a Cocina KDS.`, 'success');
        return createdOrder;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, `orders/${orderId}`);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo enviar el pedido QR a Cocina.'));
      }
    },
    [
      currentStaff,
      qrOrderRequests,
      tableSessions,
      menuItems,
      rejectQueuedQrRequest,
      notify,
      writeAuditLog,
      allocateRandomShiftTicketNumber,
      syncOrderTrackingForOrder,
    ]
  );

  // Automatic QR pipeline: when enabled, verified QR orders from any table (1–18) flow automatically into Kitchen KDS
  useEffect(() => {
    if (!autoAcceptQrState) return;
    if (!currentStaff || !currentStaff.active) return;
    if (currentStaff.role !== 'admin' && currentStaff.role !== 'mesero') return;

    const queued = qrOrderRequests.filter((r) => r.status === 'queued');
    if (queued.length === 0) return;

    queued.forEach((req) => {
      if (autoProcessingQrRef.current.has(req.id)) return;
      autoProcessingQrRef.current.add(req.id);
      void processQueuedQrRequest(req.id)
        .catch(() => undefined)
        .finally(() => {
          autoProcessingQrRef.current.delete(req.id);
        });
    });
  }, [autoAcceptQrState, currentStaff, qrOrderRequests, processQueuedQrRequest]);

  const createStaffAccount = useCallback(
    async (payload: CreateStaffAccountPayload): Promise<{ ok: boolean; message: string }> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        return { ok: false, message: 'Solo un Administrador puede dar de alta cuentas de personal.' };
      }

      const check = validateStaffRegistration({
        displayName: payload.displayName,
        email: payload.email,
        password: payload.password,
      });
      if (!check.valid) {
        return { ok: false, message: check.error || 'Revisa los datos del nuevo empleado.' };
      }

      const cleanName = safePersonName(payload.displayName, 'Personal');
      const cleanEmail = normalizeEmail(payload.email);

      try {
        const { uid, email: createdEmail } = await provisionStaffAuthAccount(
          cleanEmail,
          payload.password,
          cleanName
        );

        const batch = writeBatch(db);
        batch.set(doc(db, 'staff', uid), {
          uid,
          displayName: cleanName,
          role: payload.role,
          active: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'staff', uid, 'private', 'contact'), {
          uid,
          email: sanitizeText(createdEmail, 160),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();

        await writeAuditLog(
          'ROLE_UPDATED',
          uid,
          `Alta de personal con correo/contraseña: ${cleanName} (${payload.role})`
        );
        notify(`Cuenta creada para ${cleanName}. Se envió correo de verificación.`, 'success');
        return {
          ok: true,
          message: `Cuenta creada para ${cleanName} (${payload.role}). El empleado solo debe verificar su correo para entrar con su correo y contraseña.`,
        };
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code || '')
            : '';
        if (code.startsWith('auth/')) {
          return { ok: false, message: mapFirebaseAuthError(err) };
        }
        logFirestoreError(err, OperationType.CREATE, 'staff');
        return {
          ok: false,
          message: extractFriendlyErrorMessage(err, 'No se pudo crear la cuenta de personal.'),
        };
      }
    },
    [currentStaff, writeAuditLog, notify]
  );

  const updateStaffRole = useCallback(
    async (uid: string, role: StaffRole, active: boolean): Promise<void> => {
      if (!currentStaff || currentStaff.role !== 'admin') return;

      const path = `staff/${uid}`;
      try {
        await updateDoc(doc(db, 'staff', uid), {
          role,
          active,
          updatedAt: serverTimestamp(),
        });
        await writeAuditLog(
          'ROLE_UPDATED',
          uid,
          `Rol actualizado a ${role} (activo: ${active ? 'Sí' : 'No'})`
        );
        notify('Permisos de personal actualizados en Firebase.', 'success');
      } catch (err) {
        logFirestoreError(err, OperationType.UPDATE, path);
        notify(
          extractFriendlyErrorMessage(err, 'No se pudieron actualizar los permisos del usuario.'),
          'error'
        );
      }
    },
    [currentStaff, notify, writeAuditLog]
  );

  const deleteStaffProfile = useCallback(
    async (uid: string): Promise<void> => {
      if (!currentStaff || currentStaff.role !== 'admin') return;
      if (uid === currentStaff.uid) {
        notify('No puedes eliminar tu propia cuenta de Administrador.', 'error');
        return;
      }

      const targetMember = staffList.find((s) => s.uid === uid);
      if (
        targetMember?.email &&
        targetMember.email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()
      ) {
        notify('La cuenta principal del Administrador no puede eliminarse.', 'error');
        return;
      }

      const previousList = staffList;
      // Invalidate any in-flight staff snapshot enrichment and remove immediately from UI
      staffSnapshotSeqRef.current += 1;
      setStaffList((prev) => prev.filter((member) => member.uid !== uid));

      const path = `staff/${uid}`;
      try {
        const batch = writeBatch(db);
        batch.delete(doc(db, 'staff', uid, 'private', 'contact'));
        batch.delete(doc(db, 'staff', uid));
        await batch.commit();

        await writeAuditLog(
          'ROLE_UPDATED',
          uid,
          `Perfil de personal eliminado automáticamente: ${targetMember?.displayName || uid} (${targetMember?.role || 'personal'})`
        );
        notify(
          `Perfil de ${targetMember?.displayName || 'personal'} eliminado automáticamente.`,
          'success'
        );
      } catch (err) {
        setStaffList(previousList);
        logFirestoreError(err, OperationType.DELETE, path);
        notify(
          extractFriendlyErrorMessage(err, 'No se pudo eliminar el perfil de personal.'),
          'error'
        );
      }
    },
    [currentStaff, staffList, notify, writeAuditLog]
  );

  const deletePendingStaff = useCallback(
    async (uid: string): Promise<void> => {
      await deleteStaffProfile(uid);
    },
    [deleteStaffProfile]
  );

  const clearAuditLogs = useCallback(async (): Promise<void> => {
    if (!currentStaff || currentStaff.role !== 'admin') return;

    // Preserve ALL admin configurations (staff, roles, menu, prices, cash register, reports, orders, QR)
    // Only clear the audit log entries.
    const clearedAt = Date.now();
    setAuditClearedBeforeMs(clearedAt);
    saveAuditClearedBeforeMs(clearedAt);
    setRawAuditLogs([]);

    let deletedInCloud = 0;
    let cloudDeleteBlocked = false;

    try {
      for (let pass = 0; pass < 5; pass += 1) {
        const snap = await getDocs(query(collection(db, 'audit_logs'), limit(100)));
        if (snap.empty) break;
        const batch = writeBatch(db);
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        deletedInCloud += snap.docs.length;
        if (snap.docs.length < 100) break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('permission') || msg.includes('insufficient')) {
        cloudDeleteBlocked = true;
      } else {
        logFirestoreError(err, OperationType.DELETE, 'audit_logs');
      }
    }

    if (cloudDeleteBlocked) {
      notify(
        'Bitácora de auditoría limpiada sin alterar ninguna configuración del Administrador.',
        'success'
      );
    } else {
      notify(
        deletedInCloud > 0
          ? `Bitácora limpiada (${deletedInCloud} eventos eliminados) sin cambiar configuraciones.`
          : 'Bitácora de auditoría limpia sin cambiar ninguna configuración.',
        'success'
      );
    }
  }, [currentStaff, notify]);

  const openCashRegister = useCallback(
    async (openingCash: number): Promise<CashRegisterState> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        throw new Error('Solo el Administrador puede abrir la caja.');
      }

      const safeOpening = roundMoney(openingCash);
      if (!Number.isFinite(openingCash) || safeOpening < 0 || safeOpening > 1000000) {
        throw new Error('El fondo inicial debe estar entre $0 y $1,000,000 MXN.');
      }

      const dateKey = getLocalDateKey();
      const now = Date.now();
      const adminName = safePersonName(currentStaff.displayName, 'Administrador');
      const preservedCycle = Math.max(
        cashRegister?.ticketCycle || 1,
        ticketCycleRef.current.cycle || 1
      );
      const preservedResetMs = Math.max(
        cashRegister?.ticketResetAtMs || 0,
        cashRegister?.closedAtMs || 0,
        ticketCycleRef.current.resetAtMs || 0
      );
      const nextState: CashRegisterState = {
        id: 'current',
        isOpen: true,
        dateKey,
        openingCash: safeOpening,
        openedByUid: currentStaff.uid,
        openedByName: adminName,
        openedAtMs: now,
        ticketCycle: preservedCycle,
        ticketResetAtMs: preservedResetMs,
        updatedAtMs: now,
      };

      const baseOpenDoc = {
        id: 'current',
        isOpen: true,
        dateKey,
        openingCash: safeOpening,
        openedByUid: currentStaff.uid,
        openedByName: adminName,
        openedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const path = 'cash_register/current';
      try {
        try {
          await setDoc(doc(db, 'cash_register', 'current'), {
            ...baseOpenDoc,
            ticketCycle: preservedCycle,
            ticketResetAtMs: preservedResetMs,
          });
        } catch (firstErr) {
          if (isPermissionDeniedError(firstErr)) {
            await setDoc(doc(db, 'cash_register', 'current'), baseOpenDoc);
          } else {
            throw firstErr;
          }
        }
        await writeAuditLog(
          'CASH_REGISTER_OPENED',
          dateKey,
          `Caja abierta por ${adminName} con fondo inicial de $${safeOpening.toFixed(2)}`
        );
        notify(`Caja abierta en tiempo real con fondo $${safeOpening.toFixed(2)}.`, 'success');
        return nextState;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, path);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo abrir la caja.'));
      }
    },
    [currentStaff, cashRegister?.ticketCycle, cashRegister?.ticketResetAtMs, cashRegister?.closedAtMs, notify, writeAuditLog]
  );

  const closeCashRegisterAndSaveCut = useCallback(
    async (payload: CloseCashRegisterPayload): Promise<DailyReport> => {
      if (!currentStaff || currentStaff.role !== 'admin') {
        throw new Error('Solo el Administrador puede cerrar la caja y emitir el corte.');
      }
      if (!cashRegister?.isOpen) {
        throw new Error('La caja ya se encuentra cerrada.');
      }

      const summary = computeDailySalesSummary(orders, payload.dateKey);
      const reconciliation = calculateCashCutReconciliation({
        openingCash: cashRegister.openingCash,
        cashSales: summary.cashTotal,
        countedCash: payload.countedCash,
      });

      if (!reconciliation.valid) {
        throw new Error(reconciliation.error || 'Verifica los montos del arqueo de caja.');
      }

      const adminName = safePersonName(currentStaff.displayName, 'Administrador');
      const now = Date.now();
      const report: DailyReport = {
        dateKey: payload.dateKey,
        totalSales: summary.totalRevenue,
        totalTips: summary.totalTips,
        orderCount: summary.paidOrderCount,
        cancelledCount: summary.cancelledOrderCount,
        cashTotal: summary.cashTotal,
        cardTotal: summary.cardTotal,
        transferTotal: summary.transferTotal,
        openingCash: reconciliation.openingCash,
        countedCash: reconciliation.countedCash,
        cashDifference: reconciliation.difference,
        generatedByUid: currentStaff.uid,
        generatedByName: adminName,
        updatedAtMs: now,
      };

      const nextTicketCycle = Math.max(
        cashRegister.ticketCycle || 1,
        ticketCycleRef.current.cycle || 1
      ) + 1;

      const path = `cash_register/current | daily_reports/${payload.dateKey}`;
      try {
        const regRef = doc(db, 'cash_register', 'current');
        const repRef = doc(db, 'daily_reports', payload.dateKey);
        const existingRep = await getDoc(repRef);

        const commitCloseBatch = async (includeTicketCycle: boolean) => {
          const batch = writeBatch(db);
          batch.update(regRef, {
            isOpen: false,
            closedByUid: currentStaff.uid,
            closedByName: adminName,
            closedAt: serverTimestamp(),
            lastCountedCash: reconciliation.countedCash,
            lastCashDifference: reconciliation.difference,
            ...(includeTicketCycle
              ? { ticketCycle: nextTicketCycle, ticketResetAtMs: now }
              : {}),
            updatedAt: serverTimestamp(),
          });

          if (existingRep.exists()) {
            batch.update(repRef, {
              totalSales: report.totalSales,
              totalTips: report.totalTips,
              orderCount: report.orderCount,
              cancelledCount: report.cancelledCount,
              cashTotal: report.cashTotal,
              cardTotal: report.cardTotal,
              transferTotal: report.transferTotal,
              openingCash: report.openingCash,
              countedCash: report.countedCash,
              cashDifference: report.cashDifference,
              generatedByUid: report.generatedByUid,
              generatedByName: report.generatedByName,
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(repRef, {
              dateKey: report.dateKey,
              totalSales: report.totalSales,
              totalTips: report.totalTips,
              orderCount: report.orderCount,
              cancelledCount: report.cancelledCount,
              cashTotal: report.cashTotal,
              cardTotal: report.cardTotal,
              transferTotal: report.transferTotal,
              openingCash: report.openingCash,
              countedCash: report.countedCash,
              cashDifference: report.cashDifference,
              generatedByUid: report.generatedByUid,
              generatedByName: report.generatedByName,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          await batch.commit();
        };

        try {
          await commitCloseBatch(true);
        } catch (firstErr) {
          if (isPermissionDeniedError(firstErr)) {
            await commitCloseBatch(false);
          } else {
            throw firstErr;
          }
        }

        // Reset the random shift ticket pool from the beginning on every Cash Cut
        const resetCycleState: StoredTicketCycle = {
          cycle: nextTicketCycle,
          resetAtMs: now,
          usedNumbers: [],
        };
        ticketCycleRef.current = resetCycleState;
        saveStoredTicketCycle(resetCycleState);

        await writeAuditLog(
          'CASH_REGISTER_CLOSED',
          payload.dateKey,
          `Caja cerrada por ${adminName} (${payload.dateKey}, $${report.totalSales.toFixed(2)}, ${reconciliation.statusLabel}) · Fichas reiniciadas`
        );
        notify(
          `Caja cerrada, Corte PDF ${payload.dateKey} generado y fichas aleatorias reiniciadas desde el principio.`,
          'success'
        );
        return report;
      } catch (err) {
        logFirestoreError(err, OperationType.WRITE, path);
        throw new Error(extractFriendlyErrorMessage(err, 'No se pudo cerrar la caja.'));
      }
    },
    [currentStaff, cashRegister, orders, notify, writeAuditLog]
  );

  const value: PosContextValue = {
    authReady,
    firebaseUser,
    needsEmailVerification,
    currentStaff,
    activeWorkspace,
    canAccessWorkspace,
    signInWithEmail,
    registerWithEmail,
    sendPasswordReset,
    resendVerificationEmail,
    reloadEmailVerification,
    signInWithGoogle,
    retryLoadProfile,
    exitSession,
    authError,
    clearAuthError,
    loadingData,
    orders,
    menuItems,
    staffList,
    cashRegister,
    dailyReports,
    auditLogs,
    paymentRecords,
    lastRecordedPaymentId,
    allTables,
    allServiceTypes,
    tableSessions,
    qrOrderRequests,
    autoAcceptQr: autoAcceptQrState,
    setAutoAcceptQr,
    createOrder,
    appendItemsToOrder,
    updateOrderStatus,
    processOrderPayment,
    loadOrderPrivateCustomer,
    addMenuItem,
    deleteMenuItem,
    toggleMenuAvailability,
    updateMenuPrice,
    syncPublicMenuCatalog,
    addCustomTable,
    removeCustomTable,
    activateOrRotateTableSession,
    updateTableSessionPin,
    activateAllInactiveTableSessions,
    closeTableSession,
    processQueuedQrRequest,
    rejectQueuedQrRequest,
    createStaffAccount,
    updateStaffRole,
    deleteStaffProfile,
    deletePendingStaff,
    clearAuditLogs,
    openCashRegister,
    closeCashRegisterAndSaveCut,
    toast,
    notify,
  };

  return <PosContext.Provider value={value}>{children}</PosContext.Provider>;
};

export function usePos(): PosContextValue {
  const ctx = useContext(PosContext);
  if (!ctx) {
    throw new Error('usePos must be used within a PosProvider');
  }
  return ctx;
}
