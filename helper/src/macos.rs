// Not tested on a Mac yet. See "Platform support" in the README.

use std::collections::HashMap;
use std::ffi::c_void;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command as Process, Stdio};
use std::ptr::null;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread;

use base64::prelude::{Engine, BASE64_STANDARD};
use core_foundation::base::TCFType;
use core_foundation::string::{CFString, CFStringRef};
use serde_json::Value;

use crate::{art_id, from_percent, to_percent, Command, Event, Media, Output, Result, State};

/// What the `media-control` program last reported.
type NowPlaying = Arc<Mutex<Value>>;

pub struct Backend {
    with_art: bool,
    media_control: Option<PathBuf>,
    stream: Option<Child>,
    now_playing: NowPlaying,
    app_names: HashMap<String, String>,
    last_art: Option<String>,
    new_art: Vec<(String, String)>,
}

impl Drop for Backend {
    fn drop(&mut self) {
        if let Some(stream) = &mut self.stream {
            let _ = stream.kill();
            let _ = stream.wait();
        }
    }
}

impl Backend {
    pub fn new(events: Sender<Event>, with_art: bool) -> Result<Self> {
        let now_playing = NowPlaying::default();
        let media_control = find_media_control();
        let stream = match &media_control {
            Some(program) => Some(watch_media(program, with_art, events, now_playing.clone())?),
            None => {
                eprintln!("Install media-control to see what is playing.");
                None
            }
        };
        Ok(Self {
            with_art,
            media_control,
            stream,
            now_playing,
            app_names: HashMap::new(),
            last_art: None,
            new_art: Vec::new(),
        })
    }

    pub fn state(&mut self) -> Result<State> {
        Ok(State { media: self.media(), apps: None, outputs: outputs()? })
    }

    pub fn take_art(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.new_art)
    }

    pub fn run(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Ping => Ok(()),
            Command::Toggle { id } => self.control(&id, &["toggle-play-pause"]),
            Command::Next { id } => self.control(&id, &["next-track"]),
            Command::Previous { id } => self.control(&id, &["previous-track"]),
            Command::Seek { id, position } => {
                self.control(&id, &["seek", &format!("{:.3}", position.max(0.0))])
            }
            Command::OutputVolume { id, volume } => {
                set(find_output(&id)?, output_address(VOLUME), from_percent(volume))
            }
            Command::OutputMute { id, muted } => {
                set(find_output(&id)?, output_address(MUTE), u32::from(muted))
            }
            Command::DefaultOutput { id } => {
                set(SYSTEM_OBJECT, global_address(DEFAULT_OUTPUT), find_output(&id)?)
            }
            Command::AppVolume { .. } | Command::AppMute { .. } | Command::AppOutput { .. } => {
                Err("The audio of each app can't be controlled on macOS yet.".into())
            }
        }
    }

    /// macOS only controls the app that is "now playing", so check that it's still
    /// the one in the popup.
    fn control(&self, id: &str, args: &[&str]) -> Result<()> {
        let program = self.media_control.as_ref().ok_or("media-control is not installed.")?;
        if self.now_playing.lock().unwrap()["bundleIdentifier"] != id {
            return Err("That media is no longer available.".into());
        }
        let output = Process::new(program).args(args).stdin(Stdio::null()).output()?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().into())
        }
    }

    fn media(&mut self) -> Vec<Media> {
        let playing = self.now_playing.lock().unwrap().clone();
        let text = |key: &str| playing[key].as_str().unwrap_or_default().to_string();
        let micros = |key: &str| playing[key].as_f64().unwrap_or(0.0);
        let id = text("bundleIdentifier");
        if id.is_empty() {
            return Vec::new();
        }
        let is_enabled = |command: u64| match playing["supportedCommands"].as_array() {
            Some(commands) => commands
                .iter()
                .any(|item| item["id"] == command && item["enabled"].as_bool().unwrap_or(true)),
            // It's not always known, and then the command may still work.
            None => true,
        };
        let duration = micros("durationMicros") / 1e6;
        let is_playing = playing["playing"].as_bool().unwrap_or(false);
        let media = Media {
            app: self.app_name(&id),
            id,
            title: text("title"),
            artist: text("artist"),
            art: self.art(&playing),
            playing: is_playing,
            position: micros("elapsedTimeMicros") / 1e6,
            updated_at: (micros("timestampEpochMicros") / 1e3) as u64,
            duration,
            rate: playing["playbackRate"].as_f64().filter(|rate| *rate > 0.0).unwrap_or(1.0),
            can_toggle: is_enabled(2) || is_enabled(u64::from(is_playing)),
            can_next: is_enabled(4),
            can_previous: is_enabled(5),
            can_seek: duration > 0.0,
        };
        vec![media]
    }

    fn art(&mut self, playing: &Value) -> Option<String> {
        if !self.with_art {
            return None;
        }
        let data = playing["artworkData"].as_str()?;
        let content_type = playing["artworkMimeType"].as_str().unwrap_or("image/jpeg");
        if !content_type.starts_with("image/") || BASE64_STANDARD.decode(data).is_err() {
            return None;
        }
        let id = art_id(data.as_bytes());
        if self.last_art.as_ref() != Some(&id) {
            self.new_art.push((id.clone(), format!("data:{content_type};base64,{data}")));
            self.last_art = Some(id.clone());
        }
        Some(id)
    }

    fn app_name(&mut self, bundle: &str) -> String {
        if let Some(name) = self.app_names.get(bundle) {
            return name.clone();
        }
        // The id is an argument, so that it can't be run as a script.
        let name = Process::new("/usr/bin/osascript")
            .args(["-e", "on run argv", "-e", "name of application id (item 1 of argv)"])
            .args(["-e", "end run", bundle])
            .stdin(Stdio::null())
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| bundle.to_string());
        self.app_names.insert(bundle.to_string(), name.clone());
        name
    }
}

