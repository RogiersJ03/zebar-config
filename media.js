import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createSignal, onCleanup } from 'solid-js';
import { packPath } from './helper.js';

const pingInterval = 30_000;

// Zebar looks for a relative program in its own folder instead of in `cwd`, so let
// a shell start the helper. These must match `shellCommands` in zpack.json.
function getCommand(mode) {
  return navigator.userAgent.includes('Windows')
    ? { program: 'cmd', args: ['/d', '/c', 'bin\\media-helper.exe', mode] }
    : { program: 'sh', args: ['-c', `exec ./bin/media-helper ${mode}`] };
}

// Runs the helper as long as this widget is open. `mode` is `bar`, or `art` to get
// the album art too. Returns the state, the album art by id, the last error, and
// functions to send a command and to stop the helper.
export function createMedia(mode) {
  const [state, setState] = createSignal(null);
  const [art, setArt] = createSignal({});
  const [error, setError] = createSignal('');
  const early = [];
  let pid = null;
  let stopped = false;
  let retryDelay = 2000;
  let retryTimer;
  let errorTimer;

  function handleMessage(message) {
    if (message.type === 'state') {
      retryDelay = 2000;
      setState(message);
    } else if (message.type === 'art') {
      setArt(previous => ({ ...previous, [message.id]: message.url }));
    } else if (message.type === 'error') {
      setError(message.message);
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => setError(''), 5000);
    }
  }

  function handleEvent({ type, data }) {
    if (type === 'stdout') {
      try {
        handleMessage(JSON.parse(data));
      } catch (error) {
        console.error('Could not read a message of the media helper.', error);
      }
    } else if (type === 'stderr') {
      console.error('Media helper:', data);
    } else if (type === 'terminated') {
      pid = null;
      setState(null);
      retry();
    }
  }

  function retry() {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(start, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 60_000);
  }

  async function start() {
    early.length = 0;
    try {
      const started = await invoke('shell_spawn', { ...getCommand(mode), options: { cwd: packPath() } });
      if (stopped) {
        await invoke('shell_kill', { pid: started });
        return;
      }
      pid = started;
      // The helper can print something before its process id is known.
      for (const payload of early.splice(0)) {
        if (payload.pid === pid) handleEvent(payload.event);
      }
    } catch (error) {
      console.error('Could not start the media helper.', error);
      retry();
    }
  }

  // Zebar 3.3.1 expects `pid` here, but its own `shellSpawn` sends another name.
  function send(command) {
    if (pid === null) return;
    invoke('shell_write', { pid, buffer: `${JSON.stringify(command)}\n` })
      .catch(error => console.error('Could not reach the media helper.', error));
  }

  // Zebar keeps the helper running when a widget closes.
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(retryTimer);
    clearTimeout(errorTimer);
    clearInterval(pingTimer);
    void listening.then(unlisten => unlisten?.());
    if (pid !== null) void invoke('shell_kill', { pid }).catch(() => {});
  }

  const listening = listen('shell-emit', ({ payload }) => {
    if (pid === null) early.push(payload);
    else if (payload.pid === pid) handleEvent(payload.event);
  }).catch(error => console.error('Could not listen to the media helper.', error));
  void listening.then(() => {
    if (!stopped) void start();
  });

  // The helper stops by itself when it no longer hears from this widget.
  const pingTimer = setInterval(() => send({ type: 'ping' }), pingInterval);
  window.addEventListener('pagehide', stop);
  onCleanup(() => {
    window.removeEventListener('pagehide', stop);
    stop();
  });

  return { state, art, error, send, stop };
}

// Whether the bar shows the title of the media. The popup changes it, and the bars on
// every monitor follow. Returns the setting and a function to change it.
export function createTitleSetting() {
  const key = 'media-title-hidden';
  const read = () => localStorage.getItem(key) !== 'true';
  const [isShown, setIsShown] = createSignal(read());

  function handleStorage(event) {
    if (event.key === key) setIsShown(read());
  }
  window.addEventListener('storage', handleStorage);
  onCleanup(() => window.removeEventListener('storage', handleStorage));

  function change(shown) {
    localStorage.setItem(key, String(!shown));
    setIsShown(shown);
  }

  return [isShown, change];
}

// The media to show in the bar: what is playing, or else what was paused.
export function getMainMedia(state) {
  return state?.media.find(item => item.playing) ?? state?.media[0];
}

// The position in seconds at `now`, because the helper only reports changes.
export function getPosition({ position, updatedAt, playing, rate, duration }, now) {
  const elapsed = playing && updatedAt > 0 ? Math.max(0, now - updatedAt) / 1000 * rate : 0;
  return Math.min(Math.max(0, position + elapsed), duration);
}

export function formatTime(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

export function getVolumeIcon(volume, muted) {
  if (muted) return 'nf-md-volume_off';
  if (volume > 60) return 'nf-md-volume_high';
  return volume > 20 ? 'nf-md-volume_medium' : 'nf-md-volume_low';
}
