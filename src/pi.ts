import { open, readdir, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { calendarDay } from './calendar.ts';

function parse(line: string) {
  try { return JSON.parse(line); } catch { return null; }
}

export function dateString(value: unknown): string | null {
  const time = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
}

async function* userDates(file: FileHandle, size: number, start: number) {
  const block = Buffer.alloc(65536);
  let suffix: Buffer[] = [];
  function userMessageDate(bytes: Buffer) {
    if (suffix.length) bytes = Buffer.concat([bytes, ...suffix.reverse()]);
    suffix = [];
    if (!bytes.includes('"user"')) return null;
    const record = parse(bytes.toString());
    return record?.type === 'message' && record.message?.role === 'user'
      ? dateString(record.timestamp) ?? dateString(record.message.timestamp) : null;
  }
  while (size > start) {
    const length = Math.min(size - start, block.length);
    size -= length;
    const { bytesRead } = await file.read(block, 0, length, size);
    if (bytesRead !== length) throw new Error('Pi session changed while reading it.');
    let end = length;
    while (end > 0) {
      const newline = block.lastIndexOf(10, end - 1);
      if (newline < 0) break;
      const timestamp = userMessageDate(block.subarray(newline + 1, end));
      if (timestamp) yield timestamp;
      end = newline;
    }
    suffix.push(Buffer.from(block.subarray(0, end)));
  }
  const first = userMessageDate(Buffer.alloc(0));
  if (first) yield first;
}

async function visitSessions(root: string, checkoutPaths: Set<string>, warnings: string[],
  visit: (cwd: string, timestamps: AsyncGenerator<string>) => Promise<void>, since?: number) {
  const folders = [root];
  let unreadable = 0;
  while (folders.length) {
    const folder = folders.pop()!;
    try {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) folders.push(path);
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        try {
          const file = await open(path, 'r');
          try {
            const stats = await file.stat();
            if (since !== undefined && calendarDay(stats.mtime.toISOString()) < since) continue;
            const header = Buffer.allocUnsafe(8192);
            const { bytesRead } = await file.read(header, 0, header.length, 0);
            const end = header.subarray(0, bytesRead).indexOf(10);
            if (end < 0 && bytesRead === header.length) throw new Error('Pi session header exceeds the read limit.');
            const record = parse(header.toString('utf8', 0, end < 0 ? bytesRead : end));
            if (record?.type !== 'session' || typeof record.cwd !== 'string') continue;
            let cwd = await realpath(record.cwd).catch(() => record.cwd as string);
            while (!checkoutPaths.has(cwd) && cwd !== dirname(cwd)) cwd = dirname(cwd);
            if (!checkoutPaths.has(cwd) || end < 0) continue;
            await visit(cwd, userDates(file, stats.size, end + 1));
          } finally { await file.close(); }
        } catch { unreadable++; }
      }
    } catch (error) {
      if (folder === root) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) warnings.push(`Could not read Pi sessions at ${root}.`);
      } else unreadable++;
    }
  }
  if (unreadable) warnings.push(`Could not read ${unreadable} Pi session ${unreadable === 1 ? 'file or folder' : 'files or folders'}.`);
}

export async function readPiActivity(root: string, checkoutPaths: Set<string>, warnings: string[]) {
  const activity = new Map<string, string>();
  await visitSessions(root, checkoutPaths, warnings, async (cwd, timestamps) => {
    const previous = activity.get(cwd);
    for await (const last of timestamps) {
      if (!previous || last > previous) activity.set(cwd, last);
      break;
    }
  });
  return activity;
}

export async function readPiTrace(root: string, checkouts: Set<string>, repositories: Set<string>, start: number, end: number) {
  const days = new Map<string, Set<number>>();
  const warnings: string[] = [];
  await visitSessions(root, checkouts, warnings, async (cwd, timestamps) => {
    if (!repositories.has(cwd)) return;
    const active = days.get(cwd) ?? new Set<number>();
    days.set(cwd, active);
    for await (const timestamp of timestamps) {
      const day = calendarDay(timestamp);
      if (day >= start && day <= end) active.add(day);
    }
  }, start);
  return { days, warnings };
}
