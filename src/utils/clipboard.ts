/**
 * Reliable cross-environment clipboard helper (Electron native IPC, Clipboard API, and execCommand fallback).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  // 1. Prefer native Electron clipboard bridge when running in desktop app
  if (typeof window !== 'undefined' && window.obreraDesktop?.copyToClipboard) {
    try {
      const ok = await window.obreraDesktop.copyToClipboard(text);
      if (ok) return true;
    } catch {
      // Fall through to browser clipboard strategies
    }
  }

  // 2. Modern Async Clipboard API
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }

  // 3. Universal DOM textarea fallback (works on HTTP / localhost / sandboxed WebViews)
  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (copied) return true;
    } catch {
      return false;
    }
  }

  return false;
}
