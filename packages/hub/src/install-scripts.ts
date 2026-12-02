/**
 * The installers the hub serves at `GET <basePath>/install.sh` (macOS, Linux) and
 * `GET <basePath>/install.ps1` (Windows), ported from 0.4 and cut to what 1.0 needs (spec §6.5,
 * §14): check Node, `npm i -g @uncage/cli@<version>`, `uncage connect <site>` (a ticket in
 * `UNCAGE_TICKET` goes to `--ticket -` on stdin, never on a command line), `uncage service install`.
 * They never use sudo or admin rights and never install Node themselves (they say how).
 * Web-standard only (I7): plain strings, no Node APIs.
 */
import pkg from '../package.json' with { type: 'json' };

/** The `@uncage/cli` version the scripts install: the hub's own (they are released together). */
export const INSTALL_CLI_VERSION: string = pkg.version;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `origin` if it is a site origin a computer may connect to (`https://host[:port]`, or `http://` on
 * a loopback host), else throws. Nothing else (a path, a query, credentials) is ever substituted.
 */
export function installOrigin(origin: string): string {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new Error(`install scripts: "${origin}" is not a URL`);
  }
  if (u.origin !== origin) throw new Error(`install scripts: "${origin}" is not an origin (expected ${u.origin})`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new Error(`install scripts: "${origin}" must be https:// (http:// only on localhost)`);
  }
  return origin;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** POSIX shell single-quoted word. */
export const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
/** PowerShell single-quoted string. */
export const psQuote = (s: string): string => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;

const INSTALL_SH = String.raw`#!/usr/bin/env bash
# Uncage installer for macOS and Linux: connects this computer to @@SITE_LABEL@@.
#
#   curl -fsSL @@SCRIPT_URL@@ | bash
#   read -rs UNCAGE_TICKET; export UNCAGE_TICKET; curl -fsSL @@SCRIPT_URL@@ | bash
#       (a computer without a browser: paste the ticket; it stays out of your shell history)
#
# It checks Node.js (22.15 or newer; it tells you how to install it when it is missing), runs
#   npm install -g @uncage/cli@@@CLI_VERSION@@
# (into ~/.npm-global when npm's global folder is not writable; never with sudo), then
#   uncage connect <this site>        (UNCAGE_TICKET, when set, goes to "--ticket -" on stdin)
#   uncage service install            (the agent runs in the background and at every login)
# Exit codes: 0 done, 1 a step failed. Everything is a function and nothing runs before the last
# line, so a download cut off midway does nothing.

uncage_config() {
  SITE_ORIGIN=@@SITE_ORIGIN_SH@@
  CLI_SPEC=@@CLI_SPEC_SH@@
  NPM_GLOBAL="$HOME/.npm-global"
}

uncage_say() { printf '%s\n' "$*"; }
uncage_fail() {
  printf 'uncage install: %s\n' "$*" >&2
  exit 1
}

# Node 22.15 or newer (the agent restarts itself with process.execve).
uncage_node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 15) ? 0 : 1)' >/dev/null 2>&1
}

uncage_check_node() {
  if uncage_node_ok; then return 0; fi
  if command -v node >/dev/null 2>&1; then
    uncage_say "Node.js $(node -v 2>/dev/null) is too old: Uncage needs Node.js 22.15 or newer."
  else
    uncage_say "Node.js was not found: Uncage needs Node.js 22.15 or newer."
  fi
  uncage_say "Install it, then run this installer again:"
  uncage_say "  - with a version manager you use: nvm install 22 / fnm install 22 / volta install node@22"
  if [ "$(uname -s)" = Darwin ]; then uncage_say "  - with Homebrew: brew install node@22"; fi
  uncage_say "  - or from https://nodejs.org/en/download"
  exit 1
}

# npm's global folder, when this user can write to it.
uncage_npm_writable() {
  local prefix
  prefix=$(npm prefix -g 2>/dev/null) || return 1
  [ -n "$prefix" ] || return 1
  if [ -d "$prefix/lib/node_modules" ]; then [ -w "$prefix/lib/node_modules" ] && [ -w "$prefix/bin" -o ! -e "$prefix/bin" ]; else [ -w "$prefix" ]; fi
}

uncage_install_cli() {
  command -v npm >/dev/null 2>&1 || uncage_fail "npm was not found next to Node.js. Reinstall Node.js, then run this installer again."
  if uncage_npm_writable; then
    uncage_say "Installing $CLI_SPEC with npm..."
    npm install -g "$CLI_SPEC" </dev/null || uncage_fail "npm install -g $CLI_SPEC failed (see above)."
  else
    uncage_say "npm's global folder is not writable by you; installing $CLI_SPEC into $NPM_GLOBAL instead (no sudo)."
    mkdir -p "$NPM_GLOBAL" || uncage_fail "could not create $NPM_GLOBAL"
    npm install -g --prefix "$NPM_GLOBAL" "$CLI_SPEC" </dev/null || uncage_fail "npm install -g $CLI_SPEC failed (see above)."
    PATH="$NPM_GLOBAL/bin:$PATH"
    export PATH
    uncage_say "Add it to your PATH for new terminals: export PATH=\"\$HOME/.npm-global/bin:\$PATH\""
  fi
  UNCAGE=$(command -v uncage) || uncage_fail "the uncage command was not found after installing $CLI_SPEC."
}

uncage_connect() {
  local code ticket
  if [ -n "$UNCAGE_TICKET" ]; then
    ticket=$UNCAGE_TICKET
    unset UNCAGE_TICKET
    # printf is a shell builtin: the ticket goes to stdin, never into a process's arguments.
    printf '%s\n' "$ticket" | "$UNCAGE" connect "$SITE_ORIGIN" --ticket -
    code=$?
    ticket=''
  elif { : </dev/tty; } 2>/dev/null; then
    # Under "curl | bash" stdin is this script: confirm on the terminal.
    "$UNCAGE" connect "$SITE_ORIGIN" </dev/tty
    code=$?
  else
    "$UNCAGE" connect "$SITE_ORIGIN" </dev/null
    code=$?
  fi
  case "$code" in
    0) ;;
    3) uncage_say "Connected; accept the site's permissions on this computer when you are ready (see above)." ;;
    4) uncage_say "This computer was already connected to $SITE_ORIGIN." ;;
    *) uncage_fail "uncage connect $SITE_ORIGIN did not finish (exit $code). Run it again: uncage connect $SITE_ORIGIN" ;;
  esac
}

uncage_service() {
  "$UNCAGE" service install </dev/null || uncage_fail "uncage service install failed (see above). You can run the agent in a terminal instead: uncage agent"
}

uncage_main() {
  uncage_config
  uncage_check_node
  uncage_install_cli
  uncage_connect
  uncage_service
  uncage_say "Done: this computer is connected to $SITE_ORIGIN and the agent runs in the background."
}

uncage_main "$@"
`;

