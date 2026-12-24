import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { addCheck, createHealth, editCheck, editConfig, healthErrors, parseAddress, parseStatus, removeCheck } from './health.js';
import { createPopup, openInBrowser } from './helper.js';

// Adds a check, or edits `props.check` when that is given.
function CheckForm(props) {
  const { name = '', url = '', expectedStatus = [] } = props.check ?? {};
  const [address, setAddress] = createSignal(url);
  const [error, setError] = createSignal('');
  const isTcp = () => /^\s*tcp:/i.test(address());
  let urlInput;
  let nameInput;
  let statusInput;

  onMount(() => urlInput.focus());

  async function submit(event) {
    event.preventDefault();
    if (props.busy) return;
    const newUrl = parseAddress(address());
    const newStatus = isTcp() ? undefined : parseStatus(statusInput.value);
    if (!newUrl) {
      setError('Use a web address, or tcp://host:port.');
    } else if (newUrl !== url && props.checks.some(check => check.url === newUrl)) {
      setError('That address is already in the list.');
    } else if (newStatus === null) {
      setError('Use a status like 401, or several like 200, 401.');
    } else {
      setError('');
      const newName = nameInput.value.trim() || new URL(newUrl).host;
      const saved = await props.onSave({ name: newName, url: newUrl, expectedStatus: newStatus });
      if (!saved) setError('Could not save the check.');
    }
  }

  return (
    <form onSubmit={submit}>
      <input ref={urlInput} value={url} onInput={event => setAddress(event.currentTarget.value)} aria-label="Address" autocomplete="off" spellcheck={false} placeholder="https://example.com/health or tcp://localhost:5432" />
      <input ref={nameInput} value={name} aria-label="Name" autocomplete="off" spellcheck={false} placeholder="Name (optional)" />
      <input ref={statusInput} value={expectedStatus.join(', ')} disabled={isTcp()} aria-label="Expected status" autocomplete="off" spellcheck={false} placeholder="Expected status (optional, default 200-299)" />
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <div class="actions">
        <button type="button" onClick={props.onCancel}>Cancel</button>
        <button type="submit" class="primary" disabled={props.busy}>{props.check ? 'Save' : 'Add'}</button>
      </div>
    </form>
  );
}

function HealthChecks() {
  const [health, refreshHealth] = createHealth();
  const [busy, setBusy] = createSignal(false);
  // The open form: null, or an object with the check to edit, if any.
  const [form, setForm] = createSignal(null);
  const [removing, setRemoving] = createSignal(null);
  const [actionError, setActionError] = createSignal('');
  const closePopup = createPopup();

  // Unhealthy checks first, then unknown ones, otherwise in the order of the config file.
  const order = check => check.healthy ? 2 : check.unknown ? 1 : 0;
  const checks = createMemo(() => [...health().checks ?? []].sort((a, b) => order(a) - order(b)));
  const summary = () => {
    if (!checks().length) return 'Health checks';
    const known = checks().filter(check => !check.unknown);
    const unknown = checks().length - known.length;
    return [
      known.length > 0 && `${known.filter(check => check.healthy).length} of ${known.length} healthy`,
      unknown > 0 && `${unknown} not checked`,
    ].filter(Boolean).join(' · ');
  };
  const getDetails = check => {
    if (check.unknown) return `Not checked: ${check.detail}`;
    return check.healthy ? `${check.detail} · ${check.milliseconds} ms` : `Unhealthy: ${check.detail}`;
  };
  const getIcon = check => {
    if (check.unknown) return 'nf-md-help_circle';
    return check.healthy ? 'nf-md-check_circle' : 'nf-md-alert_circle';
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

  async function save(changes) {
    const original = form().check;
    const saved = await update(() => original ? editCheck(original, changes) : addCheck(changes));
    if (saved) setForm(null);
    return saved;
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
              <li class="check" classList={{ unhealthy: !check.healthy && !check.unknown, unknown: check.unknown }}>
                <button
                  type="button"
                  class="target"
                  title={`${check.url}\n${check.detail}`}
                  disabled={!/^https?:/i.test(check.url)}
                  onClick={() => openAndClose(() => openInBrowser(check.url), 'Could not open your browser.')}
                >
                  <i class={`nf ${getIcon(check)}`} aria-hidden="true"></i>
                  <span class="title">{check.name || check.url}</span>
                  <span class="details">{getDetails(check)}</span>
                </button>
                <button
                  type="button"
                  class="action"
                  title={`Edit ${check.name || check.url}`}
                  aria-label={`Edit ${check.name || check.url}`}
                  disabled={busy()}
                  onClick={() => setForm({ check })}
                >
                  <i class="nf nf-md-pencil" aria-hidden="true"></i>
                </button>
                <button
                  type="button"
                  class="action"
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
          when={form()}
          keyed
          fallback={(
            <>
              <span class="interval">{health().intervalSeconds ? `Checked every ${health().intervalSeconds} s` : ''}</span>
              <button type="button" onClick={() => setForm({})}>+ Add check</button>
            </>
          )}
        >
          {({ check }) => <CheckForm check={check} busy={busy()} checks={checks()} onSave={save} onCancel={() => setForm(null)} />}
        </Show>
      </footer>
    </main>
  );
}

render(() => <HealthChecks />, document.getElementById('root'));
