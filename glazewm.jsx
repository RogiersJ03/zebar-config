import { currentMonitor } from '@tauri-apps/api/window';
import { createEffect, createMemo, createSignal, Index, onCleanup } from 'solid-js';
import { render } from 'solid-js/web';
import { createProviderGroup, startWidget, startWidgetPreset } from 'zebar';
import { countWaiting, createDevops, devopsErrors, devopsInterval } from './azure-devops.js';
import { createUnread, errorMessages, refreshInterval } from './github.js';
import { createHealth, healthErrors } from './health.js';
import { createMedia, createTitleSetting, getMainMedia } from './media.js';
import pack from './zpack.json';

const lowBatteryThreshold = 20;

// Open a popup widget on the same monitor as this bar.
async function openPopup(name) {
  const { name: presetName, ...placement } = pack.widgets.find(widget => widget.name === name).presets[0];
  const monitor = await currentMonitor().catch(() => null);
  if (monitor?.name) {
    await startWidget(name, {
      ...placement,
      monitorSelection: { type: 'name', match: monitor.name },
    });
  } else {
    await startWidgetPreset(name, presetName);
  }
}

// Returns a function to open a popup and whether that failed.
function createOpener(name) {
  const [failed, setFailed] = createSignal(false);
  let opening = false;

  async function open() {
    if (opening) return;
    opening = true;
    setFailed(false);
    try {
      await openPopup(name);
    } catch (error) {
      setFailed(true);
      console.error(`Could not open the ${name} popup.`, error);
    } finally {
      opening = false;
    }
  }

  return [open, failed];
}

const providers = createProviderGroup({
  network: { type: 'network', refreshInterval: 1000 },
  glazewm: { type: 'glazewm' },
  cpu: { type: 'cpu' },
  date: { type: 'date', formatting: 'EEE d MMM t' },
  battery: { type: 'battery' },
  memory: { type: 'memory' },
  systray: { type: 'systray' },
});

function formatNetworkRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond)) return '—';

  const mbps = bytesPerSecond * 8 / 1_000_000;
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gbps`;
  if (mbps >= 1 || mbps === 0) return `${mbps.toFixed(1)} Mbps`;
  return `${Math.round(mbps * 1000)} kbps`;
}

function getNetworkDetails({ defaultInterface, defaultGateway, interfaces = [] }) {
  const adapters = new Map(interfaces.map(adapter => [adapter.name, adapter]));
  if (defaultInterface && !adapters.has(defaultInterface.name)) {
    adapters.set(defaultInterface.name, defaultInterface);
  }

  const details = [];
  for (const adapter of adapters.values()) {
    const type = adapter.type ?? adapter.interfaceType;
    const isDefault = defaultInterface
      ? adapter.name === defaultInterface.name
      : adapter.isDefault;
    const ipv4 = adapter.ipv4Addresses?.join(', ');
    const ipv6 = adapter.ipv6Addresses?.join(', ');
    if (!isDefault && !ipv4 && !ipv6) continue;

    const name = adapter.friendlyName || adapter.name;
    const connection = type === 'wifi' ? 'Wi-Fi' : type === 'ethernet' ? 'Ethernet' : null;
    const heading = connection && connection !== name ? `${connection} · ${name}` : name;
    const wifi = isDefault && type === 'wifi' ? defaultGateway : null;
    const lines = [
      isDefault ? `${heading} (default)` : heading,
      wifi?.ssid && `Network ${wifi.ssid}`,
      Number.isFinite(wifi?.signalStrength) && `Signal ${wifi.signalStrength}%`,
      ipv4 && `IPv4 ${ipv4}`,
      ipv6 && `IPv6 ${ipv6}`,
    ];
    details.push({
      order: (connection ? 0 : 2) + (isDefault ? 0 : 1),
      text: lines.filter(Boolean).join('\n'),
    });
  }

  return details.sort((a, b) => a.order - b.order).map(adapter => adapter.text).join('\n\n')
    || 'No network adapter details available';
}

function getMemoryDetails({ usage, usedMemory, totalMemory }) {
  const gibibyte = 1024 ** 3;
  const lines = [`RAM ${Math.round(usage)}%`];
  if (Number.isFinite(usedMemory) && Number.isFinite(totalMemory) && totalMemory > 0) {
    lines.push(`${(usedMemory / gibibyte).toFixed(1)} / ${(totalMemory / gibibyte).toFixed(1)} GiB used`);
  }
  return lines.join('\n');
}

function getCpuDetails({ usage, physicalCoreCount, logicalCoreCount }) {
  return [
    `CPU ${Math.round(usage)}%`,
    physicalCoreCount > 0 && `Physical cores ${physicalCoreCount}`,
    logicalCoreCount > 0 && `Logical processors ${logicalCoreCount}`,
  ].filter(Boolean).join('\n');
}

function getBatteryDetails(percent, battery) {
  const state = {
    charging: 'Charging',
    discharging: 'Discharging',
    full: 'Fully charged',
    empty: 'Empty',
  }[battery?.state];
  const health = battery?.healthPercent;
  return [
    `Battery ${Math.round(percent)}%`,
    percent < lowBatteryThreshold && 'Low battery',
    state,
    Number.isFinite(health) && health > 0 && `Health ${Math.round(health)}%`,
  ].filter(Boolean).join('\n');
}

function App() {
  const [output, setOutput] = createSignal(providers.outputMap);
  const [webBatteryPercent, setWebBatteryPercent] = createSignal(null);
  const [isTrayOpen, setIsTrayOpen] = createSignal(false);
  const [openCalendar, calendarError] = createOpener('calendar');
  const [openGithub, githubError] = createOpener('github');
  const [openDevops, devopsOpenError] = createOpener('azure-devops');
  const [openHealth, healthOpenError] = createOpener('health');
  const [openMedia, mediaOpenError] = createOpener('media');
  const glazewm = createMemo(() => output().glazewm);
  const systray = createMemo(() => output().systray);
  const memory = createMemo(() => output().memory);
  const cpu = createMemo(() => output().cpu);
  const network = createMemo(() => output().network);
  const battery = createMemo(() => output().battery);
  const date = createMemo(() => output().date ?? providers.raw.date.output);
  const hasZebarBattery = createMemo(() => Number.isFinite(battery()?.chargePercent));
  const batteryPercent = () => hasZebarBattery() ? battery().chargePercent : webBatteryPercent();
  const [unread, refreshUnread] = createUnread();
  const [devops, refreshDevops] = createDevops();
  const [health, refreshHealth] = createHealth();
  const { state: mediaState, send: sendMedia } = createMedia('bar');
  const [isTitleShown] = createTitleSetting();
  const media = createMemo(() => getMainMedia(mediaState()));
  const unhealthy = createMemo(() => (health().checks ?? []).filter(check => !check.healthy && !check.unknown));
  const unknown = createMemo(() => (health().checks ?? []).filter(check => check.unknown));

  // Slightly under the interval, so that a timer firing early still refreshes.
  const refreshIfStale = () => void refreshUnread(refreshInterval - 5000);
  refreshIfStale();
  const refreshTimer = setInterval(refreshIfStale, refreshInterval);
  onCleanup(() => clearInterval(refreshTimer));

  const refreshDevopsIfStale = () => void refreshDevops(devopsInterval - 5000);
  refreshDevopsIfStale();
  const devopsTimer = setInterval(refreshDevopsIfStale, devopsInterval);
  onCleanup(() => clearInterval(devopsTimer));

  // The interval comes from the config file, so look often whether it has passed.
  // While offline, check every time so that the results are back soon after reconnecting.
  const checkIfDue = () => void refreshHealth(unknown().length ? 4000 : (health().intervalSeconds ?? 60) * 1000);
  checkIfDue();
  const healthTimer = setInterval(checkIfDue, 5000);
  onCleanup(() => clearInterval(healthTimer));

  function getGithubDetails() {
    if (githubError()) return 'Could not open GitHub notifications';
    const { items, error } = unread();
    return [
      items && `${items.length} unread GitHub notification${items.length === 1 ? '' : 's'}`,
      error && errorMessages[error],
    ].filter(Boolean).join('\n') || 'GitHub notifications';
  }

  const waitingReviews = () => countWaiting(devops().organizations, 'reviews');
  const waitingApprovals = () => countWaiting(devops().organizations, 'approvals');
  const waiting = () => waitingReviews() + waitingApprovals();
  const devopsFailures = () => (devops().organizations ?? []).filter(organization => organization.error);

  function getDevopsDetails() {
    if (devopsOpenError()) return 'Could not open Azure DevOps';
    const { organizations, error } = devops();
    return [
      organizations?.length > 0 && `${waitingReviews()} Azure DevOps review${waitingReviews() === 1 ? '' : 's'} waiting`,
      waitingApprovals() > 0 && `${waitingApprovals()} approval${waitingApprovals() === 1 ? '' : 's'} waiting`,
      error && devopsErrors[error],
      ...devopsFailures().map(organization => `${organization.name}: ${devopsErrors[organization.error]}`),
    ].filter(Boolean).join('\n') || 'Azure DevOps';
  }

  function getHealthDetails() {
    if (healthOpenError()) return 'Could not open the health checks';
    const { checks, error } = health();
    return [
      error && healthErrors[error],
      ...unhealthy().map(check => `${check.name || check.url}: ${check.detail}`),
      ...new Set(unknown().map(check => `Some checks were skipped: ${check.detail}`)),
      checks?.length > 0 && !unhealthy().length && !unknown().length && 'All health checks passed',
    ].filter(Boolean).join('\n') || 'Health checks';
  }

  function getMediaDetails() {
    if (mediaOpenError()) return 'Could not open media and audio';
    const output = mediaState()?.outputs.find(output => output.isDefault);
    return [
      media()?.title,
      media()?.artist,
      media()?.app,
      output && `Output ${output.name}${output.muted ? ' (muted)' : Number.isFinite(output.volume) ? ` ${output.volume}%` : ''}`,
    ].filter(Boolean).join('\n') || 'Media and audio';
  }

  // Scroll over the media to change the volume of the default output.
  let wheelVolume = null;
  let wheelTimer;
  function changeVolume(event) {
    const output = mediaState()?.outputs.find(output => output.isDefault);
    if (!event.deltaY || !Number.isFinite(output?.volume)) return;
    // Count from the last volume that was sent, as the helper reports it later.
    // One notch of a mouse wheel is about 100, and touchpads send many small steps.
    wheelVolume = Math.min(100, Math.max(0, (wheelVolume ?? output.volume) - event.deltaY / 50));
    sendMedia({ type: 'outputVolume', id: output.id, volume: Math.round(wheelVolume) });
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelVolume = null; }, 1500);
  }
  onCleanup(() => clearTimeout(wheelTimer));

  providers.onOutput(setOutput);
  onCleanup(() => void providers.stopAll());

  createEffect(() => {
    if (hasZebarBattery() || typeof navigator.getBattery !== 'function') return;

    let active = true;
    let battery;
    function updateBatteryLevel() {
      setWebBatteryPercent(battery.level * 100);
    }

    navigator.getBattery().then(manager => {
      if (!active) return;
      battery = manager;
      updateBatteryLevel();
      battery.addEventListener('levelchange', updateBatteryLevel);
    }).catch(() => {
      if (active) setWebBatteryPercent(null);
    });

    onCleanup(() => {
      active = false;
      battery?.removeEventListener('levelchange', updateBatteryLevel);
    });
  });

  // Get icon to show for current network status.
  function getNetworkIcon(networkOutput) {
    const adapter = networkOutput.defaultInterface;
    switch (adapter?.type ?? adapter?.interfaceType) {
      case 'ethernet':
        return 'nf-md-ethernet_cable';
      case 'proprietary_virtual':
        return 'nf-md-shield_lock_outline';
      case 'wifi': {
        const signal = networkOutput.defaultGateway?.signalStrength;
        if (signal >= 80) return 'nf-md-wifi_strength_4';
        if (signal >= 65) return 'nf-md-wifi_strength_3';
        if (signal >= 40) return 'nf-md-wifi_strength_2';
        if (signal >= 25) return 'nf-md-wifi_strength_1';
        return 'nf-md-wifi_strength_outline';
      }
      default:
        return 'nf-md-wifi_strength_off_outline';
    }
  }

  // Get icon to show for how much of the battery is charged.
  function getBatteryIcon(chargePercent) {
    if (chargePercent > 90) return 'nf-fa-battery_4';
    if (chargePercent > 70) return 'nf-fa-battery_3';
    if (chargePercent > 40) return 'nf-fa-battery_2';
    if (chargePercent > 20) return 'nf-fa-battery_1';
    return 'nf-fa-battery_0';
  }

  return (
    <div class="app">
      <div class="left">
        <i class="logo nf nf-fa-windows" aria-hidden="true"></i>
        {glazewm() && (
          <button
            type="button"
            class={`tiling-direction nf ${
              glazewm().tilingDirection === 'horizontal'
                ? 'nf-md-swap_horizontal'
                : 'nf-md-swap_vertical'
            }`}
            title={`Tiling direction: ${glazewm().tilingDirection}`}
            aria-label="Toggle tiling direction"
            onClick={() =>
              glazewm().runCommand('toggle-tiling-direction')
            }
          ></button>
        )}
        {glazewm() && (
          <div class="workspaces">
            <Index each={glazewm().currentWorkspaces}>{workspace => (
              <button
                type="button"
                class={`workspace ${workspace().hasFocus && 'focused'} ${workspace().isDisplayed && 'displayed'}`}
                aria-current={workspace().hasFocus ? 'true' : undefined}
                onClick={() =>
                  glazewm().runCommand(
                    `focus --workspace ${workspace().name}`,
                  )
                }
              >
                {workspace().displayName ?? workspace().name}
              </button>
            )}</Index>
          </div>
        )}
        {systray()?.icons.length > 0 && (
          <div class="systray">
            <button
              type="button"
              class="tray-toggle"
              aria-label="System tray"
              aria-controls="tray-icons"
              aria-expanded={isTrayOpen()}
              title={isTrayOpen() ? 'Hide system tray' : 'Show system tray'}
              onClick={() => setIsTrayOpen(open => !open)}
            >
              <span class="tray-chevron" aria-hidden="true"></span>
            </button>
            <div class="tray-icons" id="tray-icons" hidden={!isTrayOpen()}>
              <Index each={systray().icons}>{icon => (
                <button
                  type="button"
                  class="tray-button"
                  aria-label={icon().tooltip || 'Tray icon'}
                  title={icon().tooltip}
                  onClick={() => systray().onLeftClick(icon().id)}
                  onContextMenu={event => {
                    event.preventDefault();
                    systray().onRightClick(icon().id);
                  }}
                >
                  <img src={icon().iconUrl} alt="" class="tray-icon" />
                </button>
              )}</Index>
            </div>
          </div>
        )}
      </div>

      <div class="center">
        <div class="media" onWheel={changeVolume}>
          <button
            type="button"
            class="widget"
            title={getMediaDetails()}
            aria-label={getMediaDetails()}
            onClick={openMedia}
          >
            <i class="nf nf-md-music_note" aria-hidden="true"></i>
            {isTitleShown() && media()?.title && <span class="media-title">{media().title}</span>}
          </button>
          {media()?.canToggle && (
            <button
              type="button"
              class="widget"
              title={media().playing ? 'Pause' : 'Play'}
              aria-label={media().playing ? 'Pause' : 'Play'}
              onClick={() => sendMedia({ type: 'toggle', id: media().id })}
            >
              <i class={`nf ${media().playing ? 'nf-md-pause' : 'nf-md-play'}`} aria-hidden="true"></i>
            </button>
          )}
        </div>

        <button
          type="button"
          class="clock"
          title={calendarError() ? 'Could not open calendar' : 'Open calendar'}
          onClick={openCalendar}
        >
          {date()?.formatted}
        </button>

        <div class="widgets">
          <button
            type="button"
            class="widget"
            title={getGithubDetails()}
            aria-label={getGithubDetails()}
            onClick={openGithub}
          >
            <i class="nf nf-fa-github" aria-hidden="true"></i>
            {unread().items?.length > 0 && (
              <span class="badge">{unread().items.length > 99 ? '99+' : unread().items.length}</span>
            )}
            {unread().error && <span class="warning">!</span>}
          </button>

          <button
            type="button"
            class="widget"
            title={getDevopsDetails()}
            aria-label={getDevopsDetails()}
            onClick={openDevops}
          >
            <i class="nf nf-md-microsoft_azure_devops" aria-hidden="true"></i>
            {waiting() > 0 && <span class="badge">{waiting() > 99 ? '99+' : waiting()}</span>}
            {(devops().error || devopsFailures().length > 0) && <span class="warning">!</span>}
          </button>

          <button
            type="button"
            class="widget"
            title={getHealthDetails()}
            aria-label={getHealthDetails()}
            onClick={openHealth}
          >
            <i class="nf nf-md-heart_pulse" classList={{ dimmed: unknown().length > 0 && !unhealthy().length }} aria-hidden="true"></i>
            {unhealthy().length > 0 && <span class="badge danger">{unhealthy().length}</span>}
            {health().error && <span class="warning">!</span>}
          </button>
        </div>
      </div>

      <div class="right">
        {glazewm() && (
          <>
            {glazewm().isPaused && (
              <button
                class="paused-button"
                onClick={() =>
                  glazewm().runCommand('wm-toggle-pause')
                }
              >
                PAUSED
              </button>
            )}
            <Index each={glazewm().bindingModes}>{bindingMode => (
              <button
                class="binding-mode"
                onClick={() =>
                  glazewm().runCommand(
                    `wm-disable-binding-mode --name ${bindingMode().name}`,
                  )
                }
              >
                {bindingMode().displayName ?? bindingMode().name}
              </button>
            )}</Index>
          </>
        )}

        {memory() && (
          <div class="memory stat" title={getMemoryDetails(memory())}>
            <i class="nf nf-fae-chip"></i>
            <span class="stat-value">{Math.round(memory().usage)}%</span>
          </div>
        )}

        {cpu() && (
          <div class="cpu stat" title={getCpuDetails(cpu())}>
            <i class="nf nf-oct-cpu"></i>

            {/* Change the text color if the CPU usage is high. */}
            <span
              class={cpu().usage > 85 ? 'stat-value high-usage' : 'stat-value'}
            >
              {Math.round(cpu().usage)}%
            </span>
          </div>
        )}

        {network() && (
          <div class="network" title={getNetworkDetails(network())}>
            <i class={`nf ${getNetworkIcon(network())}`}></i>
            <div class="network-rates">
              <span class="network-rate">
                <span class="network-label">DL</span>
                <span>{formatNetworkRate(network().traffic?.received?.bytes)}</span>
              </span>
              <span class="network-rate">
                <span class="network-label">UL</span>
                <span>{formatNetworkRate(network().traffic?.transmitted?.bytes)}</span>
              </span>
            </div>
          </div>
        )}

        {Number.isFinite(batteryPercent()) && (
          <div
            class="battery stat"
            classList={{ 'low-battery': batteryPercent() < lowBatteryThreshold }}
            title={getBatteryDetails(batteryPercent(), hasZebarBattery() ? battery() : null)}
          >
            {/* Show icon for whether battery is charging. */}
            {hasZebarBattery() && battery().isCharging && (
              <i class="nf nf-md-power_plug charging-icon"></i>
            )}
            <i class={`nf ${getBatteryIcon(batteryPercent())}`}></i>
            <span class="stat-value">{Math.round(batteryPercent())}%</span>
          </div>
        )}
      </div>
    </div>
  );
}

render(() => <App />, document.getElementById('root'));
