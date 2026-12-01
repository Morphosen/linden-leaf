use super::{is_safe_public_https_redirect, security::is_allowed_server_url};
use reqwest::{header, Client, Response, Url};
use serde::Serialize;
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

const FEED_BYTES: usize = 2 * 1024 * 1024;
const BOOK_BYTES: usize = 64 * 1024 * 1024;
const COVER_BYTES: usize = 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const FEED_ACCEPT: &str =
    "application/opds+json, application/atom+xml, application/json, application/xml, text/xml";

#[derive(Serialize)]
pub struct OpdsFeed {
    url: String,
    content: String,
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(addr) => {
            let [a, b, c, _] = addr.octets();
            !addr.is_private()
                && !addr.is_link_local()
                && !matches!(
                    (a, b, c),
                    (0 | 127 | 224..=255, _, _)
                        | (100, 64..=127, _)
                        | (192, 0, 0 | 2)
                        | (192, 88, 99)
                        | (198, 18 | 19, _)
                        | (198, 51, 100)
                        | (203, 0, 113)
                )
        }
        IpAddr::V6(addr) => {
            let [a, b, ..] = addr.segments();
            a & 0xe000 == 0x2000
                && a != 0x2002
                && a != 0x3fff
                && !(a == 0x2001 && (b < 0x0200 || b == 0x0db8))
        }
    }
}

fn check_url(raw: &str) -> Result<Url, String> {
    if raw.len() > 4096 {
        return Err("OPDS URL is too long".into());
    }
    let mut url = Url::parse(raw).map_err(|_| "Invalid OPDS URL")?;
    is_allowed_server_url(&url)?;
    is_safe_public_https_redirect(&url)?;
    let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
    if !url.username().is_empty()
        || url.password().is_some()
        || host
            .parse::<IpAddr>()
            .is_ok_and(|address| !public_address(address))
    {
        return Err("OPDS requires a public HTTPS address without embedded credentials".into());
    }
    url.set_fragment(None);
    Ok(url)
}

fn validate_addresses(
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, String> {
    let mut accepted = Vec::new();
    for address in addresses {
        if !public_address(address.ip()) || accepted.len() >= 32 {
            return Err("OPDS DNS resolution did not yield an allowed public address set".into());
        }
        accepted.push(address);
    }
    if accepted.is_empty() {
        return Err("OPDS host did not resolve".into());
    }
    Ok(accepted)
}

async fn opds_client(url: &Url) -> Result<Client, String> {
    let host = url.host_str().ok_or("OPDS host is missing")?;
    let mut client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(35))
        .user_agent("LindenLeaf/OPDS");
    if host.trim_matches(['[', ']']).parse::<IpAddr>().is_err() {
        let port = url.port_or_known_default().ok_or("OPDS port is missing")?;
        let addresses = tokio::time::timeout(
            Duration::from_secs(8),
            tokio::net::lookup_host((host, port)),
        )
        .await
        .map_err(|_| "OPDS name resolution timed out")?
        .map_err(|_| "OPDS name resolution failed")?;
        client = client.resolve_to_addrs(host, &validate_addresses(addresses)?);
    }
    client
        .build()
        .map_err(|_| "Could not configure the OPDS connection".into())
}

async fn fetch(raw: &str, accept: &str) -> Result<Response, String> {
    let mut url = check_url(raw)?;
    for hop in 0..=MAX_REDIRECTS {
        let response = opds_client(&url)
            .await?
            .get(url.clone())
            .header(header::ACCEPT, accept)
            .send()
            .await
            .map_err(|_| "OPDS server could not be reached")?;
        if response.status().is_redirection() {
            if hop == MAX_REDIRECTS {
                break;
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("OPDS redirect is missing a valid destination")?;
            let target = url.join(location).map_err(|_| "Invalid OPDS redirect")?;
            url = check_url(target.as_str())?;
            continue;
        }
        let status = response.status();
        return if status.is_success() {
            Ok(response)
        } else {
            Err(format!("OPDS HTTP status {status}"))
        };
    }
    Err("Too many OPDS redirects".into())
}

async fn read_bounded(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err("OPDS response exceeds its size limit".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "OPDS response could not be read")?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err("OPDS response exceeds its size limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn book_signature(bytes: &[u8], extension: &str) -> bool {
    match extension {
        "epub" | "docx" | "cbz" => bytes.starts_with(b"PK\x03\x04"),
        "pdf" => bytes.starts_with(b"%PDF-"),
        "mobi" | "azw" | "azw3" => bytes.get(60..68) == Some(b"BOOKMOBI"),
        _ => false,
    }
}

fn cover_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")
}

#[tauri::command]
pub async fn opds_fetch_feed(url: String) -> Result<OpdsFeed, String> {
    let response = fetch(&url, FEED_ACCEPT).await?;
    let final_url = response.url().to_string();
    let content = String::from_utf8(read_bounded(response, FEED_BYTES).await?)
        .map_err(|_| "OPDS feeds must use UTF-8")?;
    Ok(OpdsFeed {
        url: final_url,
        content,
    })
}

#[tauri::command]
pub async fn opds_download_book(
    url: String,
    extension: String,
) -> Result<tauri::ipc::Response, String> {
    if !matches!(
        extension.as_str(),
        "epub" | "pdf" | "mobi" | "azw" | "azw3" | "docx" | "cbz"
    ) {
        return Err("Unsupported OPDS book type".into());
    }
    let bytes = read_bounded(
        fetch(&url, "application/octet-stream, */*").await?,
        BOOK_BYTES,
    )
    .await?;
    if !book_signature(&bytes, &extension) {
        return Err("OPDS response is not the selected book type".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn opds_fetch_cover(url: String) -> Result<tauri::ipc::Response, String> {
    let bytes = read_bounded(
        fetch(&url, "image/png,image/jpeg,image/webp,image/gif").await?,
        COVER_BYTES,
    )
    .await?;
    if !cover_signature(&bytes) {
        return Err("Unsupported OPDS cover encoding".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opds_restricts_urls_and_resolved_destinations() {
        assert!(check_url("https://catalog.example.org/opds").is_ok());
        for url in [
            "http://catalog.example.org/opds",
            "https://user:pass@catalog.example.org/",
            "https://localhost/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://[::ffff:127.0.0.1]/",
        ] {
            assert!(check_url(url).is_err(), "{url}");
        }
        let public = "8.8.8.8:443".parse().unwrap();
        assert_eq!(validate_addresses([public]).unwrap(), [public]);
        for private in [
            "10.1.2.3:443",
            "169.254.169.254:443",
            "100.64.0.1:443",
            "[fc00::1]:443",
            "198.18.0.1:443",
        ] {
            assert!(
                validate_addresses([public, private.parse().unwrap()]).is_err(),
                "{private}"
            );
        }
    }

    #[test]
    fn books_and_cover_payloads_are_checked_without_network() {
        assert!(book_signature(b"%PDF-1.4", "pdf"));
        assert!(book_signature(b"PK\x03\x04book", "epub"));
        assert!(!book_signature(b"<!DOCTYPE html>", "epub"));
        assert!(!book_signature(b"%PDF-1.4", "exe"));
        assert!(cover_signature(b"GIF89a"));
        assert!(!cover_signature(
            b"<svg xmlns='http://www.w3.org/2000/svg'/>"
        ));
    }
}
