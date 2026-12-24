use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use base64::prelude::{Engine, BASE64_STANDARD};
use windows::core::{Interface, HRESULT, HSTRING, PCWSTR, PWSTR};
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as SessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
};
use windows::Storage::Streams::{DataReader, IRandomAccessStreamReference};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, S_OK};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eConsole, eMultimedia, eRender, AudioSessionStateActive, AudioSessionStateExpired, EDataFlow,
    ERole, IAudioSessionControl2, IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator,
    ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::System::WinRT::RoGetActivationFactory;
use windows::Win32::UI::Shell::{IShellItem, SHCreateItemFromParsingName, SIGDN_NORMALDISPLAY};
use windows_core::{interface, IUnknown, IUnknown_Vtbl, GUID};
use windows_future::{AsyncStatus, IAsyncOperation};

use crate::{art_id, from_percent, to_percent, App, Command, Event, Media, Output, Result, State};

// Windows has no documented way to choose the default output or the output of an
// app. These are the interfaces that its own settings use, as described by
// EarTrumpet: https://github.com/File-New-Project/EarTrumpet
const POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);

#[interface("f8679f50-850a-41cf-9c72-430f290290c8")]
unsafe trait IPolicyConfig: IUnknown {
    unsafe fn unused1(&self) -> HRESULT;
    unsafe fn unused2(&self) -> HRESULT;
    unsafe fn unused3(&self) -> HRESULT;
    unsafe fn unused4(&self) -> HRESULT;
    unsafe fn unused5(&self) -> HRESULT;
    unsafe fn unused6(&self) -> HRESULT;
    unsafe fn unused7(&self) -> HRESULT;
    unsafe fn unused8(&self) -> HRESULT;
    unsafe fn unused9(&self) -> HRESULT;
    unsafe fn unused10(&self) -> HRESULT;
    unsafe fn set_default_endpoint(&self, device: PCWSTR, role: ERole) -> HRESULT;
}

// This version exists since Windows 10 21H2. The first three methods are the ones
// of `IInspectable`.
#[interface("ab3d4648-e242-459f-b02f-541c70306324")]
unsafe trait IAudioPolicyConfig: IUnknown {
    unsafe fn inspectable1(&self) -> HRESULT;
    unsafe fn inspectable2(&self) -> HRESULT;
    unsafe fn inspectable3(&self) -> HRESULT;
    unsafe fn unused1(&self) -> HRESULT;
    unsafe fn unused2(&self) -> HRESULT;
    unsafe fn unused3(&self) -> HRESULT;
    unsafe fn unused4(&self) -> HRESULT;
    unsafe fn unused5(&self) -> HRESULT;
    unsafe fn unused6(&self) -> HRESULT;
    unsafe fn unused7(&self) -> HRESULT;
    unsafe fn unused8(&self) -> HRESULT;
    unsafe fn unused9(&self) -> HRESULT;
    unsafe fn unused10(&self) -> HRESULT;
    unsafe fn unused11(&self) -> HRESULT;
    unsafe fn unused12(&self) -> HRESULT;
    unsafe fn unused13(&self) -> HRESULT;
    unsafe fn unused14(&self) -> HRESULT;
    unsafe fn unused15(&self) -> HRESULT;
    unsafe fn unused16(&self) -> HRESULT;
    unsafe fn unused17(&self) -> HRESULT;
    unsafe fn unused18(&self) -> HRESULT;
    unsafe fn unused19(&self) -> HRESULT;
    /// `device` is a borrowed `HSTRING`, or null for the default output.
    unsafe fn set_persisted_endpoint(
        &self,
        process: u32,
        flow: EDataFlow,
        role: ERole,
        device: *mut c_void,
    ) -> HRESULT;
    unsafe fn get_persisted_endpoint(
        &self,
        process: u32,
        flow: EDataFlow,
        role: ERole,
        device: *mut HSTRING,
    ) -> HRESULT;
}

const ENDPOINT_PREFIX: &str = r"\\?\SWD#MMDEVAPI#";
const RENDER_SUFFIX: &str = "#{e6327cad-dcec-4949-ae8a-991e976a79d2}";

const SYSTEM_SOUNDS: &str = "system-sounds";

