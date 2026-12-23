import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wifi,
  XCircle,
  Zap,
} from 'lucide-react';
import QRCode from 'qrcode';
import { usePos } from '../context/PosContext';
import { OFFICIAL_HOSTING_ORIGIN } from '../firebasePublic';
import type { TableId, TableSession } from '../types/pos';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  readPersistentItem,
  removePersistentItem,
  STORAGE_HYDRATED_EVENT,
  writePersistentItem,
} from '../utils/persistentStorage';
import {
  buildQrCardFilename,
  downloadQrTableCardImage,
  isValidTablePin,
  readStoredCardWifi,
  renderQrTableCardDataUrl,
  saveStoredCardWifi,
} from '../utils/qrCardGenerator';
import {
  buildTableQrUrl,
  DEFAULT_QR_SESSION_LIMITS,
  getNextDefaultTableNumber,
  isPermanentQrSession,
  MAX_RESTAURANT_TABLES,
  normalizeQrOrigin,
  serviceTypeFromTableId,
} from '../utils/qrOrdering';

export const QR_ORIGIN_STORAGE_KEY = 'la-obrera:qr-base-origin:v1';

export function readStoredQrOrigin(): string {
  return readPersistentItem(QR_ORIGIN_STORAGE_KEY) || '';
}

export const QrTablesPanel: React.FC = () => {
  const {
    currentStaff,
    menuItems,
    allTables,
    tableSessions,
    qrOrderRequests,
    autoAcceptQr,
    setAutoAcceptQr,
    addCustomTable,
    removeCustomTable,
    activateOrRotateTableSession,
    updateTableSessionPin,
    activateAllInactiveTableSessions,
    closeTableSession,
    processQueuedQrRequest,
    rejectQueuedQrRequest,
    syncPublicMenuCatalog,
    notify,
  } = usePos();

  const [selectedTableId, setSelectedTableId] = useState<TableId>('mesa-1');
  const [newTableNameInput, setNewTableNameInput] = useState<string>('');
  const [addTableError, setAddTableError] = useState<string | null>(null);
  const [customPinInput, setCustomPinInput] = useState<string>('');
  const [maxOrders, setMaxOrders] = useState<number>(DEFAULT_QR_SESSION_LIMITS.maxOrdersPerSession);
  const [maxItems, setMaxItems] = useState<number>(DEFAULT_QR_SESSION_LIMITS.maxItemsPerOrder);
  const [cooldownSec, setCooldownSec] = useState<number>(DEFAULT_QR_SESSION_LIMITS.cooldownSeconds);
  const [ttlHours, setTtlHours] = useState<number>(DEFAULT_QR_SESSION_LIMITS.ttlHours);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [cardPreviewUrl, setCardPreviewUrl] = useState<string>('');
  const [renderingCard, setRenderingCard] = useState<boolean>(false);
  const [lastSavedCardPath, setLastSavedCardPath] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedMode, setCopiedMode] = useState<'url' | 'full' | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [customOrigin, setCustomOrigin] = useState<string>(readStoredQrOrigin);
  const [originDraft, setOriginDraft] = useState<string>(readStoredQrOrigin);
  const [lanOrigins, setLanOrigins] = useState<string[]>([]);
  const [officialHostingStatus, setOfficialHostingStatus] = useState<
    'checking' | 'live' | 'not-deployed'
  >('checking');
  const storedWifi = useMemo(() => readStoredCardWifi(), []);
  const [cardWifiName, setCardWifiName] = useState<string>(storedWifi.wifiName);
  const [cardWifiPassword, setCardWifiPassword] = useState<string>(storedWifi.wifiPassword);

  const hasDesktopCardFolder = Boolean(
    typeof window !== 'undefined' && window.obreraDesktop?.files?.openQrCardsFolder
  );

  // Periodic tick so expired sessions update live without manual reload
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  // Re-sync stored QR origin and Wi-Fi credentials after Electron AppData hydration
  useEffect(() => {
    const onHydrated = () => {
      const nextOrigin = readStoredQrOrigin();
      if (nextOrigin) {
        setCustomOrigin(nextOrigin);
        setOriginDraft(nextOrigin);
      }
      const nextWifi = readStoredCardWifi();
      if (nextWifi.wifiName || nextWifi.wifiPassword) {
        setCardWifiName(nextWifi.wifiName);
        setCardWifiPassword(nextWifi.wifiPassword);
      }
    };
    window.addEventListener(STORAGE_HYDRATED_EVENT, onHydrated);
    return () => window.removeEventListener(STORAGE_HYDRATED_EVENT, onHydrated);
  }, []);

  // Keep selectedTableId valid if a custom table was removed
  useEffect(() => {
    if (!allTables.some((t) => t.tableId === selectedTableId)) {
      setSelectedTableId(allTables[0]?.tableId || 'mesa-1');
    }
  }, [allTables, selectedTableId]);

  // Detect LAN Wi-Fi origins when running in Electron desktop app so smartphones can scan QR on Wi-Fi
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

  // Verify whether OFFICIAL_HOSTING_ORIGIN (Firebase Hosting) is actually deployed so QRs never point to a 404 "Site Not Found"
  useEffect(() => {
    if (!OFFICIAL_HOSTING_ORIGIN) {
      setOfficialHostingStatus('not-deployed');
      return;
    }
    let active = true;
    setOfficialHostingStatus('checking');
    void fetch(OFFICIAL_HOSTING_ORIGIN, { method: 'GET', cache: 'no-store' })
      .then((res) => {
        if (!active) return;
        setOfficialHostingStatus(res.ok ? 'live' : 'not-deployed');
      })
      .catch(() => {
        if (!active) return;
        setOfficialHostingStatus('not-deployed');
      });
    return () => {
      active = false;
    };
  }, []);

  const menuById = useMemo(
    () => new Map(menuItems.map((m) => [m.id, m])),
    [menuItems]
  );

  const sessionMap = useMemo(
    () => new Map(tableSessions.map((s) => [s.tableId, s])),
    [tableSessions]
  );

  const selectedTable = useMemo(
    () => allTables.find((t) => t.tableId === selectedTableId) || allTables[0] || null,
    [allTables, selectedTableId]
  );
  const selectedSession = sessionMap.get(selectedTableId) || null;
  const selectedServiceType =
    selectedTable?.serviceType || serviceTypeFromTableId(selectedTableId, allTables) || 'Mesa 1';

  const nextDefaultTableNumber = useMemo(
    () => getNextDefaultTableNumber(allTables),
    [allTables]
  );

  // Sync policy inputs when switching between tables
  useEffect(() => {
    if (selectedSession && selectedSession.active && selectedSession.expiresAtMs > Date.now()) {
      setMaxOrders(selectedSession.maxOrdersPerSession);
      setMaxItems(selectedSession.maxItemsPerOrder);
      setCooldownSec(selectedSession.cooldownSeconds);
    }
    setCopiedMode(null);
  }, [selectedTableId, selectedSession?.sessionToken]);

  const queuedRequests = useMemo(
    () => qrOrderRequests.filter((r) => r.status === 'queued'),
    [qrOrderRequests]
  );

  const activeTablesCount = useMemo(
    () =>
      allTables.filter((t) => {
        const s = sessionMap.get(t.tableId);
        return Boolean(s && s.active && s.expiresAtMs > nowMs);
      }).length,
    [allTables, sessionMap, nowMs]
  );

  const defaultOrigin = useMemo(() => {
    if (OFFICIAL_HOSTING_ORIGIN && officialHostingStatus !== 'not-deployed') {
      return OFFICIAL_HOSTING_ORIGIN;
    }
    const browserOrigin =
      typeof window !== 'undefined' ? window.location.origin : 'https://laobrera.pos';
    if (
      lanOrigins.length > 0 &&
      /^https?:\/\/(localhost|127\.|169\.254\.)/i.test(browserOrigin)
    ) {
      return lanOrigins[0];
    }
    return browserOrigin;
  }, [lanOrigins, officialHostingStatus]);
  const effectiveOrigin = useMemo(() => {
    const trimmedCustom = customOrigin.trim();
    const isPrivateOrLocal =
      /^https?:\/\/(localhost|127\.|169\.254\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
        trimmedCustom
      );
    if (OFFICIAL_HOSTING_ORIGIN && officialHostingStatus === 'live' && (!trimmedCustom || isPrivateOrLocal)) {
      return OFFICIAL_HOSTING_ORIGIN;
    }
    if (
      lanOrigins.length > 0 &&
      trimmedCustom &&
      /^https?:\/\/(localhost|127\.|169\.254\.)/i.test(trimmedCustom)
    ) {
      return lanOrigins[0];
    }
    // Never generate QR codes pointing to Firebase Hosting while it returns 404 "Site Not Found"
    if (
      OFFICIAL_HOSTING_ORIGIN &&
      trimmedCustom.replace(/\/+$/, '') === OFFICIAL_HOSTING_ORIGIN &&
      officialHostingStatus === 'not-deployed'
    ) {
      return defaultOrigin;
    }
    return normalizeQrOrigin(customOrigin, defaultOrigin);
  }, [customOrigin, defaultOrigin, lanOrigins, officialHostingStatus]);

  const qrUrl = useMemo(() => {
    if (!selectedSession || !selectedSession.active || selectedSession.expiresAtMs <= nowMs) {
      return '';
    }
    return buildTableQrUrl(
      effectiveOrigin,
      selectedSession.tableId,
      selectedSession.sessionToken,
      selectedServiceType
    );
  }, [selectedSession, effectiveOrigin, selectedServiceType, nowMs]);

  // Generate scannable QR image + full branded LA OBRERA Table Card PNG preview locally
  useEffect(() => {
    let active = true;
    if (!qrUrl || !selectedSession) {
      setQrDataUrl('');
      setCardPreviewUrl('');
      setRenderingCard(false);
      return;
    }
    setRenderingCard(true);
    QRCode.toDataURL(qrUrl, {
      width: 240,
      margin: 4,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((dataUrl) => {
        if (active) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });

    renderQrTableCardDataUrl({
      serviceType: selectedServiceType,
      qrUrl,
      pin: selectedSession.pin,
      wifiName: cardWifiName,
      wifiPassword: cardWifiPassword,
    })
      .then((cardUrl) => {
        if (active) {
          setCardPreviewUrl(cardUrl);
          setRenderingCard(false);
        }
      })
      .catch(() => {
        if (active) {
          setCardPreviewUrl('');
          setRenderingCard(false);
        }
      });

    return () => {
      active = false;
    };
  }, [qrUrl, selectedSession?.pin, selectedServiceType, cardWifiName, cardWifiPassword]);

  const downloadCardForSession = useCallback(
    async (session: TableSession, labelOverride?: string) => {
      const label =
        labelOverride || serviceTypeFromTableId(session.tableId, allTables) || session.serviceType;
      const targetUrl = buildTableQrUrl(
        effectiveOrigin,
        session.tableId,
        session.sessionToken,
        label
      );
      const res = await downloadQrTableCardImage({
        serviceType: label,
        qrUrl: targetUrl,
        pin: session.pin,
        wifiName: cardWifiName,
        wifiPassword: cardWifiPassword,
      });
      if (res.ok && (res.savedPath || res.folderPath)) {
        setLastSavedCardPath(res.savedPath || res.folderPath || null);
      }
      return res;
    },
    [allTables, effectiveOrigin, cardWifiName, cardWifiPassword]
  );

  const handleOpenCardsFolder = async () => {
    const bridge = typeof window !== 'undefined' ? window.obreraDesktop : undefined;
    if (!bridge?.files?.openQrCardsFolder) return;
    const res = await bridge.files.openQrCardsFolder();
    if (!res.ok) {
      notify('No se pudo abrir la carpeta de tarjetas QR.', 'error');
    }
  };

  const handleSaveWifiCredentials = (nextName: string, nextPass: string) => {
    setCardWifiName(nextName);
    setCardWifiPassword(nextPass);
    saveStoredCardWifi(nextName, nextPass);
  };

  const saveQrBaseOrigin = (nextRaw: string) => {
    const trimmed = nextRaw.trim();
    if (
      OFFICIAL_HOSTING_ORIGIN &&
      trimmed.replace(/\/+$/, '') === OFFICIAL_HOSTING_ORIGIN &&
      officialHostingStatus === 'not-deployed'
    ) {
      notify(
        `${OFFICIAL_HOSTING_ORIGIN} aún no está publicado en Firebase Hosting (Site Not Found). Se usará tu Wi-Fi Local (${defaultOrigin}) hasta que ejecutes publicar-menu-https.bat.`,
        'info'
      );
      setOriginDraft('');
      setCustomOrigin('');
      removePersistentItem(QR_ORIGIN_STORAGE_KEY);
      return;
    }
    setOriginDraft(trimmed);
    setCustomOrigin(trimmed);
    if (trimmed) {
      writePersistentItem(QR_ORIGIN_STORAGE_KEY, trimmed);
    } else {
      removePersistentItem(QR_ORIGIN_STORAGE_KEY);
    }
    notify(
      trimmed
        ? `Dirección base QR actualizada a ${normalizeQrOrigin(trimmed, defaultOrigin)}.`
        : 'Dirección base QR restablecida al origen actual.',
      'success'
    );
  };

  const handleAddNewTable = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddTableError(null);
    setBusyKey('add-table');
    try {
      const { table, session } = await addCustomTable({
        name: newTableNameInput.trim() || undefined,
        maxOrdersPerSession: maxOrders,
        maxItemsPerOrder: maxItems,
        cooldownSeconds: cooldownSec,
        ttlHours,
      });
      setNewTableNameInput('');
      setSelectedTableId(table.tableId);
      setNowMs(Date.now());

      const cardRes = await downloadCardForSession(session, table.serviceType);
      if (cardRes.ok) {
        notify(
          `${table.serviceType} creada (NIP ${session.pin}) · Tarjeta PNG descargada: ${cardRes.filename}`,
          'success'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo agregar la nueva mesa.';
      setAddTableError(msg);
      notify(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveCustomTable = async (tableId: TableId) => {
    setBusyKey(`remove-${tableId}`);
    try {
      await removeCustomTable(tableId);
    } finally {
      setBusyKey(null);
    }
  };

  const handleActivateTable = async () => {
    setBusyKey(`activate-${selectedTableId}`);
    try {
      const session = await activateOrRotateTableSession({
        tableId: selectedTableId,
        maxOrdersPerSession: maxOrders,
        maxItemsPerOrder: maxItems,
        cooldownSeconds: cooldownSec,
        ttlHours,
      });
      setNowMs(Date.now());
      const cardRes = await downloadCardForSession(session, selectedServiceType);
      if (cardRes.ok) {
        notify(
          `Tarjeta QR descargada automáticamente: ${cardRes.filename} (NIP ${session.pin}).`,
          'success'
        );
      } else {
        notify(cardRes.error || 'QR activado, pero no se pudo descargar la tarjeta PNG.', 'error');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'No se pudo activar la sesión QR.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleChangePinAndDownload = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmedPin = customPinInput.trim();
    if (trimmedPin && !isValidTablePin(trimmedPin)) {
      notify('El NIP personalizado debe tener exactamente 4 dígitos numéricos.', 'error');
      return;
    }
    setBusyKey(`pin-${selectedTableId}`);
    try {
      const updatedSession = await updateTableSessionPin(
        selectedTableId,
        trimmedPin || undefined
      );
      setCustomPinInput('');
      setNowMs(Date.now());
      const cardRes = await downloadCardForSession(updatedSession, selectedServiceType);
      if (cardRes.ok) {
        notify(
          `NIP de ${selectedServiceType} actualizado a ${updatedSession.pin}. Nueva tarjeta descargada: ${cardRes.filename}`,
          'success'
        );
      } else {
        notify(
          cardRes.error ||
            `NIP actualizado a ${updatedSession.pin}, pero no se pudo descargar la imagen.`,
          'error'
        );
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'No se pudo cambiar el NIP de la mesa.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDownloadSelectedCard = async () => {
    if (!selectedSession || !qrUrl) return;
    setBusyKey(`download-${selectedTableId}`);
    try {
      const cardRes = await downloadCardForSession(selectedSession, selectedServiceType);
      if (cardRes.ok) {
        notify(`Tarjeta PNG guardada: ${cardRes.filename}`, 'success');
      } else {
        notify(cardRes.error || 'No se pudo descargar la tarjeta PNG.', 'error');
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleDownloadAllActiveCards = async () => {
    const liveSessions = allTables
      .map((table) => {
        const s = sessionMap.get(table.tableId);
        return s && s.active && s.expiresAtMs > nowMs ? { table, session: s } : null;
      })
      .filter((entry): entry is { table: (typeof allTables)[number]; session: TableSession } =>
        Boolean(entry)
      );

    if (liveSessions.length === 0) {
      notify('No hay mesas QR activas para descargar tarjetas.', 'info');
      return;
    }

    setBusyKey('download-all');
    try {
      let downloaded = 0;
      const isBrowserOnly = !hasDesktopCardFolder;
      for (const { table, session } of liveSessions) {
        const res = await downloadCardForSession(session, table.serviceType);
        if (res.ok) downloaded += 1;
        if (isBrowserOnly) {
          await new Promise((resolve) => window.setTimeout(resolve, 140));
        }
      }
      notify(
        `Se descargaron ${downloaded} tarjeta(s) QR en PNG${
          hasDesktopCardFolder ? ' en Descargas\\Tarjetas QR LA OBRERA' : ''
        }.`,
        'success'
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleActivateAllTables = async () => {
    setBusyKey('activate-all');
    try {
      const activatedSessions = await activateAllInactiveTableSessions({
        maxOrdersPerSession: maxOrders,
        maxItemsPerOrder: maxItems,
        cooldownSeconds: cooldownSec,
        ttlHours,
      });
      setNowMs(Date.now());
      if (activatedSessions.length > 0) {
        let downloaded = 0;
        const isBrowserOnly = !hasDesktopCardFolder;
        for (const session of activatedSessions) {
          const res = await downloadCardForSession(session, session.serviceType);
          if (res.ok) downloaded += 1;
          if (isBrowserOnly) {
            await new Promise((resolve) => window.setTimeout(resolve, 140));
          }
        }
        notify(
          `QR activado en ${activatedSessions.length} mesa(s) y ${downloaded} tarjeta(s) PNG descargada(s) automáticamente.`,
          'success'
        );
      }
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'No se pudieron activar todas las mesas QR.',
        'error'
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleCloseTable = async () => {
    setBusyKey(`close-${selectedTableId}`);
    try {
      await closeTableSession(selectedTableId);
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyUrl = async () => {
    if (!qrUrl) return;
    const copied = await copyTextToClipboard(qrUrl);
    if (copied) {
      setCopiedMode('url');
      notify(`Enlace QR de ${selectedServiceType} copiado al portapapeles.`, 'success');
      window.setTimeout(() => {
        setCopiedMode((prev) => (prev === 'url' ? null : prev));
      }, 2400);
    } else {
      notify('Selecciona el enlace manualmente y presiona Ctrl+C para copiar.', 'error');
    }
  };

  const handleCopyUrlWithPin = async () => {
    if (!qrUrl || !selectedSession) return;
    const message = `LA OBRERA · ${selectedServiceType}\nMenú QR: ${qrUrl}\nPIN de mesa: ${selectedSession.pin}`;
    const copied = await copyTextToClipboard(message);
    if (copied) {
      setCopiedMode('full');
      notify(`Enlace QR y PIN de ${selectedServiceType} copiados al portapapeles.`, 'success');
      window.setTimeout(() => {
        setCopiedMode((prev) => (prev === 'full' ? null : prev));
      }, 2400);
    } else {
      notify('No se pudo copiar al portapapeles.', 'error');
    }
  };

  const handleSyncCatalog = async () => {
    setBusyKey('sync-catalog');
    try {
      await syncPublicMenuCatalog();
    } finally {
      setBusyKey(null);
    }
  };

  const isSessionLive = Boolean(
    selectedSession && selectedSession.active && selectedSession.expiresAtMs > nowMs
  );

  return (
    <div className="space-y-6">
      {/* Top Controls & Anti-Abuse Summary */}
      <section className="bg-[#161210] border border-stone-800 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="font-heading text-xl uppercase tracking-wide text-white flex items-center gap-2">
            <QrCode className="w-5 h-5 text-amber-400 shrink-0" />
            <span>
              Pedidos Web por QR · {allTables.length} Mesas ({activeTablesCount}/{allTables.length} activas)
            </span>
          </h2>
          <p className="text-xs text-stone-400 mt-0.5">
            Cada mesa genera automáticamente su tarjeta QR en imagen PNG (con código QR, número de mesa y NIP). Al cambiar el NIP se vuelve a descargar la tarjeta actualizada.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-800 text-xs text-stone-200 cursor-pointer">
            <input
              type="checkbox"
              checked={autoAcceptQr}
              onChange={(e) => setAutoAcceptQr(e.target.checked)}
              className="accent-orange-600"
            />
            <span>Auto-enviar QR a Cocina (KDS)</span>
          </label>

          {activeTablesCount > 0 && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleDownloadAllActiveCards()}
              className="px-3.5 py-2 rounded-lg bg-emerald-950/70 hover:bg-emerald-900/70 disabled:opacity-60 border border-emerald-700/70 text-xs font-semibold text-emerald-200 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>
                {busyKey === 'download-all'
                  ? 'Descargando tarjetas...'
                  : `Descargar Tarjetas PNG (${activeTablesCount})`}
              </span>
            </button>
          )}

          {hasDesktopCardFolder && (
            <button
              type="button"
              onClick={() => void handleOpenCardsFolder()}
              className="px-3 py-2 rounded-lg bg-stone-900 hover:bg-stone-800 border border-stone-700 text-xs font-semibold text-stone-200 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Carpeta de Tarjetas</span>
            </button>
          )}

          {activeTablesCount < allTables.length && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleActivateAllTables()}
              className="px-3.5 py-2 rounded-lg bg-orange-600/20 hover:bg-orange-600/30 disabled:opacity-60 border border-orange-500/60 text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Zap className="w-3.5 h-3.5 shrink-0" />
              <span>
                {busyKey === 'activate-all'
                  ? 'Activando y descargando...'
                  : `Activar QR y Tarjetas (${allTables.length - activeTablesCount})`}
              </span>
            </button>
          )}

          {currentStaff?.role === 'admin' && (
            <button
              type="button"
              disabled={busyKey === 'sync-catalog'}
              onClick={() => void handleSyncCatalog()}
              className="px-3.5 py-2 rounded-lg bg-stone-800 hover:bg-stone-700 disabled:opacity-60 border border-stone-700 text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span>{busyKey === 'sync-catalog' ? 'Sincronizando...' : 'Publicar Menú QR (1 doc)'}</span>
            </button>
          )}
        </div>
      </section>

      {/* Queued Incoming QR Orders */}
      {queuedRequests.length > 0 && (
        <section
          aria-label="Pedidos QR entrantes por validar"
          className="bg-[#181412] border border-amber-500/60 rounded-xl p-5 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-heading text-lg uppercase tracking-wide text-amber-400">
              Pedidos QR Entrantes ({queuedRequests.length})
            </h3>
            <span className="text-xs text-stone-400">
              Validados con token + PIN · Precios recalculados desde catálogo oficial
            </span>
          </div>

          <div className="space-y-2.5">
            {queuedRequests.map((req) => (
              <div
                key={req.id}
                className="p-3.5 rounded-lg bg-[#110e0c] border border-stone-800 flex flex-col md:flex-row md:items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <p className="text-sm font-semibold text-white">
                    {serviceTypeFromTableId(req.tableId, allTables) || req.tableId} · Comensal:{' '}
                    <span className="text-amber-400">{req.dinerLabel}</span>
                  </p>
                  <p className="text-xs text-stone-400">
                    {req.items
                      .map((it) => {
                        const dishName = menuById.get(it.dishId)?.name || it.dishId;
                        return `${it.qty}x ${dishName}${it.isShared ? ' (Al Centro)' : ''}`;
                      })
                      .join(' · ')}
                  </p>
                  {req.orderNotes && (
                    <p className="text-[11px] text-stone-500">Nota: {req.orderNotes}</p>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={async () => {
                      setBusyKey(`accept-${req.id}`);
                      try {
                        await processQueuedQrRequest(req.id);
                      } catch (err) {
                        notify(err instanceof Error ? err.message : 'Error al procesar pedido QR.', 'error');
                      } finally {
                        setBusyKey(null);
                      }
                    }}
                    className="px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{busyKey === `accept-${req.id}` ? 'Enviando...' : 'Enviar a Cocina'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={async () => {
                      setBusyKey(`reject-${req.id}`);
                      try {
                        await rejectQueuedQrRequest(req.id);
                      } finally {
                        setBusyKey(null);
                      }
                    }}
                    className="px-3 py-2 rounded-lg bg-stone-900 hover:bg-red-950 text-stone-300 hover:text-red-300 border border-stone-800 text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>Rechazar</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Main Split: Dynamic Tables Grid + Add Table Form + Selected Table QR/PIN Console */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className="xl:col-span-5 bg-[#161210] border border-stone-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-heading text-base uppercase tracking-wide text-white">
              Mesas del Restaurante ({allTables.length})
            </h3>
            <span className="text-[11px] font-mono-tabular text-stone-400">
              {activeTablesCount}/{allTables.length} activas
            </span>
          </div>

          {/* Dynamic Add More Tables with Automatic Personalized QR */}
          <form
            onSubmit={(e) => void handleAddNewTable(e)}
            className="p-3 rounded-lg bg-[#110e0c] border border-orange-500/40 space-y-2"
          >
            <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5 shrink-0" />
              <span>Agregar Nueva Mesa (QR y PIN Automáticos)</span>
            </p>
            <div className="flex items-center gap-2">
              <label htmlFor="new-table-name-input" className="sr-only">
                Nombre de la nueva mesa
              </label>
              <input
                id="new-table-name-input"
                type="text"
                maxLength={36}
                value={newTableNameInput}
                onChange={(e) => {
                  setNewTableNameInput(e.target.value);
                  setAddTableError(null);
                }}
                placeholder={`Opcional: Mesa ${nextDefaultTableNumber}, Terraza 1, VIP...`}
                className="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-[#0a0807] border border-stone-700 text-xs text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={busyKey !== null || allTables.length >= MAX_RESTAURANT_TABLES}
                className="px-3 py-2 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>
                  {busyKey === 'add-table'
                    ? 'Creando...'
                    : newTableNameInput.trim()
                      ? 'Crear Mesa + QR'
                      : `Agregar Mesa ${nextDefaultTableNumber}`}
                </span>
              </button>
            </div>
            {addTableError && (
              <p role="alert" className="text-[11px] text-red-300">
                {addTableError}
              </p>
            )}
            <p className="text-[11px] text-stone-500">
              Al crearla se genera automáticamente su código QR personalizado, enlace copiable y PIN con las mismas funciones que las demás mesas.
            </p>
          </form>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 xl:grid-cols-3 gap-2 max-h-[420px] overflow-y-auto pr-1">
            {allTables.map((table) => {
              const sess = sessionMap.get(table.tableId);
              const live = Boolean(sess && sess.active && sess.expiresAtMs > nowMs);
              const isSelected = selectedTableId === table.tableId;
              return (
                <button
                  key={table.tableId}
                  type="button"
                  onClick={() => setSelectedTableId(table.tableId)}
                  className={`p-2.5 rounded-lg border text-left transition cursor-pointer ${
                    isSelected
                      ? 'bg-orange-600/15 border-orange-500 text-white'
                      : live
                        ? 'bg-[#1c1714] border-emerald-800/70 text-stone-100'
                        : 'bg-[#110e0c] border-stone-800 text-stone-400 hover:border-stone-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-semibold truncate">{table.serviceType}</span>
                    <span
                      className={`text-[10px] font-semibold shrink-0 ${
                        live ? 'text-emerald-400' : 'text-stone-500'
                      }`}
                    >
                      {live ? 'Activa' : 'Inactiva'}
                    </span>
                  </div>
                  <p className="text-[10px] font-mono-tabular text-stone-400 mt-1 truncate">
                    {live && sess
                      ? `PIN ${sess.pin} · ${sess.ordersCount}/${sess.maxOrdersPerSession}`
                      : 'Sin QR'}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        <section className="xl:col-span-7 bg-[#161210] border border-stone-800 rounded-xl p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-800 pb-3">
            <div>
              <h3 className="font-heading text-xl uppercase tracking-wide text-white">
                {selectedServiceType} · Control de Sesión QR
              </h3>
              <p className="text-xs text-stone-400">
                {isSessionLive && selectedSession
                  ? isPermanentQrSession(selectedSession.expiresAtMs, nowMs)
                    ? `Activa por ${selectedSession.openedByName} · Guardado permanente (se mantiene al cerrar el POS)`
                    : `Activa por ${selectedSession.openedByName} · Expira a las ${new Date(
                        selectedSession.expiresAtMs
                      ).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}`
                  : 'Activa esta mesa para generar su QR dinámico y PIN de 4 dígitos.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {currentStaff?.role === 'admin' && isSessionLive && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleCloseTable()}
                  className="px-3 py-1.5 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-800/70 text-red-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Borrar / Revocar QR</span>
                </button>
              )}

              {currentStaff?.role === 'admin' && selectedTable && !selectedTable.isDefault && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleRemoveCustomTable(selectedTable.tableId)}
                  className="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-red-950 border border-stone-700 hover:border-red-800 text-stone-300 hover:text-red-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>
                    {busyKey === `remove-${selectedTable.tableId}` ? 'Eliminando...' : 'Eliminar Mesa'}
                  </span>
                </button>
              )}

              {currentStaff?.role !== 'admin' && (
                <span className="px-2.5 py-1 rounded-lg bg-stone-900 border border-stone-800 text-[11px] text-stone-400 inline-flex items-center gap-1.5">
                  <Lock className="w-3 h-3 text-amber-400 shrink-0" />
                  <span>Solo Administrador puede borrar mesas o QR</span>
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-start">
            {/* Branded Table Card PNG Display + Copyable Link */}
            <div className="md:col-span-5 flex flex-col items-center justify-center p-4 rounded-xl bg-[#110e0c] border border-stone-800 space-y-3">
              {isSessionLive && selectedSession && (cardPreviewUrl || qrDataUrl) ? (
                <>
                  <div className="w-full flex flex-col items-center space-y-2">
                    <div className="relative rounded-xl overflow-hidden border border-orange-500/40 shadow-lg shadow-black/60 bg-[#0b0908]">
                      {cardPreviewUrl ? (
                        <img
                          src={cardPreviewUrl}
                          alt={`Tarjeta QR LA OBRERA para ${selectedServiceType} con NIP ${selectedSession.pin}`}
                          className="w-full max-w-[260px] h-auto block"
                        />
                      ) : (
                        <div className="p-3 bg-white rounded-xl">
                          <img
                            src={qrDataUrl}
                            alt={`Código QR para ${selectedServiceType}`}
                            className="w-44 h-44 block"
                          />
                        </div>
                      )}
                      {renderingCard && (
                        <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                          <span className="text-[11px] font-semibold text-amber-200 bg-black/80 px-2.5 py-1 rounded-full">
                            Generando tarjeta...
                          </span>
                        </div>
                      )}
                    </div>

                    <p className="text-[10px] font-mono-tabular text-stone-400 text-center break-all">
                      {buildQrCardFilename(selectedServiceType, selectedSession.pin)}
                    </p>
                  </div>

                  <div className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[#0b0908] border border-stone-800">
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-stone-400">
                        NIP Activo en Tarjeta
                      </p>
                      <p className="font-mono-tabular text-2xl font-bold tracking-[0.22em] text-amber-400">
                        {selectedSession.pin}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void handleDownloadSelectedCard()}
                      className="px-3 py-2 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>
                        {busyKey === `download-${selectedTableId}` ? 'Guardando...' : 'Descargar PNG'}
                      </span>
                    </button>
                  </div>

                  {lastSavedCardPath && (
                    <div className="w-full px-2.5 py-1.5 rounded-lg bg-emerald-950/40 border border-emerald-800/50 text-[10px] text-emerald-200 flex items-center justify-between gap-2">
                      <span className="truncate" title={lastSavedCardPath}>
                        Guardada: {lastSavedCardPath}
                      </span>
                      {hasDesktopCardFolder && (
                        <button
                          type="button"
                          onClick={() => void handleOpenCardsFolder()}
                          className="text-emerald-300 hover:text-white underline shrink-0 cursor-pointer"
                        >
                          Abrir
                        </button>
                      )}
                    </div>
                  )}

                  {/* Selectable & Copyable QR Link Box */}
                  <div className="w-full space-y-1.5 pt-1">
                    <label
                      htmlFor="qr-copyable-link"
                      className="block text-[11px] font-medium text-stone-400"
                    >
                      Enlace del Código QR (toca para seleccionar o copiar)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        id="qr-copyable-link"
                        type="text"
                        readOnly
                        value={qrUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        onClick={(e) => e.currentTarget.select()}
                        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#0a0807] border border-stone-700 font-mono-tabular text-[11px] text-amber-200 focus:border-orange-500 focus:outline-none select-all"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopyUrl()}
                        title="Copiar enlace QR"
                        aria-label={`Copiar enlace QR de ${selectedServiceType}`}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition ${
                          copiedMode === 'url'
                            ? 'bg-emerald-700 text-white'
                            : 'bg-orange-600 hover:bg-orange-500 text-white'
                        }`}
                      >
                        {copiedMode === 'url' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Copiado</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copiar</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-2 w-full">
                    <button
                      type="button"
                      onClick={() => void handleCopyUrlWithPin()}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition ${
                        copiedMode === 'full'
                          ? 'bg-emerald-700 text-white'
                          : 'bg-stone-800 hover:bg-stone-700 text-stone-100'
                      }`}
                    >
                      {copiedMode === 'full' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedMode === 'full' ? 'Link + NIP Copiados' : 'Copiar Link + NIP'}</span>
                    </button>
                    <a
                      href={qrUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 rounded-lg bg-orange-600/20 hover:bg-orange-600/30 border border-orange-500/50 text-amber-300 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Abrir Menú QR</span>
                    </a>
                  </div>
                </>
              ) : (
                <div className="py-10 text-center space-y-2">
                  <ImageIcon className="w-12 h-12 text-stone-600 mx-auto" />
                  <p className="text-xs text-stone-400">
                    Activa {selectedServiceType} para generar y descargar automáticamente su tarjeta LA OBRERA en imagen PNG con QR, número de mesa y NIP.
                  </p>
                </div>
              )}
            </div>

            {/* NIP Change Auto-Download + Policy Settings + Card Wi-Fi + QR Domain */}
            <div className="md:col-span-7 space-y-4">
              {/* Dedicated NIP Change Panel with Automatic Card PNG Re-Download */}
              <form
                onSubmit={(e) => void handleChangePinAndDownload(e)}
                className="p-3.5 rounded-xl bg-amber-950/20 border border-amber-500/45 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4 shrink-0" />
                    <span>Cambiar NIP de {selectedServiceType} (Auto-descarga Tarjeta PNG)</span>
                  </span>
                  {isSessionLive && selectedSession && (
                    <span className="text-[11px] font-mono-tabular text-amber-200 bg-black/50 px-2 py-0.5 rounded border border-amber-700/50">
                      Actual: {selectedSession.pin}
                    </span>
                  )}
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <label htmlFor="custom-table-pin-input" className="sr-only">
                    Nuevo NIP de 4 dígitos (opcional)
                  </label>
                  <input
                    id="custom-table-pin-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={4}
                    value={customPinInput}
                    onChange={(e) => setCustomPinInput(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
                    placeholder="NIP manual (4 dígitos) o vacío = aleatorio"
                    className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular text-xs text-white placeholder-stone-500 focus:border-amber-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busyKey !== null}
                    className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer transition"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>
                      {busyKey === `pin-${selectedTableId}`
                        ? 'Actualizando tarjeta...'
                        : customPinInput.length === 4
                          ? `Aplicar NIP ${customPinInput} y Descargar`
                          : 'Cambiar NIP y Descargar Tarjeta'}
                    </span>
                  </button>
                </div>

                <p className="text-[11px] text-stone-400">
                  Mantiene el mismo QR de {selectedServiceType} si está activa y descarga automáticamente la nueva imagen PNG con el NIP actualizado.
                </p>
              </form>

              <div className="flex items-center gap-2 text-xs font-semibold text-amber-400">
                <ShieldCheck className="w-4 h-4" />
                <span>Límites Anti-Abuso (Validados en Firestore Rules y Cloud Functions)</span>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <label htmlFor="qr-max-orders" className="block text-stone-400">
                    Máx. rondas por sesión
                  </label>
                  <input
                    id="qr-max-orders"
                    type="number"
                    min={1}
                    max={25}
                    value={maxOrders}
                    onChange={(e) => setMaxOrders(Number(e.target.value) || 1)}
                    className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular text-white"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="qr-max-items" className="block text-stone-400">
                    Máx. platillos por pedido
                  </label>
                  <input
                    id="qr-max-items"
                    type="number"
                    min={1}
                    max={30}
                    value={maxItems}
                    onChange={(e) => setMaxItems(Number(e.target.value) || 1)}
                    className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular text-white"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="qr-cooldown" className="block text-stone-400">
                    Cooldown entre pedidos (seg)
                  </label>
                  <input
                    id="qr-cooldown"
                    type="number"
                    min={0}
                    max={600}
                    value={cooldownSec}
                    onChange={(e) => setCooldownSec(Number(e.target.value) || 0)}
                    className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular text-white"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="qr-ttl" className="block text-stone-400">
                    Vigencia del código QR
                  </label>
                  <select
                    id="qr-ttl"
                    value={ttlHours}
                    onChange={(e) => setTtlHours(Number(e.target.value) || 0)}
                    className="w-full px-3 py-2 rounded-lg bg-[#0e0c0b] border border-stone-700 text-white"
                  >
                    <option value={0}>Permanente (se guarda al cerrar)</option>
                    <option value={4}>4 horas</option>
                    <option value={8}>8 horas</option>
                    <option value={12}>12 horas</option>
                    <option value={24}>24 horas</option>
                  </select>
                </div>
              </div>

              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleActivateTable()}
                className="w-full py-2.5 px-4 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer transition"
              >
                {isSessionLive ? (
                  <>
                    <RefreshCw className="w-4 h-4" />
                    <span>
                      {busyKey === `activate-${selectedTableId}`
                        ? 'Generando QR, NIP y tarjeta...'
                        : 'Rotar Token QR, Nuevo NIP y Descargar Tarjeta'}
                    </span>
                  </>
                ) : (
                  <>
                    <KeyRound className="w-4 h-4" />
                    <span>
                      {busyKey === `activate-${selectedTableId}`
                        ? 'Activando y descargando tarjeta...'
                        : `Activar QR y Descargar Tarjeta de ${selectedServiceType}`}
                    </span>
                  </>
                )}
              </button>

              {/* Optional Wi-Fi credentials stamped on the bottom of generated PNG Table Cards */}
              <div className="p-3.5 rounded-lg bg-[#110e0c] border border-stone-800 space-y-2 text-xs">
                <span className="font-semibold text-stone-200 inline-flex items-center gap-1.5">
                  <Wifi className="w-3.5 h-3.5 text-amber-400" />
                  <span>Red Wi-Fi impresa en la Tarjeta (Opcional)</span>
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    maxLength={24}
                    aria-label="Nombre de la red Wi-Fi para la tarjeta"
                    value={cardWifiName}
                    onChange={(e) => handleSaveWifiCredentials(e.target.value, cardWifiPassword)}
                    placeholder="Red Wi-Fi (ej. LA_OBRERA_5G)"
                    className="px-2.5 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 text-[11px] text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                  <input
                    type="text"
                    maxLength={24}
                    aria-label="Clave Wi-Fi para la tarjeta"
                    value={cardWifiPassword}
                    onChange={(e) => handleSaveWifiCredentials(cardWifiName, e.target.value)}
                    placeholder="Clave Wi-Fi (ej. asadero2026)"
                    className="px-2.5 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 text-[11px] text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Base URL / Official HTTPS & Wi-Fi LAN selector so QR links open securely without warnings */}
              <div className="p-3.5 rounded-lg bg-[#110e0c] border border-stone-800 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-stone-200 inline-flex items-center gap-1.5">
                    <Globe className="w-3.5 h-3.5 text-amber-400" />
                    <span>Dirección Base del Enlace QR y Avisos</span>
                  </span>
                  {customOrigin && (
                    <button
                      type="button"
                      onClick={() => saveQrBaseOrigin('')}
                      className="text-[11px] text-stone-400 hover:text-white underline cursor-pointer"
                    >
                      Restablecer
                    </button>
                  )}
                </div>

                {/* Live SSL / Google Safe Browsing Security Status Indicator */}
                {effectiveOrigin.startsWith('https://') ? (
                  <div className="px-2.5 py-1.5 rounded-lg bg-emerald-950/45 border border-emerald-700/60 text-[11px] text-emerald-200 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>
                      Conexión HTTPS segura (SSL verificado): los celulares abren el menú sin alertas de Google/Chrome y con avisos Push.
                    </span>
                  </div>
                ) : (
                  <div className="px-2.5 py-1.5 rounded-lg bg-amber-950/35 border border-amber-700/50 text-[11px] text-amber-200 flex items-start gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      Usando HTTP local. Para que Chrome/Google muestre candado seguro y nunca marque advertencias, selecciona tu dominio HTTPS oficial abajo.
                    </span>
                  </div>
                )}

                {OFFICIAL_HOSTING_ORIGIN && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-stone-400 inline-flex items-center gap-1">
                      <ShieldCheck
                        className={`w-3 h-3 ${
                          officialHostingStatus === 'live' ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      />
                      HTTPS Oficial (Google SSL):
                    </span>
                    <button
                      type="button"
                      onClick={() => saveQrBaseOrigin(OFFICIAL_HOSTING_ORIGIN)}
                      className={`px-2 py-1 rounded text-[11px] font-mono-tabular border cursor-pointer transition ${
                        effectiveOrigin === OFFICIAL_HOSTING_ORIGIN
                          ? 'bg-emerald-950/70 border-emerald-500 text-emerald-200 font-semibold'
                          : officialHostingStatus === 'not-deployed'
                            ? 'bg-[#0e0c0b] border-amber-800/60 text-amber-300 hover:border-amber-500'
                            : 'bg-[#0e0c0b] border-emerald-800/60 text-emerald-300 hover:border-emerald-500'
                      }`}
                    >
                      {OFFICIAL_HOSTING_ORIGIN}
                    </button>
                    {officialHostingStatus === 'not-deployed' && (
                      <span className="text-[10px] text-amber-300">
                        (Sin publicar aún · usando Wi-Fi Local)
                      </span>
                    )}
                  </div>
                )}

                {lanOrigins.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-stone-400 inline-flex items-center gap-1">
                      <Wifi className="w-3 h-3 text-amber-400" />
                      Wi-Fi Local:
                    </span>
                    {lanOrigins.map((origin) => (
                      <button
                        key={origin}
                        type="button"
                        onClick={() => saveQrBaseOrigin(origin)}
                        className={`px-2 py-1 rounded text-[11px] font-mono-tabular border cursor-pointer transition ${
                          effectiveOrigin === origin
                            ? 'bg-emerald-950/70 border-emerald-600 text-emerald-200'
                            : 'bg-[#0e0c0b] border-stone-700 text-stone-300 hover:border-stone-500'
                        }`}
                      >
                        {origin}
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="url"
                    aria-label="URL pública HTTPS o de red local para los códigos QR"
                    value={originDraft}
                    onChange={(e) => setOriginDraft(e.target.value)}
                    placeholder={OFFICIAL_HOSTING_ORIGIN || defaultOrigin}
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#0e0c0b] border border-stone-700 font-mono-tabular text-[11px] text-white placeholder-stone-500 focus:border-orange-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => saveQrBaseOrigin(originDraft)}
                    className="px-3 py-1.5 rounded-lg bg-stone-800 hover:bg-stone-700 text-stone-100 text-[11px] font-semibold shrink-0 cursor-pointer"
                  >
                    Aplicar URL
                  </button>
                </div>
                <p className="text-[11px] text-stone-500">
                  Recomendado: publica el menú con <span className="font-mono-tabular text-stone-300">publicar-menu-https.bat</span> y usa <span className="font-mono-tabular text-emerald-300">{OFFICIAL_HOSTING_ORIGIN || 'tu dominio HTTPS'}</span> para candado SSL de Google.
                </p>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
