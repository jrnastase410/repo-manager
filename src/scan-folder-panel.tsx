import { useEffect, useRef, useState } from 'react';
import { sameFolders } from './contract.ts';

declare global {
  interface Window {
    repoManagerChooseFolder?: () => Promise<string | null>;
  }
}

export function ScanFolderPanel({ current, save, close, reload }: {
  current: string[]; save: (previousFolders: string[], folders: string[]) => Promise<boolean>; close: () => void; reload: () => void;
}) {
  const [previousFolders] = useState(current);
  const [folders, setFolders] = useState(previousFolders);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const picker = window.repoManagerChooseFolder;
  const needsFolders = !previousFolders.length;
  const changed = !sameFolders(folders, previousFolders);
  useEffect(() => { heading.current?.focus(); }, []);

  function add(folder: string) {
    if (!folder.startsWith('/')) { setError('Enter an absolute path that starts with /.'); return; }
    if (folders.includes(folder)) { setError('This folder is already in the list.'); return; }
    setFolders([...folders, folder]);
    setError('');
    setPath('');
  }
  async function choose() {
    if (!picker) return;
    setBusy(true);
    setError('');
    try {
      const folder = await picker();
      if (folder !== null) add(folder);
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not open the folder picker.');
    } finally { setBusy(false); }
  }
  async function submit() {
    setBusy(true);
    setError('');
    try { if (!await save(previousFolders, folders)) setStale(true); }
    catch (error_) { setError(error_ instanceof Error ? error_.message : 'Could not save scan folders.'); }
    finally { setBusy(false); }
  }

  return <section className="scan-folder-panel" aria-labelledby="scan-folders-title">
    <h1 id="scan-folders-title" ref={heading} tabIndex={-1}>{needsFolders ? 'Choose where to scan' : 'Scan folders'}</h1>
    <p className="lede">Repo Manager finds Git checkouts only inside the folders you choose.</p>
    {!!folders.length && <ul className="scan-folder-list" aria-label="Folders to scan">
      {folders.map(folder => <li key={folder}><span>{folder}</span><button className="text-button" type="button" disabled={busy || stale}
        aria-label={`Remove ${folder}`} onClick={() => { setFolders(folders.filter(item => item !== folder)); setError(''); }}>Remove</button></li>)}
    </ul>}
    {picker ? <button className={`action-button${needsFolders && !folders.length ? ' primary' : ''}`} type="button" disabled={busy || stale}
      onClick={() => void choose()}>Choose folder…</button>
      : <form className="scan-folder-entry" onSubmit={event => { event.preventDefault(); add(path); }}>
        <label>Absolute folder path<input value={path} onChange={event => setPath(event.target.value)} spellCheck={false} disabled={busy || stale} /></label>
        <button className="action-button" type="submit" disabled={busy || stale || !path}>Add folder</button>
      </form>}
    {error && <p className="error" role="alert">{error}</p>}
    {stale ? <>
      <p className="error" role="alert">Scan folders changed in another window. Reload the list before editing it again.</p>
      <div className="scan-folder-footer"><button className="action-button primary" type="button" onClick={reload}>Reload scan folders</button></div>
    </> : <>
      {changed && !folders.length && <p className="scan-folder-note">Save an empty list to scan no folders.</p>}
      {(changed || !needsFolders) && <div className="scan-folder-footer">
        {!needsFolders && <button className="action-button" type="button" disabled={busy} onClick={close}>Cancel</button>}
        <button className="action-button primary" type="button" disabled={busy || !changed}
          onClick={() => void submit()}>{folders.length ? 'Save and scan' : 'Save folders'}</button>
      </div>}
    </>}
  </section>;
}
