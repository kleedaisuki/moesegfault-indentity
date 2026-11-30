export interface Env {
    DB: D1Database;
    AUDIT_ARCHIVE: R2Bucket;
    AVATARS: R2Bucket;
    NOTIFICATIONS: {
        fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
        [name: string]: unknown;
    };
    [name: string]: unknown;
}
export interface Context {
    request: Request;
    env: Env;
    params: Record<string, string>;
    correlationId: string;
}
export type Handler = (context: Context) => Promise<Response>;