struct Player {
    id: String,
    app: String,
    session: Session,
    tokens: [i64; 3],
    stale: Arc<AtomicBool>,
    title: String,
    artist: String,
    art: Option<String>,
}

impl Drop for Player {
    fn drop(&mut self) {
        let _ = self.session.RemoveMediaPropertiesChanged(self.tokens[0]);
        let _ = self.session.RemovePlaybackInfoChanged(self.tokens[1]);
        let _ = self.session.RemoveTimelinePropertiesChanged(self.tokens[2]);
    }
}

struct Process {
    path: String,
    name: String,
}

/// The audio sessions of one app, on any output.
struct Sound {
    app: App,
    processes: Vec<u32>,
    volumes: Vec<ISimpleAudioVolume>,
}

pub struct Backend {
    events: Sender<Event>,
    with_art: bool,
    manager: Option<SessionManager>,
    players_stale: Arc<AtomicBool>,
    players: Vec<Player>,
    new_art: Vec<(String, String)>,
    enumerator: IMMDeviceEnumerator,
    policy: Option<IAudioPolicyConfig>,
    processes: HashMap<u32, Process>,
    sounds: Vec<Sound>,
}

impl Backend {
    pub fn new(events: Sender<Event>, with_art: bool) -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        }
        let players_stale = Arc::new(AtomicBool::new(true));
        let manager = watch_players(&events, &players_stale)
            .inspect_err(|error| eprintln!("Can't read what is playing: {error}"))
            .ok();
        let policy = unsafe {
            RoGetActivationFactory(&HSTRING::from("Windows.Media.Internal.AudioPolicyConfig"))
        };
        Ok(Self {
            events,
            with_art,
            manager,
            players_stale,
            players: Vec::new(),
            new_art: Vec::new(),
            enumerator: unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? },
            policy: policy
                .inspect_err(|error| eprintln!("Can't choose the output of apps: {error}"))
                .ok(),
            processes: HashMap::new(),
            sounds: Vec::new(),
        })
    }

    pub fn state(&mut self) -> Result<State> {
        let devices = self.devices()?;
        self.sounds = self.find_sounds(&devices)?;
        let default = unsafe { self.enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) }
            .and_then(|device| device_id(&device))
            .ok();
        let mut outputs = Vec::new();
        for (id, device) in devices {
            // The output may have been unplugged in the meantime.
            let Ok(name) = device_name(&device) else { continue };
            let volume = endpoint_volume(&device).ok();
            outputs.push(Output {
                name,
                volume: volume
                    .as_ref()
                    .and_then(|volume| unsafe { volume.GetMasterVolumeLevelScalar() }.ok())
                    .map(to_percent),
                muted: volume
                    .and_then(|volume| unsafe { volume.GetMute() }.ok())
                    .map(|muted| muted.as_bool()),
                is_default: Some(&id) == default.as_ref(),
                id,
            });
        }
        Ok(State {
            media: self.media(),
            apps: Some(self.sounds.iter().map(|sound| sound.app.clone()).collect()),
            outputs,
        })
    }

    pub fn take_art(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.new_art)
    }

    pub fn run(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Ping => {}
            Command::Toggle { id } => {
                accepted(wait(self.session(&id)?.TryTogglePlayPauseAsync()?)?)?
            }
            Command::Next { id } => accepted(wait(self.session(&id)?.TrySkipNextAsync()?)?)?,
            Command::Previous { id } => {
                accepted(wait(self.session(&id)?.TrySkipPreviousAsync()?)?)?
            }
            Command::Seek { id, position } => {
                let session = self.session(&id)?;
                let start = session.GetTimelineProperties()?.StartTime()?.Duration;
                let ticks = start + (position.max(0.0) * 1e7) as i64;
                accepted(wait(session.TryChangePlaybackPositionAsync(ticks)?)?)?
            }
            Command::AppVolume { id, volume } => {
                for session in &self.sound(&id)?.volumes {
                    unsafe { session.SetMasterVolume(from_percent(volume), std::ptr::null())? };
                }
            }
            Command::AppMute { id, muted } => {
                for session in &self.sound(&id)?.volumes {
                    unsafe { session.SetMute(muted, std::ptr::null())? };
                }
            }
            Command::AppOutput { id, output } => self.set_app_output(&id, output)?,
            Command::OutputVolume { id, volume } => unsafe {
                endpoint_volume(&self.device(&id)?)?
                    .SetMasterVolumeLevelScalar(from_percent(volume), std::ptr::null())?
            },
            Command::OutputMute { id, muted } => unsafe {
                endpoint_volume(&self.device(&id)?)?.SetMute(muted, std::ptr::null())?
            },
            Command::DefaultOutput { id } => unsafe {
                self.device(&id)?;
                let id = HSTRING::from(id);
                let policy: IPolicyConfig =
                    CoCreateInstance(&POLICY_CONFIG_CLIENT, None, CLSCTX_ALL)?;
                for role in [eConsole, eMultimedia] {
                    policy.set_default_endpoint(PCWSTR(id.as_ptr()), role).ok()?;
                }
            },
        }
        Ok(())
    }

    fn session(&self, id: &str) -> Result<&Session> {
        let player = self.players.iter().find(|player| player.id == id);
        Ok(&player.ok_or("That media is no longer available.")?.session)
    }

    fn sound(&self, id: &str) -> Result<&Sound> {
        let sound = self.sounds.iter().find(|sound| sound.app.id == id);
        Ok(sound.ok_or("That app no longer plays audio.")?)
    }

    fn device(&self, id: &str) -> Result<IMMDevice> {
        Ok(unsafe { self.enumerator.GetDevice(&HSTRING::from(id))? })
    }

    fn devices(&self) -> Result<Vec<(String, IMMDevice)>> {
        unsafe {
            let collection = self.enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            let mut devices = Vec::new();
            for index in 0..collection.GetCount()? {
                let device = collection.Item(index)?;
                devices.push((device_id(&device)?, device));
            }
            Ok(devices)
        }
    }

    fn set_app_output(&self, id: &str, output: Option<String>) -> Result<()> {
        let policy = self.policy.as_ref().ok_or("Can't choose the output of apps.")?;
        let endpoint = match output {
            Some(output) => {
                self.device(&output)?;
                HSTRING::from(format!("{ENDPOINT_PREFIX}{output}{RENDER_SUFFIX}"))
            }
            None => HSTRING::new(),
        };
        for &process in &self.sound(id)?.processes {
            for role in [eMultimedia, eConsole] {
                // An `HSTRING` is a pointer, and null when it's empty.
                unsafe {
                    let endpoint = std::mem::transmute_copy(&endpoint);
                    policy.set_persisted_endpoint(process, eRender, role, endpoint).ok()?;
                }
            }
        }
        Ok(())
    }

    fn app_output(&self, process: u32) -> Option<String> {
        let mut endpoint = HSTRING::new();
        unsafe {
            self.policy
                .as_ref()?
                .get_persisted_endpoint(process, eRender, eMultimedia, &mut endpoint)
                .ok()
                .ok()?;
        }
        let endpoint = endpoint.to_string();
        let id = endpoint.strip_prefix(ENDPOINT_PREFIX)?.strip_suffix(RENDER_SUFFIX)?;
        Some(id.to_string())
    }

    fn find_sounds(&mut self, devices: &[(String, IMMDevice)]) -> Result<Vec<Sound>> {
        let mut sounds: Vec<Sound> = Vec::new();
        let mut seen = HashSet::new();
        for (_, device) in devices {
            let Ok(sessions) = audio_sessions(device) else { continue };
            for session in sessions {
                let Ok(state) = (unsafe { session.GetState() }) else { continue };
                if state == AudioSessionStateExpired {
                    continue;
                }
                let is_system = unsafe { session.IsSystemSoundsSession() } == S_OK;
                let process = unsafe { session.GetProcessId() }.unwrap_or(0);
                if process == 0 && !is_system {
                    continue;
                }
                let (id, name) = if is_system {
                    (SYSTEM_SOUNDS.to_string(), "System sounds".to_string())
                } else {
                    seen.insert(process);
                    let process = self.processes.entry(process).or_insert_with(|| describe(process));
                    (process.path.clone(), process.name.clone())
                };
                let Ok(volume) = session.cast::<ISimpleAudioVolume>() else { continue };
                let percent = to_percent(unsafe { volume.GetMasterVolume() }.unwrap_or(1.0));
                let muted = unsafe { volume.GetMute() }.is_ok_and(|muted| muted.as_bool());
                let active = state == AudioSessionStateActive;

                if let Some(sound) = sounds.iter_mut().find(|sound| sound.app.id == id) {
                    // Show the volume of the session that is playing.
                    if active && !sound.app.active {
                        sound.app.volume = percent;
                    }
                    sound.app.active |= active;
                    sound.app.muted &= muted;
                    sound.volumes.push(volume);
                    if !is_system && !sound.processes.contains(&process) {
                        sound.processes.push(process);
                    }
                } else {
                    sounds.push(Sound {
                        app: App {
                            id,
                            name,
                            volume: percent,
                            muted,
                            active,
                            can_route: !is_system && self.policy.is_some(),
                            output: if is_system { None } else { self.app_output(process) },
                        },
                        processes: if is_system { Vec::new() } else { vec![process] },
                        volumes: vec![volume],
                    });
                }
            }
        }
        // Windows can use the id of a process again.
        self.processes.retain(|process, _| seen.contains(process));
        sounds.sort_by_cached_key(|sound| {
            (sound.app.id == SYSTEM_SOUNDS, sound.app.name.to_lowercase())
        });
        Ok(sounds)
    }

    fn media(&mut self) -> Vec<Media> {
        if self.players_stale.swap(false, Ordering::Relaxed) {
            if let Err(error) = self.find_players() {
                eprintln!("Can't list what is playing: {error}");
            }
        }
        let with_art = self.with_art;
        let mut media = Vec::new();
        for player in &mut self.players {
            if player.stale.swap(false, Ordering::Relaxed) {
                match read_properties(player, with_art) {
                    Ok(Some(art)) => self.new_art.push(art),
                    Ok(None) => {}
                    Err(error) => eprintln!("Can't read the media of {}: {error}", player.app),
                }
            }
            if let Ok(item) = describe_player(player) {
                media.push(item);
            }
        }
        media
    }

    fn find_players(&mut self) -> Result<()> {
        let Some(manager) = &self.manager else { return Ok(()) };
        let mut players = Vec::new();
        let mut counts = HashMap::new();
        for session in manager.GetSessions()? {
            let source = session.SourceAppUserModelId()?.to_string();
            // An app can have more than one session.
            let count = counts.entry(source.clone()).or_insert(0);
            *count += 1;
            let stale = Arc::new(AtomicBool::new(true));

            let events = self.events.clone();
            let properties_stale = stale.clone();
            let properties = session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
                properties_stale.store(true, Ordering::Relaxed);
                let _ = events.send(Event::Changed);
                Ok(())
            }))?;
            let events = self.events.clone();
            let playback = session.PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
                let _ = events.send(Event::Changed);
                Ok(())
            }))?;
            let events = self.events.clone();
            let timeline =
                session.TimelinePropertiesChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = events.send(Event::Changed);
                    Ok(())
                }))?;

            players.push(Player {
                id: format!("{source}#{count}"),
                app: app_name(&source),
                session,
                tokens: [properties, playback, timeline],
                stale,
                title: String::new(),
                artist: String::new(),
                art: None,
            });
        }
        self.players = players;
        Ok(())
    }
}

