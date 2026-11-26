use crate::backend::Backend;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, io::{Read, Write}, path::PathBuf,
    sync::{Arc, Condvar, Mutex, atomic::{AtomicBool, Ordering}}, thread, time::{Duration, Instant}};
use tauri::{ipc::Channel, State, WebviewWindow};

const MAX_SESSIONS: usize = 12;
const WINDOW_CHUNKS: u64 = 32; // At most 256 KiB awaiting renderer acknowledgement.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Prepared {
    directory: PathBuf, executable: String, args: Vec<String>, env: HashMap<String, String>,
    cwd: String, label: String, namespace: String, kind: String, read_only: bool, command: String,
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    id: String, label: String, namespace: String, kind: String, read_only: bool, command: String,
}
#[derive(Serialize, Clone)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum TerminalEvent {
    Data { sequence: u64, data: Vec<u8> },
    Exit { code: u32 },
    Error { message: String },
}
#[derive(Default)]
struct Flow { sent: u64, acknowledged: u64, closed: bool }
struct Session {
    child: Mutex<Box<dyn Child + Send + Sync>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    flow: (Mutex<Flow>, Condvar),
    directory: PathBuf,
    pid: Option<u32>,
}
impl Session {
    fn kill_tree(&self) {
        if let Some(pid) = self.pid {
            #[cfg(unix)]
            unsafe { libc::kill(-(pid as i32), libc::SIGKILL); }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
                let _ = std::process::Command::new(PathBuf::from(system).join("System32/taskkill.exe"))
                    .args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x08000000).status();
            }
        }
        if let Ok(mut child) = self.child.lock() { let _ = child.kill(); }
    }
    fn stop(&self) {
        if let Ok(mut flow) = self.flow.0.lock() { flow.closed = true; self.flow.1.notify_all(); }
        self.kill_tree();
        self.close_pty();
    }
    fn close_pty(&self) {
        if let Ok(mut master) = self.master.lock() { master.take(); }
    }
}

