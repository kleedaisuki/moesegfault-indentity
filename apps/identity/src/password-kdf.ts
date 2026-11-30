import module from "argon2-browser/dist/argon2-simd.wasm";

type Variant = "argon2d" | "argon2i" | "argon2id";

export interface Argon2Parameters {
  m: number;
  t: number;
  p: number;
  dkLen: number;
  version?: number;
}

// The exact npm version pins the Emscripten ABI for the reference Argon2 binary.
// See argon2-browser/dist/argon2.js for its export map and heap callbacks.
interface Argon2Exports extends WebAssembly.Exports {
  c: WebAssembly.Memory;
  d(): void;
  e(
    time: number, memory: number, lanes: number,
    password: number, passwordLength: number, salt: number, saltLength: number,
    hash: number, hashLength: number, encoded: number, encodedLength: number,
    variant: number, version: number,
  ): number;
  f(size: number): number;
  g(address: number): void;
}

function instantiate(): Argon2Exports {
  let wasm: Argon2Exports;
  const instance = new WebAssembly.Instance(module, { a: {
    a(destination: number, source: number, length: number): void {
      new Uint8Array(wasm.c.buffer).copyWithin(destination, source, source + length);
    },
    b(requestedSize: number): number {
      try {
        const bytes = (requestedSize >>> 0) - wasm.c.buffer.byteLength;
        if (bytes > 0) wasm.c.grow(Math.ceil(bytes / 65536));
        return 1;
      } catch {
        return 0;
      }
    },
  } });
  wasm = instance.exports as Argon2Exports;
  wasm.d();
  return wasm;
}

const variants: Record<Variant, number> = { argon2d: 0, argon2i: 1, argon2id: 2 };
let instance: Argon2Exports | undefined;

export function argon2Digest(
  password: Uint8Array, salt: Uint8Array, params: Argon2Parameters, variant: Variant = "argon2id",
): Uint8Array {
  const wasm = instance ??= instantiate();
  const size = password.length + salt.length + params.dkLen;
  const address = wasm.f(size);
  if (address === 0) throw new Error("Argon2 allocation failed");
  const saltAddress = address + password.length;
  const hashAddress = saltAddress + salt.length;

  // This call has no await points: concurrent requests never share live buffers.
  try {
    const heap = new Uint8Array(wasm.c.buffer);
    heap.set(password, address);
    heap.set(salt, saltAddress);
    const status = wasm.e(
      params.t, params.m, params.p,
      address, password.length, saltAddress, salt.length, hashAddress, params.dkLen,
      0, 0, variants[variant], params.version ?? 0x13,
    );
    if (status !== 0) throw new Error(`Argon2 failed: ${status}`);
    return new Uint8Array(wasm.c.buffer, hashAddress, params.dkLen).slice();
  } finally {
    new Uint8Array(wasm.c.buffer, address, size).fill(0);
    wasm.g(address);
  }
}
