# RogiersJ - zebar-pack

Official RogiersJ Zebar pack.

Zebar loads the built SolidJS bar from `dist/glazewm.html`. Click its clock to
open the calendar, the GitHub icon to see your notifications, the Azure DevOps icon to
see your pull requests and work items, or the music icon to control media and audio. The battery indicator changes color below 20%.

After editing the source, run `pnpm install` and `pnpm build`
with Node.js 20.19+ or 22.12+, then reopen the bar in Zebar. After a change to
`zpack.json`, use "Empty cache & reload configs" in the menu of Zebar's tray icon.

`pnpm build` also builds the media helper, for the system that you run it on. That
needs [Rust](https://rustup.rs); without it, everything else is still built. The
helper isn't in git, so **run `pnpm build` once after cloning**. `pnpm build:helper`
only builds the helper.

## Platform support

> [!IMPORTANT]
> GitHub notifications, Azure DevOps and health checks only work on **Windows** for now.
> The rest of the bar hasn't been tested on macOS or Linux.

| Media and audio | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Status | Works | **Written, but never run: needs to be tested** | Not built yet, see [Linux](#linux) |
| See and control media | Every app | Only the app that is "now playing" | Possible for every app |
| Outputs: volume, mute, default | Yes | Yes, if the output supports it | Possible |
| Apps: volume, mute, output | Yes | No, see [macOS](#macos) | Possible |

**To do, super high priority: macOS and Linux support**

- [ ] Run `github.ps1`, `azure-devops.ps1` and `health.ps1`, or replacements for them, without Windows PowerShell.
- [ ] Store the GitHub and Azure DevOps tokens securely without Windows' own encryption (DPAPI).
- [ ] Open links in the browser without `rundll32`.
- [ ] Test the whole bar on macOS and Linux.
- [ ] Test media and audio on macOS, with the [checklist](#macos).
- [ ] Build the media helper for Linux, once Zebar works there.

GlazeWM runs on Windows and macOS. Zebar's own `media`, `audio` and `systray`
providers only exist on Windows, which is why this pack has its own media helper.

## Media and audio

The music icon shows what is playing. Click it to open the popup, use the button next
to it to play or pause, or scroll over it to change the volume of the default output.
"Hide title in bar" in the popup leaves only the icons. The popup is as high as its content.
How many apps and outputs it shows at once is set at the top of `media.jsx`.

- **Media** has the controls of everything that is playing: previous, play or pause,
  next, and the position. A control that the app doesn't support is disabled.
- **Apps** has the volume of every app that uses audio, and the output it plays to.
  All tabs and web apps of a browser share one row, because they share their audio.
  Some older apps only move to another output when they start a new sound.
- **Outputs** has the volume of every output. "Set default" also moves the apps that
  use "System default".

### How it works

`helper/` is a small Rust program that the bar and the popup each start with Zebar's
shell commands. It prints a JSON message per line when something changes, and reads a
JSON command per line. `helper/src/main.rs` defines the messages and has the part that
every system shares. Each system only adds a `Backend`: `windows.rs` or `macos.rs`.

It stops when its input closes, or when it hears nothing for 150 seconds. The bar and
the popup send a ping every 30 seconds. This is needed because Zebar 3.3.1 leaves the
processes of a closed widget running
([zebar#318](https://github.com/glzr-io/zebar/pull/318)).

Windows has no documented way to choose the default output or the output of an app. The
helper uses the same internal interfaces as the settings of Windows, like
[EarTrumpet](https://github.com/File-New-Project/EarTrumpet) does. A Windows update can
break that. It needs Windows 10 21H2 or later.

### macOS

> [!WARNING]
> **This needs to be tested.** The macOS code compiles, but nobody has run it yet.

1. Install Zebar and GlazeWM 3.10 or later:
   `brew install --cask glzr-io/tap/glazewm glzr-io/tap/zebar`.
2. Install [media-control](https://github.com/ungive/media-control):
   `brew install media-control`. Apple blocks other apps from reading what is playing
   since macOS 15.4, and this works around it. Without it, only the outputs are shown.
3. Install Rust and Node.js, and run `pnpm install` and `pnpm build` on the Mac.

To test:

- [ ] The bar starts the helper: the music icon shows the current track.
- [ ] The popup opens. Zebar 3.3.1 can crash when a `top_most` widget opens another
      way than at startup ([zebar#317](https://github.com/glzr-io/zebar/pull/317)).
- [ ] The first click on the bar works, instead of only focusing it
      ([zebar#315](https://github.com/glzr-io/zebar/pull/315)).
- [ ] Previous, play, pause, next, the position and the album art.
- [ ] The name of the app, instead of an id like `com.spotify.client`.
- [ ] Volume, mute and default of every output, and a monitor without volume control.
- [ ] No `media-helper` or `media-control` keeps running after closing the popup or
      quitting Zebar: `pgrep -fl media`.

The volume and output of each app are possible too, but a project of their own: macOS
has no setting for it, so the helper would have to capture the audio of each app and
play it again. [FineTune](https://github.com/ronitsingh10/FineTune) does this without a
driver, on macOS 15 and later: it creates a muted tap (`CATapDescription` with
`mutedWhenTapped`, `AudioHardwareCreateProcessTap`), and plays that to an aggregate
device. It needs the "Screen & System Audio Recording" permission.

### Linux

**Not built yet, because Zebar 3.3.1 itself doesn't work well enough there.** Widgets
aren't allowed to use providers: `listen_provider not allowed`
([zebar#311](https://github.com/glzr-io/zebar/issues/311)). The shell commands that start
the helper have the same problem. [zebar#312](https://github.com/glzr-io/zebar/pull/312)
fixes both. Check that it is released, or build Zebar with it. That fix doesn't list
`start_widget` for widgets, so opening the popups may need `allow-start-widget` and
`allow-start-widget-preset` in `packages/desktop/capabilities/widget.json` too.

Everything that works on Windows should be possible:

| Need | Use |
| --- | --- |
| List media | Names on the D-Bus session bus that start with `org.mpris.MediaPlayer2.` ([MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/)) |
| Control media | `PlayPause`, `Next`, `Previous` and `SetPosition` of `org.mpris.MediaPlayer2.Player` |
| Title, artist, art, duration | `Metadata`: `xesam:title`, `xesam:artist` (a list), `mpris:artUrl`, `mpris:length` (microseconds) |
| What is allowed | `CanPlay`, `CanPause`, `CanGoNext`, `CanGoPrevious`, `CanSeek` |
| Media changes | The signals `PropertiesChanged`, `Seeked` and `NameOwnerChanged` |
| Outputs | PulseAudio sinks |
| Apps | PulseAudio sink inputs, grouped by `application.process.binary` or `application.name` |
| Volume, mute, output, default | `set-sink-input-volume`, `set-sink-input-mute`, `move-sink-input`, `set-sink-volume`, `set-sink-mute` and `set-default-sink` |
| Audio changes | `subscribe` |

PipeWire supports all of these PulseAudio commands through `pipewire-pulse`, so one
version covers both. Useful crates are [`mpris`](https://crates.io/crates/mpris) or
`zbus`, and [`libpulse-binding`](https://crates.io/crates/libpulse-binding). Running
`pactl -f json list sink-inputs` works as a simpler start.

Steps:

1. Add `helper/src/linux.rs` with a `Backend` that has the same four functions as
   `windows.rs`: `new`, `state`, `take_art` and `run`. Load it in `main.rs`, next to the
   others, and remove the `compile_error!` for Linux.
2. Add its crates to `helper/Cargo.toml` under
   `[target.'cfg(target_os = "linux")'.dependencies]`.
3. Allow `linux` in `helper/build.js`.
4. The bar and the popup need no changes. They already start `bin/media-helper` with
   `sh` on anything but Windows, and `zpack.json` allows that.

Things to know:

- `Position` never sends a change. Read it with the other properties, and report it with
  the current time as `updated_at`. `Seeked` tells when it jumps.
- `SetPosition` needs the `mpris:trackid` of the current track, and is ignored otherwise.
- `mpris:artUrl` is often a `file://` path that the popup can't open. Read the file and
  send it as a `data:` URL, like `windows.rs` does.
- PulseAudio has no "follow the default output" for an app. After `move-sink-input`,
  PulseAudio remembers that output. For "System default", move the app to the default
  sink; `output` can be none when it is on that sink.
- Sink inputs only exist while an app plays or has paused, and get a new number each
  time. Use the name of the app as the id.
- An MPRIS player and a sink input have no shared id. The popup keeps media and apps
  apart, so nothing has to be matched.
- The helper can be tested without Zebar: run `bin/media-helper art` in a terminal, and
  type commands like `{"type":"outputVolume","id":"…","volume":50}`.
- GlazeWM doesn't run on Linux, and Zebar has no system tray there. The bar hides both.
  [zebar#313](https://github.com/glzr-io/zebar/pull/313) adds workspaces for Sway.

## GitHub notifications

The GitHub icon shows your unread count, refreshed every minute. Click it to
browse unread or all notifications, or to refresh them right away. Click a
notification to open it on GitHub. This needs a GitHub token.

### Create the token

1. Open <https://github.com/settings/tokens/new?scopes=notifications&description=zebar-github-notifications-only>.
   To get there by hand: Settings > Developer settings > Personal access tokens >
   Tokens (classic) > Generate new token (classic).
2. Pick an expiration date.
3. Select only the `notifications` scope. Don't add `repo`: it gives write access
   to your code, and the widget doesn't need it.
4. Generate the token and copy it. GitHub shows it only once.

It must be a **classic** token. The notifications API doesn't accept fine-grained
tokens. If your organization uses SAML single sign-on, also choose
"Configure SSO" next to the token and authorize that organization.

### Store the token

Click the GitHub icon in the bar. Without a token, the popup asks for one: paste it
and click Save. "Create token" there opens the page from step 1.

The token is saved in `%USERPROFILE%\.glzr\zebar-github-notifications-token.txt`,
outside this repository. Windows encrypts it for your account on this PC.

If the token expires or is rejected, the icon shows a `!` and the popup asks for a
new one. To remove the token, delete that file and revoke the token on GitHub.

## Azure DevOps

The Azure DevOps icon shows how many pull requests wait for your vote, plus how many
approvals wait for you, in all your organizations. It is refreshed every 2 minutes.
Click it to browse, and pick one organization or all of them:

- **Reviews**: pull requests that have you as a reviewer.
- **My PRs**: pull requests that you created.
- **Work items**: everything that is assigned to you, last changed first.
- **Approvals**: YAML pipelines and classic releases that need your approval.

"All" also shows what is completed, closed or already approved. Azure DevOps has no
notifications API, so there is no read or unread.

### Add an organization

Each organization needs its own token. Click the icon, or choose "Manage
organizations…" in the list of organizations.

1. Enter the name of the organization, and click "Create token". To get there by hand:
   User settings > Personal access tokens > New Token.
2. Pick an expiration date, and choose "Custom defined" scopes. Select only **Read** for:
   - Code
   - Work Items
   - Project and Team
   - Build and Release, only if you want to see approvals
3. Create the token, paste it in the popup and click Save. The token is tested first.

The tokens are saved in `%USERPROFILE%\.glzr\zebar-azure-devops.json`, outside this
repository. Windows encrypts them for your account on this PC. If a token expires, the
icon shows a `!`; the other organizations keep working. After removing an organization,
also revoke its token in Azure DevOps.

### Limits

- Pull requests that only have your team as a reviewer may be missing, and so may
  approvals of YAML pipelines that are assigned to a group.
- "Active" work items leaves out the states Closed, Done, Completed, Inactive and Removed.
  Finished states with another name are still shown.
- At most 1000 work items per organization are listed.
- Only Azure DevOps Services (`dev.azure.com`) is supported, not Azure DevOps Server.

## Health checks

The heart icon shows how many of your web apps and services are unhealthy, and
no badge when everything is fine. Click it to see every check, or to add, edit and
remove them.

The checks are saved in `%USERPROFILE%\.glzr\zebar-health-checks.json`. You can edit it
by hand; "Edit JSON" in the popup opens it. Changes are picked up at the next check.

```json
{
  "intervalSeconds": 60,
  "timeoutSeconds": 10,
  "checks": [
    { "name": "Website", "url": "https://example.com" },
    { "name": "Private API", "url": "https://api.example.com", "expectedStatus": 401 },
    { "name": "Postgres", "url": "tcp://localhost:5432" }
  ]
}
```

- `http://` and `https://` checks pass on any 2xx status, after following redirects.
  Set `expectedStatus` to a status, or a list like `[200, 401]`, to expect something else.
- `tcp://host:port` checks pass when something accepts the connection.
- `intervalSeconds` is at least 10.

Health checks and GitHub notifications use the `curl.exe` that comes with Windows, as it
quickly falls back to IPv4 on networks where IPv6 doesn't work. Proxies set in Windows
aren't used; set the `HTTPS_PROXY` environment variable instead.

Without a connection, checks that get no answer are shown as "Not checked" instead
of unhealthy, and are tried again every few seconds:

- `localhost` is always checked.
- Devices on your local network only need a network, not internet. These are private
  IP addresses, names without a dot like `nas`, and names ending in `.local`, `.lan`,
  `.home`, `.internal` or `.home.arpa`.
- Everything else needs internet.
