import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import type { SecretStore } from '../secrets/index.js';

/** The secret store account holding the machine's grant signing key. */
export const SIGNING_KEY_ACCOUNT = 'grant-signing-key';

/** The machine-local Ed25519 key that signs grants. Signatures are base64. */
export type SigningKey = {
  /** First 16 hex chars of SHA-256 over the public key (SPKI DER). */
  keyId: string;
  sign(data: string): string;
  /** False for a wrong, malformed or foreign signature; never throws. */
  verify(data: string, sig: string): boolean;
};

/**
 * Load the grant signing key from the secret store, creating it on first use. The key is stored as
 * one line of base64 PKCS8 DER (ledger X13: secret store values are single-line).
 *
 * A stored value that is not an Ed25519 private key rejects: replacing it silently would orphan
 * every existing grant, and whoever corrupted it should be noticed.
 *
 * The signature protects grants from processes that cannot reach this key (the sandboxed runtime)
 * and from sync or backup tools, not from other processes of the same user (ledger C2).
 */
export async function loadSigningKey(secrets: SecretStore): Promise<SigningKey> {
  const stored = await secrets.get(SIGNING_KEY_ACCOUNT);
  let privateKey: KeyObject;
  if (stored === null) {
    privateKey = generateKeyPairSync('ed25519').privateKey;
    await secrets.set(SIGNING_KEY_ACCOUNT, privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
  } else {
    try {
      privateKey = createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' });
    } catch (e) {
      throw new Error(`The stored ${SIGNING_KEY_ACCOUNT} is not a valid key; existing grants cannot be verified.`, { cause: e });
    }
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error(`The stored ${SIGNING_KEY_ACCOUNT} is not an Ed25519 key; existing grants cannot be verified.`);
    }
  }
  const publicKey = createPublicKey(privateKey);
  const keyId = createHash('sha256')
    .update(publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex')
    .slice(0, 16);
  return {
    keyId,
    sign: (data) => sign(null, Buffer.from(data, 'utf8'), privateKey).toString('base64'),
    verify: (data, sig) => {
      try {
        return verify(null, Buffer.from(data, 'utf8'), publicKey, Buffer.from(sig, 'base64'));
      } catch {
        return false;
      }
    },
  };
}
