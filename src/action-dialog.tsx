import { useEffect, useRef, useState } from 'react';
import type { ActionKind, ActionResult, Checkout } from './contract.ts';

export interface ActionDraft {
  kind: ActionKind;
  checkouts: Checkout[];
  checked: string[];
  scanId: string;
}

export function ActionDialog({ draft, apply, close }: {
  draft: ActionDraft; apply: (paths: string[]) => Promise<ActionResult[] | null>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [checked, setChecked] = useState(draft.checked);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ActionResult[]>();
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  const trash = draft.kind === 'trash';
  const title = trash ? 'Move local checkouts to Trash' : 'Update skills from the bank';
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const outcome = await apply(checked);
      if (outcome) setResults(outcome);
      else setStale(true);
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Repo Manager could not complete the action.'); }
    finally { setBusy(false); }
  }
  function toggle(path: string) {
    setChecked(current => current.includes(path) ? current.filter(item => item !== path) : [...current, path]);
  }
  return <dialog className="action-dialog" ref={dialog} aria-labelledby="action-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <div className="dialog-content">
      <h2 id="action-title">{results ? 'Action results' : title}</h2>
      {!results && <>
        <p className="dialog-intro">{trash
          ? 'Repo Manager moves the local folder and its uncommitted changes to Trash. A standalone checkout keeps its Git history in Trash. A linked worktree keeps its branch in the main repository. Repo Manager backs up its registration. It tries to archive the registration after the worktree moves to Trash. It leaves remotes and locked worktrees alone.'
          : 'Choose the checkouts to update. Repo Manager backs up each replaced skill and leaves local-only skills alone.'}</p>
        <div className="checklist-toolbar"><span>{checked.length} of {draft.checkouts.length} selected</span>
          {draft.checkouts.length > 1 && <button type="button" className="text-button" disabled={busy || stale}
            onClick={() => setChecked(checked.length === draft.checkouts.length ? [] : draft.checkouts.map(item => item.path))}>
            {checked.length === draft.checkouts.length ? 'Clear all' : 'Select all'}
          </button>}
        </div>
        <ul className="checklist">
          {draft.checkouts.map(checkout => <li key={checkout.path}><label>
            <input type="checkbox" checked={checked.includes(checkout.path)} disabled={busy || stale} onChange={() => toggle(checkout.path)} />
            <span><strong>{checkout.name}</strong><small>{checkout.path}</small>
              {!trash && <small>{checkout.skills.value?.changed.join(', ')}</small>}
              {trash && checkout.git.value?.changed ? <small>Has uncommitted changes. They will move to Trash with this folder.</small> : null}
              {trash && (checkout.git.error || checkout.git.value?.workingTreeError) &&
                <small>{checkout.git.error ?? checkout.git.value?.workingTreeError}</small>}
              {trash && checkout.git.value?.upstreamError && <small>{checkout.git.value.upstreamError}</small>}
              {trash && checkout.git.value?.upstream?.ahead ? <small>Has commits ahead of the last known upstream. {checkout.kind === 'worktree' ? 'The branch remains in the main repository.' : 'The commits move to Trash with this checkout.'}</small> : null}
            </span>
          </label></li>)}
        </ul>
      </>}
      {results && <ul className="action-results" aria-label="Checkout results">
        {results.map(item => <li key={item.path} data-status={item.ok && !item.warning ? 'success' : 'warning'}>
          <strong>{item.path}</strong><p>{item.ok ? item.message : `${trash ? 'Skipped' : 'Needs attention'}: ${item.message}`}</p>
          {item.warning && <p>{item.warning}</p>}
        </li>)}
      </ul>}
      {stale && <p className="action-error" role="alert">This review is no longer current. Close it and review the action again.</p>}
      {error && <p className="action-error" role="alert">{error}</p>}
      {busy && <p className="dialog-intro" role="status">{trash ? 'Moving checkouts to Trash…' : 'Updating skills…'}</p>}
      <div className="dialog-footer">
        <button className="action-button" type="button" disabled={busy} onClick={close}>{results ? 'Done' : stale ? 'Close review' : 'Cancel'}</button>
        {!results && <button className={`action-button ${trash ? 'danger' : 'primary'}`} type="button"
          disabled={busy || stale || !checked.length} onClick={() => void confirm()}>{trash ? 'Move to Trash' : 'Update skills'}</button>}
      </div>
    </div>
  </dialog>;
}
