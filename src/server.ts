import { randomBytes, randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { runActions } from './actions.ts';
import { sameFolders } from './contract.ts';
import type { InventoryResponse, InventorySnapshot } from './contract.ts';
import { scanInventory } from './inventory.ts';
import { loadScanFolders, saveScanFolders, ScanFoldersReadError } from './scan-folders.ts';
import { scanTraces } from './traces.ts';

const { values } = parseArgs({ options: {
  root: { type: 'string', multiple: true }, sessions: { type: 'string' }, 'skill-bank': { type: 'string' }, 'backup-folder': { type: 'string' }, port: { type: 'string' }, desktop: { type: 'boolean' },
} });
const home = homedir();
const settingsFile = resolve(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'repo-manager', 'scan-folders.json');
const rootOverride = values.root && [...new Set(values.root.map(path => isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`))];
const sessions = resolve(values.sessions ?? join(home, '.pi', 'agent', 'sessions'));
const bank = resolve(values['skill-bank'] ?? join(home, '.pi', 'skill-bank'));
const backupRoot = resolve(values['backup-folder'] ?? join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'repo-manager', 'skill-backups'));
const actionToken = randomBytes(32).toString('hex');
const port = Number(values.port ?? '4173');
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Use a port from 0 to 65535.');

const assets = new Map([
  ['/', { file: './index.html', type: 'text/html' }],
  ['/app.css', { file: './app.css', type: 'text/css' }],
  ['/app.js', { file: '../dist/app.js', type: 'text/javascript' }],
  ['/repo-manager.svg', { file: './repo-manager.svg', type: 'image/svg+xml' }],
]);

function isAuthorizedWrite(request: IncomingMessage) {
  return request.headers.origin === `http://${request.headers.host}` && request.headers['x-repo-manager-token'] === actionToken
    && request.headers['content-type'] === 'application/json';
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentLength = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > 2_000_000) return null;
  const body: Buffer[] = [];
  for await (const chunk of request) body.push(chunk);
  try { return JSON.parse(Buffer.concat(body).toString()); } catch { return null; }
}

let pending: Promise<InventorySnapshot> | undefined;
let inventory: InventorySnapshot | undefined;
let traceCache: { scanId: string; result: ReturnType<typeof scanTraces> } | undefined;
let applying = false;
let savingFolders = false;

async function currentFolders() {
  return rootOverride ?? await loadScanFolders(settingsFile);
}

function canStartWrite() {
  return !applying && !pending && !savingFolders;
}

async function getInventory(reuse: boolean): Promise<InventorySnapshot | null> {
  const roots = await currentFolders();
  if (applying || savingFolders) return null;
  if (reuse && inventory && sameFolders(inventory.scanFolders, roots)) return inventory;
  if (pending) {
    const snapshot = await pending;
    return sameFolders(snapshot.scanFolders, roots) ? snapshot : getInventory(reuse);
  }
  pending = scanInventory({ roots, sessions, bank, followRootLinks: rootOverride !== undefined }).then(result => {
    inventory = { ...result, scanFolders: roots, scanId: randomUUID() };
    return inventory;
  }).finally(() => { pending = undefined; });
  return pending;
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const address = server.address();
  if (!address || typeof address === 'string' || request.headers.host !== `127.0.0.1:${address.port}`
    || request.headers['sec-fetch-site'] === 'cross-site'
    || (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`)) {
    response.writeHead(403).end('Open the local address shown by Repo Manager.');
    return;
  }
  try {
    if (request.url === '/api/scan-folders' && request.method === 'PUT') {
      if (!isAuthorizedWrite(request)) { response.writeHead(403).end('Open Repo Manager to change scan folders.'); return; }
      if (rootOverride) { response.writeHead(409).end('Restart without --root to change saved scan folders.'); return; }
      const input = await readJson(request);
      if (!input || typeof input !== 'object' || !('previousFolders' in input) || !Array.isArray(input.previousFolders) || !('folders' in input)) {
        response.writeHead(400).end('Open Scan folders and choose folders to save.');
        return;
      }
      if (!canStartWrite()) { response.writeHead(409).end('Wait for the current work to finish, then try again.'); return; }
      savingFolders = true;
      try {
        const result = await saveScanFolders(settingsFile, input.previousFolders, input.folders);
        if (result === 'locked') {
          response.writeHead(409).end(`Could not lock the scan folder list. Try again. If the problem continues, close all Repo Manager instances. Then remove the empty directory ${settingsFile}.lock.`);
          return;
        }
        if (result === 'stale') { response.writeHead(412).end('Scan folders changed in another window.'); return; }
        if (result === 'invalid') { response.writeHead(400).end('Choose existing local folders with absolute paths.'); return; }
        inventory = undefined;
        traceCache = undefined;
        response.writeHead(204).end();
      } catch (error) {
        if (error instanceof ScanFoldersReadError) throw error;
        response.writeHead(500).end('Could not save scan folders. Check write access to the Repo Manager settings folder.');
      } finally { savingFolders = false; }
      return;
    }
    if (request.url === '/api/actions' && request.method === 'POST') {
      if (!isAuthorizedWrite(request)) {
        response.writeHead(403).end('This action must come from Repo Manager.');
        return;
      }
      const input = await readJson(request) as { kind?: unknown; paths?: unknown; scanId?: unknown } | null;
      if (!input || (input.kind !== 'update-skills' && input.kind !== 'trash') || !Array.isArray(input.paths)
        || !input.paths.length || input.paths.length > 3000 || !input.paths.every(path => typeof path === 'string')) {
        response.writeHead(400).end('Choose one or more checkouts.');
        return;
      }
      const roots = await currentFolders();
      if (!canStartWrite() || !inventory || input.scanId !== inventory.scanId || !sameFolders(inventory.scanFolders, roots)) {
        response.writeHead(409).end('Refresh the inventory and review the action again.');
        return;
      }
      const paths = new Set(input.paths);
      const checkouts = inventory.checkouts.filter(checkout => paths.has(checkout.path));
      if (checkouts.length !== paths.size) { response.writeHead(400).end('Choose checkouts from the current inventory.'); return; }
      applying = true;
      inventory = undefined;
      try {
        const results = await runActions(input.kind, checkouts, { roots, sessions, bank, backupRoot, settingsFile: rootOverride ? undefined : settingsFile });
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ results }));
      } finally { applying = false; }
      return;
    }
    if (request.method !== 'GET') { response.writeHead(405, { Allow: 'GET' }).end(); return; }
    if (request.url === '/api/inventory' || request.url === '/api/inventory?cached=1') {
      const snapshot = await getInventory(request.url === '/api/inventory?cached=1');
      if (!snapshot) { response.writeHead(409).end('Wait for the current work to finish.'); return; }
      const body: InventoryResponse = { ...snapshot, canEditScanFolders: !rootOverride, actionToken };
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
      return;
    }
    if (request.url === '/api/traces') {
      const roots = await currentFolders();
      if (!inventory || applying || savingFolders || !sameFolders(inventory.scanFolders, roots)) {
        response.writeHead(409).end('Scan the checkouts first.'); return;
      }
      const snapshot = inventory;
      if (traceCache?.scanId !== snapshot.scanId) {
        traceCache = { scanId: snapshot.scanId, result: scanTraces(snapshot, sessions).catch(error => {
          if (traceCache?.scanId === snapshot.scanId) traceCache = undefined;
          throw error;
        }) };
      }
      const body = JSON.stringify(await traceCache.result);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(body);
      return;
    }
    const asset = assets.get(request.url ?? '');
    if (!asset) { response.writeHead(404).end(); return; }
    const body = await readFile(new URL(asset.file, import.meta.url));
    response.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8` }).end(body);
  } catch (error) {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end(error instanceof ScanFoldersReadError ? error.message : 'Repo Manager could not complete this request.');
  }
});
if (values.desktop) await access(new URL('../dist/app.js', import.meta.url));
server.listen(port, '127.0.0.1', () => {
  if (values.desktop) {
    process.stdin.once('end', () => server.close());
    process.stdin.resume();
  }
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`http://127.0.0.1:${address.port}`);
});
