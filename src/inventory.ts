import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Check, Checkout, GitStatus, Inventory } from './contract.ts';
import { dateString, readPiActivity } from './pi.ts';
import { readSkillStatus } from './skills.ts';

const run = promisify(execFile);
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
};

function gitArgs(path: string, args: string[]) {
  return ['-C', path, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args];
}

function runGit(path: string, ...args: string[]) {
  return run('git', gitArgs(path, args), {
    env: gitEnv, encoding: 'buffer', timeout: 12000, maxBuffer: 8 * 1024 * 1024,
  });
}

export async function git(path: string, ...args: string[]) {
  const { stdout } = await runGit(path, ...args);
  return stdout.toString('utf8');
}

export async function discover(roots: string[], warnings: string[], followRootLinks = false) {
  const seen = new Set<string>();
  const found = new Set<string>();
  let unreadable = 0;
  for (const root of roots) {
    const canonical = await realpath(root).catch(() => null);
    if (!canonical) { warnings.push(`Could not open scan folder ${root}.`); continue; }
    if (!followRootLinks && canonical !== root) {
      warnings.push(`Scan folder ${root} now points to a different location. Add the new location in Scan folders.`);
      continue;
    }
    const next = [canonical];
    while (next.length) {
      await Promise.all(next.splice(-24).map(async path => {
        if (seen.has(path)) return;
        seen.add(path);
        try {
          for (const entry of await readdir(path, { withFileTypes: true })) {
            if (entry.name === '.git') {
              if (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()) found.add(path);
            } else if (entry.isDirectory()) next.push(join(path, entry.name));
          }
        } catch {
          if (path === canonical) warnings.push(`Could not read scan folder ${root}.`);
          else unreadable++;
        }
      }));
    }
  }
  if (unreadable) warnings.push(`Could not read ${unreadable} scan ${unreadable === 1 ? 'folder' : 'folders'}.`);
  return found;
}

export async function readCheckoutLocation(path: string) {
  const output = await git(path, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir');
  if (!output.startsWith(`${path}\n`)) throw new Error('Git resolved a different checkout root.');
  return realpath(output.slice(path.length + 1).replace(/\n$/, ''));
}

type BranchStatus = Pick<GitStatus, 'branch' | 'upstream' | 'upstreamError'> & {
  branchLatin1: string; upstreamCommit?: string; aheadCommits?: string[];
};

async function resolveUpstream(path: string) {
  return (await git(path, 'rev-parse', '--verify', '@{upstream}^{commit}').catch(() => '')).trim();
}

async function readBranchStatus(path: string, settings: string[], headCommit: string): Promise<BranchStatus> {
  const { stdout } = await runGit(path, 'symbolic-ref', '--quiet', 'HEAD').catch((error: { code?: number }) => {
    if (error.code === 1) return { stdout: Buffer.alloc(0) };
    throw error;
  });
  const ref = stdout.toString('latin1').replace(/\n$/, '');
  if (!ref) return { branch: null, branchLatin1: '(detached)', upstream: null };
  const branchLatin1 = ref.replace(/^refs\/heads\//, '');
  const branch = Buffer.from(branchLatin1, 'latin1').toString('utf8');
  const branchStatus = { branch, branchLatin1, upstream: null };
  if (!headCommit || !settings.some(entry => entry.startsWith(`branch.${branchLatin1}.merge\n`))) return branchStatus;

  const unavailable = { ...branchStatus, upstreamError: 'Repo Manager could not compare with the last known upstream.' };
  const upstreamCommit = await resolveUpstream(path);
  if (!upstreamCommit) return unavailable;
  const name = (await git(path, 'rev-parse', '--abbrev-ref', '@{upstream}').catch(() => '')).replace(/\n$/, '');
  const counts = await git(path, 'rev-list', '--left-right', '--count', `${headCommit}...${upstreamCommit}`, '--').catch(() => '');
  const match = /^(\d+)\s+(\d+)$/.exec(counts.trim());
  if (!name || !match) return unavailable;
  const ahead = Number(match[1]);
  const upstream = { name, ahead, behind: Number(match[2]) };
  const aheadCommits: string[] = [];
  if (ahead > 0) {
    const warned = await readGitRecords(path, ['rev-list', `${upstreamCommit}..${headCommit}`, '--'], '\n', oid => {
      aheadCommits.push(oid);
    }).catch(() => true);
    if (warned || aheadCommits.length !== ahead) {
      return { ...unavailable, upstream, upstreamError: 'Repo Manager could not verify the commits ahead of the last known upstream.' };
    }
  }
  return { branch, branchLatin1, upstream, upstreamCommit, aheadCommits };
}

async function readGitRecords(path: string, args: string[], delimiter: string, readRecord: (row: string) => void) {
  const child = spawn('git', gitArgs(path, args), {
    env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 12000, killSignal: 'SIGKILL',
  });
  const completed = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  let warned = false;
  child.stderr.on('data', () => { warned = true; });
  let tail = '';
  // Latin-1 keeps every path byte intact across chunks.
  for await (const chunk of child.stdout.setEncoding('latin1')) {
    if (typeof chunk !== 'string') throw new Error('Expected Git output.');
    const rows = (tail + chunk).split(delimiter);
    tail = rows.pop() ?? '';
    for (const row of rows) readRecord(row);
  }
  if (!await completed || tail) throw new Error('Git output ended unexpectedly.');
  return warned;
}

async function readWorkingTree(path: string) {
  const headers = new Map<string, string>();
  const statusHash = createHash('sha256');
  let changed = 0;
  let renameSource = false;
  const warned = await readGitRecords(path, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z',
    '--untracked-files=all', '--ignore-submodules=dirty'], '\0', row => {
    if (renameSource) {
      statusHash.update(`${row}\0`, 'latin1');
      renameSource = false;
    } else if (row.startsWith('# ')) {
      const space = row.indexOf(' ', 2);
      headers.set(row.slice(2, space), row.slice(space + 1));
    } else if (/^[12u?] /.test(row)) {
      statusHash.update(`${row}\0`, 'latin1');
      renameSource = row.startsWith('2 ');
      changed++;
    }
  });
  if (renameSource) throw new Error('Git status ended during a rename record.');
  return { headers, statusHash, changed, warned };
}

export async function readGit(path: string): Promise<{ date: string | null; check: Check<GitStatus> }> {
  let date: string | null = null;
  try {
    const [headCommit, commitDate] = (await git(path, 'show', '-s', '--no-show-signature', '--format=%H%x00%cI', 'HEAD', '--').catch(() => '')).trim().split('\0');
    date = dateString(commitDate);
    const config = await runGit(path, 'config', '--null', '--get-regexp', '^(filter\\..*\\.(clean|process)|remote\\..*\\.(url|pushurl)|branch\\..*\\.merge)$')
      .catch((error: { code?: number }) => { if (error.code === 1) return { stdout: Buffer.alloc(0) }; throw error; });
    const settings = config.stdout.toString('latin1').split('\0');
    const hasRemote = settings.some(entry => entry.startsWith('remote.') && /\n\s*\S/.test(entry));
    const { aheadCommits, branchLatin1, upstreamCommit, ...branchStatus } = await readBranchStatus(path, settings, headCommit);
    if (settings.some(entry => entry.startsWith('filter.'))) return { date, check: { value: { ...branchStatus, hasRemote, changed: null,
      workingTreeError: 'The scan skips working-tree checks that would run external Git filters.' } } };
    const { headers, statusHash, changed, warned } = await readWorkingTree(path);
    if (warned) return { date, check: { value: { ...branchStatus, hasRemote, changed: null,
      workingTreeError: 'Git reported a warning while checking the working tree.' } } };
    const head = headers.get('branch.head');
    const oid = headers.get('branch.oid');
    if (!head || !oid || (!date && oid !== '(initial)')) throw new Error();
    if (head !== branchLatin1 || oid !== (headCommit || '(initial)')) {
      return { date: null, check: { error: 'The Git branch or commit changed during the scan.' } };
    }
    if (upstreamCommit ? await resolveUpstream(path) !== upstreamCommit : oid !== '(initial)' && !branchStatus.upstreamError && headers.has('branch.upstream')) {
      return { date, check: { value: { ...branchStatus, hasRemote, changed, upstream: null,
        upstreamError: 'The last known upstream changed during the scan.' } } };
    }
    const trashReviewFingerprint = statusHash.update(JSON.stringify(aheadCommits?.toSorted() ?? null)).digest('hex');
    return { date, check: { value: { ...branchStatus, hasRemote, changed, trashReviewFingerprint } } };
  } catch {
    return { date, check: { error: 'Could not read Git status or the current commit.' } };
  }
}

type CheckoutLocation = Pick<Checkout, 'gitCommonDir' | 'kind'>;

async function readCheckout(path: string, location: CheckoutLocation, repositoryPath: string | null, pi: string | null, bank: string): Promise<Checkout> {
  const [git, skills] = await Promise.all([readGit(path), readSkillStatus(path, bank)]);
  const lastActivity = pi && git.date ? (pi > git.date ? pi : git.date) : pi ?? git.date;
  return { path, name: basename(path), ...location, repositoryPath, activity: { pi, git: git.date, lastActivity }, git: git.check, skills };
}

export async function parallelItems<T>(pending: T[], visit: (item: T) => Promise<void>) {
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let item; (item = pending.pop()) !== undefined;) await visit(item);
  }));
}

