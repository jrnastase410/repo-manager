import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { calendarDay, traceDays } from './calendar.ts';
import type { Checkout, Inventory, RepoTrace, TraceHistory } from './contract.ts';
import { git, parallelItems, readCheckoutLocation } from './inventory.ts';
import { readPiTrace } from './pi.ts';

async function readDescription(path: string): Promise<string | null> {
  for (const name of ['README.md', 'readme.md', 'README.txt', 'README']) {
    try {
      const file = await open(join(path, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) continue;
        const buffer = Buffer.allocUnsafe(8192);
        const { bytesRead } = await file.read(buffer);
        const content = buffer.toString('utf8', 0, bytesRead).replace(/<!--[\s\S]*?-->/g, '')
          .replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '').replace(/^```[^\n]*\n[\s\S]*?^```/gm, '');
        for (const line of content.split('\n')) {
          const text = line.trim().replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
          if (line.trim().startsWith('![') || !/^[\p{L}\p{N}]/u.test(text) || /^(https?:\/\/|www\.)/i.test(text)) continue;
          return text.length > 150 ? `${text.slice(0, 147).trimEnd()}…` : text;
        }
      } finally { await file.close(); }
    } catch {}
  }
  return null;
}

async function readGitDays(checkout: Checkout, start: number, end: number) {
  if (checkout.activity.git === null) return checkout.git.error ? null : [];
  const from = new Date(start * 86400000).toISOString().slice(0, 10);
  const raw = await git(checkout.path, 'log', '--no-show-signature', '--format=%ct', `--since-as-filter=${from}T00:00:00`, 'HEAD', '--');
  const days = new Set<number>();
  for (const seconds of raw.split('\n')) {
    if (!/^\d+$/.test(seconds)) continue;
    const day = calendarDay(new Date(Number(seconds) * 1000).toISOString());
    if (day >= start && day <= end) days.add(day - start);
  }
  return Array.from(days).sort((a, b) => a - b);
}

export async function scanTraces(inventory: Inventory, sessions: string): Promise<TraceHistory> {
  const end = calendarDay(inventory.scannedAt);
  const start = end - traceDays + 1;
  const repositories = inventory.checkouts.filter(item => item.kind === 'repository');
  const checkouts = new Set(inventory.checkouts.map(item => item.path));
  const pi = readPiTrace(sessions, checkouts, new Set(repositories.map(item => item.path)), start, end);
  const results: RepoTrace[] = [];
  await parallelItems([...repositories], async checkout => {
    let gitDays: number[] | null = null;
    let description: string | null = null;
    const commonDir = await readCheckoutLocation(checkout.path).catch(() => null);
    if (commonDir === checkout.gitCommonDir) {
      [gitDays, description] = await Promise.all([readGitDays(checkout, start, end).catch(() => null), readDescription(checkout.path)]);
    }
    results.push({ path: checkout.path, description, gitDays, piDays: [] });
  });
  const { days, warnings } = await pi;
  for (const repo of results) repo.piDays = Array.from(days.get(repo.path) ?? [], day => day - start).sort((a, b) => a - b);
  return { scannedAt: inventory.scannedAt, windowDays: traceDays, warnings, repositories: results };
}
