import { LogicalSize } from '@tauri-apps/api/window';
import { createSignal, For, Index, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { currentWidget } from 'zebar';
import { createPopup } from './helper.js';
import { createMedia, createTitleSetting, formatTime, getPosition, getVolumeIcon } from './media.js';

const visibleRows = 3; // Of each list. The rest can be scrolled to.

// A slider that follows `props.value`, except while it is being dragged. Reports the
// value while dragging with `onInput`, and when it's let go with `onChange`.
function Slider(props) {
  const [dragged, setDragged] = createSignal(null);
  let releaseTimer;
  onCleanup(() => clearTimeout(releaseTimer));

  function handleInput(event) {
    clearTimeout(releaseTimer);
    const value = event.currentTarget.valueAsNumber;
    setDragged(value);
    props.onInput?.(value);
  }

  function handleChange(event) {
    props.onChange?.(event.currentTarget.valueAsNumber);
    // Give the helper a moment to report the new value, so that it doesn't jump back.
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => setDragged(null), 700);
  }

  const value = () => dragged() ?? props.value;
  return (
    <>
      <input
        type="range"
        min="0"
        max={props.max}
        step="1"
        value={value()}
        disabled={props.disabled}
        aria-label={props.label}
        aria-valuetext={props.format(value())}
        style={{ '--filled': `${props.max > 0 ? value() / props.max * 100 : 0}%` }}
        onInput={handleInput}
        onChange={handleChange}
      />
      <span class="value">{props.format(value())}</span>
    </>
  );
}

function VolumeControls(props) {
  let timer;
  let latest;
  onCleanup(() => clearTimeout(timer));

  // Dragging gives far more values than anyone can hear.
  function setVolume(value) {
    latest = value;
    timer ??= setTimeout(() => {
      timer = undefined;
      props.onVolume(latest);
    }, 50);
  }

  return (
    <div class="volume">
      <button
        type="button"
        class="icon"
        title={props.muted ? 'Unmute' : 'Mute'}
        aria-label={`${props.muted ? 'Unmute' : 'Mute'} ${props.name}`}
        disabled={typeof props.muted !== 'boolean'}
        onClick={() => props.onMute(!props.muted)}
      >
        <i class={`nf ${getVolumeIcon(props.volume ?? 100, props.muted)}`} aria-hidden="true"></i>
      </button>
      <Show when={Number.isFinite(props.volume)} fallback={<span class="details">No volume control</span>}>
        <Slider label={`Volume of ${props.name}`} max={100} value={props.volume} format={value => `${value}%`} onInput={setVolume} />
      </Show>
    </div>
  );
}

function MediaCard(props) {
  const item = () => props.item;
  const control = type => props.send({ type, id: item().id });

  return (
    <li class="media">
      <Show when={props.art} fallback={<div class="art"><i class="nf nf-md-music_note" aria-hidden="true"></i></div>}>
        <img class="art" src={props.art} alt="" />
      </Show>
      <div class="track">
        <span class="title" title={item().title}>{item().title || 'Unknown title'}</span>
        <span class="details">{[item().artist, item().app].filter(Boolean).join(' · ')}</span>
      </div>
      <div class="controls">
        <button type="button" class="icon" title="Previous" aria-label="Previous" disabled={!item().canPrevious} onClick={() => control('previous')}>
          <i class="nf nf-md-skip_previous" aria-hidden="true"></i>
        </button>
        <button
          type="button"
          class="icon"
          title={item().playing ? 'Pause' : 'Play'}
          aria-label={item().playing ? 'Pause' : 'Play'}
          disabled={!item().canToggle}
          onClick={() => control('toggle')}
        >
          <i class={`nf ${item().playing ? 'nf-md-pause' : 'nf-md-play'}`} aria-hidden="true"></i>
        </button>
        <button type="button" class="icon" title="Next" aria-label="Next" disabled={!item().canNext} onClick={() => control('next')}>
          <i class="nf nf-md-skip_next" aria-hidden="true"></i>
        </button>
      </div>
      <Show when={item().duration > 0}>
        <div class="position">
          <Slider
            label={`Position of ${item().title || item().app}`}
            max={Math.floor(item().duration)}
            value={Math.floor(getPosition(item(), props.now))}
            disabled={!item().canSeek}
            format={value => `${formatTime(value)} / ${formatTime(item().duration)}`}
            onChange={position => props.send({ type: 'seek', id: item().id, position })}
          />
        </div>
      </Show>
    </li>
  );
}

