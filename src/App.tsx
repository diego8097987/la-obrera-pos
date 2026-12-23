import React, { Suspense } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { parseOrderTrackingUrlParams, parseQrUrlParams } from './utils/qrOrdering';

const QrCustomerPortal = React.lazy(() =>
  import('./components/QrCustomerPortal').then((m) => ({ default: m.QrCustomerPortal }))
);
const OrderTrackingPortal = React.lazy(() =>
  import('./components/OrderTrackingPortal').then((m) => ({ default: m.OrderTrackingPortal }))
);
const StaffPosApp = React.lazy(() =>
  import('./components/StaffPosApp').then((m) => ({ default: m.StaffPosApp }))
);

const LoadingShell: React.FC<{ label: string }> = ({ label }) => (
  <div className="min-h-screen bg-[#0e0c0b] text-[#f5efe6] flex items-center justify-center p-6">
    <p className="text-sm text-stone-400">{label}</p>
  </div>
);

export default function App() {
  const search = typeof window !== 'undefined' ? window.location.search : '';
  const qrParams = parseQrUrlParams(search);
  const trackingParams = parseOrderTrackingUrlParams(search);

  if (qrParams) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<LoadingShell label="Cargando menú digital de LA OBRERA..." />}>
          <QrCustomerPortal
            tableId={qrParams.tableId}
            initialToken={qrParams.token}
            initialServiceType={qrParams.serviceType}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }

  if (trackingParams) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<LoadingShell label="Cargando estado de tu pedido..." />}>
          <OrderTrackingPortal
            orderId={trackingParams.orderId}
            trackingToken={trackingParams.trackingToken}
            fallbackTableId={trackingParams.tableId}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <Suspense fallback={<LoadingShell label="Iniciando LA OBRERA POS..." />}>
        <StaffPosApp />
      </Suspense>
    </ErrorBoundary>
  );
}
