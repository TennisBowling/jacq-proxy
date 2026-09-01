import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import readline from 'readline';
import { fileURLToPath, pathToFileURL } from 'url';

const HTTP_URL = (process.env.JACQ_HTTP_URL || 'https://jacq.relace.run').replace(/\/+$/, '');
export const CLIENT_VERSION = process.env.JACQ_CLIENT_VERSION || '0.3.3020+e7da41d';
const CALLBACK_URL = 'jacq://callback';
const LOGIN_TIMEOUT_MS = Number(process.env.JACQ_LOGIN_TIMEOUT_MS || 120_000);
function detectWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft|wsl/i.test(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
  } catch {
    return false;
  }
}

const IS_WSL = detectWsl();
const HAS_WINDOWS_HOST = process.platform === 'win32' || IS_WSL;
const HAS_AUTOMATIC_PROTOCOL = HAS_WINDOWS_HOST || process.platform === 'darwin';
const APP_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'jacq-proxy')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'jacq-proxy');
const TOKEN_FILE = path.join(APP_DIR, HAS_WINDOWS_HOST ? 'auth_token.dpapi' : 'auth_token');
const DEVICE_FILE = path.join(APP_DIR, 'device_id');
const CALLBACK_DIR = path.join(APP_DIR, 'callbacks');
const REG_KEY = 'HKCU\\Software\\Classes\\jacq';

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

export function createPkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge };
}

function ensurePrivateDir() {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(CALLBACK_DIR, { recursive: true, mode: 0o700 });
}

function ensureDeviceId() {
  ensurePrivateDir();
  try {
    const id = fs.readFileSync(DEVICE_FILE, 'utf8').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return id;
  } catch {}
  const id = crypto.randomUUID();
  fs.writeFileSync(DEVICE_FILE, id, { mode: 0o600 });
  restrictFileToCurrentWindowsUser(DEVICE_FILE);
  return id;
}

function powershell(script, input = '') {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

function dpapiProtect(value) {
  const script = [
    '$ErrorActionPreference="Stop"',
    '$s=[Console]::In.ReadToEnd()',
    '$b=[Text.Encoding]::UTF8.GetBytes($s)',
    '$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($p))',
  ].join(';');
  const r = powershell(script, value);
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`DPAPI encryption failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

function dpapiUnprotect(value) {
  const script = [
    '$ErrorActionPreference="Stop"',
    '$s=[Console]::In.ReadToEnd().Trim()',
    '$b=[Convert]::FromBase64String($s)',
    '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))',
  ].join(';');
  const r = powershell(script, value);
  if (r.status !== 0) return null;
  return r.stdout.trim() || null;
}

function restrictFileToCurrentWindowsUser(file) {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME;
  if (!user) return;
  spawnSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${user}:(R,W)`, '/c'], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

function macKeychain(action, token = null) {
  const account = os.userInfo().username;
  const args = action === 'write'
    ? ['add-generic-password', '-a', account, '-s', 'jacq-proxy', '-w', token, '-U']
    : ['find-generic-password', '-a', account, '-s', 'jacq-proxy', '-w'];
  return spawnSync('security', args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: action === 'write' ? 'ignore' : ['ignore', 'pipe', 'ignore'],
  });
}

export function saveStoredApiKey(token) {
  ensurePrivateDir();
  if (HAS_WINDOWS_HOST) {
    fs.writeFileSync(TOKEN_FILE, dpapiProtect(token), { mode: 0o600 });
    restrictFileToCurrentWindowsUser(TOKEN_FILE);
  } else if (process.platform === 'darwin') {
    const result = macKeychain('write', token);
    if (result.status !== 0) throw new Error('Could not save the Jacq token in macOS Keychain');
  } else {
    fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  }
}

export function loadStoredApiKey() {
  if (process.env.JACQ_API_KEY) return process.env.JACQ_API_KEY;
  if (process.platform === 'darwin') {
    const keychain = macKeychain('read');
    const token = keychain.status === 0 ? keychain.stdout.trim() : '';
    if (token) return token;
  }
  try {
    const stored = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (stored) return HAS_WINDOWS_HOST ? dpapiUnprotect(stored) : stored;
  } catch {}

  // Compatibility with the old Jacq TUI and early versions of this proxy.
  try {
    const legacy = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.jacq', 'config.json'), 'utf8'));
    return legacy.api_key || legacy.apiKey || null;
  } catch {}
  return null;
}

