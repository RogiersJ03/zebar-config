import { createShared, runScript } from './helper.js';

export const refreshInterval = 60_000;

export const errorMessages = {
  'no-token': 'Add a GitHub token to see your notifications.',
  'bad-token': 'GitHub rejected the token. It may have expired.',
  forbidden: 'GitHub refused the request. Check the token\'s "notifications" scope, or try again later.',
  unavailable: 'Could not reach GitHub.',
};

async function runGithub(...args) {
  try {
    return await runScript('github.ps1', args);
  } catch (error) {
    console.error('Could not run the GitHub helper.', error);
    return { error: 'unavailable' };
  }
}

export function fetchAllPage(page) {
  return runGithub('all', String(page));
}

export async function saveToken(token) {
  const { saved } = await runScript('github.ps1', ['save'], { ZEBAR_GITHUB_TOKEN: token });
  if (!saved) throw new Error('The GitHub helper did not save the token.');
}

export function createUnread() {
  return createShared('github-unread', async previous => {
    const { items, error } = await runGithub('unread');
    // Threads can move between pages while they are being fetched.
    if (items) return { items: [...new Map(items.map(item => [item.id, item])).values()] };
    // Keep showing the last known list while GitHub is unreachable.
    return { items: error === 'unavailable' ? previous.items : null, error };
  });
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