const INSTALL_PS1 = String.raw`# Uncage installer for Windows: connects this computer to @@SITE_LABEL@@.
#
#   irm @@SCRIPT_URL@@ | iex
#   $env:UNCAGE_TICKET = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'Ticket')).Password; irm @@SCRIPT_URL@@ | iex
#       (a computer without a browser: paste the ticket; it stays out of your history)
#
# It checks Node.js (22.15 or newer; it tells you how to install it when it is missing), runs
#   npm install -g @uncage/cli@@@CLI_VERSION@@
# then "uncage connect <this site>" (UNCAGE_TICKET, when set, goes to "--ticket -" on stdin) and
# "uncage service install". It never asks for admin rights. The result is in $LASTEXITCODE
# (0 done, 1 a step failed). Everything runs inside one script block, so a download cut off midway
# runs nothing.
& {
  $ErrorActionPreference = 'Continue'
  $SiteOrigin = @@SITE_ORIGIN_PS@@
  $CliSpec = @@CLI_SPEC_PS@@

  function Stop-Uncage([string]$Message) {
    Write-Host ('uncage install: ' + $Message) -ForegroundColor Red
    $global:LASTEXITCODE = 1
    throw 'uncage-install-stopped'
  }

  function Test-UncageNode {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
    $v = (& node -p 'process.versions.node' 2>$null)
    if (-not $v) { return $false }
    $p = ([string]$v).Trim().Split('.')
    $a = [int]$p[0]; $b = [int]$p[1]
    return ($a -gt 22) -or (($a -eq 22) -and ($b -ge 15))
  }

  try {
    if (-not (Test-UncageNode)) {
      Write-Host 'Uncage needs Node.js 22.15 or newer. Install it, then run this installer again:'
      Write-Host '  - winget install OpenJS.NodeJS.LTS'
      Write-Host '  - or with a version manager you use: fnm install 22 / nvm install 22 / volta install node@22'
      Write-Host '  - or from https://nodejs.org/en/download'
      Stop-Uncage 'Node.js 22.15 or newer was not found.'
    }
    Write-Host ('Installing ' + $CliSpec + ' with npm...')
    # npm.cmd and uncage.cmd, never the .ps1 shims: the default execution policy blocks those.
    & npm.cmd install -g $CliSpec
    if ($LASTEXITCODE -ne 0) { Stop-Uncage ('npm install -g ' + $CliSpec + ' failed (see above).') }
    $Uncage = (Get-Command uncage.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
    if (-not $Uncage) { Stop-Uncage ('the uncage command was not found after installing ' + $CliSpec + '. Open a new terminal and run: uncage connect ' + $SiteOrigin) }

    if ($env:UNCAGE_TICKET) {
      $ticket = $env:UNCAGE_TICKET
      Remove-Item Env:UNCAGE_TICKET
      # Piped to stdin: the ticket never appears in a process's arguments.
      $ticket | & $Uncage.Source connect $SiteOrigin --ticket -
      $code = $LASTEXITCODE
      $ticket = $null
    } else {
      & $Uncage.Source connect $SiteOrigin
      $code = $LASTEXITCODE
    }
    if ($code -eq 3) { Write-Host "Connected; accept the site's permissions on this computer when you are ready (see above)." }
    elseif ($code -eq 4) { Write-Host ('This computer was already connected to ' + $SiteOrigin + '.') }
    elseif ($code -ne 0) { Stop-Uncage ('uncage connect ' + $SiteOrigin + ' did not finish (exit ' + $code + '). Run it again: uncage connect ' + $SiteOrigin) }

    & $Uncage.Source service install
    if ($LASTEXITCODE -ne 0) { Stop-Uncage 'uncage service install failed (see above). You can run the agent in a terminal instead: uncage agent' }
    Write-Host ('Done: this computer is connected to ' + $SiteOrigin + ' and the agent runs in the background.')
    $global:LASTEXITCODE = 0
  } catch {
    if ([string]$_ -ne 'uncage-install-stopped') {
      Write-Host ('uncage install: ' + [string]$_) -ForegroundColor Red
      $global:LASTEXITCODE = 1
    }
  }
}
`;

