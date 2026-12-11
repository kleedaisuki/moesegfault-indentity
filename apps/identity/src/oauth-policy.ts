export function amailOfflineGrant(clientId: string): boolean {
    return clientId === 'amail-cli' || clientId === 'amail-cli-staging';
}

export function accessTokenLifetime(clientId: string, defaultLifetime: number): number {
    return amailOfflineGrant(clientId) ? 3600 : defaultLifetime;
}
