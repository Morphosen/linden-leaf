use std::path::{Path, PathBuf};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tauri::ipc::Response;
use tauri::Manager;

pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "epub", "pdf", "docx", "txt", "md", "mobi", "azw", "azw3", "fb2", "cbz",
];

pub const ALLOWED_TEXT_WRITE_EXTENSIONS: &[&str] = &["json", "md", "markdown", "txt", "csv", "tmp"];
pub const ALLOWED_BINARY_WRITE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp"];
const MAX_TEXT_WRITE_BYTES: usize = 64 * 1024 * 1024;
const MAX_BINARY_WRITE_BYTES: usize = 32 * 1024 * 1024;

static AUTHORIZED_WRITE_DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_SYNC_DIR: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_SIDECAR_DIR: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_SAVE_PATHS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<Vec<String>>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_READ_DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_READ_PATHS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<Vec<String>>>> =
    std::sync::OnceLock::new();
static AUTHORIZED_READ_INITIALIZED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
static CACHED_APP_CONFIG_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static CACHED_APP_CACHE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_cached_extra_app_dirs(config_dir: Option<PathBuf>, cache_dir: Option<PathBuf>) {
    if let Some(dir) = config_dir {
        let _ = CACHED_APP_CONFIG_DIR.set(dir);
    }
    if let Some(dir) = cache_dir {
        let _ = CACHED_APP_CACHE_DIR.set(dir);
    }
}

fn to_absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn normalize_for_auth(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| to_absolute_path(path))
}

fn normalized_path_key(path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for comp in path.components() {
        match comp {
            std::path::Component::Prefix(prefix) => {
                let kind = match prefix.kind() {
                    std::path::Prefix::Disk(d) | std::path::Prefix::VerbatimDisk(d) => {
                        format!("disk:{}", (d as char).to_ascii_lowercase())
                    }
                    std::path::Prefix::UNC(server, share)
                    | std::path::Prefix::VerbatimUNC(server, share) => {
                        format!(
                            "unc:{}\\{}",
                            server.to_string_lossy().to_lowercase(),
                            share.to_string_lossy().to_lowercase()
                        )
                    }
                    _ => prefix.as_os_str().to_string_lossy().to_lowercase(),
                };
                out.push(kind);
            }
            std::path::Component::RootDir => out.push("/".to_string()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => out.push("..".to_string()),
            std::path::Component::Normal(s) => {
                #[cfg(target_os = "windows")]
                out.push(s.to_string_lossy().to_lowercase());
                #[cfg(not(target_os = "windows"))]
                out.push(s.to_string_lossy().into_owned());
            }
        }
    }
    out
}

fn key_starts_with(path_key: &[String], root_key: &[String]) -> bool {
    !root_key.is_empty() && path_key.len() >= root_key.len() && &path_key[..root_key.len()] == root_key
}

pub fn register_authorized_write_dir(dir: &Path) {
    let norm = normalize_for_auth(dir);
    let set = AUTHORIZED_WRITE_DIRS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    set.lock().unwrap_or_else(|e| e.into_inner()).insert(norm);
}

pub fn set_authorized_sync_dir(dir: Option<&Path>) {
    let next = dir.map(normalize_for_auth);
    let slot = AUTHORIZED_SYNC_DIR.get_or_init(|| std::sync::Mutex::new(None));
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = next;
}

fn validate_non_root_dir(dir: &Path) -> Result<PathBuf, String> {
    check_leaf_not_symlink(dir)?;
    let canon = std::fs::canonicalize(dir)
        .map_err(|e| format!("SIDECAR_DIR_INVALID: Cannot resolve folder '{}': {e}", dir.display()))?;
    if !canon.is_dir() {
        return Err(format!("SIDECAR_DIR_INVALID: Not a directory: {}", dir.display()));
    }
    let key = normalized_path_key(&canon);
    if key.len() <= 2 && canon.parent().is_none() {
        return Err("SIDECAR_DIR_DENIED: Filesystem root cannot be used directly as a sidecar directory".into());
    }
    Ok(canon)
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct SidecarConfig {
    sidecar_dir: Option<String>,
}

fn sidecar_config_path() -> PathBuf {
    resolve_app_data_dir().join("sidecar-config.json")
}

pub fn set_authorized_sidecar_dir(dir: Option<&Path>) {
    let next = dir.map(normalize_for_auth);
    let slot = AUTHORIZED_SIDECAR_DIR.get_or_init(|| std::sync::Mutex::new(None));
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = next;
}

pub fn save_authorized_sidecar_dir(dir: &Path) -> Result<String, String> {
    let canon = validate_non_root_dir(dir)?;
    let display_path = canon.to_string_lossy().into_owned();
    let cfg_path = sidecar_config_path();
    if let Some(parent) = cfg_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&SidecarConfig {
        sidecar_dir: Some(display_path.clone()),
    })
    .map_err(|e| format!("SIDECAR_CONFIG_ERROR: Failed serializing sidecar config: {e}"))?;
    std::fs::write(&cfg_path, json.as_bytes())
        .map_err(|e| format!("SIDECAR_CONFIG_ERROR: Failed writing sidecar config: {e}"))?;
    set_authorized_sidecar_dir(Some(&canon));
    Ok(display_path)
}

pub fn init_authorized_sidecar_dir() -> Option<String> {
    let raw = std::fs::read_to_string(sidecar_config_path()).ok()?;
    let cfg = serde_json::from_str::<SidecarConfig>(&raw).ok()?;
    let saved = cfg.sidecar_dir.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
    let canon = validate_non_root_dir(Path::new(saved)).ok()?;
    set_authorized_sidecar_dir(Some(&canon));
    Some(canon.to_string_lossy().into_owned())
}

pub fn is_authorized_write_dir(dir: &Path) -> bool {
    let norm = normalize_for_auth(dir);
    let dir_key = normalized_path_key(&norm);
    authorized_root_dirs()
        .iter()
        .any(|root| key_starts_with(&dir_key, &normalized_path_key(root)))
}

pub fn register_authorized_save_path(path: &Path) {
    let norm = if let Some(parent) = path.parent() {
        let norm_parent = normalize_for_auth(parent);
        if let Some(name) = path.file_name() {
            norm_parent.join(name)
        } else {
            normalize_for_auth(path)
        }
    } else {
        normalize_for_auth(path)
    };
    let key = normalized_path_key(&norm);
    let set = AUTHORIZED_SAVE_PATHS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    set.lock().unwrap_or_else(|e| e.into_inner()).insert(key);
}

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

fn read_paths_store() -> &'static std::sync::Mutex<std::collections::HashSet<Vec<String>>> {
    AUTHORIZED_READ_PATHS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

fn key_to_display_path(key: &[String]) -> String {
    #[cfg(target_os = "windows")]
    {
        if let Some(first) = key.first() {
            if first.ends_with(':') {
                let mut joined = format!("{}\\", first);
                if key.len() > 1 {
                    joined.push_str(&key[1..].join("\\"));
                }
                return joined;
            }
        }
        key.join("\\")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("/{}", key.join("/"))
    }
}

fn persist_authorized_read_registry() {
    // Avoid polluting user's real AppData during unit tests unless explicitly scoped via LINDEN_APP_DATA_DIR
    if cfg!(test) && std::env::var_os("LINDEN_APP_DATA_DIR").is_none() {
        return;
    }
    let dirs_vec: Vec<String> = read_dirs_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .take(256)
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let paths_vec: Vec<String> = read_paths_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .take(2048)
        .map(|k| key_to_display_path(k))
        .collect();
    let cfg = AuthorizedReadConfig {
        read_dirs: dirs_vec,
        read_paths: paths_vec,
    };
    let cfg_path = authorized_read_config_path();
    if let Some(parent) = cfg_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&cfg) {
        let _ = std::fs::write(&cfg_path, json.as_bytes());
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
                            if let Ok(abs) = validate_safe_path_syntax(&d) {
                                let norm = normalize_for_auth(&abs);
                                let key = normalized_path_key(&norm);
                                if key.len() > 2 || norm.parent().is_some() {
                                    dirs_guard.insert(norm);
                                }
                            }
                        }
                    }
                    if let Ok(mut paths_guard) = read_paths_store().lock() {
                        for p in cfg.read_paths {
                            if let Ok(abs) = validate_safe_path_syntax(&p) {
                                let norm = normalize_for_auth(&abs);
                                paths_guard.insert(normalized_path_key(&norm));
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
    let norm = normalize_for_auth(path);
    let key = normalized_path_key(&norm);
    if key.is_empty() {
        return;
    }
    let inserted = {
        let mut guard = read_paths_store().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key)
    };
    if inserted {
        persist_authorized_read_registry();
    }
}

pub fn register_authorized_read_dir(dir: &Path) {
    init_authorized_read_registry();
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

pub(crate) fn validate_safe_path_syntax(raw: &str) -> Result<PathBuf, String> {
    let clean = raw.trim().trim_matches('"').trim_matches('\'');
    if clean.is_empty() {
        return Err("PATH_INVALID: Empty file path".to_string());
    }
    if clean.contains('\0') {
        return Err("PATH_INVALID: Path contains NUL byte".to_string());
    }
    let lower = clean.to_ascii_lowercase();
    if lower.starts_with(r"\\.\")
        || lower.starts_with(r"\??\")
        || lower.starts_with(r"\\?\globalroot")
    {
        return Err("PATH_DENIED: Device namespace paths are not allowed".to_string());
    }
    let path = Path::new(clean);
    for comp in path.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err("PATH_DENIED: Parent directory traversal ('..') is not allowed".to_string());
        }
    }
    Ok(to_absolute_path(path))
}

fn check_leaf_not_symlink(path: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "PATH_DENIED: Symbolic links are not allowed in write path: {}",
                path.display()
            ));
        }
    }
    Ok(())
}

