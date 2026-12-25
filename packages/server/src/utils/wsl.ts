import { execFile } from 'node:child_process';
import { WslDistroSchema } from '@z/shared';

export function isValidWslDistro(name: string): boolean {
  const parsed = WslDistroSchema.safeParse(name);
  return parsed.success && parsed.data === name;
}

export function isWindowsDrivePath(path: string): boolean { return /^[a-z]:(?:[\\/]|$)/i.test(path); }
export function isPosixPath(path: string): boolean { return path.startsWith('/'); }

export function toWslPath(path: string): string {
  if (!isWindowsDrivePath(path)) return path;
  return '/mnt/' + path[0]!.toLowerCase() + path.slice(2).replaceAll('\\', '/');
}

export function fromWslPath(path: string): string | null {
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(path);
  return match ? match[1]!.toUpperCase() + ':\\' + (match[2] ?? '').replaceAll('/', '\\') : null;
}

export function stripWslNotice(text: string): string {
  return text.replaceAll('\0', '').replace(
    /^[ \t]*wsl[：:][ \t]*(?:检测到[ \t]*localhost[ \t]*代理配置|(?:a |detected )?localhost prox(?:y|ies)[^\r\n]*(?:NAT|not (?:supported|mirrored)|was detected))[^\r\n]*(?:\r?\n|$)/gim, '',
  );
}

function validateDistro(distro: string) {
  if (!isValidWslDistro(distro)) throw new Error('WSL 发行版名称无效');
}

function validateBinary(binary: string, args: string[] = []) {
  if (/\p{Cc}/u.test(binary) || (!isPosixPath(binary) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(binary))) {
    throw new Error('WSL 命令必须是 Linux 绝对路径或命令名');
  }
  if (/(?:^|\/)(?:sh|bash|dash|zsh|ksh)$/.test(binary) && args.some(arg => /^-[a-zA-Z]*c/.test(arg))) {
    throw new Error('WSL 不支持执行自定义 Shell 脚本');
  }
}

export function wslSpawnArgs(distro: string, cwd: string, linuxBinary: string, args: string[]) {
  validateDistro(distro);
  validateBinary(linuxBinary, args);
  return { file: 'wsl.exe', args: ['-d', distro, '--cd', toWslPath(cwd), '--exec', linuxBinary, ...args] };
}

const env = () => ({ ...process.env, WSL_UTF8: '1' });

export async function listWslDistros(signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  return new Promise(resolve => {
    execFile('wsl.exe', ['-l', '-q'], { encoding: 'buffer', env: env(), timeout: 5000, windowsHide: true, signal },
      (error, stdout) => {
        if (error) return resolve([]);
        // Older wsl.exe versions ignore WSL_UTF8. Decode before stripping padding to preserve non-ASCII names.
        const utf16 = (stdout[0] === 0xff && stdout[1] === 0xfe) || stdout[1] === 0;
        const lines = stdout.toString(utf16 ? 'utf16le' : 'utf8').replace(/[\uFEFF\0\r]/g, '').split('\n');
        const names = new Map<string, string>();
        for (const line of lines) {
          const name = line.trim();
          const key = name.toLowerCase();
          if (!isValidWslDistro(name) || /^docker-desktop(?:-data)?$/.test(key) || names.has(key)) continue;
          names.set(key, name);
        }
        resolve([...names.values()]);
      });
  });
}

interface WslResult { stdout: string; stderr: string; exitCode: number | null }