/// Apps don't get the `PATH` of the terminal, so look where Homebrew installs it.
fn find_media_control() -> Option<PathBuf> {
    ["/opt/homebrew/bin/media-control", "/usr/local/bin/media-control"]
        .into_iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
}

fn watch_media(
    program: &PathBuf,
    with_art: bool,
    events: Sender<Event>,
    now_playing: NowPlaying,
) -> Result<Child> {
    let mut command = Process::new(program);
    command.args(["stream", "--no-diff", "--micros", "--debounce=50"]);
    if !with_art {
        command.arg("--no-artwork");
    }
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).spawn()?;
    let stdout = child.stdout.take().ok_or("media-control has no output.")?;
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(mut message) = serde_json::from_str::<Value>(&line) else { continue };
            *now_playing.lock().unwrap() = message["payload"].take();
            if events.send(Event::Changed).is_err() {
                return;
            }
        }
        *now_playing.lock().unwrap() = Value::Null;
        let _ = events.send(Event::Changed);
    });
    Ok(child)
}

// The part of Core Audio that is needed for the outputs, from `AudioHardware.h`.
type ObjectId = u32;

#[repr(C)]
#[derive(Clone, Copy)]
struct Address {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectHasProperty(object: ObjectId, address: *const Address) -> u8;
    fn AudioObjectIsPropertySettable(
        object: ObjectId,
        address: *const Address,
        settable: *mut u8,
    ) -> i32;
    fn AudioObjectGetPropertyDataSize(
        object: ObjectId,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    fn AudioObjectGetPropertyData(
        object: ObjectId,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
    fn AudioObjectSetPropertyData(
        object: ObjectId,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: u32,
        data: *const c_void,
    ) -> i32;
}

const fn code(code: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*code)
}

const SYSTEM_OBJECT: ObjectId = 1;
const DEVICES: u32 = code(b"dev#");
const DEFAULT_OUTPUT: u32 = code(b"dOut");
const STREAMS: u32 = code(b"stm#");
const NAME: u32 = code(b"lnam");
const UID: u32 = code(b"uid ");
const MUTE: u32 = code(b"mute");
/// The volume that the slider in the menu bar controls.
const VOLUME: u32 = code(b"vmvc");

fn global_address(selector: u32) -> Address {
    Address { selector, scope: code(b"glob"), element: 0 }
}

fn output_address(selector: u32) -> Address {
    Address { selector, scope: code(b"outp"), element: 0 }
}

fn check(status: i32) -> Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(format!("Core Audio gave error {status}.").into())
    }
}