fn check_no_symlink_below_root(abs_path: &Path, matched_root: &Path) -> Result<(), String> {
    let root_key = normalized_path_key(matched_root);
    let mut cur = Some(abs_path);
    while let Some(p) = cur {
        if normalized_path_key(p) == root_key {
            break;
        }
        check_leaf_not_symlink(p)?;
        if let Ok(canon) = std::fs::canonicalize(p) {
            if normalized_path_key(&canon) == root_key {
                break;
            }
        }
        cur = p.parent();
    }
    Ok(())
}

fn canonicalize_nearest_ancestor(path: &Path) -> Result<PathBuf, String> {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path;
    loop {
        if cursor.exists() {
            let mut base = std::fs::canonicalize(cursor)
                .map_err(|e| format!("PATH_INVALID: Cannot resolve target directory '{}': {}", cursor.display(), e))?;
            for part in tail.into_iter().rev() {
                base.push(part);
            }
            return Ok(base);
        }
        match (cursor.file_name(), cursor.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                cursor = parent;
            }
            _ => {
                return Err(format!("PATH_INVALID: Target ancestor does not exist for '{}'", path.display()));
            }
        }
    }
}

fn authorized_root_dirs() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    roots.push(normalize_for_auth(&resolve_app_data_dir()));
    if let Ok(cfg) = std::env::var("LINDEN_APP_CONFIG_DIR") {
        if !cfg.is_empty() {
            roots.push(normalize_for_auth(Path::new(&cfg)));
        }
    }
    if let Some(cfg) = CACHED_APP_CONFIG_DIR.get() {
        roots.push(normalize_for_auth(cfg));
    }
    if let Some(cache) = CACHED_APP_CACHE_DIR.get() {
        roots.push(normalize_for_auth(cache));
    }
    if let Some(slot) = AUTHORIZED_SYNC_DIR.get() {
        if let Some(sync_dir) = slot.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            roots.push(sync_dir.clone());
        }
    }
    if let Some(slot) = AUTHORIZED_SIDECAR_DIR.get() {
        if let Some(sidecar_dir) = slot.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            roots.push(sidecar_dir.clone());
        }
    }
    if let Some(set) = AUTHORIZED_WRITE_DIRS.get() {
        for dir in set.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            roots.push(dir.clone());
        }
    }
    roots
}

fn authorized_read_root_dirs() -> Vec<PathBuf> {
    init_authorized_read_registry();
    let mut roots = authorized_root_dirs();
    if let Some(res_dir) = resolve_resource_dir() {
        roots.push(normalize_for_auth(&res_dir));
    }
    for dir in read_dirs_store().lock().unwrap_or_else(|e| e.into_inner()).iter() {
        roots.push(dir.clone());
    }
    roots
}

