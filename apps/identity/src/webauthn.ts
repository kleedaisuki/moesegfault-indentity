import {
  verifySignature,
  getCertificateInfo,
} from "@simplewebauthn/server/helpers";
import { decodePartialCBOR, encodeCBOR } from "@levischuck/tiny-cbor";
import type { CBORType } from "@levischuck/tiny-cbor";
import { sha256, timingSafeEqual } from "./crypto";
import type { Env } from "./types";

export interface RegistrationState {
  challenge: number[];
  user_id: number[];
  created_at: number;
}
export interface AuthenticationState {
  challenge: number[];
  allow_credentials: number[][];
  created_at: number;
  user_handle: number[] | null;
}
export interface RegistrationCredentialWire {
  id: string;
  raw_id: string;
  type: string;
  response: {
    client_data_json: string;
    attestation_object: string;
    transports?: string[];
  };
}
export interface AuthenticationCredentialWire {
  id: string;
  raw_id: string;
  type: string;
  response: {
    client_data_json: string;
    authenticator_data: string;
    signature: string;
    user_handle?: string | null;
  };
}
export interface PasskeyCredential {
  id: Uint8Array;
  public_key_cose: Uint8Array;
  counter: number;
  transports: string[];
  aaguid: Uint8Array;
}
export function encodeBytes(bytes: Uint8Array | number[]): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
export function decodeBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1)
    throw new Error("Invalid base64url");
  const bytes = Uint8Array.from(
    atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
  if (encodeBytes(bytes) !== value) throw new Error("Noncanonical base64url");
  return bytes;
}
const seconds = (): number => Math.floor(Date.now() / 1000);
export const rpId = (env: Env): string =>
  String(env.WEBAUTHN_RP_ID || "login.moesegfault.dev");
const origin = (env: Env): string =>
  String(env.LOGIN_ORIGIN || "https://login.moesegfault.dev");