fn is_settable(object: ObjectId, address: Address) -> bool {
    let mut settable = 0;
    unsafe {
        AudioObjectHasProperty(object, &address) != 0
            && AudioObjectIsPropertySettable(object, &address, &mut settable) == 0
            && settable != 0
    }
}

/// `T` must be the type that Core Audio documents for the property.
fn get<T: Copy + Default>(object: ObjectId, address: Address) -> Result<T> {
    let mut value = T::default();
    let mut size = size_of::<T>() as u32;
    check(unsafe {
        AudioObjectGetPropertyData(object, &address, 0, null(), &mut size, (&raw mut value).cast())
    })?;
    Ok(value)
}

fn get_size(object: ObjectId, address: Address) -> Result<u32> {
    let mut size = 0;
    check(unsafe { AudioObjectGetPropertyDataSize(object, &address, 0, null(), &mut size) })?;
    Ok(size)
}

fn get_string(object: ObjectId, address: Address) -> Result<String> {
    let mut value: CFStringRef = null();
    let mut size = size_of::<CFStringRef>() as u32;
    check(unsafe {
        AudioObjectGetPropertyData(object, &address, 0, null(), &mut size, (&raw mut value).cast())
    })?;
    if value.is_null() {
        return Err("Core Audio gave no text.".into());
    }
    // The caller has to release it, which `CFString` does.
    Ok(unsafe { CFString::wrap_under_create_rule(value) }.to_string())
}

fn set<T: Copy>(object: ObjectId, address: Address, value: T) -> Result<()> {
    if !is_settable(object, address) {
        return Err("This output doesn't support that.".into());
    }
    check(unsafe {
        let size = size_of::<T>() as u32;
        AudioObjectSetPropertyData(object, &address, 0, null(), size, (&raw const value).cast())
    })
}

fn output_devices() -> Result<Vec<ObjectId>> {
    let address = global_address(DEVICES);
    let mut size = get_size(SYSTEM_OBJECT, address)?;
    let mut devices = vec![0; size as usize / size_of::<ObjectId>()];
    check(unsafe {
        let data = devices.as_mut_ptr().cast();
        AudioObjectGetPropertyData(SYSTEM_OBJECT, &address, 0, null(), &mut size, data)
    })?;
    // A device can have been removed since its size was read.
    devices.truncate(size as usize / size_of::<ObjectId>());
    // Microphones have no output streams.
    devices.retain(|&device| get_size(device, output_address(STREAMS)).is_ok_and(|size| size > 0));
    Ok(devices)
}

fn find_output(id: &str) -> Result<ObjectId> {
    output_devices()?
        .into_iter()
        .find(|&device| get_string(device, global_address(UID)).is_ok_and(|uid| uid == id))
        .ok_or_else(|| "That output is no longer available.".into())
}

fn outputs() -> Result<Vec<Output>> {
    let default = get::<ObjectId>(SYSTEM_OBJECT, global_address(DEFAULT_OUTPUT)).ok();
    let mut outputs = Vec::new();
    for device in output_devices()? {
        // The output may have been unplugged in the meantime.
        let Ok(id) = get_string(device, global_address(UID)) else { continue };
        let Ok(name) = get_string(device, global_address(NAME)) else { continue };
        let volume = output_address(VOLUME);
        let mute = output_address(MUTE);
        outputs.push(Output {
            id,
            name,
            // Monitors often have no volume that macOS can change.
            volume: is_settable(device, volume)
                .then(|| get::<f32>(device, volume).ok().map(to_percent))
                .flatten(),
            muted: is_settable(device, mute)
                .then(|| get::<u32>(device, mute).ok().map(|muted| muted != 0))
                .flatten(),
            is_default: Some(device) == default,
        });
    }
    Ok(outputs)
}