pub(crate) fn authorize_read_path(raw: &str, allowed_exts: Option<&[&str]>) -> Result<PathBuf, String> {
    init_authorized_read_registry();
    let abs_path = validate_safe_path_syntax(raw)?;
    if let Some(exts) = allowed_exts {
        let ext = abs_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_default();
        if ext.is_empty() || !exts.contains(&ext.as_str()) {
            return Err(format!("PATH_READ_DENIED: File extension '.{}' is not allowed for read IPC", ext));
        }
    }
    check_leaf_not_symlink(&abs_path)?;
    let resolved = canonicalize_nearest_ancestor(&abs_path)?;
    let resolved_key = normalized_path_key(&resolved);

    let in_read_paths = read_paths_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&resolved_key);
    let in_save_paths = AUTHORIZED_SAVE_PATHS
        .get()
        .map(|s| s.lock().unwrap_or_else(|e| e.into_inner()).contains(&resolved_key))
        .unwrap_or(false);
    let mut authorized = in_read_paths || in_save_paths;

    if !authorized {
        for root in authorized_read_root_dirs() {
            let root_key = normalized_path_key(&root);
            if key_starts_with(&resolved_key, &root_key) {
                check_no_symlink_below_root(&abs_path, &root)?;
                authorized = true;
                break;
            }
        }
    }

    if !authorized {
        return Err(format!(
            "PATH_READ_DENIED: Target path '{}' is outside authorized app and user-selected read locations",
            raw
        ));
    }
    Ok(resolved)
}

pub(crate) fn authorize_read_dir(raw: &str) -> Result<PathBuf, String> {
    init_authorized_read_registry();
    let abs_dir = validate_safe_path_syntax(raw)?;
    check_leaf_not_symlink(&abs_dir)?;
    let resolved = canonicalize_nearest_ancestor(&abs_dir)?;
    let resolved_key = normalized_path_key(&resolved);

    for root in authorized_read_root_dirs() {
        let root_key = normalized_path_key(&root);
        if key_starts_with(&resolved_key, &root_key) {
            check_no_symlink_below_root(&abs_dir, &root)?;
            return Ok(resolved);
        }
    }

    Err(format!(
        "PATH_READ_DENIED: Folder '{}' is outside authorized app and user-selected directories",
        raw
    ))
}

pub(crate) fn authorize_write_path(raw: &str, allowed_exts: &[&str]) -> Result<PathBuf, String> {
    let abs_path = validate_safe_path_syntax(raw)?;
    let ext = abs_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    if ext.is_empty() || !allowed_exts.contains(&ext.as_str()) {
        return Err(format!("PATH_DENIED: File extension '.{}' is not allowed for write IPC", ext));
    }
    check_leaf_not_symlink(&abs_path)?;
    let resolved = canonicalize_nearest_ancestor(&abs_path)?;
    let resolved_key = normalized_path_key(&resolved);

    if let Some(exact_set) = AUTHORIZED_SAVE_PATHS.get() {
        if exact_set.lock().unwrap_or_else(|e| e.into_inner()).contains(&resolved_key) {
            return Ok(resolved);
        }
    }

    for root in authorized_root_dirs() {
        let root_key = normalized_path_key(&root);
        if key_starts_with(&resolved_key, &root_key) {
            check_no_symlink_below_root(&abs_path, &root)?;
            return Ok(resolved);
        }
    }

    Err(format!(
        "PATH_DENIED: Target path '{}' is outside authorized app and user-selected directories",
        raw
    ))
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct FolderBookItem {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified_time: u64,
    pub mtime: u64,
    pub extension: String,
    pub ext: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume_id: Option<String>,
    #[serde(rename = "volumeId", skip_serializing_if = "Option::is_none")]
    pub volume_id_camel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(rename = "fileId", skip_serializing_if = "Option::is_none")]
    pub file_id_camel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_hash: Option<String>,
    #[serde(rename = "documentHash", skip_serializing_if = "Option::is_none")]
    pub document_hash_camel: Option<String>,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct FolderScanResponse {
    pub files: Vec<FolderBookItem>,
    pub complete: bool,
    pub errors: Vec<String>,
    pub failed_dirs: Vec<String>,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct AppPathsInfo {
    pub config_dir: String,
    pub data_dir: String,
    pub cache_dir: String,
    pub snapshot_dir: String,
    pub documents_dir: String,
    pub webview_profile_dir: String,
    pub indexeddb_dir: String,
}

// Cap each range response, independently of document and resource size.
const BOOK_RANGE_BYTES: usize = 2 * 1024 * 1024;

#[tauri::command]
pub async fn fs_read_buffer(
    file_path: String, offset: Option<u64>, length: Option<usize>,
) -> Result<Response, String> {
    let abs_path = authorize_read_path(&file_path, Some(SUPPORTED_EXTENSIONS))?;
    let path = abs_path.as_path();

    if !path.exists() || !path.is_file() {
        return Err(format!("File does not exist: {}", file_path));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    let bytes = match (offset, length) {
        (None, None) => fs::read(path)
            .await
            .map_err(|e| format!("Failed reading file '{}': {}", file_path, e))?,
        (Some(offset), Some(length)) if ext == "epub" && length <= BOOK_RANGE_BYTES => {
            let mut file = fs::File::open(path).await.map_err(|e| e.to_string())?;
            file.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| e.to_string())?;
            let mut bytes = vec![0; length];
            file.read_exact(&mut bytes).await.map_err(|e| e.to_string())?;
            bytes
        }
        _ => return Err("Invalid EPUB file range".into()),
    };
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn fs_stage_epub_snapshot(app: tauri::AppHandle, file_path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let abs_path = authorize_read_path(&file_path, Some(&["epub"]))?;
        let path = abs_path.as_path();
        let source = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let metadata = source.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.len() <= BOOK_RANGE_BYTES as u64 {
            return Ok(None);
        }
        let root = crate::commands::mupdf::native_snapshot_dir_public(&app)?;
        stage_book_snapshot(&root, source, "epub").map(Some)
    }).await.map_err(|e| e.to_string())?
}

// One streamed copy and digest. The published snapshot owns the saved book bytes.
pub(super) fn stage_book_snapshot(
    root: &Path, source: std::fs::File, extension: &str,
) -> Result<String, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    std::fs::create_dir_all(root).map_err(|e| format!("Cannot create book cache: {e}"))?;
    static NEXT_STAGE: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let sequence = NEXT_STAGE.fetch_add(1, Ordering::Relaxed);
    let name = format!("snapshot-{}-{nanos}-{}.{extension}", std::process::id(), sequence);
    let final_path = root.join(name);
    let temp_path = final_path.with_extension("part");
    let mut input = source;
    let metadata = input.metadata().map_err(|e| e.to_string())?;
    let size = metadata.len();
    let mut output = std::fs::OpenOptions::new().write(true).create_new(true)
        .open(&temp_path).map_err(|e| format!("Cannot stage book: {e}"))?;
    use std::io::{Read, Write};
    let mut hasher = crate::content_hash::ContentHasher::new();
    let mut buf = [0u8; 64 * 1024];
    let stage_start = std::time::Instant::now();
    let mut copy_hash_ms = 0u64;
    let mut flush_ms = 0u64;
    let result = (|| -> Result<(), String> {
        let t0 = std::time::Instant::now();
        let mut copied = 0;
        loop {
            let n = input.read(&mut buf).map_err(|e| format!("Cannot read book: {e}"))?;
            if n == 0 { break; }
            hasher.update(&buf[..n]);
            output.write_all(&buf[..n]).map_err(|e| format!("Cannot write book snapshot: {e}"))?;
            copied += n as u64;
        }
        let current = input.metadata().map_err(|e| e.to_string())?;
        if copied != size || current.len() != size || current.modified().ok() != metadata.modified().ok() {
            return Err("Book changed while saving its snapshot".into());
        }
        copy_hash_ms = t0.elapsed().as_millis() as u64;
        let t1 = std::time::Instant::now();
        output.flush().map_err(|e| format!("Cannot flush book: {e}"))?;
        output.sync_all().map_err(|e| format!("Cannot sync book: {e}"))?;
        flush_ms = t1.elapsed().as_millis() as u64;
        drop(output);
        std::fs::rename(&temp_path, &final_path).map_err(|e| format!("Cannot publish book snapshot: {e}"))
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temp_path); }
    result?;
    let (doc_hash, legacy_hash) = hasher.finish(size);
    let revision = format!("rev_{nanos}_{sequence}");
    let total_stage_ms = stage_start.elapsed().as_millis() as u64;
    let payload = serde_json::json!({
        "path": final_path.to_string_lossy().into_owned(),
        "size": size,
        "revision": revision,
        "documentHash": doc_hash,
        "legacyDocumentHash": legacy_hash,
        "copyHashMs": copy_hash_ms,
        "flushMs": flush_ms,
        "stageTotalMs": total_stage_ms
    });
    Ok(payload.to_string())
}


