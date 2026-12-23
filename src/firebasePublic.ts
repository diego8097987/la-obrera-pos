import { initializeApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  waitForPendingWrites,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

/**
 * Auth-free Firebase entry point for public customer portals (QR Menu & Order Tracking).
 * Keeps customer pages completely isolated from Staff Auth / Google Sign-In code so:
 * 1) Customer bundles load significantly faster on mobile networks.
 * 2) Automated security / Safe Browsing crawlers never see OAuth or staff login forms
 *    on customer QR menu links.
 */
export const firebaseApp = initializeApp(firebaseConfig);

export const OFFICIAL_HOSTING_ORIGIN: string = firebaseConfig.projectId
  ? `https://${firebaseConfig.projectId}.web.app`
  : '';

export const FIREBASE_VAPID_KEY: string =
  (typeof import.meta !== 'undefined' &&
    typeof (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_FIREBASE_VAPID_KEY === 'string' &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_FIREBASE_VAPID_KEY?.trim()) ||
  (typeof (firebaseConfig as { vapidKey?: string }).vapidKey === 'string'
    ? (firebaseConfig as { vapidKey?: string }).vapidKey!.trim()
    : '');

function createFirestoreClient(): Firestore {
  try {
    return initializeFirestore(
      firebaseApp,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    try {
      return initializeFirestore(
        firebaseApp,
        {
          experimentalAutoDetectLongPolling: true,
          localCache: persistentLocalCache({
            tabManager: persistentSingleTabManager({ forceOwnership: false }),
          }),
        },
        firebaseConfig.firestoreDatabaseId
      );
    } catch {
      return getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
    }
  }
}

export const db: Firestore = createFirestoreClient();

/**
 * Waits for any pending local Firestore writes (orders, kitchen updates, payments)
 * to finish syncing to Firebase before an update restart, bounded by timeoutMs.
 */
export async function flushFirestorePendingWrites(timeoutMs: number = 3500): Promise<void> {
  try {
    await Promise.race([
      waitForPendingWrites(db),
      new Promise<void>((resolve) => {
        if (typeof window !== 'undefined') {
          window.setTimeout(resolve, timeoutMs);
        } else {
          setTimeout(resolve, timeoutMs);
        }
      }),
    ]);
  } catch {
    // Non-fatal: persistentLocalCache already holds pending writes safely in IndexedDB
  }
}