function authStartUrl(deviceId, challenge) {
  const url = new URL('/auth/start', `${HTTP_URL}/`);
  url.searchParams.set('device_id', deviceId);
  url.searchParams.set('challenge', challenge);
  url.searchParams.set('callback', CALLBACK_URL);
  return url.toString();
}

function openBrowser(url) {
  if (HAS_WINDOWS_HOST) {
    const p = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
    return;
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const p = spawn(command, [url], { detached: true, stdio: 'ignore' });
  p.unref();
}

function callbackFile(flowId) {
  if (!/^[a-f0-9-]{36}$/i.test(flowId)) throw new Error('Invalid login flow ID');
  return path.join(CALLBACK_DIR, `${flowId}.json`);
}

export function handleProtocolCallback(flowId, rawUrl) {
  ensurePrivateDir();
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'jacq:' || parsed.hostname !== 'callback') {
    throw new Error('Invalid Jacq callback URL');
  }
  const record = { url: parsed.toString(), receivedAt: Date.now() };
  const target = callbackFile(flowId);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(temp, target);
  restrictFileToCurrentWindowsUser(target);
}

function reg(...args) {
  return spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true });
}

function installTemporaryWindowsProtocol(flowId) {
  if (!HAS_WINDOWS_HOST) throw new Error('Automatic protocol registration is Windows-only');
  ensurePrivateDir();
  const tempResult = spawnSync('cmd.exe', ['/d', '/s', '/c', 'echo', '%TEMP%'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const windowsTemp = tempResult.status === 0 && tempResult.stdout.trim()
    ? tempResult.stdout.trim()
    : 'C:\\Windows\\Temp';
  const backup = path.win32.join(windowsTemp, `jacq-protocol-${flowId}.reg`);
  const exported = reg('export', REG_KEY, backup, '/y');
  const hadExisting = exported.status === 0;

  const script = fileURLToPath(import.meta.url);
  const distroArg = process.env.WSL_DISTRO_NAME ? `-d "${process.env.WSL_DISTRO_NAME}" ` : '';
  const command = IS_WSL
    ? `"C:\\Windows\\System32\\wsl.exe" ${distroArg}-- "${process.execPath}" "${script}" callback "${flowId}" "%1"`
    : `"${process.execPath}" "${script}" callback "${flowId}" "%1"`;

  for (const args of [
    ['add', REG_KEY, '/ve', '/d', 'URL:Jacq Protocol', '/f'],
    ['add', REG_KEY, '/v', 'URL Protocol', '/d', '', '/f'],
    ['add', `${REG_KEY}\\shell\\open\\command`, '/ve', '/d', command, '/f'],
  ]) {
    const r = reg(...args);
    if (r.status !== 0) {
      reg('delete', REG_KEY, '/f');
      if (hadExisting) reg('import', backup);
      throw new Error(`Could not register jacq:// callback handler: ${r.stderr || r.stdout}`);
    }
  }

  return () => {
    reg('delete', REG_KEY, '/f');
    if (hadExisting) reg('import', backup);
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'del', '/q', backup], {
      windowsHide: true,
      stdio: 'ignore',
    });
  };
}

