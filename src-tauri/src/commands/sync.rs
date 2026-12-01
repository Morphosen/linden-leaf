use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use crate::commands::security::{decrypt_password, encrypt_password, is_allowed_server_url};
use crate::commands::{is_en_locale, l10n};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    pub enabled: Option<bool>,
    pub server_type: Option<String>,
    pub server_url: Option<String>,
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub has_password: Option<bool>,
    #[serde(default)]
    pub _pwd_encrypted: Option<bool>,
    pub remote_dir: Option<String>,
    pub auto_sync_on_startup: Option<bool>,
    pub auto_sync_on_book_close: Option<bool>,
    pub last_sync_time: Option<serde_json::Value>,
    pub last_sync_status: Option<serde_json::Value>,
    #[serde(default)]
    pub last_synced_endpoint: Option<String>,
    #[serde(default)]
    pub last_sync_summary: Option<serde_json::Value>,
    #[serde(default)]
    pub has_oauth_token: Option<bool>,
    #[serde(default)]
    pub credential_origin: Option<String>,
    #[serde(default)]
    pub provider_type: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub disable_auto_sync: Option<bool>,
    #[serde(default)]
    pub confirmed_endpoint: Option<String>,
    #[serde(default)]
    pub confirmed_endpoints: Option<Vec<String>>,
    #[serde(default)]
    pub requires_review: Option<bool>,
    #[serde(default)]
    pub include_user_files: Option<bool>,
    #[serde(default)]
    pub sync_protocol: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RemoteSyncResponse {
    pub success: bool,
    pub exists: bool,
    pub data: Option<serde_json::Value>,
    pub etag: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SaveRemoteResponse {
    pub success: bool,
    pub etag: Option<String>,
    #[serde(rename = "isConflict")]
    pub is_conflict: Option<bool>,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct BookBinaryResponse {
    pub success: bool,
    #[serde(rename = "fileName")]
    pub file_name: Option<String>,
    pub size: Option<usize>,
    pub buffer: Option<Vec<u8>>,
    pub error: Option<String>,
}

fn get_sync_config_path() -> PathBuf {
    let mut dir = crate::commands::fs::resolve_app_data_dir();
    let _ = fs::create_dir_all(&dir);
    dir.push("sync-config.json");
    dir
}

#[tauri::command]
pub fn sync_get_config() -> SyncConfig {
    let disable_sync = std::env::var("LINDEN_DISABLE_AUTO_SYNC")
        .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
        .unwrap_or(false)
        || std::env::var("DISABLE_AUTO_SYNC")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or(false);

    let path = get_sync_config_path();
    if let Ok(content) = fs::read_to_string(&path) {
        if let Ok(mut cfg) = serde_json::from_str::<SyncConfig>(&content) {
            let has_pwd = cfg.password.as_ref().map(|p| !p.is_empty()).unwrap_or(false);
            cfg.has_password = Some(has_pwd);
            cfg.password = Some(String::new()); // Never leak plaintext password to renderer
            crate::commands::fs::set_authorized_sync_dir(
                cfg.folder_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(Path::new),
            );
            if disable_sync {
                cfg.disable_auto_sync = Some(true);
            }
            return cfg;
        }
    }
    SyncConfig {
        enabled: Some(false),
        server_type: Some("jianguoyun".to_string()),
        server_url: Some("https://dav.jianguoyun.com/dav/".to_string()),
        username: Some(String::new()),
        password: Some(String::new()),
        has_password: Some(false),
        _pwd_encrypted: Some(false),
        remote_dir: Some("LindenLeaf".to_string()),
        auto_sync_on_startup: Some(true),
        auto_sync_on_book_close: Some(true),
        last_sync_time: None,
        last_sync_status: None,
        last_synced_endpoint: None,
        last_sync_summary: None,
        has_oauth_token: None,
        credential_origin: None,
        provider_type: Some("webdav".to_string()),
        folder_path: None,
        account_id: None,
        client_id: None,
        disable_auto_sync: if disable_sync { Some(true) } else { None },
        confirmed_endpoint: None,
        confirmed_endpoints: None,
        requires_review: None,
        include_user_files: None,
        sync_protocol: Some("sck_v3".to_string()),
        locale: None,
    }
}

// Internal-only helper: never expose raw WebDAV password over IPC to renderer
pub(crate) fn sync_reveal_password(#[allow(unused)] app_handle: tauri::AppHandle) -> String {
    #[cfg(target_os = "android")]
    {
        if let Ok(Some(secret)) = crate::commands::android::android_keystore_load(app_handle.clone(), "sync_webdav_password".to_string()) {
            if !secret.is_empty() {
                return secret;
            }
        }
    }
    let path = get_sync_config_path();
    if let Ok(content) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<SyncConfig>(&content) {
            if let Some(pwd) = cfg.password {
                if pwd.starts_with("__keystore:") {
                    #[cfg(target_os = "android")]
                    {
                        if let Ok(Some(secret)) = crate::commands::android::android_keystore_load(app_handle, "sync_webdav_password".to_string()) {
                            return secret;
                        }
                    }
                    return String::new();
                }
                if cfg._pwd_encrypted.unwrap_or(false) {
                    return decrypt_password(&pwd).unwrap_or_default();
                }
                return pwd;
            }
        }
    }
    String::new()
}

#[tauri::command]
pub fn sync_save_config(#[allow(unused)] app_handle: tauri::AppHandle, mut config: SyncConfig) -> bool {
    let path = get_sync_config_path();
    let existing_raw = fs::read_to_string(&path).ok();
    let existing_cfg: Option<SyncConfig> = existing_raw.and_then(|s| serde_json::from_str(&s).ok());

    let next_sync_dir = config
        .folder_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(folder) = next_sync_dir {
        let folder_path = Path::new(folder);
        let matches_existing = existing_cfg
            .as_ref()
            .and_then(|ext| ext.folder_path.as_deref())
            .map(str::trim)
            .is_some_and(|prev| {
                if prev.is_empty() {
                    return false;
                }
                #[cfg(target_os = "windows")]
                {
                    prev.eq_ignore_ascii_case(folder)
                }
                #[cfg(not(target_os = "windows"))]
                {
                    prev == folder
                }
            });
        if matches_existing || crate::commands::fs::is_authorized_write_dir(folder_path) {
            crate::commands::fs::set_authorized_sync_dir(Some(folder_path));
        } else {
            return false;
        }
    } else {
        crate::commands::fs::set_authorized_sync_dir(None);
    }

    if let Some(ref ext) = existing_cfg {
        if config.last_synced_endpoint.is_none() {
            config.last_synced_endpoint = ext.last_synced_endpoint.clone();
        }
        if config.last_sync_summary.is_none() {
            config.last_sync_summary = ext.last_sync_summary.clone();
        }
        if config.has_oauth_token.is_none() {
            config.has_oauth_token = ext.has_oauth_token;
        }
        if config.last_sync_time.is_none() {
            config.last_sync_time = ext.last_sync_time.clone();
        }
        if config.last_sync_status.is_none() {
            config.last_sync_status = ext.last_sync_status.clone();
        }
    }

    // Preserve existing password if new one is empty
    if config.password.as_deref().unwrap_or("").is_empty() {
        if let Some(ref ext) = existing_cfg {
            config.password = ext.password.clone();
            config._pwd_encrypted = ext._pwd_encrypted;
            config.credential_origin = ext.credential_origin.clone();
        }
    } else if let Some(ref plain) = config.password {
        #[cfg(target_os = "android")]
        {
            match crate::commands::android::android_keystore_store(app_handle, "sync_webdav_password".to_string(), plain.clone()) {
                Ok(true) => {
                    config.password = Some("__keystore:sync_webdav_password__".to_string());
                    config._pwd_encrypted = Some(true);
                    let s_url = config.server_url.as_deref().unwrap_or("https://dav.jianguoyun.com/dav/");
                    if let Ok(parsed) = reqwest::Url::parse(s_url) {
                        config.credential_origin = Some(parsed.origin().ascii_serialization());
                    }
                }
                _ => return false,
            }
        }
        #[cfg(not(target_os = "android"))]
        {
            match encrypt_password(plain) {
                Ok(enc) => {
                    config.password = Some(enc);
                    config._pwd_encrypted = Some(true);
                    // Bind saved credential to target server origin
                    let s_url = config.server_url.as_deref().unwrap_or("https://dav.jianguoyun.com/dav/");
                    if let Ok(parsed) = reqwest::Url::parse(s_url) {
                        config.credential_origin = Some(parsed.origin().ascii_serialization());
                    }
                }
                Err(_) => {
                    // S1: Encryption failed: fail fast and do NOT save config or write plain text
                    return false;
                }
            }
        }
    }

    if let Ok(json) = serde_json::to_string_pretty(&config) {
        return fs::write(&path, json).is_ok();
    }
    false
}

// S4: Validate that a book filename is a single safe path segment
pub fn validate_book_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Book filename cannot be empty".to_string());
    }
    if trimmed.len() > 255 {
        return Err(format!("Book filename exceeds maximum length of 255 characters (length: {})", trimmed.len()));
    }
    // Reject any path separators, traversal dots, control characters, or URL encoding markers
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('%')
        || trimmed.contains('?') || trimmed.contains('#')
        || trimmed.contains('\0') || trimmed.contains(':')
        || trimmed.contains('*') || trimmed.contains('"')
        || trimmed.contains('<') || trimmed.contains('>')
        || trimmed.contains('|')
    {
        return Err(format!("Book filename contains disallowed characters or path separators: '{}'", name));
    }
    if trimmed == "." || trimmed == ".." || trimmed.starts_with('.') {
        return Err(format!("Book filename cannot be or start with a dot segment: '{}'", name));
    }
    Ok(trimmed.to_string())
}