function AppRow(props) {
  const app = () => props.app;
  const isMissing = () => app().output && !props.outputs.some(output => output.id === app().output);

  return (
    <li class="row">
      <div class="heading">
        <span class="title" classList={{ inactive: !app().active }} title={app().name}>{app().name}</span>
        <Show when={app().canRoute}>
          <select
            aria-label={`Output of ${app().name}`}
            title="Output"
            onChange={event => props.send({ type: 'appOutput', id: app().id, output: event.currentTarget.value || null })}
          >
            <option value="" selected={!app().output}>System default</option>
            <Index each={props.outputs}>{output => (
              <option value={output().id} selected={output().id === app().output}>{output().name}</option>
            )}</Index>
            <Show when={isMissing()}><option value={app().output} selected>Disconnected output</option></Show>
          </select>
        </Show>
      </div>
      <VolumeControls
        name={app().name}
        volume={app().volume}
        muted={app().muted}
        onVolume={volume => props.send({ type: 'appVolume', id: app().id, volume })}
        onMute={muted => props.send({ type: 'appMute', id: app().id, muted })}
      />
    </li>
  );
}

function OutputRow(props) {
  const output = () => props.output;

  return (
    <li class="row">
      <div class="heading">
        <span class="title" title={output().name}>{output().name}</span>
        <button
          type="button"
          classList={{ primary: output().isDefault }}
          aria-pressed={output().isDefault}
          aria-label={`Use ${output().name} as the default output`}
          onClick={() => !output().isDefault && props.send({ type: 'defaultOutput', id: output().id })}
        >
          {output().isDefault ? 'Default' : 'Set default'}
        </button>
      </div>
      <VolumeControls
        name={output().name}
        volume={output().volume}
        muted={output().muted}
        onVolume={volume => props.send({ type: 'outputVolume', id: output().id, volume })}
        onMute={muted => props.send({ type: 'outputMute', id: output().id, muted })}
      />
    </li>
  );
}

// Keeps the row of an item, and so a slider that is being dragged, when others
// appear or disappear.
function Rows(props) {
  const ids = () => props.items.map(item => item.id);
  return (
    <ul classList={{ scroll: props.limit > 0 }} style={{ '--limit': props.limit }}>
      <For each={ids()}>{id => {
        let last;
        // The row still reads the item while it's being removed.
        const item = () => (last = props.items.find(item => item.id === id) ?? last);
        return props.children(item);
      }}</For>
    </ul>
  );
}

// Makes the window as high as the popup. Its "height" in zpack.json is only the start.
function fitWindow(popup) {
  const { tauriWindow } = currentWidget();
  // Stay on small screens: 44px is the "offsetY" in zpack.json, and 8px is a margin.
  popup.style.setProperty('--available-height', `${window.screen.availHeight - 52}px`);
  const observer = new ResizeObserver(() => {
    const height = Math.ceil(popup.getBoundingClientRect().height);
    void tauriWindow.setSize(new LogicalSize(window.innerWidth, height))
      .catch(error => console.error('Could not resize the popup.', error));
  });
  observer.observe(popup);
  onCleanup(() => observer.disconnect());
}

function MediaPopup() {
  let popup;
  const { state, art, error, send, stop } = createMedia('art');
  const [isTitleShown, showTitle] = createTitleSetting();
  const [now, setNow] = createSignal(Date.now());
  const [isSlow, setIsSlow] = createSignal(false);
  createPopup(stop);
  onMount(() => fitWindow(popup));

  const clock = setInterval(() => setNow(Date.now()), 500);
  const slowTimer = setTimeout(() => setIsSlow(true), 3000);
  onCleanup(() => {
    clearInterval(clock);
    clearTimeout(slowTimer);
  });

  return (
    <main ref={popup} class="popup" aria-label="Media and audio">
      <div class="content">
        <Show
          when={state()}
          fallback={<p class="message">{isSlow() ? 'The media helper is not running. Run "pnpm build" to build it.' : 'Loading…'}</p>}
        >
          <section>
            <div class="heading">
              <h1>Media</h1>
              <button type="button" title="The title of the media in the top bar" onClick={() => showTitle(!isTitleShown())}>
                {isTitleShown() ? 'Hide title in bar' : 'Show title in bar'}
              </button>
            </div>
            <Show when={state().media.length > 0} fallback={<p class="message">Nothing is playing.</p>}>
              <Rows items={state().media} limit={visibleRows}>{item => <MediaCard item={item()} art={art()[item().art]} now={now()} send={send} />}</Rows>
            </Show>
          </section>
          <Show when={state().apps}>
            <section>
              <h1>Apps</h1>
              <Show when={state().apps.length > 0} fallback={<p class="message">No app is using audio.</p>}>
                <Rows items={state().apps} limit={visibleRows}>{app => <AppRow app={app()} outputs={state().outputs} send={send} />}</Rows>
              </Show>
            </section>
          </Show>
          <section>
            <h1>Outputs</h1>
            <Show when={state().outputs.length > 0} fallback={<p class="message">No audio output is connected.</p>}>
              <Rows items={state().outputs} limit={visibleRows}>{output => <OutputRow output={output()} send={send} />}</Rows>
            </Show>
          </section>
        </Show>
      </div>
      <Show when={error()}><footer class="error" role="alert">{error()}</footer></Show>
    </main>
  );
}

render(() => <MediaPopup />, document.getElementById('root'));