#[tauri::command]
pub async fn fs_write_file(file_path: String, content: String) -> Result<(), String> {
    if content.len() > MAX_TEXT_WRITE_BYTES {
        return Err(format!(
            "PAYLOAD_TOO_LARGE: Write content ({} bytes) exceeds the 64MiB limit",
            content.len()
        ));
    }
    let resolved = authorize_write_path(&file_path, ALLOWED_TEXT_WRITE_EXTENSIONS)?;
    if let Some(parent) = resolved.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("Failed creating parent directories: {e}"))?;
        }
    }
    fs::write(&resolved, content.as_bytes())
        .await
        .map_err(|e| format!("Failed writing file '{}': {}", resolved.display(), e))?;
    Ok(())
}

#[tauri::command]
pub fn fs_get_sidecar_dir() -> Option<String> {
    init_authorized_sidecar_dir()
}

#[tauri::command]
pub fn fs_clear_sidecar_dir() -> Result<(), String> {
    set_authorized_sidecar_dir(None);
    let cfg_path = sidecar_config_path();
    if cfg_path.exists() {
        std::fs::remove_file(&cfg_path)
            .map_err(|e| format!("SIDECAR_CONFIG_ERROR: Failed removing sidecar config: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn fs_read_text_file(file_path: String) -> Result<Option<String>, String> {
    let resolved = authorize_write_path(&file_path, ALLOWED_TEXT_WRITE_EXTENSIONS)?;
    if !resolved.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&resolved)
        .await
        .map_err(|e| format!("Failed inspecting file '{}': {e}", resolved.display()))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".into());
    }
    if meta.len() > 16 * 1024 * 1024 {
        return Err("PAYLOAD_TOO_LARGE: Text sidecar exceeds 16MiB limit".into());
    }
    let text = fs::read_to_string(&resolved)
        .await
        .map_err(|e| format!("Failed reading text file '{}': {e}", resolved.display()))?;
    Ok(Some(text))
}

#[tauri::command]
pub async fn fs_write_binary_file(file_path: String, bytes_base64: String) -> Result<(), String> {
    use base64::Engine as _;

    // Strip optional data URL prefix (e.g. "data:image/png;base64,...")
    let b64_payload = bytes_base64
        .split_once(',')
        .map(|(_, data)| data)
        .unwrap_or(bytes_base64.as_str())
        .trim();

    // Quick upper-bound check before decoding to avoid allocating oversized buffers
    let estimated_bytes = (b64_payload.len() / 4) * 3;
    if estimated_bytes > MAX_BINARY_WRITE_BYTES {
        return Err(format!(
            "PAYLOAD_TOO_LARGE: Binary write payload (~{} bytes) exceeds the 32MiB limit",
            estimated_bytes
        ));
    }

    let decoded = base64::engine::general_purpose::STANDARD
        .decode(b64_payload)
        .map_err(|e| format!("INVALID_BASE64: Failed decoding binary payload: {e}"))?;

    if decoded.len() > MAX_BINARY_WRITE_BYTES {
        return Err(format!(
            "PAYLOAD_TOO_LARGE: Decoded binary payload ({} bytes) exceeds the 32MiB limit",
            decoded.len()
        ));
    }

    let resolved = authorize_write_path(&file_path, ALLOWED_BINARY_WRITE_EXTENSIONS)?;
    if let Some(parent) = resolved.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("Failed creating parent directories: {e}"))?;
        }
    }
    fs::write(&resolved, &decoded)
        .await
        .map_err(|e| format!("Failed writing binary file '{}': {}", resolved.display(), e))?;
    Ok(())
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct FileIdentityInfo {
    pub size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: u64,
    #[serde(rename = "volumeId")]
    pub volume_id: Option<String>,
    #[serde(rename = "fileId")]
    pub file_id: Option<String>,
}

