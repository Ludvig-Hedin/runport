import { constants, createCipheriv, createDecipheriv, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";

// Sealed requests: the public dashboard encrypts each owner request (the
// owner proof and the exact action) to the private worker's public key.
// Someone holding the dashboard's database key can see that a request exists,
// but cannot read the proof inside it or change what it asks for.
// RSA-OAEP (SHA-256) wraps a fresh AES-256-GCM key; AES-GCM seals the payload.

const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url");

export function seal(publicKeyPem: string, payload: unknown): string {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  return [b64(wrapped), b64(iv), b64(cipher.getAuthTag()), b64(body)].join(".");
}

/** Opens a sealed payload, or returns null if it was not sealed to this key or was changed. */
export function unseal<T>(privateKeyPem: string, sealed: string): T | null {
  try {
    const [wrapped, iv, tag, body] = sealed.split(".");
    if (!wrapped || !iv || !tag || !body) return null;
    const key = privateDecrypt({ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, unb64(wrapped));
    const decipher = createDecipheriv("aes-256-gcm", key, unb64(iv));
    decipher.setAuthTag(unb64(tag));
    return JSON.parse(Buffer.concat([decipher.update(unb64(body)), decipher.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}
