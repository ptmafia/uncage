/** Where the hub reports things it tolerated (skipped reports, failed bus hints). */
export type HubLogger = { warn(msg: string, data?: unknown): void };

export const silentLogger: HubLogger = { warn() {} };