#[derive(Clone, Default)]
pub struct Sessions(Arc<Mutex<HashMap<String, Arc<Session>>>>, Arc<AtomicBool>);
impl Sessions {
    pub fn count(&self) -> usize { self.0.lock().map(|sessions| sessions.len()).unwrap_or(0) }
    pub fn shutting_down(&self) -> bool { self.1.load(Ordering::SeqCst) }
    pub fn stop_all(&self) {
        self.1.store(true, Ordering::SeqCst);
        let sessions: Vec<_> = self.0.lock().map(|sessions| sessions.values().cloned().collect()).unwrap_or_default();
        for session in &sessions { session.stop(); }
        // Exit handlers must finish cleanup before the OS tears down worker threads.
        let until = Instant::now() + Duration::from_secs(3);
        while self.count() > 0 && Instant::now() < until { thread::sleep(Duration::from_millis(20)); }
    }
    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        self.0.lock().map_err(|_| "Sessioni non disponibili.")?.get(id).cloned().ok_or("Sessione terminata.".into())
    }
    fn start<F>(&self, prepare: F, events: Channel<TerminalEvent>, cols: u16, rows: u16) -> Result<SessionInfo, String>
    where F: FnOnce() -> Result<Prepared, String> {
        let mut sessions = self.0.lock().map_err(|_| "Sessioni non disponibili.")?;
        if self.shutting_down() { return Err("KubeContext si sta chiudendo.".into()); }
        if sessions.len() >= MAX_SESSIONS { return Err("Massimo 12 sessioni aperte. Chiudi una scheda e riprova.".into()); }
        let prepared = prepare()?;
        let opened = (|| {
            let pair = native_pty_system().openpty(size(cols, rows)).map_err(|error| error.to_string())?;
            let reader = pair.master.try_clone_reader().map_err(|error| error.to_string())?;
            let writer = pair.master.take_writer().map_err(|error| error.to_string())?;
            let mut command = CommandBuilder::new(&prepared.executable);
            command.args(&prepared.args);
            command.env_clear();
            for (key, value) in &prepared.env { command.env(key, value); }
            command.cwd(&prepared.cwd);
            let child = pair.slave.spawn_command(command).map_err(|error| error.to_string())?;
            drop(pair.slave);
            let pid = child.process_id();
            Ok::<_, String>((Arc::new(Session { child: Mutex::new(child), master: Mutex::new(Some(pair.master)), writer: Mutex::new(writer),
                flow: (Mutex::new(Flow::default()), Condvar::new()), directory: prepared.directory.clone(), pid }), reader))
        })();
        let (session, mut reader) = match opened {
            Ok(pair) => pair,
            Err(error) => { let _ = std::fs::remove_dir_all(&prepared.directory); return Err(error); }
        };
        let id = uuid::Uuid::new_v4().to_string();
        sessions.insert(id.clone(), session.clone());
        drop(sessions);
        let output_session = session.clone();
        let output_events = events.clone();
        let output = thread::spawn(move || {
            let mut bytes = [0u8; 8192];
            loop {
                let mut flow = output_session.flow.0.lock().unwrap();
                while !flow.closed && flow.sent - flow.acknowledged >= WINDOW_CHUNKS {
                    flow = output_session.flow.1.wait(flow).unwrap();
                }
                let closed = flow.closed;
                drop(flow);
                match reader.read(&mut bytes) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        // ConPTY's synchronous close needs its output pipe drained even after cancellation.
                        if closed { continue; }
                        let sequence = { let mut flow = output_session.flow.0.lock().unwrap(); flow.sent += 1; flow.sent };
                        if output_events.send(TerminalEvent::Data { sequence, data: bytes[..count].to_vec() }).is_err() {
                            output_session.stop(); break;
                        }
                    }
                }
            }
        });
        let registry = self.clone();
        let finished_id = id.clone();
        thread::spawn(move || {
            let code = loop {
                let status = session.child.lock().unwrap().try_wait();
                match status {
                    Ok(Some(status)) => break status.exit_code(),
                    Err(error) => { let _ = events.send(TerminalEvent::Error { message: error.to_string() }); break 1; }
                    _ => thread::sleep(Duration::from_millis(100)),
                }
            };
            // End descendants even if a shell left background commands running.
            session.kill_tree();
            #[cfg(windows)]
            {
                let closing = session.clone();
                thread::spawn(move || closing.close_pty());
            }
            // Give the reader time to drain final output, but never wait forever for a hidden/reloaded UI.
            let until = Instant::now() + Duration::from_secs(2);
            while !output.is_finished() && Instant::now() < until { thread::sleep(Duration::from_millis(20)); }
            if !output.is_finished() {
                let _ = events.send(TerminalEvent::Error { message: "Output finale interrotto: il terminale non risponde. Riduci la quantità di dati richiesta.".into() });
            }
            session.stop();
            let _ = output.join();
            let _ = std::fs::remove_dir_all(&session.directory);
            registry.0.lock().unwrap().remove(&finished_id);
            let _ = events.send(TerminalEvent::Exit { code });
        });
        Ok(SessionInfo { id, label: prepared.label, namespace: prepared.namespace, kind: prepared.kind,
            read_only: prepared.read_only, command: prepared.command })
    }
}
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols: cols.clamp(2, 500), rows: rows.clamp(2, 200), pixel_width: 0, pixel_height: 0 }
}
fn authorize(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("Richiesta non autorizzata.".into()) }
}
#[tauri::command]
pub async fn terminal_start(window: WebviewWindow, backend: State<'_, Backend>, sessions: State<'_, Sessions>, request: Value,
    events: Channel<TerminalEvent>, cols: u16, rows: u16) -> Result<SessionInfo, String> {
    authorize(&window)?;
    let backend = backend.inner().clone(); let sessions = sessions.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sessions.start(|| {
        serde_json::from_value(backend.call("prepare-session", vec![request])?)
            .map_err(|_| "Preparazione della sessione non valida.".to_string())
    }, events, cols, rows)).await.map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn terminal_write(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, data: String) -> Result<(), String> {
    authorize(&window)?;
    if data.len() > 65536 { return Err("Input troppo lungo.".into()); }
    let session = sessions.get(&id)?;
    tauri::async_runtime::spawn_blocking(move || session.writer.lock().map_err(|_| "Sessione non disponibile.".to_string())?
        .write_all(data.as_bytes()).map_err(|error| error.to_string())).await.map_err(|error| error.to_string())?
}
#[tauri::command]
pub fn terminal_resize(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    authorize(&window)?;
    if let Some(master) = sessions.get(&id)?.master.lock().map_err(|_| "Sessione non disponibile.")?.as_ref() {
        master.resize(size(cols, rows)).map_err(|error| error.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub fn terminal_ack(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, sequence: u64) -> Result<(), String> {
    authorize(&window)?;
    let session = sessions.get(&id)?;
    let mut flow = session.flow.0.lock().map_err(|_| "Sessione non disponibile.")?;
    if sequence > flow.acknowledged && sequence <= flow.sent { flow.acknowledged = sequence; session.flow.1.notify_all(); }
    Ok(())
}
#[tauri::command]
pub async fn terminal_stop(window: WebviewWindow, sessions: State<'_, Sessions>, id: String) -> Result<(), String> {
    authorize(&window)?;
    if let Ok(session) = sessions.get(&id) {
        tauri::async_runtime::spawn_blocking(move || session.stop()).await.map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tauri::ipc::InvokeResponseBody;

    fn prepared(script: &str) -> Prepared {
        let directory = std::env::temp_dir().join(format!("kcm-pty-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("config"), "fixture credentials").unwrap();
        let (executable, args) = if cfg!(windows) {
            (format!("{}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", std::env::var("SystemRoot").unwrap()),
                vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(), script.into()])
        } else { ("/bin/sh".into(), vec!["-c".into(), script.into()]) };
        let mut env: HashMap<String, String> = std::env::vars().collect();
        env.insert("KCM_TEST_LABEL".into(), "Acme/prod".into());
        env.insert("TERM".into(), "xterm-256color".into());
        Prepared { cwd: directory.to_string_lossy().into_owned(), directory, executable, args, env,
            label: "Acme/prod".into(), namespace: "payments".into(), kind: "shell".into(), read_only: false, command: "fixture shell".into() }
    }
    fn channel() -> (Channel<TerminalEvent>, mpsc::Receiver<Value>) {
        let (sender, receiver) = mpsc::channel();
        (Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body { let _ = sender.send(serde_json::from_str(&json).unwrap()); }
            Ok(())
        }), receiver)
    }
    fn drain(registry: &Sessions, id: &str, receiver: &mpsc::Receiver<Value>) -> (String, u64) {
        let mut output = String::new();
        loop {
            let event = receiver.recv_timeout(Duration::from_secs(15)).expect("PTY event timed out");
            match event["event"].as_str().unwrap() {
                "data" => {
                    let bytes: Vec<u8> = serde_json::from_value(event["data"].clone()).unwrap();
                    output.push_str(&String::from_utf8_lossy(&bytes));
                    if let Ok(session) = registry.get(id) {
                        let mut flow = session.flow.0.lock().unwrap();
                        flow.acknowledged = event["sequence"].as_u64().unwrap(); session.flow.1.notify_all();
                    }
                }
                "exit" => return (output, event["code"].as_u64().unwrap()),
                _ => panic!("PTY error: {event}"),
            }
        }
    }
    #[test]
    fn pty_streams_input_output_resizes_and_cleans_up_after_exit() {
        let registry = Sessions::default();
        let prepared = prepared(if cfg!(windows) {
            "Write-Output $env:KCM_TEST_LABEL; $value = Read-Host; Write-Output ('GOT:' + $value); exit 17"
        } else { "printf '%s\\n' \"$KCM_TEST_LABEL\"; read -r value; printf 'GOT:%s\\n' \"$value\"; exit 17" });
        let directory = prepared.directory.clone();
        let (events, receiver) = channel();
        let info = registry.start(|| Ok(prepared), events, 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        session.master.lock().unwrap().as_ref().unwrap().resize(size(100, 30)).unwrap();
        session.writer.lock().unwrap().write_all(b"hello\r").unwrap();
        let (output, code) = drain(&registry, &info.id, &receiver);
        assert!(output.contains("Acme/prod"), "{output}");
        assert!(output.contains("GOT:hello"), "{output}");
        assert_eq!(code, 17); assert_eq!(registry.count(), 0); assert!(!directory.exists());
    }
    #[test]
    fn stopping_a_blocked_producer_terminates_and_removes_credentials() {
        let registry = Sessions::default();
        let prepared = prepared(if cfg!(windows) { "while ($true) { Write-Output ('x' * 4096) }" }
            else { "while :; do printf '%04096d\\n' 1; done" });
        let directory = prepared.directory.clone();
        let (events, _receiver) = channel();
        let info = registry.start(|| Ok(prepared), events, 80, 24).unwrap();
        thread::sleep(Duration::from_millis(200));
        let session = registry.get(&info.id).unwrap();
        assert!(session.flow.0.lock().unwrap().sent <= WINDOW_CHUNKS);
        registry.stop_all();
        assert_eq!(registry.count(), 0); assert!(!directory.exists());
        assert!(registry.shutting_down());
    }
    #[test]
    fn failed_spawn_removes_temporary_credentials() {
        let registry = Sessions::default();
        let mut prepared = prepared("exit 0");
        prepared.executable = "/does/not/exist/kcm-shell".into();
        let directory = prepared.directory.clone();
        let (events, _) = channel();
        assert!(registry.start(|| Ok(prepared), events, 80, 24).is_err());
        assert_eq!(registry.count(), 0); assert!(!directory.exists());
    }
}
