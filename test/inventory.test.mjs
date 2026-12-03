import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture(t, parent = tmpdir()) {
  const base = await mkdtemp(join(await realpath(parent), '.repo-manager-test-'));
  const paths = { root: join(base, 'projects'), sessions: join(base, 'sessions'), bank: join(base, 'bank'), data: join(base, 'data') };
  await Promise.all(Object.values(paths).map(path => mkdir(path)));
  t.after(() => rm(base, { recursive: true, force: true }));
  return paths;
}

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function git(cwd, args, date) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    env: { ...cleanEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRemoteTrackingRef(path) {
  git(path, ['commit', '--allow-empty', '-qm', 'base']);
  git(path, ['remote', 'add', 'origin', '/not-contacted']);
  git(path, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
}

async function init(root, name) {
  const path = join(root, name);
  await mkdir(path);
  git(path, ['init', '-b', 'main', '--quiet']);
  return path;
}

async function start(t, { root, sessions, bank, data, gitBin }, entry = 'src/server.ts', desktop = false) {
  const service = spawn(process.execPath, [entry, ...(root ? ['--root', root] : []),
    ...(sessions ? ['--sessions', sessions] : []), ...(bank ? ['--skill-bank', bank] : []), '--port', '0', ...(desktop ? ['--desktop'] : [])],
    { env: { ...cleanEnv, HOME: dirname(data), XDG_CONFIG_HOME: dirname(data), XDG_DATA_HOME: data, GIO_USE_VFS: 'local',
      ...(gitBin && { PATH: `${gitBin}:${cleanEnv.PATH}` }) } });
  let errors = '';
  service.stderr.on('data', data => { errors = (errors + data).slice(-4096); });
  const done = once(service, 'close');
  t.after(async () => {
    service.kill();
    const stopped = await Promise.race([done.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 1500).unref())]);
    if (stopped) return;
    service.kill('SIGKILL');
    await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error(`Server ${service.pid} did not stop: ${errors}`)), 1500).unref())]);
  });
  const lines = createInterface({ input: service.stdout });
  const url = await Promise.race([
    once(lines, 'line').then(([line]) => line),
    done.then(([code]) => { throw new Error(`Server stopped before it was ready (${code}): ${errors}`); }),
    new Promise((_, reject) => { setTimeout(() => reject(new Error(
      `Server did not become ready (PID ${service.pid ?? 'unknown'}, exit ${service.exitCode ?? 'pending'}). ${errors || 'No stderr yet.'}`)), 3000).unref(); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(error => {
    throw new Error(`Server ${service.pid} did not answer HTTP: ${errors || 'No stderr yet.'}`, { cause: error });
  });
  await response.body.cancel();
  assert.equal(response.status, 200, `Readiness request failed: ${errors}`);
  if (desktop) return { url, service, done };
  return url;
}

async function startDesktopFixture(t, paths, project) {
  await cp('src', join(project, 'src'), { recursive: true });
  await mkdir(join(project, 'dist'));
  await writeFile(join(project, 'dist', 'app.js'), '// fixture');
  return start(t, paths, join(project, 'src', 'server.ts'), true);
}

test('closing the desktop window pipe stops its server', { timeout: 8000 }, async t => {
  const paths = await fixture(t);
  const { url, service, done } = await startDesktopFixture(t, paths, dirname(paths.root));
  service.stdin.end();
  assert.deepEqual(await done, [0, null]);
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }), error => error.cause?.code === 'ECONNREFUSED');
});

