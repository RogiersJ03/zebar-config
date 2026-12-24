import { invoke } from '@tauri-apps/api/core';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { currentWidget } from 'zebar';

// Zebar's own `shellExec` logs everything it's given, which could put a token in
// the console. Programs and arguments must match `shellCommands` in zpack.json.
function run(program, args, options = {}) {
  return invoke('shell_exec', { program, args, options });
}

export function packPath() {
  return currentWidget().htmlPath.replace(/[\\/]dist[\\/][^\\/]+$/, '');
}

// Run a PowerShell script from this pack and parse the JSON that it prints.
export async function runScript(script, args, env = {}) {
  const { stdout } = await run(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { cwd: packPath(), env },
  );
  return JSON.parse(stdout);
}

export function openInBrowser(url) {
  return run('rundll32', ['url.dll,FileProtocolHandler', url]);
}

// State that the bars on every monitor and the popups share, so that only one of
// them needs to load it.
export function createShared(key, load) {
  function read() {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? { fetchedAt: 0 };
    } catch {
      return { fetchedAt: 0 };
    }
  }

  const [state, setState] = createSignal(read());

  function handleStorage(event) {
    if (event.key === key) setState(read());
  }
  window.addEventListener('storage', handleStorage);
  onCleanup(() => window.removeEventListener('storage', handleStorage));

  function refresh(maxAge = 0) {
    return navigator.locks.request(key, async () => {
      const previous = read();
      if (Date.now() - previous.fetchedAt < maxAge) return;
      const next = await load(previous);
      localStorage.setItem(key, JSON.stringify({ ...next, fetchedAt: Date.now() }));
      setState(read());
    });
  }

  return [state, refresh];
}

// Close this popup on Escape or when it loses focus. Returns a function to close it.
export function createPopup(beforeClose) {
  let widget;
  let closing = false;

  function close() {
    if (closing) return;
    closing = true;
    beforeClose?.();
    void widget.close().catch(error => {
      closing = false;
      console.error('Could not close the popup.', error);
    });
  }

  onMount(() => {
    widget = currentWidget();
    const handleKey = event => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', handleKey);
    onCleanup(() => window.removeEventListener('keydown', handleKey));
    void widget.tauriWindow.listen('tauri://blur', close)
      .catch(error => console.error('Could not watch the popup focus.', error));
  });

  return close;
}