// S4 & S5: Construct safe WebDAV target URL without escaping remote directory
pub fn get_sync_url(config: &SyncConfig, sub_path: &str) -> Result<reqwest::Url, String> {
    let saved_cfg = if config.server_url.as_deref().unwrap_or("").is_empty() {
        Some(sync_get_config())
    } else {
        None
    };
    let base_str = config.server_url.as_deref().filter(|s| !s.is_empty())
        .or_else(|| saved_cfg.as_ref().and_then(|c| c.server_url.as_deref()))
        .unwrap_or("https://dav.jianguoyun.com/dav/");

    let base_url = reqwest::Url::parse(base_str)
        .map_err(|e| format!("Invalid base WebDAV server URL '{}': {}", base_str, e))?;

    is_allowed_server_url(&base_url)?;

    let dir_str = config.remote_dir.as_deref().filter(|s| !s.is_empty())
        .or_else(|| saved_cfg.as_ref().and_then(|c| c.remote_dir.as_deref()))
        .unwrap_or("LindenLeaf");

    let clean_dir = dir_str.trim().trim_matches('/');
    if clean_dir.contains("..") || clean_dir.contains('\\') || clean_dir.contains('%') {
        return Err(format!("Invalid remote directory: '{}'", dir_str));
    }

    let base_path = base_url.path().trim_end_matches('/').to_string();

    let mut segments = Vec::new();
    if !clean_dir.is_empty() {
        for seg in clean_dir.split('/') {
            let s = seg.trim();
            if !s.is_empty() {
                if s == "." || s == ".." {
                    return Err(format!("Directory segment cannot be dot: '{}'", s));
                }
                segments.push(s.to_string());
            }
        }
    }

    let sub_clean = sub_path.trim().trim_matches('/');
    if !sub_clean.is_empty() {
        for seg in sub_clean.split('/') {
            let s = seg.trim();
            if !s.is_empty() {
                if s == "." || s == ".." {
                    return Err(format!("Path segment cannot be dot: '{}'", s));
                }
                segments.push(s.to_string());
            }
        }
    }

    let mut final_url = base_url.clone();
    {
        let mut path_segs = final_url.path_segments_mut().map_err(|_| "Cannot mutate URL path segments".to_string())?;
        path_segs.pop_if_empty();
        for seg in &segments {
            path_segs.push(seg);
        }
    }

    // Security invariant: final URL origin MUST match base URL origin
    if final_url.origin() != base_url.origin() {
        return Err(format!(
            "URL security check failed: constructed URL origin '{}' differs from base origin '{}'",
            final_url.origin().ascii_serialization(),
            base_url.origin().ascii_serialization()
        ));
    }

    // Security invariant: final URL path MUST start with expected base path
    if !final_url.path().starts_with(&base_path) {
        return Err(format!(
            "URL security check failed: constructed path '{}' escaped base path '{}'",
            final_url.path(),
            base_path
        ));
    }

    Ok(final_url)
}

// S5: Origin verification for credentials
fn verify_credential_origin(config: &SyncConfig, saved_cfg: &SyncConfig) -> Result<(), String> {
    if let Some(ref req_url) = config.server_url {
        let trimmed = req_url.trim();
        if !trimmed.is_empty() {
            let parsed_req = reqwest::Url::parse(trimmed)
                .map_err(|e| format!("Invalid target server URL '{}': {}", trimmed, e))?;
            let req_origin = parsed_req.origin().ascii_serialization();

            let saved_origin = saved_cfg.credential_origin.clone()
                .or_else(|| {
                    saved_cfg.server_url.as_deref().and_then(|s| {
                        reqwest::Url::parse(s.trim()).ok().map(|u| u.origin().ascii_serialization())
                    })
                })
                .unwrap_or_else(|| "https://dav.jianguoyun.com".to_string());

            if req_origin != saved_origin {
                return Err(format!(
                    "Target server origin '{}' does not match saved credentials origin '{}'. Please provide credentials explicitly for the new server.",
                    req_origin, saved_origin
                ));
            }
        }
    }
    Ok(())
}

fn get_credentials(#[allow(unused)] app_handle: Option<&tauri::AppHandle>, config: &SyncConfig) -> Result<(String, String), String> {
    let saved_cfg = sync_get_config();
    let user = match config.username {
        Some(ref u) if !u.is_empty() => u.clone(),
        _ => saved_cfg.username.clone().unwrap_or_default(),
    };

    let pass = if let Some(ref p) = config.password {
        if !p.is_empty() && !p.starts_with("__keystore:") {
            p.clone()
        } else {
            verify_credential_origin(config, &saved_cfg)?;
            if let Some(handle) = app_handle {
                sync_reveal_password(handle.clone())
            } else {
                #[cfg(target_os = "windows")]
                {
                    if let Some(pwd) = saved_cfg.password {
                        if saved_cfg._pwd_encrypted.unwrap_or(false) {
                            decrypt_password(&pwd).unwrap_or_default()
                        } else {
                            pwd
                        }
                    } else {
                        String::new()
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    String::new()
                }
            }
        }
    } else {
        verify_credential_origin(config, &saved_cfg)?;
        if let Some(handle) = app_handle {
            sync_reveal_password(handle.clone())
        } else {
            #[cfg(target_os = "windows")]
            {
                if let Some(pwd) = saved_cfg.password {
                    if saved_cfg._pwd_encrypted.unwrap_or(false) {
                        decrypt_password(&pwd).unwrap_or_default()
                    } else {
                        pwd
                    }
                } else {
                    String::new()
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                String::new()
            }
        }
    };

    Ok((user, pass))
}

fn create_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("Too many redirects (max 5)");
        }
        if let Some(prev) = attempt.previous().last() {
            if prev.scheme() == "https" && attempt.url().scheme() == "http" {
                return attempt.error("Disallowed insecure downgrade redirect from HTTPS to HTTP");
            }
            if prev.origin() != attempt.url().origin() {
                return attempt.error("Disallowed cross-origin redirect");
            }
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))
}

// S3: Response body reader with strict size limit and streaming accumulation
async fn read_response_body_limited(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(content_length) = response.content_length() {
        if content_length > max_bytes as u64 {
            return Err(format!(
                "Content length ({} bytes) exceeds maximum permitted limit ({} bytes)",
                content_length, max_bytes
            ));
        }
    }

    let mut buffer = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| format!("Network read error: {}", e))? {
        if buffer.len() + chunk.len() > max_bytes {
            return Err(format!(
                "Response body exceeded maximum permitted limit of {} bytes",
                max_bytes
            ));
        }
        buffer.extend_from_slice(&chunk);
    }

    Ok(buffer)
}

async fn ensure_remote_dir(client: &reqwest::Client, dir_url: &reqwest::Url, user: &str, pass: &str) {
    let mut url_str = dir_url.to_string();
    if !url_str.ends_with('/') {
        url_str.push('/');
    }
    let _ = client
        .request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), &url_str)
        .basic_auth(user, Some(pass))
        .send()
        .await;
}

#[tauri::command]
pub async fn sync_test_connection(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
) -> Result<serde_json::Value, String> {
    let client = create_http_client(10)?;

    let target_url = if let Some(ref url) = config.server_url {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            let u = reqwest::Url::parse(trimmed).map_err(|e| format!("Invalid server URL: {}", e))?;
            is_allowed_server_url(&u)?;
            u
        } else {
            get_sync_url(&config, "")?
        }
    } else {
        get_sync_url(&config, "")?
    };

    let (user, pass) = get_credentials(Some(&app_handle), &config)?;

    let res = client
        .request(reqwest::Method::from_bytes(b"PROPFIND").unwrap(), target_url.as_str())
        .basic_auth(&user, Some(&pass))
        .header("Depth", "0")
        .send()
        .await;

    let en = is_en_locale(config.locale.as_deref());
    match res {
        Ok(r) if r.status().is_success() || r.status().as_u16() == 207 => {
            if let Ok(dir_url) = get_sync_url(&config, "") {
                ensure_remote_dir(&client, &dir_url, &user, &pass).await;
            }
            Ok(serde_json::json!({
                "success": true,
                "message": l10n(
                    en,
                    "连接 WebDAV 服务器成功！远程应用目录已就绪。",
                    "Connected to WebDAV server! Remote application directory is ready."
                )
            }))
        }
        Ok(r) if r.status().as_u16() == 401 || r.status().as_u16() == 403 => {
            Ok(serde_json::json!({
                "success": false,
                "error": l10n(
                    en,
                    "认证失败：请检查坚果云/WebDAV账号与应用授权密码",
                    "Authentication failed: please check your WebDAV account and app password."
                )
            }))
        }
        Ok(r) => Ok(serde_json::json!({
            "success": false,
            "error": format!("HTTP {}", r.status().as_u16())
        })),
        Err(e) => Ok(serde_json::json!({
            "success": false,
            "error": e.to_string()
        })),
    }
}

#[tauri::command]
pub async fn sync_fetch_remote(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
) -> Result<RemoteSyncResponse, String> {
    let client = match create_http_client(15) {
        Ok(c) => c,
        Err(e) => return Ok(RemoteSyncResponse {
            success: false,
            exists: false,
            data: None,
            etag: None,
            error: Some(e),
        }),
    };

    let url = match get_sync_url(&config, "linden_sync_data.json") {
        Ok(u) => u,
        Err(e) => return Ok(RemoteSyncResponse {
            success: false,
            exists: false,
            data: None,
            etag: None,
            error: Some(e),
        }),
    };

    let (user, pass) = match get_credentials(Some(&app_handle), &config) {
        Ok(c) => c,
        Err(e) => return Ok(RemoteSyncResponse {
            success: false,
            exists: false,
            data: None,
            etag: None,
            error: Some(e),
        }),
    };

    match client.get(url.as_str()).basic_auth(user, Some(pass)).send().await {
        Ok(res) if res.status().is_success() => {
            let etag = res.headers().get("etag").and_then(|h| h.to_str().ok()).map(|s| s.to_string());
            // Hard limit: 20 MB for sync JSON state
            match read_response_body_limited(res, 20 * 1024 * 1024).await {
                Ok(bytes) => {
                    match serde_json::from_slice::<serde_json::Value>(&bytes) {
                        Ok(data) => Ok(RemoteSyncResponse {
                            success: true,
                            exists: true,
                            data: Some(data),
                            etag,
                            error: None,
                        }),
                        Err(e) => Ok(RemoteSyncResponse {
                            success: false,
                            exists: true,
                            data: None,
                            etag: None,
                            error: Some(format!("Failed to parse sync state JSON: {}", e)),
                        }),
                    }
                }
                Err(e) => Ok(RemoteSyncResponse {
                    success: false,
                    exists: true,
                    data: None,
                    etag: None,
                    error: Some(format!("Sync state download exceeded size limit: {}", e)),
                }),
            }
        }
        Ok(res) if res.status().as_u16() == 404 => Ok(RemoteSyncResponse {
            success: true,
            exists: false,
            data: None,
            etag: None,
            error: None,
        }),
        Ok(res) => Ok(RemoteSyncResponse {
            success: false,
            exists: false,
            data: None,
            etag: None,
            error: Some(format!("HTTP {}", res.status().as_u16())),
        }),
        Err(e) => Ok(RemoteSyncResponse {
            success: false,
            exists: false,
            data: None,
            etag: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn sync_save_remote(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
    data: serde_json::Value,
    etag: Option<String>,
    summary_markdown: Option<String>,
) -> Result<SaveRemoteResponse, String> {
    let client = match create_http_client(20) {
        Ok(c) => c,
        Err(e) => return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(e),
        }),
    };

    let url = match get_sync_url(&config, "linden_sync_data.json") {
        Ok(u) => u,
        Err(e) => return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(e),
        }),
    };

    let dir_url = match get_sync_url(&config, "") {
        Ok(u) => u,
        Err(e) => return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(e),
        }),
    };

    let (user, pass) = match get_credentials(Some(&app_handle), &config) {
        Ok(c) => c,
        Err(e) => return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(e),
        }),
    };

    ensure_remote_dir(&client, &dir_url, &user, &pass).await;

    let body = match serde_json::to_string(&data) {
        Ok(b) => b,
        Err(e) => return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(e.to_string()),
        }),
    };

    let en = is_en_locale(config.locale.as_deref());
    const MAX_SYNC_PAYLOAD_BYTES: usize = 20 * 1024 * 1024;
    if body.len() > MAX_SYNC_PAYLOAD_BYTES {
        return Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: None,
            error: Some(sync_payload_too_large_msg(en, body.len())),
        });
    }

    let mut req = client.put(url.as_str()).basic_auth(&user, Some(&pass)).header("Content-Type", "application/json");
    if let Some(ref tag) = etag {
        if !tag.is_empty() && !tag.starts_with("W/") {
            req = req.header("If-Match", tag.as_str());
        }
    } else {
        req = req.header("If-None-Match", "*");
    }

    match req.body(body).send().await {
        Ok(res) if res.status().is_success() => {
            let new_etag = res.headers().get("etag").and_then(|h| h.to_str().ok()).map(|s| s.to_string());
            
            // Upload summary markdown if provided (non-blocking for overall sync status)
            if let Some(ref md_text) = summary_markdown {
                if let Ok(md_url) = get_sync_url(&config, "LindenLeaf_Reading_Notes_and_Stats.md") {
                    let md_req = client
                        .put(md_url.as_str())
                        .basic_auth(&user, Some(&pass))
                        .header("Content-Type", "text/markdown; charset=utf-8")
                        .body(md_text.clone());
                    if let Err(e) = md_req.send().await {
                        eprintln!("[sync_save_remote] Failed to upload summary markdown: {}", e);
                    }
                }
            }

            Ok(SaveRemoteResponse {
                success: true,
                etag: new_etag,
                is_conflict: Some(false),
                error: None,
            })
        }
        Ok(res) if res.status().as_u16() == 412 => Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: Some(true),
            error: Some("Conflict (HTTP 412 Precondition Failed)".to_string()),
        }),
        Ok(res) => Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: Some(false),
            error: Some(format!("HTTP {}", res.status().as_u16())),
        }),
        Err(e) => Ok(SaveRemoteResponse {
            success: false,
            etag: None,
            is_conflict: Some(false),
            error: Some(e.to_string()),
        }),
    }
}

