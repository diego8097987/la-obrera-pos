import { deleteApp, initializeApp } from 'firebase/app';
import { disableNetwork, enableNetwork } from 'firebase/firestore';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  inMemoryPersistence,
  sendEmailVerification,
  setPersistence,
  signOut,
  updateProfile,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';
import {
  db,
  firebaseApp,
  FIREBASE_VAPID_KEY,
  flushFirestorePendingWrites,
  OFFICIAL_HOSTING_ORIGIN,
} from './firebasePublic';

export {
  db,
  firebaseApp,
  FIREBASE_VAPID_KEY,
  flushFirestorePendingWrites,
  OFFICIAL_HOSTING_ORIGIN,
};

export const auth = getAuth(firebaseApp);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const BOOTSTRAP_ADMIN_EMAIL = 'd.olivares.imilenio@gmail.com';

/**
 * Ensures the active Firebase Auth user carries an up-to-date ID token whose JWT
 * `email_verified` claim matches `user.emailVerified`, and gives Firestore's
 * WebChannel credentials listener a brief tick to propagate any refreshed token.
 */
export async function ensureFreshVerifiedAuthToken(
  forceRefresh: boolean = false,
  propagationDelayMs: number = 250
): Promise<boolean> {
  const user = auth.currentUser;
  if (!user) return false;
  try {
    if (forceRefresh) {
      await user.getIdToken(true);
      await new Promise<void>((resolve) => setTimeout(resolve, propagationDelayMs));
      return true;
    }
    const tokenResult = await user.getIdTokenResult(false);
    if (user.emailVerified && tokenResult?.claims?.email_verified !== true) {
      await user.getIdToken(true);
      await new Promise<void>((resolve) => setTimeout(resolve, propagationDelayMs));
    }
    return true;
  } catch {
    // Offline or transient network issue; keep existing cached token
    return false;
  }
}

/**
 * Forces Firestore to tear down and reopen its WebChannel streams with a freshly
 * minted Auth ID token, eliminating any stale unverified/previous-account token
 * held in an active WatchStream/WriteStream.
 */
export async function resetFirestoreNetworkCredentials(): Promise<void> {
  const user = auth.currentUser;
  if (user) {
    await user.reload().catch(() => undefined);
    await user.getIdToken(true).catch(() => undefined);
  }
  try {
    await disableNetwork(db);
    await enableNetwork(db);
  } catch {
    // Non-fatal if offline
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 200));
}

/**
 * Provisions a new Firebase Auth Email/Password user inside an ephemeral,
 * in-memory secondary Firebase App so the currently signed-in Admin session
 * is never interrupted and no secondary credentials touch browser storage.
 */
export async function provisionStaffAuthAccount(
  email: string,
  password: string,
  displayName: string
): Promise<{ uid: string; email: string }> {
  const tempAppName = `staff-provisioner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const secondaryApp = initializeApp(firebaseConfig, tempAppName);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    await setPersistence(secondaryAuth, inMemoryPersistence);
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    await updateProfile(cred.user, { displayName });
    try {
      await sendEmailVerification(cred.user);
    } catch {
      // Non-fatal if verification email delivery is rate-limited; user can resend on first sign-in
    }
    const uid = cred.user.uid;
    const createdEmail = cred.user.email || email;
    await signOut(secondaryAuth);
    return { uid, email: createdEmail };
  } finally {
    await deleteApp(secondaryApp).catch(() => undefined);
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function logFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  return errInfo;
}

export function extractFriendlyErrorMessage(
  error: unknown,
  fallback: string = 'No se pudo completar la operación.'
): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!raw) return fallback;

  let candidate = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: string; operationType?: string; path?: string };
    if (parsed && typeof parsed.error === 'string') {
      candidate = parsed.error;
    }
  } catch {
    // Plain error message
  }

  const lower = candidate.toLowerCase();
  if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
    return 'No se pudo completar la acción con tu sesión actual. Verifica que tu cuenta esté activa en el perfil correspondiente (Mesero, Cocina, Cajero o Administrador) y que la caja esté abierta al cobrar.';
  }
  if (lower.includes('quota')) {
    return 'Se alcanzó temporalmente el límite diario gratuito de la base de datos. Intenta más tarde.';
  }
  if (lower.includes('unavailable') || lower.includes('network') || lower.includes('offline')) {
    return 'Sin conexión temporal con la base de datos. Verifica tu internet e intenta de nuevo.';
  }
  return candidate;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo = logFirestoreError(error, operationType, path);
  throw new Error(JSON.stringify(errInfo));
}
