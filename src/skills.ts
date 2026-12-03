import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { SkillCheck, SkillStatus } from './contract.ts';

async function statIfPresent(path: string, read = lstat) {
  try { return await read(path); } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return null;
  }
}

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

const entryTypeAndExecutableBits = 0o170000 | 0o111;

function compareWithin(localRoot: string, bankRoot: string) {
  const activeLinks = new Set<string>();
  return async function compareEntries(a: string, b: string): Promise<boolean> {
    const [left, right] = await Promise.all([lstat(a), lstat(b)]);
    if ((left.mode & entryTypeAndExecutableBits) !== (right.mode & entryTypeAndExecutableBits)) return false;
    if (left.isSymbolicLink()) {
      if (await readlink(a) !== await readlink(b)) return false;
      const [localTarget, bankTarget] = await Promise.all([realpath(a), realpath(b)]);
      if (!localTarget.startsWith(localRoot + sep) || !bankTarget.startsWith(bankRoot + sep)) {
        throw new Error('Linked skill entry is outside the skill roots.');
      }
      const pair = `${localTarget}\0${bankTarget}`;
      if (activeLinks.has(pair)) throw new Error('Linked skill entries form a cycle.');
      activeLinks.add(pair);
      try { return await compareEntries(localTarget, bankTarget); } finally { activeLinks.delete(pair); }
    }
    if (left.isFile()) return left.size === right.size && await digest(a) === await digest(b);
    if (!left.isDirectory()) throw new Error('Unsupported entry in a skill directory.');
    const [localNames, bankNames] = await Promise.all([readdir(a), readdir(b)]);
    localNames.sort(); bankNames.sort();
    if (localNames.length !== bankNames.length || localNames.some((name, index) => name !== bankNames[index])) return false;
    for (const name of localNames) if (!await compareEntries(join(a, name), join(b, name))) return false;
    return true;
  };
}

export async function readSkillStatus(checkout: string, bank: string): Promise<SkillCheck> {
  const installed = join(checkout, '.agents', 'skills');
  const value: SkillStatus = { changed: [], localOnly: [] };
  try {
    const dir = await statIfPresent(installed);
    if (!dir) return { value };
    if (!(await stat(installed)).isDirectory()) return { error: 'The installed skills path is not a directory.' };
    const entries = (await readdir(installed, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name).sort();
    if (!entries.length) return { value };
    const sourceDir = await statIfPresent(bank, stat);
    if (!sourceDir) return { unavailable: 'no-bank' };
    if (!sourceDir.isDirectory()) return { error: 'The skill bank is not a directory.' };
    const compareEntries = compareWithin(await realpath(installed), await realpath(bank));
    for (const name of entries) {
      const source = join(bank, name);
      const localCopy = join(installed, name);
      if (!(await statIfPresent(source))) value.localOnly.push(name);
      else if (await realpath(localCopy) !== await realpath(source) && !await compareEntries(localCopy, source)) value.changed.push(name);
    }
    return { value };
  } catch {
    return { error: 'Could not compare installed skills with the skill bank.' };
  }
}
