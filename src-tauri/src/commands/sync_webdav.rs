pub(crate) fn percent_decode_utf8(input: &str) -> String {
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

pub(crate) fn extract_xml_tag_value(block: &str, local_name: &str) -> Option<String> {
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
        if is_collection && prefix.trim_matches('/') != "ll4" {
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
        let Some(rel_leaf) = decoded_href.strip_prefix(&format!("{}/", norm_col)) else {
            continue;
        };
        if rel_leaf.is_empty() || rel_leaf.starts_with('.') || rel_leaf.contains('/') {
            continue;
        }
        let rel_leaf = rel_leaf.to_string();
        let full_rel_name = if norm_prefix.is_empty() {
            rel_leaf
        } else {
            format!("{}/{}", norm_prefix, rel_leaf)
        };
        let etag = extract_xml_tag_value(block, "getetag")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let size = extract_xml_tag_value(block, "getcontentlength")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        entries.push(serde_json::json!({
            "name": full_rel_name, "isDir": is_collection,
            "etag": if etag.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(etag) },
            "size": size,
            "modifiedTime": 0,
            "lastModified": extract_xml_tag_value(block, "getlastmodified")
        }));
    }
    entries
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct WebDavPageMeta {
    pub(crate) next_href: Option<String>,
    pub(crate) next_token: Option<String>,
    pub(crate) truncated: bool,
}

fn extract_next_link_from_header(link_header: &str) -> Option<String> {
    for part in link_header.split(',') {
        let trimmed = part.trim();
        let Some(open) = trimmed.find('<') else { continue };
        let Some(close) = trimmed[open + 1..].find('>') else { continue };
        let href = trimmed[open + 1..open + 1 + close].trim();
        let rest = &trimmed[open + 1 + close + 1..].to_ascii_lowercase();
        let is_next = rest.split(';').any(|seg| {
            let s = seg.trim();
            s == "rel=\"next\"" || s == "rel=next" || s == "rel='next'"
        });
        if is_next && !href.is_empty() {
            return Some(href.to_string());
        }
    }
    None
}

pub(crate) fn extract_webdav_page_meta(xml: &str, headers: &[(&str, &str)]) -> WebDavPageMeta {
    let mut header_next_href = None;
    let mut header_next_token = None;
    let mut header_truncated = false;
    for (k, v) in headers {
        let lower_k = k.to_ascii_lowercase();
        let val = v.trim();
        if lower_k == "link" && header_next_href.is_none() {
            header_next_href = extract_next_link_from_header(val);
        } else if (lower_k == "x-next-page-token" || lower_k == "x-continuation-token") && !val.is_empty() && header_next_token.is_none() {
            header_next_token = Some(val.to_string());
        } else if lower_k == "x-truncated" && val.eq_ignore_ascii_case("true") {
            header_truncated = true;
        }
    }
    let next_href = header_next_href
        .or_else(|| extract_xml_tag_value(xml, "next-href"))
        .or_else(|| extract_xml_tag_value(xml, "nextHref"))
        .filter(|s| !s.trim().is_empty());
    let next_token = header_next_token
        .or_else(|| extract_xml_tag_value(xml, "next-page-token"))
        .or_else(|| extract_xml_tag_value(xml, "nextPageToken"))
        .or_else(|| extract_xml_tag_value(xml, "continuation-token"))
        .filter(|s| !s.trim().is_empty());
    let truncated = header_truncated
        || extract_xml_tag_value(xml, "truncated").map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(false)
        || extract_xml_tag_value(xml, "is-truncated").map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(false);
    WebDavPageMeta { next_href, next_token, truncated }
}

pub(crate) fn resolve_next_webdav_page(
    base_url: &reqwest::Url,
    current_url: &reqwest::Url,
    meta: &WebDavPageMeta,
    seen_cursors: &mut std::collections::HashSet<String>,
) -> Result<Option<(reqwest::Url, Option<String>)>, String> {
    if let Some(href) = meta.next_href.as_deref() {
        let next = current_url.join(href).map_err(|e| format!("Invalid WebDAV pagination URL: {e}"))?;
        if next.origin() != base_url.origin() {
            return Err("WebDAV pagination URL crossed origin".to_string());
        }
        let key = format!("href:{}", next.as_str());
        if !seen_cursors.insert(key) {
            return Err("Repeated WebDAV listing cursor".to_string());
        }
        return Ok(Some((next, None)));
    }
    if let Some(token) = meta.next_token.as_deref() {
        let key = format!("tok:{token}");
        if !seen_cursors.insert(key) {
            return Err("Repeated WebDAV listing cursor".to_string());
        }
        let mut next = base_url.clone();
        next.query_pairs_mut().append_pair("pageToken", token);
        return Ok(Some((next, Some(token.to_string()))));
    }
    if meta.truncated {
        return Err("WEBDAV_LISTING_TRUNCATED: WebDAV directory listing was truncated without a continuation cursor".to_string());
    }
    Ok(None)
}

/// Validates an ETag for RFC 7232 conditional `DELETE` (`If-Match`).
/// Only strong quoted ETags (`"..."`) prove exact identity for conditional deletion.
/// Missing, empty, unquoted, or weak (`W/"..."`) ETags return `Ok(None)` so callers
/// skip deletion rather than downgrading to an unconditional `DELETE`.
pub(crate) fn validate_conditional_delete_etag(etag: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = etag.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.contains('\r') || raw.contains('\n') || raw.contains('\0') {
        return Err("Invalid If-Match ETag header".to_string());
    }
    if raw.starts_with("W/\"") && raw.ends_with('"') && raw.len() >= 4 {
        return Ok(None);
    }
    if raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2 && !raw[1..raw.len() - 1].contains('"') {
        return Ok(Some(raw.to_string()));
    }
    Ok(None)
}

pub(crate) fn classify_webdav_delete_status(status: u16) -> Option<bool> {
    if (200..300).contains(&status) || status == 404 || status == 410 {
        Some(true)
    } else if status == 412 {
        Some(false)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_discovery_returns_only_direct_child_collections() {
        let xml = r#"<D:multistatus xmlns:D="DAV:">
          <D:response><D:href>/root/ll4/</D:href><D:collection/></D:response>
          <D:response><D:href>/root/ll4/lib_a/</D:href><D:collection/></D:response>
          <D:response><D:href>/root/ll4/lib_a/main/</D:href><D:collection/></D:response>
          <D:response><D:href>/root/ll4_other/lib_b/</D:href><D:collection/></D:response>
          <D:response><D:href>/root/ll4/.trash/</D:href><D:collection/></D:response>
        </D:multistatus>"#;
        let entries = parse_webdav_propfind_xml(xml, "/root/ll4/", "ll4");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], "ll4/lib_a");
        assert_eq!(entries[0]["isDir"], true);
    }

    #[test]
    fn test_webdav_propfind_xml_parsing_filters_directories_and_hidden_files() {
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
        assert_eq!(parsed[0]["etag"], "\"abc-123\"");
        assert_eq!(parsed[0]["size"], 4096);
    }

    #[test]
    fn test_webdav_etag_preservation_and_conditional_delete_validation() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/ll4/lib1/main/strong.pack</D:href>
            <D:propstat><D:prop><D:resourcetype/><D:getetag>&quot;strong-1&quot;</D:getetag><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/ll4/lib1/main/weak.pack</D:href>
            <D:propstat><D:prop><D:resourcetype/><D:getetag>W/"weak-2"</D:getetag><D:getcontentlength>12</D:getcontentlength></D:prop></D:propstat>
          </D:response>
        </D:multistatus>"#;
        let parsed = parse_webdav_propfind_xml(xml, "/dav/ll4/lib1/main/", "ll4/lib1/main");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["etag"], "\"strong-1\"");
        assert_eq!(parsed[1]["etag"], "W/\"weak-2\"");

        assert_eq!(validate_conditional_delete_etag(Some("\"strong-1\"")).unwrap(), Some("\"strong-1\"".to_string()));
        assert_eq!(validate_conditional_delete_etag(Some("W/\"weak-2\"")).unwrap(), None);
        assert_eq!(validate_conditional_delete_etag(Some("unquoted")).unwrap(), None);
        assert_eq!(validate_conditional_delete_etag(None).unwrap(), None);
        assert!(validate_conditional_delete_etag(Some("\"bad\r\nheader\"")).is_err());

        assert_eq!(classify_webdav_delete_status(204), Some(true));
        assert_eq!(classify_webdav_delete_status(404), Some(true));
        assert_eq!(classify_webdav_delete_status(410), Some(true));
        assert_eq!(classify_webdav_delete_status(412), Some(false));
        assert_eq!(classify_webdav_delete_status(500), None);
    }

    #[test]
    fn test_webdav_pagination_cursor_cycle_and_truncation_guards() {
        let base = reqwest::Url::parse("https://dav.example.com/dav/LindenLeaf/ll4/lib1/main/").unwrap();
        let mut seen = std::collections::HashSet::new();

        let xml_tok = r#"<D:multistatus xmlns:D="DAV:"><D:next-page-token>cursor-2</D:next-page-token></D:multistatus>"#;
        let meta_tok = extract_webdav_page_meta(xml_tok, &[]);
        let (next_u, tok) = resolve_next_webdav_page(&base, &base, &meta_tok, &mut seen).unwrap().unwrap();
        assert_eq!(tok.as_deref(), Some("cursor-2"));
        assert!(next_u.as_str().contains("pageToken=cursor-2"));

        let err_cycle = resolve_next_webdav_page(&base, &next_u, &meta_tok, &mut seen).unwrap_err();
        assert!(err_cycle.contains("Repeated WebDAV listing cursor"));

        let meta_link = extract_webdav_page_meta("<D:multistatus/>", &[("Link", "</dav/LindenLeaf/ll4/lib1/main/?page=3>; rel=\"next\"")]);
        let (next_link, link_tok) = resolve_next_webdav_page(&base, &base, &meta_link, &mut seen).unwrap().unwrap();
        assert!(link_tok.is_none());
        assert_eq!(next_link.as_str(), "https://dav.example.com/dav/LindenLeaf/ll4/lib1/main/?page=3");

        let cross_meta = extract_webdav_page_meta("<D:multistatus/>", &[("Link", "<https://evil.example/steal>; rel=\"next\"")]);
        assert!(resolve_next_webdav_page(&base, &base, &cross_meta, &mut seen).unwrap_err().contains("crossed origin"));

        let trunc_xml = extract_webdav_page_meta("<D:multistatus><D:truncated>true</D:truncated></D:multistatus>", &[]);
        assert!(resolve_next_webdav_page(&base, &base, &trunc_xml, &mut seen).unwrap_err().contains("WEBDAV_LISTING_TRUNCATED"));
        let trunc_hdr = extract_webdav_page_meta("<D:multistatus/>", &[("X-Truncated", "true")]);
        assert!(resolve_next_webdav_page(&base, &base, &trunc_hdr, &mut seen).unwrap_err().contains("WEBDAV_LISTING_TRUNCATED"));
    }
}
