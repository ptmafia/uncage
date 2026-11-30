import type { RunPermission } from '@uncage/react';

export type Locale = 'en' | 'zh-CN';

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * File size for chips and links: `512 B`, `1.2 KB`, `3.4 MB`. With `whole`, a whole number drops
 * its decimal (`25 MB`, for limits).
 */
export function formatBytes(n: number, o: { whole?: boolean } = {}): string {
  const fmt = (v: number) => (o.whole && Number.isInteger(v) ? String(v) : v.toFixed(1));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${fmt(n / 1024)} KB`;
  return `${fmt(n / (1024 * 1024))} MB`;
}

/** Ends a server message with punctuation so copy can follow it. */
const sentence = (s: string) => (/[.!?。！？]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

const en = {
  // Shell
  sessions: 'Sessions',
  newSession: 'New session',
  untitled: 'New session',
  noSessions: 'No sessions yet',
  sessionListLabel: 'Session list',
  ago: (ms: number) => {
    const m = Math.floor(ms / 60_000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  },
  // Runtime
  runtimeLabel: 'Runtime',
  runtimeReady: 'Ready',
  runtimeSignIn: 'Sign-in needed',
  runtimeOff: 'Unavailable',
  noRuntimes: 'This computer reports no runtimes.',
  runtimeUnknown: 'Runtime status unknown',
  runtimeUnknownHint: "This computer's Uncage agent doesn't report its runtimes. Update it to see what is available.",
  runtimeAwaiting: 'Its runtimes show here once the Uncage agent on it starts.',
  runtimeUnavailable: (name: string) => `${name} isn't available on this computer.`,
  runtimeMissing: (name: string) => `${name} isn't on this computer.`,
  weakerIsolation: 'Weaker isolation on this computer',
  weakerIsolationHint: 'Runs here are limited to their folder and network proxy, without a full OS sandbox.',
  // Empty state
  startWith: (name: string) => `Start a session with ${name}`,
  starterPrompts: 'Try asking',
  // Messages
  messagesLabel: 'Conversation',
  thinking: 'Thinking…',
  elapsed: (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${pad2(s % 60)}s`;
  },
  // Tool steps
  steps: (n: number, time: string) => `${n} ${n === 1 ? 'step' : 'steps'} · ${time}`,
  stepRunning: 'Running',
  stepWaiting: 'Waiting for you',
  stepDone: 'Done',
  stepFailed: 'Failed',
  stepDeclined: 'You declined',
  fullOutput: (size: string) => `Full output (${size})`,
  // Approval
  approvalTitle: (title: string) => `Needs your OK: ${title}`,
  details: 'Details',
  approvalNote: "Nothing runs until you respond.",
  deny: 'Deny',
  allowOnce: 'Allow once',
  approved: 'Allowed',
  denied: (title: string) => `Denied — ${title}`,
  expired: 'Approval expired',
  decided: (state: string) => `Decided: ${state}`,
  // Composer
  composerLabel: 'Message',
  placeholder: (name: string, canAttach: boolean) => (canAttach ? `Message ${name}, attach files…` : `Message ${name}…`),
  send: 'Send',
  stop: 'Stop',
  runActive: 'A run is in progress',
  sessionStarting: (computer: string) => `Starting the session on ${computer}…`,
  sessionFailed: "This session couldn't start on its computer.",
  startWaiting: (computer: string) => `Waiting for ${computer} to start the session…`,
  startTimeout: (computer: string) => `${computer} hasn't started the session yet, so your message wasn't sent. Retry to send it once the computer is back.`,
  startLate: (computer: string) => `${computer} has started the session now. Your message wasn't sent yet.`,
  startFailed: (computer: string) => `${computer} couldn't start the session, so your message wasn't sent. Retry starts a new session with the same message.`,
  startSettings: (reason: string) => `The chosen model or effort couldn't be applied, so your message wasn't sent${reason ? ` (${reason})` : ''}.`,
  // Composer settings
  labelled: (title: string, value: string) => `${title}: ${value}`,
  modelTitle: 'Model',
  effortTitle: 'Effort',
  permissionTitle: 'Permissions',
  defaultOption: 'Default',
  defaultHint: "The runtime's own default",
  appliesNextRun: 'Applies to the next run',
  efforts: {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra high',
    max: 'Max',
    minimal: 'Minimal',
  } as Record<string, string>,
  effortHints: {
    low: 'Fastest, least thinking',
    medium: 'Balanced',
    high: 'Thinks harder',
    xhigh: 'Thinks much harder',
    max: 'Deepest thinking, slowest',
    minimal: 'Barely thinks',
  } as Record<string, string>,
  permissions: {
    read: 'Read only',
    write: 'Edit files',
    grant: 'Full access',
  } satisfies Record<RunPermission, string>,
  permissionHints: {
    read: 'Reads files; asks before changing anything',
    write: 'Edits files in its folder; asks before commands',
    grant: 'Does anything this computer allowed for this site, without asking',
  } satisfies Record<RunPermission, string>,
  notExact: 'not exact',
  notExactHint: 'The runtime has no exact match for this tier: it runs under a stricter mode, or its own rules may let it act without asking.',
  grantConfirm: 'The agent will act without asking, within what this computer allowed for this site. Continue?',
  cancel: 'Cancel',
  enable: 'Enable',
  grantBanner: 'Full access is on: the agent acts without asking, within what this computer allowed.',
  settingReset: 'A setting was reset: the runtime no longer offers it',
  // Attachments
  attach: 'Attach files',
  attachUnsupported: (name: string) => `${name} doesn't accept attachments.`,
  removeAttachment: (name: string) => `Remove ${name}`,
  attachmentsLabel: 'Attachments',
  uploading: 'Uploading',
  uploadFailed: 'Upload failed',
  dropToAttach: 'Drop files to attach',
  rejectedType: (name: string) => `Unsupported file type: ${name}`,
  rejectedSize: (name: string, max: string) => `File too large (max ${max}): ${name}`,
  rejectedCount: (name: string, max: number) => `At most ${max} attachments per message: ${name}`,
  openImage: (name: string) => `Open ${name} in a new tab`,
  // Voice
  micStart: 'Voice input',
  micStop: 'Stop voice input',
  speechNotice: "Audio is processed by your browser vendor's speech service.",
  micError: (code: string) =>
    code === 'not-allowed' || code === 'service-not-allowed'
      ? 'Microphone access was blocked. Allow it in the browser to dictate.'
      : code === 'no-speech'
        ? 'No speech was detected.'
        : `Voice input stopped (${code}).`,
  // Running sessions
  runningCount: (n: number) => `${n} running from this visit`,
  runningSessions: 'Running sessions from this visit',
  waitingState: 'Waiting for you',
  // Run status
  running: 'Running',
  queued: 'Starting',
  waitingForYou: (n: number) => `${n} waiting for you`,
  runDone: (time: string) => `Done · ${time}`,
  runIncomplete: 'Incomplete — some of this run\'s output was lost. Send again to retry.',
  runFailed: (msg: string) => (msg ? `Failed — ${sentence(msg)} Send again to retry.` : 'Failed. Send again to retry.'),
  runCancelled: 'Stopped — you cancelled this run.',
  // Connection
  reconnecting: 'Reconnecting… new output will appear when the connection is back.',
  offline: 'Offline — updates are paused.',
  streamFailed: (msg: string) => `Updates stopped — ${sentence(msg)}`,
  dismiss: 'Dismiss',
  retry: 'Retry',
  // Computers
  connectTitle: 'Connect your computer',
  connectSubtitle: 'Run one command on the computer you want to use. This site opens in its browser to confirm, and the computer asks you before anything runs.',
  connectOneCommand: 'Run this on your computer',
  connectOneCommandNote: 'Needs the Uncage CLI on that computer. You confirm in the browser it opens, signed in as you.',
  connectInstallFirst: 'No Uncage CLI there yet? Install it first:',
  connectOneClick: 'Already use Uncage on this computer? Connect in one click',
  connectOneClickHint: 'Your browser will ask to open Uncage.',
  osTabs: 'Operating system',
  osUnix: 'macOS / Linux',
  osWindows: 'Windows',
  windowsNotOffered: "This site doesn't offer a Windows command.",
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Copy failed — select the text',
  copyCommand: (cmd: string) => `Copy command: ${cmd}`,
  loadingCommands: 'Loading the command…',
  siteLoadFailed: (msg: string) => `Couldn't load the command: ${msg}`,
  waitingForComputer: 'Waiting for your computer…',
  computerConnected: (name: string) => `Connected: ${name}`,
  noBrowserTitle: 'That computer has no browser (SSH server, CI, WSL)?',
  // Headless (ticket)
  headlessTitle: 'Connect a headless computer',
  headlessBody: "For an SSH server, a CI runner, WSL or a remote dev machine that can't open a browser. You get a one-time command to run there.",
  headlessRun: 'Run this on the headless computer:',
  headlessExpiresIn: (left: string) => `Expires in ${left}`,
  headlessSingleUse: 'Works once.',
  headlessWaiting: 'Waiting for the computer…',
  headlessExpired: 'This command expired without being used. Nothing was connected.',
  headlessExpiredChecking: 'This command expired. Checking whether a computer connected just before…',
  headlessNew: 'Create a new command',
  headlessFailed: (msg: string) => `Couldn't create a command: ${msg}`,
  newMachineTitle: 'New computer connected',
  newMachineJustNow: 'connected just now.',
  notYou: 'Not you?',
  disconnect: 'Disconnect',
  disconnected: (name: string) => `${name} was disconnected. Its access to this site has ended.`,
  disconnectFailed: (msg: string) => `Couldn't disconnect: ${msg}`,
  // Pair page
  pairTitle: 'Connect this computer',
  pairIntro: 'The computer that opened this page asks to connect to',
  pairSignedInAs: (who: string) => `Signed in as ${who}`,
  pairSwitch: 'Switch account',
  pairAccountUnknown: "This site didn't say which account you're signed in as. Make sure it is yours before connecting.",
  pairBadRedirect: 'The site answered with an unexpected address, so this page did not open it. Nothing was sent to your computer.',
  pairSignIn: 'Sign in',
  pairLoading: 'Checking the request…',
  pairAllowTitle: 'What this site can ask the computer to do',
  pairFiles: 'Files',
  pairFilesWorkspace: 'Its own workspace folder',
  pairNetwork: 'Network',
  pairNetworkNone: 'No network access',
  pairShell: 'Shell',
  pairShellNone: 'No shell commands',
  pairShellWorkspace: 'Inside its workspace folder',
  pairTools: 'Site tools',
  pairSkills: 'Skills',
  pairNone: 'None',
  pairMaxPermission: 'At most',
  pairConfirmNote: 'The computer shows this list again and asks you to confirm before anything runs.',
  pairConnect: 'Connect this computer',
  pairApproved: 'Approved. Finishing on your computer…',
  pairCancelled: 'Nothing was connected. You can close this tab; stop the command on the computer with Ctrl+C.',
  // Machine list
  machinesTitle: 'Your computers',
  noMachines: 'No computers connected yet.',
  machineGone: 'That computer is no longer connected to your account.',
  viaLoopback: 'Connected from its browser',
  viaTicket: 'Connected with a ticket',
  via: (v: string) => `Connected via ${v}`,
  machineAdded: (date: string) => `Added ${date}`,
  grantAccepted: 'Access confirmed',
  grantPending: 'Waiting for confirmation',
  grantPendingHint: (origin: string) => `This site asks for more access. Run \`uncage sites accept ${origin}\` on this computer to confirm it.`,
  grantNone: 'Not confirmed yet',
  grantNoneHint: "The computer hasn't confirmed this site's access yet.",
  runtimesLabel: 'Runtimes',
  disconnectConfirm: (name: string) => `Disconnect ${name}?`,
  disconnectConfirmBody: 'It loses access to this site at once. To use it again, connect it again.',
  done: 'Done',
  machineLabel: 'Computer',
  machinePicker: 'Choose a computer',
  machineOnline: 'Online',
  machineOffline: (ago: string) => `Offline · seen ${ago}`,
  machineAwaiting: 'Not connected yet',
  machineStatus: (name: string, online: boolean, awaitingAgent?: boolean) => `Computer: ${name} (${online ? 'online' : awaitingAgent ? 'Not connected yet' : 'offline'})`,
  connectAnother: 'Connect another computer…',
  osName: (os: string) => ({ darwin: 'macOS', linux: 'Linux', win32: 'Windows' } as Record<string, string>)[os] ?? os,
  computerOffline: 'Your computer is offline. Waiting for it to reconnect…',
  noComputer: 'Connect your computer to start.',
  sessionCreating: 'Creating your session…',
  // Errors (by `UncageClientError.code`; unknown codes show the server message)
  errors: {
    unauthorized: 'You are signed out. Sign in again and reload.',
    not_found: "This wasn't found. It may have been removed.",
    session_busy: 'This session is busy with a run. Wait for it to finish or stop it, then send again.',
    approval_already_decided: 'This approval was already handled.',
    run_not_active: 'This run has already ended.',
    runtime_unavailable: "The runtime isn't available on this computer.",
    auth_required: 'The runtime needs you to sign in on that computer.',
    policy_denied: "This site's settings don't allow this.",
    grant_denied: "This computer hasn't allowed this for this site.",
    grant_pending: 'This computer has not confirmed the change yet.',
    rate_limited: 'Too many requests. Wait a moment and try again.',
    internal: 'Something went wrong on the server. Try again in a moment.',
    file_too_large: 'The file is too large.',
    network_error: "Can't reach the server. Check your connection, then retry.",
    timeout: 'The server took too long to answer. Try again.',
  } as Record<string, string>,
  uploadFailedReason: (name: string, reason: string) => `${name} failed to upload: ${reason}`,
};

export type Strings = typeof en;

/** Chinese: the 0.4 translations that still apply; strings new in 1.0 fall back to English. */
const zhCN: Strings = {
  ...en,
  sessions: '会话',
  newSession: '新建会话',
  untitled: '新会话',
  noSessions: '还没有会话',
  sessionListLabel: '会话列表',
  ago: (ms: number) => {
    const m = Math.floor(ms / 60_000);
    if (m < 1) return '刚刚';
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时前`;
    return `${Math.floor(h / 24)} 天前`;
  },
  runtimeLabel: '运行时',
  runtimeReady: '可用',
  runtimeSignIn: '需要登录',
  runtimeUnavailable: (name: string) => `${name} 现在用不了。`,
  startWith: (name: string) => `和 ${name} 开始会话`,
  starterPrompts: '可以这样问',
  messagesLabel: '对话',
  thinking: '正在思考…',
  elapsed: (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${pad2(s % 60)} 秒`;
  },
  steps: (n: number, time: string) => `${n} 步 · ${time}`,
  stepRunning: '进行中',
  stepWaiting: '等你确认',
  stepDone: '完成',
  stepFailed: '没成功',
  stepDeclined: '你拒绝了',
  approvalTitle: (title: string) => `需要你确认：${title}`,
  details: '查看详情',
  deny: '拒绝',
  allowOnce: '允许执行',
  approved: '已允许',
  denied: (title: string) => `没继续：你拒绝了「${title}」`,
  expired: '确认已过期',
  composerLabel: '消息',
  placeholder: (name: string, canAttach: boolean) => (canAttach ? `给 ${name} 发消息，可添加附件…` : `给 ${name} 发消息…`),
  send: '发送',
  stop: '停止',
  runActive: '正在运行',
  labelled: (title: string, value: string) => `${title}：${value}`,
  modelTitle: '模型',
  effortTitle: '推理强度',
  permissionTitle: '权限',
  defaultOption: '默认',
  appliesNextRun: '下一次运行生效',
  efforts: { ...en.efforts, low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' },
  effortHints: { ...en.effortHints, low: '最快，思考最少', medium: '均衡', high: '想得更深', xhigh: '想得更深入', max: '思考最深，最慢' },
  cancel: '取消',
  enable: '开启',
  settingReset: '某项设置已重置：运行时不再提供该选项',
  attach: '添加附件',
  removeAttachment: (name: string) => `移除 ${name}`,
  attachmentsLabel: '附件',
  uploading: '上传中',
  uploadFailed: '上传失败',
  dropToAttach: '松开以添加附件',
  rejectedType: (name: string) => `不支持的文件类型：${name}`,
  rejectedSize: (name: string, max: string) => `文件太大（上限 ${max}）：${name}`,
  rejectedCount: (name: string, max: number) => `每条消息最多 ${max} 个附件：${name}`,
  openImage: (name: string) => `在新标签页打开 ${name}`,
  micStart: '语音输入',
  micStop: '停止语音输入',
  speechNotice: '语音由浏览器厂商的语音服务处理。',
  micError: (code: string) =>
    code === 'not-allowed' || code === 'service-not-allowed'
      ? '麦克风权限被拦截了，请在浏览器里允许后再试。'
      : code === 'no-speech'
        ? '没有听到声音。'
        : `语音输入已停止（${code}）。`,
  runningCount: (n: number) => `${n} 个本次访问的会话正在运行`,
  runningSessions: '本次访问中正在运行的会话',
  waitingState: '等你处理',
  running: '运行中',
  queued: '正在启动',
  waitingForYou: (n: number) => `${n} 项等你处理`,
  runDone: (time: string) => `完成 · 用时 ${time}`,
  runFailed: (msg: string) => (msg ? `没成功：${sentence(msg)} 可以重新发送。` : '没成功。可以重新发送。'),
  runCancelled: '已停止：你取消了这次运行。',
  reconnecting: '正在重新连接… 连上后会继续显示新的输出。',
  dismiss: '关闭',
  retry: '重试',
  connectTitle: '连接你的电脑',
  connectSubtitle: '在要使用的电脑上运行一条命令。它会在浏览器里打开本网站让你确认，电脑在执行任何操作前也会先征求你的同意。',
  connectOneCommand: '在你的电脑上运行这条命令',
  connectOneCommandNote: '需要那台电脑上已装有 Uncage CLI。在它打开的浏览器里以你的账号确认即可。',
  connectInstallFirst: '那台电脑还没有 Uncage CLI？先安装：',
  connectOneClick: '这台电脑已在使用 Uncage？一键连接',
  connectOneClickHint: '浏览器会询问是否打开 Uncage。',
  osTabs: '操作系统',
  windowsNotOffered: '此网站未提供 Windows 命令。',
  copy: '复制',
  copied: '已复制',
  copyFailed: '复制失败，请手动选择文本',
  copyCommand: (cmd: string) => `复制命令：${cmd}`,
  loadingCommands: '正在获取命令…',
  waitingForComputer: '等待你的电脑上线…',
  computerConnected: (name: string) => `已连接：${name}`,
  noBrowserTitle: '那台电脑没有浏览器（SSH 服务器、CI、WSL）？',
  done: '完成',
  machineLabel: '电脑',
  machinePicker: '选择电脑',
  machineOnline: '在线',
  machineOffline: (ago: string) => `离线 · ${ago}在线`,
  machineStatus: (name: string, online: boolean, awaitingAgent?: boolean) => `电脑：${name}（${online ? '在线' : awaitingAgent ? '尚未连接' : '离线'}）`,
  connectAnother: '连接另一台电脑…',
  computerOffline: '你的电脑离线了，等待重新连接…',
  noComputer: '先连接你的电脑再开始。',
  errors: {
    ...en.errors,
    session_busy: '这个会话正在运行，等它结束或先停止，再发送。',
    approval_already_decided: '这个确认已经处理过了。',
    runtime_unavailable: '运行时现在用不了。',
    auth_required: '运行时需要登录。',
    rate_limited: '请求太频繁了，稍等一下再试。',
    internal: '服务出错了，请稍后重试。',
  },
  uploadFailedReason: (name: string, reason: string) => `「${name}」上传失败：${reason}`,
};

export const STRINGS: Record<Locale, Strings> = { en, 'zh-CN': zhCN };

/** The label of an effort level: known ones translated, any other shown as the runtime named it. */
export const effortLabel = (t: Strings, e: string): string => t.efforts[e] ?? e;

/**
 * The user-facing text for an error (`UncageClientError` or an `ErrorBody`): a localized message for
 * known codes, else the server's message as sent.
 */
export function errorText(t: Strings, err: { code: string; message: string; status?: number }): { message: string } {
  // `unauthorized` is "signed out" only as a 401; a 403 (e.g. a cross-origin refusal) says what it is.
  if (err.code === 'unauthorized' && err.status !== undefined && err.status !== 401) return { message: err.message };
  return { message: t.errors[err.code] ?? err.message };
}

/** The user-facing text of anything thrown: an `UncageClientError` by its code, else its message. */
export function errorMessage(t: Strings, e: unknown): string {
  const err = e as { code?: unknown; message?: unknown; status?: unknown } | null;
  if (err && typeof err.code === 'string') {
    return errorText(t, { code: err.code, message: typeof err.message === 'string' ? err.message : '', ...(typeof err.status === 'number' ? { status: err.status } : {}) }).message;
  }
  return err && typeof err.message === 'string' ? err.message : String(e);
}
