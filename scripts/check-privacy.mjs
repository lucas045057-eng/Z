// Inspect the Git index, including partially staged files. Never print matched content.
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { maxBuffer: 32 * 1024 * 1024 });
const issues = [];
const privateFile = /(^|\/)(data|uploads|backups|logs|\.codex-briefs|\.ssh|node_modules|dist)(\/|$)|(^|\/)(\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|id_rsa.*|id_ed25519.*|(?:credentials|secrets).*\.json)$|\.(?:sqlite3?(?:-wal|-shm)?|db(?:-wal|-shm)?|pem|key|p12|pfx|bundle|log|bak|har|local\.json|sql\.gz)$/i;
const patterns = [
  ['private key', /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/],
  ['token', /\b(?:gh[pousr]_|github_pat_|sk-|AIza|xox[baprs]-|glpat-|npm_|hf_)[\w-]{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['URL credentials', /https?:\/\/[^/\s:@]+:[^/\s@]{6,}@/i],
  ['literal secret', /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*["']?[a-z0-9_+/.=-]{16,}/i],
];
for (const role of ['AUTHOR', 'COMMITTER']) {
  if (!/<[^<>]+@users\.noreply\.github\.com>/i.test(git('var', 'GIT_' + role + '_IDENT').toString())) {
    issues.push(role + ' email: use a GitHub noreply address');
  }
}
const paths = git('diff', '--cached', '--no-renames', '--name-only', '--diff-filter=AMT', '-z')
  .toString().split('\0').filter(Boolean);
for (const path of paths) {
  if (privateFile.test(path) && !/(^|\/)\.env\.(example|sample)$/i.test(path)) {
    issues.push(path + ': private file');
    continue;
  }
  const blob = git('show', ':' + path);
  if (blob.includes(0)) continue;
  const text = blob.toString();
  for (const [name, pattern] of patterns) {
    if (pattern.test(text)) issues.push(path + ': ' + name);
  }
}
if (issues.length) {
  console.error('Privacy check blocked this commit:\n' + issues.join('\n'));
  process.exitCode = 1;
}
