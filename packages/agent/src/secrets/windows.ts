import { join } from 'node:path';
import { checkAccount, checkValue, readValue, isMissingCommand, SECRET_SERVICE, storeError, type SecretExec, type SecretStore } from './common.js';

/** Exit status of the script when the credential does not exist. */
const NOT_FOUND = 2;

/**
 * A fixed script (no secret in it) passed as `-EncodedCommand`. It reads one request line from
 * stdin, `get <target>`, `set <target> <base64 value>` or `delete <target>`, and answers `get` with
 * the base64 value on stdout. CredRead/CredWrite/CredDelete via P/Invoke, generic credentials,
 * persisted for the local machine (this user only).
 */
const SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class UncageCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWrite(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);
}
"@
$M = [System.Runtime.InteropServices.Marshal]
$req = [Console]::In.ReadToEnd().Trim().Split(' ')
$op = $req[0]; $target = $req[1]
if ($op -eq 'get') {
  $p = [IntPtr]::Zero
  if (-not [UncageCred]::CredRead($target, 1, 0, [ref]$p)) {
    $err = $M::GetLastWin32Error()
    if ($err -eq 1168) { exit 2 }
    [Console]::Error.Write("CredRead failed: $err"); exit 1
  }
  try {
    $c = $M::PtrToStructure($p, [type][UncageCred+CREDENTIAL])
    $bytes = New-Object byte[] $c.CredentialBlobSize
    if ($c.CredentialBlobSize -gt 0) { $M::Copy($c.CredentialBlob, $bytes, 0, $c.CredentialBlobSize) }
    [Console]::Out.Write([Convert]::ToBase64String($bytes))
  } finally { [UncageCred]::CredFree($p) }
  exit 0
}
if ($op -eq 'set') {
  $bytes = [Convert]::FromBase64String($req[2])
  $blob = $M::AllocHGlobal($bytes.Length)
  try {
    $M::Copy($bytes, 0, $blob, $bytes.Length)
    $c = New-Object UncageCred+CREDENTIAL
    $c.Type = 1; $c.TargetName = $target; $c.UserName = $target; $c.Persist = 2
    $c.CredentialBlobSize = $bytes.Length; $c.CredentialBlob = $blob
    if (-not [UncageCred]::CredWrite([ref]$c, 0)) {
      [Console]::Error.Write("CredWrite failed: " + $M::GetLastWin32Error()); exit 1
    }
  } finally { $M::FreeHGlobal($blob) }
  exit 0
}
if ($op -eq 'delete') {
  if (-not [UncageCred]::CredDelete($target, 1, 0)) {
    $err = $M::GetLastWin32Error()
    if ($err -eq 1168) { exit 0 }
    [Console]::Error.Write("CredDelete failed: $err"); exit 1
  }
  exit 0
}
[Console]::Error.Write("unknown request"); exit 1
`;

const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64');

function powershell(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.windir;
  return root ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
}

const ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED];

/**
 * Probe: true when PowerShell runs the CredMan script (a lookup of a probe target answers found or
 * not found); false only when PowerShell is not installed. Any other failure (timeout, CredRead
 * error) rejects: Credential Manager exists on every Windows and may hold our secrets.
 */
export async function windowsAvailable(run: SecretExec, env: NodeJS.ProcessEnv): Promise<boolean> {
  let r;
  try {
    r = await run(powershell(env), ARGS, `get ${SECRET_SERVICE}/uncage-probe\n`);
  } catch (e) {
    if (isMissingCommand(e)) return false;
    throw e;
  }
  if (r.code === 0 || r.code === NOT_FOUND) return true;
  throw storeError('CredRead probe', r);
}

/** Windows Credential Manager (target `dev.uncage.agent/<account>`) through PowerShell; values on stdin. */
export function windowsSecretStore(run: SecretExec, env: NodeJS.ProcessEnv): SecretStore {
  const exe = powershell(env);
  const target = (account: string) => `${SECRET_SERVICE}/${account}`;
  return {
    kind: 'credential-manager',
    warning: null,
    async get(account) {
      checkAccount(account);
      const r = await run(exe, ARGS, `get ${target(account)}\n`);
      if (r.code === NOT_FOUND) return null;
      if (r.code !== 0) throw storeError('CredRead', r);
      return readValue(Buffer.from(r.stdout.trim(), 'base64').toString('utf8'));
    },
    async set(account, value) {
      checkAccount(account);
      checkValue(value);
      const r = await run(exe, ARGS, `set ${target(account)} ${Buffer.from(value, 'utf8').toString('base64')}\n`);
      if (r.code !== 0) throw storeError('CredWrite', r);
    },
    async delete(account) {
      checkAccount(account);
      const r = await run(exe, ARGS, `delete ${target(account)}\n`);
      if (r.code !== 0) throw storeError('CredDelete', r);
    },
  };
}
