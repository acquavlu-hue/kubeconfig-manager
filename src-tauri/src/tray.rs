use crate::{show_window, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, thread, time::Duration};
use tauri::{image::Image, menu::{Menu, MenuItem, PredefinedMenuItem, Submenu}, tray::TrayIconBuilder, AppHandle, Emitter, Manager};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    contexts: Vec<Context>,
    folders: Vec<Folder>,
    favorites: HashSet<String>,
    current_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    id: String,
    name: String,
    folder_id: String,
    folder_name: String,
    relative_path: String,
    namespace: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    id: String,
    name: String,
    kind: String,
    context_count: usize,
    issues: Vec<Value>,
}

fn refresh_menu(app: &AppHandle, menu: &Menu<tauri::Wry>, snapshot: Option<Snapshot>) -> tauri::Result<()> {
    for item in menu.items()? {
        menu.remove(&item)?;
    }
    if let Some(mut state) = snapshot {
        let current = state.contexts.iter().find(|context| context.id == state.current_id)
            .map(|context| format!("{} / {}", context.folder_name, context.name));
        let status = current.map(|name| format!("Attivo: {name}"))
            .unwrap_or_else(|| "Nessun contesto attivo".into());
        menu.append(&MenuItem::new(app, &status, false, None::<&str>)?)?;
        if let Some(tray) = app.tray_by_id("kcm") {
            let _ = tray.set_tooltip(Some(format!("KubeContext · {status}")));
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        state.contexts.sort_by_key(|context| (!state.favorites.contains(&context.id), context.name.to_lowercase()));
        for folder in state.folders {
            let warning = if folder.issues.is_empty() { "" } else { " · attenzione" };
            let submenu = Submenu::new(app, format!("{} ({}){}", folder.name, folder.context_count, warning), true)?;
            if !folder.issues.is_empty() {
                submenu.append(&MenuItem::with_id(app, "show", "Problemi di lettura · apri l’app", true, None::<&str>)?)?;
            }
            for context in state.contexts.iter().filter(|context| context.folder_id == folder.id) {
                let active = if context.id == state.current_id { "● " } else { "" };
                let favorite = if state.favorites.contains(&context.id) { "★ " } else { "" };
                let path = if folder.kind == "filesystem" { format!(" · {}", context.relative_path) } else { String::new() };
                let title = format!("{active}{favorite}{} · {}{path}", context.name, context.namespace);
                submenu.append(&MenuItem::with_id(app, format!("context:{}", context.id), title, true, None::<&str>)?)?;
            }
            if folder.context_count == 0 {
                submenu.append(&MenuItem::new(app, "Nessun contesto disponibile", false, None::<&str>)?)?;
            }
            menu.append(&submenu)?;
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&MenuItem::with_id(app, "show", "Apri KubeContext", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "add", "Aggiungi contesti…", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Esci", true, None::<&str>)?)?;
    Ok(())
}

fn create(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    refresh_menu(app, &menu, None)?;
    TrayIconBuilder::with_id("kcm")
        .icon(Image::from_bytes(include_bytes!("../../dist/tray.png"))?)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip("KubeContext")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_window(app),
            "add" => {
                show_window(app);
                let _ = app.emit_to("main", "kcm-add-requested", ());
            }
            "quit" => app.exit(0),
            id => {
                if let Some(context) = id.strip_prefix("context:") {
                    let backend = app.state::<Backend>().inner().clone();
                    let app = app.clone();
                    let id = json!(context);
                    thread::spawn(move || {
                        if let Err(error) = backend.call("use", vec![id]) {
                            show_window(&app);
                            let _ = app.emit_to("main", "kcm-error", error);
                        }
                    });
                }
            }
        })
        .build(app)?;
    Ok(menu)
}

pub fn start(app: &AppHandle, backend: Backend) {
    let menu = create(app).map_err(|error| eprintln!("Tray KubeContext: {error}")).ok();
    let app = app.clone();
    thread::spawn(move || {
        let mut last = None;
        loop {
            let snapshot = backend.call("snapshot", vec![]);
            if last.as_ref() != Some(&snapshot) {
                let _ = app.emit_to("main", "kcm-changed", ());
                if let Some(menu) = menu.clone() {
                    let snapshot = snapshot.as_ref().ok().and_then(|data| serde_json::from_value(data.clone()).ok());
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Err(error) = refresh_menu(&handle, &menu, snapshot) {
                            eprintln!("Menu KubeContext: {error}");
                        }
                    });
                }
                last = Some(snapshot);
            }
            thread::sleep(Duration::from_millis(1500));
        }
    });
}