export async function scanInventory({ roots, sessions, bank, followRootLinks }: {
  roots: string[]; sessions: string; bank: string; followRootLinks: boolean;
}): Promise<Inventory> {
  const warnings: string[] = [];
  const candidates = [...await discover(roots, warnings, followRootLinks)];
  const locations = new Map<string, CheckoutLocation>();
  await parallelItems(candidates, async path => {
    try {
      const gitCommonDir = await readCheckoutLocation(path);
      const gitDir = gitCommonDir === join(path, '.git') ? gitCommonDir
        : await realpath((await git(path, 'rev-parse', '--absolute-git-dir')).replace(/\n$/, ''));
      locations.set(path, { gitCommonDir, kind: gitDir === gitCommonDir ? 'repository' : 'worktree' });
    } catch { warnings.push(`Git could not verify a checkout at ${path}.`); }
  });
  const repositories = new Map<string, Promise<string | null>>();
  for (const [path, location] of locations) {
    if (location.kind === 'repository') repositories.set(location.gitCommonDir, Promise.resolve(path));
  }
  const pi = locations.size ? await readPiActivity(sessions, new Set(locations.keys()), warnings) : new Map<string, string>();
  const checkouts: Checkout[] = [];
  await parallelItems([...locations], async ([path, location]) => {
    if (!repositories.has(location.gitCommonDir)) {
      repositories.set(location.gitCommonDir, git(path, 'worktree', 'list', '--porcelain', '-z').then(output => {
        const first = output.split('\0', 1)[0];
        return first.startsWith('worktree ') ? first.slice('worktree '.length) : null;
      }).catch(() => null));
    }
    const repositoryPath = location.kind === 'repository' ? path : await repositories.get(location.gitCommonDir)!;
    checkouts.push(await readCheckout(path, location, repositoryPath, pi.get(path) ?? null, bank));
  });
  checkouts.sort((a, b) => a.path.localeCompare(b.path));
  return { checkouts, scannedAt: new Date().toISOString(), warnings };
}
