import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ActionKind, ActionResult, Checkout } from './contract.ts';
import { discover, git, readCheckoutLocation, readGit } from './inventory.ts';
import { readSkillStatus } from './skills.ts';

const run = promisify(execFile);
const applicationRoot = fileURLToPath(new URL('../', import.meta.url));

function contains(parent: string, child: string) {
  return parent === child || child.startsWith(`${parent.endsWith(sep) ? parent : parent + sep}`);
}

async function physicalDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || await realpath(path) !== path) {
    throw new Error(`Expected a directory without symbolic links at ${path}.`);
  }
  return info;
}

function isMissing(path: string) {
  return lstat(path).then(() => false, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  });
}

async function backupAndReplace(src: string, dest: string, backup: string, skills: string) {
  await physicalDirectory(src);
  await physicalDirectory(dest);
  const stage = await mkdtemp(join(skills, '.repo-manager-'));
  const replacement = join(stage, 'replacement');
  const original = join(stage, 'original');
  const copyOptions = { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true };
  let keepStage = false;
  try {
    await cp(src, replacement, copyOptions);
    await cp(dest, backup, copyOptions);
    await rename(dest, original);
    try { await rename(replacement, dest); }
    catch (error) {
      keepStage = true;
      if (await isMissing(dest).catch(() => false)) {
        await rename(original, dest);
        keepStage = false;
      }
      throw error;
    }
  } finally {
    if (!keepStage) await rm(stage, { recursive: true, force: true });
  }
}

async function updateSkills(checkout: Checkout, bank: string, backupRoot: string): Promise<ActionResult> {
  const path = checkout.path;
  const planned = checkout.skills.value?.changed ?? [];
  if (!planned.length) throw new Error('This checkout has no reviewed skill updates. Scan again if it changed.');
  const current = await readSkillStatus(path, bank);
  if (!current.value || JSON.stringify(current.value.changed) !== JSON.stringify(planned)) {
    throw new Error('Skill drift changed after the scan. Refresh and review it again.');
  }
  const skills = join(path, '.agents', 'skills');
  await physicalDirectory(skills);
  const source = await realpath(bank);
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const backup = await mkdtemp(join(await realpath(backupRoot), `${basename(path)}-`));
  await mkdir(join(backup, 'skills'));
  const updated: string[] = [];
  const failed: string[] = [];
  for (const name of planned) {
    try {
      await backupAndReplace(join(source, name), join(skills, name), join(backup, 'skills', name), skills);
      updated.push(name);
    } catch { failed.push(name); }
  }
  const changed = updated.length ? `Updated ${updated.join(', ')}. ` : '';
  const skipped = failed.length ? `Could not update ${failed.join(', ')}. ` : '';
  return { path, ok: !failed.length, message: `${changed}${skipped}Backup folder: ${backup}` };
}

async function checkReviewedGit(checkout: Checkout) {
  const { check } = await readGit(checkout.path);
  const reviewed = checkout.git.value;
  const current = check.value;
  if (!current?.trashReviewFingerprint || current.upstreamError || reviewed?.upstreamError) {
    throw new Error('Repo Manager could not verify Git status. Refresh the scan. Resolve any Git errors before you review the checkout again.');
  }
  if (current.trashReviewFingerprint !== reviewed?.trashReviewFingerprint) {
    throw new Error('Git status changed since the review. Refresh the scan. Then review the checkout again.');
  }
}

async function desktopTrash(path: string) {
  try { await run('gio', ['trash', '--', path], { timeout: 25000 }); }
  catch { throw new Error('Desktop Trash could not move this checkout. Repo Manager did not try permanent deletion.'); }
}

