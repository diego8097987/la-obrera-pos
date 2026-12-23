import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { flushFirestorePendingWrites } from '../firebase';
import type { DesktopUpdaterState } from '../types/desktop';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function useDesktopUpdater(): {
  isDesktop: boolean;
  state: DesktopUpdaterState | null;
  installing: boolean;
  checkForUpdates: () => Promise<void>;
  installUpdate: () => Promise<void>;
} {
  const bridge = typeof window !== 'undefined' ? window.obreraDesktop : undefined;
  const isDesktop = Boolean(bridge?.isDesktop);
  const [state, setState] = useState<DesktopUpdaterState | null>(null);
  const [installing, setInstalling] = useState<boolean>(false);

  useEffect(() => {
    if (!bridge) return;
    let active = true;

    void bridge.updater
      .getState()
      .then((initial) => {
        if (active && initial) setState(initial);
      })
      .catch(() => undefined);

    const unsubscribe = bridge.updater.onStatus((nextState) => {
      if (active) setState(nextState);
    });

    // Automatically re-check when internet connection returns
    const handleOnline = () => {
      void bridge.updater.checkForUpdates({ silent: true }).catch(() => undefined);
    };
    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener('online', handleOnline);
    };
  }, [bridge]);

  const checkForUpdates = async () => {
    if (!bridge) return;
    const res = await bridge.updater.checkForUpdates({ silent: false });
    if (res) setState(res);
  };

  const installUpdate = async () => {
    if (!bridge || installing) return;
    setInstalling(true);
    try {
      // Flush any in-flight Firestore orders/payments before restarting to apply the update
      await flushFirestorePendingWrites(3500);
      await bridge.updater.installUpdate();
    } finally {
      // If install triggers app quit, process exits; reset only if install returned an error
      window.setTimeout(() => setInstalling(false), 4000);
    }
  };

  return {
    isDesktop,
    state,
    installing,
    checkForUpdates,
    installUpdate,
  };
}

interface UpdateModalProps {
  state: DesktopUpdaterState;
  installing: boolean;
  onClose: () => void;
  onCheck: () => Promise<void>;
  onInstall: () => Promise<void>;
}