fn watch_players(events: &Sender<Event>, stale: &Arc<AtomicBool>) -> Result<SessionManager> {
    let manager = wait(SessionManager::RequestAsync()?)?;
    let events = events.clone();
    let stale = stale.clone();
    manager.SessionsChanged(&TypedEventHandler::new(move |_, _| {
        stale.store(true, Ordering::Relaxed);
        let _ = events.send(Event::Changed);
        Ok(())
    }))?;
    Ok(manager)
}

/// Waits for an operation, but not forever, because an app that hangs may never
/// answer.
fn wait<T: windows_core::RuntimeType + 'static>(
    operation: IAsyncOperation<T>,
) -> Result<T> {
    let start = Instant::now();
    while operation.Status()? == AsyncStatus::Started {
        if start.elapsed() > Duration::from_secs(2) {
            let _ = operation.Cancel();
            return Err("The app did not answer.".into());
        }
        thread::sleep(Duration::from_millis(2));
    }
    Ok(operation.GetResults()?)
}

fn accepted(accepted: bool) -> Result<()> {
    if accepted {
        Ok(())
    } else {
        Err("The app did not accept that.".into())
    }
}

/// Returns the id and URL of the album art, when it's new.
fn read_properties(player: &mut Player, with_art: bool) -> Result<Option<(String, String)>> {
    let properties = wait(player.session.TryGetMediaPropertiesAsync()?)?;
    player.title = properties.Title()?.to_string();
    player.artist = properties.Artist()?.to_string();
    if !with_art {
        return Ok(None);
    }
    // There is no thumbnail when this fails.
    let art = properties.Thumbnail().ok().and_then(|thumbnail| {
        read_art(&thumbnail)
            .inspect_err(|error| eprintln!("Can't read the album art: {error}"))
            .ok()
            .flatten()
    });
    let id = art.as_ref().map(|(id, _)| id.clone());
    let changed = id != player.art;
    player.art = id;
    Ok(art.filter(|_| changed))
}