async function scan(url) {
  const response = await fetch(`${url}/api/inventory`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

function requestAction(url, snapshot, kind, paths, overrides = {}) {
  return fetch(`${url}/api/actions`, { method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { Origin: url, 'Content-Type': 'application/json', 'X-Repo-Manager-Token': snapshot.actionToken, ...overrides },
    body: JSON.stringify({ kind, paths, scanId: snapshot.scanId }) });
}

function saveFolders(url, snapshot, folders, token = snapshot.actionToken) {
  return fetch(`${url}/api/scan-folders`, { method: 'PUT', signal: AbortSignal.timeout(5000),
    headers: { Origin: url, 'Content-Type': 'application/json', 'X-Repo-Manager-Token': token },
    body: JSON.stringify({ previousFolders: snapshot.scanFolders, folders }) });
}

test('a new launch uses only the saved scan folders', async t => {
  const paths = await fixture(t);
  const unselected = join(dirname(paths.data), 'Projects');
  await mkdir(unselected);
  const initiallyHidden = await init(unselected, 'not-selected');
  const first = await init(paths.root, 'first');
  const url = await start(t, { data: paths.data });
  const initial = await scan(url);
  assert.deepEqual(initial.scanFolders, []);
  assert.deepEqual(initial.checkouts, []);
  assert.equal((await saveFolders(url, initial, [paths.root])).status, 204);
  assert.deepEqual((await scan(url)).checkouts.map(item => item.path), [first]);

  const reopened = await start(t, { data: paths.data });
  const loaded = await scan(reopened);
  assert.deepEqual(loaded.scanFolders, [paths.root]);
  assert.deepEqual(loaded.checkouts.map(item => item.path), [first]);
  assert.equal((await saveFolders(reopened, loaded, [paths.root, unselected])).status, 204);
  const expanded = await scan(reopened);
  assert.deepEqual(new Set(expanded.checkouts.map(item => item.path)), new Set([first, initiallyHidden]));
  assert.equal((await saveFolders(reopened, expanded, [unselected])).status, 204);
  const response = await fetch(`${reopened}/api/inventory?cached=1`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).checkouts.map(item => item.path), [initiallyHidden]);
  assert.equal((await saveFolders(reopened, await scan(reopened), [])).status, 204);
  assert.deepEqual((await scan(reopened)).checkouts, []);
});

test('the inventory and traces work without Pi', async t => {
  const paths = await fixture(t);
  const first = await init(paths.root, 'first');
  const date = '2025-02-01T12:00:00.000Z';
  git(first, ['commit', '--allow-empty', '-qm', 'initial'], date);
  await mkdir(join(first, '.agents', 'skills', 'an-installed-skill'), { recursive: true });
  const url = await start(t, { root: paths.root, data: paths.data });
  const snapshot = await scan(url);
  assert.deepEqual(snapshot.checkouts[0].activity, { pi: null, git: date, lastActivity: date });
  assert.deepEqual(snapshot.checkouts[0].skills, { unavailable: 'no-bank' });
  assert.deepEqual(snapshot.warnings, []);
  const traces = await fetch(`${url}/api/traces`, { signal: AbortSignal.timeout(5000) });
  assert.equal(traces.status, 200);
  assert.deepEqual((await traces.json()).warnings, []);
});

test('scan folders resolve parent directories after following symbolic links', async t => {
  const paths = await fixture(t);
  const home = dirname(paths.data);
  await init(home, 'outside');
  const selected = await init(paths.root, 'selected');
  const link = join(home, 'selected-link');
  await symlink(selected, link, 'dir');
  const url = await start(t, { data: paths.data });
  assert.equal((await saveFolders(url, await scan(url), [`${link}/..`])).status, 204);
  const saved = await scan(await start(t, { data: paths.data }));
  assert.deepEqual(saved.scanFolders, [paths.root]);
  assert.deepEqual(saved.checkouts.map(item => item.path), [selected]);
  const override = await start(t, { root: `${link}/..`, data: paths.data });
  assert.deepEqual((await scan(override)).checkouts.map(item => item.path), [selected]);
});

test('a saved scan folder is not followed if replaced with a symbolic link', async t => {
  const paths = await fixture(t);
  const moved = join(dirname(paths.root), 'moved');
  await mkdir(moved);
  await init(moved, 'not-selected');
  const url = await start(t, { data: paths.data });
  assert.equal((await saveFolders(url, await scan(url), [paths.root])).status, 204);
  await rm(paths.root, { recursive: true });
  await symlink(moved, paths.root, 'dir');
  const { checkouts, warnings } = await scan(url);
  assert.deepEqual(checkouts, []);
  assert.ok(warnings.some(warning => warning.includes(paths.root)));
});

test('scan folder changes require authorization and existing folders', async t => {
  const paths = await fixture(t);
  const url = await start(t, { data: paths.data });
  const initial = await scan(url);
  assert.equal((await saveFolders(url, initial, [paths.root], 'wrong')).status, 403);
  assert.equal((await saveFolders(url, initial, [join(paths.root, 'absent')])).status, 400);
  assert.deepEqual((await scan(url)).scanFolders, []);
});

test('an open instance stops using removed scan folders after another instance saves', async t => {
  const paths = await fixture(t);
  const first = await init(paths.root, 'removed');
  const editor = await start(t, { data: paths.data });
  assert.equal((await saveFolders(editor, await scan(editor), [paths.root])).status, 204);
  const other = await start(t, { data: paths.data });
  const review = await scan(other);
  assert.deepEqual(review.checkouts.map(item => item.path), [first]);
  assert.equal((await saveFolders(editor, await scan(editor), [])).status, 204);
  assert.equal((await requestAction(other, review, 'trash', [first])).status, 409);
  assert.equal((await stat(first)).isDirectory(), true);
  const traces = await fetch(`${other}/api/traces`, { signal: AbortSignal.timeout(5000) });
  assert.equal(traces.status, 409);
  const cached = await fetch(`${other}/api/inventory?cached=1`, { signal: AbortSignal.timeout(5000) });
  assert.equal(cached.status, 200);
  assert.deepEqual((await cached.json()).checkouts, []);
});

test('an old folder editor cannot restore a removed folder', async t => {
  const paths = await fixture(t);
  const added = join(dirname(paths.data), 'added');
  await mkdir(added);
  const desktop = await start(t, { data: paths.data });
  assert.equal((await saveFolders(desktop, await scan(desktop), [paths.root])).status, 204);
  const browser = await start(t, { data: paths.data });
  const oldList = await scan(browser);
  assert.equal((await saveFolders(desktop, await scan(desktop), [])).status, 204);
  assert.equal((await saveFolders(browser, oldList, [paths.root, added])).status, 412);
  const currentList = await scan(browser);
  assert.deepEqual(currentList.scanFolders, []);
  assert.equal((await saveFolders(browser, currentList, [added])).status, 204);
  assert.deepEqual((await scan(desktop)).scanFolders, [added]);
});

test('only one of two concurrent saves based on the same folder list succeeds', async t => {
  const paths = await fixture(t);
  const first = await start(t, { data: paths.data });
  const second = await start(t, { data: paths.data });
  const [firstList, secondList] = await Promise.all([scan(first), scan(second)]);
  const [left, right] = await Promise.all([
    saveFolders(first, firstList, [paths.root]), saveFolders(second, secondList, [paths.sessions]),
  ]);
  assert.notEqual(left.status, right.status);
  assert.ok([left.status, right.status].includes(204));
  const rejected = left.status === 204 ? right : left;
  assert.ok([409, 412].includes(rejected.status));
  assert.deepEqual((await scan(first)).scanFolders, [left.status === 204 ? paths.root : paths.sessions]);
});

test('terminal root overrides do not replace saved scan folders', async t => {
  const paths = await fixture(t);
  const first = await init(paths.root, 'override');
  const saved = join(dirname(paths.data), 'another-folder');
  await mkdir(saved);
  const settings = await start(t, { data: paths.data });
  assert.equal((await saveFolders(settings, await scan(settings), [saved])).status, 204);
  const override = await start(t, { root: paths.root, data: paths.data });
  const overridden = await scan(override);
  assert.deepEqual(overridden.checkouts.map(item => item.path), [first]);
  assert.equal(overridden.canEditScanFolders, false);
  assert.equal((await saveFolders(override, overridden, [paths.root])).status, 409);
  assert.deepEqual((await scan(await start(t, { data: paths.data }))).scanFolders, [saved]);
});

test('inventory derives last activity from Pi and Git', async t => {
  const paths = await fixture(t);
  const gitOnly = await init(paths.root, 'git-only');
  git(gitOnly, ['commit', '--allow-empty', '-qm', 'initial'], '2025-02-01T12:00:00Z');
  const pi = await init(paths.root, 'pi-activity');
  git(pi, ['commit', '--allow-empty', '-qm', 'initial'], '2025-01-01T12:00:00Z');
  await mkdir(join(pi, 'docs'));
  await init(paths.root, 'no-activity');
  const gitNewer = await init(paths.root, 'git-newer');
  git(gitNewer, ['commit', '--allow-empty', '-qm', 'initial'], '2025-02-03T12:00:00Z');
  await writeFile(join(paths.sessions, 'older-pi.jsonl'), [
    { type: 'session', cwd: gitNewer },
    { type: 'message', timestamp: '2025-02-01T12:00:00Z', message: { role: 'user' } },
  ].map(record => JSON.stringify(record)).join('\n'));
  const records = [
    { type: 'session', cwd: join(pi, 'docs'), timestamp: '2025-02-02T10:00:00Z' },
    { type: 'message', timestamp: '2025-02-02T12:00:00Z', message: { role: 'user', content: 'private fixture '.repeat(8200) } },
    { type: 'message', timestamp: '2025-02-02T18:00:00Z', message: { role: 'assistant', content: 'private fixture '.repeat(4500) } },
  ];
  await writeFile(join(paths.sessions, 'pi.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const url = await start(t, paths);
  const snapshot = await scan(url);
  const byName = Object.fromEntries(snapshot.checkouts.map(repo => [repo.name, repo]));
  assert.deepEqual(Object.keys(byName).sort(), ['git-newer', 'git-only', 'no-activity', 'pi-activity']);
  assert.deepEqual(byName['git-newer'].activity, { pi: '2025-02-01T12:00:00.000Z', git: '2025-02-03T12:00:00.000Z', lastActivity: '2025-02-03T12:00:00.000Z' });
  assert.deepEqual(byName['git-only'].activity, { pi: null, git: '2025-02-01T12:00:00.000Z', lastActivity: '2025-02-01T12:00:00.000Z' });
  assert.deepEqual(byName['pi-activity'].activity, { pi: '2025-02-02T12:00:00.000Z', git: '2025-01-01T12:00:00.000Z', lastActivity: '2025-02-02T12:00:00.000Z' });
  assert.deepEqual(byName['no-activity'].activity, { pi: null, git: null, lastActivity: null });
});

test('Pi activity does not expose message text through the local inventory', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  await writeFile(join(paths.sessions, 'pi.jsonl'), [
    { type: 'session', cwd: repo },
    { type: 'message', timestamp: '2025-02-01T12:00:00Z', message: { role: 'user', content: 'private fixture' } },
  ].map(record => JSON.stringify(record)).join('\n'));
  const url = await start(t, paths);
  const snapshot = await scan(url);
  assert.ok(snapshot.checkouts[0].activity.pi);
  assert.doesNotMatch(JSON.stringify(snapshot), /private fixture/);
});

test('scan compares local upstream refs, even if external filters prevent a working-tree check', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  git(repo, ['remote', 'add', 'origin', '/not-contacted']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const settings = join(dirname(paths.root), 'repo.gitconfig');
  await writeFile(settings, '[branch "main"]\n  remote = origin\n  merge = refs/heads/main\n');
  await writeFile(join(dirname(paths.root), '.gitconfig'), `[includeIf "gitdir:${join(repo, '.git')}"]\n  path = "${settings}"\n`);
  git(repo, ['commit', '--allow-empty', '-qm', 'local work']);
  const url = await start(t, paths);
  const expected = { name: 'origin/main', ahead: 1, behind: 0 };
  assert.deepEqual((await scan(url)).checkouts[0].git.value.upstream, expected);
  git(repo, ['config', 'filter.example.clean', 'false']);
  const status = (await scan(url)).checkouts[0].git.value;
  assert.deepEqual(status.upstream, expected);
  assert.equal(status.changed, null);
  assert.ok(status.workingTreeError);
});

test('a cached inventory request returns the last scan while Refresh is still running', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t);
  await init(paths.root, 'project');
  const gitBin = join(dirname(paths.data), 'bin');
  await mkdir(gitBin);
  const gate = join(gitBin, 'hold');
  const started = join(gitBin, 'started');
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
base=\${0%/*}
if [ -f "$base/hold" ]; then
  touch "$base/started"
  while [ -f "$base/hold" ]; do sleep 0.02; done
fi
PATH=\${PATH#*:} exec git "$@"
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const previous = await scan(url);
  await writeFile(gate, '');
  const refresh = fetch(`${url}/api/inventory`, { signal: AbortSignal.timeout(5000) });
  try {
    for (let attempt = 0; attempt < 100 && !await stat(started).catch(() => null); attempt++) await delay(20);
    await stat(started);
    const cached = await fetch(`${url}/api/inventory?cached=1`, { signal: AbortSignal.timeout(1000) });
    assert.equal(cached.status, 200);
    assert.equal((await cached.json()).scanId, previous.scanId);
  } finally {
    await rm(gate);
    await (await refresh).body.cancel();
  }
});

test('the cached inventory returns the last scan without hiding changes from Refresh', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  const url = await start(t, paths);
  const initial = await scan(url);
  await writeFile(join(repo, 'new-file'), 'new');
  const response = await fetch(`${url}/api/inventory?cached=1`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), initial);
  const refreshed = await scan(url);
  assert.equal(refreshed.checkouts[0].git.value.changed, 1);
  assert.notEqual(refreshed.scannedAt, initial.scannedAt);
});

test('remote configuration is independent of the branch upstream', async t => {
  const paths = await fixture(t);
  const remote = await init(paths.root, 'configured');
  await init(paths.root, 'local');
  git(remote, ['remote', 'add', 'origin', '/not-contacted']);
  const url = await start(t, paths);
  const { checkouts } = await scan(url);
  const statuses = checkouts.map(item => [item.name, item.git.value.hasRemote, item.git.value.upstream]);
  assert.deepEqual(statuses, [['configured', true, null], ['local', false, null]]);
});

test('refresh returns working-tree changes but excludes globally ignored files', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  const ignore = join(dirname(paths.root), 'ignore');
  await writeFile(ignore, 'ignored-file\n');
  await writeFile(join(dirname(paths.root), '.gitconfig'), `[core]\n  excludesFile = "${ignore}"\n`);
  await writeFile(join(repo, 'ignored-file'), 'ignored');
  const url = await start(t, paths);
  assert.equal((await scan(url)).checkouts[0].git.value.changed, 0);
  await writeFile(join(repo, 'new-file'), 'new');
  assert.equal((await scan(url)).checkouts[0].git.value.changed, 1);
});

test('skill comparison checks file contents, permissions, and links', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  for (const [base, name, body, mode] of [
    [paths.bank, 'changed', 'bank', 0o644], [paths.bank, 'mode', 'same', 0o755],
    [paths.bank, 'match', 'same', 0o644], [paths.bank, 'not-installed', 'bank', 0o644],
    [join(repo, '.agents', 'skills'), 'changed', 'edit', 0o644], [join(repo, '.agents', 'skills'), 'mode', 'same', 0o644],
    [join(repo, '.agents', 'skills'), 'match', 'same', 0o644], [join(repo, '.agents', 'skills'), 'personal', 'local', 0o644],
  ]) {
    const folder = join(base, name, 'scripts');
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'run');
    await writeFile(file, body);
    await chmod(file, mode);
  }
  for (const [base, body] of [[paths.bank, 'bank target'], [join(repo, '.agents', 'skills'), 'edit target']]) {
    await mkdir(join(base, 'linked'));
    await writeFile(join(base, 'shared'), body);
    await symlink('../shared', join(base, 'linked', 'link'));
  }
  await mkdir(join(paths.bank, 'direct'));
  await symlink(join(paths.bank, 'direct'), join(repo, '.agents', 'skills', 'direct'), 'dir');
  const localSkills = join(repo, '.agents', 'skills');
  const actualLocalSkills = join(repo, '.local-skills');
  await rename(localSkills, actualLocalSkills);
  await symlink(actualLocalSkills, localSkills, 'dir');
  const actualBank = join(dirname(paths.bank), 'actual-bank');
  await rename(paths.bank, actualBank);
  await symlink(actualBank, paths.bank, 'dir');
  const url = await start(t, paths);
  const snapshot = await scan(url);
  assert.deepEqual(snapshot.checkouts[0].skills.value, { changed: ['changed', 'linked', 'mode'], localOnly: ['personal'] });
});

test('discovery includes nested checkouts and linked Git metadata', async t => {
  const paths = await fixture(t);
  const enclosing = await init(paths.root, 'enclosing');
  const modules = join(enclosing, 'node_modules');
  await mkdir(modules);
  const path = await init(modules, 'project');
  git(path, ['commit', '--allow-empty', '-qm', 'base'], '2025-01-01T12:00:00Z');
  const metadata = join(paths.root, 'project-metadata');
  await rename(join(path, '.git'), metadata);
  await symlink(metadata, join(path, '.git'), 'dir');
  const url = await start(t, paths);
  const { checkouts } = await scan(url);
  assert.deepEqual(checkouts.map(checkout => checkout.path), [enclosing, path]);
  const nested = checkouts.find(checkout => checkout.path === path);
  assert.equal(nested.activity.git, '2025-01-01T12:00:00.000Z');
  assert.equal(nested.git.value.branch, 'main');
});

test('discovery keeps linked worktrees separate from the main checkout', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  git(repo, ['worktree', 'add', '-b', 'side', join(paths.root, 'side')]);
  const url = await start(t, paths);
  const { checkouts } = await scan(url);
  assert.deepEqual(checkouts.map(checkout => [checkout.name, checkout.git.value.branch]), [['project', 'main'], ['side', 'side']]);
  assert.equal(checkouts[0].gitCommonDir, join(repo, '.git'));
  assert.equal(checkouts[1].gitCommonDir, checkouts[0].gitCommonDir);
  assert.deepEqual(checkouts.map(checkout => [checkout.kind, checkout.repositoryPath]), [['repository', repo], ['worktree', repo]]);
});

test('a linked worktree keeps its parent identity when the main checkout is outside the scan', async t => {
  const paths = await fixture(t);
  const repo = await init(dirname(paths.root), 'outside');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  const child = join(paths.root, 'worktree');
  git(repo, ['worktree', 'add', '-b', 'side', child]);
  const url = await start(t, paths);
  const { checkouts } = await scan(url);
  assert.deepEqual(checkouts.map(checkout => [checkout.path, checkout.kind, checkout.repositoryPath]), [[child, 'worktree', repo]]);
});

test('a stray Git marker does not create a checkout or take activity from its parent', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  const nested = join(repo, 'notes');
  await mkdir(nested);
  await writeFile(join(nested, '.git'), 'not a Git checkout');
  await writeFile(join(paths.sessions, 'pi.jsonl'), [
    { type: 'session', cwd: nested },
    { type: 'message', timestamp: '2025-02-01T12:00:00Z', message: { role: 'user' } },
  ].map(record => JSON.stringify(record)).join('\n'));
  const url = await start(t, paths);
  const { checkouts, warnings } = await scan(url);
  assert.deepEqual(checkouts.map(checkout => checkout.path), [repo]);
  assert.equal(checkouts[0].activity.pi, '2025-02-01T12:00:00.000Z');
  assert.ok(warnings.some(warning => warning.includes(nested)));
});

test('bulk skill update backs up old copies and changes only selected checkouts', async t => {
  const paths = await fixture(t);
  const [first, second] = await Promise.all([init(paths.root, 'first'), init(paths.root, 'second')]);
  for (const repo of [first, second]) {
    const skills = join(repo, '.agents', 'skills');
    await mkdir(join(skills, 'shared'), { recursive: true });
    await mkdir(join(skills, 'personal'));
    await writeFile(join(skills, 'shared', 'run'), 'old');
    await writeFile(join(skills, 'personal', 'SKILL.md'), 'keep');
  }
  await mkdir(join(paths.bank, 'shared'));
  await writeFile(join(paths.bank, 'shared', 'run'), 'new');
  await chmod(join(paths.bank, 'shared', 'run'), 0o755);
  const url = await start(t, paths);
  const snapshot = await scan(url);
  const current = await scan(url);
  const rejected = await requestAction(url, snapshot, 'update-skills', [first]);
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /review the action again/);
  assert.equal(await readFile(join(first, '.agents', 'skills', 'shared', 'run'), 'utf8'), 'old');
  await assert.rejects(stat(join(paths.data, 'repo-manager', 'skill-backups')), { code: 'ENOENT' });
  const response = await requestAction(url, current, 'update-skills', [first]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true);
  const backup = results[0].message.split('Backup folder: ')[1];
  assert.equal(await readFile(join(backup, 'skills', 'shared', 'run'), 'utf8'), 'old');
  assert.equal(await readFile(join(first, '.agents', 'skills', 'shared', 'run'), 'utf8'), 'new');
  assert.equal((await stat(join(first, '.agents', 'skills', 'shared', 'run'))).mode & 0o111, 0o111);
  assert.equal(await readFile(join(first, '.agents', 'skills', 'personal', 'SKILL.md'), 'utf8'), 'keep');
  assert.equal(await readFile(join(second, '.agents', 'skills', 'shared', 'run'), 'utf8'), 'old');
  assert.equal((await requestAction(url, snapshot, 'update-skills', [second])).status, 409);
});

test('repository traces show separate Pi and Git days and bound them to twelve weeks', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  const date = offset => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12).toISOString();
  };
  git(repo, ['commit', '--allow-empty', '-qm', 'old'], date(-90));
  git(repo, ['commit', '--allow-empty', '-qm', 'recent'], date(-3));
  git(repo, ['commit', '--allow-empty', '-qm', 'same day'], date(-3));
  await writeFile(join(repo, 'README.md'), '# Project\n\nA small test project.\n');
  await writeFile(join(paths.sessions, 'pi.jsonl'), [
    { type: 'session', cwd: repo },
    { type: 'message', timestamp: date(-100), message: { role: 'user' } },
    { type: 'message', timestamp: date(-10), message: { role: 'user', content: 'trace data stays private' } },
    { type: 'message', timestamp: date(-6), message: { role: 'assistant' } },
    { type: 'message', timestamp: date(-1), message: { role: 'user' } },
  ].map(record => JSON.stringify(record)).join('\n'));
  const url = await start(t, paths);
  await scan(url);
  const response = await fetch(`${url}/api/traces`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const history = await response.json();
  assert.equal(history.windowDays, 84);
  assert.deepEqual(history.repositories, [{ path: repo, description: 'A small test project.', piDays: [73, 82], gitDays: [80] }]);
  assert.doesNotMatch(JSON.stringify(history), /trace data stays private/);
});

test('write actions reject an invalid token or a checkout absent from the inventory', async t => {
  const paths = await fixture(t);
  const repo = await init(paths.root, 'project');
  const url = await start(t, paths);
  const snapshot = await scan(url);
  assert.equal((await requestAction(url, snapshot, 'trash', [repo], { 'X-Repo-Manager-Token': 'wrong' })).status, 403);
  assert.equal((await requestAction(url, snapshot, 'trash', [repo], { Origin: 'http://localhost:4200' })).status, 403);
  assert.equal((await requestAction(url, snapshot, 'trash', [paths.root])).status, 400);
  assert.equal((await stat(repo)).isDirectory(), true);
});

test('Trash leaves the running app checkout in place when launched from another folder', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const application = await init(paths.root, 'app');
  const { url } = await startDesktopFixture(t, paths, application);
  const snapshot = await scan(url);
  assert.deepEqual(snapshot.checkouts.map(item => item.path), [application]);
  const response = await requestAction(url, snapshot, 'trash', [application]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /application/);
  assert.equal((await stat(join(application, 'src', 'server.ts'))).isFile(), true);
});

test('Trash skips checkouts when the reviewed Git facts change before confirmation', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const dirty = await init(paths.root, 'dirty');
  const ahead = await init(paths.root, 'ahead');
  initRemoteTrackingRef(ahead);
  git(ahead, ['branch', '--set-upstream-to=origin/main']);
  const url = await start(t, paths);
  const review = await scan(url);
  await writeFile(join(dirty, 'work'), 'keep this edit');
  git(ahead, ['commit', '--allow-empty', '-qm', 'local work']);
  const head = git(ahead, ['rev-parse', 'HEAD']);

  const response = await requestAction(url, review, 'trash', [dirty, ahead]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(new Map(results.map(({ path, ok }) => [path, ok])), new Map([[ahead, false], [dirty, false]]));
  assert.ok(results.every(({ message }) => /review/i.test(message)));
  assert.equal(await readFile(join(dirty, 'work'), 'utf8'), 'keep this edit');
  assert.equal(git(ahead, ['rev-parse', 'HEAD']), head);
  await assert.rejects(stat(join(paths.data, 'Trash')), { code: 'ENOENT' });
});

test('Trash skips a different dirty path or ahead commit even if counts match', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const dirty = await init(paths.root, 'dirty');
  const ahead = await init(paths.root, 'ahead');
  const untracked = join(dirty, 'untracked');
  await mkdir(untracked);
  await writeFile(join(untracked, 'old'), 'old');
  initRemoteTrackingRef(ahead);
  git(ahead, ['branch', '--set-upstream-to=origin/main']);
  git(ahead, ['commit', '--allow-empty', '-qm', 'local work']);
  const url = await start(t, paths);
  const review = await scan(url);
  await rename(join(untracked, 'old'), join(untracked, 'new'));
  git(ahead, ['commit', '--amend', '--allow-empty', '-qm', 'amended local work']);

  const response = await requestAction(url, review, 'trash', [dirty, ahead]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results.length, 2);
  assert.ok(results.every(({ ok, message }) => !ok && /review/i.test(message)));
  assert.equal(await readFile(join(untracked, 'new'), 'utf8'), 'old');
  assert.equal(git(ahead, ['log', '-1', '--format=%s']), 'amended local work');
});

test('Trash can review and move a checkout with more than 8 MiB of Git status records', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
git "$@"
case " $* " in
  *' status '*) node -e 'for (let i = 0; i < 9000; i++) process.stdout.write("? generated/" + "p".repeat(1000) + i + "\\0");' ;;
esac
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  assert.equal(review.checkouts[0].git.value?.changed, 9000);
  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
  assert.ok((await stat(join(paths.data, 'Trash', 'files', 'project', '.git'))).isDirectory());
});

test('Trash can verify an ahead commit list larger than 8 MiB', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
case " $* " in
  *' rev-list '*' --count '*) printf '205000 0\\n' ;;
  *' rev-list '*) node -e 'for (let i = 0; i < 205000; i++) process.stdout.write(i.toString(16).padStart(40, "0") + "\\n");' ;;
  *) exec git "$@" ;;
esac
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  assert.equal(review.checkouts[0].git.value?.upstream?.ahead, 205000);
  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
});

test('Trash distinguishes dirty paths that are not valid UTF-8', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  const oldPath = Buffer.concat([Buffer.from(`${repo}/`), Buffer.of(0x80)]);
  const newPath = Buffer.concat([Buffer.from(`${repo}/`), Buffer.of(0x81)]);
  await writeFile(oldPath, 'keep this edit');
  const url = await start(t, paths);
  const review = await scan(url);
  await rename(oldPath, newPath);

  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /review/i);
  assert.equal(await readFile(newPath, 'utf8'), 'keep this edit');
});

test('advancing the last known upstream alone does not invalidate the Trash review', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  const url = await start(t, paths);
  const review = await scan(url);
  const next = git(repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'upstream work']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', next]);

  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
  assert.ok((await stat(join(paths.data, 'Trash', 'files', 'project', '.git'))).isDirectory());
});

test('losing a configured upstream invalidates a Trash review', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  const url = await start(t, paths);
  const before = await scan(url);
  git(repo, ['update-ref', '-d', 'refs/remotes/origin/main']);
  const result = await requestAction(url, before, 'trash', [repo]);
  assert.equal(result.status, 200);
  const skipped = (await result.json()).results[0];
  assert.equal(skipped.ok, false);
  assert.match(skipped.message, /review/i);
  const after = await scan(url);
  const check = after.checkouts[0].git.value;
  assert.equal(check.upstream, null);
  assert.ok(check.upstreamError);
  git(repo, ['branch', '--unset-upstream']);
  const withoutUpstream = await requestAction(url, await scan(url), 'trash', [repo]);
  assert.equal(withoutUpstream.status, 200);
  assert.equal((await withoutUpstream.json()).results[0].ok, true);
});

test('Trash accepts an empty checkout with tracking configured', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'empty');
  git(repo, ['remote', 'add', 'origin', '/not-contacted']);
  git(repo, ['config', 'branch.main.remote', 'origin']);
  git(repo, ['config', 'branch.main.merge', 'refs/heads/main']);
  const url = await start(t, paths);
  const response = await requestAction(url, await scan(url), 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
  assert.ok((await stat(join(paths.data, 'Trash', 'files', 'empty', '.git'))).isDirectory());
});

test('Trash skips a checkout with unresolved upstream configuration', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  git(repo, ['config', '--unset', 'remote.origin.fetch']);
  const url = await start(t, paths);
  const review = await scan(url);
  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /review/i);
  assert.ok((await stat(repo)).isDirectory());
});

test('Trash skips a checkout when Git warns that an ignore file is unreadable', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  const exclude = join(repo, '.git', 'info', 'exclude');
  await writeFile(exclude, '# fixture\n');
  const url = await start(t, paths);
  const review = await scan(url);
  await chmod(exclude, 0);
  try {
    const response = await requestAction(url, review, 'trash', [repo]);
    assert.equal(response.status, 200);
    const { results } = await response.json();
    assert.equal(results[0].ok, false);
    assert.match(results[0].message, /review/i);
  } finally {
    if (await stat(exclude).catch(() => null)) await chmod(exclude, 0o644);
  }
});

test('Trash accepts a valid branch name ending in a nonbreaking space', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  git(repo, ['branch', '-m', 'space\u00a0']);
  const url = await start(t, paths);
  const response = await requestAction(url, await scan(url), 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
});

test('Trash accepts a valid branch name that is not UTF-8', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  const branch = Buffer.of(0x80);
  const ref = Buffer.concat([Buffer.from('refs/heads/'), branch]);
  await writeFile(Buffer.concat([Buffer.from(`${repo}/.git/`), ref]), `${git(repo, ['rev-parse', 'HEAD'])}\n`);
  await writeFile(join(repo, '.git', 'HEAD'), Buffer.concat([Buffer.from('ref: '), ref, Buffer.from('\n')]));
  const url = await start(t, paths);
  const response = await requestAction(url, await scan(url), 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true, results[0].message);
});

test('Trash skips a checkout if its upstream ref changes during the Git check', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  git(repo, ['commit', '--allow-empty', '-qm', 'local work']);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
base=\${0%/*}
case " $* " in
  *' status '*)
    if [ -f "$base/advance-upstream" ]; then
      git -C "$base/../projects/project" update-ref refs/remotes/origin/main HEAD
      rm -- "$base/advance-upstream"
    fi
    ;;
esac
exec git "$@"
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  await writeFile(join(gitBin, 'advance-upstream'), '');
  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /review/i);
  assert.equal(git(repo, ['rev-parse', 'origin/main']), git(repo, ['rev-parse', 'HEAD']));
});

test('Trash skips a checkout if HEAD changes between the comparison and working-tree check', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  initRemoteTrackingRef(repo);
  git(repo, ['branch', '--set-upstream-to=origin/main']);
  const next = git(repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'local work']);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
base=\${0%/*}
case " $* " in
  *' rev-list '*--count*)
    git "$@"
    if [ -f "$base/new-head" ]; then
      git -C "$base/../projects/project" update-ref HEAD "$(head -n 1 "$base/new-head")"
      rm -- "$base/new-head"
    fi
    ;;
  *) exec git "$@" ;;
esac
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  await writeFile(join(gitBin, 'new-head'), `${next}\n`);
  const response = await requestAction(url, review, 'trash', [repo]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /review/i);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), next);
});

test('Trash requests another review when a folder becomes unreadable', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'project');
  const folder = join(repo, 'untracked');
  await mkdir(folder);
  await writeFile(join(folder, 'work'), 'keep this edit');
  const url = await start(t, paths);
  const review = await scan(url);
  await chmod(folder, 0);
  try {
    const response = await requestAction(url, review, 'trash', [repo]);
    assert.equal(response.status, 200);
    const { results } = await response.json();
    assert.equal(results[0].ok, false);
    assert.match(results[0].message, /review/i);
  } finally { await chmod(folder, 0o700); }
  assert.equal(await readFile(join(folder, 'work'), 'utf8'), 'keep this edit');
});

test('Trash requests another review if it can no longer check Git status', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const filtered = await init(paths.root, 'filtered');
  const compared = await init(paths.root, 'compared');
  const missing = await init(paths.root, 'missing');
  initRemoteTrackingRef(compared);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
case " $* " in *' rev-list '*) exit 1;; esac
PATH=\${PATH#*:} exec git "$@"
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  assert.equal(review.checkouts.find(item => item.path === compared).git.value.upstream, null);
  git(filtered, ['config', 'filter.fixture.clean', 'false']);
  git(compared, ['branch', '--set-upstream-to=origin/main']);
  await rename(join(missing, '.git'), join(dirname(paths.root), 'saved-git'));

  const response = await requestAction(url, review, 'trash', [filtered, compared, missing]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(new Map(results.map(({ path, ok }) => [path, ok])), new Map([[compared, false], [filtered, false], [missing, false]]));
  assert.ok(results.every(({ message }) => /review/i.test(message)));
  assert.ok((await Promise.all([filtered, compared, missing].map(path => stat(path)))).every(item => item.isDirectory()));

  await writeFile(join(compared, 'work'), 'local work');
  const nextReview = await scan(url);
  const current = nextReview.checkouts.find(item => item.path === compared).git.value;
  assert.equal(current.changed, 1);
  assert.equal(current.upstream, null);
  assert.ok(current.upstreamError);
  const unchanged = await requestAction(url, nextReview, 'trash', [compared]);
  assert.equal(unchanged.status, 200);
  const skipped = (await unchanged.json()).results[0];
  assert.equal(skipped.ok, false);
  assert.match(skipped.message, /review/i);
  assert.equal(await readFile(join(compared, 'work'), 'utf8'), 'local work');
});

test('batch removal preserves uncommitted files and commits ahead of upstream in desktop Trash', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const [first, second, dirty] = await Promise.all(['first', 'second', 'dirty'].map(name => init(paths.root, name)));
  git(first, ['commit', '--allow-empty', '-qm', 'base']);
  git(first, ['remote', 'add', 'origin', '/not-contacted']);
  git(first, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(first, ['branch', '--set-upstream-to=origin/main']);
  git(first, ['commit', '--allow-empty', '-qm', 'unpublished']);
  const unpublished = git(first, ['rev-parse', 'HEAD']);
  const url = await start(t, paths);
  const snapshot = await scan(url);
  assert.equal(snapshot.checkouts.find(item => item.path === first).git.value.upstream.ahead, 1);
  await writeFile(join(dirty, 'work'), 'not committed');
  const current = await scan(url);
  const rejected = await requestAction(url, snapshot, 'trash', [first, second, dirty]);
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /review the action again/);
  assert.equal(await readFile(join(dirty, 'work'), 'utf8'), 'not committed');
  assert.equal(git(first, ['rev-parse', 'HEAD']), unpublished);
  await assert.rejects(stat(join(paths.data, 'Trash')), { code: 'ENOENT' });
  const response = await requestAction(url, current, 'trash', [first, second, dirty]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  const byPath = new Map(results.map(item => [item.path, item]));
  assert.equal(await readFile(join(paths.data, 'Trash', 'files', 'dirty', 'work'), 'utf8'), 'not committed');
  assert.equal(git(join(paths.data, 'Trash', 'files', 'first'), ['rev-parse', 'HEAD']), unpublished);
  for (const [name, path] of [['first', first], ['second', second], ['dirty', dirty]]) {
    assert.equal(byPath.get(path).ok, true, byPath.get(path).message);
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.equal((await stat(join(paths.data, 'Trash', 'files', name, '.git'))).isDirectory(), true);
  }
});

test('batch removal trashes linked worktrees and clears only their Git registrations', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'main');
  await writeFile(join(repo, '.gitignore'), 'notes.tmp\n');
  git(repo, ['add', '.gitignore']);
  git(repo, ['commit', '-qm', 'base']);
  const attached = join(repo, 'scratch', 'attached');
  const detached = join(paths.root, 'detached');
  const sibling = join(paths.root, 'sibling');
  git(repo, ['worktree', 'add', '-b', 'experiment', attached]);
  git(repo, ['worktree', 'add', '--detach', detached]);
  git(repo, ['worktree', 'add', '-b', 'keep', sibling]);
  git(repo, ['remote', 'add', 'origin', '/not-contacted']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(attached, ['branch', '--set-upstream-to=origin/main']);
  git(attached, ['commit', '--allow-empty', '-qm', 'unpublished experiment']);
  const unpublished = git(attached, ['rev-parse', 'HEAD']);
  const registration = git(attached, ['rev-parse', '--absolute-git-dir']);
  await writeFile(join(attached, 'notes.tmp'), 'keep these notes');
  await writeFile(join(attached, 'work.txt'), 'staged version\n');
  git(attached, ['add', 'work.txt']);
  await writeFile(join(attached, 'work.txt'), 'working version\n');
  const url = await start(t, paths);
  const snapshot = await scan(url);
  assert.equal(snapshot.checkouts.find(item => item.path === attached).git.value.upstream.ahead, 1);
  const response = await requestAction(url, snapshot, 'trash', [attached, detached]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.ok, true, result.message);
    assert.equal(result.warning, undefined);
    await assert.rejects(stat(result.path), { code: 'ENOENT' });
    const [, backup] = result.message.split('Backup: ');
    assert.match(await readFile(join(backup, 'recovery.txt'), 'utf8'), /git worktree repair/);
    assert.ok(await readFile(join(backup, 'registration', 'HEAD'), 'utf8'));
  }
  assert.equal(await readFile(join(paths.data, 'Trash', 'files', 'attached', 'notes.tmp'), 'utf8'), 'keep these notes');
  assert.ok(await readFile(join(paths.data, 'Trash', 'files', 'detached', '.git'), 'utf8'));
  const sharedGit = join(repo, '.git');
  const archives = (await readdir(sharedGit)).filter(name => name.startsWith('repo-manager-registration-'));
  const backlinks = await Promise.all(archives.map(name => readFile(join(sharedGit, name, 'registration', 'gitdir'), 'utf8')));
  assert.deepEqual(new Set(backlinks.map(link => link.trimEnd())), new Set([join(attached, '.git'), join(detached, '.git')]));
  const remaining = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree '));
  assert.deepEqual(remaining, [`worktree ${repo}`, `worktree ${sibling}`]);
  assert.equal(git(repo, ['rev-parse', 'experiment']), unpublished);

  const attachedBackup = results.find(item => item.path === attached).message.split('Backup: ')[1];
  assert.match(await readFile(join(attachedBackup, 'staged.patch'), 'utf8'), /^\+staged version$/m);
  assert.equal(await readFile(join(paths.data, 'Trash', 'files', 'attached', 'work.txt'), 'utf8'), 'working version\n');
  await rename(join(paths.data, 'Trash', 'files', 'attached'), attached);
  await cp(join(attachedBackup, 'registration'), registration, { recursive: true });
  git(attached, ['worktree', 'repair']);
  assert.equal(git(attached, ['branch', '--show-current']), 'experiment');
  assert.equal(git(attached, ['show', ':work.txt']), 'staged version');
  assert.equal(await readFile(join(attached, 'work.txt'), 'utf8'), 'working version\n');
  assert.equal(await readFile(join(attached, 'notes.tmp'), 'utf8'), 'keep these notes');
});

test('worktree registration cleanup does not require Trash on the main repository volume', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const linked = join(paths.root, 'linked');
  git(main, ['worktree', 'add', '--detach', linked]);
  const registration = git(linked, ['rev-parse', '--absolute-git-dir']);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'gio'), `#!/bin/sh
for path do :; done
case "$path" in */.git/worktrees/*) exit 1 ;; esac
PATH=\${PATH#*:} exec gio "$@"
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const response = await requestAction(url, await scan(url), 'trash', [linked]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true);
  assert.equal(results[0].warning, undefined);
  await assert.rejects(stat(registration), { code: 'ENOENT' });
  assert.ok((await stat(join(paths.data, 'Trash', 'files', 'linked'))).isDirectory());
});

test('Trash preserves a checkout nested in a linked worktree registration', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const selected = join(paths.root, 'selected');
  git(main, ['worktree', 'add', '--detach', selected]);
  const metadata = git(selected, ['rev-parse', '--absolute-git-dir']);
  const nested = await init(metadata, 'local-checkout');
  await writeFile(join(nested, 'work'), 'keep this edit');
  const url = await start(t, paths);
  const response = await requestAction(url, await scan(url), 'trash', [selected]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, true);
  assert.ok(results[0].warning);
  assert.equal(await readFile(join(nested, 'work'), 'utf8'), 'keep this edit');
  assert.ok((await stat(join(paths.data, 'Trash', 'files', 'selected'))).isDirectory());
});

test('Trash does not use a sibling worktree registration', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const selected = join(paths.root, 'selected');
  const sibling = join(paths.root, 'sibling');
  for (const worktree of [selected, sibling]) git(main, ['worktree', 'add', '--detach', worktree]);
  const siblingRegistration = git(sibling, ['rev-parse', '--absolute-git-dir']);
  const url = await start(t, paths);
  const review = await scan(url);
  await cp(join(sibling, '.git'), join(selected, '.git'));
  const response = await requestAction(url, review, 'trash', [selected]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /registration does not match/);
  assert.match(results[0].message, /review/i);
  assert.ok((await Promise.all([selected, sibling, siblingRegistration].map(path => stat(path)))).every(item => item.isDirectory()));
});

test('worktree removal preserves a restored checkout and late registration locks', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const before = join(paths.root, 'lock-before');
  const after = join(paths.root, 'lock-after');
  const restored = join(paths.root, 'restored');
  for (const worktree of [before, after, restored]) git(main, ['worktree', 'add', '--detach', worktree]);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
base=\${0%/*}
case " $* " in
  *'/lock-before '*' diff '*)
    git "$@"
    git -C "$base/../projects/main" worktree lock "$base/../projects/lock-before"
    ;;
  *) exec git "$@" ;;
esac
`, { mode: 0o755 });
  await writeFile(join(gitBin, 'gio'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
for path do :; done
case "$path" in
  */lock-after) git -C "$path" worktree lock "$path"; gio "$@" ;;
  */restored) gio "$@"; mv -- "$XDG_DATA_HOME/Trash/files/restored" "$path" ;;
  *) exec gio "$@" ;;
