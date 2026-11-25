use serde_json::{json, Value};
use std::{io::Write, path::PathBuf, process::{Command, Stdio}};
use tauri::{AppHandle, Manager};

#[derive(Clone)]
pub struct Backend {
    node: PathBuf,
    script: PathBuf,
}

impl Backend {
    pub fn new(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let executable = std::env::current_exe()?;
        let directory = executable.parent().ok_or("Percorso dell’app non disponibile")?;
        let bundled = app.path().resource_dir()?.join("backend.cjs");
        Ok(Self {
            node: directory.join(if cfg!(windows) { "kcm-node.exe" } else { "kcm-node" }),
            script: if bundled.is_file() { bundled } else { directory.join("backend.cjs") },
        })
    }

    pub fn call(&self, operation: &str, args: Vec<Value>) -> Result<Value, String> {
        let mut command = Command::new(&self.node);
        command.arg(&self.script)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let mut child = command.spawn().map_err(|error| format!("Impossibile avviare il core di KubeContext: {error}"))?;
        let payload = json!({"operation": operation, "args": args}).to_string();
        let written = child.stdin.take().expect("stdin piped").write_all(payload.as_bytes());
        let output = child.wait_with_output().map_err(|error| error.to_string())?;
        written.map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err("Il core di KubeContext si è chiuso durante l’operazione.".into());
        }
        let reply: Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| "Risposta del core di KubeContext non valida.")?;
        match reply.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.into()),
            None => reply.get("data").cloned().ok_or_else(|| "Risposta del core di KubeContext incompleta.".into()),
        }
    }
}
