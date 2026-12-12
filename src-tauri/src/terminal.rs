use crate::backend::Backend;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::{HashMap, VecDeque}, io::{Read, Write}, path::PathBuf,
    sync::{Arc, Condvar, Mutex, atomic::{AtomicBool, Ordering}}, thread, time::{Duration, Instant}};
use tauri::{Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(unix)]
use std::os::fd::{AsRawFd, BorrowedFd};

const MAX_SESSIONS: usize = 12;
const CHUNK_BYTES: usize = 8192;
const WINDOW_CHUNKS: u64 = 32;
const HISTORY_CHUNKS: usize = 128;
const READ_CHUNKS: usize = 4;
pub const WINDOW_PREFIX: &str = "terminal-";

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
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalBatch {
    cursor: u64,
    data: Vec<u8>,
    truncated: bool,
    interrupted: bool,
    detached: bool,
    exit_code: Option<u32>,
}

#[derive(Default)]
struct Flow {
    sent: u64,
    acknowledged: u64,
    history: VecDeque<Vec<u8>>,
    closed: bool,
    release: bool,
    window_open: bool,
    detached: bool,
    exit_code: Option<u32>,
    interrupted: bool,
}

impl Flow {
    fn push(&mut self, data: Vec<u8>) {
        self.sent += 1;
        self.history.push_back(data);
        if self.history.len() > HISTORY_CHUNKS { self.history.pop_front(); }
    }

    fn read(&self, cursor: u64) -> TerminalBatch {
        let oldest = self.sent - self.history.len() as u64;
        let truncated = cursor < oldest;
        let start = cursor.clamp(oldest, self.sent);
        let chunks: Vec<_> = self.history.iter().skip((start - oldest) as usize).take(READ_CHUNKS).collect();
        let cursor = start + chunks.len() as u64;
        TerminalBatch {
            cursor, data: chunks.into_iter().flatten().copied().collect(),
            truncated, interrupted: cursor == self.sent && self.interrupted, detached: self.detached,
            exit_code: if cursor == self.sent { self.exit_code } else { None },
        }
    }
}

struct Session {
    child: Mutex<Box<dyn Child + Send + Sync>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    flow: (Mutex<Flow>, Condvar),
    directory: PathBuf,
    pid: Option<u32>,
    info: SessionInfo,
}
impl Session {
    fn read(&self, cursor: u64, detached: bool, known_detached: bool) -> TerminalBatch {
        let mut flow = self.flow.0.lock().unwrap();
        if detached && flow.window_open && !flow.detached {
            flow.detached = true;
            self.flow.1.notify_all();
        }
        if detached == flow.detached && cursor > flow.acknowledged && cursor <= flow.sent {
            flow.acknowledged = cursor;
            self.flow.1.notify_all();
        }
        let (flow, _) = self.flow.1.wait_timeout_while(flow, Duration::from_millis(450), |flow|
            cursor == flow.sent && flow.exit_code.is_none() && known_detached == flow.detached && !flow.release
        ).unwrap();
        flow.read(cursor)
    }

    fn check_input_owner(&self, detached: bool) -> Result<(), String> {
        let flow = self.flow.0.lock().unwrap();
        if detached != flow.detached { return Err("La sessione è aperta nell’altra finestra.".into()); }
        if flow.closed { return Err("Sessione terminata.".into()); }
        Ok(())
    }

    fn terminate_processes(&self) {
        if let Some(pid) = self.pid {
            #[cfg(unix)]
            {
                let foreground = self.master.lock().ok()
                    .and_then(|master| master.as_ref()?.process_group_leader());
                unsafe {
                    if let Some(group) = foreground.filter(|group| *group != pid as i32) {
                        libc::kill(-group, libc::SIGKILL);
                    }
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                if matches!(self.child.lock().unwrap().try_wait(), Ok(Some(_))) { return; }
                let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
                let _ = std::process::Command::new(PathBuf::from(system).join("System32/taskkill.exe"))
                    .args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x08000000).output();
            }
        }
        if let Ok(mut child) = self.child.lock() { let _ = child.kill(); }
    }
    fn stop(&self) {
        let mut flow = self.flow.0.lock().unwrap();
        if flow.closed { return; }
        flow.closed = true;
        self.flow.1.notify_all();
        drop(flow);
        self.terminate_processes();
        self.close_pty();
    }
    fn close_pty(&self) {
        let master = self.master.lock().ok().and_then(|mut master| master.take());
        drop(master);
    }
}

