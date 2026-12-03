import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessCleanup } from '../src/cleanup.ts';

function repository(overrides = {}) {
  return {
    path: '/projects/example',
    kind: 'repository',
    git: { value: { changed: 0, upstream: { ahead: 0, behind: 0 } } },
    skills: { value: { changed: [], localOnly: [] } },
    ...overrides,
  };
}

test('only quiet repositories enter the cleanup shortlist', () => {
  const repo = repository();
  assert.equal(assessCleanup(repo, [repo], 29).status, 'recent');
  assert.equal(assessCleanup(repo, [repo], 30).status, 'review');
});

test('quiet repositories with known local work stay out of the shortlist', () => {
  for (const git of [{ changed: 1 }, { changed: 0, upstream: { ahead: 2 } }]) {
    const repo = repository({ git: { value: git } });
    assert.equal(assessCleanup(repo, [repo], 180).status, 'keep');
  }
  const repo = repository();
  assert.equal(assessCleanup(repo, [{ path: '/other', kind: 'worktree', repositoryPath: repo.path }], 180).status, 'keep');
  assert.equal(assessCleanup(repo, [{ path: `${repo.path}/nested` }], 180).status, 'keep');
});

test('an absent skill bank leaves installed skills for manual review', () => {
  const repo = repository({ skills: { unavailable: 'no-bank' } });
  assert.deepEqual(assessCleanup(repo, [repo], 180), {
    status: 'check', reason: 'Review the installed skills before removal.',
  });
});

test('missing evidence and possible local skill edits need a separate review', () => {
  const repo = repository();
  assert.equal(assessCleanup(repo, [repo], null).status, 'check');
  for (const checkout of [
    repository({ git: { value: { changed: 0, upstream: null } } }),
    repository({ git: { error: 'unavailable' } }),
    repository({ skills: { error: 'unavailable' } }),
    repository({ skills: { value: { changed: ['tdd'], localOnly: [] } } }),
  ]) assert.equal(assessCleanup(checkout, [checkout], 180).status, 'check');
});
