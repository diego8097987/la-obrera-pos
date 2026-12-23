'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('obreraDesktop', {
  isDesktop: true,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  copyToClipboard: (text) => ipcRenderer.invoke('app:copy-to-clipboard', text),
  getNetworkInfo: () => ipcRenderer.invoke('app:get-network-info'),
  storage: {
    getAll: () => ipcRenderer.invoke('storage:get-all'),
    setItem: (key, value) => ipcRenderer.invoke('storage:set-item', { key, value }),
    removeItem: (key) => ipcRenderer.invoke('storage:remove-item', key),
  },
  files: {
    saveCashCutPdf: (filename, base64Data) =>
      ipcRenderer.invoke('files:save-cash-cut-pdf', { filename, base64Data }),
    openCashCutsFolder: () => ipcRenderer.invoke('files:open-cash-cuts-folder'),
    saveQrCardImage: (filename, base64Data) =>
      ipcRenderer.invoke('files:save-qr-card-image', { filename, base64Data }),
    openQrCardsFolder: () => ipcRenderer.invoke('files:open-qr-cards-folder'),
  },
  printer: {
    list: () => ipcRenderer.invoke('printer:list'),
    printTicket: (payload) => ipcRenderer.invoke('printer:print-ticket', payload),
  },
  updater: {
    getState: () => ipcRenderer.invoke('updater:get-state'),
    checkForUpdates: (opts) => ipcRenderer.invoke('updater:check', opts),
    downloadUpdate: () => ipcRenderer.invoke('updater:download'),
    installUpdate: () => ipcRenderer.invoke('updater:install'),
    onStatus: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const handler = (_event, state) => callback(state);
      ipcRenderer.on('updater:status', handler);
      return () => {
        ipcRenderer.removeListener('updater:status', handler);
      };
    },
  },
});