esac
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const response = await requestAction(url, await scan(url), 'trash', [before, after, restored]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  const byPath = new Map(results.map(item => [item.path, item]));
  assert.equal(byPath.get(before).ok, false);
  assert.equal(byPath.get(after).ok, true);
  assert.ok(byPath.get(after).warning);
  assert.equal(byPath.get(restored).ok, true);
  assert.match(byPath.get(restored).warning, /original worktree path is occupied/);
  assert.ok((await stat(before)).isDirectory());
  assert.ok((await stat(restored)).isDirectory());
  assert.match(git(main, ['worktree', 'list', '--porcelain']), /worktree .*\/lock-after\n[^\n]+\ndetached\nlocked/);
  assert.equal(git(restored, ['rev-parse', 'HEAD']), git(main, ['rev-parse', 'HEAD']));
});

test('Trash skips a detached worktree whose commit loses its protecting ref during backup', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const linked = join(paths.root, 'detached');
  git(main, ['worktree', 'add', '--detach', linked]);
  git(linked, ['commit', '--allow-empty', '-qm', 'local work']);
  git(linked, ['branch', 'protect']);
  const gitBin = join(dirname(paths.root), 'bin');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
case " $* " in
  *' diff '*) git "$@"; git -C "\${0%/*}/../projects/main" branch -D protect >/dev/null ;;
  *) exec git "$@" ;;
