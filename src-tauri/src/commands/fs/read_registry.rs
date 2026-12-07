use std::path::{Path, PathBuf};
use super::{check_leaf_not_symlink, normalize_for_auth, normalized_path_key, resolve_app_data_dir, validate_safe_path_syntax};

static AUTHORIZED_READ_DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::OnceLock::new();
type ReadPaths = std::collections::HashMap<Vec<String>, PathBuf>;
static AUTHORIZED_READ_PATHS: std::sync::OnceLock<std::sync::Mutex<ReadPaths>> =
    std::sync::OnceLock::new();
static AUTHORIZED_READ_INITIALIZED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
static READ_REGISTRY_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct AuthorizedReadConfig {
    #[serde(default)]
    read_dirs: Vec<String>,
    #[serde(default)]
    read_paths: Vec<String>,
}

fn authorized_read_config_path() -> PathBuf {
    resolve_app_data_dir().join("authorized-read-config.json")
}

fn read_dirs_store() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    AUTHORIZED_READ_DIRS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

fn read_paths_store() -> &'static std::sync::Mutex<ReadPaths> {
    AUTHORIZED_READ_PATHS.get_or_init(|| std::sync::Mutex::new(ReadPaths::new()))
}

fn read_registry_path(stored: &str) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let recovered = stored.split_once(r"\/\").and_then(|(prefix, path)| {
        if let Some(drive) = prefix.strip_prefix("disk:") {
            return (drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic())
                .then(|| format!(r"{drive}:\{path}"));
        }
        let share = prefix.strip_prefix("unc:")?;
        let (server, folder) = share.split_once('\\')?;
        (!server.is_empty() && !folder.is_empty() && !folder.contains('\\'))
            .then(|| format!(r"\\{share}\{path}"))
    });
    #[cfg(target_os = "windows")]
    let stored = recovered.as_deref().unwrap_or(stored);
    Path::new(stored).is_absolute().then_some(())?;
    let abs = validate_safe_path_syntax(stored).ok()?;
    check_leaf_not_symlink(&abs).ok()?;
    Some(normalize_for_auth(&abs))
}

fn persist_authorized_read_registry() {
    // Avoid polluting user's real AppData during unit tests unless explicitly scoped via LINDEN_APP_DATA_DIR
    if cfg!(test) && std::env::var_os("LINDEN_APP_DATA_DIR").is_none() {
        return;
    }
    let _write_guard = READ_REGISTRY_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut dirs_vec: Vec<String> = read_dirs_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let mut paths_vec: Vec<String> = read_paths_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    dirs_vec.sort_unstable();
    paths_vec.sort_unstable();
    let cfg = AuthorizedReadConfig {
        read_dirs: dirs_vec,
        read_paths: paths_vec,
    };
    let cfg_path = authorized_read_config_path();
    let written = (|| -> Result<(), Box<dyn std::error::Error>> {
        let parent = cfg_path.parent().ok_or("Missing read registry directory")?;
        std::fs::create_dir_all(parent)?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer_pretty(&mut temp, &cfg)?;
        temp.as_file().sync_all()?;
        temp.persist(&cfg_path)?;
        Ok(())
    })();
    if let Err(err) = written {
        eprintln!("Could not save authorized read locations: {err}");
    }
}

pub fn init_authorized_read_registry() {
    AUTHORIZED_READ_INITIALIZED.get_or_init(|| {
        if !(cfg!(test) && std::env::var_os("LINDEN_APP_DATA_DIR").is_none()) {
            let cfg_path = authorized_read_config_path();
            if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
                if let Ok(cfg) = serde_json::from_str::<AuthorizedReadConfig>(&raw) {
                    if let Ok(mut dirs_guard) = read_dirs_store().lock() {
                        for d in cfg.read_dirs {
                            if let Some(norm) = read_registry_path(&d) {
                                if norm.parent().is_some() {
                                    dirs_guard.insert(norm);
                                }
                            }
                        }
                    }
                    if let Ok(mut paths_guard) = read_paths_store().lock() {
                        for p in cfg.read_paths {
                            if let Some(norm) = read_registry_path(&p) {
                                paths_guard.insert(normalized_path_key(&norm), norm);
                            }
                        }
                    }
                }
            }
        }
        true
    });
}

pub fn register_authorized_read_path(path: &Path) {
    init_authorized_read_registry();
    if check_leaf_not_symlink(path).is_err() { return; }
    let norm = normalize_for_auth(path);
    let key = normalized_path_key(&norm);
    if key.is_empty() {
        return;
    }
    let inserted = read_paths_store().lock().unwrap_or_else(|e| e.into_inner())
        .insert(key, norm).is_none();
    if inserted {
        persist_authorized_read_registry();
    }
}

pub fn register_authorized_read_dir(dir: &Path) {
    init_authorized_read_registry();
    if check_leaf_not_symlink(dir).is_err() { return; }
    let norm = normalize_for_auth(dir);
    let key = normalized_path_key(&norm);
    if key.is_empty() || (key.len() <= 2 && norm.parent().is_none()) {
        return;
    }
    let inserted = {
        let mut guard = read_dirs_store().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(norm)
    };
    if inserted {
        persist_authorized_read_registry();
    }
}

pub(super) fn authorized_directories() -> Vec<PathBuf> {
    read_dirs_store().lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
}

pub(super) fn has_authorized_path(key: &[String]) -> bool {
    read_paths_store().lock().unwrap_or_else(|e| e.into_inner()).contains_key(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_registry_reloads_absolute_paths_and_legacy_windows_keys() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("Novel.txt");
        std::fs::write(&file, b"chapter text").unwrap();
        let canonical = file.canonicalize().unwrap();
        let config = AuthorizedReadConfig {
            read_dirs: vec![directory.path().to_string_lossy().into_owned()],
            read_paths: vec![canonical.to_string_lossy().into_owned()],
        };
        let json = serde_json::to_string(&config).unwrap();
        let loaded: AuthorizedReadConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(read_registry_path(&loaded.read_paths[0]).unwrap(), canonical);
        assert_eq!(read_registry_path(&loaded.read_dirs[0]).unwrap(), directory.path().canonicalize().unwrap());
        assert!(read_registry_path("relative/Novel.txt").is_none());
        #[cfg(target_os = "windows")]
        {
            let legacy = normalized_path_key(&canonical).join("\\");
            let restored = read_registry_path(&legacy).unwrap();
            assert_eq!(normalized_path_key(&restored), normalized_path_key(&canonical));
            assert!(read_registry_path(r"disk:c\/\..\outside").is_none());
        }
    }
}