function execute(args: string[], timeout: number, input?: string, signal?: AbortSignal): Promise<WslResult> {
  return new Promise(resolve => {
    const child = execFile('wsl.exe', args, { env: env(), timeout, windowsHide: true, signal }, (error, stdout, stderr) => {
      // A CLI may have flushed a complete model list before hanging during shutdown.
      resolve({
        stdout: stripWslNotice(stdout), stderr: stripWslNotice(stderr),
        exitCode: !error ? 0 : typeof error.code === 'number' ? error.code : null,
      });
    });
    // An unavailable distro can close the pipe early. execFile still reports its exit status.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

export async function runInWsl(distro: string, linuxBinary: string, args: string[], timeoutMs = 5000, signal?: AbortSignal) {
  validateDistro(distro);
  validateBinary(linuxBinary, args);
  return execute(['-d', distro, '--exec', linuxBinary, ...args], timeoutMs, undefined, signal);
}

// The only shell invocation is this literal, read-only inventory. Never add caller input here.
const CONSTANT_PROBE = String.raw`
nvm_bin=$(
  cd "$HOME/.nvm/versions/node" 2>/dev/null || exit 0
  # Compare the numeric fields in vMAJOR.MINOR.PATCH without GNU sort -V.
  for dir in v*/bin; do
    if [ -d "$dir" ]; then printf '%s\n' "$dir"; fi
  done | sort -t. -k1.2,1n -k2,2n -k3,3n | tail -n 1
)
if [ -n "$nvm_bin" ]; then nvm_bin="$HOME/.nvm/versions/node/$nvm_bin:"; fi
export PATH="$HOME/.local/bin:/usr/local/bin:$HOME/.npm-global/bin:$nvm_bin$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
node_bin=$(command -v node)
printf 'HOME|%s\n' "$HOME"
marker() {
  marker_name=$1
  shift
  for file in "$@"; do
    if [ -e "$file" ]; then printf 'AUTH_MARKER|%s|1\n' "$marker_name"; return; fi
  done
  printf 'AUTH_MARKER|%s|0\n' "$marker_name"
}
probe_binary() {
  version=$("$2" --version </dev/null 2>&1 | sed -n '1p')
  printf 'BIN|%s|%s|%s\n' "$1" "$2" "$version"
  if [ "$1" != agy ] && [ -n "$3" ] && dd if="$2" bs=20 count=1 2>/dev/null | grep -qx '#!/usr/bin/env node'; then
    printf 'NODE|%s|%s\n' "$1" "$3"
  fi
}
for name in claude codex agy pi kimi codebuddy; do
  case "$name" in
    claude) marker "$name" "$HOME/.claude/.credentials.json" "$HOME/.claude.json" ;;
    codex) marker "$name" "$HOME/.codex/auth.json" ;;
    pi) marker "$name" "$HOME/.pi/agent/auth.json" "$HOME/.pi/agent/models.json" ;;
    kimi) marker "$name" "$HOME/.kimi-code/config.toml" "$HOME/.kimi/config.toml" ;;
    codebuddy) marker "$name" "$HOME/.codebuddy" ;;
  esac
  binary=$(command -v "$name") || continue
  probe_binary "$name" "$binary" "$node_bin" &
done
wait; true
`;

interface WslBinary { path: string; version?: string; node?: string }
export interface WslProbe {
  home: string;
  binaries: Record<string, WslBinary>;
  auth: Record<string, boolean>;
}

function parseProbe(stdout: string): WslProbe {
  const result: WslProbe = { home: '', binaries: {}, auth: {} };
  for (const line of stdout.split(/\r?\n/)) {
    const [kind, name, value, ...rest] = line.split('|');
    if (!name) continue;
    if (kind === 'HOME' && isPosixPath(name)) result.home = name;
    if (!value || !/^(?:claude|codex|agy|pi|kimi|codebuddy)$/.test(name)) continue;
    if (kind === 'BIN' && isPosixPath(value)) {
      result.binaries[name] = { path: value, version: rest.join('|').trim() || undefined };
    }
    const binary = result.binaries[name];
    if (kind === 'NODE' && name !== 'agy' && binary && /^\/[^\p{Cc}]*\/node$/u.test(value)) binary.node = value;
    if (kind === 'AUTH_MARKER' && name !== 'agy') result.auth[name] = value === '1';
  }
  return result;
}

const cache = new Map<string, { until: number; probe: Promise<WslProbe> }>();

export async function probeWslDistro(distro: string, signal?: AbortSignal): Promise<WslProbe> {
  validateDistro(distro);
  const now = Date.now();
  for (const [key, entry] of cache) if (entry.until <= now) cache.delete(key);
  // WSL's "--" invokes the distro shell, which can expand even separately supplied arguments.
  const probe = execute(['-d', distro, '--exec', 'sh', '-s'], 10_000, CONSTANT_PROBE, signal)
    .then(({ stdout }) => parseProbe(stdout));
  cache.set(distro, { until: now + 60_000, probe });
  try { return await probe; }
  finally {
    if (signal?.aborted && cache.get(distro)?.probe === probe) cache.delete(distro);
  }
}

async function getWslProbe(distro: string): Promise<WslProbe> {
  const entry = cache.get(distro);
  return entry && entry.until > Date.now() ? entry.probe : probeWslDistro(distro);
}

// The probe's expanded PATH is local to its shell. A later direct launch of a
// "#!/usr/bin/env node" script may otherwise miss the user's NVM interpreter.
export function wslProgram(binary: WslBinary, args: string[]): [string, string[]] {
  return binary.node ? [binary.node, [binary.path, ...args]] : [binary.path, args];
}

export async function resolveWslCommand(distro: string, bin: string, args: string[]): Promise<[string, string[]]> {
  validateDistro(distro);
  validateBinary(bin, args);
  if (isPosixPath(bin)) return [bin, args];
  const binary = (await getWslProbe(distro)).binaries[bin];
  return binary?.path ? wslProgram(binary, args) : [bin, args];
}
