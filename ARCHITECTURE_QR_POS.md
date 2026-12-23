# Arquitectura Firebase POS + Pedidos Web por QR + KDS en Tiempo Real — LA OBRERA

## 1. Visión General y Principio Zero-Trust
El sistema opera bajo arquitectura **Zero-Trust** (ningún cliente móvil puede elegir precios, suplantar mesas ni saltarse límites anti-abuso) y **optimización agresiva de lecturas Firestore**:

- **Portal Móvil QR Ligero (`/?mesa=mesa-X&token=...`)**: Carga sin iniciar sesión de personal y sin descargar módulos pesados de PDF o Administración. Lee **1 solo documento** (`/public_menu/catalog`) en lugar de escanear toda la colección de platillos (ahorro del **97.5%** de lecturas por escaneo QR) y mantiene **1 listener de documento único** (`/table_qr_status/{tableId}`) para mostrar el progreso real en cocina.
- **Doble Defensa (Firestore Rules + Cloud Functions v2)**:
  - **En vivo hoy (Plan Spark / Starter)**: `firestore.rules` valida en servidor (sin exponer jamás el PIN ni el token a lecturas públicas) que `/table_sessions/{tableId}` esté activa, no haya expirado (`expiresAtMs > request.time.toMillis()`), coincidan `sessionToken` y `pin` de 4 dígitos, no exceda `maxOrdersPerSession`, no exceda `maxItemsPerOrder` y respete `cooldownSeconds`. El Mesero o Administrador (o el modo auto-envío) valida y promueve la solicitud a `/orders/{orderId}` recalculando todos los precios desde el catálogo oficial.
  - **En producción con Plan Blaze (`/functions/src/index.ts`)**: Las Cloud Functions v2 (`createOrRotateTableSession`, `submitQrOrder`, `onQrOrderRequestCreated`, `onOrderWriteSyncTableStatus`, `processOrderPaymentFn`, `cleanupExpiredTableSessions`) ejecutan toda la validación, precios autoritativos, transacciones atómicas, cobros y cierre automático de sesiones en el backend de Google Cloud.

## 2. Modelo de Datos en Firestore (`firebase-blueprint.json`)
| Colección / Documento | Lectura | Escritura | Propósito |
| --- | --- | --- | --- |
| `/staff/{uid}` + `/staff/{uid}/private/contact` | Propio usuario / Admin (`limit <= 100`) | Self-pending o Admin | Cuentas independientes (`mesero`, `cocina`, `cajero`, `admin`) con PII de correo aislado. |
| `/menu_items/{itemId}` | Personal activo (`limit <= 200`) | Solo Admin | Catálogo operativo y disponibilidad (86). |
| `/public_menu/catalog` | Público (`allow get`, `list: false`) | Solo Admin | **Caché materializado en 1 documento** para escaneos QR móviles ultrarrápidos. |
| `/table_sessions/{tableId}` | **Solo personal activo** (`limit <= 30`) | Mesero / Admin / Functions | **Privado**: almacena `sessionToken` (24 chars), `pin` (4 dígitos), `ordersCount`, `maxOrdersPerSession`, `maxItemsPerOrder`, `cooldownSeconds`, `lastOrderAtMs`, `expiresAtMs`. |
| `/table_qr_status/{tableId}` | Público (`allow get`, `list: false`) | Personal activo / Functions | **Público sin secretos**: folio, estado KDS (`pending` → `preparing` → `ready` → `served` → `paid`) y subtotal para seguimiento en vivo del comensal. |
| `/qr_order_requests/{requestId}` | Personal activo (`limit <= 50`) | Creación pública **solo si pasa token + PIN + anti-abuso** | Cola Zero-Trust sin precios del cliente (`dishId`, `qty`, `notes`, `isShared`). |
| `/orders/{orderId}` + `/private/customer` | Personal activo (`limit <= 200`; PII bloqueado a Cocina) | Máquina de estados por rol estricto | Comandas en tiempo real para KDS, Mesero, Cajero y Reportes con división de cuenta por comensal y "Al Centro". |
| `/cash_register/current` | Personal activo (`get` único) | **Solo Admin** | Apertura/cierre de caja; bloquea cobros en Cajero si `isOpen != true`. |
| `/daily_reports/{YYYY-MM-DD}` | Solo Admin (`limit <= 60`) | Solo Admin | Cortes diarios y arqueo de efectivo. |
| `/audit_logs/{logId}` | Solo Admin (`limit <= 100`) | Append-only inmutable | Trazabilidad forense de pedidos, QR, pagos, roles y caja. |

## 3. Flujo Anti-Abuso y Prevención de Pedidos Falsos
1. **Token Dinámico por Mesa**: Al activar o cerrar una mesa se genera un token aleatorio de 24 caracteres (`>= 140 bits` de entropía). Un QR fotografiado anteriormente queda revocado al instante.
2. **PIN Rotativo de 4 Dígitos**: El mesero entrega el PIN presencialmente en la mesa; un tercero remoto con la URL del QR no puede enviar pedidos sin el PIN vigente.
3. **Límites por Sesión**: Tope de rondas (`maxOrdersPerSession`), tope de platillos por pedido (`maxItemsPerOrder`), enfriamiento entre rondas (`cooldownSeconds`) y caducidad automática (`expiresAtMs` + limpieza programada cada 30 min).
4. **Cero Confianza en Precios del Cliente**: El cliente móvil jamás envía precios; `resolveAuthoritativeQrItems` / Cloud Functions toman precios y disponibilidad (86) exclusivamente del catálogo del servidor.

## 4. Despliegue de Cloud Functions v2 (Plan Blaze)
```bash
cd functions
npm install
npm run build
cd ..
firebase deploy --only firestore:rules,functions
```
