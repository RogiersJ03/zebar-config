import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { currentWidget } from 'zebar';
import { createUnread, errorMessages, fetchAllPage, getWebUrl, openInBrowser, saveToken } from './github.js';

const pageSize = 8; // Also set as `per_page` for "All" in github.ps1.

const newTokenUrl = 'https://github.com/settings/tokens/new?scopes=notifications&description=zebar-github-notifications-only';

const typeIcons = {
  PullRequest: 'nf-oct-git_pull_request',
  Issue: 'nf-oct-issue_opened',
  Release: 'nf-oct-tag',
  Discussion: 'nf-oct-comment_discussion',
  Commit: 'nf-oct-git_commit',
};

const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

function formatAge(date) {
  const minutes = Math.round((new Date(date) - Date.now()) / 60_000);
  if (minutes > -60) return relativeFormat.format(Math.min(minutes, 0), 'minute');
  if (minutes > -60 * 24) return relativeFormat.format(Math.round(minutes / 60), 'hour');
  return relativeFormat.format(Math.round(minutes / 60 / 24), 'day');
}

function formatReason(reason) {
  return reason.replaceAll('_', ' ');
}

function TokenForm(props) {
  const [error, setError] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  let input;

  onMount(() => input.focus());

  async function submit(event) {
    event.preventDefault();
    const token = input.value.trim();
    if (!token || saving()) return;
    if (token.startsWith('github_pat_')) {
      setError('That is a fine-grained token. Notifications only work with a classic one.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await saveToken(token);
      input.value = '';
      props.onSaved();
    } catch {
      setError('Could not save the token.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <label for="token">Classic token with the "notifications" scope</label>
      <input ref={input} id="token" type="password" autocomplete="off" spellcheck={false} placeholder="ghp_…" />
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <div class="actions">
        <button type="button" onClick={props.onCreate}>Create token</button>
        <button type="submit" class="primary" disabled={saving()}>{saving() ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}

function Notifications() {
  const [unread, refreshUnread] = createUnread();
  const [tab, setTab] = createSignal('unread');
  const [unreadPage, setUnreadPage] = createSignal(1);
  const [allPage, setAllPage] = createSignal(1);
  const [allPages, setAllPages] = createSignal({});
  const [unreadLoading, setUnreadLoading] = createSignal(false);
  const [allLoading, setAllLoading] = createSignal(false);
  const [openError, setOpenError] = createSignal(false);
  let widget;
  let closing = false;

  const loading = () => tab() === 'all' ? allLoading() : unreadLoading();
  const unreadPageCount = createMemo(() => Math.max(1, Math.ceil((unread().items?.length ?? 0) / pageSize)));
  // The list can shrink while the popup is open.
  const currentUnreadPage = () => Math.min(unreadPage(), unreadPageCount());

  const view = createMemo(() => {
    if (tab() === 'all') {
      const result = allPages()[allPage()];
      return {
        items: result?.items,
        error: result?.error,
        page: allPage(),
        label: `Page ${allPage()}${result?.pageCount ? ` of ${result.pageCount}` : ''}`,
        hasMore: result?.hasMore ?? false,
      };
    }
    const page = currentUnreadPage();
    return {
      items: unread().items?.slice((page - 1) * pageSize, page * pageSize),
      error: unread().error,
      page,
      label: `Page ${page} of ${unreadPageCount()}`,
      hasMore: page < unreadPageCount(),
    };
  });

  async function loadAllPage(page) {
    setAllPage(page);
    const loaded = allPages()[page];
    if (allLoading() || (loaded && !loaded.error)) return;
    setAllLoading(true);
    const result = await fetchAllPage(page);
    setAllPages(pages => ({ ...pages, [page]: result }));
    setAllLoading(false);
  }

  // The newest items are on the first page, so start there again.
  async function refreshAll() {
    if (allLoading()) return;
    setAllPage(1);
    setAllLoading(true);
    const result = await fetchAllPage(1);
    setAllPages({ 1: result });
    setAllLoading(false);
  }

  async function retryUnread() {
    if (unreadLoading()) return;
    setUnreadLoading(true);
    await refreshUnread();
    setUnreadLoading(false);
  }

  function selectTab(name) {
    setTab(name);
    if (name === 'all') void loadAllPage(allPage());
  }

  function goToPage(page) {
    if (tab() === 'all') void loadAllPage(page);
    else setUnreadPage(page);
  }

  function retry() {
    if (tab() === 'all') void loadAllPage(allPage());
    else void retryUnread();
  }

  function refresh() {
    void retryUnread(); // Also updates the badge in the bar.
    if (tab() === 'all') void refreshAll();
    else setAllPages({}); // Fetched again when the tab is opened.
  }

  function handleTokenSaved() {
    setAllPages({});
    void retryUnread();
    if (tab() === 'all') void loadAllPage(1);
  }

  async function openPage(url) {
    setOpenError(false);
    try {
      await openInBrowser(url);
      closePopup();
    } catch (error) {
      setOpenError(true);
      console.error('Could not open the browser.', error);
    }
  }

  function closePopup() {
    if (closing) return;
    closing = true;
    void widget.close().catch(error => {
      closing = false;
      console.error('Could not close the notifications.', error);
    });
  }

  onMount(() => {
    widget = currentWidget();
    const handleKey = event => {
      if (event.key === 'Escape') closePopup();
    };
    window.addEventListener('keydown', handleKey);
    onCleanup(() => window.removeEventListener('keydown', handleKey));
    void widget.tauriWindow.listen('tauri://blur', closePopup)
      .catch(error => console.error('Could not watch notifications focus.', error));

    // The bar already fetched the list, unless something went wrong.
    if (!unread().items || unread().error) void retryUnread();
  });

  return (
    <main class="notifications" aria-label="GitHub notifications">
      <header>
        <div class="tabs">
          <button type="button" aria-pressed={tab() === 'unread'} onClick={() => selectTab('unread')}>
            Unread{unread().items ? ` (${unread().items.length})` : ''}
          </button>
          <button type="button" aria-pressed={tab() === 'all'} onClick={() => selectTab('all')}>All</button>
        </div>
        <div class="tabs">
          <button
            type="button"
            title="Refresh"
            aria-label="Refresh"
            disabled={unreadLoading() || allLoading()}
            onClick={refresh}
          >
            <i class="nf nf-md-refresh" classList={{ spinning: unreadLoading() || allLoading() }} aria-hidden="true"></i>
          </button>
          <button type="button" onClick={() => openPage('https://github.com/notifications')}>Open GitHub</button>
        </div>
      </header>

      <div class="content" aria-live="polite" aria-busy={loading()}>
        <Show when={openError()}>
          <p class="message">Could not open your browser.</p>
        </Show>
        <Show when={view().error && !loading()}>
          <div class="message">
            <p>{errorMessages[view().error]}</p>
            <Show when={view().error !== 'unavailable'}>
              <TokenForm onSaved={handleTokenSaved} onCreate={() => openPage(newTokenUrl)} />
            </Show>
            <Show when={view().error === 'unavailable' || view().error === 'forbidden'}>
              <button type="button" onClick={retry}>Try again</button>
            </Show>
          </div>
        </Show>
        <Show
          when={view().items}
          fallback={<Show when={loading()}><p class="message">Loading…</p></Show>}
        >
          <Show when={view().items.length > 0} fallback={<p class="message">Nothing here.</p>}>
            <ul>
              <For each={view().items}>{item => (
                <li>
                  <button
                    type="button"
                    class="notification"
                    classList={{ unread: item.unread }}
                    title={item.title}
                    onClick={() => openPage(getWebUrl(item))}
                  >
                    <i class={`nf ${typeIcons[item.type] ?? 'nf-oct-bell'}`} aria-hidden="true"></i>
                    <span class="title">{item.title}</span>
                    <span class="details">{item.repo} · {formatReason(item.reason)}</span>
                    <span class="age">{formatAge(item.updatedAt)}</span>
                    <Show when={item.unread}><span class="visually-hidden">Unread</span></Show>
                  </button>
                </li>
              )}</For>
            </ul>
          </Show>
        </Show>
      </div>

      <footer>
        <button type="button" disabled={loading() || view().page === 1} onClick={() => goToPage(view().page - 1)}>‹ Previous</button>
        <span>{view().label}</span>
        <button type="button" disabled={loading() || !view().hasMore} onClick={() => goToPage(view().page + 1)}>Next ›</button>
      </footer>
    </main>
  );
}

render(() => <Notifications />, document.getElementById('root'));
