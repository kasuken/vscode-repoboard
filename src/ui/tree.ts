import * as os from 'node:os';
import * as vscode from 'vscode';
import { App, settings } from '../app';
import { branchToPushLabel } from '../domain/gitParse';
import { fetchFreshness } from '../domain/freshness';
import { Collection, Project, ProjectMeta, WorktreeInfo, idlePhrase, pinStaleness, worktreeChanges } from '../domain/model';
import { displayPath, pathKey } from '../domain/paths';
import { relativeTime, sortProjects } from '../domain/search';
import { STATUS_BUCKETS, StatusBucket, compactStatus, currentBranchNeedsPush, needsAttention, statusBucket } from '../domain/treeStatus';

type Node =
  | { kind: 'group'; id: string; label: string; icon: string; projects: Project[]; collapsed?: boolean; showAttention?: boolean }
  | { kind: 'project'; project: Project }
  | { kind: 'worktree'; project: Project; worktree: WorktreeInfo };

export type TreeGroupBy = 'collection' | 'status' | 'none';

const GROUP_BY_KEY = 'tree.groupBy';
const ATTENTION_KEY = 'tree.attentionOnly';
const DECORATION_SCHEME = 'repoboard';

/** Commands the tooltip action links may run. */
const TOOLTIP_COMMANDS = [
  'repoBoard.item.open',
  'repoBoard.item.openNewWindow',
  'repoBoard.item.terminal',
  'repoBoard.item.fetch',
  'repoBoard.item.pull',
  'repoBoard.item.push',
  'repoBoard.item.remote',
  'repoBoard.item.edit',
];