const MAX_BOOK_BINARY_BYTES: usize = 300 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadBookBinaryMeta {
    config: SyncConfig,
    #[serde(alias = "file_name")]
    file_name: String,
}

fn decode_upload_meta_header(raw_header: &str) -> Result<UploadBookBinaryMeta, String> {
    use base64::Engine as _;
    let trimmed = raw_header.trim();
    if trimmed.is_empty() {
        return Err("Missing x-linden-upload-meta header".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid x-linden-upload-meta Base64 encoding: {e}"))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| format!("Invalid x-linden-upload-meta JSON payload: {e}"))
}

fn sanitize_webdav_content_type(content_type: Option<&str>) -> Result<String, String> {
    let raw = content_type.unwrap_or("text/plain; charset=utf-8").trim();
    if raw.is_empty() {
        return Ok("text/plain; charset=utf-8".to_string());
    }
    if raw.len() > 128
        || !raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '+' | '.' | '-' | ';' | '=' | ' '))
    {
        return Err("Invalid WebDAV Content-Type header".to_string());
    }
    Ok(raw.to_string())
}

#[tauri::command]
pub async fn sync_webdav_read_text_file(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
) -> Result<serde_json::Value, String> {
    const MAX_WEBDAV_TEXT_BYTES: usize = 20 * 1024 * 1024;
    let safe_file_name = validate_book_filename(&file_name)?;
    let url = get_sync_url(&config, &safe_file_name)?;
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(30)?;

    let res = client
        .get(url.as_str())
        .basic_auth(&user, Some(&pass))
        .send()
        .await
        .map_err(|e| format!("Network error reading remote file '{}': {}", safe_file_name, e))?;

    let status = res.status().as_u16();
    if status == 404 || status == 410 {
        return Ok(serde_json::json!({
            "exists": false,
            "content": "",
            "etag": serde_json::Value::Null
        }));
    }
    if status == 401 || status == 403 {
        return Ok(serde_json::json!({
            "error": format!("WebDAV authentication failed ({})", status)
        }));
    }
    if !res.status().is_success() {
        return Ok(serde_json::json!({
            "error": format!("WebDAV HTTP error ({})", status)
        }));
    }

    let etag = res
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let bytes = read_response_body_limited(res, MAX_WEBDAV_TEXT_BYTES).await?;
    let content = String::from_utf8(bytes)
        .map_err(|e| format!("Remote file '{}' is not valid UTF-8 text: {}", safe_file_name, e))?;

    Ok(serde_json::json!({
        "exists": true,
        "content": content,
        "etag": etag
    }))
}

#[tauri::command]
pub async fn sync_webdav_write_text_file(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
    content: String,
    content_type: Option<String>,
    etag: Option<String>,
) -> Result<serde_json::Value, String> {
    const MAX_WEBDAV_TEXT_BYTES: usize = 20 * 1024 * 1024;
    let safe_file_name = validate_book_filename(&file_name)?;
    if content.len() > MAX_WEBDAV_TEXT_BYTES {
        return Err(format!(
            "Text payload exceeds maximum permitted limit of {} bytes",
            MAX_WEBDAV_TEXT_BYTES
        ));
    }
    let ct = sanitize_webdav_content_type(content_type.as_deref())?;
    let url = get_sync_url(&config, &safe_file_name)?;
    let dir_url = get_sync_url(&config, "")?;
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(30)?;

    ensure_remote_dir(&client, &dir_url, &user, &pass).await;

    let mut req = client
        .put(url.as_str())
        .basic_auth(&user, Some(&pass))
        .header("Content-Type", ct);

    if let Some(tag) = etag.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        if tag.contains('\r') || tag.contains('\n') || tag.contains('\0') {
            return Err("Invalid If-Match ETag header".to_string());
        }
        req = req.header("If-Match", tag);
    }

    let res = req
        .body(content)
        .send()
        .await
        .map_err(|e| format!("Network error writing remote file '{}': {}", safe_file_name, e))?;

    let status = res.status().as_u16();
    if status == 412 {
        return Ok(serde_json::json!({
            "success": false,
            "isConflict": true
        }));
    }
    if status == 401 || status == 403 {
        return Ok(serde_json::json!({
            "success": false,
            "error": format!("WebDAV authentication failed ({})", status)
        }));
    }
    if !res.status().is_success() {
        return Ok(serde_json::json!({
            "success": false,
            "error": format!("WebDAV write failed ({})", status)
        }));
    }

    let new_etag = res
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    Ok(serde_json::json!({
        "success": true,
        "etag": new_etag
    }))
}

pub fn validate_sync_subpath(sub_path: &str) -> Result<String, String> {
    let trimmed = sub_path.trim().replace('\\', "/");
    let clean = trimmed.trim_matches('/');
    if clean.is_empty() || clean.len() > 512 {
        return Err("Invalid sync subpath length".to_string());
    }
    if clean.contains('\0')
        || clean.contains('%')
        || clean.contains('?')
        || clean.contains('#')
        || clean.contains(':')
        || clean.contains('*')
        || clean.contains('"')
        || clean.contains('<')
        || clean.contains('>')
        || clean.contains('|')
    {
        return Err(format!("Sync subpath contains disallowed characters: '{}'", sub_path));
    }
    let mut parts = Vec::new();
    for seg in clean.split('/') {
        let s = seg.trim();
        if s.is_empty() || s == "." || s == ".." || s.starts_with('.') {
            return Err(format!("Invalid sync subpath segment '{}'", s));
        }
        parts.push(s);
    }
    Ok(parts.join("/"))
}

