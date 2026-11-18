export { silentLogger, type AgentLogger } from './logger.js';
export { agentDir, siteDir, siteKey } from './paths.js';
export { SiteState, type SessionRef } from './state.js';
export { AuditLog, readAudit, type AuditEntry } from './audit.js';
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
  type GrantDecision,
  type GrantGuard,
} from './grants.js';
// Phase-2 internal runtime interface: UNSTABLE. Phase 3 replaces every export in this block with
// the neutral `Runtime` contract in @uncage/protocol. Exported only for @uncage/testkit.
export {
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  importRuntime,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type HostedRuntime,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type HostedRuntimeProbe,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type HostRunInput,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type HostRunContext,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type HostRuntimeEvent,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type SiteToolOutcome,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type RuntimeSource,
  /** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
  type RuntimeInfo,
} from './runtime/types.js';
/** Phase-2 internal runtime interface (unstable): replaced by the protocol `Runtime` contract in phase 3. */
export { RuntimeRegistry } from './runtime/registry.js';
export {
  /** Phase-2 internal runtime interface (unstable): its runtime seam is replaced by the protocol `Runtime` contract in phase 3. */
  RuntimeHost,
  type ReportSink,
  type StartRunArgs,
  type AuditDetail,
} from './runtime/host.js';
export { processCommand, type CommandDeps } from './commands.js';
export { SiteLink, type SiteLinkOptions, type SiteOptions, type SiteStatus } from './site-link.js';
export { createAgent, AGENT_VERSION, type Agent, type AgentOptions } from './agent.js';