#[derive(Clone, Default)]
pub struct Sessions {
    sessions: Arc<Mutex<HashMap<String, Arc<Session>>>>,
    shutting_down: Arc<AtomicBool>,
    startup: Arc<Mutex<()>>,
}
impl Sessions {
    pub fn count(&self) -> usize {
        self.sessions.lock().unwrap().values().filter(|session| session.flow.0.lock().unwrap().exit_code.is_none()).count()
    }
    pub fn return_to_dock(&self, id: &str) -> bool {
        if let Ok(session) = self.get(id) {
            let mut flow = session.flow.0.lock().unwrap();
            let restore_focus = flow.detached && !flow.release && !self.shutting_down();
            flow.window_open = false;
            flow.detached = false;
            session.flow.1.notify_all();
            return restore_focus;
        }
        false
    }
    fn release(&self, id: &str) -> Option<Arc<Session>> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get(id)?.clone();
        let mut flow = session.flow.0.lock().unwrap();
        flow.release = true;
        session.flow.1.notify_all();
        if flow.exit_code.is_some() { sessions.remove(id); return None; }
        drop(flow);
        Some(session)
    }
    pub fn shutting_down(&self) -> bool { self.shutting_down.load(Ordering::SeqCst) }
    pub fn stop_all(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let sessions: Vec<_> = self.sessions.lock().map(|sessions| sessions.values().cloned().collect()).unwrap_or_default();
        for session in &sessions { session.stop(); }
        // Exit handlers must finish cleanup before the OS tears down worker threads.
        let until = Instant::now() + Duration::from_secs(3);
        while self.count() > 0 && Instant::now() < until { thread::sleep(Duration::from_millis(20)); }
    }
    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        self.sessions.lock().map_err(|_| "Sessioni non disponibili.")?.get(id).cloned().ok_or("Sessione terminata.".into())
    }
    fn start<F>(&self, prepare: F, cols: u16, rows: u16) -> Result<SessionInfo, String>
    where F: FnOnce() -> Result<Prepared, String> {
        let _startup = self.startup.lock().map_err(|_| "Sessioni non disponibili.")?;
        if self.shutting_down() { return Err("KubeContext si sta chiudendo.".into()); }
        if self.sessions.lock().map_err(|_| "Sessioni non disponibili.")?.len() >= MAX_SESSIONS {
            return Err("Massimo 12 sessioni aperte. Chiudi una scheda e riprova.".into());
        }
        let prepared = prepare()?;
        let mut sessions = self.sessions.lock().unwrap();
        if self.shutting_down() {
            drop(sessions);
            let _ = std::fs::remove_dir_all(&prepared.directory);
            return Err("KubeContext si sta chiudendo.".into());
        }
        let info = SessionInfo { id: uuid::Uuid::new_v4().to_string(), label: prepared.label.clone(),
            namespace: prepared.namespace.clone(), kind: prepared.kind.clone(), read_only: prepared.read_only, command: prepared.command.clone() };
        let opened = (|| {
            let pair = native_pty_system().openpty(size(cols, rows)).map_err(|error| error.to_string())?;
            #[cfg(unix)]
            let reader = {
                let fd = pair.master.as_raw_fd().ok_or("PTY non disponibile.")?;
                // The master owns the descriptor until we have duplicated it.
                let owned = unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned().map_err(|error| error.to_string())?;
                std::fs::File::from(owned)
            };
            #[cfg(not(unix))]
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
                flow: (Mutex::new(Flow::default()), Condvar::new()), directory: prepared.directory.clone(), pid, info: info.clone() }), reader))
        })();
        let (session, mut reader) = match opened {
            Ok(pair) => pair,
            Err(error) => { let _ = std::fs::remove_dir_all(&prepared.directory); return Err(error); }
        };
        sessions.insert(info.id.clone(), session.clone());
        drop(sessions);
        let output_session = session.clone();
        let output = thread::spawn(move || {
            let mut bytes = [0u8; CHUNK_BYTES];
            loop {
                let mut flow = output_session.flow.0.lock().unwrap();
                while !flow.closed && flow.sent - flow.acknowledged >= WINDOW_CHUNKS {
                    flow = output_session.flow.1.wait(flow).unwrap();
                }
                // macOS may wait for queued output when the child closes the slave PTY.
                // Keep draining during a stop and cancel polling once cleanup is complete.
                #[cfg(unix)]
                if flow.exit_code.is_some() { break; }
                drop(flow);
                #[cfg(unix)]
                {
                    let mut descriptor = libc::pollfd { fd: reader.as_raw_fd(), events: libc::POLLIN, revents: 0 };
                    let ready = unsafe { libc::poll(&mut descriptor, 1, 150) };
                    if ready == 0 { continue; }
                    if ready < 0 {
                        if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted { continue; }
                        break;
                    }
                }
                match reader.read(&mut bytes) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        let mut flow = output_session.flow.0.lock().unwrap();
                        if !flow.closed {
                            flow.push(bytes[..count].to_vec());
                            output_session.flow.1.notify_all();
                        }
                    }
                }
            }
        });
        let registry = self.clone();
        let finished_id = info.id.clone();
        thread::spawn(move || {
            let code = loop {
                let status = session.child.lock().unwrap().try_wait();
                match status {
                    Ok(Some(status)) => break status.exit_code(),
                    Err(_) => break 1,
                    _ => thread::sleep(Duration::from_millis(100)),
                }
            };
            session.terminate_processes();
            #[cfg(windows)]
            {
                let closing = session.clone();
                thread::spawn(move || closing.close_pty());
            }
            // Give the reader time to drain final output, but never wait forever for a hidden/reloaded UI.
            let until = Instant::now() + Duration::from_secs(2);
            while !output.is_finished() && Instant::now() < until { thread::sleep(Duration::from_millis(20)); }
            let interrupted = !output.is_finished() && !session.flow.0.lock().unwrap().closed;
            session.stop();
            if output.is_finished() { let _ = output.join(); }
            let _ = std::fs::remove_dir_all(&session.directory);
            let mut sessions = registry.sessions.lock().unwrap();
            let mut flow = session.flow.0.lock().unwrap();
            flow.interrupted = interrupted;
            flow.exit_code = Some(code);
            if flow.release { sessions.remove(&finished_id); }
            session.flow.1.notify_all();
        });
        Ok(info)
    }
}
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols: cols.clamp(2, 500), rows: rows.clamp(2, 200), pixel_width: 0, pixel_height: 0 }
}
fn view(window: &WebviewWindow, id: &str) -> Result<bool, String> {
    if window.label() == "main" { return Ok(false); }
    if window.label().strip_prefix(WINDOW_PREFIX) == Some(id) { return Ok(true); }
    Err("Richiesta non autorizzata.".into())
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("Richiesta non autorizzata.".into()) }
}