const UpdateCenterModal: React.FC<UpdateModalProps> = ({
  state,
  installing,
  onClose,
  onCheck,
  onInstall,
}) => {
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !installing) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose, installing]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-center-title"
    >
      <div className="bg-[#181412] border border-stone-800 rounded-xl max-w-lg w-full overflow-hidden shadow-2xl">
        <div className="px-5 py-4 border-b border-stone-800 flex items-center justify-between gap-4">
          <div>
            <h2
              id="update-center-title"
              className="font-heading text-xl uppercase tracking-wide text-white flex items-center gap-2"
            >
              <Sparkles className="w-5 h-5 text-amber-400 shrink-0" />
              <span>Actualizaciones Automáticas · LA OBRERA POS</span>
            </h2>
            <p className="text-xs text-stone-400">
              Versión instalada:{' '}
              <strong className="text-stone-200">v{state.currentVersion}</strong>
              {state.mode === 'portable' ? ' (Portable)' : ' (Instalada)'} · Canal automático
              preconfigurado
            </p>
          </div>
          <button
            type="button"
            disabled={installing}
            onClick={onClose}
            aria-label="Cerrar centro de actualizaciones"
            className="w-9 h-9 rounded-lg border border-stone-700 hover:bg-stone-800 disabled:opacity-50 text-stone-300 flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Status Box */}
          <div className="p-4 rounded-lg bg-[#120f0d] border border-stone-800 space-y-3">
            {state.status === 'checking' && (
              <div className="flex items-center gap-2.5 text-sm text-stone-200">
                <RefreshCw className="w-4 h-4 text-amber-400 animate-spin shrink-0" />
                <span>Buscando nuevas actualizaciones automáticamente...</span>
              </div>
            )}

            {(state.status === 'available' || state.status === 'downloading') && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-stone-200 font-semibold inline-flex items-center gap-1.5">
                    <Download className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span>
                      Descargando actualización v{state.availableVersion || ''} automáticamente...
                    </span>
                  </span>
                  <span className="font-mono-tabular text-amber-400 font-bold">
                    {(state.progress?.percent ?? 0).toFixed(1)}%
                  </span>
                </div>
                <div className="h-2.5 rounded-full bg-stone-900 overflow-hidden">
                  <div
                    className="h-full bg-orange-600 transition-all duration-200"
                    style={{ width: `${Math.min(100, state.progress?.percent ?? 0)}%` }}
                  />
                </div>
                {state.progress && state.progress.total > 0 && (
                  <p className="text-[11px] text-stone-400 font-mono-tabular flex justify-between">
                    <span>
                      {formatBytes(state.progress.transferred)} / {formatBytes(state.progress.total)}
                    </span>
                    <span>{formatBytes(state.progress.bytesPerSecond)}/s</span>
                  </p>
                )}
                <p className="text-[11px] text-stone-400">
                  Puedes seguir tomando pedidos, cocinando y cobrando mientras termina la descarga en segundo plano.
                </p>
              </div>
            )}

            {state.status === 'downloaded' && (
              <div className="space-y-3">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-semibold text-emerald-200">
                      ¡Actualización v{state.availableVersion} descargada y verificada!
                    </p>
                    <p className="text-xs text-stone-400 mt-0.5">
                      Al reiniciar se instalará automáticamente sin desinstalar nada. También se aplicará sola la próxima vez que cierres el sistema.
                    </p>
                    {state.releaseNotes && (
                      <p className="text-xs text-stone-300 mt-2 p-2 rounded bg-[#181412] border border-stone-800">
                        {state.releaseNotes}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={installing}
                  onClick={() => void onInstall()}
                  className="w-full py-2.5 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer transition"
                >
                  <RotateCw className={`w-4 h-4 shrink-0 ${installing ? 'animate-spin' : ''}`} />
                  <span>
                    {installing
                      ? 'Respaldando pedidos y aplicando actualización...'
                      : 'Aplicar actualización y reiniciar ahora'}
                  </span>
                </button>
              </div>
            )}

            {state.status === 'not-available' && (
              <div className="flex items-center gap-2.5 text-xs text-emerald-300">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>
                  Tu equipo ya tiene la última versión disponible (v{state.currentVersion}).
                </span>
              </div>
            )}

            {state.status === 'idle' && (
              <div className="text-xs text-stone-300">
                {state.errorMessage ? (
                  <p className="text-amber-300">{state.errorMessage}</p>
                ) : (
                  <p>
                    El sistema revisa automáticamente cada 5 minutos si hay una nueva versión y la descarga en segundo plano sin pedir ningún enlace.
                  </p>
                )}
              </div>
            )}

            {state.status === 'error' && (
              <div className="flex items-start gap-2 text-xs text-red-200">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{state.errorMessage || 'No se pudo comprobar actualizaciones.'}</span>
              </div>
            )}

            {state.status !== 'checking' &&
              state.status !== 'downloading' &&
              state.status !== 'available' &&
              state.status !== 'downloaded' && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => void onCheck()}
                    className="px-3.5 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 text-stone-100 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
                    <span>Buscar actualizaciones ahora</span>
                  </button>
                </div>
              )}
          </div>

          {/* Data Preservation Guarantee */}
          <div className="p-3.5 rounded-lg bg-emerald-950/30 border border-emerald-800/50 text-xs text-emerald-200 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-semibold text-emerald-100">
                Protección Total de Datos y Pedidos en Cocina
              </p>
              <p className="text-emerald-200/85 leading-relaxed">
                Todos los pedidos en cocina, borradores de mesero, pagos del cajero, sesiones QR, menú y configuraciones se sincronizan en Firebase y respaldo local seguro antes de reiniciar. Nada se borra al actualizar.
              </p>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              disabled={installing}
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 disabled:opacity-50 text-stone-200 text-xs font-semibold cursor-pointer"
            >
              Cerrar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const DesktopUpdateControls: React.FC<{ variant?: 'header' | 'login' }> = ({
  variant = 'header',
}) => {
  const { isDesktop, state, installing, checkForUpdates, installUpdate } = useDesktopUpdater();
  const [modalOpen, setModalOpen] = useState(false);

  if (!isDesktop || !state) return null;

  const hasActionableUpdate =
    state.status === 'available' ||
    state.status === 'downloading' ||
    state.status === 'downloaded';

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        title="Estado de actualizaciones automáticas"
        className={`relative px-2.5 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition ${
          state.status === 'downloaded'
            ? 'bg-emerald-950/70 border-emerald-600 text-emerald-200 hover:bg-emerald-900/70'
            : hasActionableUpdate
              ? 'bg-orange-600/20 border-orange-500 text-amber-200 hover:bg-orange-600/30'
              : variant === 'login'
                ? 'bg-[#120f0d] border-stone-800 text-stone-400 hover:text-white hover:border-stone-600'
                : 'bg-stone-900 border-stone-800 text-stone-300 hover:text-white hover:border-stone-600'
        }`}
      >
        {state.status === 'downloading' || state.status === 'available' || state.status === 'checking' ? (
          <RefreshCw className="w-3.5 h-3.5 text-amber-400 animate-spin shrink-0" />
        ) : state.status === 'downloaded' ? (
          <RotateCw className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        ) : (
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        )}
        <span>
          {state.status === 'downloaded'
            ? `Aplicar v${state.availableVersion}`
            : state.status === 'downloading' || state.status === 'available'
              ? `Actualizando ${Math.round(state.progress?.percent ?? 0)}%`
              : `v${state.currentVersion} · Auto`}
        </span>
      </button>

      {modalOpen && (
        <UpdateCenterModal
          state={state}
          installing={installing}
          onClose={() => setModalOpen(false)}
          onCheck={checkForUpdates}
          onInstall={installUpdate}
        />
      )}
    </>
  );
};

