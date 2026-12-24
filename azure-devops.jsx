import { createEffect, createMemo, createSignal, For, on, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import {
  countWaiting, createDevops, devopsErrors, fetchPage, getItemUrl, getOrganizationUrl, getTokenUrl,
  parseOrganization, removeOrganization, saveOrganization,
} from './azure-devops.js';
import { createPopup, openInBrowser } from './helper.js';

// The number of items on a page is `$pageSize` in azure-devops.ps1.
const tabs = [
  { id: 'reviews', label: 'Reviews', empty: 'No pull requests to review.' },
  { id: 'mine', label: 'My PRs', empty: 'You have no pull requests.' },
  { id: 'work', label: 'Work items', empty: 'No work items are assigned to you.' },
  { id: 'approvals', label: 'Approvals', empty: 'No approvals.' },
];

const icons = {
  pull: 'nf-oct-git_pull_request',
  work: 'nf-md-clipboard_check_outline',
  pipeline: 'nf-md-rocket_launch_outline',
  release: 'nf-md-rocket_launch_outline',
};

const manageOption = '_manage'; // Not a valid name for an organization.

const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

function formatAge(date) {
  const minutes = Math.round((new Date(date) - Date.now()) / 60_000);
  if (minutes > -60) return relativeFormat.format(Math.min(minutes, 0), 'minute');
  if (minutes > -60 * 24) return relativeFormat.format(Math.round(minutes / 60), 'hour');
  return relativeFormat.format(Math.round(minutes / 60 / 24), 'day');
}

function describeVote(vote) {
  return {
    10: 'you approved',
    5: 'you approved with suggestions',
    0: 'waiting for your vote',
    [-5]: 'you wait for the author',
    [-10]: 'you rejected',
  }[vote];
}

function describeVotes(votes) {
  if (votes.includes(-10)) return 'rejected';
  if (votes.includes(-5)) return 'waiting for you';
  const approvals = votes.filter(vote => vote > 0).length;
  return approvals ? `${approvals} approved` : 'no votes yet';
}

function getStatus(item, tab) {
  if (item.kind !== 'pull') return item.status;
  if (item.status !== 'active') return item.status;
  if (item.draft) return 'draft';
  if (tab === 'reviews') return describeVote(item.vote);
  return item.conflicts ? 'merge conflicts' : describeVotes(item.votes);
}

function getDetails(item, tab, showOrganization) {
  const place = [showOrganization && item.organization, item.project, item.repo !== item.project && item.repo];
  return [
    getStatus(item, tab),
    item.kind === 'work' && `${item.type} ${item.id}`,
    item.run,
    place.filter(Boolean).join(' / '),
  ].filter(Boolean).join(' · ');
}

function Organizations(props) {
  const [name, setName] = createSignal('');
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [removing, setRemoving] = createSignal(null);
  let nameInput;
  let tokenInput;

  onMount(() => nameInput.focus());

  function getName() {
    const parsed = parseOrganization(name());
    if (!parsed) {
      setError('Enter the organization first, like "contoso" or its address.');
      nameInput.focus();
    }
    return parsed;
  }

  function createToken() {
    setError('');
    const organization = getName();
    if (organization) props.onOpen(getTokenUrl(organization));
  }

  async function run(change) {
    setError('');
    setBusy(true);
    const code = await change();
    if (code) setError(devopsErrors[code]);
    else await props.onChanged();
    setBusy(false);
    return !code;
  }

  async function submit(event) {
    event.preventDefault();
    if (busy()) return;
    const organization = getName();
    const token = tokenInput.value.trim();
    if (!organization) return;
    if (!token) {
      setError('Paste a token for this organization.');
      tokenInput.focus();
      return;
    }
    if (await run(() => saveOrganization(organization, token))) {
      setName('');
      tokenInput.value = '';
    }
  }

  function replaceToken(organization) {
    setError('');
    setName(organization);
    tokenInput.focus();
  }

  function remove(organization) {
    if (removing() !== organization) {
      setRemoving(organization);
      return;
    }
    setRemoving(null);
    void run(() => removeOrganization(organization));
  }

  return (
    <>
      <ul>
        <For each={props.organizations}>{organization => (
          <li class="organization" classList={{ failed: Boolean(organization.error) }}>
            <i class={`nf ${organization.error ? 'nf-md-alert_circle' : 'nf-md-check_circle'}`} aria-hidden="true"></i>
            <span class="title">{organization.name}</span>
            <span class="details">{devopsErrors[organization.error] ?? 'Connected'}</span>
            <button type="button" disabled={busy()} onClick={() => replaceToken(organization.name)}>New token</button>
            <button
              type="button"
              aria-label={`${removing() === organization.name ? 'Confirm removing' : 'Remove'} ${organization.name}`}
              disabled={busy()}
              onClick={() => remove(organization.name)}
              onBlur={() => setRemoving(null)}
            >
              {removing() === organization.name ? 'Remove?' : '×'}
            </button>
          </li>
        )}</For>
      </ul>
      <form onSubmit={submit}>
        <label for="organization">Organization</label>
        <input
          ref={nameInput}
          id="organization"
          value={name()}
          onInput={event => setName(event.currentTarget.value)}
          autocomplete="off"
          spellcheck={false}
          placeholder="contoso or https://dev.azure.com/contoso"
        />
        <label for="token">Token for this organization</label>
        <input ref={tokenInput} id="token" type="password" autocomplete="off" spellcheck={false} />
        <p class="hint">
          Read access to Code, Work Items, and Project and Team. For approvals, also Build and Release.
        </p>
        <Show when={error()}><p role="alert">{error()}</p></Show>
        <div class="actions">
          <button type="button" onClick={createToken}>Create token</button>
          <button type="submit" class="primary" disabled={busy()}>{busy() ? 'Checking…' : 'Save'}</button>
        </div>
      </form>
    </>
  );
}

function AzureDevops() {
  const [devops, refreshDevops] = createDevops();
  const [organization, setOrganization] = createSignal('');
  const [tab, setTab] = createSignal('reviews');
  const [filter, setFilter] = createSignal('active');
  const [page, setPage] = createSignal(1);
  const [managing, setManaging] = createSignal(false);
  // The results of every page that was opened, by `getKey`.
  const [results, setResults] = createSignal({});
  const [refreshing, setRefreshing] = createSignal(false);
  const [openError, setOpenError] = createSignal(false);
  const closePopup = createPopup();
  const pending = new Set();
  let generation = 0;

  const organizations = () => devops().organizations ?? [];
  const isManaging = () => managing() || devops().organizations?.length === 0;
  const query = createMemo(() => ({ organization: organization(), tab: tab(), filter: filter(), page: page() }));
  const getKey = ({ organization, tab, filter, page }) => [organization, tab, filter, page].join('|');
  const result = () => results()[getKey(query())];
  const loading = () => !result() || refreshing();
  const errors = () => result()?.errors ?? [];
  const selected = () => organizations().filter(({ name }) => !organization() || name === organization());

  const getLabel = ({ id, label }) => {
    const count = { reviews: 'reviews', approvals: 'approvals' }[id] ? countWaiting(selected(), id) : 0;
    return count ? `${label} (${count})` : label;
  };

  async function load(query) {
    const key = getKey(query);
    const id = `${generation}|${key}`;
    if (results()[key] || pending.has(id)) return;
    const started = generation;
    pending.add(id);
    const next = await fetchPage(query);
    pending.delete(id);
    // Something changed in the meantime, so this could be outdated.
    if (started === generation) setResults(all => ({ ...all, [key]: next }));
  }

  function clearResults() {
    generation += 1;
    setResults({});
  }

  createEffect(() => {
    if (organizations().length && !isManaging() && !result()) void load(query());
  });

  // Every other choice starts at the first page again.
  createEffect(on([organization, tab, filter], () => setPage(1), { defer: true }));

  async function refresh() {
    if (refreshing()) return;
    setRefreshing(true);
    setPage(1);
    clearResults();
    await refreshDevops(); // Also updates the badge in the bar.
    setRefreshing(false);
  }

  async function handleChanged() {
    clearResults();
    await refreshDevops();
    if (!organizations().some(({ name }) => name === organization())) setOrganization('');
  }

  function selectOrganization(event) {
    const { value } = event.currentTarget;
    if (value === manageOption) {
      event.currentTarget.value = organization();
      setManaging(true);
    } else {
      setOrganization(value);
    }
  }

  function fixOrganization() {
    setManaging(true);
    void refreshDevops(); // The list could have found a problem that the badge hasn't yet.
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

  onMount(() => {
    if (!devops().organizations || devops().error) void refresh();
  });

  return (
    <main class="popup" aria-label="Azure DevOps">
      <Show
        when={!isManaging()}
        fallback={(
          <>
            <header>
              <h1>Organizations</h1>
              <Show when={organizations().length > 0}>
                <button type="button" onClick={() => setManaging(false)}>‹ Back</button>
              </Show>
            </header>
            <div class="content">
              <Show when={openError()}><p class="message">Could not open your browser.</p></Show>
              <Organizations organizations={organizations()} onOpen={openPage} onChanged={handleChanged} />
            </div>
          </>
        )}
      >
        <header>
          <select aria-label="Organization" onChange={selectOrganization}>
            <option value="" selected={!organization()}>All orgs</option>
            <For each={organizations()}>{({ name }) => (
              <option value={name} selected={name === organization()}>{name}</option>
            )}</For>
            <option value={manageOption}>Manage organizations…</option>
          </select>
          <div class="tabs">
            <button type="button" aria-pressed={filter() === 'active'} onClick={() => setFilter('active')}>Active</button>
            <button type="button" aria-pressed={filter() === 'all'} onClick={() => setFilter('all')}>All</button>
          </div>
          <div class="buttons">
            <button type="button" title="Refresh" aria-label="Refresh" disabled={loading()} onClick={refresh}>
              <i class="nf nf-md-refresh" classList={{ spinning: loading() }} aria-hidden="true"></i>
            </button>
            <button type="button" onClick={() => openPage(getOrganizationUrl(organization()))}>Open DevOps</button>
          </div>
          <div class="tabs views">
            <For each={tabs}>{item => (
              <button type="button" aria-pressed={tab() === item.id} onClick={() => setTab(item.id)}>{getLabel(item)}</button>
            )}</For>
          </div>
        </header>

        <div class="content" aria-live="polite" aria-busy={loading()}>
          <Show when={openError()}><p class="message">Could not open your browser.</p></Show>
          <For each={errors()}>{({ organization, error }) => (
            <p class="message failure">
              {organization}: {devopsErrors[error]}
              <Show when={error !== 'unavailable'}>
                {' '}<button type="button" onClick={fixOrganization}>Fix</button>
              </Show>
            </p>
          )}</For>
          <Show when={result()?.error ?? (!result() && !refreshing() && devops().error)}>
            <p class="message">{devopsErrors.unavailable}</p>
          </Show>
          <Show
            when={result()?.items}
            fallback={<Show when={!result() && (refreshing() || !devops().error)}><p class="message">Loading…</p></Show>}
          >
            <Show
              when={result().items.length > 0}
              fallback={<Show when={!errors().length}><p class="message">{tabs.find(({ id }) => id === tab()).empty}</p></Show>}
            >
              <ul>
                <For each={result().items}>{item => (
                  <li>
                    <button
                      type="button"
                      class="item"
                      classList={{ waiting: tab() === 'reviews' ? item.waiting : tab() === 'approvals' && item.status === 'pending' }}
                      title={[item.title, item.author && `by ${item.author}`].filter(Boolean).join('\n')}
                      onClick={() => openPage(getItemUrl(item))}
                    >
                      <i class={`nf ${icons[item.kind]}`} aria-hidden="true"></i>
                      <span class="title">{item.title}</span>
                      <span class="details">{getDetails(item, tab(), !organization() && organizations().length > 1)}</span>
                      <span class="age">{formatAge(item.date)}</span>
                    </button>
                  </li>
                )}</For>
              </ul>
            </Show>
          </Show>
        </div>

        <footer>
          <button type="button" disabled={loading() || page() === 1} onClick={() => setPage(page() - 1)}>‹ Previous</button>
          <span>Page {page()}{result()?.pageCount ? ` of ${result().pageCount}` : ''}</span>
          <button type="button" disabled={loading() || !result()?.hasMore} onClick={() => setPage(page() + 1)}>Next ›</button>
        </footer>
      </Show>
    </main>
  );
}

render(() => <AzureDevops />, document.getElementById('root'));
