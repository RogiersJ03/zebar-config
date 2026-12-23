import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { addCheck, createHealth, editConfig, healthErrors, parseAddress, removeCheck } from './health.js';
import { createPopup, openInBrowser } from './helper.js';

function AddForm(props) {
  const [error, setError] = createSignal('');
  let urlInput;
  let nameInput;

  onMount(() => urlInput.focus());

  async function submit(event) {
    event.preventDefault();
    if (props.busy) return;
    const url = parseAddress(urlInput.value);
    if (!url) {
      setError('Use a web address, or tcp://host:port.');
    } else if (props.checks.some(check => check.url === url)) {
      setError('That address is already in the list.');
    } else {
      setError('');
      const name = nameInput.value.trim() || new URL(url).host;
      if (!await props.onAdd({ name, url })) setError('Could not save the check.');
    }
  }

  return (
    <form onSubmit={submit}>
      <input ref={urlInput} aria-label="Address" autocomplete="off" spellcheck={false} placeholder="https://example.com/health or tcp://localhost:5432" />
      <input ref={nameInput} aria-label="Name" autocomplete="off" spellcheck={false} placeholder="Name (optional)" />
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <div class="actions">
        <button type="button" onClick={props.onCancel}>Cancel</button>
        <button type="submit" class="primary" disabled={props.busy}>Add</button>
      </div>
    </form>
  );
}

function HealthChecks() {
  const [health, refreshHealth] = createHealth();
  const [busy, setBusy] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [removing, setRemoving] = createSignal(null);
  const [actionError, setActionError] = createSignal('');
  const closePopup = createPopup();

  // Unhealthy checks first, otherwise in the order of the config file.
  const checks = createMemo(() => [...health().checks ?? []].sort((a, b) => a.healthy - b.healthy));
  const summary = () => {
    if (!checks().length) return 'Health checks';
    const healthy = checks().filter(check => check.healthy).length;
    return `${healthy} of ${checks().length} healthy`;
  };

  // Run a change and check again. Returns whether it worked.
  async function update(change) {
    if (busy()) return false;
    setBusy(true);
    setActionError('');
    try {
      await change?.();
      await refreshHealth();
      return true;
    } catch (error) {
      console.error('Could not update the health checks.', error);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(check) {
    const added = await update(() => addCheck(check));
    if (added) setAdding(false);
    return added;
  }

  async function remove(check) {
    if (removing() !== check) {
      setRemoving(check);
      return;
    }
    setRemoving(null);
    if (!await update(() => removeCheck(check))) setActionError('Could not remove the check.');
  }

  async function openAndClose(open, message) {
    setActionError('');
    try {
      await open();
      closePopup();
    } catch (error) {
      setActionError(message);
      console.error(message, error);
    }
  }

  onMount(() => {
    if (!health().checks || health().error) void update();
  });

  return (
    <main class="popup" aria-label="Health checks">
      <header>
        <h1>{summary()}</h1>
        <div class="buttons">
          <button type="button" title="Check now" aria-label="Check now" disabled={busy()} onClick={() => update()}>
            <i class="nf nf-md-refresh" classList={{ spinning: busy() }} aria-hidden="true"></i>
          </button>
          <button type="button" onClick={() => openAndClose(editConfig, 'Could not open the config file.')}>Edit JSON</button>
        </div>
      </header>

      <div class="content" aria-live="polite" aria-busy={busy()}>
        <Show when={actionError()}><p class="message">{actionError()}</p></Show>
        <Show when={health().error && !busy()}><p class="message">{healthErrors[health().error]}</p></Show>
        <Show
          when={checks().length > 0}
          fallback={(
            <Show when={!health().error}>
              <p class="message">{health().checks ? 'Nothing to check yet. Add a web app or service below.' : 'Checking…'}</p>
            </Show>
          )}
        >
          <ul>
            <For each={checks()}>{check => (
              <li class="check" classList={{ unhealthy: !check.healthy }}>
                <button
                  type="button"
                  class="target"
                  title={`${check.url}\n${check.detail}`}
                  disabled={!/^https?:/i.test(check.url)}
                  onClick={() => openAndClose(() => openInBrowser(check.url), 'Could not open your browser.')}
                >
                  <i class={`nf ${check.healthy ? 'nf-md-check_circle' : 'nf-md-alert_circle'}`} aria-hidden="true"></i>
                  <span class="title">{check.name || check.url}</span>
                  <span class="details">
                    {check.healthy ? `${check.detail} · ${check.milliseconds} ms` : `Unhealthy: ${check.detail}`}
                  </span>
                </button>
                <button
                  type="button"
                  class="remove"
                  title={`Remove ${check.name || check.url}`}
                  aria-label={`${removing() === check ? 'Confirm removing' : 'Remove'} ${check.name || check.url}`}
                  disabled={busy()}
                  onClick={() => remove(check)}
                  onBlur={() => setRemoving(null)}
                >
                  {removing() === check ? 'Remove?' : '×'}
                </button>
              </li>
            )}</For>
          </ul>
        </Show>
      </div>

      <footer>
        <Show
          when={adding()}
          fallback={(
            <>
              <span class="interval">{health().intervalSeconds ? `Checked every ${health().intervalSeconds} s` : ''}</span>
              <button type="button" onClick={() => setAdding(true)}>+ Add check</button>
            </>
          )}
        >
          <AddForm busy={busy()} checks={checks()} onAdd={add} onCancel={() => setAdding(false)} />
        </Show>
      </footer>
    </main>
  );
}

render(() => <HealthChecks />, document.getElementById('root'));