/** Sidebar tree: grouped by collection (Pinned first), by status or flat — with compact status inline. */
export class ProjectTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;
  private view: vscode.TreeView<Node> | undefined;
  private readonly onChange = () => this.schedule();
  private readonly onMeta = () => this.schedule();

  constructor(private readonly app: App) {
    app.projects.on('change', this.onChange);
    app.meta.on('update', this.onMeta);
    this.syncContext();
  }

  get groupBy(): TreeGroupBy {
    return this.app.context.globalState.get<TreeGroupBy>(GROUP_BY_KEY, 'collection');
  }

  get attentionOnly(): boolean {
    return this.app.context.globalState.get<boolean>(ATTENTION_KEY, false);
  }

  async setGroupBy(mode: TreeGroupBy): Promise<void> {
    await this.app.context.globalState.update(GROUP_BY_KEY, mode);
    this.syncContext();
    this.emitter.fire(undefined);
  }

  async setAttentionOnly(on: boolean): Promise<void> {
    await this.app.context.globalState.update(ATTENTION_KEY, on);
    this.syncContext();
    this.emitter.fire(undefined);
  }

  /** The tree view shows a message line when the attention filter is on. */
  attach(view: vscode.TreeView<Node>): void {
    this.view = view;
  }

  private syncContext(): void {
    void vscode.commands.executeCommand('setContext', 'repoBoard.tree.groupBy', this.groupBy);
    void vscode.commands.executeCommand('setContext', 'repoBoard.tree.attentionOnly', this.attentionOnly);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emitter.fire(undefined), 250);
  }

  private meta(p: Project): ProjectMeta | undefined {
    return this.app.meta.get(p.path);
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (node?.kind === 'group') {
      return node.projects.map((project) => ({ kind: 'project', project }));
    }
    if (node?.kind === 'project') {
      const trees = this.meta(node.project)?.git?.worktrees ?? [];
      return trees.map((worktree) => ({ kind: 'worktree', project: node.project, worktree }));
    }
    if (node) {
      return [];
    }
    // The first call can come before activation has read the catalog.
    await this.app.projects.ensureLoaded();
    const catalog = this.app.projects.current;
    if (catalog.projects.length === 0) {
      this.setMessage(undefined);
      return [];
    }
    const meta = Object.fromEntries(catalog.projects.map((p) => [p.id, this.meta(p)]));
    let sorted = sortProjects(catalog.projects, meta, settings().defaultSort);
    if (this.attentionOnly) {
      sorted = sorted.filter((p) => needsAttention(this.meta(p)));
      this.setMessage(sorted.length ? `${sorted.length} of ${catalog.projects.length} repos need attention.` : 'No repos match the attention filter.');
    } else {
      this.setMessage(undefined);
    }
    switch (this.groupBy) {
      case 'status':
        return this.byStatus(sorted);
      case 'none':
        return [...sorted.filter((p) => p.pinned), ...sorted.filter((p) => !p.pinned)].map((project) => ({ kind: 'project', project }));
      default:
        return this.byCollection(sorted, catalog.collections);
    }
  }

  private byCollection(sorted: Project[], collections: Collection[]): Node[] {
    const groups: Node[] = [];
    const pinned = sorted.filter((p) => p.pinned);
    if (pinned.length) {
      groups.push({ kind: 'group', id: '__pinned', label: 'Pinned', icon: 'pinned', projects: pinned, showAttention: true });
    }
    for (const c of collections) {
      const members = sorted.filter((p) => !p.pinned && p.collectionId === c.id);
      if (members.length) {
        groups.push({ kind: 'group', id: c.id, label: c.name, icon: 'folder-library', projects: members, showAttention: true });
      }
    }
    const loose = sorted.filter((p) => !p.pinned && !p.collectionId);
    if (loose.length) {
      if (groups.length === 0) {
        return loose.map((project) => ({ kind: 'project', project }));
      }
      groups.push({ kind: 'group', id: '__ungrouped', label: collections.length ? 'Ungrouped' : 'Repos', icon: 'repo', projects: loose, showAttention: true });
    }
    return groups;
  }

  private byStatus(sorted: Project[]): Node[] {
    const buckets = new Map<StatusBucket, Project[]>();
    for (const p of sorted) {
      const b = statusBucket(this.meta(p));
      buckets.set(b, [...(buckets.get(b) ?? []), p]);
    }
    return STATUS_BUCKETS.filter((b) => buckets.has(b.id)).map((b) => ({
      kind: 'group',
      id: `status:${b.id}`,
      label: b.label,
      icon: b.icon,
      projects: buckets.get(b.id)!,
      collapsed: b.id === 'clean' || b.id === 'noGit',
    }));
  }

  private setMessage(message: string | undefined): void {
    if (this.view) this.view.message = message;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, node.collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = `group:${node.id}`;
      const attention = node.showAttention && !this.attentionOnly ? node.projects.filter((p) => needsAttention(this.meta(p))).length : 0;
      item.description = attention ? `${node.projects.length} · ${attention} need attention` : String(node.projects.length);
      item.iconPath = new vscode.ThemeIcon(node.icon);
      item.contextValue = 'group';
      return item;
    }
    if (node.kind === 'worktree') {
      return worktreeItem(node.project, node.worktree);
    }
    const p = node.project;
    const m = this.meta(p);
    const git = m?.git;
    const trees = git?.worktrees ?? [];
    const bucket = statusBucket(m);
    const item = new vscode.TreeItem(p.name, trees.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.id = `project:${pathKey(p.path)}`;
    item.description = compactStatus(m);
    // The decoration provider colours the label and adds a badge from the bucket in the query.
    item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: `/${p.id}`, query: bucket });
    const current = this.app.isCurrent(p);
    item.iconPath = current
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.green'))
      : bucket === 'unavailable'
        ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
        : new vscode.ThemeIcon(git ? 'repo' : 'folder');
    item.tooltip = this.tooltip(p, m, current);
    const tokens = ['project'];
    if (p.pinned) tokens.push('pinned');
    if (git) tokens.push('git');
    if (git?.upstream) tokens.push('upstream');
    if (git?.behind) tokens.push('behind');
    if (currentBranchNeedsPush(git)) tokens.push('push');
    item.contextValue = tokens.join(';');
    item.command = { command: 'repoBoard.item.open', title: 'Open', arguments: [node] };
    return item;
  }

  private tooltip(p: Project, m: ProjectMeta | undefined, current: boolean): vscode.MarkdownString {
    const git = m?.git;
    const tip = new vscode.MarkdownString(undefined, true);
    tip.isTrusted = { enabledCommands: TOOLTIP_COMMANDS };
    const stale = pinStaleness(p, settings().pinStaleDays);
    tip.appendMarkdown(`**${escapeMd(p.name)}**${current ? ' · _current_' : ''}${stale.stale ? ` · ${idlePhrase(stale.idleMs)}` : ''}\n\n`);
    if (p.description) tip.appendMarkdown(`${escapeMd(p.description)}\n\n`);
    tip.appendMarkdown(`\`${escapeMd(displayPath(p.path, os.homedir()))}\`\n\n`);
    if (git) {
      tip.appendMarkdown(`$(git-branch) ${escapeMd(git.branch)}${git.upstream ? ` → ${escapeMd(git.upstream)}` : ''}  \n`);
      if (git.lastCommit) {
        tip.appendMarkdown(`$(git-commit) ${escapeMd(git.lastCommit.subject)} · ${relativeTime(git.lastCommit.time * 1000)}  \n`);
      }
      const parts = [
        git.staged && `${git.staged} staged`,
        git.modified && `${git.modified} modified`,
        git.untracked && `${git.untracked} untracked`,
        git.conflicts && `${git.conflicts} conflicts`,
      ].filter(Boolean);
      if (parts.length) tip.appendMarkdown(`$(diff) ${parts.join(', ')}  \n`);
      const wtChanges = worktreeChanges(git);
      if (wtChanges) tip.appendMarkdown(`$(repo-forked) ${wtChanges} change${wtChanges === 1 ? '' : 's'} in worktrees  \n`);
      if (git.behind) tip.appendMarkdown(`$(arrow-down) ${git.behind} commit${git.behind === 1 ? '' : 's'} to pull  \n`);
      if (git.ahead) tip.appendMarkdown(`$(arrow-up) ${git.ahead} commit${git.ahead === 1 ? '' : 's'} to push  \n`);
      if (git.unpushed) tip.appendMarkdown(`$(arrow-up) ${git.unpushed}${git.unpushedCapped ? ' or more' : ''} commit${git.unpushed === 1 && !git.unpushedCapped ? '' : 's'} on ${escapeMd(git.branch)} not on any remote  \n`);
      for (const b of git.branchesToPush ?? []) tip.appendMarkdown(`$(git-branch) ${escapeMd(branchToPushLabel(b))}  \n`);
      if (git.stashes) {
        const oldest = git.stashList?.[git.stashList.length - 1];
        const age = oldest && git.stashList!.length === git.stashes ? ` (oldest ${relativeTime(oldest.time * 1000)})` : '';
        tip.appendMarkdown(`$(archive) ${git.stashes} stash${git.stashes === 1 ? '' : 'es'}${escapeMd(age)}  \n`);
      }
      const fresh = fetchFreshness(git);
      if (fresh.kind === 'failed') {
        tip.appendMarkdown(`$(warning) Fetch failed: ${escapeMd(git.fetchError ?? '')}  \n`);
      } else if (fresh.kind === 'never') {
        tip.appendMarkdown(`$(warning) Never fetched  \n`);
      } else if (fresh.kind !== 'none') {
        tip.appendMarkdown(`${fresh.kind === 'stale' ? '$(warning)' : '$(history)'} Last fetched ${escapeMd(fresh.label.replace(/^fetched /, ''))}  \n`);
      }
      if (git.error) tip.appendMarkdown(`$(warning) ${escapeMd(git.error)}  \n`);
      if (git.worktrees?.length) tip.appendMarkdown(`$(repo-forked) ${git.worktrees.length} linked worktree${git.worktrees.length === 1 ? '' : 's'}  \n`);
    }
    if (m?.availability === 'missing') tip.appendMarkdown(`$(warning) The folder was deleted or moved  \n`);
    if (m?.availability === 'offline') tip.appendMarkdown(`$(warning) The drive is not connected  \n`);
    if (p.tags.length) tip.appendMarkdown(`\n${p.tags.map((t) => `\`#${escapeMd(t)}\``).join(' ')}\n`);

    const args = encodeURIComponent(JSON.stringify([{ kind: 'project', project: { id: p.id } }]));
    const link = (icon: string, title: string, command: string) => `[$(${icon}) ${title}](command:${command}?${args} "${title}")`;
    const actions = [link('empty-window', 'New window', 'repoBoard.item.openNewWindow'), link('terminal', 'Terminal', 'repoBoard.item.terminal')];
    if (git?.behind && git.upstream) actions.push(link('arrow-down', 'Pull', 'repoBoard.item.pull'));
    if (currentBranchNeedsPush(git)) actions.push(link('arrow-up', 'Push', 'repoBoard.item.push'));
    if (git?.upstream) actions.push(link('cloud-download', 'Fetch', 'repoBoard.item.fetch'));
    if (git?.webUrl) actions.push(link('globe', 'Remote', 'repoBoard.item.remote'));
    actions.push(link('edit', 'Edit', 'repoBoard.item.edit'));
    tip.appendMarkdown(`\n\n---\n\n${actions.join(' &nbsp; ')}`);
    return tip;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.app.projects.off('change', this.onChange);
    this.app.meta.off('update', this.onMeta);
    this.emitter.dispose();
  }
}

/** Colours project and worktree labels and adds an SCM-style badge, from the status bucket encoded in the URI query. */
export class StatusDecorations implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== DECORATION_SCHEME) return undefined;
    switch (uri.query as StatusBucket) {
      case 'unavailable':
        return new vscode.FileDecoration('!', 'Unavailable', new vscode.ThemeColor('list.warningForeground'));
      case 'conflicts':
        return new vscode.FileDecoration('C', 'Merge conflicts', new vscode.ThemeColor('gitDecoration.conflictingResourceForeground'));
      case 'changes':
        return new vscode.FileDecoration('M', 'Uncommitted changes', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
      case 'behind':
        return new vscode.FileDecoration('↓', 'Behind its upstream');
      case 'push':
        return new vscode.FileDecoration('↑', 'Commits to push');
      default:
        return undefined;
    }
  }
}

/** A linked worktree under its main repo. Clicking opens it; the inline button opens a new window. */
function worktreeItem(project: Project, wt: WorktreeInfo): vscode.TreeItem {
  const item = new vscode.TreeItem(wt.branch, vscode.TreeItemCollapsibleState.None);
  item.id = `worktree:${pathKey(wt.path)}`;
  item.description = wt.prunable ? 'folder gone' : wt.changes ? `●${wt.changes}` : '';
  item.iconPath = new vscode.ThemeIcon(wt.prunable ? 'warning' : 'repo-forked');
  item.resourceUri = vscode.Uri.from({ scheme: DECORATION_SCHEME, path: `/wt/${encodeURIComponent(pathKey(wt.path))}`, query: wt.prunable ? 'unavailable' : wt.changes ? 'changes' : '' });
  item.tooltip = `${wt.path}
Worktree of ${project.name}${wt.locked ? ' (locked)' : ''}`;
  item.contextValue = 'worktree';
  item.command = { command: 'repoBoard.worktree.open', title: 'Open', arguments: [{ kind: 'worktree', project, worktree: wt }] };
  return item;
}

/** Resolves the worktree a tree command was invoked on. */
export function worktreeArg(app: App, arg: unknown): { project: Project; path: string } | undefined {
  const node = arg as Node | undefined;
  if (node && typeof node === 'object' && node.kind === 'worktree') {
    const project = app.projects.byId(node.project.id);
    return project ? { project, path: node.worktree.path } : undefined;
  }
  return undefined;
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>$]/g, '\\$&');
}

/** Resolves the project a tree/menu command (or a tooltip link, which passes only the id) was invoked on. */
export function projectArg(app: App, arg: unknown): Project | undefined {
  const node = arg as Node | undefined;
  if (node && typeof node === 'object' && node.kind === 'project' && typeof node.project?.id === 'string') {
    return app.projects.byId(node.project.id);
  }
  return undefined;
}
