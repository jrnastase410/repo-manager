import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { sameFolders } from './contract.ts';

function parseFolders(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length > 3000) return null;
  const folders = new Set<string>();
  for (const folder of input) {
    if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0')) return null;
    folders.add(folder);
  }
  return [...folders];
}

export class ScanFoldersReadError extends Error {}

export async function loadScanFolders(file: string): Promise<string[]> {
  try {
    const folders = parseFolders(JSON.parse(await readFile(file, 'utf8')));
    if (folders) return folders;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
  }
  throw new ScanFoldersReadError(`Could not read ${file}. Rename the file. Then select Refresh to set up scan folders again.`);
}

async function validateScanFolders(input: unknown, current: string[]): Promise<string[] | null> {
  const folders = parseFolders(input);
  if (!folders) return null;
  const validated = new Set<string>();
  for (const folder of folders) {
    if (current.includes(folder)) { validated.add(folder); continue; }
    const canonical = await realpath(folder).catch(() => null);
    if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) return null;
    validated.add(canonical);
  }
  return [...validated];
}

export async function saveScanFolders(file: string, previousFolders: readonly unknown[], input: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return 'locked';
    throw error;
  }
  try {
    const current = await loadScanFolders(file);
    if (!sameFolders(previousFolders, current)) return 'stale';
    const folders = await validateScanFolders(input, current);
    if (!folders) return 'invalid';
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(folders, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    return 'saved';
  } finally { await rmdir(lock); }
}
