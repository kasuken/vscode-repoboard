import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GitStatus } from '../src/domain/model';
import { compactStatus, currentBranchNeedsPush, needsAttention, statusBucket } from '../src/domain/treeStatus';

const git = (over: Partial<GitStatus> = {}): GitStatus => ({
  branch: 'main',
  detached: false,
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  staged: 0,
  modified: 0,
  untracked: 0,
  conflicts: 0,
  stashes: 0,
  ...over,
});

test('statusBucket: the most urgent state wins', () => {
  assert.equal(statusBucket({ availability: 'missing', git: git({ modified: 2 }) }), 'unavailable');
  assert.equal(statusBucket({ availability: 'ok', git: git({ error: 'dubious ownership' }) }), 'unavailable');
  assert.equal(statusBucket({ availability: 'ok', git: git({ conflicts: 1, modified: 3, behind: 2 }) }), 'conflicts');
  assert.equal(statusBucket({ availability: 'ok', git: git({ modified: 1, behind: 2 }) }), 'changes');
  assert.equal(statusBucket({ availability: 'ok', git: git({ worktrees: [{ path: '/w', branch: 'x', detached: false, changes: 2, prunable: false, locked: false }] }) }), 'changes');
  assert.equal(statusBucket({ availability: 'ok', git: git({ behind: 2, ahead: 1 }) }), 'behind');
  assert.equal(statusBucket({ availability: 'ok', git: git({ unpushed: 3 }) }), 'push');
  assert.equal(statusBucket({ availability: 'ok', git: git({ stashes: 1 }) }), 'stashed');
  assert.equal(statusBucket({ availability: 'ok', git: git() }), 'clean');
  assert.equal(statusBucket({ availability: 'ok', git: null }), 'noGit');
});

test('statusBucket keeps unscanned projects separate from non-git folders', () => {
  assert.equal(statusBucket(undefined), 'unknown');
  assert.equal(statusBucket({ availability: 'ok' }), 'unknown');
  assert.equal(statusBucket({ availability: 'ok', git: null }), 'noGit');
});

test('needsAttention skips clean, stash-only and non-git folders', () => {
  assert.equal(needsAttention({ availability: 'ok', git: git({ behind: 1 }) }), true);
  assert.equal(needsAttention({ availability: 'offline', git: null }), true);
  assert.equal(needsAttention({ availability: 'ok', git: git({ stashes: 2 }) }), false);
  assert.equal(needsAttention({ availability: 'ok', git: git() }), false);
  assert.equal(needsAttention({ availability: 'ok', git: null }), false);
  assert.equal(needsAttention(undefined), false);
});

test('currentBranchNeedsPush excludes other branches and detached heads', () => {
  assert.equal(currentBranchNeedsPush(git({ ahead: 1 })), true);
  assert.equal(currentBranchNeedsPush(git({ unpushed: 1, upstream: undefined })), true);
  assert.equal(currentBranchNeedsPush(git({ branchesToPush: [{ name: 'other', count: 2, kind: 'unpushed' }] })), false);
  assert.equal(currentBranchNeedsPush(git({ detached: true, ahead: 1 })), false);
  assert.equal(currentBranchNeedsPush(null), false);
});

test('compactStatus hides main/master and keeps the signals short', () => {
  assert.equal(compactStatus({ availability: 'ok', git: git() }), '');
  assert.equal(compactStatus({ availability: 'ok', git: git({ branch: 'master', behind: 197 }) }), '↓197');
  assert.equal(compactStatus({ availability: 'ok', git: git({ branch: 'feature/x', modified: 2, untracked: 2 }) }), 'feature/x ●4');
  assert.equal(compactStatus({ availability: 'ok', git: git({ branch: 'a1b2c3d', detached: true }) }), '@a1b2c3d');
  const wt = [{ path: '/w', branch: 'x', detached: false, changes: 19, prunable: false, locked: false }];
  assert.equal(
    compactStatus({ availability: 'ok', git: git({ modified: 4, behind: 10, worktrees: wt, branchesToPush: [{ name: 'b', count: 1, kind: 'unpushed' }] }) }),
    '●4 +19 wt ↓10 1 br↑',
  );
  assert.equal(compactStatus({ availability: 'ok', git: git({ worktrees: wt }) }), '●19 wt');
  assert.equal(compactStatus({ availability: 'ok', git: git({ ahead: 2, unpushed: 500, unpushedCapped: true, stashes: 1 }) }), '↑502+ 1 stashed');
  assert.equal(compactStatus({ availability: 'missing', git: null }), 'missing');
});