export const DesktopUpdateBanner: React.FC = () => {
  const { isDesktop, state, installing, installUpdate } = useDesktopUpdater();

  if (!isDesktop || !state) return null;

  if (
    state.status !== 'available' &&
    state.status !== 'downloading' &&
    state.status !== 'downloaded'
  ) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className={`border-b px-4 py-2.5 ${
        state.status === 'downloaded'
          ? 'bg-gradient-to-r from-emerald-950/95 via-[#131a15] to-emerald-950/90 border-emerald-600/60'
          : 'bg-gradient-to-r from-orange-950/95 via-[#1c130e] to-amber-950/90 border-orange-600/60'
      }`}
    >
      <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          {state.status === 'downloaded' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <RefreshCw className="w-4 h-4 text-amber-400 animate-spin shrink-0" />
          )}

          {(state.status === 'available' || state.status === 'downloading') && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-stone-100">
                Descargando actualización automática{' '}
                <strong className="text-amber-300">v{state.availableVersion}</strong>...{' '}
                <strong className="font-mono-tabular text-amber-300">
                  {(state.progress?.percent ?? 0).toFixed(0)}%
                </strong>{' '}
                <span className="text-stone-400 hidden md:inline">
                  (puedes seguir trabajando sin perder pedidos)
                </span>
              </span>
              <div className="w-28 h-2 rounded-full bg-stone-900 overflow-hidden hidden sm:block">
                <div
                  className="h-full bg-orange-500 transition-all duration-200"
                  style={{ width: `${Math.min(100, state.progress?.percent ?? 0)}%` }}
                />
              </div>
            </div>
          )}

          {state.status === 'downloaded' && (
            <p className="text-emerald-200">
              Actualización <strong>v{state.availableVersion}</strong> lista (descargada automáticamente). Tus pedidos en cocina y datos están 100% protegidos.
            </p>
          )}
        </div>

        {state.status === 'downloaded' && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={installing}
              onClick={() => void installUpdate()}
              className="px-3.5 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <RotateCw className={`w-3.5 h-3.5 ${installing ? 'animate-spin' : ''}`} />
              <span>
                {installing ? 'Respaldando y reiniciando...' : 'Aplicar actualización ahora'}
              </span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
