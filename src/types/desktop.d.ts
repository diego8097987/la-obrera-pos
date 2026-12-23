export type DesktopUpdaterStatus =
  | 'idle'
  | 'not-configured'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface DesktopUpdaterProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface DesktopUpdaterState {
  currentVersion: string;
  isPackaged: boolean;
  mode?: 'installed' | 'portable';
  autoDownload?: boolean;
  status: DesktopUpdaterStatus;
  availableVersion: string | null;
  releaseDate: string | null;
  releaseNotes: string;
  progress: DesktopUpdaterProgress | null;
  errorMessage: string | null;
  lastCheckedAt: number | null;
}

export interface DesktopPrinterInfo {
  name: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  status: number;
}

export type TicketPaperFormat = '80mm' | '58mm' | 'standard';

export interface DesktopPrintTicketPayload {
  html: string;
  deviceName?: string;
  paperFormat?: TicketPaperFormat;
  silent?: boolean;
  copies?: number;
}

export interface DesktopPrintTicketResult {
  ok: boolean;
  mode?: 'silent' | 'dialog' | 'dialog-fallback';
  deviceName?: string;
  error?: string;
}

export interface ObreraDesktopBridge {
  isDesktop: boolean;
  platform: string;
  getVersion: () => Promise<string>;
  openExternal: (url: string) => Promise<void>;
  copyToClipboard?: (text: string) => Promise<boolean>;
  getNetworkInfo?: () => Promise<{ port: number | null; lanOrigins: string[] }>;
  storage?: {
    getAll: () => Promise<Record<string, string>>;
    setItem: (key: string, value: string) => Promise<boolean>;
    removeItem: (key: string) => Promise<boolean>;
  };
  files?: {
    saveCashCutPdf: (
      filename: string,
      base64Data: string
    ) => Promise<{ ok: boolean; savedPath?: string; folderPath?: string; error?: string }>;
    openCashCutsFolder: () => Promise<{ ok: boolean; folderPath?: string; error?: string }>;
    saveQrCardImage?: (
      filename: string,
      base64Data: string
    ) => Promise<{ ok: boolean; savedPath?: string; folderPath?: string; filename?: string; error?: string }>;
    openQrCardsFolder?: () => Promise<{ ok: boolean; folderPath?: string; error?: string }>;
  };
  printer?: {
    list: () => Promise<DesktopPrinterInfo[]>;
    printTicket: (payload: DesktopPrintTicketPayload) => Promise<DesktopPrintTicketResult>;
  };
  updater: {
    getState: () => Promise<DesktopUpdaterState | null>;
    checkForUpdates: (opts?: { silent?: boolean }) => Promise<DesktopUpdaterState | null>;
    downloadUpdate: () => Promise<{ ok: boolean; error?: string }>;
    installUpdate: () => Promise<{ ok: boolean; error?: string }>;
    onStatus: (callback: (state: DesktopUpdaterState) => void) => () => void;
  };
}

declare global {
  interface Window {
    obreraDesktop?: ObreraDesktopBridge;
  }
}

export {};