fn read_art(thumbnail: &IRandomAccessStreamReference) -> Result<Option<(String, String)>> {
    let stream = wait(thumbnail.OpenReadAsync()?)?;
    let size = stream.Size()?;
    if size == 0 || size > 5_000_000 {
        return Ok(None);
    }
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
    let loading = reader.LoadAsync(size as u32)?;
    let start = Instant::now();
    while loading.Status()? == AsyncStatus::Started {
        if start.elapsed() > Duration::from_secs(2) {
            return Err("The app did not answer.".into());
        }
        thread::sleep(Duration::from_millis(2));
    }
    let mut bytes = vec![0; loading.GetResults()? as usize];
    reader.ReadBytes(&mut bytes)?;
    let content_type = stream.ContentType()?.to_string();
    let content_type = match bytes.as_slice() {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xff, 0xd8, ..] => "image/jpeg",
        _ if content_type.starts_with("image/") => &content_type,
        _ => return Ok(None),
    };
    let url = format!("data:{content_type};base64,{}", BASE64_STANDARD.encode(&bytes));
    Ok(Some((art_id(&bytes), url)))
}

fn describe_player(player: &Player) -> Result<Media> {
    let playback = player.session.GetPlaybackInfo()?;
    let controls = playback.Controls()?;
    let timeline = player.session.GetTimelineProperties()?;
    let seconds = |time: TimeSpan| time.Duration as f64 / 1e7;
    let start = seconds(timeline.StartTime()?);
    let playing = playback.PlaybackStatus()? == PlaybackStatus::Playing;
    let duration = seconds(timeline.EndTime()?) - start;
    // From 100 nanoseconds since 1601.
    let updated_at = timeline.LastUpdatedTime()?.UniversalTime / 10_000 - 11_644_473_600_000;
    Ok(Media {
        id: player.id.clone(),
        app: player.app.clone(),
        title: player.title.clone(),
        artist: player.artist.clone(),
        art: player.art.clone(),
        playing,
        position: seconds(timeline.Position()?) - start,
        updated_at: updated_at.max(0) as u64,
        duration,
        rate: playback.PlaybackRate().and_then(|rate| rate.Value()).unwrap_or(1.0),
        can_toggle: controls.IsPlayPauseToggleEnabled()?
            || if playing { controls.IsPauseEnabled()? } else { controls.IsPlayEnabled()? },
        can_next: controls.IsNextEnabled()?,
        can_previous: controls.IsPreviousEnabled()?,
        can_seek: controls.IsPlaybackPositionEnabled()? && duration > 0.0,
    })
}