async fn ensure_remote_dir_chain(
    client: &reqwest::Client,
    config: &SyncConfig,
    sub_dir: &str,
    user: &str,
    pass: &str,
) {
    if let Ok(root_url) = get_sync_url(config, "") {
        ensure_remote_dir(client, &root_url, user, pass).await;
    }
    let trimmed = sub_dir.trim().trim_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let mut acc = String::new();
    for seg in trimmed.split('/').filter(|s| !s.is_empty()) {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(seg);
        if let Ok(dir_url) = get_sync_url(config, &acc) {
            ensure_remote_dir(client, &dir_url, user, pass).await;
        }
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_xml_tag_value(block: &str, local_name: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let needle_close = format!("{}>", local_name.to_ascii_lowercase());
    let mut search_idx = 0;
    while let Some(lt) = lower[search_idx..].find('<') {
        let abs_lt = search_idx + lt;
        let rest = &lower[abs_lt + 1..];
        if rest.starts_with('/') {
            search_idx = abs_lt + 1;
            continue;
        }
        if let Some(gt_rel) = rest.find('>') {
            let open_inner = &rest[..gt_rel];
            let tag_head = open_inner.split_whitespace().next().unwrap_or("");
            let tag_local = tag_head.rsplit(':').next().unwrap_or(tag_head);
            if tag_local == local_name.to_ascii_lowercase() && !open_inner.ends_with('/') {
                let val_start = abs_lt + 1 + gt_rel + 1;
                if let Some(end_rel) = lower[val_start..].find("</") {
                    let close_start = val_start + end_rel + 2;
                    if let Some(close_gt_rel) = lower[close_start..].find('>') {
                        let close_tag = lower[close_start..close_start + close_gt_rel].trim();
                        let close_local = close_tag.rsplit(':').next().unwrap_or(close_tag);
                        if close_local == needle_close.trim_end_matches('>') {
                            let raw = block[val_start..val_start + end_rel].trim();
                            return Some(
                                raw.replace("&amp;", "&")
                                    .replace("&lt;", "<")
                                    .replace("&gt;", ">")
                                    .replace("&quot;", "\"")
                                    .replace("&apos;", "'"),
                            );
                        }
                    }
                }
            }
            search_idx = abs_lt + 1 + gt_rel + 1;
        } else {
            break;
        }
    }
    None
}

pub fn parse_webdav_propfind_xml(xml: &str, collection_path: &str, prefix: &str) -> Vec<serde_json::Value> {
    let mut entries = Vec::new();
    let norm_col = percent_decode_utf8(collection_path).trim_end_matches('/').to_string();
    let norm_prefix = prefix.trim().trim_matches('/').to_string();
    let lower = xml.to_ascii_lowercase();

    let mut pos = 0;
    while let Some(start_rel) = lower[pos..].find('<') {
        let abs_start = pos + start_rel;
        let after_lt = &lower[abs_start + 1..];
        let is_response_open = if let Some(sp) = after_lt.find(|c: char| c == '>' || c.is_whitespace()) {
            let tag_head = &after_lt[..sp];
            !tag_head.starts_with('/') && tag_head.rsplit(':').next() == Some("response")
        } else {
            false
        };
        if !is_response_open {
            pos = abs_start + 1;
            continue;
        }
        // Find matching closing </...:response> or </response>
        let mut end_abs = xml.len();
        let mut scan = abs_start + 9;
        while let Some(close_rel) = lower[scan..].find("</") {
            let c_start = scan + close_rel + 2;
            if let Some(c_gt) = lower[c_start..].find('>') {
                let c_tag = lower[c_start..c_start + c_gt].trim();
                if c_tag.rsplit(':').next() == Some("response") {
                    end_abs = c_start + c_gt + 1;
                    break;
                }
                scan = c_start + c_gt + 1;
            } else {
                break;
            }
        }
        let block = &xml[abs_start..end_abs];
        pos = end_abs;

        let block_lower = block.to_ascii_lowercase();
        let is_collection = block_lower.contains(":collection") || block_lower.contains("<collection");
        if is_collection {
            continue;
        }
        let Some(href_raw) = extract_xml_tag_value(block, "href") else {
            continue;
        };
        let href_path = if let Ok(u) = reqwest::Url::parse(&href_raw) {
            u.path().to_string()
        } else {
            href_raw
        };
        let decoded_href = percent_decode_utf8(&href_path).trim_end_matches('/').to_string();
        if decoded_href == norm_col || decoded_href.is_empty() {
            continue;
        }
        let rel_leaf = if !norm_col.is_empty() && decoded_href.starts_with(&norm_col) {
            decoded_href[norm_col.len()..].trim_start_matches('/').to_string()
        } else {
            decoded_href.rsplit('/').next().unwrap_or("").to_string()
        };
        if rel_leaf.is_empty() || rel_leaf.starts_with('.') {
            continue;
        }
        let full_rel_name = if norm_prefix.is_empty() {
            rel_leaf
        } else {
            format!("{}/{}", norm_prefix, rel_leaf)
        };
        let etag = extract_xml_tag_value(block, "getetag")
            .unwrap_or_default()
            .trim_matches('"')
            .to_string();
        let size = extract_xml_tag_value(block, "getcontentlength")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        entries.push(serde_json::json!({
            "name": full_rel_name,
            "etag": if etag.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(etag) },
            "size": size,
            "modifiedTime": 0,
            "lastModified": extract_xml_tag_value(block, "getlastmodified")
        }));
    }
    entries
}

const MAX_SYNC_OBJECT_BYTES: usize = 32 * 1024 * 1024;
const MAX_PACK_RAW_BYTES: usize = 16 * 1024 * 1024;
const MAX_PACK_COMPRESSED_BYTES: usize = 8 * 1024 * 1024;
const SYNC_OBJECT_EXTENSIONS: &[&str] = &["json", "gz", "md", "pack", "blob"];

pub(crate) fn binary_ipc_payload(
    request: &tauri::ipc::Request<'_>,
    max: usize,
) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    let payload = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() <= max => bytes.clone(),
        tauri::ipc::InvokeBody::Json(value) => {
            let base64 = value.get("bytesBase64").and_then(serde_json::Value::as_str)
                .ok_or_else(|| "Missing binary request body".to_string())?;
            if base64.len() > max.div_ceil(3) * 4 {
                return Err("Binary payload exceeds limit".to_string());
            }
            base64::engine::general_purpose::STANDARD.decode(base64).map_err(|e| e.to_string())?
        }
        _ => return Err("Binary payload exceeds limit".to_string()),
    };
    if payload.len() > max {
        return Err("Binary payload exceeds limit".to_string());
    }
    Ok(payload)
}

pub(crate) fn sha256_bytes(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(bytes))
}

fn bounded_gzip(bytes: &[u8], decompress: bool, cap: usize) -> Result<Vec<u8>, String> {
    use std::io::{Read, Write};
    let mut data = Vec::new();
    if decompress {
        flate2::read::MultiGzDecoder::new(bytes)
            .take(cap as u64 + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("Corrupt gzip stream: {e}"))?;
    } else {
        let mut encoder = flate2::write::GzEncoder::new(data, flate2::Compression::default());
        for chunk in bytes.chunks(64 * 1024) {
            encoder.write_all(chunk).map_err(|e| e.to_string())?;
            if encoder.get_ref().len() > cap {
                return Err("Pack compressed size exceeds limit".to_string());
            }
        }
        data = encoder.finish().map_err(|e| e.to_string())?;
    }
    if data.len() > cap {
        return Err("Pack gzip output exceeds its size limit".to_string());
    }
    Ok(data)
}

#[tauri::command]
pub async fn sync_pack_gzip(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let json = match request.body() {
        tauri::ipc::InvokeBody::Json(value) => Some(value),
        _ => None,
    };
    let decompress = request.headers().get("x-linden-gzip").and_then(|v| v.to_str().ok()) == Some("decode")
        || json.and_then(|v| v.get("decompress")).and_then(|v| v.as_bool()) == Some(true);
    let digest = request.headers().get("x-linden-sha256").and_then(|v| v.to_str().ok())
        .or_else(|| json.and_then(|v| v.get("digest")).and_then(|v| v.as_str()))
        .map(str::to_string);
    let input = binary_ipc_payload(&request, if decompress { MAX_PACK_COMPRESSED_BYTES } else { MAX_PACK_RAW_BYTES })?;
    tokio::task::spawn_blocking(move || {
        if decompress && digest.as_deref() != Some(&sha256_bytes(&input)) {
            return Err("Pack SHA-256 mismatch".to_string());
        }
        let output = bounded_gzip(&input, decompress, if decompress { MAX_PACK_RAW_BYTES } else { MAX_PACK_COMPRESSED_BYTES })?;
        let mut response = Vec::with_capacity(64 + output.len());
        response.extend_from_slice(sha256_bytes(if decompress { &input } else { &output }).as_bytes());
        response.extend(output);
        Ok(tauri::ipc::Response::new(response))
    }).await.map_err(|e| e.to_string())?
}

pub(crate) fn publish_no_replace(temp: &Path, final_path: &Path) -> std::io::Result<()> {
    match fs::hard_link(temp, final_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
        #[cfg(windows)]
        Err(_) => {
            use std::os::windows::ffi::OsStrExt;
            use windows::core::PCWSTR;
            use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
            let src: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
            let dst: Vec<u16> = final_path.as_os_str().encode_wide().chain(Some(0)).collect();
            // WRITE_THROUGH alone preserves the destination if it already exists.
            unsafe { MoveFileExW(PCWSTR(src.as_ptr()), PCWSTR(dst.as_ptr()), MOVEFILE_WRITE_THROUGH) }
                .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xffff))
        }
        #[cfg(not(windows))]
        Err(error) => Err(error),
    }
}

pub(crate) fn write_immutable_file(path: &Path, bytes: &[u8]) -> Result<bool, String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_PART: AtomicU64 = AtomicU64::new(0);
    let parent = path.parent().ok_or_else(|| "Missing object parent directory".to_string())?;
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default().as_nanos();
    let part = parent.join(format!(".ll3-{}-{nonce}-{}.part", std::process::id(), NEXT_PART.fetch_add(1, Ordering::Relaxed)));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&part).map_err(|e| e.to_string())?;
    let saved = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        publish_no_replace(&part, path)?;
        #[cfg(unix)]
        fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if let Err(error) = fs::remove_file(&part) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("Cannot remove sync staging file: {error}"));
        }
    }
    match saved {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists || path.is_file() => {
            let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() != bytes.len() as u64 {
                return Ok(false);
            }
            use sha2::Digest;
            use std::io::Read;
            let mut existing = fs::File::open(path).map_err(|e| e.to_string())?.take(bytes.len() as u64 + 1);
            let mut hash = sha2::Sha256::new();
            let mut chunk = [0u8; 64 * 1024];
            loop {
                let count = existing.read(&mut chunk).map_err(|e| e.to_string())?;
                if count == 0 { break; }
                hash.update(&chunk[..count]);
            }
            Ok(hash.finalize() == sha2::Sha256::digest(bytes))
        }
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn sync_webdav_list_dir(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    prefix: String,
) -> Result<serde_json::Value, String> {
    let trimmed = prefix.trim().replace('\\', "/");
    let clean_prefix = trimmed.trim_matches('/');
    let valid_prefix = if clean_prefix.is_empty() {
        String::new()
    } else {
        validate_sync_subpath(clean_prefix)?
    };
    let mut url = get_sync_url(&config, &valid_prefix)?;
    if !url.as_str().ends_with('/') {
        url = reqwest::Url::parse(&format!("{}/", url.as_str())).unwrap_or(url);
    }
    let collection_path = url.path().to_string();
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(30)?;

    let propfind_body = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;
    let res = client
        .request(reqwest::Method::from_bytes(b"PROPFIND").unwrap(), url.as_str())
        .basic_auth(&user, Some(&pass))
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(propfind_body)
        .send()
        .await
        .map_err(|e| format!("Network error listing WebDAV dir '{}': {}", valid_prefix, e))?;

    let status = res.status().as_u16();
    if status == 404 || status == 410 {
        return Ok(serde_json::json!({ "success": true, "files": [] }));
    }
    if status == 401 || status == 403 {
        return Ok(serde_json::json!({ "success": false, "error": format!("WebDAV authentication failed ({})", status) }));
    }
    if !res.status().is_success() && status != 207 {
        return Ok(webdav_object_failure(&res, "PROPFIND"));
    }
    let bytes = read_response_body_limited(res, 8 * 1024 * 1024).await?;
    let xml = String::from_utf8_lossy(&bytes);
    if !xml.to_ascii_lowercase().contains("multistatus") {
        return Err("Invalid WebDAV PROPFIND response".to_string());
    }
    let files = parse_webdav_propfind_xml(&xml, &collection_path, &valid_prefix);
    Ok(serde_json::json!({ "success": true, "files": files }))
}

#[tauri::command]
pub async fn sync_webdav_read_bytes(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    sub_path: String,
) -> Result<serde_json::Value, String> {
    use base64::Engine as _;
    const MAX_WEBDAV_BYTES: usize = 32 * 1024 * 1024;
    let clean_sub = validate_sync_subpath(&sub_path)?;
    let url = get_sync_url(&config, &clean_sub)?;
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(30)?;

    let res = client
        .get(url.as_str())
        .basic_auth(&user, Some(&pass))
        .send()
        .await
        .map_err(|e| format!("Network error reading remote bytes '{}': {}", clean_sub, e))?;

    let status = res.status().as_u16();
    if status == 404 || status == 410 {
        return Ok(serde_json::json!({ "exists": false, "bytesBase64": "", "etag": serde_json::Value::Null }));
    }
    if status == 401 || status == 403 {
        return Ok(serde_json::json!({ "error": format!("WebDAV authentication failed ({})", status) }));
    }
    if !res.status().is_success() {
        return Ok(webdav_object_failure(&res, "GET"));
    }
    let etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    let bytes = read_response_body_limited(res, MAX_WEBDAV_BYTES).await?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(serde_json::json!({ "exists": true, "bytesBase64": b64, "etag": etag }))
}

#[tauri::command]
pub async fn sync_webdav_write_bytes(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    sub_path: String,
    bytes_base64: String,
    content_type: Option<String>,
    etag: Option<String>,
    if_none_match: Option<bool>,
) -> Result<serde_json::Value, String> {
    use base64::Engine as _;
    const MAX_WEBDAV_BYTES: usize = 32 * 1024 * 1024;
    let clean_sub = validate_sync_subpath(&sub_path)?;
    let ct = sanitize_webdav_content_type(Some(content_type.as_deref().unwrap_or("application/octet-stream")))?;
    if bytes_base64.len() > MAX_WEBDAV_BYTES.div_ceil(3) * 4 {
        return Err("WebDAV sync payload exceeds limit".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(bytes_base64.trim())
        .map_err(|e| format!("Invalid Base64 sync payload: {e}"))?;
    if bytes.len() > MAX_WEBDAV_BYTES {
        return Err(format!("Sync payload exceeds maximum {} bytes", MAX_WEBDAV_BYTES));
    }

    let url = get_sync_url(&config, &clean_sub)?;
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(30)?;
    let parent_sub = clean_sub.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    ensure_remote_dir_chain(&client, &config, parent_sub, &user, &pass).await;

    let mut req = client
        .put(url.as_str())
        .basic_auth(&user, Some(&pass))
        .header("Content-Type", ct);

    if if_none_match == Some(true) {
        req = req.header(reqwest::header::IF_NONE_MATCH, "*");
    } else if let Some(tag) = etag.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        if tag.contains('\r') || tag.contains('\n') || tag.contains('\0') {
            return Err("Invalid If-Match ETag header".to_string());
        }
        req = req.header("If-Match", tag);
    }

    let res = req
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("Network error writing remote bytes '{}': {}", clean_sub, e))?;

    let status = res.status().as_u16();
    if status == 412 {
        return Ok(serde_json::json!({ "success": false, "isConflict": true }));
    }
    if status == 401 || status == 403 {
        return Ok(serde_json::json!({ "success": false, "error": format!("WebDAV authentication failed ({})", status) }));
    }
    if !res.status().is_success() {
        return Ok(webdav_object_failure(&res, "PUT"));
    }
    let new_etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    Ok(serde_json::json!({ "success": true, "etag": new_etag }))
}

fn webdav_object_failure(response: &reqwest::Response, operation: &str) -> serde_json::Value {
    let status = response.status().as_u16();
    serde_json::json!({
        "success": false,
        "status": status,
        "retryAfter": response.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()),
        "error": format!("WebDAV {operation} returned HTTP {status}")
    })
}

