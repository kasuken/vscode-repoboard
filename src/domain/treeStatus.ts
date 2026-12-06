import { Availability, GitStatus, changedFiles, hasUncommittedWork, hasWorkToPush, worktreeChanges } from './model';

/** One status per repo, most urgent first; drives the sidebar's "Group by status", badges and the attention filter. */
export type StatusBucket = 'unavailable' | 'conflicts' | 'changes' | 'behind' | 'push' | 'stashed' | 'clean' | 'noGit' | 'unknown';

export const STATUS_BUCKETS: ReadonlyArray<{ id: StatusBucket; label: string; icon: string }> = [
  { id: 'unavailable', label: 'Unavailable', icon: 'warning' },
  { id: 'conflicts', label: 'Conflicts', icon: 'git-merge' },
  { id: 'changes', label: 'Uncommitted changes', icon: 'diff' },
  { id: 'behind', label: 'Behind remote', icon: 'arrow-down' },
  { id: 'push', label: 'To push', icon: 'arrow-up' },
  { id: 'stashed', label: 'Stashed work', icon: 'archive' },
  { id: 'clean', label: 'Up to date', icon: 'check' },
  { id: 'noGit', label: 'Not a git repo', icon: 'folder' },
  { id: 'unknown', label: 'Checking status', icon: 'sync' },
];

export interface StatusInput {
  availability?: Availability | undefined;
  git?: GitStatus | null | undefined;
}

export function statusBucket(m: StatusInput | undefined): StatusBucket {
  if (m?.availability && m.availability !== 'ok') return 'unavailable';
  if (!m || m.git === undefined) return 'unknown';
  const git = m?.git;
  if (!git) return 'noGit';
  if (git.error) return 'unavailable';
  if (git.conflicts > 0) return 'conflicts';
  if (hasUncommittedWork(git)) return 'changes';
  if (git.behind > 0) return 'behind';
  if (hasWorkToPush(git)) return 'push';
  if (git.stashes > 0) return 'stashed';
  return 'clean';
}

/** Repos you should look at, excluding unknown, clean, stashed-only and non-git states. */
export function needsAttention(m: StatusInput | undefined): boolean {
  const b = statusBucket(m);
  return b !== 'clean' && b !== 'stashed' && b !== 'noGit' && b !== 'unknown';
}

/** Whether the current branch has commits to push, rather than only other branches. */
export function currentBranchNeedsPush(git: GitStatus | null | undefined): boolean {
  return !!git && !git.detached && (git.ahead > 0 || (git.unpushed ?? 0) > 0);
}

const DEFAULT_BRANCHES = new Set(['main', 'master']);

/**
 * Compact one-line status for a sidebar row: the branch only when it is not main/master,
 * then changes, worktree edits, behind/ahead, branches to push and stashes.
 */
export function compactStatus(m: StatusInput | undefined): string {
  const bits: string[] = [];
  const git = m?.git;
  if (git) {
    if (git.detached) bits.push(`@${git.branch}`);
    else if (!DEFAULT_BRANCHES.has(git.branch)) bits.push(git.branch);
    const changes = changedFiles(git);
    if (changes) bits.push(`●${changes}`);
    const wt = worktreeChanges(git);
    if (wt) bits.push(`${changes ? '+' : '●'}${wt} wt`);
    if (git.behind) bits.push(`↓${git.behind}`);
    const toPush = git.ahead + (git.unpushed ?? 0);
    if (toPush) bits.push(`↑${toPush}${git.unpushedCapped ? '+' : ''}`);
    const branches = git.branchesToPush?.length ?? 0;
    if (branches) bits.push(`${branches} br↑`);
    if (git.stashes) bits.push(`${git.stashes} stashed`);
  }
  if (m?.availability === 'missing') bits.push('missing');
  if (m?.availability === 'offline') bits.push('offline');
  return bits.join(' ');
}
