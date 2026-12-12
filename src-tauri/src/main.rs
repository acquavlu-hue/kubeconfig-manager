#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod tray;
mod terminal;

use backend::Backend;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State, WebviewWindow, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use terminal::Sessions;

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn selected_path(selection: Option<FilePath>) -> Result<Option<String>, String> {
    selection.map(|file| {
        file.into_path().map_err(|error| error.to_string())?
            .into_os_string().into_string().map_err(|_| "Il percorso contiene caratteri non supportati.".into())
    }).transpose()
}

fn dialog(window: &WebviewWindow, title: &str) -> FileDialogBuilder<tauri::Wry> {
    window.dialog().file().set_title(title).set_parent(window)
}

fn request(window: &WebviewWindow, backend: &Backend, operation: &str, args: Vec<Value>) -> Result<Value, String> {
    match operation {
        "pick-folder" => {
            let path = selected_path(dialog(window, "Collega la cartella kubeconfig del cliente").blocking_pick_folder())?;
            Ok(json!(path))
        }
        "choose-config" => {
            let path = selected_path(dialog(window, "Scegli il kubeconfig da gestire").blocking_pick_file())?;
            match path {
                Some(path) => backend.call(operation, vec![json!(path)]),
                None => Ok(Value::Null),
            }
        }
        "import-file" => {
            let prefix = args.first().and_then(Value::as_str).filter(|value| value.len() <= 80)
                .ok_or("Prefisso non valido.")?;
            let path = selected_path(dialog(window, "Importa kubeconfig").blocking_pick_file())?;
            match path {
                Some(path) => backend.call(operation, vec![json!(path), json!(prefix)]),
                None => Ok(Value::Null),
            }
        }
        "reveal" | "reveal-folder" => {
            let path = backend.call(operation, args)?;
            let path = path.as_str().ok_or("Percorso non disponibile.")?;
            let opener = window.opener();
            if operation == "reveal" {
                opener.reveal_item_in_dir(path).map_err(|error| error.to_string())?;
            } else {
                opener.open_path(path, None::<&str>).map_err(|error| error.to_string())?;
            }
            Ok(Value::Null)
        }
        "copy-text" => {
            let text = args.first().and_then(Value::as_str).filter(|value| value.len() <= 100_000)
                .ok_or("Testo non valido.")?;
            window.clipboard().write_text(text).map_err(|error| error.to_string())?;
            Ok(Value::Null)
        }
        _ => backend.call(operation, args),
    }
}

#[tauri::command]
async fn desktop_request(window: WebviewWindow, backend: State<'_, Backend>, operation: String, args: Vec<Value>) -> Result<Value, String> {
    let terminal_window = window.label().starts_with(terminal::WINDOW_PREFIX);
    if window.label() != "main" && !(terminal_window && matches!(operation.as_str(), "get-theme" | "copy-text")) {
        return Err("Richiesta non autorizzata.".into());
    }
    if operation == "prepare-session" { return Err("Usa il gestore di sessioni native.".into()); }
    let backend = backend.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        request(&window, &backend, &operation, args).map(|data| json!({"data": data}))
    }).await.map_err(|error| error.to_string())?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_window(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(Sessions::default())
        .invoke_handler(tauri::generate_handler![desktop_request, terminal::terminal_start, terminal::terminal_read,
            terminal::terminal_info, terminal::terminal_detach, terminal::terminal_reattach,
            terminal::terminal_write, terminal::terminal_resize, terminal::terminal_stop, terminal::terminal_release])
        .on_window_event(|window, event| {
            if let Some(id) = window.label().strip_prefix(terminal::WINDOW_PREFIX) {
                if matches!(event, WindowEvent::Destroyed) && window.state::<Sessions>().return_to_dock(id) {
                    show_window(window.app_handle());
                }
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.app_handle().tray_by_id("kcm").is_some() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let backend = Backend::new(app.handle())?;
            app.manage(backend.clone());
            tray::start(app.handle(), backend);
            let _ = app.global_shortcut().on_shortcut("CommandOrControl+Shift+K", |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    show_window(app);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Impossibile avviare KubeContext")
        .run(|_app, _event| {
            if let tauri::RunEvent::ExitRequested { ref api, .. } = _event {
                let sessions = _app.state::<Sessions>();
                if sessions.count() > 0 && !sessions.shutting_down() {
                    use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
                    api.prevent_exit();
                    show_window(_app);
                    let app = _app.clone();
                    _app.dialog().message("Terminare le sessioni attive e uscire da KubeContext?")
                        .title("Sessioni aperte").kind(MessageDialogKind::Warning)
                        .buttons(MessageDialogButtons::OkCancelCustom("Termina ed esci".into(), "Annulla".into()))
                        .show(move |confirmed| {
                            if confirmed {
                                std::thread::spawn(move || { app.state::<Sessions>().stop_all(); app.exit(0); });
                            }
                        });
                }
            }
            if matches!(_event, tauri::RunEvent::Exit) { _app.state::<Sessions>().stop_all(); }
            #[cfg(target_os = "macos")]
            if matches!(_event, tauri::RunEvent::Reopen { .. }) {
                show_window(_app);
            }
        });
}