async function trashLinkedWorktree(checkout: Checkout, backupRoot: string): Promise<ActionResult> {
  const { path, gitCommonDir } = checkout;
  const reviewAgain = 'Refresh the scan. Then review the checkout again.';
  const adminDir = await git(path, 'rev-parse', '--absolute-git-dir').then(output => realpath(output.replace(/\n$/, ''))).catch(() => null);
  if (!adminDir || dirname(adminDir) !== join(gitCommonDir, 'worktrees') || contains(adminDir, path)) {
    throw new Error(`Git metadata does not identify this linked worktree. ${reviewAgain}`);
  }
  async function checkRegistration(directory: string, expected?: Awaited<ReturnType<typeof physicalDirectory>>) {
    const info = await Promise.all([physicalDirectory(directory), readFile(join(directory, 'gitdir'), 'utf8'),
      isMissing(join(directory, 'locked'))]).catch(() => null);
    if (!info) throw new Error(`Repo Manager could not read the worktree registration. ${reviewAgain}`);
    const [current, backlink, unlocked] = info;
    if (resolve(directory, backlink.replace(/\n$/, '')) !== join(path, '.git')
      || (expected && (current.dev !== expected.dev || current.ino !== expected.ino))) {
      throw new Error(`Git registration does not match this worktree. ${reviewAgain}`);
    }
    if (!unlocked) throw new Error(`Git marks this worktree as locked. ${reviewAgain}`);
    return current;
  }
  async function checkProtectedCommit() {
    const refs = await git(path, 'for-each-ref', '--contains=HEAD', '--count=1', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/remotes')
      .catch(() => null);
    if (refs === null) throw new Error(`Repo Manager could not verify the refs that contain this worktree commit. ${reviewAgain}`);
    if (!refs.trim()) throw new Error('No branch, tag, or last known remote ref contains the commit in this worktree. Keep a branch or tag before removal.');
  }
  const registration = await checkRegistration(adminDir);
  await checkProtectedCommit();

  const storage = join(backupRoot, 'worktrees');
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const backup = await mkdtemp(join(await realpath(storage), 'worktree-'));
  await cp(adminDir, join(backup, 'registration'), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  await git(path, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-color',
    `--output=${join(backup, 'staged.patch')}`, '--');
  await writeFile(join(backup, 'recovery.txt'), [
    `Original checkout: ${path}`,
    `Git registration: ${adminDir}`,
    `Shared Git directory: ${gitCommonDir}`,
    'Restore the checkout to its original path from desktop Trash. Copy the saved registration directory to the Git registration path only if that path is unused and the original branch is not checked out elsewhere. Then run git worktree repair from the restored worktree.',
    'The saved registration includes the Git index. The staged.patch file records staged edits separately from the working files in Trash.',
    '',
  ].join('\n'), { flag: 'wx' });
  await checkReviewedGit(checkout);
  await checkProtectedCommit();
  await checkRegistration(adminDir, registration);
  await desktopTrash(path);
  const moved = { path, ok: true, message: `Moved to Trash. Registration backup: ${backup}` };
  try {
    const warnings: string[] = [];
    if ((await discover([adminDir], warnings)).size || warnings.length) {
      return { ...moved, warning: 'The registration contains another checkout or unreadable folders. Repo Manager left it in place.' };
    }
    await checkRegistration(adminDir, registration);
    if (!await isMissing(path)) {
      return { ...moved, warning: 'The original worktree path is occupied. Repo Manager left the registration in place.' };
    }
    const archive = join(await mkdtemp(join(gitCommonDir, 'repo-manager-registration-')), 'registration');
    await rename(adminDir, archive);
    return { path, ok: true, message: `Moved to Trash and cleared the Git worktree registration. Archived registration: ${archive}. Backup: ${backup}` };
  } catch {
    return { ...moved, warning: 'Repo Manager did not clear the registration. Check the main checkout before you reuse the branch.' };
  }
}

async function moveToTrash(checkout: Checkout, protectedPaths: string[], backupRoot: string): Promise<ActionResult> {
  const { path } = checkout;
  if (protectedPaths.some(protectedPath => contains(path, protectedPath))) {
    throw new Error('This checkout contains an application or scan folder that Repo Manager uses.');
  }
  const metadata = await lstat(join(path, '.git'));
  if (!metadata.isFile() && (!metadata.isDirectory() || checkout.gitCommonDir !== join(path, '.git'))) {
    throw new Error('This checkout uses Git metadata outside its own .git directory.');
  }
  const warnings: string[] = [];
  const nested = await discover([path], warnings);
  if (warnings.length) throw new Error('Repo Manager could not read all folders in the checkout. Refresh the scan. Then review the checkout again.');
  if (nested.size !== 1 || !nested.has(path)) throw new Error('This folder contains another checkout.');
  await checkReviewedGit(checkout);
  if (metadata.isFile()) return trashLinkedWorktree(checkout, backupRoot);
  const directory = join(checkout.gitCommonDir, 'worktrees');
  let registrations: string[];
  try {
    if (await isMissing(directory)) registrations = [];
    else {
      await physicalDirectory(directory);
      registrations = await readdir(directory);
    }
  } catch {
    throw new Error('Repo Manager could not read the linked worktree registrations. Refresh the scan. Then review the checkout again.');
  }
  if (registrations.length) throw new Error('Other worktrees use the Git metadata in this checkout. Remove those worktrees first.');
  await desktopTrash(path);
  return { path, ok: true, message: 'Moved to Trash.' };
}

export async function runActions(kind: ActionKind, checkouts: Checkout[], options: {
  roots: string[]; sessions: string; bank: string; backupRoot: string; settingsFile?: string;
}) {
  const protectedPaths = kind === 'trash' ? await Promise.all([
    ...options.roots, options.sessions, options.bank, options.backupRoot, applicationRoot, process.cwd(),
    ...(options.settingsFile ? [dirname(options.settingsFile)] : []),
  ].map(path => realpath(path).catch(() => path))) : [];
  const results: ActionResult[] = [];
  for (const checkout of checkouts) {
    try {
      const gitCommonDir = await physicalDirectory(checkout.path).then(() => readCheckoutLocation(checkout.path)).catch(() => null);
      if (gitCommonDir !== checkout.gitCommonDir) {
        throw new Error('Repo Manager could not verify the checkout location or its Git metadata. Refresh the scan. Then review the checkout again.');
      }
      results.push(kind === 'update-skills'
        ? await updateSkills(checkout, options.bank, options.backupRoot)
        : await moveToTrash(checkout, protectedPaths, options.backupRoot));
    } catch (error) {
      results.push({ path: checkout.path, ok: false, message: error instanceof Error ? error.message : 'Could not complete this action.' });
    }
  }
  return results;
}