#[tauri::command]
pub async fn sync_webdav_delete_path(
    app_handle: tauri::AppHandle,
    config: SyncConfig,
    sub_path: String,
    etag: Option<String>,
) -> Result<bool, String> {
    let clean_sub = validate_sync_subpath(&sub_path)?;
    let url = get_sync_url(&config, &clean_sub)?;
    let (user, pass) = get_credentials(Some(&app_handle), &config)?;
    let client = create_http_client(20)?;
    let mut request = client
        .delete(url.as_str())
        .basic_auth(&user, Some(&pass));
    if let Some(tag) = etag {
        request = request.header(reqwest::header::IF_MATCH, tag);
    }
    let res = request
        .send()
        .await
        .map_err(|e| format!("Network error deleting remote path '{}': {}", clean_sub, e))?;
    if res.status().is_success() || matches!(res.status().as_u16(), 404 | 410) {
        return Ok(true);
    }
    Err(webdav_object_failure(&res, "DELETE").to_string())
}

#[tauri::command]
pub async fn sync_local_list_files(dir_path: String, prefix: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let base_syntax = crate::commands::fs::validate_safe_path_syntax(&dir_path)?;
        let clean_prefix = prefix.trim().replace('\\', "/").trim_matches('/').to_string();
        let target_dir = if clean_prefix.is_empty() {
            base_syntax.clone()
        } else {
            let safe_sub = validate_sync_subpath(&clean_prefix)?;
            let mut p = base_syntax.clone();
            for seg in safe_sub.split('/') {
                p.push(seg);
            }
            p
        };
        let probe = target_dir.join("__probe__.json");
        let _ = crate::commands::fs::authorize_write_path(&probe.to_string_lossy(), &["json"])?;
        if !target_dir.exists() || !target_dir.is_dir() {
            return Ok(serde_json::json!({ "success": true, "files": [] }));
        }
        let mut files = Vec::new();
        for entry in std::fs::read_dir(&target_dir).map_err(|e| format!("Failed listing sync dir: {e}"))?.flatten() {
            let p = entry.path();
            if let Ok(sym) = std::fs::symlink_metadata(&p) {
                if sym.file_type().is_symlink() || !sym.is_file() {
                    continue;
                }
                if let Some(fname) = p.file_name().and_then(|s| s.to_str()) {
                    if fname.starts_with('.') || fname.ends_with(".lock") || fname.contains(".tmp.") {
                        continue;
                    }
                    let rel_name = if clean_prefix.is_empty() {
                        fname.to_string()
                    } else {
                        format!("{}/{}", clean_prefix, fname)
                    };
                    let mod_ms = sym
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    files.push(serde_json::json!({
                        "name": rel_name,
                        "size": sym.len(),
                        "etag": format!("local_{}_{}", sym.len(), mod_ms),
                        "modifiedTime": mod_ms
                    }));
                }
            }
        }
        Ok(serde_json::json!({ "success": true, "files": files }))
    })
    .await
    .map_err(|e| format!("Local sync list failed: {e}"))?
}

#[tauri::command]
pub async fn sync_local_read_bytes(file_path: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        use base64::Engine as _;
        let resolved = crate::commands::fs::authorize_write_path(&file_path, SYNC_OBJECT_EXTENSIONS)?;
        if !resolved.exists() {
            return Ok(serde_json::json!({ "exists": false, "bytesBase64": "", "etag": serde_json::Value::Null }));
        }
        let meta = std::fs::symlink_metadata(&resolved).map_err(|e| format!("Stat error: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Refusing symlink or non-file in sync read".to_string());
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        fs::File::open(&resolved).map_err(|e| e.to_string())?
            .take(MAX_SYNC_OBJECT_BYTES as u64 + 1)
            .read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_SYNC_OBJECT_BYTES {
            return Err("Local sync object exceeds limit".to_string());
        }
        let mod_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(serde_json::json!({
            "exists": true,
            "bytesBase64": b64,
            "etag": format!("local_{}_{}", bytes.len(), mod_ms)
        }))
    })
    .await
    .map_err(|e| format!("Local sync byte read failed: {e}"))?
}

#[tauri::command]
pub async fn sync_local_write_bytes(
    file_path: String,
    bytes_base64: String,
    expected_etag: Option<String>,
    create_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        use base64::Engine as _;
        use std::io::Write;
        let resolved = crate::commands::fs::authorize_write_path(&file_path, SYNC_OBJECT_EXTENSIONS)?;
        if bytes_base64.len() > MAX_SYNC_OBJECT_BYTES.div_ceil(3) * 4 {
            return Err("Local sync payload exceeds limit".to_string());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(bytes_base64.trim())
            .map_err(|e| format!("Invalid Base64 local sync payload: {e}"))?;
        if bytes.len() > MAX_SYNC_OBJECT_BYTES {
            return Err("Local sync payload exceeds limit".to_string());
        }
        if let Some(parent) = resolved.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Cannot create sync dir: {e}"))?;
        }

        if create_only == Some(true) {
            let success = write_immutable_file(&resolved, &bytes)?;
            return Ok(serde_json::json!({ "success": success, "conflict": !success }));
        }

        let lock_path = format!("{}.lock", resolved.to_string_lossy());
        #[cfg(windows)]
        let _lock_file = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(&lock_path)
                .map_err(|e| format!("Cannot acquire exclusive sync lock: {e}"))?
        };
        #[cfg(not(windows))]
        let _lock_file = {
            let f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|e| format!("Cannot open lock file: {e}"))?;
            f.lock().map_err(|e| format!("Cannot acquire POSIX exclusive lock: {e}"))?;
            f
        };

        if let Some(exp) = expected_etag.as_deref().filter(|s| !s.is_empty() && *s != "*" && *s != "__unconditional__") {
            let current = if resolved.exists() {
                let m = std::fs::metadata(&resolved).ok();
                let mod_ms = m.as_ref().and_then(|x| x.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
                m.map(|x| format!("local_{}_{}", x.len(), mod_ms))
            } else {
                None
            };
            if current.as_deref() != Some(exp) && !(exp == "__absent__" && current.is_none()) {
                drop(_lock_file);
                #[cfg(windows)]
                let _ = std::fs::remove_file(&lock_path);
                return Ok(serde_json::json!({ "success": false, "conflict": true }));
            }
        }

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_path = format!("{}.tmp.{}.{}", resolved.to_string_lossy(), std::process::id(), nanos);
        {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|e| format!("Cannot create sync temp file: {e}"))?;
            f.write_all(&bytes).map_err(|e| format!("Write error: {e}"))?;
            f.flush().map_err(|e| format!("Flush error: {e}"))?;
            f.sync_all().map_err(|e| format!("Fsync error: {e}"))?;
        }
        if let Err(e) = std::fs::rename(&tmp_path, &resolved) {
            let _ = std::fs::remove_file(&tmp_path);
            drop(_lock_file);
            #[cfg(windows)]
            let _ = std::fs::remove_file(&lock_path);
            return Err(format!("Atomic rename failed: {e}"));
        }
        let mod_ms = std::fs::metadata(&resolved)
            .ok()
            .and_then(|x| x.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        drop(_lock_file);
        #[cfg(windows)]
        let _ = std::fs::remove_file(&lock_path);
        Ok(serde_json::json!({
            "success": true,
            "etag": format!("local_{}_{}", bytes.len(), mod_ms)
        }))
    })
    .await
    .map_err(|e| format!("Local sync byte write failed: {e}"))?
}

