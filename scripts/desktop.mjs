import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import JSCore from 'gi://JavaScriptCore?version=6.0';
import WebKit from 'gi://WebKit?version=6.0';
import System from 'system';

if (ARGV.length !== 1) {
  printerr('Usage: repo-manager');
  System.exit(2);
}

const [node] = ARGV;
const server = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('src').get_child('server.ts').get_path();
const app = new Gtk.Application({ application_id: 'org.local.RepoManager' });
GLib.set_application_name('Repo Manager');
let window, service, reopen;

function message(text) {
  const label = new Gtk.Label({ label: text, wrap: true, margin_start: 24, margin_end: 24 });
  window.set_child(label);
}

function connectFolderPicker(view, url, parent) {
  const manager = view.get_user_content_manager();
  const localPage = uri => uri?.split('#', 1)[0] === `${url}/`;
  view.connect('decide-policy', (_view, decision, type) => {
    if (type === WebKit.PolicyDecisionType.RESPONSE) return false;
    if (type === WebKit.PolicyDecisionType.NAVIGATION_ACTION && localPage(decision.get_navigation_action().get_request().get_uri())) return false;
    decision.ignore();
    return true;
  });
  manager.connect('script-message-with-reply-received::scanFolder', (_manager, value, reply) => {
    if (window !== parent || !localPage(view.get_uri())) {
      reply.return_error_message('Open Repo Manager to choose a scan folder.');
      return true;
    }
    const context = value.get_context();
    const dialog = new Gtk.FileDialog({ title: 'Choose a scan folder', modal: true,
      initial_folder: Gio.File.new_for_path(GLib.get_home_dir()) });
    const cancel = new Gio.Cancellable();
    const onClose = parent.connect('close-request', () => { cancel.cancel(); return false; });
    dialog.select_folder(parent, cancel, (picker, result) => {
      parent.disconnect(onClose);
      try {
        const path = picker.select_folder_finish(result).get_path();
        if (path) reply.return_value(JSCore.Value.new_string(context, path));
        else reply.return_error_message('Choose a local folder.');
      } catch (error) {
        if (cancel.is_cancelled() || error.matches(Gtk.DialogError.quark(), Gtk.DialogError.DISMISSED)) {
          reply.return_value(JSCore.Value.new_null(context));
        } else {
          printerr(error.message);
          reply.return_error_message('Could not open the folder picker.');
        }
      }
    });
    return true;
  });
  manager.register_script_message_handler_with_reply('scanFolder', null);
  // WebKit patterns cannot include a port. Check the exact page in the script.
  manager.add_script(WebKit.UserScript.new(`
    if (location.origin === ${JSON.stringify(url)} && location.pathname === '/') {
      window.repoManagerChooseFolder = () => window.webkit.messageHandlers.scanFolder.postMessage(null);
    }
  `, WebKit.UserContentInjectedFrames.TOP_FRAME, WebKit.UserScriptInjectionTime.START, ['http://127.0.0.1/*'], null));
}

function open() {
  if (window) { window.present(); return; }
  if (service) { reopen = true; return; }

  window = new Gtk.ApplicationWindow({ application: app, title: 'Repo Manager', default_width: 1280, default_height: 820 });
  window.connect('close-request', () => {
    window = null;
    service?.get_stdin_pipe().close(null);
    return false;
  });
  message('Opening Repo Manager…');
  window.present();

  try {
    service = Gio.Subprocess.new([node, server, '--desktop', '--port', '0'],
      Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
  } catch (error) {
    printerr(error.message);
    message('Could not start Repo Manager. Run repo-manager in a terminal for details.');
    return;
  }

  const child = service;
  const output = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() });
  let timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
    timeout = 0;
    child.force_exit();
    return GLib.SOURCE_REMOVE;
  });
  function clearTimeout() {
    if (timeout) GLib.Source.remove(timeout);
    timeout = 0;
  }
  app.hold();
  child.wait_async(null, (process, result) => {
    process.wait_finish(result);
    clearTimeout();
    service = null;
    if (window) message('Repo Manager stopped. Close this window and open the app again.');
    else if (reopen) { reopen = false; open(); }
    app.release();
  });
  output.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
    try {
      const [url] = stream.read_line_finish_utf8(result);
      if (!window || service !== child || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url ?? '')) return;
      clearTimeout();
      const view = new WebKit.WebView({ network_session: WebKit.NetworkSession.new_ephemeral() });
      view.connect('load-failed', (_view, _event, _uri, error) => {
        printerr(error.message);
        if (window) message('Could not load Repo Manager. Close this window and open the app again.');
        return true;
      });
      connectFolderPicker(view, url, window);
      window.set_child(view);
      view.load_uri(url);
    } catch (error) {
      printerr(error.message);
      if (service === child) child.force_exit();
    }
  });
}

const quit = new Gio.SimpleAction({ name: 'quit' });
quit.connect('activate', () => window?.close());
app.add_action(quit);
app.set_accels_for_action('app.quit', ['<Primary>q']);
app.connect('activate', open);
System.exit(app.run([]));
