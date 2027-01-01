import { safeStorage } from 'electron';

import type { AppSettings } from '../shared/types';
import { t } from './i18n';

export function encryptSecret(rawValue: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(t().secrets.cannotSave);
  }

  return safeStorage.encryptString(rawValue).toString('base64');
}

export function decryptSecret(encrypted: string): string {
  if (!encrypted) {
    throw new Error(t().secrets.noKey);
  }

  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(t().secrets.cannotRead);
  }

  return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
}

/* Decrypting touches the keychain, which can show a system prompt for an
   unsigned build. Doing it once per key, ideally at startup, keeps that prompt
   out of the middle of a dictation and the hot path free of keychain work. */
const cache = new Map<string, string | null>();

function decryptCached(encrypted: string, name: string): string | null {
  if (!encrypted) {
    return null;
  }

  const known = cache.get(encrypted);
  if (known !== undefined) {
    return known;
  }

  let plain: string | null;
  try {
    plain = decryptSecret(encrypted);
  } catch (error) {
    console.warn(`[yap] stored ${name} key could not be decrypted:`, error instanceof Error ? error.message : error);
    plain = null;
  }

  cache.set(encrypted, plain);
  return plain;
}

export function getGroqApiKey(settings: AppSettings): string | null {
  return decryptCached(settings.groqApiKeyEncrypted, 'Groq');
}

export function getFireworksApiKey(settings: AppSettings): string | null {
  return decryptCached(settings.fireworksApiKeyEncrypted, 'Fireworks');
}

/** The key of the provider that polishes, whoever transcribes. */
export function getRewriteApiKey(settings: AppSettings): string | null {
  return settings.rewriteProvider === 'fireworks' ? getFireworksApiKey(settings) : getGroqApiKey(settings);
}

export function isGroqKeySet(settings: AppSettings): boolean {
  return getGroqApiKey(settings) !== null;
}

export function isRewriteKeySet(settings: AppSettings): boolean {
  return getRewriteApiKey(settings) !== null;
}
