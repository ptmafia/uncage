/**
 * How a site's runs are confined on this computer (ledger X1): macOS Seatbelt, Linux bubblewrap,
 * Linux Landlock (via `landrun`), or `weak` (working directory and egress proxy only; Windows and
 * Linux without either), which the grant confirmation labels.
 */
export type SandboxKind = 'seatbelt' | 'bwrap' | 'landlock' | 'weak';
