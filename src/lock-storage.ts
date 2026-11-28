import { Platform } from 'react-native';
import {
  ACCESSIBLE,
  SECURITY_LEVEL,
  STORAGE_TYPE,
  getGenericPassword,
  resetGenericPassword,
  setGenericPassword,
} from 'react-native-keychain';

import { parseLockConfig, type LockConfig } from './lock-core';

/** The PIN hashes and decoy wallet ids, in the keychain on this device only. */
const lockService = { service: 'pearlet.lock.v1', cloudSync: false };
const lockLabel = 'Pearlet PIN';

/** null when no PIN is set. Throws when a PIN entry exists but cannot be read, so the app stays locked. */
export async function readLockConfig(): Promise<LockConfig | null> {
  const credentials = await getGenericPassword(lockService);
  if (!credentials) return null;
  const config = credentials.username === lockLabel ? parseLockConfig(credentials.password) : null;
  if (!config) throw new Error('The Pearlet PIN could not be read.');
  return config;
}

export async function saveLockConfig(config: LockConfig): Promise<void> {
  const result = await setGenericPassword(lockLabel, JSON.stringify(config), {
    ...lockService,
    accessible: ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    securityLevel: SECURITY_LEVEL.SECURE_SOFTWARE,
    storage: Platform.OS === 'android' ? STORAGE_TYPE.AES_GCM_NO_AUTH : undefined,
  });
  if (!result) throw new Error('The PIN could not be saved.');
}

export async function clearLockConfig(): Promise<void> {
  await resetGenericPassword(lockService);
}