fn read_path_file_identity(path: &Path, meta_opt: Option<&std::fs::Metadata>) -> FileIdentityInfo {
    let owned_meta = if meta_opt.is_some() { None } else { std::fs::metadata(path).ok() };
    let meta = meta_opt.or(owned_meta.as_ref());
    let size = meta.map(|m| m.len()).unwrap_or(0);
    let mtime_ms = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    #[cfg(target_os = "windows")]
    let (volume_id, file_id) = {
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        struct BY_HANDLE_FILE_INFORMATION {
            dw_file_attributes: u32,
            ft_creation_time: [u32; 2],
            ft_last_access_time: [u32; 2],
            ft_last_write_time: [u32; 2],
            dw_volume_serial_number: u32,
            n_file_size_high: u32,
            n_file_size_low: u32,
            n_number_of_links: u32,
            n_file_index_high: u32,
            n_file_index_low: u32,
        }
        extern "system" {
            fn GetFileInformationByHandle(
                h_file: *mut std::ffi::c_void,
                lp_file_information: *mut BY_HANDLE_FILE_INFORMATION,
            ) -> i32;
        }
        if let Ok(file) = std::fs::File::open(path) {
            let handle = file.as_raw_handle();
            let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
            let res = unsafe { GetFileInformationByHandle(handle as *mut std::ffi::c_void, info.as_mut_ptr()) };
            if res != 0 {
                let info = unsafe { info.assume_init() };
                let idx = ((info.n_file_index_high as u64) << 32) | (info.n_file_index_low as u64);
                let vol = format!("{:08x}", info.dw_volume_serial_number);
                let fid = format!("{:08x}:{:016x}", info.dw_volume_serial_number, idx);
                (Some(vol), Some(fid))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        }
    };
    #[cfg(not(target_os = "windows"))]
    let (volume_id, file_id) = {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let vol = meta.map(|m| m.dev().to_string());
            let fid = meta.map(|m| format!("{}:{}", m.dev(), m.ino()));
            (vol, fid)
        }
        #[cfg(not(unix))]
        {
            (None::<String>, None::<String>)
        }
    };
    FileIdentityInfo {
        size,
        mtime_ms,
        volume_id,
        file_id,
    }
}

#[tauri::command]
pub async fn fs_get_file_identity(file_path: String) -> Result<FileIdentityInfo, String> {
    tokio::task::spawn_blocking(move || {
        let resolved = authorize_read_path(&file_path, None)?;
        let p = resolved.as_path();
        let meta = std::fs::metadata(p)
            .map_err(|e| format!("Failed inspecting file '{}': {}", file_path, e))?;
        if !meta.is_file() {
            return Err(format!("Not a file: {}", file_path));
        }
        Ok(read_path_file_identity(p, Some(&meta)))
    })
    .await
    .map_err(|e| format!("File identity task failed: {e}"))?
}

#[tauri::command]
pub async fn fs_compute_file_hash(file_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        use std::io::Read;

        let path = authorize_read_path(&file_path, None)?;
        if !path.exists() || !path.is_file() {
            return Err(format!("File does not exist: {}", file_path));
        }
        let mut f = std::fs::File::open(&path)
            .map_err(|e| format!("Failed opening file '{}': {}", file_path, e))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = f.read(&mut buf).map_err(|e| format!("Failed reading file '{}': {}", file_path, e))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(format!("{:x}", hasher.finalize()))
    })
    .await
    .map_err(|e| format!("Compute file hash task failed: {e}"))?
}

#[tauri::command]
pub async fn fs_scan_folder(
    folder_path: String,
    max_depth: Option<usize>,
) -> Result<FolderScanResponse, String> {
    let authorized_dir = authorize_read_dir(&folder_path)?;
    tokio::task::spawn_blocking(move || scan_folder_sync(&authorized_dir.to_string_lossy(), max_depth))
        .await
        .map_err(|e| format!("Scan folder task failed: {e}"))?
}

pub(crate) fn scan_folder_sync(
    folder_path: &str,
    max_depth: Option<usize>,
) -> Result<FolderScanResponse, String> {
    {
        let clean = folder_path.trim().trim_matches('"').trim_matches('\'');
        let root = Path::new(clean);
        if !root.is_dir() {
            return Err(format!("Not a directory: {}", folder_path));
        }
        // Fail fast if root directory itself is unreadable (e.g. permission denied / unmounted)
        if let Err(e) = std::fs::read_dir(root) {
            return Err(format!("Cannot read root directory '{}': {}", folder_path, e));
        }

        let depth_limit = max_depth.unwrap_or(5);
        let mut results = Vec::new();
        let mut errors = Vec::new();
        let mut failed_dirs = Vec::new();
        let mut visited_dirs = std::collections::HashSet::new();
        if let Ok(canon_root) = std::fs::canonicalize(root) {
            visited_dirs.insert(canon_root);
        }

        fn scan_dir(
            dir: &Path,
            current_depth: usize,
            max_depth: usize,
            visited_dirs: &mut std::collections::HashSet<PathBuf>,
            results: &mut Vec<FolderBookItem>,
            errors: &mut Vec<String>,
            failed_dirs: &mut Vec<String>,
        ) {
            if current_depth > max_depth {
                return;
            }
            let entries = match std::fs::read_dir(dir) {
                Ok(e) => e,
                Err(err) => {
                    let d = dir.to_string_lossy().to_string();
                    failed_dirs.push(d.clone());
                    errors.push(format!("{}: {}", d, err));
                    return;
                }
            };
            for entry_res in entries {
                let entry = match entry_res {
                    Ok(ent) => ent,
                    Err(err) => {
                        let d = dir.to_string_lossy().to_string();
                        errors.push(format!("{}: {}", d, err));
                        continue;
                    }
                };
                // Skip symlinks and NTFS directory junctions to prevent traversal cycles.
                let file_type = match entry.file_type() {
                    Ok(ft) => ft,
                    Err(_) => continue,
                };
                if file_type.is_symlink() {
                    continue;
                }
                let p = entry.path();
                if file_type.is_dir() {
                    let canon = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
                    if !visited_dirs.insert(canon) {
                        continue;
                    }
                    scan_dir(&p, current_depth + 1, max_depth, visited_dirs, results, errors, failed_dirs);
                } else if file_type.is_file() {
                    let ext = p.extension()
                        .and_then(|e| e.to_str())
                        .map(|s| s.to_lowercase())
                        .unwrap_or_default();
                    if SUPPORTED_EXTENSIONS.contains(&ext.as_str()) {
                        if ext == "pdf" {
                            let _ = crate::commands::mupdf::authorize_direct_pdf_path(&p);
                        }
                        let meta = entry.metadata().ok();
                        let ident = read_path_file_identity(&p, meta.as_ref());
                        let name = p.file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("unknown")
                            .to_string();
                        results.push(FolderBookItem {
                            path: p.to_string_lossy().to_string(),
                            name,
                            size: ident.size,
                            modified_time: ident.mtime_ms,
                            mtime: ident.mtime_ms,
                            extension: ext.clone(),
                            ext,
                            volume_id: ident.volume_id.clone(),
                            volume_id_camel: ident.volume_id,
                            file_id: ident.file_id.clone(),
                            file_id_camel: ident.file_id,
                            document_hash: None,
                            document_hash_camel: None,
                        });
                    }
                }
            }
        }

        scan_dir(root, 0, depth_limit, &mut visited_dirs, &mut results, &mut errors, &mut failed_dirs);
        Ok(FolderScanResponse {
            files: results,
            complete: errors.is_empty(),
            errors,
            failed_dirs,
        })
    }
}