esac
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const response = await requestAction(url, await scan(url), 'trash', [linked]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /No branch, tag, or last known remote ref/);
  assert.equal(git(linked, ['log', '-1', '--format=%s']), 'local work');
});

test('Trash keeps a main checkout with an unreadable worktree registration directory', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const linked = join(dirname(paths.root), 'linked');
  git(main, ['worktree', 'add', '--detach', linked]);
  const url = await start(t, paths);
  const review = await scan(url);
  const registrations = join(main, '.git', 'worktrees');
  await chmod(registrations, 0);
  try {
    const response = await requestAction(url, review, 'trash', [main]);
    assert.equal(response.status, 200);
    const { results } = await response.json();
    assert.equal(results[0].ok, false);
    assert.match(results[0].message, /review/i);
  } finally {
    if (await stat(registrations).catch(() => null)) await chmod(registrations, 0o700);
  }
  assert.equal(git(linked, ['rev-parse', 'HEAD']), git(main, ['rev-parse', 'HEAD']));
});

test('Trash keeps a main checkout in use by a worktree added during the status check', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const main = await init(paths.root, 'main');
  git(main, ['commit', '--allow-empty', '-qm', 'base']);
  const gitBin = join(dirname(paths.root), 'bin');
  const linked = join(dirname(paths.root), 'linked');
  await mkdir(gitBin);
  await writeFile(join(gitBin, 'git'), `#!/bin/sh
set -eu
export PATH=\${PATH#*:}
base=\${0%/*}
case " $* " in
  *' status '*)
    if [ -f "$base/add-worktree" ]; then
      rm -- "$base/add-worktree"
      git -C "$base/../projects/main" worktree add --quiet --detach "$base/../linked"
    fi
    ;;
esac
exec git "$@"
`, { mode: 0o755 });
  const url = await start(t, { ...paths, gitBin });
  const review = await scan(url);
  await writeFile(join(gitBin, 'add-worktree'), '');
  const response = await requestAction(url, review, 'trash', [main]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /Other worktrees use/);
  assert.equal(git(linked, ['rev-parse', 'HEAD']), git(main, ['rev-parse', 'HEAD']));
});

test('worktree removal leaves locked and unreferenced detached worktrees in place', { skip: process.platform !== 'linux' }, async t => {
  const paths = await fixture(t, homedir());
  const repo = await init(paths.root, 'main');
  git(repo, ['commit', '--allow-empty', '-qm', 'base']);
  const locked = join(paths.root, 'locked');
  const detached = join(paths.root, 'detached');
  for (const path of [locked, detached]) git(repo, ['worktree', 'add', '--detach', path]);
  git(repo, ['worktree', 'lock', locked]);
  git(detached, ['commit', '--allow-empty', '-qm', 'unreferenced work']);
  const url = await start(t, paths);
  const response = await requestAction(url, await scan(url), 'trash', [repo, locked, detached]);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results.length, 3);
  assert.ok(results.every(item => !item.ok));
  const reasons = new Map(results.map(item => [item.path, item.message]));
  assert.match(reasons.get(repo), /Other worktrees use/);
  assert.match(reasons.get(locked), /locked/);
  assert.match(reasons.get(detached), /No branch, tag, or last known remote ref/);
  assert.ok((await Promise.all([repo, locked, detached].map(path => stat(path)))).every(item => item.isDirectory()));
});
