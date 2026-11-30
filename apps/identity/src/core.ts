export const now = (): number => Math.floor(Date.now() / 1000);
export const uuid = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    let time = BigInt(Date.now());
    for (let i = 5; i >= 0; i--) {
        bytes[i] = Number(time & 255n);
        time >>= 8n;
    }
    bytes[6] = (bytes[6]! & 15) | 0x70;
    bytes[8] = (bytes[8]! & 63) | 0x80;
    const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
export function json(data: unknown, status = 200, correlationId?: string, headers?: HeadersInit): Response {
    const result = new Headers(headers);
    if (!result.has('content-type'))
        result.set('content-type', 'application/json; charset=utf-8');
    result.set('cache-control', 'no-store');
    if (correlationId)
        result.set('x-moesegfault-correlation-id', correlationId);
    return new Response(status === 204 ? null : JSON.stringify(data), { status, headers: result });
}
export function problem(status: number, code: string, title: string, correlationId: string, detail?: string): Response {
    return json({ type: `https://identity.moesegfault.dev/problems/${code}`, title, status, error_code: code, correlation_id: correlationId, ...(detail ? { detail } : {}) }, status, correlationId, { 'content-type': 'application/problem+json' });
}
export class RequestError extends Error {
    constructor(public readonly status: number, message: string) { super(message); }
}
export async function readBytes(request: Request, maxBytes = 65536): Promise<Uint8Array> {
    if (Number(request.headers.get('content-length')) > maxBytes)
        throw new RequestError(413, 'Request body is too large');
    const reader = request.body?.getReader();
    if (!reader)
        return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            const result = await reader.read();
            if (result.done)
                break;
            length += result.value.length;
            if (length > maxBytes) {
                await reader.cancel();
                throw new RequestError(413, 'Request body is too large');
            }
            chunks.push(result.value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.length;
    }
    return body;
}
export async function readJson<T>(request: Request, maxBytes = 65536): Promise<T> {
    const bytes = await readBytes(request, maxBytes);
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as T;
    }
    catch {
        throw new RequestError(400, 'Invalid JSON request');
    }
}
export { secret } from './crypto';
export const dateTime = (seconds: number): string => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
