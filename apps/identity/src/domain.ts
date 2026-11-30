const utf8 = new TextEncoder();
const control = /\p{Cc}/u;
export interface LifetimePolicy {
    transaction_seconds: number;
    recent_authentication_seconds: number;
    session_idle_seconds: number;
    session_absolute_seconds: number;
    authorization_code_seconds: number;
    access_token_seconds: number;
    refresh_token_seconds: number;
}
export const defaultLifetimePolicy: Readonly<LifetimePolicy> = Object.freeze({
    transaction_seconds: 300,
    recent_authentication_seconds: 300,
    session_idle_seconds: 43200,
    session_absolute_seconds: 2592000,
    authorization_code_seconds: 60,
    access_token_seconds: 300,
    refresh_token_seconds: 2592000,
});
export type PolicyErrorCode = 'username' | 'password' | 'email' | 'mobile' | 'pkce';
export class PolicyError extends Error {
    constructor(readonly code: PolicyErrorCode) { super(`Invalid ${code}`); }
}
// Rust str::trim follows Unicode White_Space; JS trim additionally removes BOM.
export const trimUnicode = (value: string): string => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
const asciiLowercase = (value: string): string => value.replace(/[A-Z]/g, character => character.toLowerCase());
export function normalizeUsername(input: string): string {
    const value = asciiLowercase(trimUnicode(input));
    if (!/^[a-z][a-z0-9_]{2,31}$/.test(value))
        throw new PolicyError('username');
    return value;
}
export function validatePassword(input: string): void {
    const length = [...input].length;
    if (length < 15 || length > 128 || control.test(input))
        throw new PolicyError('password');
}
export function normalizeEmail(input: string): string {
    const value = trimUnicode(input);
    const separator = value.lastIndexOf('@');
    const local = value.slice(0, separator);
    const domain = value.slice(separator + 1);
    if (utf8.encode(value).length > 254 || control.test(value) || separator < 1 ||
        utf8.encode(local).length > 64 || !domain.includes('.') || domain.startsWith('.') ||
        domain.endsWith('.') || !/^[A-Za-z0-9.-]+$/.test(domain))
        throw new PolicyError('email');
    return `${local}@${asciiLowercase(domain)}`;
}
const compactMobile = (value: string): string => value.replace(/[ ()-]/g, '');
export function normalizeMobile(callingCode: string, nationalNumber: string): string {
    const calling = trimUnicode(callingCode).replace(/^\++/, '');
    const national = compactMobile(nationalNumber);
    if (!/^[1-9][0-9]{0,2}$/.test(calling) || !/^[1-9][0-9]*$/.test(national) ||
        calling.length + national.length > 15)
        throw new PolicyError('mobile');
    return `+${calling}${national}`;
}
export type LoginIdentifier = Readonly<{
    kind: 'username' | 'email' | 'mobile';
    value: string;
}>;
export function parseLoginIdentifier(input: string): LoginIdentifier | null {
    try {
        if (input.includes('@'))
            return { kind: 'email', value: normalizeEmail(input) };
        const trimmed = trimUnicode(input);
        if (!trimmed.startsWith('+'))
            return { kind: 'username', value: normalizeUsername(input) };
        const value = compactMobile(trimmed);
        return /^\+[0-9]{5,15}$/.test(value) ? { kind: 'mobile', value } : null;
    }
    catch (error) {
        if (error instanceof PolicyError)
            return null;
        throw error;
    }
}
export function validatePkceS256(challenge: string): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge))
        throw new PolicyError('pkce');
}
export const redirectUriMatches = (requested: string, registered: readonly string[]): boolean => registered.includes(requested);
