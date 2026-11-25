export { silentLogger, type AgentLogger } from './logger.js';
export { agentDir, grantFile, grantsDir, runtimeStateDir, secretsDir, siteDir, siteKey, workspaceDir } from './paths.js';
export { SiteState, type SessionRef } from './state.js';
export { AuditLog, readAudit, type AuditEntry, type AuditInput } from './audit.js';
export {
  Outbox,
  DROPPABLE_EVENT_TYPES,
  TERMINAL_RUN_EVENTS,
  type OutgoingReport,
  type DistributiveOmit,
} from './outbox.js';
export {
  TransportError,
  httpTransport,
  wsTransport,
  autoTransport,
  defaultWsUrl,
  type AgentTransport,
  type TokenSource,
  type TransportErrorKind,
  type HttpTransportOptions,
  type WsTransportOptions,
  type AutoTransportOptions,
} from './transport/index.js';
export {
  unrestrictedGrantGuard,
  type GrantAction,
  type GrantContext,
  type GrantDecision,
  type GrantGuard,
  type RuntimeActionRequest,
  type RuntimeActionTarget,
} from './grants.js';
export { SIGNING_KEY_ACCOUNT, loadSigningKey, type SigningKey } from './trust/signing.js';
export { GrantStore, type Grant, type GrantInvalidReason, type PendingManifest } from './trust/grant-store.js';
export { createGrantGuard, type GrantGuardOptions, type SiteGrantGuard } from './trust/guard.js';
export { DEFAULT_PORT, effectiveAllow, hostAllowed, splitAuthority } from './trust/hosts.js';
export { pathInWorkspace } from './trust/paths-check.js';
export {
  PROXY_MAX_CONNECTIONS,
  PROXY_MAX_HEADER_BYTES,
  PROXY_RESOLVE_TIMEOUT_MS,
  isBlockedAddress,
  startEgressProxy,
  type EgressDecision,
  type EgressProxy,
  type EgressProxyOptions,
} from './proxy/proxy.js';
export type { SandboxKind } from './trust/types.js';
export {
  DEFAULT_HUB_PATH,
  editDistance,
  registrableDomain,
  siteIdentity,
  skeleton,
  type IdentityWarning,
  type SiteIdentity,
} from './trust/identity.js';
export { grantText, type ConfirmLocale, type GrantText, type GrantTextInput, type GrantTextRuntime } from './trust/confirm-text.js';
export {
  DIALOG_TIMEOUT_S,
  defaultExec,
  dialogBody,
  kdialogText,
  powershellScript,
  showGrantDialog,
  type DialogAnswer,
  type DialogDeps,
  type ExecFn,
} from './trust/confirm-dialog.js';
export { discoverSite, type DiscoveredSite } from './pairing/discovery.js';
export { PairError, type ConnectOptions, type ConnectResult, type PairErrorCode } from './pairing/connect.js';
export { LOOPBACK_TIMEOUT_MS, connectLoopback } from './pairing/loopback.js';
export { connectTicket } from './pairing/ticket.js';
export {
  acceptSite,
  listSites,
  loadSiteOptions,
  markSiteLocal,
  removeSite,
  revokeSite,
  sitesFile,
  type AcceptSiteOptions,
  type SiteEntry,
} from './pairing/sites.js';
export { confirmGrant, pickConfirmMode, type ConfirmDeps, type ConfirmMode, type ConfirmOutcome } from './trust/confirm.js';
export { importRuntime, type RuntimeSource } from './runtime/load.js';
export { RuntimeRegistry } from './runtime/registry.js';
export { ensureWorkspaceDir, PathTamperedError } from './runtime/run-dirs.js';
export {
  BASE_ENV_ALLOW,
  RunUnavailableError,
  defaultRunEnvironment,
  type RunEnvironment,
  type PreparedExec,
  type PrepareArgs,
  type Unavailable,
} from './runtime/environment.js';
export { checkWorkspaceDir, nodePlanFs, planSandbox, type PlanArgs, type PlanFs, type SandboxPlan } from './sandbox/plan.js';
export { SANDBOX_EXEC, SEATBELT_MACH_SERVICES, sbplString, seatbeltProfile, seatbeltWrap } from './sandbox/seatbelt.js';
export { detectSandbox, type CommandCheck, type DetectOptions } from './sandbox/detect.js';
export { BWRAP_STOP_SCRIPT, bwrapArgs, bwrapWrap, type BwrapOptions } from './sandbox/bwrap.js';
export { LANDLOCK_DEVICES, LANDRUN_ENV_SCRIPT, landrunArgs, landrunWrap } from './sandbox/landlock.js';
export { plantSentinels, type SandboxSentinels } from './sandbox/sentinels.js';
export { MINIMAL_ENV_MARKER, minimalAgentEnv, reexecWithMinimalEnv, type Execve, type ReexecOptions } from './sandbox/agent-env.js';
export {
  CLAUDE_KEYCHAIN_SERVICE,
  claudeKeychainBroker,
  type CredentialBroker,
  type CredentialLogin,
  type SecretRead,
} from './sandbox/credentials.js';
export {
  auditHost,
  describeSandbox,
  sandboxedRunEnvironment,
  sweepSocketDirs,
  SOCKET_DIR_PREFIX,
  type LinuxSandboxTools,
  type ManifestSource,
  type SandboxedRunEnvironment,
  type SandboxedRunEnvironmentOptions,
} from './sandbox/environment.js';
export { startSiteMcpServer } from './runtime/site-mcp.js';
export {
  RuntimeHost,
  type ReportSink,
  type StartRunArgs,
  type AuditDetail,
} from './runtime/host.js';
export { processCommand, type CommandDeps } from './commands.js';
export type { GrantPendingEvent, SiteLink, SiteLinkOptions, SiteOptions, SiteStatus } from './site-link.js';
export { createAgent, AGENT_VERSION, type Agent, type AgentOptions } from './agent.js';
export { agentLockFile, agentLockHolder, takeAgentLock } from './lock.js';
export { SPOOL_MAX_BYTES } from './files.js';
export {
  openSecretStore,
  keychainToken,
  tokenAccount,
  defaultSecretExec,
  FILE_STORE_WARNING,
  MAX_SECRET_LENGTH,
  SECRET_SERVICE,
  type KeychainTokenSource,
  type OpenSecretStoreOptions,
  type SecretExec,
  type SecretStore,
} from './secrets/index.js';
