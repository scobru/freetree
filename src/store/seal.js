// Viso's `key=v1`/`key=v2` hands the per-app key back sealed (a URL ends up in browser history):
// - Hybrid v2 (default when `kek` is sent): `#esk=v2.<viso_epk_b64u>.<kem_ct_b64u>.<ct_b64u>`, mixing X25519 + ML-KEM-768
//   via HKDF-SHA256(salt = viso_epk || our_epk || sha256(kem_ct), info = "viso connect v2 app secret"), AAD = `${challenge}|${sha256_hex(kek)}`.
// - Legacy v1 fallback: `#esk=<viso_epk_hex>.<ciphertext_hex>` (X25519 ECDH only).
import { x25519 } from '@noble/curves/ed25519.js';
import { ml_kem768 } from './ml-kem768.js';

const INFO = new TextEncoder().encode('viso connect v1 app secret');
const INFO_V2 = new TextEncoder().encode('viso connect v2 app secret');
const enc = new TextEncoder();
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
export const toB64u = (u8) => {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const fromB64u = (s) => {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(norm + '='.repeat((4 - (norm.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

function parsePriv(privSpec) {
  const s = String(privSpec ?? '');
  if (s.startsWith('v2.')) {
    const [, xHex, seedB64u] = s.split('.');
    if (!/^[0-9a-f]{64}$/i.test(xHex ?? '') || !seedB64u) throw new Error('malformed key from Viso');
    const kemSeed = fromB64u(seedB64u);
    if (kemSeed.length !== 64) throw new Error('malformed key from Viso');
    return { xPriv: unhex(xHex), kemSeed };
  }
  if (!/^[0-9a-f]{64}$/i.test(s)) throw new Error('malformed key from Viso');
  return { xPriv: unhex(s), kemSeed: null };
}

/** A fresh one-time hybrid keypair: send `pub` as `epk` and `kek` as `kek`, keep `priv` until the reply. */
export function newEpk() {
  const priv = x25519.utils.randomSecretKey();
  const kemSeed = crypto.getRandomValues(new Uint8Array(64));
  const { publicKey } = ml_kem768.keygen(kemSeed);
  return { priv: `v2.${hex(priv)}.${toB64u(kemSeed)}`, pub: hex(x25519.getPublicKey(priv)), kek: toB64u(publicKey) };
}

/** HKDF step (v1), exported for the known-answer test. */
export async function sealKey(shared, vEpk, ourEpk) {
  const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array([...vEpk, ...ourEpk]), info: INFO },
    ikm, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** HKDF step (v2 hybrid X25519 + ML-KEM-768), exported for the known-answer test. */
export async function sealKeyV2(ssX, ssPq, vEpk, ourEpk, kemCtHash) {
  const ikm = await crypto.subtle.importKey('raw', new Uint8Array([...ssX, ...ssPq]), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array([...vEpk, ...ourEpk, ...kemCtHash]), info: INFO_V2 },
    ikm, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** Open Viso's `esk` (`v2.` hybrid PQ or legacy `v1`) with the private half of the key we sent. */
export async function openEsk(esk, privSpec, challenge) {
  const { xPriv, kemSeed } = parsePriv(privSpec);
  const ours = x25519.getPublicKey(xPriv);
  const str = String(esk);
  if (str.startsWith('v2.')) {
    const parts = str.split('.');
    if (parts.length !== 4 || !kemSeed) throw new Error('malformed key from Viso');
    let vEpk, kemCt, ct;
    try {
      vEpk = fromB64u(parts[1]);
      kemCt = fromB64u(parts[2]);
      ct = fromB64u(parts[3]);
    } catch {
      throw new Error('malformed key from Viso');
    }
    if (vEpk.length !== 32 || kemCt.length !== 1088 || ct.length !== 48) throw new Error('malformed key from Viso');
    if (!String(challenge).endsWith(`.${hex(ours)}`)) throw new Error('Viso answered a different request');
    const { publicKey: kemEk, secretKey: kemDk } = ml_kem768.keygen(kemSeed);
    const ssX = x25519.getSharedSecret(xPriv, vEpk);
    const ssPq = ml_kem768.decapsulate(kemCt, kemDk);
    const kemCtHash = new Uint8Array(await crypto.subtle.digest('SHA-256', kemCt));
    const kekHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', kemEk)));
    const key = await sealKeyV2(ssX, ssPq, vEpk, ours, kemCtHash);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(12), additionalData: enc.encode(`${challenge}|${kekHash}`) }, key, ct);
    return hex(new Uint8Array(plain));
  }
  const [vEpk, ct] = str.split('.');
  if (!/^[0-9a-f]{64}$/i.test(vEpk ?? '') || !/^[0-9a-f]{96}$/i.test(ct ?? '')) {
    throw new Error('malformed key from Viso');
  }
  if (!String(challenge).endsWith(`.${hex(ours)}`)) throw new Error('Viso answered a different request');
  const key = await sealKey(x25519.getSharedSecret(xPriv, unhex(vEpk)), unhex(vEpk), ours);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12), additionalData: enc.encode(challenge) }, key, unhex(ct));
  return hex(new Uint8Array(plain));
}
