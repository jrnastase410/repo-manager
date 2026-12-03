import { useEffect, useState } from 'react';
import { age, traceDays } from './calendar.ts';
import type { Checkout, InventorySnapshot, TraceHistory } from './contract.ts';

const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function Track({ source, days, windowDays, missing }: {
  source: string; days?: number[] | null; windowDays: number; missing: string;
}) {
  const text = days?.length ? `${days.length} ${days.length === 1 ? 'day' : 'days'} in this window` : missing;
  return <div className="trace-track" data-source={source === 'Pi' ? 'pi' : 'git'} role="img" aria-label={`${source}: ${text}`}>
    <span aria-hidden="true">{source}</span>
    <span className="trace-rail" aria-hidden="true">
      {days?.length ? days.map(day => <i key={day} style={{ left: `${(day + .5) * 100 / windowDays}%` }} />) : <span>{missing}</span>}
    </span>
  </div>;
}

function CurrentFacts({ checkout, worktrees }: { checkout: Checkout; worktrees: number }) {
  const git = checkout.git.value;
  const skills = checkout.skills.value;
  const facts = [
    !git || git.changed === null ? 'Working tree status unavailable' : git.changed > 0 ? 'Uncommitted changes' : null,
    git?.upstreamError ?? (git?.hasRemote && !git.upstream ? 'No upstream comparison' : git?.upstream && git.upstream.ahead > 0 ? `${git.upstream.ahead} ahead of last known upstream` : null),
    git?.upstream && git.upstream.behind > 0 ? `${git.upstream.behind} behind last known upstream` : null,
    worktrees ? `${worktrees} linked ${worktrees === 1 ? 'worktree' : 'worktrees'}` : null,
  ].filter(fact => fact !== null);
  return <ul className="trace-facts" aria-label="Current checkout facts">
    {facts.map(fact => <li key={fact}>{fact}</li>)}
    {checkout.skills.error ? <li>Skill comparison unavailable</li> : skills && skills.changed.length > 0
      ? <li className="trace-drift">{skills.changed.length} {skills.changed.length === 1 ? 'skill differs' : 'skills differ'}</li> : null}
    {skills && !skills.changed.length && !facts.length && <li className="trace-calm">No local changes or drift found</li>}
  </ul>;
}

export function RepositoryTraces({ inventory, focusedPath, selectedPaths, onInspect, onToggle }: {
  inventory: InventorySnapshot; focusedPath: string; selectedPaths: string[];
  onInspect: (path: string) => void; onToggle: (path: string) => void;
}) {
  const [history, setHistory] = useState<TraceHistory>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    void fetch('/api/traces', { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const result = await response.json() as TraceHistory;
      if (!controller.signal.aborted) setHistory(result);
    }).catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [inventory.scanId, retry]);

  const checkouts = inventory.checkouts.filter(item => item.kind === 'repository').sort((a, b) =>
    (b.activity.lastActivity ?? '').localeCompare(a.activity.lastActivity ?? '') || a.name.localeCompare(b.name));
  const byPath = new Map(history?.repositories.map(item => [item.path, item]));
  const windowDays = history?.windowDays ?? traceDays;
  const counts = new Map<string, number>();
  for (const checkout of inventory.checkouts) {
    if (checkout.kind === 'worktree' && checkout.repositoryPath) counts.set(checkout.repositoryPath, (counts.get(checkout.repositoryPath) ?? 0) + 1);
  }
  return <section className="trace-board" aria-label="Repository traces" aria-busy={loading}>
    {error && <p className="trace-message" role="alert">Could not load activity history. <button className="text-button" type="button" onClick={() => setRetry(value => value + 1)}>Try again</button></p>}
    {loading && <p className="trace-message" role="status">{history ? 'Updating Pi and Git history…' : 'Reading Pi and Git history…'}</p>}
    {history && history.warnings.length > 0 && <details className="trace-message"><summary>Pi history may be incomplete</summary>
      <ul>{history.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul></details>}
    <div className="trace-axis" aria-hidden="true"><span /><b>Repository</b><div className="trace-ruler">
      <span>12 weeks ago</span><span>8 weeks</span><span>4 weeks</span><span>Today</span>
    </div><b>Local checkout now</b></div>
    {checkouts.map(checkout => {
      const trace = byPath.get(checkout.path);
      const days = checkout.activity.lastActivity ? age(checkout.activity.lastActivity, inventory.scannedAt) : null;
      const checked = selectedPaths.includes(checkout.path);
      const remote = checkout.git.value?.hasRemote;
      return <article className="trace-row" key={checkout.path} data-selected={checked} data-focused={focusedPath === checkout.path}>
        <input className="trace-check" type="checkbox" aria-label={`Select ${checkout.name}`} title={checkout.path}
          checked={checked} onChange={() => onToggle(checkout.path)} />
        <div className="trace-identity">
          <button type="button" title={checkout.path} aria-current={focusedPath === checkout.path ? 'true' : undefined}
            onClick={event => (event.ctrlKey || event.metaKey ? onToggle : onInspect)(checkout.path)}>{checkout.name}</button>
          {trace?.description && <p className="trace-description" title="From the repository README">{trace.description}</p>}
          <div className="trace-meta"><p className="trace-last">{checkout.activity.lastActivity ? <time dateTime={checkout.activity.lastActivity} title={shortDate.format(new Date(checkout.activity.lastActivity))}>
            {days === 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days} days ago`}</time> : 'No activity recorded'}</p>
            <p className="trace-remote" data-remote={remote === undefined ? 'unknown' : remote ? 'configured' : 'none'}
              title="Local Git configuration only. Repo Manager does not contact remotes.">
              {remote === undefined ? 'Remote unknown' : remote ? 'Remote configured' : 'No remote'}
            </p></div>
        </div>
        <div className="trace-history">
          <Track source="Pi" days={trace?.piDays} windowDays={windowDays} missing={!trace ? error ? 'Unavailable' : 'Loading' : history?.warnings.length ? 'No days found in incomplete scan' : 'No record in this window'} />
          <Track source="Git" days={trace?.gitDays} windowDays={windowDays} missing={!trace ? error ? 'Unavailable' : 'Loading' : trace.gitDays === null ? 'Unavailable' : 'No commits in this window'} />
        </div>
        <CurrentFacts checkout={checkout} worktrees={counts.get(checkout.path) ?? 0} />
      </article>;
    })}
    {!checkouts.length && <p className="trace-message">The scan found no main checkouts to show here.</p>}
    <p className="trace-help">Pi marks days with a user message. Git marks commit days on the checked-out branch. Recent commits can come from someone else.</p>
  </section>;
}
