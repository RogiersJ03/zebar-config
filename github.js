import { invoke } from '@tauri-apps/api/core';
import { createSignal, onCleanup } from 'solid-js';
import { currentWidget, shellExec } from 'zebar';

export const refreshInterval = 60_000;
const storageKey = 'github-unread';

export const errorMessages = {
  'no-token': 'Add a GitHub token to see your notifications.',
  'bad-token': 'GitHub rejected the token. It may have expired.',
  forbidden: 'GitHub refused the request. Check the token\'s "notifications" scope, or try again later.',
  unavailable: 'Could not reach GitHub.',
};

const helperArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'github.ps1'];

function getPackPath() {
  return currentWidget().htmlPath.replace(/[\\/]dist[\\/][^\\/]+$/, '');
}

async function runHelper(...args) {
  try {
    // These arguments must match the widget's `shellCommands` in zpack.json.
    const { stdout } = await shellExec('powershell', [...helperArgs, ...args], { cwd: getPackPath() });
    return JSON.parse(stdout);
  } catch (error) {
    console.error('Could not run the GitHub helper.', error);
    return { error: 'unavailable' };
  }
}

export function fetchAllPage(page) {
  return runHelper('all', String(page));
}

export async function saveToken(token) {
  // Zebar's own `shellExec` logs its options, which would put the token in the console.
  const { stdout } = await invoke('shell_exec', {
    program: 'powershell',
    args: [...helperArgs, 'save'],
    options: { cwd: getPackPath(), env: { ZEBAR_GITHUB_TOKEN: token } },
  });
  if (!JSON.parse(stdout).saved) throw new Error('The GitHub helper did not save the token.');
}

function readUnread() {
  try {
    return JSON.parse(localStorage.getItem(storageKey)) ?? { items: null, fetchedAt: 0 };
  } catch {
    return { items: null, fetchedAt: 0 };
  }
}

// The bars on every monitor and the popup share one unread list, so only one of
// them needs to request it.
export function createUnread() {
  const [unread, setUnread] = createSignal(readUnread());

  function handleStorage(event) {
    if (event.key === storageKey) setUnread(readUnread());
  }
  window.addEventListener('storage', handleStorage);
  onCleanup(() => window.removeEventListener('storage', handleStorage));

  function refresh(maxAge = 0) {
    return navigator.locks.request(storageKey, async () => {
      const previous = readUnread();
      if (Date.now() - previous.fetchedAt >= maxAge) {
        const { items, error } = await runHelper('unread');
        // Keep showing the last known list while GitHub is unreachable.
        const kept = error === 'unavailable' ? previous.items : null;
        // Threads can move between pages while they are being fetched.
        const unique = items && [...new Map(items.map(item => [item.id, item])).values()];
        localStorage.setItem(storageKey, JSON.stringify({
          items: unique ?? kept,
          error,
          fetchedAt: Date.now(),
        }));
      }
      setUnread(readUnread());
    });
  }

  return [unread, refresh];
}

// The API only gives API URLs, so work out the matching page on github.com.
export function getWebUrl({ type, url, commentUrl, repoUrl }) {
  const [, kind, id] = url?.match(/\/(pulls|issues|commits)\/([^/]+)$/) ?? [];
  if (kind === 'commits') return `${repoUrl}/commit/${id}`;
  if (kind) {
    const comment = commentUrl?.match(/\/issues\/comments\/(\d+)$/)?.[1];
    return `${repoUrl}/${kind === 'pulls' ? 'pull' : 'issues'}/${id}${comment ? `#issuecomment-${comment}` : ''}`;
  }

  const section = { Release: 'releases', Discussion: 'discussions', CheckSuite: 'actions' }[type];
  return section ? `${repoUrl}/${section}` : repoUrl;
}

export function openInBrowser(url) {
  return shellExec('rundll32', ['url.dll,FileProtocolHandler', url]);
}