static CACHED_APP_DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static CACHED_RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_cached_app_dirs(app_data_dir: Option<PathBuf>, resource_dir: Option<PathBuf>) {
    if let Some(dir) = app_data_dir {
        let _ = CACHED_APP_DATA_DIR.set(dir);
    }
    if let Some(dir) = resource_dir {
        let _ = CACHED_RESOURCE_DIR.set(dir);
    }
}

pub fn resolve_resource_dir() -> Option<PathBuf> {
    CACHED_RESOURCE_DIR.get().cloned()
}

pub fn resolve_app_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("LINDEN_APP_DATA_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Some(dir) = CACHED_APP_DATA_DIR.get() {
        return dir.clone();
    }
    dirs::data_dir()
        .map(|d| d.join("com.lindenleaf.reader"))
        .unwrap_or_else(|| std::env::temp_dir().join("com.lindenleaf.reader"))
}

const APP_BACKUP_LIMIT: usize = 128 * 1024 * 1024;

static APP_BACKUP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn ensure_backup_root(app_root: &Path) -> Result<PathBuf, String> {
    let path = app_root.join("backups");
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("Invalid app backup folder".to_string());
    }
    let canonical_app = std::fs::canonicalize(app_root).map_err(|e| e.to_string())?;
    let canonical_path = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if canonical_path.parent() != Some(canonical_app.as_path()) {
        return Err("App backup folder is outside application data".to_string());
    }
    Ok(canonical_path)
}

fn backup_digest(name: &str) -> Option<&str> {
    let (stamp, digest) = name.strip_prefix("linden-")?.strip_suffix(".llbackup")?.split_once('-')?;
    let digits = |value: &str| value.bytes().all(|b| b.is_ascii_digit());
    (stamp.len() == 24 && digits(stamp) && digest.len() == 64
        && digest.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        .then_some(digest)
}

#[derive(serde::Serialize)]
pub struct AppBackupEntry {
    name: String,
    size: u64,
}

fn list_backup_entries(root: &Path) -> Result<Vec<AppBackupEntry>, String> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(name) = entry.file_name().into_string().ok() else { continue; };
        if backup_digest(&name).is_none() || !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        entries.push(AppBackupEntry { name, size: entry.metadata().map_err(|e| e.to_string())?.len() });
    }
    entries.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(entries)
}

fn save_app_backup(root: &Path, bytes: &[u8], expected_digest: &str) -> Result<AppBackupEntry, String> {
    let digest = super::sync::sha256_bytes(bytes);
    if bytes.is_empty() || digest != expected_digest {
        return Err("Backup SHA-256 mismatch".to_string());
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let name = format!("linden-{stamp:024}-{digest}.llbackup");
    let _guard = APP_BACKUP_LOCK.lock().map_err(|e| e.to_string())?;
    if !super::sync::write_immutable_file(&root.join(&name), bytes)? {
        return Err("Backup object collision".to_string());
    }
    for older in list_backup_entries(root)?.into_iter().skip(5) {
        if let Err(error) = std::fs::remove_file(root.join(&older.name)) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("Could not rotate app backups: {error}"));
            }
        }
    }
    Ok(AppBackupEntry { name, size: bytes.len() as u64 })
}

