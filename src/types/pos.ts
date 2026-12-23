export type StaffRole = 'pending' | 'mesero' | 'cocina' | 'cajero' | 'admin';

export type ActiveWorkspaceRole = 'mesero' | 'cocina' | 'cajero' | 'admin';

export type KitchenStation = 'parrilla' | 'cocina' | 'barra';

export type MenuCategoryId =
  | 'familiar'
  | 'cortes'
  | 'compartir'
  | 'parrillada'
  | 'individual'
  | 'mixotes'
  | 'extras'
  | 'bebidas';

export const TAKEOUT_SERVICE_TYPE = 'Para Llevar' as const;
export const DELIVERY_SERVICE_TYPE = 'Servicio a Domicilio' as const;

export type ServiceType = string;

export type TableId = string;

export interface RestaurantTable {
  tableId: TableId;
  serviceType: ServiceType;
  isDefault: boolean;
}

export type OrderStatus =
  | 'pending'
  | 'preparing'
  | 'ready'
  | 'served'
  | 'paid'
  | 'cancelled';

export type PaymentMethod = 'none' | 'efectivo' | 'tarjeta' | 'transferencia';

export interface StaffProfile {
  uid: string;
  displayName: string;
  role: StaffRole;
  active: boolean;
  email?: string; // Loaded separately from /staff/{uid}/private/contact only for owner/admin
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MenuCategory {
  id: MenuCategoryId;
  title: string;
  subtitle: string;
}

export interface MenuItem {
  id: string;
  categoryId: MenuCategoryId;
  name: string;
  price: number;
  desc: string;
  note?: string;
  badge?: string;
  station: KitchenStation;
  available: boolean;
  isCustom?: boolean;
}

export interface CashRegisterState {
  id: 'current';
  isOpen: boolean;
  dateKey: string;
  openingCash: number;
  openedByUid: string;
  openedByName: string;
  openedAtMs: number;
  closedByUid?: string;
  closedByName?: string;
  closedAtMs?: number;
  lastCountedCash?: number;
  lastCashDifference?: number;
  ticketCycle?: number;
  ticketResetAtMs?: number;
  updatedAtMs: number;
}

export interface OrderDiner {
  id: string;
  label: string;
  isShared: boolean;
}

export interface OrderLineItem {
  lineId: string;
  dishId: string;
  name: string;
  categoryId: MenuCategoryId;
  station: KitchenStation;
  unitPrice: number;
  qty: number;
  dinerId: string;
  notes: string;
  addedBatch?: number;
}

export interface OrderPrivateCustomer {
  orderId: string;
  customerName: string;
  phone: string;
  street: string;
  colony: string;
  reference: string;
  waiterUid: string;
}

export interface Order {
  id: string;
  folio: string;
  ticketNumber?: number;
  ticketCycle?: number;
  trackingToken?: string;
  serviceType: ServiceType;
  status: OrderStatus;
  dateKey: string; // YYYY-MM-DD
  waiterUid: string;
  waiterName: string;
  kitchenUid?: string;
  cashierUid?: string;
  diners: OrderDiner[];
  items: OrderLineItem[];
  splitSharedEqually: boolean;
  subtotal: number;
  tip: number;
  total: number;
  paymentMethod: PaymentMethod;
  amountReceived: number;
  changeGiven: number;
  hasDeliveryInfo: boolean;
  orderNotes: string;
  orderSource?: 'pos' | 'qr';
  additionCount?: number;
  lastAddedAtMs?: number;
  lastAddedLineIds?: string[];
  createdAtMs: number;
  updatedAtMs: number;
  paidAtMs?: number;
  // Populated on-demand ONLY for Admin/Cashier/originating Waiter from /orders/{id}/private/customer
  privateCustomer?: OrderPrivateCustomer | null;
}

export interface TableSession {
  tableId: TableId;
  serviceType: ServiceType;
  active: boolean;
  sessionToken: string;
  pin: string;
  maxOrdersPerSession: number;
  ordersCount: number;
  maxItemsPerOrder: number;
  cooldownSeconds: number;
  lastOrderAtMs: number;
  expiresAtMs: number;
  activeOrderId?: string;
  openedByUid: string;
  openedByName: string;
  updatedAtMs: number;
}

export type TableQrOrderStatus = 'idle' | OrderStatus;

export interface TableQrStatus {
  tableId: TableId;
  serviceType: ServiceType;
  active: boolean;
  activeOrderId?: string;
  folio?: string;
  ticketNumber?: number;
  orderStatus: TableQrOrderStatus;
  subtotal: number;
  expiresAtMs: number;
  updatedAtMs: number;
}

export interface OrderTrackingInfo {
  orderId: string;
  trackingToken: string;
  folio: string;
  ticketNumber?: number;
  serviceType: ServiceType;
  orderStatus: OrderStatus;
  itemsCount: number;
  subtotal: number;
  updatedAtMs: number;
}

export interface PublicMenuCatalogItem {
  id: string;
  categoryId: MenuCategoryId;
  name: string;
  desc: string;
  price: number;
  available: boolean;
  station: KitchenStation;
}

export interface PublicMenuCatalog {
  id: 'catalog';
  items: PublicMenuCatalogItem[];
  updatedBy: string;
  updatedAtMs: number;
}

export interface QrOrderRequestItem {
  dishId: string;
  qty: number;
  notes: string;
  isShared: boolean;
}

export type QrOrderRequestStatus = 'queued' | 'accepted' | 'rejected';

export interface QrOrderRequest {
  id: string;
  tableId: TableId;
  sessionToken: string;
  pin: string;
  dinerLabel: string;
  items: QrOrderRequestItem[];
  splitSharedEqually: boolean;
  orderNotes: string;
  status: QrOrderRequestStatus;
  processedOrderId?: string;
  processedByUid?: string;
  rejectReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DailyReport {
  dateKey: string;
  totalSales: number;
  totalTips: number;
  orderCount: number;
  cancelledCount: number;
  cashTotal: number;
  cardTotal: number;
  transferTotal: number;
  openingCash: number;
  countedCash: number;
  cashDifference: number;
  generatedByUid: string;
  generatedByName: string;
  updatedAtMs: number;
}

export type AuditAction =
  | 'ORDER_CREATED'
  | 'ORDER_UPDATED'
  | 'ORDER_STATUS_CHANGED'
  | 'ORDER_PAID'
  | 'ORDER_CANCELLED'
  | 'ROLE_UPDATED'
  | 'MENU_UPDATED'
  | 'CASH_REGISTER_OPENED'
  | 'CASH_REGISTER_CLOSED'
  | 'REPORT_SAVED'
  | 'QR_SESSION_UPDATED'
  | 'QR_ORDER_ACCEPTED';

export interface AuditLog {
  id: string;
  action: AuditAction;
  actorUid: string;
  actorRole: ActiveWorkspaceRole;
  targetId: string;
  summary: string;
  createdAtMs: number;
}

export interface CashierPaymentRecord {
  id: string;
  folio: string;
  ticketNumber?: number;
  serviceType: ServiceType;
  orderDateKey: string;
  paidDateKey: string;
  paidAtMs: number;
  paymentMethod: Exclude<PaymentMethod, 'none'>;
  subtotal: number;
  tip: number;
  total: number;
  amountReceived: number;
  changeGiven: number;
  waiterName: string;
  cashierUid: string;
  cashierName: string;
  itemsSummary: string;
  orderSource: 'pos' | 'qr';
}
