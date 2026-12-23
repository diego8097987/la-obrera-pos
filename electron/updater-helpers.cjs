'use strict';

function normalizeUpdateUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Compares two semantic version strings (e.g. "1.2.1" vs "1.2.0").
 * Returns > 0 if a > b, < 0 if a < b, 0 if equal.
 */
function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);

  const pa = parse(a);
  const pb = parse(b);
  const maxLen = Math.max(3, pa.length, pb.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function extractReleaseNotesText(releaseNotes) {
  if (!releaseNotes) return '';
  if (typeof releaseNotes === 'string') {
    return releaseNotes.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (Array.isArray(releaseNotes)) {
    return releaseNotes
      .map((entry) => {
        if (!entry) return '';
        if (typeof entry === 'string') return entry;
        return typeof entry.note === 'string' ? entry.note : '';
      })
      .filter(Boolean)
      .join('\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function translateUpdaterError(err) {
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();

  if (lower.includes('err_connection_refused') || lower.includes('econnrefused')) {
    return 'No se pudo conectar con el servicio de actualizaciones. Verifica tu conexión a internet.';
  }
  if (lower.includes('err_name_not_resolved') || lower.includes('enotfound')) {
    return 'No se pudo localizar el servicio de actualizaciones. Verifica tu conexión a internet.';
  }
  if (lower.includes('err_internet_disconnected') || lower.includes('network')) {
    return 'Sin conexión de red para comprobar actualizaciones.';
  }
  if (lower.includes('404') || lower.includes('cannot find latest.yml')) {
    return 'Todavía no hay una nueva versión publicada en el canal automático.';
  }
  if (lower.includes('sha512') || lower.includes('checksum')) {
    return 'La descarga de la actualización llegó incompleta. Se volverá a intentar automáticamente.';
  }
  if (lower.includes('timed out') || lower.includes('etimedout')) {
    return 'Tiempo de espera agotado al comprobar actualizaciones. Se reintentará automáticamente.';
  }
  return raw || 'No se pudo comprobar si existen actualizaciones.';
}

module.exports = {
  normalizeUpdateUrl,
  compareSemver,
  extractReleaseNotesText,
  translateUpdaterError,
};