/// Reads a string that Windows allocated, and frees it.
unsafe fn take_string(text: PWSTR) -> String {
    let result = String::from_utf16_lossy(text.as_wide());
    CoTaskMemFree(Some(text.0 as *const c_void));
    result
}

fn device_id(device: &IMMDevice) -> windows::core::Result<String> {
    unsafe { Ok(take_string(device.GetId()?)) }
}

fn device_name(device: &IMMDevice) -> Result<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ)?;
        Ok(store.GetValue(&PKEY_Device_FriendlyName)?.to_string())
    }
}

fn endpoint_volume(device: &IMMDevice) -> Result<IAudioEndpointVolume> {
    Ok(unsafe { device.Activate(CLSCTX_ALL, None)? })
}

fn audio_sessions(device: &IMMDevice) -> Result<Vec<IAudioSessionControl2>> {
    unsafe {
        // A manager that is kept doesn't list the sessions that start later.
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        let mut result = Vec::new();
        for index in 0..sessions.GetCount()? {
            result.push(sessions.GetSession(index)?.cast()?);
        }
        Ok(result)
    }
}

/// The name in the Start menu for the app that plays media.
fn app_name(source: &str) -> String {
    let item: windows::core::Result<IShellItem> = unsafe {
        SHCreateItemFromParsingName(&HSTRING::from(format!(r"shell:AppsFolder\{source}")), None)
    };
    item.and_then(|item| unsafe { Ok(take_string(item.GetDisplayName(SIGDN_NORMALDISPLAY)?)) })
        .unwrap_or_else(|_| file_stem(source))
}