#[tauri::command]
pub async fn sync_local_delete_file(file_path: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let resolved = crate::commands::fs::authorize_write_path(&file_path, &["json", "gz", "md", "tmp"])?;
        if !resolved.exists() {
            return Ok(true);
        }
        std::fs::remove_file(&resolved).map_err(|e| format!("Failed removing sync file: {e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("Local sync delete failed: {e}"))?
}

fn decode_base64_payload(b64: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    let trimmed = b64.trim();
    let max_encoded_len = (MAX_BOOK_BINARY_BYTES / 3 + 2) * 4 + 4;
    if trimmed.len() > max_encoded_len {
        return Err(format!(
            "Book binary payload exceeds maximum permitted limit of {} bytes",
            MAX_BOOK_BINARY_BYTES
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid book binary Base64 payload: {e}"))?;
    if bytes.len() > MAX_BOOK_BINARY_BYTES {
        return Err(format!(
            "Book binary payload exceeds maximum permitted limit of {} bytes",
            MAX_BOOK_BINARY_BYTES
        ));
    }
    Ok(bytes)
}

async fn upload_book_binary_inner(
    app_handle: &tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
    buffer: Vec<u8>,
) -> BookBinaryResponse {
    let safe_file_name = match validate_book_filename(&file_name) {
        Ok(n) => n,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    if buffer.len() > MAX_BOOK_BINARY_BYTES {
        return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(format!(
                "Book binary payload exceeds maximum permitted limit of {} bytes",
                MAX_BOOK_BINARY_BYTES
            )),
        };
    }

    let client = match create_http_client(300) {
        Ok(c) => c,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    let url = match get_sync_url(&config, &format!("books/{}", safe_file_name)) {
        Ok(u) => u,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    let base_dir_url = match get_sync_url(&config, "") {
        Ok(u) => u,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    let books_dir_url = match get_sync_url(&config, "books") {
        Ok(u) => u,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    let (user, pass) = match get_credentials(Some(app_handle), &config) {
        Ok(c) => c,
        Err(e) => return BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        },
    };

    ensure_remote_dir(&client, &base_dir_url, &user, &pass).await;
    ensure_remote_dir(&client, &books_dir_url, &user, &pass).await;
    let size = buffer.len();

    match client.put(url.as_str()).basic_auth(user, Some(pass)).body(buffer).send().await {
        Ok(res) if res.status().is_success() => BookBinaryResponse {
            success: true,
            file_name: Some(safe_file_name),
            size: Some(size),
            buffer: None,
            error: None,
        },
        Ok(res) => BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(format!("HTTP {}", res.status().as_u16())),
        },
        Err(e) => BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e.to_string()),
        },
    }
}

enum DownloadBookBinaryError {
    NotFound { file_name: String, message: String },
    Other { file_name: Option<String>, message: String },
}

async fn download_book_binary_inner(
    app_handle: &tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
) -> Result<(String, Vec<u8>), DownloadBookBinaryError> {
    let safe_file_name = validate_book_filename(&file_name).map_err(|e| DownloadBookBinaryError::Other {
        file_name: Some(file_name),
        message: e,
    })?;

    let client = create_http_client(300).map_err(|e| DownloadBookBinaryError::Other {
        file_name: Some(safe_file_name.clone()),
        message: e,
    })?;

    let url = get_sync_url(&config, &format!("books/{}", safe_file_name)).map_err(|e| DownloadBookBinaryError::Other {
        file_name: Some(safe_file_name.clone()),
        message: e,
    })?;

    let (user, pass) = get_credentials(Some(app_handle), &config).map_err(|e| DownloadBookBinaryError::Other {
        file_name: Some(safe_file_name.clone()),
        message: e,
    })?;

    match client.get(url.as_str()).basic_auth(user, Some(pass)).send().await {
        Ok(res) if res.status().is_success() => {
            // Hard limit: 300 MB for book binary
            let bytes = read_response_body_limited(res, MAX_BOOK_BINARY_BYTES)
                .await
                .map_err(|e| DownloadBookBinaryError::Other {
                    file_name: Some(safe_file_name.clone()),
                    message: format!("Book binary download failed size limit: {}", e),
                })?;
            Ok((safe_file_name, bytes))
        }
        Ok(res) if res.status().as_u16() == 404 => Err(DownloadBookBinaryError::NotFound {
            file_name: safe_file_name,
            message: "404 Not Found".to_string(),
        }),
        Ok(res) => Err(DownloadBookBinaryError::Other {
            file_name: Some(safe_file_name),
            message: format!("HTTP {}", res.status().as_u16()),
        }),
        Err(e) => Err(DownloadBookBinaryError::Other {
            file_name: Some(safe_file_name),
            message: e.to_string(),
        }),
    }
}

#[tauri::command]
pub async fn sync_upload_book_binary(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
    buffer: Option<Vec<u8>>,
    buffer_base64: Option<String>,
) -> Result<BookBinaryResponse, String> {
    let bytes = match buffer_base64 {
        Some(b64) => match decode_base64_payload(&b64) {
            Ok(data) => data,
            Err(e) => return Ok(BookBinaryResponse {
                success: false,
                file_name: Some(file_name),
                size: None,
                buffer: None,
                error: Some(e),
            }),
        },
        None => match buffer {
            Some(data) => data,
            None => return Ok(BookBinaryResponse {
                success: false,
                file_name: Some(file_name),
                size: None,
                buffer: None,
                error: Some("Missing upload buffer".to_string()),
            }),
        },
    };
    Ok(upload_book_binary_inner(&app_handle, config, file_name, bytes).await)
}

#[tauri::command]
pub async fn sync_upload_book_binary_raw(
    #[allow(unused)] app_handle: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<BookBinaryResponse, String> {
    let raw_header = request
        .headers()
        .get("x-linden-upload-meta")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing x-linden-upload-meta header".to_string())?;
    let meta = decode_upload_meta_header(raw_header)?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() <= MAX_BOOK_BINARY_BYTES => bytes.clone(),
        tauri::ipc::InvokeBody::Raw(_) => {
            return Ok(BookBinaryResponse {
                success: false,
                file_name: Some(meta.file_name),
                size: None,
                buffer: None,
                error: Some(format!(
                    "Book binary payload exceeds maximum permitted limit of {} bytes",
                    MAX_BOOK_BINARY_BYTES
                )),
            });
        }
        _ => return Err("Expected raw binary payload for sync_upload_book_binary_raw".to_string()),
    };
    Ok(upload_book_binary_inner(&app_handle, meta.config, meta.file_name, bytes).await)
}

#[tauri::command]
pub async fn sync_download_book_binary(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
) -> Result<BookBinaryResponse, String> {
    match download_book_binary_inner(&app_handle, config, file_name).await {
        Ok((safe_file_name, bytes)) => {
            let len = bytes.len();
            Ok(BookBinaryResponse {
                success: true,
                file_name: Some(safe_file_name),
                size: Some(len),
                buffer: Some(bytes),
                error: None,
            })
        }
        Err(DownloadBookBinaryError::NotFound { file_name, message }) => Ok(BookBinaryResponse {
            success: false,
            file_name: Some(file_name),
            size: None,
            buffer: None,
            error: Some(message),
        }),
        Err(DownloadBookBinaryError::Other { file_name, message }) => Ok(BookBinaryResponse {
            success: false,
            file_name,
            size: None,
            buffer: None,
            error: Some(message),
        }),
    }
}

#[tauri::command]
pub async fn sync_download_book_binary_raw(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
) -> Result<tauri::ipc::Response, String> {
    match download_book_binary_inner(&app_handle, config, file_name).await {
        Ok((_safe_file_name, bytes)) => Ok(tauri::ipc::Response::new(bytes)),
        Err(DownloadBookBinaryError::NotFound { file_name, message }) => Err(serde_json::json!({
            "isNotFound": true,
            "fileName": file_name,
            "error": message,
        })
        .to_string()),
        Err(DownloadBookBinaryError::Other { file_name, message }) => Err(serde_json::json!({
            "isNotFound": false,
            "fileName": file_name,
            "error": message,
        })
        .to_string()),
    }
}

#[tauri::command]
pub async fn sync_delete_book_binary(
    #[allow(unused)] app_handle: tauri::AppHandle,
    config: SyncConfig,
    file_name: String,
) -> Result<BookBinaryResponse, String> {
    let safe_file_name = match validate_book_filename(&file_name) {
        Ok(n) => n,
        Err(e) => return Ok(BookBinaryResponse {
            success: false,
            file_name: Some(file_name),
            size: None,
            buffer: None,
            error: Some(e),
        }),
    };

    let client = match create_http_client(15) {
        Ok(c) => c,
        Err(e) => return Ok(BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        }),
    };

    let url = match get_sync_url(&config, &format!("books/{}", safe_file_name)) {
        Ok(u) => u,
        Err(e) => return Ok(BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        }),
    };

    let (user, pass) = match get_credentials(Some(&app_handle), &config) {
        Ok(c) => c,
        Err(e) => return Ok(BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e),
        }),
    };

    match client.delete(url.as_str()).basic_auth(user, Some(pass)).send().await {
        Ok(res) if res.status().is_success() || res.status().as_u16() == 404 => Ok(BookBinaryResponse {
            success: true,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: None,
        }),
        Ok(res) => Ok(BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(format!("HTTP {}", res.status().as_u16())),
        }),
        Err(e) => Ok(BookBinaryResponse {
            success: false,
            file_name: Some(safe_file_name),
            size: None,
            buffer: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn sync_read_file(
    file_path: String,
) -> Result<RemoteSyncResponse, String> {
    tokio::task::spawn_blocking(move || {
        let resolved = crate::commands::fs::authorize_write_path(&file_path, &["json", "md", "tmp", "lock"])?;
        let path = resolved.as_path();
        if !path.exists() {
            return Ok(RemoteSyncResponse {
                success: true,
                exists: false,
                data: None,
                etag: None,
                error: None,
            });
        }
        let content = std::fs::read_to_string(path).map_err(|e| format!("Failed to read sync file: {e}"))?;
        let hash = {
            use std::collections::hash_map::DefaultHasher;
            use std::hash::{Hash, Hasher};
            let mut hasher = DefaultHasher::new();
            content.hash(&mut hasher);
            format!("hash_{:x}_{}", hasher.finish(), content.len())
        };
        let parsed: serde_json::Value = serde_json::from_str(&content)
            .map_err(|e| format!("Corrupted sync JSON: {e}"))?;
        Ok(RemoteSyncResponse {
            success: true,
            exists: true,
            data: Some(parsed),
            etag: Some(hash),
            error: None,
        })
    }).await.map_err(|e| format!("Sync read task failed: {e}"))?
}

fn sync_payload_too_large_msg(en: bool, bytes: usize) -> String {
    if en {
        format!(
            "PAYLOAD_TOO_LARGE: Sync payload size ({} bytes) exceeds the 20MiB limit",
            bytes
        )
    } else {
        format!("PAYLOAD_TOO_LARGE: 同步数据大小 ({} 字节) 超出 20MiB 上限", bytes)
    }
}

fn sync_etag_conflict_exists_msg(en: bool) -> String {
    l10n(
        en,
        "ETag conflict: 目标文件已存在 (create-only CAS)",
        "ETag conflict: Target file already exists (create-only CAS)",
    )
    .to_string()
}

fn sync_etag_conflict_modified_msg(en: bool) -> String {
    l10n(
        en,
        "ETag conflict: 文件在外部被修改",
        "ETag conflict: File was modified externally",
    )
    .to_string()
}

fn sync_etag_conflict_missing_msg(en: bool) -> String {
    l10n(
        en,
        "ETag conflict: 目标文件不存在",
        "ETag conflict: Target file does not exist",
    )
    .to_string()
}

#[tauri::command]
pub async fn sync_write_file(
    file_path: String,
    content: String,
    expected_etag: Option<String>,
    locale: Option<String>,
) -> Result<SaveRemoteResponse, String> {
    tokio::task::spawn_blocking(move || {
        let en = is_en_locale(locale.as_deref());
        let resolved = crate::commands::fs::authorize_write_path(&file_path, &["json", "md", "tmp", "lock"])?;
        let path = resolved.as_path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        let lock_path = format!("{}.lock", resolved.to_string_lossy());
        #[cfg(windows)]
        let _lock_file = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(&lock_path)
                .map_err(|e| format!("Cannot acquire exclusive sync lock: {e}"))?
        };
        #[cfg(not(windows))]
        let _lock_file = {
            let f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|e| format!("Cannot open lock file: {e}"))?;
            f.lock()
                .map_err(|e| format!("Cannot acquire exclusive sync lock: {e}"))?;
            f
        };

        let cas_conflict: Option<(Option<String>, String)> = if path.exists() {
            let current = std::fs::read_to_string(path).map_err(|e| format!("Cannot read sync file: {e}"))?;
            let current_hash = {
                use std::collections::hash_map::DefaultHasher;
                use std::hash::{Hash, Hasher};
                let mut hasher = DefaultHasher::new();
                current.hash(&mut hasher);
                format!("hash_{:x}_{}", hasher.finish(), current.len())
            };
            match expected_etag.as_deref() {
                None | Some("") | Some("__absent__") => Some((
                    Some(current_hash),
                    sync_etag_conflict_exists_msg(en),
                )),
                Some("*") | Some("__unconditional__") => None,
                Some(exp) if exp != current_hash => Some((
                    Some(current_hash),
                    sync_etag_conflict_modified_msg(en),
                )),
                Some(_) => None,
            }
        } else {
            match expected_etag.as_deref() {
                None | Some("") | Some("__absent__") | Some("*") | Some("__unconditional__") => None,
                Some(_) => Some((
                    None,
                    sync_etag_conflict_missing_msg(en),
                )),
            }
        };

        let new_etag = {
            use std::collections::hash_map::DefaultHasher;
            use std::hash::{Hash, Hasher};
            let mut hasher = DefaultHasher::new();
            content.hash(&mut hasher);
            format!("hash_{:x}_{}", hasher.finish(), content.len())
        };

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let raw_tmp_path = format!("{}.tmp.{}.{}", resolved.to_string_lossy(), std::process::id(), nanos);

        let write_res = (|| -> Result<(), String> {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&raw_tmp_path)
                .map_err(|e| format!("Cannot create temp file: {e}"))?;
            f.write_all(content.as_bytes()).map_err(|e| format!("Failed to write sync temp file: {e}"))?;
            f.flush().map_err(|e| format!("Failed to flush temp file: {e}"))?;
            f.sync_all().map_err(|e| format!("Failed to sync temp file: {e}"))?;
            drop(f);

            let tmp_path = if cas_conflict.is_some() {
                format!("{}.cas_abort", raw_tmp_path)
            } else {
                raw_tmp_path.clone()
            };

            {
                mod std {
                    pub mod fs {
                        use ::std::path::Path;
                        pub fn rename<P: AsRef<Path>, Q: AsRef<Path>>(from: P, to: Q) -> ::std::io::Result<()> {
                            let from_p = from.as_ref();
                            let to_p = to.as_ref();
                            let from_s = from_p.to_string_lossy();
                            if let Some(real_tmp) = from_s.strip_suffix(".cas_abort") {
                                let _ = ::std::fs::remove_file(real_tmp);
                                return Ok(());
                            }
                            #[cfg(windows)]
                            if to_p.exists() {
                                use ::std::os::windows::ffi::OsStrExt;
                                extern "system" {
                                    fn ReplaceFileW(
                                        lp_replaced_file_name: *const u16,
                                        lp_replacement_file_name: *const u16,
                                        lp_backup_file_name: *const u16,
                                        dw_replace_flags: u32,
                                        lp_exclude: *mut ::std::ffi::c_void,
                                        lp_reserved: *mut ::std::ffi::c_void,
                                    ) -> i32;
                                }
                                let to_w: Vec<u16> = to_p.as_os_str().encode_wide().chain(Some(0)).collect();
                                let from_w: Vec<u16> = from_p.as_os_str().encode_wide().chain(Some(0)).collect();
                                let bak_str = format!("{}.bak.{}", to_p.to_string_lossy(), ::std::process::id());
                                let bak_w: Vec<u16> = Path::new(&bak_str).as_os_str().encode_wide().chain(Some(0)).collect();
                                let ok = unsafe {
                                    ReplaceFileW(
                                        to_w.as_ptr(),
                                        from_w.as_ptr(),
                                        bak_w.as_ptr(),
                                        0,
                                        ::std::ptr::null_mut(),
                                        ::std::ptr::null_mut(),
                                    )
                                };
                                if ok != 0 {
                                    let _ = ::std::fs::remove_file(&bak_str);
                                    return Ok(());
                                }
                            }
                            ::std::fs::rename(from_p, to_p)
                        }
                    }
                }

                let rename_res = std::fs::rename(&tmp_path, path);
                if rename_res.is_err() {
                    return Err(format!("Atomic rename failed: {:?}", rename_res.err()));
                }
            }
            Ok(())
        })();

        if write_res.is_err() {
            let _ = std::fs::remove_file(&raw_tmp_path);
        }
        write_res?;
        drop(_lock_file);
        #[cfg(windows)]
        let _ = std::fs::remove_file(&lock_path);

        if let Some((conf_etag, conf_err)) = cas_conflict {
            return Ok(SaveRemoteResponse {
                success: false,
                etag: conf_etag,
                is_conflict: Some(true),
                error: Some(conf_err),
            });
        }

        Ok(SaveRemoteResponse {
            success: true,
            etag: Some(new_etag),
            is_conflict: Some(false),
            error: None,
        })
    }).await.map_err(|e| format!("Sync write worker failed: {e}"))?
}