function checkState(state: { created_at: number }): void {
  if (state.created_at && seconds() - state.created_at > 300)
    throw new Error("Expired ceremony");
}
function checkWire(wire: { id: string; raw_id: string; type: string }): void {
  if (wire.type !== "public-key" || wire.id !== wire.raw_id)
    throw new Error("Invalid credential");
}
function checkClientData(
  value: string,
  challenge: number[],
  expectedType: string,
  env: Env,
): void {
  const data: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      decodeBytes(value),
    ),
  );
  if (!data || typeof data !== "object") throw new Error("Invalid client data");
  const cd = data as Record<string, unknown>;
  if (
    cd.type !== expectedType ||
    cd.origin !== origin(env) ||
    typeof cd.challenge !== "string" ||
    encodeBytes(decodeBytes(cd.challenge)) !== encodeBytes(challenge)
  )
    throw new Error("Invalid client data");
  if (cd.crossOrigin !== undefined && typeof cd.crossOrigin !== "boolean")
    throw new Error("Invalid crossOrigin");
}
export function startRegistration(
  env: Env,
  userId: Uint8Array,
  username: string,
  displayName: string,
  existing: Uint8Array[] = [],
): { publicKey: Record<string, unknown>; state: RegistrationState } {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const publicKey: Record<string, unknown> = {
    challenge: encodeBytes(challenge),
    rp: { id: rpId(env), name: "moeSegFault" },
    user: {
      id: encodeBytes(userId),
      name: username,
      display_name: displayName,
    },
    pub_key_cred_params: [{ type: "public-key", alg: -7 }],
    timeout: 60000,
    authenticator_selection: {
      resident_key: "required",
      require_resident_key: true,
      user_verification: "required",
    },
    attestation: "none",
  };
  if (existing.length)
    publicKey.exclude_credentials = existing.map((id) => ({
      type: "public-key",
      id: encodeBytes(id),
    }));
  return {
    publicKey,
    state: {
      challenge: [...challenge],
      user_id: [...userId],
      created_at: seconds(),
    },
  };
}
export function startAuthentication(
  env: Env,
  allowed: Uint8Array[] = [],
  userHandle?: Uint8Array,
): { publicKey: Record<string, unknown>; state: AuthenticationState } {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const publicKey: Record<string, unknown> = {
    challenge: encodeBytes(challenge),
    rp_id: rpId(env),
    timeout: 60000,
    user_verification: "required",
  };
  if (allowed.length)
    publicKey.allow_credentials = allowed.map((id) => ({
      type: "public-key",
      id: encodeBytes(id),
    }));
  return {
    publicKey,
    state: {
      challenge: [...challenge],
      allow_credentials: allowed.map((id) => [...id]),
      created_at: seconds(),
      user_handle: userHandle ? [...userHandle] : null,
    },
  };
}
interface AuthenticatorData {
  rpHash: Uint8Array;
  flags: number;
  counter: number;
  id?: Uint8Array;
  publicKey?: Uint8Array;
  aaguid?: Uint8Array;
}
function map(value: CBORType): Map<string | number, CBORType> {
  if (!(value instanceof Map)) throw new Error("Expected CBOR map");
  return value;
}
function cborBytes(value: CBORType): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected CBOR bytes");
  return value;
}
function authData(raw: Uint8Array): AuthenticatorData {
  if (raw.length < 37) throw new Error("Truncated authenticator data");
  const result: AuthenticatorData = {
    rpHash: raw.slice(0, 32),
    flags: raw[32]!,
    counter: new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(
      33,
      false,
    ),
  };
  let pointer = 37;
  if (result.flags & 64) {
    if (raw.length < 55) throw new Error("Truncated credential");
    result.aaguid = raw.slice(37, 53);
    const length = (raw[53]! << 8) | raw[54]!;
    if (length > 1023 || raw.length < 55 + length)
      throw new Error("Truncated credential");
    result.id = raw.slice(55, 55 + length);
    pointer = 55 + length;
    const [, size] = decodePartialCBOR(raw, pointer);
    result.publicKey = raw.slice(pointer, pointer + size);
    pointer += size;
  }
  if (result.flags & 128 && raw.length > pointer)
    decodePartialCBOR(raw, pointer);
  return result;
}
function coseKey(raw: Uint8Array): Map<string | number, CBORType> {
  const key = map(decodePartialCBOR(raw, 0)[0]);
  const kind = key.get(1),
    alg = key.get(3),
    curve = key.get(-1),
    x = cborBytes(key.get(-2));
  if (
    kind === 2 &&
    alg === -7 &&
    curve === 1 &&
    x.length === 32 &&
    cborBytes(key.get(-3)).length === 32
  )
    return key;
  if (kind === 1 && alg === -8 && curve === 6 && x.length === 32) return key;
  throw new Error("Unsupported COSE key");
}
function concatenate(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0),
  );
  let pointer = 0;
  for (const part of parts) {
    result.set(part, pointer);
    pointer += part.length;
  }
  return result;
}
async function validateAuthData(
  env: Env,
  data: AuthenticatorData,
): Promise<void> {
  if (
    !(data.flags & 1) ||
    !(data.flags & 4) ||
    !timingSafeEqual(data.rpHash, await sha256(rpId(env)))
  )
    throw new Error("Invalid authenticator data");
}
function attestationCertificate(
  der: Uint8Array,
  aaguid: Uint8Array | undefined,
  checkAaguid: boolean,
): Uint8Array<ArrayBuffer> {
  const certificate = getCertificateInfo(new Uint8Array(der)).parsedCertificate
    .tbsCertificate;
  const spki = certificate.subjectPublicKeyInfo,
    point = new Uint8Array(spki.subjectPublicKey);
  if (
    spki.algorithm.algorithm !== "1.2.840.10045.2.1" ||
    point.length !== 65 ||
    point[0] !== 4
  )
    throw new Error("Unsupported attestation certificate key");
  if (checkAaguid) {
    const extension = certificate.extensions?.find(
      (item) => item.extnID === "1.3.6.1.4.1.45724.1.1.4",
    );
    if (extension) {
      const value = new Uint8Array(
        extension.extnValue.buffer,
        extension.extnValue.byteOffset,
        extension.extnValue.byteLength,
      );
      if (
        value.length !== 18 ||
        value[0] !== 4 ||
        value[1] !== 16 ||
        !aaguid ||
        !timingSafeEqual(value.slice(2), aaguid)
      )
        throw new Error("Attestation AAGUID mismatch");
    }
  }
  // Preserve the existing internal-consistency policy: no root-store, validity, or issuer-policy checks.
  return new Uint8Array(
    encodeCBOR(
      new Map<number, CBORType>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, point.slice(1, 33)],
        [-3, point.slice(33)],
      ]),
    ),
  );
}
async function verifyWithKey(
  key: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<void> {
  coseKey(key);
  if (
    !(await verifySignature({
      credentialPublicKey: new Uint8Array(key),
      data: new Uint8Array(message),
      signature: new Uint8Array(signature),
    }))
  )
    throw new Error("Bad credential signature");
}
export async function verifyRegistration(
  env: Env,
  state: RegistrationState,
  wire: RegistrationCredentialWire,
): Promise<PasskeyCredential> {
  checkState(state);
  checkWire(wire);
  checkClientData(
    wire.response.client_data_json,
    state.challenge,
    "webauthn.create",
    env,
  );
  const attestation = map(
    decodePartialCBOR(decodeBytes(wire.response.attestation_object), 0)[0],
  );
  const raw = cborBytes(attestation.get("authData")),
    data = authData(raw);
  await validateAuthData(env, data);
  if (!data.id || !data.publicKey || !data.aaguid)
    throw new Error("Missing attested credential");
  const key = coseKey(data.publicKey),
    fmt = attestation.get("fmt");
  const hash = await sha256(decodeBytes(wire.response.client_data_json));
  if (fmt === "packed" || fmt === "fido-u2f") {
    const statement = map(attestation.get("attStmt"));
    const signature = cborBytes(statement.get("sig")),
      chain = statement.get("x5c");
    if (fmt === "packed" && chain === undefined) {
      if (statement.get("alg") !== key.get(3))
        throw new Error("Attestation algorithm mismatch");
      await verifyWithKey(data.publicKey, concatenate(raw, hash), signature);
    } else {
      if (
        !Array.isArray(chain) ||
        !chain.length ||
        !chain.every((item) => item instanceof Uint8Array)
      )
        throw new Error("Missing attestation certificate");
      if (fmt === "packed" && statement.get("alg") !== -7)
        throw new Error("Unsupported certificate algorithm");
      const certKey = attestationCertificate(
        cborBytes(chain[0]),
        data.aaguid,
        fmt === "packed",
      );
      let message = concatenate(raw, hash);
      if (fmt === "fido-u2f") {
        if (key.get(3) !== -7) throw new Error("Unsupported U2F credential");
        message = concatenate(
          new Uint8Array([0]),
          data.rpHash,
          hash,
          data.id,
          new Uint8Array([4]),
          cborBytes(key.get(-2)),
          cborBytes(key.get(-3)),
        );
      }
      await verifyWithKey(certKey, message, signature);
    }
  } else if (fmt !== "none") throw new Error("Unsupported attestation format");
  return {
    id: data.id,
    public_key_cose: data.publicKey,
    counter: data.counter,
    transports: [...new Set(wire.response.transports || [])].sort(),
    aaguid: data.aaguid,
  };
}
export async function verifyAuthentication(
  env: Env,
  state: AuthenticationState,
  wire: AuthenticationCredentialWire,
  credential: PasskeyCredential,
): Promise<{ newCounter: number }> {
  checkState(state);
  checkWire(wire);
  checkClientData(
    wire.response.client_data_json,
    state.challenge,
    "webauthn.get",
    env,
  );
  if (
    wire.id !== encodeBytes(credential.id) ||
    (state.allow_credentials.length &&
      !state.allow_credentials.some((id) => encodeBytes(id) === wire.id))
  )
    throw new Error("Credential is not allowed");
  if (
    state.user_handle &&
    wire.response.user_handle != null &&
    !timingSafeEqual(decodeBytes(wire.response.user_handle), state.user_handle)
  )
    throw new Error("User handle mismatch");
  const raw = decodeBytes(wire.response.authenticator_data),
    data = authData(raw);
  await validateAuthData(env, data);
  await verifyWithKey(
    credential.public_key_cose,
    concatenate(raw, await sha256(decodeBytes(wire.response.client_data_json))),
    decodeBytes(wire.response.signature),
  );
  if (
    (data.counter !== 0 || credential.counter !== 0) &&
    data.counter <= credential.counter
  )
    throw new Error("Credential counter replay");
  return { newCounter: data.counter };
}