function appleScriptString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function installTemporaryMacProtocol(flowId) {
  if (process.platform !== 'darwin') throw new Error('macOS callback registration is unavailable');
  ensurePrivateDir();
  // Remove any orphaned helper from an earlier timed-out attempt.
  spawnSync('pkill', ['-f', '/Jacq Proxy Login-.*\\.app/Contents/MacOS/applet'], { stdio: 'ignore' });
  const appPath = path.join(APP_DIR, `Jacq Proxy Login-${flowId}.app`);
  const sourcePath = path.join(APP_DIR, `jacq-login-${flowId}.applescript`);
  const target = callbackFile(flowId);
  const source = [
    `property callbackPath : ${appleScriptString(target)}`,
    '',
    'on open location theURL',
    '  do shell script "/usr/bin/printf %s " & quoted form of theURL & " > " & quoted form of callbackPath',
    '  quit',
    'end open location',
    '',
    'on idle',
    '  return 60',
    'end idle',
    '',
  ].join('\n');
  fs.writeFileSync(sourcePath, source, { mode: 0o600 });

  const compiled = spawnSync('osacompile', ['-s', '-o', appPath, sourcePath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  try { fs.unlinkSync(sourcePath); } catch {}
  if (compiled.status !== 0) {
    throw new Error(`Could not create the temporary Jacq callback app: ${compiled.stderr || compiled.stdout}`);
  }

  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const plistBuddy = '/usr/libexec/PlistBuddy';
  const plistCommands = [
    'Delete :CFBundleURLTypes',
    'Delete :CFBundleIdentifier',
    'Add :CFBundleURLTypes array',
    'Add :CFBundleURLTypes:0 dict',
    'Add :CFBundleURLTypes:0:CFBundleURLName string Jacq Proxy Login',
    'Add :CFBundleURLTypes:0:CFBundleTypeRole string Viewer',
    'Add :CFBundleURLTypes:0:CFBundleURLSchemes array',
    'Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string jacq',
    `Add :CFBundleIdentifier string ai.relace.jacq-proxy-auth.${flowId.replace(/-/g, '')}`,
  ];
  for (const command of plistCommands) {
    const result = spawnSync(plistBuddy, ['-c', command, plist], {
      encoding: 'utf8',
      windowsHide: true,
    });
    // Deletes are upsert preparation and may fail when the key is absent.
    if (result.status !== 0 && !command.startsWith('Delete ')) {
      fs.rmSync(appPath, { recursive: true, force: true });
      throw new Error(`Could not configure the temporary Jacq callback app: ${result.stderr || result.stdout}`);
    }
  }

  const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  const registered = spawnSync(lsregister, ['-f', appPath], { encoding: 'utf8', windowsHide: true });
  if (registered.status !== 0) {
    fs.rmSync(appPath, { recursive: true, force: true });
    throw new Error(`Could not register the jacq:// callback app: ${registered.stderr || registered.stdout}`);
  }

  // Verify the applet can actually receive an open-location event before
  // involving the browser. This prevents a silent two-minute wait when macOS
  // accepts the scheme registration but the helper itself is broken.
  const probeUrl = `jacq://callback?probe=${flowId}`;
  try { fs.unlinkSync(target); } catch {}
  const probed = spawnSync('open', ['-g', '-a', appPath, probeUrl], { encoding: 'utf8', windowsHide: true });
  if (probed.status !== 0) {
    spawnSync(lsregister, ['-u', appPath], { windowsHide: true, stdio: 'ignore' });
    fs.rmSync(appPath, { recursive: true, force: true });
    throw new Error(`Could not launch the temporary Jacq callback app: ${probed.stderr || probed.stdout}`);
  }
  const probeDeadline = Date.now() + 5_000;
  let probeReceived = false;
  while (Date.now() < probeDeadline) {
    try {
      probeReceived = fs.readFileSync(target, 'utf8').trim() === probeUrl;
      if (probeReceived) break;
    } catch {}
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try { fs.unlinkSync(target); } catch {}
  if (!probeReceived) {
    spawnSync('pkill', ['-f', appPath], { stdio: 'ignore' });
    spawnSync(lsregister, ['-u', appPath], { windowsHide: true, stdio: 'ignore' });
    fs.rmSync(appPath, { recursive: true, force: true });
    throw new Error('The temporary macOS callback app launched but did not receive its self-test URL');
  }

  // The probe handler quits. Relaunch it idle so the browser callback cannot
  // beat applet startup.
  const launched = spawnSync('open', ['-g', '-a', appPath], { encoding: 'utf8', windowsHide: true });
  if (launched.status !== 0) {
    spawnSync(lsregister, ['-u', appPath], { windowsHide: true, stdio: 'ignore' });
    fs.rmSync(appPath, { recursive: true, force: true });
    throw new Error(`Could not relaunch the temporary Jacq callback app: ${launched.stderr || launched.stdout}`);
  }

  return () => {
    spawnSync('pkill', ['-f', appPath], { stdio: 'ignore' });
    spawnSync(lsregister, ['-u', appPath], { windowsHide: true, stdio: 'ignore' });
    fs.rmSync(appPath, { recursive: true, force: true });
  };
}

function installTemporaryProtocol(flowId) {
  if (HAS_WINDOWS_HOST) return installTemporaryWindowsProtocol(flowId);
  if (process.platform === 'darwin') return installTemporaryMacProtocol(flowId);
  throw new Error('Automatic jacq:// callback registration is unsupported on this OS');
}

async function waitForCallback(flowId, timeoutMs) {
  const file = callbackFile(flowId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      const url = raw.startsWith('{') ? JSON.parse(raw).url : raw;
      if (!url) throw new Error('empty callback');
      fs.unlinkSync(file);
      return url;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Login timed out before the browser returned to jacq://callback');
}

async function readLine(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return await new Promise((resolve) => rl.question(prompt, (value) => { rl.close(); resolve(value.trim()); }));
}

async function exchangeCode({ code, verifier, deviceId }) {
  const response = await fetch(`${HTTP_URL}/auth/exchange`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Jacq-Client-Version': CLIENT_VERSION,
      'X-Jacq-Desktop-Scheme': 'jacq',
      'User-Agent': `Jacq/${CLIENT_VERSION.split('+')[0]}`,
    },
    body: JSON.stringify({
      code,
      verifier,
      device_id: deviceId,
      hostname: os.hostname(),
      os: HAS_WINDOWS_HOST ? 'win32' : process.platform,
    }),
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = {}; }
  if (!response.ok) {
    throw new Error(body?.detail?.message || body?.error || `Token exchange failed (HTTP ${response.status})`);
  }
  if (typeof body.token !== 'string' || !body.token) throw new Error('Jacq returned no login token');
  return body.token;
}

async function probeToken(token) {
  const response = await fetch(`${HTTP_URL}/api/session`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Jacq-Client-Version': CLIENT_VERSION,
      'X-Jacq-Desktop-Scheme': 'jacq',
      'User-Agent': `Jacq/${CLIENT_VERSION.split('+')[0]}`,
    },
  });
  if (!response.ok) throw new Error(`Login token was issued but session validation failed (HTTP ${response.status})`);
  return await response.json();
}

export async function login({ manual = false } = {}) {
  const deviceId = ensureDeviceId();
  const { verifier, challenge } = createPkcePair();
  const startUrl = authStartUrl(deviceId, challenge);
  const flowId = crypto.randomUUID();
  let restoreProtocol = null;
  let callbackUrl;

  try {
    if (HAS_AUTOMATIC_PROTOCOL && !manual) {
      restoreProtocol = installTemporaryProtocol(flowId);
      try { fs.unlinkSync(callbackFile(flowId)); } catch {}
      console.log('Opening your browser for Jacq sign-in…');
      openBrowser(startUrl);
      callbackUrl = await waitForCallback(flowId, LOGIN_TIMEOUT_MS);
    } else {
      console.log('\nOpen this URL and complete sign-in:\n');
      console.log(startUrl);
      if (!manual) openBrowser(startUrl);
      console.log('\nIf the browser cannot open jacq://callback, copy that entire callback URL.');
      callbackUrl = await readLine('Paste the jacq://callback?... URL here: ');
    }
  } finally {
    restoreProtocol?.();
  }

  const callback = new URL(callbackUrl);
  if (callback.protocol === 'https:' && callback.hostname === 'app.relace.ai') {
    throw new Error('That is the browser authorization page, not the final jacq://callback?code=... URL');
  }
  if (callback.protocol !== 'jacq:' || callback.hostname !== 'callback') {
    throw new Error('Invalid callback URL; it must begin with jacq://callback?code=');
  }
  const authError = callback.searchParams.get('error');
  if (authError) throw new Error(authError === 'access_denied' ? 'Login was denied' : `Login failed: ${authError}`);
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('Callback URL contained no authorization code');

  const token = await exchangeCode({ code, verifier, deviceId });
  const session = await probeToken(token);
  saveStoredApiKey(token);
  return session;
}

async function main() {
  const command = process.argv[2];
  if (command === 'callback') {
    handleProtocolCallback(process.argv[3], process.argv[4]);
    return;
  }
  if (command === 'login') {
    const session = await login({ manual: process.argv.includes('--manual') });
    const label = session?.user?.email || session?.user?.name || session?.user?.id || 'account';
    console.log(`Signed in to Jacq as ${label}. Token stored for the current OS user.`);
    return;
  }
  if (command === 'status') {
    const token = loadStoredApiKey();
    if (!token) throw new Error('No stored Jacq login');
    const session = await probeToken(token);
    console.log(JSON.stringify(session, null, 2));
    return;
  }
  console.log('Usage: node auth.mjs login [--manual] | status');
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    console.error(`Jacq auth error: ${error.message}`);
    process.exitCode = 1;
  });
}