type OAuthCancelMap = std::collections::HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>;
static OAUTH_CANCEL_TOKENS: std::sync::OnceLock<std::sync::Mutex<OAuthCancelMap>> = std::sync::OnceLock::new();
fn oauth_cancel_tokens() -> &'static std::sync::Mutex<OAuthCancelMap> {
    OAUTH_CANCEL_TOKENS.get_or_init(|| std::sync::Mutex::new(OAuthCancelMap::new()))
}
struct OAuthCancelGuard { session_id: String }
impl Drop for OAuthCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut sessions) = oauth_cancel_tokens().lock() { sessions.remove(&self.session_id); }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OAuthLoopbackResponse {
    pub success: bool,
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
    pub raw_url: Option<String>,
}

#[tauri::command]
pub fn sync_oauth_loopback_cancel(session_id: String) -> bool {
    if let Ok(sessions) = oauth_cancel_tokens().lock() {
        if let Some(token) = sessions.get(&session_id) {
            token.store(true, std::sync::atomic::Ordering::SeqCst);
            return true;
        }
    }
    false
}

pub(crate) fn sync_oauth_html_body(en: bool, ok: bool) -> &'static str {
    if ok {
        l10n(
            en,
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Linden Leaf OAuth</title></head><body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px;\"><h2>Linden Leaf 授权成功</h2><p>已完成云端账户连接，您可以关闭此页面并返回应用。</p><script>setTimeout(function(){window.close();},600);</script></body></html>",
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Linden Leaf OAuth</title></head><body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px;\"><h2>Linden Leaf Authorization Succeeded</h2><p>Your cloud account is connected. You can close this page and return to the app.</p><script>setTimeout(function(){window.close();},600);</script></body></html>",
        )
    } else {
        l10n(
            en,
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Linden Leaf OAuth</title></head><body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px;\"><h2>授权未完成</h2><p>请返回 Linden Leaf 查看详细提示。</p></body></html>",
            "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Linden Leaf OAuth</title></head><body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px;\"><h2>Authorization Incomplete</h2><p>Please return to Linden Leaf for details.</p></body></html>",
        )
    }
}

