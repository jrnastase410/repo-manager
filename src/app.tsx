import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ActionDialog } from './action-dialog.tsx';
import type { ActionDraft } from './action-dialog.tsx';
import type { ActionKind, ActionResult, Checkout, Inventory, InventoryResponse } from './contract.ts';
import { assessCleanup, quietDays } from './cleanup.ts';
import { age } from './calendar.ts';
import { RepositoryTraces } from './repository-traces.tsx';

import { ScanFolderPanel } from './scan-folder-panel.tsx';

const ticks = [[365, '1 year or more'], [180, '6 months'], [90, '90 days'], [30, '30 days'], [7, '7 days'], [0, 'Today']] as const;
const rowHeight = 24;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function datePositionPercent(days: number) {
  return 100 * (1 - Math.log1p(Math.min(days, 365)) / Math.log1p(365));
}

function skillComparison(checkout: Checkout) {
  return !checkout.skills.value ? 'unavailable' : checkout.skills.value.changed.length ? 'changed' : 'no-drift';
}

function relative(days: number) {
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days} days ago`;
}

function checkoutName(path: string) { return path.split('/').at(-1) || path; }

type MarkerPlacement = { x: number; bottom: number; days: number };

function Marker({ checkout, placement, childrenCount, selected, active, onSelect }: {
  checkout: Checkout; placement?: MarkerPlacement; childrenCount: number;
  selected: boolean; active: boolean; onSelect: (additive: boolean) => void;
}) {
  const x = placement?.x ?? null;
  const style = placement && { left: `${placement.x}%`, bottom: `${placement.bottom}px` };
  const edge = x !== null && x > 82 ? ' end' : x === null || x < 18 ? ' start' : '';
  const skills = skillComparison(checkout);
  const description = skills === 'changed' ? '. Skill drift' : skills === 'unavailable' ? '. Skills not checked' : '';
  return <button type="button" className={`marker${edge}`} style={style} aria-pressed={selected}
    data-kind={checkout.kind} data-skills={skills} data-active={active} onClick={event => onSelect(event.ctrlKey || event.metaKey)}
    aria-label={`${checkout.name}. ${checkout.kind === 'worktree' ? `Worktree${checkout.repositoryPath ? ` of ${checkoutName(checkout.repositoryPath)}` : ''}. ` : `Repository${childrenCount ? ` with ${childrenCount} linked ${childrenCount === 1 ? 'worktree' : 'worktrees'}` : ''}. `}${placement ? relative(placement.days) : 'No activity recorded'}${description}`}>
    <span className="mark" aria-hidden="true" />
    {childrenCount > 0 && <span className="worktree-count" aria-hidden="true">{childrenCount}</span>}
    <span className="tag" aria-hidden="true">{checkout.name}</span>
  </button>;
}

function ActivityScale({ inventory, selected, selectedPaths, onSelect, showWorktrees, onShowWorktreesChange }: {
  inventory: Inventory; selected: Checkout; selectedPaths: string[]; onSelect: (path: string, additive: boolean) => void;
  showWorktrees: boolean; onShowWorktreesChange: (show: boolean) => void;
}) {
  const plot = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = plot.current!;
    const measure = () => setWidth(node.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const worktreeCounts = new Map<string, number>();
  for (const item of inventory.checkouts) {
    if (item.kind === 'worktree') worktreeCounts.set(item.gitCommonDir, (worktreeCounts.get(item.gitCommonDir) ?? 0) + 1);
  }
  const visible = inventory.checkouts.filter(item => item.kind === 'repository' || showWorktrees || selectedPaths.includes(item.path));
  const dated = visible.filter(checkout => checkout.activity.lastActivity !== null)
    .sort((a, b) => age(b.activity.lastActivity!, inventory.scannedAt) - age(a.activity.lastActivity!, inventory.scannedAt)
      || b.activity.lastActivity!.localeCompare(a.activity.lastActivity!));
  const undated = visible.filter(checkout => checkout.activity.lastActivity === null);
  const rowEnds: number[] = [];
  const rows = dated.map(checkout => {
    const days = age(checkout.activity.lastActivity!, inventory.scannedAt);
    const x = datePositionPercent(days);
    const pixels = x * width / 100;
    const freeRow = rowEnds.findIndex(end => pixels - end >= 40);
    const row = freeRow < 0 ? rowEnds.length : freeRow;
    rowEnds[row] = pixels;
    return { checkout, days, x, row };
  });
  const markerHeight = Math.max(140, rowEnds.length * rowHeight + 54);
  const placements = rows.map(({ row, ...mark }) => ({ ...mark, bottom: 24 + row * rowHeight }));
  const pin = placements.find(mark => mark.checkout.path === selected.path);

  function renderMarker(checkout: Checkout, placement?: MarkerPlacement) {
    return <Marker key={checkout.path} checkout={checkout} placement={placement}
      childrenCount={checkout.kind === 'repository' ? worktreeCounts.get(checkout.gitCommonDir) ?? 0 : 0} selected={selectedPaths.includes(checkout.path)} active={selected.path === checkout.path} onSelect={additive => onSelect(checkout.path, additive)} />;
  }
  const changedCount = visible.filter(checkout => skillComparison(checkout) === 'changed').length;
  return <>
    <section className="chart" aria-label="Activity scale">
      <div className="chart-top"><div className="kind-keys">
        <span><i className="repo-key" aria-hidden="true" />Repository</span>
        {visible.some(item => item.kind === 'worktree') && <span><i className="worktree-key" aria-hidden="true" />Linked worktree</span>}
        {changedCount > 0 && <span className="key"><i aria-hidden="true" />{changedCount} with skill drift</span>}
        {visible.some(checkout => skillComparison(checkout) === 'unavailable') && <span className="key unavailable"><i aria-hidden="true" />Skills not checked</span>}
      </div>{worktreeCounts.size > 0 && <label className="worktree-toggle"><input type="checkbox" checked={showWorktrees}
        onChange={event => onShowWorktreesChange(event.target.checked)} />Show all worktrees</label>}</div>
      <div className="plot" ref={plot} style={{ minHeight: `max(${markerHeight}px, min(38dvh, 460px))` }} role="group" aria-label="Checkouts, oldest to newest">
        <span className="today-band" style={{ left: `${datePositionPercent(1)}%` }} aria-hidden="true" />
        {ticks.map(([days]) => <span key={days} className="guide" style={{ left: `${datePositionPercent(days)}%` }} aria-hidden="true" />)}
        {pin && <span className="needle" style={{ left: `${pin.x}%`, height: pin.bottom }} aria-hidden="true" />}
        {placements.map(mark => renderMarker(mark.checkout, mark))}
        {!placements.length && <p className="chart-empty">No recorded activity for these checkouts.</p>}
      </div>
      <div className="ruler">{ticks.map(([days, label]) => <span key={days} className={`tick${pin?.days === days ? ' active' : ''}`} style={{ left: `${datePositionPercent(days)}%` }}>{label}</span>)}</div>
    </section>
    {undated.length > 0 && <section className="unknown" aria-label="No activity recorded">
      <h2>No activity recorded</h2>
      <div className="tray">{undated.map(checkout => renderMarker(checkout))}</div>
    </section>}
  </>;
}

function CleanupReview({ inventory, selection, onSelect }: {
  inventory: Inventory; selection: string[]; onSelect: (path: string, additive: boolean) => void;
}) {
  const entries = inventory.checkouts.filter(item => item.kind === 'repository').map(checkout => {
    const days = checkout.activity.lastActivity ? age(checkout.activity.lastActivity, inventory.scannedAt) : null;
    return { checkout, days, ...assessCleanup(checkout, inventory.checkouts, days) };
  }).sort((a, b) => (b.days ?? -1) - (a.days ?? -1));
  const groups = { review: entries.filter(item => item.status === 'review'), check: entries.filter(item => item.status === 'check'),
    keep: entries.filter(item => item.status === 'keep') };
  const recent = entries.filter(item => item.status === 'recent').length;
  function rows(items: typeof entries) {
    return <ul className="cleanup-list">{items.map(({ checkout, days, reason }) =>
      <li key={checkout.path}><button type="button" aria-pressed={selection.includes(checkout.path)}
        onClick={event => onSelect(checkout.path, event.ctrlKey || event.metaKey)}>
        <span><strong>{checkout.name}</strong><small>{reason}</small></span>
        <span className="cleanup-age">{days === null ? 'No date' : relative(days)}</span>
      </button></li>)}</ul>;
  }
  return <section className="cleanup" aria-labelledby="cleanup-title">
    <header><div><h2 id="cleanup-title">Cleanup review</h2><p>Start with repositories quiet for {quietDays} days or more. Check before moving anything to Trash.</p></div>
      {recent > 0 && <span className="recent-count">{recent} with recent activity</span>}
    </header>
    <div className="cleanup-groups">
      <section aria-labelledby="review-title"><h3 id="review-title">Consider for cleanup <span>{groups.review.length}</span></h3>
        {groups.review.length ? rows(groups.review) : <p>No quiet repositories meet the shortlist criteria.</p>}
      </section>
      <section aria-labelledby="check-title"><h3 id="check-title">Check first <span>{groups.check.length}</span></h3>
        {groups.check.length ? rows(groups.check) : <p>None need an extra check before review.</p>}
      </section>
    </div>
    {groups.keep.length > 0 && <details className="cleanup-keep"><summary>Keep for now ({groups.keep.length})</summary>
      {rows(groups.keep)}
    </details>}
  </section>;
}

function DateValue({ date, absent }: { date: string | null; absent: string }) {
  return date ? <time dateTime={date}>{dateFormat.format(new Date(date))}</time> : <span>{absent}</span>;
}

function workingTreeStatus(checkout: Checkout) {
  const git = checkout.git.value;
  return checkout.git.error ?? git?.workingTreeError ?? (git?.changed ? 'Has uncommitted changes' : 'No changes reported in this working tree');
}

function NestedCheckouts({ path, checkouts }: { path: string; checkouts: Checkout[] }) {
  return <ul>{checkouts.map(child => <li key={child.path}>{child.path.slice(path.length + 1)}
    {' · '}{workingTreeStatus(child)}
    {child.git.value?.upstream?.ahead ? ' · Has commits ahead of last known upstream' : ''}</li>)}</ul>;
}

function CheckoutDetails({ checkout, nested, worktrees, repository, selection, openAction, clear, inspect, scannedAt, busy }: {
  checkout: Checkout; nested: Checkout[]; worktrees: Checkout[]; repository?: Checkout; selection: Checkout[];
  openAction: (kind: ActionKind) => void; clear: () => void; inspect: (path: string, additive?: boolean) => void; scannedAt: string; busy: boolean;
}) {
  const git = checkout.git.value;
  const skills = checkout.skills.value;
  const upstream = git?.upstream;
  const changedSkills = skills?.changed ?? [];
  const localOnly = skills?.localOnly ?? [];
  const risks = [
    checkout.git.error,
    git?.workingTreeError,
    git?.changed ? 'There are uncommitted changes.' : null,
    upstream?.ahead ? 'This branch has commits not in the last known upstream.' : null,
    git?.upstreamError ?? (git && !upstream ? 'There is no comparison for the current branch.' : null),
    localOnly.length ? 'This checkout has skills not in the skill bank.' : null,
    changedSkills.length ? 'Installed skills differ from the skill bank. Some differences may be local edits.' : null,
  ].filter(risk => risk != null);
  return <aside className="detail" aria-label="Selected checkout">
    {selection.length > 1 && <div className="selection-bar"><strong>{selection.length} selected</strong>
      <button type="button" className="text-button" onClick={clear}>Keep one</button>
      <ul aria-label="Selected checkouts">{selection.map(item => <li key={item.path} title={item.path}>{item.name}</li>)}</ul>
    </div>}
    <div className="detail-head">
      <h2>{checkout.name}</h2>
      <p className="checkout-path" title={checkout.path}>{checkout.path}</p>
      <p className="checkout-kind">{checkout.kind === 'repository' ? 'Repository' : repository ? <>Linked worktree of <button type="button" className="text-button" onClick={() => inspect(repository.path)}>{repository.name}</button></>
        : checkout.repositoryPath ? <span title={checkout.repositoryPath}>Linked worktree of {checkoutName(checkout.repositoryPath)} (outside the scan)</span> : 'Linked worktree (main checkout unavailable)'}</p>
      {checkout.skills.error ? <p className="drift-label">Skill comparison unavailable</p>
        : changedSkills.length > 0 && <p className="drift-label"><i aria-hidden="true" />{changedSkills.length} {changedSkills.length === 1 ? 'skill differs' : 'skills differ'}</p>}
    </div>
    <dl className="dates">
      <div><dt>Pi activity</dt><dd><DateValue date={checkout.activity.pi} absent="Not recorded" /></dd></div>
      <div><dt>Git commit</dt><dd><DateValue date={checkout.activity.git} absent={git ? 'None' : 'Unavailable'} /></dd></div>
    </dl>
    <div className="checkout-actions">
      <button className="action-button primary" type="button" disabled={busy || !selection.some(item => skillComparison(item) === 'changed')}
        onClick={() => openAction('update-skills')}>Update skills</button>
      <button className="action-button" type="button" disabled={busy || !selection.length} onClick={() => openAction('trash')}>Move to Trash…</button>
    </div>
    <div className="disclosures">
      {worktrees.length > 0 && <details className="checkout-family" open>
        <summary>Linked worktrees ({worktrees.length})</summary>
        <div className="family-branch">
          {repository ? <button className="family-root" type="button" aria-pressed={selection.some(item => item.path === repository.path)}
            title={repository.path} onClick={event => inspect(repository.path, event.ctrlKey || event.metaKey)}>{repository.name}</button>
            : <p className="family-root">{checkout.repositoryPath ? checkoutName(checkout.repositoryPath) : 'Main checkout unavailable'}</p>}
          <ul className="worktree-list">{worktrees.map(item => {
            const branch = item.git.value?.branch;
            const days = item.activity.lastActivity ? age(item.activity.lastActivity, scannedAt) : null;
            return <li key={item.path}><button type="button" className="worktree-node" title={item.path}
              aria-pressed={selection.some(selected => selected.path === item.path)} data-skills={skillComparison(item)}
              onClick={event => inspect(item.path, event.ctrlKey || event.metaKey)}>
              <strong>{item.name === 'worktree' && branch ? branch : item.name}</strong>
              <small>{days === null ? 'No activity recorded' : relative(days)}</small>
            </button></li>;
          })}</ul>
        </div>
      </details>}
      <details><summary>Git details</summary>
        <dl><dt>Local path</dt><dd>{checkout.path}</dd>
        {git && <><dt>Branch</dt><dd>{git.branch ?? 'Detached HEAD'}</dd>
          <dt>Working tree</dt><dd>{workingTreeStatus(checkout)}</dd>
          <dt>Remote</dt><dd>{git.hasRemote ? 'Configured' : 'None configured'}</dd>
          <dt>Last known upstream</dt><dd>{upstream ? `${upstream.name} · ${upstream.ahead} ahead · ${upstream.behind} behind` : 'No comparison'}</dd></>}
        </dl>
        {checkout.git.error && <p>{checkout.git.error}</p>}
        {git?.upstreamError && <p>{git.upstreamError}</p>}
        <p>The scan does not contact remotes or include submodule working trees in the parent status.</p>
        <p>{nested.length ? 'The scan found these checkouts inside this folder:' : 'The scan found no checkouts inside this folder.'}</p>
        {nested.length > 0 && <NestedCheckouts path={checkout.path} checkouts={nested} />}
      </details>
      <details><summary>{changedSkills.length ? 'Review skill drift' : 'Skills'}</summary>
        {checkout.skills.error && <p>{checkout.skills.error}</p>}
        {'unavailable' in checkout.skills && <p>No skill bank found.</p>}
        {skills && !changedSkills.length && !localOnly.length && <p>No skill drift or local-only skills found.</p>}
        {changedSkills.length > 0 && <><p>Different from the skill bank:</p><ul>{changedSkills.map(name => <li key={name}>{name}</li>)}</ul></>}
        {localOnly.length > 0 && <><p>Installed here, not in the skill bank:</p><ul>{localOnly.map(name => <li key={name}>{name}</li>)}</ul></>}
      </details>
      <details><summary>Review removal</summary>
        <p>Review <strong>{checkout.path}</strong> before removing it.</p>
        {risks.length > 0 && <ul>{risks.map(risk => <li key={risk}>{risk}</li>)}</ul>}
        {nested.length > 0 && <><p>Removing this folder also removes checkouts inside it:</p>
          <NestedCheckouts path={checkout.path} checkouts={nested} /></>}
        {checkout.kind === 'repository' && worktrees.length > 0 && <><p>These linked worktrees share Git data with this repository:</p><ul>
          {worktrees.map(child => <li key={child.path}>{child.path}</li>)}
        </ul></>}
        <p>Check for linked worktrees outside the scan folders. Check submodules, other branches, stashes, and ignored files for work you want to keep. The app cannot decide whether this checkout is safe to remove.</p>
      </details>
    </div>
  </aside>;
}

function App() {
  const [traces, setTraces] = useState(() => location.hash === '#traces');
  useEffect(() => {
    const updateView = () => setTraces(location.hash === '#traces');
    window.addEventListener('hashchange', updateView);
    return () => window.removeEventListener('hashchange', updateView);
  }, []);
  const [inventory, setInventory] = useState<InventoryResponse>();
  const [editingFolders, setEditingFolders] = useState(false);
  const [showWorktrees, setShowWorktrees] = useState(false);
  const [picked, setPicked] = useState<string[]>();
  const [focusedPath, setFocusedPath] = useState<string>();
  const [multi, setMulti] = useState(false);
  const [draft, setDraft] = useState<ActionDraft>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  async function refresh(reuse = false) {
    async function load(cached: boolean) {
      const result = await fetch(cached ? '/api/inventory?cached=1' : '/api/inventory');
      if (!result.ok) {
        setError(await result.text());
        return undefined;
      }
      const next = await result.json() as InventoryResponse;
      setInventory(next);
      return next;
    }
    setBusy(true);
    setError(undefined);
    try {
      const first = await load(reuse);
      if (reuse && first?.scanFolders.length && Date.now() - Date.parse(first.scannedAt) >= 30_000) await load(false);
    } catch { setError('Could not scan the checkouts. Select Refresh to try again.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void refresh(true); }, []);
  const checkouts = inventory?.checkouts ?? [];
  const byPath = new Map(checkouts.map(checkout => [checkout.path, checkout]));
  const existing = (picked ?? []).map(path => byPath.get(path)).filter((checkout): checkout is Checkout => checkout !== undefined);
  const repoCheckouts = checkouts.filter(item => item.kind === 'repository');
  const defaults = repoCheckouts.length ? repoCheckouts : checkouts;
  const selected = (focusedPath ? byPath.get(focusedPath) : undefined) ?? existing.at(-1) ?? defaults.reduce<Checkout | undefined>((best, checkout) =>
    !best || (checkout.activity.lastActivity ?? '') > (best.activity.lastActivity ?? '') ? checkout : best, undefined);
  const selection = picked !== undefined ? existing : selected && !traces ? [selected] : [];
  const selectedPaths = selection.map(checkout => checkout.path);
  const changed = checkouts.filter(checkout => skillComparison(checkout) === 'changed');
  function toggle(path: string) {
    setFocusedPath(path);
    setPicked(selectedPaths.includes(path) ? selectedPaths.filter(item => item !== path) : [...selectedPaths, path]);
  }
  function focus(path: string) {
    setFocusedPath(path);
    setPicked([path]);
  }
  function select(path: string, additive: boolean) {
    if (!additive && !multi) focus(path);
    else toggle(path);
  }
  async function reloadFolders(keepEditorOpen: boolean) {
    setInventory(undefined);
    setEditingFolders(keepEditorOpen);
    setPicked(undefined);
    setFocusedPath(undefined);
    await refresh();
  }
  async function saveFolders(previousFolders: string[], folders: string[]) {
    if (!inventory) throw new Error('Open Scan folders again.');
    const response = await fetch('/api/scan-folders', { method: 'PUT', headers: {
      'Content-Type': 'application/json', 'X-Repo-Manager-Token': inventory.actionToken,
    }, body: JSON.stringify({ previousFolders, folders }) });
    if (response.status === 412) return false;
    if (!response.ok) throw new Error(await response.text());
    await reloadFolders(false);
    return true;
  }
  function review(kind: ActionKind, all = false) {
    if (busy || !inventory) return;
    const targets = kind === 'trash' ? selection : all ? changed : selection.filter(checkout => skillComparison(checkout) === 'changed');
    if (targets.length) setDraft({ kind, checkouts: targets, checked: all ? [] : targets.map(item => item.path), scanId: inventory.scanId });
  }
  async function apply(reviewed: ActionDraft, paths: string[]) {
    if (!inventory) throw new Error('Refresh the inventory first.');
    const { kind, scanId } = reviewed;
    const response = await fetch('/api/actions', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Repo-Manager-Token': inventory.actionToken,
    }, body: JSON.stringify({ kind, paths, scanId }) });
    if (response.status === 409) {
      void refresh();
      return null;
    }
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const { results } = await response.json() as { results: ActionResult[] };
    if (kind === 'trash') {
      const removed = new Set(results.filter(result => result.ok).map(result => result.path));
      setPicked(current => current?.filter(path => !removed.has(path)));
      setFocusedPath(current => current && removed.has(current) ? undefined : current);
    }
    void refresh();
    return results;
  }
  const names = new Map<string, number>();
  const families = new Map<string, Checkout[]>();
  for (const checkout of checkouts) {
    names.set(checkout.name, (names.get(checkout.name) ?? 0) + 1);
    const family = families.get(checkout.gitCommonDir) ?? [];
    family.push(checkout);
    families.set(checkout.gitCommonDir, family);
  }
  const mainless = checkouts.filter(item => item.kind === 'worktree' && !item.repositoryPath);
  const repositories = repoCheckouts.sort((a, b) => a.name.localeCompare(b.name));
  const selectedFamily = selected ? families.get(selected.gitCommonDir) ?? [] : [];
  function checkoutOption(checkout: Checkout) {
    const branch = checkout.git.value?.branch;
    const name = names.get(checkout.name) === 1 ? checkout.name
      : checkout.kind === 'worktree' && branch ? `${checkout.name} (${branch})` : checkout.path;
    return <option key={checkout.path} value={checkout.path}>
      {name}{skillComparison(checkout) === 'changed' ? ' · Skill drift' : ''}
    </option>;
  }
  const showFolders = inventory && (editingFolders || !inventory.scanFolders.length);
  const status = busy ? (inventory ? 'Refreshing…' : 'Reading local inventory…')
    : inventory?.scanFolders.length ? `${checkouts.filter(item => item.kind === 'repository').length} repositories · ${checkouts.filter(item => item.kind === 'worktree').length} worktrees` : '';
  return <main>
    <header className="mast">
      <div className="brand"><img src="/repo-manager.svg" alt="" width="28" height="28" /><span>Repo Manager</span></div>
      {!showFolders && <nav className="view-nav" aria-label="Repo Manager views">
        <a href="#overview" aria-current={!traces ? 'page' : undefined}>Overview</a>
        <a href="#traces" aria-current={traces ? 'page' : undefined}>Repository traces</a>
      </nav>}
      {!showFolders && <div className="mast-controls"><p className="scan-status" role="status" title={inventory ? `Checked ${dateFormat.format(new Date(inventory.scannedAt))}` : undefined}>{status}</p>
        <button className="action-button primary" type="button" disabled={busy || !changed.length} onClick={() => review('update-skills', true)}>Bulk skill updates</button>
        {inventory?.canEditScanFolders && <button className="action-button" type="button" disabled={busy}
          onClick={() => setEditingFolders(true)}>Scan folders</button>}
        <button className="refresh" type="button" disabled={busy} onClick={() => void refresh()}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.3 6.2A5.5 5.5 0 1 0 13 11M13.3 2.6v3.6H9.7" /></svg>
          Refresh
        </button>
      </div>}
    </header>
    {showFolders ? <ScanFolderPanel current={inventory.scanFolders} close={() => setEditingFolders(false)} save={saveFolders}
      reload={() => void reloadFolders(true)} />
    : <section className={`app${selected ? ' has-selection' : ''}${traces ? ' trace-view' : ''}`} aria-label="Checkout activity">
      <div className="screen">
        <header className="activity-head"><div><h1>{traces ? 'Repository traces' : 'Last activity'}</h1>
          <p className="lede">{traces ? 'Pi and Git over the last 12 weeks. Newest activity first.' : 'Most recent Pi activity or Git commit'}</p></div>
          <div className="selection-controls">{selected && <button className="action-button" type="button" aria-pressed={multi} title="You can also Ctrl-click or Cmd-click marks" onClick={() => setMulti(value => !value)}>Select multiple</button>}
          {selected && <label className="lookup">Find a checkout<select value={selected.path} onChange={event => focus(event.target.value)}>
            {repositories.map(repository => {
              const worktrees = (families.get(repository.gitCommonDir) ?? []).filter(item => item.kind === 'worktree');
              return worktrees.length ? <optgroup key={repository.path} label={`${repository.name} and its worktrees`}>
                {checkoutOption(repository)}{worktrees.map(checkoutOption)}
              </optgroup> : checkoutOption(repository);
            })}
            {[...families].flatMap(([id, family]) => {
              const first = family[0];
              return first.kind === 'worktree' && first.repositoryPath && !byPath.has(first.repositoryPath)
                ? [<optgroup key={id} label={`${checkoutName(first.repositoryPath)} (main checkout outside scan)`}>{family.map(checkoutOption)}</optgroup>] : [];
            })}
            {mainless.length > 0 && <optgroup label="Main checkout unavailable">{mainless.map(checkoutOption)}</optgroup>}
          </select></label>}</div>
        </header>
        {error && <p role="alert" className="error">{error}{inventory ? ' Repo Manager shows the last successful scan.' : ''}</p>}
        {inventory?.warnings.length ? <details className="warnings"><summary>Scan warnings ({inventory.warnings.length})</summary><ul>{inventory.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul></details> : null}
        {inventory && selected ? traces ? <RepositoryTraces inventory={inventory} focusedPath={selected.path} selectedPaths={selectedPaths} onInspect={setFocusedPath} onToggle={toggle} /> : <>
          <ActivityScale inventory={inventory} selected={selected} selectedPaths={selectedPaths} onSelect={select}
            showWorktrees={showWorktrees} onShowWorktreesChange={setShowWorktrees} />
          {repoCheckouts.length > 0 && <CleanupReview inventory={inventory} selection={selectedPaths} onSelect={select} />}
        </> : !busy && !error ? <p className="empty">The scan found no Git checkouts.</p> : null}
      </div>
      {inventory && selected && <CheckoutDetails checkout={selected} selection={selection} busy={busy} openAction={review} clear={() => focus(selected.path)}
        inspect={(path, additive = false) => select(path, additive)} scannedAt={inventory.scannedAt}
        nested={checkouts.filter(checkout => checkout.path.startsWith(`${selected.path}/`))}
        repository={selected.repositoryPath ? byPath.get(selected.repositoryPath) : undefined}
        worktrees={selectedFamily.filter(item => item.kind === 'worktree')} />}
    </section>}
    {draft && <ActionDialog draft={draft} apply={paths => apply(draft, paths)} close={() => setDraft(undefined)} />}
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