fn file_stem(path: &str) -> String {
    let name = path.rsplit(['\\', '/']).next().unwrap_or(path);
    let is_exe = name.to_lowercase().ends_with(".exe");
    if is_exe { name[..name.len() - 4].to_string() } else { name.to_string() }
}

fn describe(process: u32) -> Process {
    let is_webview = |path: &str| path.to_lowercase().ends_with(r"\msedgewebview2.exe");
    let mut path = process_path(process);
    if path.as_deref().is_some_and(is_webview) {
        // Name the app that shows the web page instead.
        let parents = parents();
        let mut current = process;
        for _ in 0..8 {
            let Some(&parent) = parents.get(&current) else { break };
            let Some(parent_path) = process_path(parent) else { break };
            current = parent;
            if !is_webview(&parent_path) {
                path = Some(parent_path);
                break;
            }
        }
    }
    match path {
        Some(path) => Process {
            name: file_description(&path).unwrap_or_else(|| file_stem(&path)),
            path,
        },
        None => Process {
            path: format!("process-{process}"),
            name: format!("Process {process}"),
        },
    }
}

fn process_path(process: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process).ok()?;
        let mut buffer = [0; 1024];
        let mut length = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut length,
        );
        let _ = CloseHandle(handle);
        result.ok()?;
        Some(String::from_utf16_lossy(&buffer[..length as usize]))
    }
}

fn parents() -> HashMap<u32, u32> {
    let mut parents = HashMap::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return parents;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut result = Process32FirstW(snapshot, &mut entry);
        while result.is_ok() {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            result = Process32NextW(snapshot, &mut entry);
        }
        let _ = CloseHandle(snapshot);
    }
    parents
}

/// The name that the volume mixer of Windows shows too, like "Microsoft Edge".
fn file_description(path: &str) -> Option<String> {
    if !Path::new(path).is_file() {
        return None;
    }
    let path = HSTRING::from(path);
    unsafe {
        let size = GetFileVersionInfoSizeW(&path, None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(&path, None, size, data.as_mut_ptr().cast()).ok()?;

        let mut pointer = std::ptr::null_mut();
        let mut length = 0;
        let query = HSTRING::from(r"\VarFileInfo\Translation");
        if !VerQueryValueW(data.as_ptr().cast(), &query, &mut pointer, &mut length).as_bool()
            || length < 4
        {
            return None;
        }
        let [language, codepage] = *pointer.cast::<[u16; 2]>();
        let query = HSTRING::from(format!(
            r"\StringFileInfo\{language:04x}{codepage:04x}\FileDescription"
        ));
        if !VerQueryValueW(data.as_ptr().cast(), &query, &mut pointer, &mut length).as_bool() {
            return None;
        }
        let text = std::slice::from_raw_parts(pointer.cast::<u16>(), length as usize);
        let text = String::from_utf16_lossy(text);
        let text = text.trim_end_matches('\0').trim();
        (!text.is_empty()).then(|| text.to_string())
    }
}
