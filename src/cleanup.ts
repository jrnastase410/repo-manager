import type { Checkout } from './contract.ts';

export const quietDays = 30;

type CleanupStatus = 'recent' | 'review' | 'keep' | 'check';

export function assessCleanup(checkout: Checkout, inventory: Checkout[], days: number | null): { status: CleanupStatus; reason: string } {
  if (days !== null && days < quietDays) return { status: 'recent', reason: 'Recent Pi or Git activity.' };
  const git = checkout.git.value;
  if (git?.changed) return { status: 'keep', reason: 'Uncommitted changes.' };
  if (git?.upstream?.ahead) return { status: 'keep', reason: 'Commits ahead of the last known upstream.' };
  if (inventory.some(item => item.kind === 'worktree' && item.repositoryPath === checkout.path)) {
    return { status: 'keep', reason: 'Linked worktrees still use this repository.' };
  }
  if (inventory.some(item => item.path.startsWith(`${checkout.path}/`))) {
    return { status: 'keep', reason: 'Contains another checkout.' };
  }
  if (!git || git.changed === null) return { status: 'check', reason: 'Working tree status unavailable.' };
  if (days === null) return { status: 'check', reason: 'No Pi activity or Git commit recorded.' };
  if (!git.upstream) return { status: 'check', reason: git.upstreamError ?? 'No last known upstream to compare.' };
  if (!checkout.skills.value) return { status: 'check', reason: checkout.skills.error
    ? 'Skill comparison unavailable.' : 'Review the installed skills before removal.' };
  if (checkout.skills.value.localOnly.length) return { status: 'check', reason: 'Contains skills not in the skill bank.' };
  if (checkout.skills.value.changed.length) return { status: 'check', reason: 'Skill differences may be local edits.' };
  return { status: 'review', reason: 'No uncommitted changes or ahead commits in the last scan.' };
}