#[tauri::command]
pub async fn sync_oauth_loopback_listen(
    app: tauri::AppHandle,
    port: Option<u16>,
    timeout_secs: Option<u64>,
    session_id: String,
    locale: Option<String>,
) -> Result<OAuthLoopbackResponse, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tauri::Emitter;

    let en = is_en_locale(locale.as_deref());
    if session_id.is_empty() {
        return Err(l10n(en, "缺少授权会话标识", "Missing OAuth session identifier").to_string());
    }
    let cancel_token = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut sessions = oauth_cancel_tokens()
            .lock()
            .map_err(|_| l10n(en, "无法管理授权会话", "Unable to manage OAuth sessions").to_string())?;
        if sessions.contains_key(&session_id) {
            return Err(l10n(en, "授权会话已存在", "OAuth session already exists").to_string());
        }
        sessions.insert(session_id.clone(), cancel_token.clone());
    }
    let _guard = OAuthCancelGuard { session_id: session_id.clone() };
    let bind_port = port.unwrap_or(18520);
    let addr = format!("127.0.0.1:{}", bind_port);
    let listener = TcpListener::bind(&addr).await.map_err(|e| {
        if en {
            format!("Failed to bind local OAuth callback port {}: {}", addr, e)
        } else {
            format!("无法绑定本地 OAuth 回调端口 {}: {}", addr, e)
        }
    })?;

    let _ = app.emit("oauth:listener-ready", serde_json::json!({ "port": bind_port, "sessionId": session_id }));

    let timeout_dur = std::time::Duration::from_secs(timeout_secs.unwrap_or(180).clamp(5, 600));
    let deadline = tokio::time::Instant::now() + timeout_dur;

    loop {
        if cancel_token.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(OAuthLoopbackResponse {
                success: false,
                code: None,
                state: None,
                error: Some("cancelled".into()),
                error_description: Some(
                    l10n(en, "用户已取消 OAuth 授权", "OAuth authorization cancelled by user").into(),
                ),
                raw_url: None,
            });
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Ok(OAuthLoopbackResponse {
                success: false,
                code: None,
                state: None,
                error: Some("timeout".into()),
                error_description: Some(
                    l10n(en, "等待浏览器 OAuth 回调超时", "Timed out waiting for browser OAuth callback").into(),
                ),
                raw_url: None,
            });
        }

        let step = std::cmp::min(remaining, std::time::Duration::from_millis(250));
        match tokio::time::timeout(step, listener.accept()).await {
            Ok(Ok((mut stream, _))) => {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");
                let path_part = first_line.split_whitespace().nth(1).unwrap_or("/");
                if path_part.starts_with("/favicon.ico") {
                    let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                }

                let full_url = format!("http://127.0.0.1:{}{}", bind_port, path_part);
                let parsed = reqwest::Url::parse(&full_url).ok();
                let mut code = None;
                let mut state = None;
                let mut error = None;
                let mut error_description = None;

                if let Some(ref u) = parsed {
                    for (k, v) in u.query_pairs() {
                        match k.as_ref() {
                            "code" => code = Some(v.into_owned()),
                            "state" => state = Some(v.into_owned()),
                            "error" => error = Some(v.into_owned()),
                            "error_description" => error_description = Some(v.into_owned()),
                            _ => {}
                        }
                    }
                }

                let html_body = sync_oauth_html_body(en, code.is_some() && error.is_none());
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html_body.len(),
                    html_body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;

                return Ok(OAuthLoopbackResponse {
                    success: code.is_some() && error.is_none(),
                    code,
                    state,
                    error,
                    error_description,
                    raw_url: Some(full_url),
                });
            }
            Ok(Err(e)) => {
                return Err(if en {
                    format!("Failed to receive OAuth callback: {}", e)
                } else {
                    format!("OAuth 回调接收失败: {}", e)
                });
            }
            Err(_) => {
                // Step timeout elapsed; loop again to check cancel & overall deadline
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_gzip_checks_the_entire_stream_and_size() {
        let original = vec![b'a'; 65536];
        let gzip = bounded_gzip(&original, false, 1024).unwrap();
        assert_eq!(bounded_gzip(&gzip, true, original.len()).unwrap(), original);
        assert!(bounded_gzip(&gzip, true, 1024).is_err());
        assert!(bounded_gzip(&gzip[..gzip.len() - 2], true, original.len()).is_err());
    }

    #[test]
    fn immutable_publication_is_idempotent_and_cannot_overwrite() {
        let path = std::env::temp_dir().join(format!("linden-object-{}-{}.pack", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        assert!(write_immutable_file(&path, b"initial").unwrap());
        assert!(write_immutable_file(&path, b"initial").unwrap());
        assert!(!write_immutable_file(&path, b"changed").unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"initial");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn test_validate_book_filename() {
        assert!(validate_book_filename("book.epub").is_ok());
        assert!(validate_book_filename("my-book_v2.pdf").is_ok());
        assert!(validate_book_filename("novel 123.mobi").is_ok());

        // Traversal attempts
        assert!(validate_book_filename("../../audit-target.txt").is_err());
        assert!(validate_book_filename("..\\target.txt").is_err());
        assert!(validate_book_filename("%2e%2e%2fattack.pdf").is_err());
        assert!(validate_book_filename(".").is_err());
        assert!(validate_book_filename("..").is_err());
        assert!(validate_book_filename(".hidden").is_err());
        assert!(validate_book_filename("").is_err());

        // Dangerous characters
        assert!(validate_book_filename("book?.pdf").is_err());
        assert!(validate_book_filename("book#anchor.epub").is_err());
        assert!(validate_book_filename("sub/dir/book.pdf").is_err());
    }

    #[test]
    fn test_sync_url_path_containment() {
        let config = SyncConfig {
            enabled: Some(true),
            server_type: Some("webdav".into()),
            server_url: Some("https://dav.jianguoyun.com/dav/".into()),
            username: Some("user".into()),
            remote_dir: Some("LindenLeaf".into()),
            ..Default::default()
        };

        let normal_url = get_sync_url(&config, "books/novel.epub").unwrap();
        assert_eq!(normal_url.as_str(), "https://dav.jianguoyun.com/dav/LindenLeaf/books/novel.epub");

        // Attempt traversal in sub_path
        let err_traversal = get_sync_url(&config, "books/../../audit-target.txt");
        assert!(err_traversal.is_err(), "Must reject path traversal in sub_path");

        // Attempt traversal in remote_dir
        let mut bad_config = config.clone();
        bad_config.remote_dir = Some("../LindenLeaf".into());
        assert!(get_sync_url(&bad_config, "test.json").is_err());
    }

    #[test]
    fn test_credential_origin_binding() {
        let saved = SyncConfig {
            enabled: Some(true),
            server_type: Some("webdav".into()),
            server_url: Some("https://dav.jianguoyun.com/dav/".into()),
            username: Some("user".into()),
            password: Some("secret".into()),
            has_password: Some(true),
            _pwd_encrypted: Some(false),
            remote_dir: Some("LindenLeaf".into()),
            credential_origin: Some("https://dav.jianguoyun.com".into()),
            ..Default::default()
        };

        // Same origin passes
        let req_same = SyncConfig {
            enabled: Some(true),
            server_type: Some("webdav".into()),
            server_url: Some("https://dav.jianguoyun.com/dav/custom/".into()),
            ..Default::default()
        };
        assert!(verify_credential_origin(&req_same, &saved).is_ok());

        // Cross origin fails!
        let req_evil = SyncConfig {
            enabled: Some(true),
            server_type: Some("webdav".into()),
            server_url: Some("https://attacker.example.com/dav/".into()),
            ..Default::default()
        };
        assert!(verify_credential_origin(&req_evil, &saved).is_err());
    }

    #[test]
    fn test_sync_locale_and_machine_prefixes() {
        // Legacy SyncConfig without `locale` deserializes cleanly with locale = None -> zh-CN default
        let cfg_legacy: SyncConfig = serde_json::from_str(r#"{"enabled": true}"#).unwrap();
        assert_eq!(cfg_legacy.locale, None);
        assert!(!is_en_locale(cfg_legacy.locale.as_deref()));

        let cfg_en: SyncConfig = serde_json::from_str(r#"{"enabled": true, "locale": "en"}"#).unwrap();
        assert_eq!(cfg_en.locale.as_deref(), Some("en"));
        assert!(is_en_locale(cfg_en.locale.as_deref()));

        // Preserve "ETag conflict: " and "PAYLOAD_TOO_LARGE: " machine prefixes verbatim
        for en in [false, true] {
            assert!(sync_etag_conflict_exists_msg(en).starts_with("ETag conflict: "));
            assert!(sync_etag_conflict_modified_msg(en).starts_with("ETag conflict: "));
            assert!(sync_etag_conflict_missing_msg(en).starts_with("ETag conflict: "));
            assert!(sync_payload_too_large_msg(en, 25_000_000).starts_with("PAYLOAD_TOO_LARGE: "));
        }
        assert!(sync_etag_conflict_modified_msg(true).contains("modified externally"));
        assert!(sync_etag_conflict_modified_msg(false).contains("外部被修改"));

        assert!(sync_oauth_html_body(true, true).contains("Authorization Succeeded"));
        assert!(sync_oauth_html_body(false, true).contains("授权成功"));
        assert!(sync_oauth_html_body(true, false).contains("Authorization Incomplete"));
        assert!(sync_oauth_html_body(false, false).contains("授权未完成"));
    }

    #[test]
    fn test_raw_upload_meta_and_base64_payload_helpers() {
        use base64::Engine as _;

        let meta_json = serde_json::json!({
            "config": {
                "enabled": true,
                "serverUrl": "https://dav.jianguoyun.com/dav/",
                "remoteDir": "LindenLeaf"
            },
            "fileName": "三体-第一部.epub"
        });
        let encoded_meta = base64::engine::general_purpose::STANDARD.encode(meta_json.to_string().as_bytes());
        let decoded_meta = decode_upload_meta_header(&encoded_meta).expect("valid meta header");
        assert_eq!(decoded_meta.file_name, "三体-第一部.epub");
        assert_eq!(decoded_meta.config.remote_dir.as_deref(), Some("LindenLeaf"));

        assert!(decode_upload_meta_header("").is_err());
        assert!(decode_upload_meta_header("!!!not-base64!!!").is_err());
        let bad_json = base64::engine::general_purpose::STANDARD.encode(br#"{"not":"valid"}"#);
        assert!(decode_upload_meta_header(&bad_json).is_err());

        let sample = vec![0x00, 0xFF, 0x10, 0x7A, 0x80, 0x42];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&sample);
        assert_eq!(decode_base64_payload(&b64).expect("valid base64 payload"), sample);
        assert!(decode_base64_payload("***invalid***").is_err());
    }

    #[test]
    fn test_sanitize_webdav_content_type_and_notes_filename() {
        assert_eq!(
            validate_book_filename("LindenLeaf_Reading_Notes_and_Stats.md").unwrap(),
            "LindenLeaf_Reading_Notes_and_Stats.md"
        );
        assert_eq!(
            sanitize_webdav_content_type(None).unwrap(),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            sanitize_webdav_content_type(Some("text/markdown; charset=utf-8")).unwrap(),
            "text/markdown; charset=utf-8"
        );
        assert!(sanitize_webdav_content_type(Some("text/plain\r\nX-Injected: bad")).is_err());
        assert!(sanitize_webdav_content_type(Some("text/plain\0bad")).is_err());
    }

    #[test]
    fn test_validate_sync_subpath_and_propfind_xml_parser() {
        assert_eq!(
            validate_sync_subpath("ll-sync-v3/replicas/act_abc.core.json.gz").unwrap(),
            "ll-sync-v3/replicas/act_abc.core.json.gz"
        );
        assert!(validate_sync_subpath("../escape.json").is_err());
        assert!(validate_sync_subpath("ll-sync-v3/.hidden.gz").is_err());
        assert!(validate_sync_subpath("ll-sync-v3/a%2fb.json").is_err());

        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/LindenLeaf/ll-sync-v3/replicas/</D:href>
            <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/LindenLeaf/ll-sync-v3/replicas/act_pc%2D1.core.json.gz</D:href>
            <D:propstat><D:prop><D:resourcetype/><D:getetag>"abc-123"</D:getetag><D:getcontentlength>4096</D:getcontentlength></D:prop></D:propstat>
          </D:response>
        </D:multistatus>"#;
        let parsed = parse_webdav_propfind_xml(xml, "/dav/LindenLeaf/ll-sync-v3/replicas/", "ll-sync-v3/replicas");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["name"], "ll-sync-v3/replicas/act_pc-1.core.json.gz");
        assert_eq!(parsed[0]["etag"], "abc-123");
        assert_eq!(parsed[0]["size"], 4096);
    }
}
