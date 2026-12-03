export type Check<T> = { value: T; error?: never } | { error: string; value?: never };

export interface GitStatus {
  branch: string | null;
  hasRemote: boolean;
  changed: number | null;
  workingTreeError?: string;
  upstreamError?: string;
  trashReviewFingerprint?: string;
  upstream: { name: string; ahead: number; behind: number } | null;
}

export interface SkillStatus {
  changed: string[];
  localOnly: string[];
}

export type SkillCheck = Check<SkillStatus> | { unavailable: 'no-bank'; value?: never; error?: never };

export interface Checkout {
  path: string;
  name: string;
  gitCommonDir: string;
  kind: 'repository' | 'worktree';
  repositoryPath: string | null;
  activity: { pi: string | null; git: string | null; lastActivity: string | null };
  git: Check<GitStatus>;
  skills: SkillCheck;
}

export type ActionKind = 'update-skills' | 'trash';
export type ActionResult = { path: string; ok: boolean; message: string; warning?: string };

export interface RepoTrace {
  path: string;
  description: string | null;
  piDays: number[];
  gitDays: number[] | null;
}

export interface TraceHistory {
  scannedAt: string;
  windowDays: number;
  warnings: string[];
  repositories: RepoTrace[];
}

export interface Inventory {
  checkouts: Checkout[];
  scannedAt: string;
  warnings: string[];
}

export interface InventorySnapshot extends Inventory {
  scanId: string;
  scanFolders: string[];
}

export function sameFolders(a: readonly unknown[], b: readonly string[]) {
  return a.length === b.length && b.every((folder, index) => folder === a[index]);
}

export interface InventoryResponse extends InventorySnapshot {
  canEditScanFolders: boolean;
  actionToken: string;
}