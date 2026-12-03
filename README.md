<p align="center">
  <img src="src/repo-manager.svg" width="96" height="96" alt="Repo Manager frog logo">
</p>
<h1 align="center">Repo Manager</h1>
<p align="center">A Linux desktop dashboard for local Git checkouts. Pi is optional.</p>
<p align="center">
  <a href="https://github.com/jrnastase410/repo-manager/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/jrnastase410/repo-manager/ci.yml?branch=main&amp;style=for-the-badge&amp;label=CI" alt="CI status on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2F6B4F?style=for-the-badge" alt="License: MIT"></a>
  <a href="#install-and-open"><img src="https://img.shields.io/badge/platform-Linux-163C34?style=for-the-badge" alt="Platform: Linux"></a>
</p>

See which checkouts have recent activity, which need skill updates, and which to review for cleanup. The dashboard runs on your machine and does not contact Git remotes.

## Install and open

Install Git, Node.js 24 or later, GJS, GTK 4.10 or later, WebKitGTK 6.0, and the `gio` command. On Fedora, the desktop dependencies are `gjs`, `gtk4`, `webkitgtk6.0`, and `glib2`.

Clone the repository and install the launcher:

```sh
git clone https://github.com/jrnastase410/repo-manager.git
cd repo-manager
npm ci
npm run install:launcher
```

Open **Repo Manager** from the app menu or run `~/.local/bin/repo-manager`. A second launch brings the existing window forward. Close the window or press Ctrl+Q to stop the local server. Run `npm run install:launcher` again after an update.

### Choose scan folders

On **Choose where to scan**, click **Choose folder…**. Select a folder. Repeat to add more folders. Then click **Save and scan**. To change the list, open **Scan folders**. If you remove every folder, click **Save folders**.

Repo Manager scans only the folders you choose. It saves the list in `$XDG_CONFIG_HOME/repo-manager/scan-folders.json`, or `~/.config/repo-manager/scan-folders.json` if `XDG_CONFIG_HOME` is not set. The browser and desktop app share that list.

## Use the dashboard

- **Overview** shows [last activity](GLOSSARY.md#language) for each checkout. Select a mark to see its Git status, Pi activity, and skill drift. Use **Show all worktrees** to show linked worktrees on the scale.
- **Repository traces** shows 12 weeks of Pi activity and Git commit days. Its remote indicator shows local Git configuration, not whether the remote is reachable.
- **Cleanup review** lists repositories with no last activity date or a date at least 30 days old. Use it to decide what to inspect. A shortlist entry does not mean removal is safe.

Git comparisons use the [last known upstream](GLOSSARY.md#language). Select **Refresh** to run a new scan.

### Actions that change local files

**Update skills** replaces installed skills with drift in each selected checkout. It uses copies from the skill bank. It backs up replaced copies and leaves local-only skills alone. Finish any active Pi task before updating. Then run `/reload` in Pi before using the updated skill.

**Move to Trash** uses `gio`. A standalone checkout goes to Trash with its uncommitted files and Git history. For a linked worktree, Repo Manager backs up the registration, including the index and a staged patch. It moves the folder to Trash. Then it tries to archive only that registration in the shared Git directory. The result shows the archive location if the archive succeeds. The branch and other worktrees stay in place.

Repo Manager skips locked worktrees and main checkouts that other worktrees still use. It also skips a detached worktree if no branch, tag, or last known remote ref contains its commit.

Use Ctrl-click to select multiple marks, or use the checkboxes in **Repository traces**. **Bulk skill updates** shows all checkouts with skill drift.

Both actions show a review before changing files. If a new scan invalidates your review, close it. Then open a new review. **Move to Trash** checks which paths have uncommitted changes and which commits are ahead of the last known upstream. It does not compare the contents of every changed file. If the check fails, refresh the scan. Check **Git details** for any errors. Resolve them before you review the checkout again. A checkout with no configured upstream can still move to Trash.

Backups go to `$XDG_DATA_HOME/repo-manager/skill-backups`, or `~/.local/share/repo-manager/skill-backups` if `XDG_DATA_HOME` is not set. Worktree registration backups and recovery instructions are in the `worktrees/` subfolder.

## Run in a browser

Install Git and Node.js 24 or later. Run `npm ci` to install the app dependencies. Run `npm start`. Open the loopback address shown in the terminal.

On **Choose where to scan**, enter an absolute path. If the dashboard opens instead, first select **Scan folders**. Select **Add folder**. Repeat for each folder. When the list is ready, select **Save and scan**.

Press Ctrl+C in the terminal to stop the server.

Use `--root` once per folder to override the saved list for this run:

```sh
npm start -- --root "$HOME/Work" --root "$HOME/Personal"
```

Use `--sessions` and `--skill-bank` to override the Pi defaults of `~/.pi/agent/sessions` and `~/.pi/skill-bank`. Use `--backup-folder` to override the backup location. Use `--port` to choose a port other than 4173.

## Development checks

After a code change, run `npm test`. Install `gio` for the Linux Trash tests. The test command checks lint and types and uses temporary Git repositories and Pi logs. GitHub Actions runs `npm test` and `npm run build` on Linux for pull requests and pushes to `main`. It does not test the GTK window.

After a dashboard or build configuration change, run `npm start`. This builds the dashboard. Check the activity scale in a browser.

After a launcher change, run `npm run install:launcher`. Check that the app menu opens the dashboard, a second launch reuses the window, and closing it stops the server.