#[tauri::command]
pub async fn terminal_start(window: WebviewWindow, backend: State<'_, Backend>, sessions: State<'_, Sessions>, request: Value,
    cols: u16, rows: u16) -> Result<SessionInfo, String> {
    main_only(&window)?;
    let backend = backend.inner().clone();
    let sessions = sessions.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sessions.start(|| {
        serde_json::from_value(backend.call("prepare-session", vec![request])?)
            .map_err(|_| "Preparazione della sessione non valida.".to_string())
    }, cols, rows)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn terminal_read(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, cursor: u64, known_detached: bool) -> Result<TerminalBatch, String> {
    let detached = view(&window, &id)?;
    let session = sessions.get(&id)?;
    tauri::async_runtime::spawn_blocking(move || Ok(session.read(cursor, detached, known_detached)))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn terminal_info(window: WebviewWindow, sessions: State<'_, Sessions>, id: String) -> Result<SessionInfo, String> {
    view(&window, &id)?;
    Ok(sessions.get(&id)?.info.clone())
}

#[tauri::command]
pub async fn terminal_detach(window: WebviewWindow, sessions: State<'_, Sessions>, id: String) -> Result<(), String> {
    main_only(&window)?;
    let session = sessions.get(&id)?;
    let app = window.app_handle();
    let label = format!("{WINDOW_PREFIX}{id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|error| error.to_string());
    }
    let title = format!("KubeContext — {}", session.info.label);
    {
        let mut flow = session.flow.0.lock().unwrap();
        if flow.release { return Err("Sessione chiusa.".into()); }
        if flow.window_open { return Ok(()); }
        flow.window_open = true;
    }
    match WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title).inner_size(1080., 720.).min_inner_size(500., 320.).build() {
        Ok(detached) => {
            let released = session.flow.0.lock().unwrap().release;
            if released { let _ = detached.close(); }
            Ok(())
        }
        Err(error) => {
            sessions.return_to_dock(&id);
            Err(error.to_string())
        }
    }
}

#[tauri::command]
pub fn terminal_reattach(window: WebviewWindow, id: String) -> Result<(), String> {
    if !view(&window, &id)? { return Err("Richiesta non autorizzata.".into()); }
    window.close().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn terminal_write(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, data: Vec<u8>) -> Result<(), String> {
    let detached = view(&window, &id)?;
    if data.len() > 65536 { return Err("Input troppo lungo.".into()); }
    let session = sessions.get(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        session.check_input_owner(detached)?;
        let mut writer = session.writer.lock().map_err(|_| "Sessione non disponibile.".to_string())?;
        writer.write_all(&data).and_then(|_| writer.flush()).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn terminal_resize(window: WebviewWindow, sessions: State<'_, Sessions>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let detached = view(&window, &id)?;
    let session = sessions.get(&id)?;
    session.check_input_owner(detached)?;
    if let Some(master) = session.master.lock().map_err(|_| "Sessione non disponibile.")?.as_ref() {
        master.resize(size(cols, rows)).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_stop(window: WebviewWindow, sessions: State<'_, Sessions>, id: String) -> Result<(), String> {
    view(&window, &id)?;
    if let Ok(session) = sessions.get(&id) {
        tauri::async_runtime::spawn_blocking(move || session.stop()).await.map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_release(window: WebviewWindow, sessions: State<'_, Sessions>, id: String) -> Result<(), String> {
    main_only(&window)?;
    let session = sessions.release(&id);
    if let Some(detached) = window.app_handle().get_webview_window(&format!("{WINDOW_PREFIX}{id}")) {
        let _ = detached.close();
    }
    if let Some(session) = session {
        tauri::async_runtime::spawn_blocking(move || session.stop()).await.map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
    // Act as the VT host in tests, where no xterm view is connected.
    struct TestTerminal<'a> {
        session: &'a Session,
        bytes: Vec<u8>,
        cursor: u64,
    }

    impl<'a> TestTerminal<'a> {
        fn new(session: &'a Session) -> Self {
            let mut terminal = Self { session, bytes: Vec::new(), cursor: 0 };
            if cfg!(windows) {
                terminal.wait_for(b"\x1b[6n", false);
            }
            terminal
        }

        fn read(&mut self, detached: bool) -> Option<u32> {
            let batch = self.session.read(self.cursor, detached, detached);
            let previous_len = self.bytes.len();
            self.bytes.extend(batch.data);
            self.cursor = batch.cursor;
            if batch.exit_code.is_none() {
                let replies: &[(&[u8], &[u8])] = &[
                    (b"\x1b[6n", b"\x1b[1;1R"),
                    (b"\x1b[c", b"\x1b[?1;2c"),
                ];
                for (request, reply) in replies {
                    // A request can start at the end of one PTY chunk and finish in the next.
                    let start = previous_len.saturating_sub(request.len() - 1);
                    if self.bytes[start..].windows(request.len()).any(|window| window == *request) {
                        self.session.writer.lock().unwrap().write_all(reply).unwrap();
                    }
                }
            }
            batch.exit_code
        }

        fn wait_for(&mut self, marker: &[u8], detached: bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !self.bytes.windows(marker.len()).any(|window| window == marker) {
                assert!(Instant::now() < deadline, "PTY did not emit {marker:?}. Output: {:?}", String::from_utf8_lossy(&self.bytes));
                assert!(self.read(detached).is_none(), "PTY exited while waiting for {marker:?}");
            }
        }

        fn drain(mut self) -> (String, u32) {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                assert!(Instant::now() < deadline, "PTY output timed out. Output: {:?}", String::from_utf8_lossy(&self.bytes));
                if let Some(code) = self.read(false) {
                    return (String::from_utf8_lossy(&self.bytes).into_owned(), code);
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn terminal_client_replies_to_split_vt_query() {
        let registry = Sessions::default();
        let script = r#"
            stty -echo -icanon min 1 time 0 || exit 1
            printf '\033['
            dd bs=1 count=1 of=/dev/null 2>/dev/null
            printf '6n'
            cursor=$(dd bs=1 count=6 2>/dev/null)
            [ "$cursor" = "$(printf '\033[1;1R')" ] || exit 2
            printf '\033[c'
            attributes=$(dd bs=1 count=7 2>/dev/null)
            [ "$attributes" = "$(printf '\033[?1;2c')" ] || exit 3
            printf 'KCM_HOST_READY\n'
        "#;
        let info = registry.start(|| Ok(prepared(script)), 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        let mut terminal = TestTerminal::new(&session);
        terminal.wait_for(b"\x1b[", false);
        session.writer.lock().unwrap().write_all(b"x").unwrap();
        let (output, code) = terminal.drain();
        assert_eq!(code, 0, "{output:?}");
        assert!(output.contains("KCM_HOST_READY"));
    }

    #[test]
    fn pty_streams_input_output_resizes_and_cleans_up_after_exit() {
        let registry = Sessions::default();
        let prepared = prepared(if cfg!(windows) {
            "Write-Output $env:KCM_TEST_LABEL; $value = Read-Host KCM_READY; Write-Output ('GOT:' + $value); exit 17"
        } else { "printf '%s\\nKCM_READY\\n' \"$KCM_TEST_LABEL\"; read -r value; printf 'GOT:%s\\n' \"$value\"; exit 17" });
        let directory = prepared.directory.clone();
        let info = registry.start(|| Ok(prepared), 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        let mut terminal = TestTerminal::new(&session);
        session.master.lock().unwrap().as_ref().unwrap().resize(size(100, 30)).unwrap();
        terminal.wait_for(b"KCM_READY", false);
        session.writer.lock().unwrap().write_all(b"hello\r").unwrap();
        let (output, code) = terminal.drain();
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
        let info = registry.start(|| Ok(prepared), 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        let _terminal = TestTerminal::new(&session);
        {
            let flow = session.flow.0.lock().unwrap();
            let (flow, _) = session.flow.1.wait_timeout_while(flow, Duration::from_secs(10), |flow|
                flow.sent - flow.acknowledged < WINDOW_CHUNKS && flow.exit_code.is_none()
            ).unwrap();
            assert_eq!(flow.sent - flow.acknowledged, WINDOW_CHUNKS, "the reader must reach the backpressure limit");
        }
        registry.stop_all();
        assert_eq!(registry.count(), 0, "the stopped process must release its session");
        assert!(!directory.exists(), "the stopped session must remove its credentials");
        assert!(registry.shutting_down());
    }
    #[test]
    fn failed_spawn_removes_temporary_credentials() {
        let registry = Sessions::default();
        let mut prepared = prepared("exit 0");
        prepared.executable = "/does/not/exist/kcm-shell".into();
        let directory = prepared.directory.clone();
        assert!(registry.start(|| Ok(prepared), 80, 24).is_err());
        assert_eq!(registry.count(), 0); assert!(!directory.exists());
    }

    #[test]
    fn existing_session_is_available_during_preparation() {
        let registry = Sessions::default();
        let first = prepared(if cfg!(windows) { "Read-Host" } else { "read -r value" });
        let info = registry.start(|| Ok(first), 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        let _terminal = TestTerminal::new(&session);
        let (ready, preparing) = std::sync::mpsc::channel();
        let (resume, paused) = std::sync::mpsc::channel();
        let starting = registry.clone();
        let pending = thread::spawn(move || {
            starting.start(|| {
                ready.send(()).unwrap();
                paused.recv_timeout(Duration::from_secs(3)).unwrap();
                Err("Preparazione annullata.".into())
            }, 80, 24)
        });
        preparing.recv_timeout(Duration::from_secs(3)).unwrap();
        let existing = registry.sessions.try_lock().unwrap();
        assert!(existing.contains_key(&info.id));
        drop(existing);
        resume.send(()).unwrap();
        assert!(pending.join().unwrap().is_err());
        registry.stop_all();
    }

    #[test]
    fn detached_view_takes_control_and_dock_resumes_the_same_pty() {
        let registry = Sessions::default();
        let prepared = prepared(if cfg!(windows) { "$one = Read-Host KCM_FIRST; $two = Read-Host KCM_SECOND; Write-Output ('RESULT:' + $one + ':' + $two)" }
            else { "printf 'KCM_FIRST\\n'; read -r one; printf 'KCM_SECOND\\n'; read -r two; printf 'RESULT:%s:%s\\n' \"$one\" \"$two\"" });
        let info = registry.start(|| Ok(prepared), 80, 24).unwrap();
        let session = registry.get(&info.id).unwrap();
        let mut terminal = TestTerminal::new(&session);
        terminal.wait_for(b"KCM_FIRST", false);
        session.check_input_owner(false).unwrap();
        session.flow.0.lock().unwrap().window_open = true;
        assert!(session.read(0, true, false).detached);
        assert!(session.check_input_owner(false).is_err());
        session.check_input_owner(true).unwrap();
        session.writer.lock().unwrap().write_all(b"detached\r").unwrap();
        terminal.wait_for(b"KCM_SECOND", true);
        registry.return_to_dock(&info.id);
        assert!(!session.read(0, true, true).detached, "a stale detached read must not reclaim control");
        session.check_input_owner(false).unwrap();
        session.writer.lock().unwrap().write_all(b"docked\r").unwrap();
        let (output, code) = terminal.drain();
        assert!(output.contains("RESULT:detached:docked"), "{output}");
        assert_eq!(code, 0);
        assert!(registry.release(&info.id).is_none());
        assert!(registry.get(&info.id).is_err());
    }

    #[test]
    fn a_new_view_can_replay_bounded_output_without_consuming_the_dock_cursor() {
        let mut flow = Flow::default();
        for n in 0..HISTORY_CHUNKS + 8 { flow.push(vec![n as u8]); }
        let batch = flow.read(0);
        assert!(batch.truncated);
        assert_eq!(batch.cursor, 8 + READ_CHUNKS as u64);
        assert_eq!(batch.data, [8, 9, 10, 11]);
        assert_eq!(flow.read(batch.cursor).data, [12, 13, 14, 15]);
        assert_eq!(flow.read(8).data, batch.data);
    }
}