#[tauri::command]
pub async fn fs_write_app_backup_snapshot(request: tauri::ipc::Request<'_>) -> Result<AppBackupEntry, String> {
    let digest = request.headers().get("x-linden-sha256").and_then(|v| v.to_str().ok())
        .or_else(|| match request.body() {
            tauri::ipc::InvokeBody::Json(value) => value.get("digest").and_then(|v| v.as_str()),
            _ => None,
        })
        .ok_or_else(|| "Missing backup SHA-256".to_string())?.to_string();
    let bytes = super::sync::binary_ipc_payload(&request, APP_BACKUP_LIMIT)?;
    tokio::task::spawn_blocking(move || {
        let root = ensure_backup_root(&resolve_app_data_dir())?;
        save_app_backup(&root, &bytes, &digest)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_list_app_backups() -> Result<Vec<AppBackupEntry>, String> {
    tokio::task::spawn_blocking(|| {
        let root = ensure_backup_root(&resolve_app_data_dir())?;
        list_backup_entries(&root)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_read_app_backup_snapshot(name: String) -> Result<Response, String> {
    use std::io::Read;
    tokio::task::spawn_blocking(move || {
        let digest = backup_digest(&name).ok_or_else(|| "Invalid app backup name".to_string())?;
        let path = ensure_backup_root(&resolve_app_data_dir())?.join(&name);
        let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.len() > APP_BACKUP_LIMIT as u64 {
            return Err("Invalid app backup file".to_string());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path).map_err(|e| e.to_string())?.take(APP_BACKUP_LIMIT as u64 + 1)
            .read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if bytes.len() > APP_BACKUP_LIMIT || super::sync::sha256_bytes(&bytes) != digest {
            return Err("App backup is corrupt".to_string());
        }
        Ok(Response::new(bytes))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn fs_get_app_paths(app: tauri::AppHandle) -> Result<AppPathsInfo, String> {
    let config_dir = std::env::var("LINDEN_APP_CONFIG_DIR").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        app.path().app_config_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    });
    let data_dir = std::env::var("LINDEN_APP_DATA_DIR").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        app.path().app_data_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    });
    let cache_dir = app.path().app_cache_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let documents_dir = app.path().document_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    
    let snapshot_dir = crate::commands::mupdf::native_snapshot_dir_public(&app)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| {
            let root = if cfg!(target_os = "android") && !data_dir.is_empty() {
                Path::new(&data_dir)
            } else {
                Path::new(&cache_dir)
            };
            root.join("pdf-native").to_string_lossy().to_string()
        });

    let webview_profile_dir = std::env::var("WEBVIEW2_USER_DATA_FOLDER")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Path::new(&data_dir).join("EBWebView").to_string_lossy().to_string());
    
    let indexeddb_dir = Path::new(&webview_profile_dir)
        .join("Default")
        .join("IndexedDB")
        .to_string_lossy()
        .to_string();

    Ok(AppPathsInfo {
        config_dir,
        data_dir,
        cache_dir,
        snapshot_dir,
        documents_dir,
        webview_profile_dir,
        indexeddb_dir,
    })
}

pub(crate) fn normalize_windows_explorer_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let without_verbatim = trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{}", rest))
        .unwrap_or_else(|| trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed).to_string());
    without_verbatim.replace('/', "\\").replace('"', "")
}

#[tauri::command]
pub fn fs_open_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let normalized = normalize_windows_explorer_path(&path);
        if normalized.is_empty() {
            return Err("Empty path".to_string());
        }
        let p = Path::new(&normalized);
        if p.is_file() {
            let _ = Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", normalized))
                .spawn();
        } else {
            let _ = Command::new("explorer")
                .raw_arg(format!("\"{}\"", normalized))
                .spawn();
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_backup_rotates_only_verified_snapshots() {
        let app = std::env::temp_dir().join(format!("linden-backup-test-{}", std::process::id()));
        let root = ensure_backup_root(&app).unwrap();
        assert!(save_app_backup(&root, b"invalid", "invalid").is_err());
        for value in 0..7 {
            let bytes = [value];
            let hash = super::super::sync::sha256_bytes(&bytes);
            save_app_backup(&root, &bytes, &hash).unwrap();
        }
        let entries = list_backup_entries(&root).unwrap();
        assert_eq!(entries.len(), 5);
        assert_eq!(std::fs::read(root.join(&entries[0].name)).unwrap(), [6]);
        for entry in entries {
            std::fs::remove_file(root.join(entry.name)).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
        std::fs::remove_dir(app).unwrap();
    }

    #[test]
    fn test_normalize_windows_explorer_path() {
        assert_eq!(
            normalize_windows_explorer_path(r#" "C:/Users/Alice/My Books, Vol 1/book.pdf" "#),
            r"C:\Users\Alice\My Books, Vol 1\book.pdf"
        );
        assert_eq!(
            normalize_windows_explorer_path(r"\\?\D:\Library\sub/test.epub"),
            r"D:\Library\sub\test.epub"
        );
        assert_eq!(
            normalize_windows_explorer_path(r"\\?\UNC\server\share/book.pdf"),
            r"\\server\share\book.pdf"
        );
    }

    #[test]
    fn test_resolve_app_data_dir_never_returns_relative_dot() {
        let dir = resolve_app_data_dir();
        assert_ne!(dir, PathBuf::from("."));
        assert!(dir.is_absolute());
    }

    #[test]
    fn test_scan_folder_sync_handles_normal_files_and_skips_symlinks() {
        let base = std::env::temp_dir().join(format!("linden_test_scan_{}", std::process::id()));
        let sub = base.join("sub");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(base.join("a.epub"), b"epub").unwrap();
        std::fs::write(sub.join("b.pdf"), b"pdf").unwrap();

        #[cfg(target_os = "windows")]
        let _ = std::os::windows::fs::symlink_dir(&base, sub.join("loop_link"));
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(&base, sub.join("loop_link"));

        let res = scan_folder_sync(base.to_str().unwrap(), Some(10)).unwrap();
        assert_eq!(res.files.len(), 2);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_authorize_write_path_enforces_roots_extensions_and_traversal() {
        let base = std::env::temp_dir().join(format!("linden_auth_test_{}", std::process::id()));
        let unauthorized = std::env::temp_dir().join(format!("linden_unauth_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&unauthorized);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&unauthorized).unwrap();

        register_authorized_write_dir(&base);

        // Authorized directory + safe extension succeeds
        let ok_target = base.join("backup.json");
        assert!(authorize_write_path(ok_target.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok());

        // Disallowed executable extension is blocked even in authorized directory
        let exe_target = base.join("evil.exe");
        assert!(authorize_write_path(exe_target.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());

        // Parent traversal is blocked
        let traversal = format!("{}/../escape.json", base.display());
        assert!(authorize_write_path(&traversal, ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());

        // Unauthorized directory is blocked
        let bad_target = unauthorized.join("notes.md");
        assert!(authorize_write_path(bad_target.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());

        // Explicitly registered exact save path succeeds
        register_authorized_save_path(&bad_target);
        assert!(authorize_write_path(bad_target.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok());

        // Device namespace and globalroot paths are blocked
        assert!(authorize_write_path(r"\\?\GLOBALROOT\Device\HarddiskVolume1\evil.json", ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());
        assert!(authorize_write_path(r"\\.\PhysicalDrive0\evil.json", ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());

        // Sibling prefix collision directory must remain blocked
        let sibling_prefix = std::env::temp_dir().join(format!("linden_auth_test_{}_evil", std::process::id()));
        std::fs::create_dir_all(&sibling_prefix).unwrap();
        let sibling_target = sibling_prefix.join("leak.json");
        assert!(authorize_write_path(sibling_target.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());

        // Replacing active sync directory clears previously synced root
        let outside_sync_a = std::env::temp_dir().join(format!("linden_sync_a_{}", std::process::id()));
        let outside_sync_b = std::env::temp_dir().join(format!("linden_sync_b_{}", std::process::id()));
        std::fs::create_dir_all(&outside_sync_a).unwrap();
        std::fs::create_dir_all(&outside_sync_b).unwrap();
        set_authorized_sync_dir(Some(&outside_sync_a));
        assert!(authorize_write_path(outside_sync_a.join("linden_sync_data.json").to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok());
        set_authorized_sync_dir(Some(&outside_sync_b));
        assert!(authorize_write_path(outside_sync_a.join("linden_sync_data.json").to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_err());
        assert!(authorize_write_path(outside_sync_b.join("linden_sync_data.json").to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok());
        set_authorized_sync_dir(None);

        #[cfg(target_os = "windows")]
        {
            // Windows casing mismatch against authorized root and exact save path must succeed
            let sub_mixed = base.join("SubFolder");
            std::fs::create_dir_all(&sub_mixed).unwrap();
            let upper_target = sub_mixed.to_string_lossy().to_uppercase() + "\\MixedCase.JSON";
            assert!(authorize_write_path(&upper_target, ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok());
        }

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&unauthorized);
        let _ = std::fs::remove_dir_all(&sibling_prefix);
        let _ = std::fs::remove_dir_all(&outside_sync_a);
        let _ = std::fs::remove_dir_all(&outside_sync_b);
    }

    #[test]
    fn test_read_path_file_identity_tracks_size_and_file_id() {
        let base = std::env::temp_dir().join(format!("linden_ident_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let file_path = base.join("sample.pdf");
        std::fs::write(&file_path, b"%PDF-1.4\nhello world").unwrap();
        let ident = read_path_file_identity(&file_path, None);
        assert_eq!(ident.size, 20);
        assert!(ident.mtime_ms > 0);
        assert!(ident.file_id.is_some());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_validate_non_root_dir_and_sidecar_authorization() {
        #[cfg(target_os = "windows")]
        {
            assert!(validate_non_root_dir(Path::new(r"C:\")).is_err());
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert!(validate_non_root_dir(Path::new("/")).is_err());
        }

        let base = std::env::temp_dir().join(format!("linden_sidecar_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let canon = validate_non_root_dir(&base).expect("non-root temp directory should validate");
        set_authorized_sidecar_dir(Some(&canon));

        let md_path = base.join("BookNotes.md");
        assert!(
            authorize_write_path(md_path.to_str().unwrap(), ALLOWED_TEXT_WRITE_EXTENSIONS).is_ok(),
            "markdown write under authorized sidecar dir should succeed"
        );
        assert!(
            authorize_write_path(
                base.join("payload.exe").to_str().unwrap(),
                ALLOWED_TEXT_WRITE_EXTENSIONS
            )
            .is_err(),
            "executable extension under sidecar dir must still be rejected"
        );

        set_authorized_sidecar_dir(None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_validate_safe_path_syntax_rejects_traversal_and_device_paths() {
        assert!(validate_safe_path_syntax("").is_err());
        assert!(validate_safe_path_syntax("../secret.epub").is_err());
        assert!(validate_safe_path_syntax("/tmp/../etc/passwd").is_err());
        assert!(validate_safe_path_syntax("/tmp/bad\0book.epub").is_err());
        assert!(validate_safe_path_syntax(r"\\.\PhysicalDrive0").is_err());
        assert!(validate_safe_path_syntax(r"\??\C:\Windows\System32\cmd.exe").is_err());
        assert!(validate_safe_path_syntax(r"\\?\GLOBALROOT\Device\HarddiskVolume1\x.pdf").is_err());

        let base = std::env::temp_dir().join(format!("linden_syntax_test_{}", std::process::id()));
        let sample = base.join("nested").join("book.epub");
        assert!(validate_safe_path_syntax(sample.to_str().unwrap()).is_ok());
    }

    #[test]
    fn test_authorize_read_path_and_dir_enforces_boundary() {
        let base = std::env::temp_dir().join(format!("linden_read_auth_ok_{}", std::process::id()));
        let unauth = std::env::temp_dir().join(format!("linden_read_auth_deny_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&unauth);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&unauth).unwrap();

        let allowed_book = base.join("allowed.epub");
        let picked_book = unauth.join("picked.pdf");
        let unpicked_book = unauth.join("secret.epub");
        let bad_ext_file = base.join("notes.json");
        std::fs::write(&allowed_book, b"PK\x03\x04").unwrap();
        std::fs::write(&picked_book, b"%PDF-1.7\n").unwrap();
        std::fs::write(&unpicked_book, b"PK\x03\x04").unwrap();
        std::fs::write(&bad_ext_file, b"{}").unwrap();

        // Initially unauthorized folder & file are denied
        assert!(authorize_read_dir(unauth.to_str().unwrap()).is_err());
        assert!(authorize_read_path(unpicked_book.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_err());
        assert!(authorize_read_path(picked_book.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_err());

        // Registered read folder authorizes books inside it, but still enforces extension allowlist
        register_authorized_read_dir(&base);
        assert!(authorize_read_dir(base.to_str().unwrap()).is_ok());
        assert!(authorize_read_path(allowed_book.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_ok());
        assert!(authorize_read_path(bad_ext_file.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_err());
        assert!(authorize_read_path(bad_ext_file.to_str().unwrap(), None).is_ok());

        // Exact registered file succeeds without exposing sibling files in same folder
        register_authorized_read_path(&picked_book);
        assert!(authorize_read_path(picked_book.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_ok());
        assert!(authorize_read_path(unpicked_book.to_str().unwrap(), Some(SUPPORTED_EXTENSIONS)).is_err());

        // Traversal and symlink bypass attempts are denied
        let trav = format!("{}/../{}", base.display(), "secret.epub");
        assert!(authorize_read_path(&trav, Some(SUPPORTED_EXTENSIONS)).is_err());

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&unauth);
    }
}