export type InstallScriptKind = 'sh' | 'ps1';

/**
 * The installer for `origin` (validated: an https origin, or http on loopback) installing
 * `@uncage/cli@<version>`; `scriptUrl` is where it is served (shown in its usage comment).
 */
export function renderInstallScript(kind: InstallScriptKind, o: { origin: string; version?: string; scriptUrl: string }): string {
  const origin = installOrigin(o.origin);
  const version = o.version ?? INSTALL_CLI_VERSION;
  if (!VERSION.test(version)) throw new Error(`install scripts: "${version}" is not a version`);
  const spec = `@uncage/cli@${version}`;
  // Comment lines show the origin and URL only as checked text (a URL holds no line break).
  const label = origin.replace(/[^\x21-\x7e]/g, '');
  const scriptUrl = o.scriptUrl.replace(/[^\x21-\x7e]/g, '');
  const template = kind === 'sh' ? INSTALL_SH : INSTALL_PS1;
  const quote = kind === 'sh' ? shQuote : psQuote;
  const values: Record<string, string> = {
    [kind === 'sh' ? '@@SITE_ORIGIN_SH@@' : '@@SITE_ORIGIN_PS@@']: quote(origin),
    [kind === 'sh' ? '@@CLI_SPEC_SH@@' : '@@CLI_SPEC_PS@@']: quote(spec),
    '@@CLI_VERSION@@': version,
    '@@SITE_LABEL@@': label,
    '@@SCRIPT_URL@@': scriptUrl,
  };
  // A function replacement: "$'", "$&", "$1" in a value stay literal (one pass, so a value is never re-scanned).
  return template.replace(/@@[A-Z_]+@@/g, (m) => values[m] ?? m);
}

/** The HTTP response of an installer: text/plain, never cached (it names the current version). */
export function installScriptResponse(kind: InstallScriptKind, o: { origin: string; scriptUrl: string; version?: string }): Response {
  return new Response(renderInstallScript(kind, o), {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}
