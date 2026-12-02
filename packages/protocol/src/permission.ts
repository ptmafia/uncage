/** Permission levels a run may be started with. Kept closed: an unknown level must not be guessed at. */
export const RUN_PERMISSIONS = ['read', 'write', 'grant'] as const;
export type RunPermission = (typeof RUN_PERMISSIONS)[number];
