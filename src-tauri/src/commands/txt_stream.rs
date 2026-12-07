use encoding_rs::{Encoding, BIG5, GB18030, UTF_16BE, UTF_16LE, UTF_8, WINDOWS_1252};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::Response;

const MAX_STREAM_CHAPTER_BYTES: usize = 8 * 1024 * 1024;
const AUTO_CHUNK_BYTES: usize = 160 * 1024;
const MAX_ACTIVE_STREAMS: usize = 16;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TxtStreamChapterMeta {
    pub index: usize,
    pub title: String,
    pub start_byte: u64,
    pub end_byte: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TxtStreamMeta {
    pub stream_id: String,
    pub encoding: String,
    pub total_bytes: u64,
    pub chapters: Vec<TxtStreamChapterMeta>,
}

struct TxtStreamSession {
    file: Arc<Mutex<File>>,
    chapters: Vec<(u64, u64)>,
    size: u64,
    modified: Option<std::time::SystemTime>,
}

static TXT_STREAMS: OnceLock<Mutex<HashMap<String, TxtStreamSession>>> = OnceLock::new();
static NEXT_STREAM_SEQ: AtomicU64 = AtomicU64::new(1);

fn streams_store() -> &'static Mutex<HashMap<String, TxtStreamSession>> {
    TXT_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

const COMMON_HAN: &str = "的一是在不了有和人這这中大為为上個个國国我以要他時时來来用們们生到作地於于出就分對对成會会可主發发年動动同工也能下過过子說说產产種种面而方後后多定行學学與与法所民得經经之進进著等部語语門门風风書书長长見见東东開开話话時间間章第回聲声葉叶裡里隨随說说讀读樂乐頭头那不從从將将還还心其前看您好世你好界請请問问歡欢迎迎記记體体臺台灣湾簡简繁設设置置";

fn han_score(text: &str) -> i32 {
    text.chars().map(|ch| match ch {
        '\u{FFFD}' => -16,
        '，' | '。' | '、' | '！' | '？' | '：' | '「' | '」' => 4,
        '\u{3400}'..='\u{9fff}' if COMMON_HAN.contains(ch) => 5,
        '\u{3400}'..='\u{9fff}' => 1,
        _ => 0,
    }).sum()
}

fn detect_txt_encoding(sample: &[u8], partial: bool) -> (&'static Encoding, usize) {
    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (UTF_8, 3);
    }
    if sample.starts_with(&[0xFE, 0xFF]) {
        return (UTF_16BE, 2);
    }
    if sample.starts_with(&[0xFF, 0xFE]) {
        return (UTF_16LE, 2);
    }
    let pairs = sample.len() / 2;
    if pairs >= 8 {
        let (even, odd) = sample.chunks_exact(2).fold((0, 0), |(even, odd), pair| {
            (even + usize::from(pair[0] == 0), odd + usize::from(pair[1] == 0))
        });
        if odd > pairs / 4 && even * 4 < odd { return (UTF_16LE, 0); }
        if even > pairs / 4 && odd * 4 < even { return (UTF_16BE, 0); }
    }
    match std::str::from_utf8(sample) {
        Ok(_) => return (UTF_8, 0),
        Err(err) if partial && err.error_len().is_none() => return (UTF_8, 0),
        Err(_) => {}
    }
    let score = |encoding: &'static Encoding| {
        let mut text = String::with_capacity(sample.len() * 3);
        let mut decoder = encoding.new_decoder_without_bom_handling();
        let _ = decoder.decode_to_string(sample, &mut text, !partial);
        han_score(&text)
    };
    let gb = score(GB18030);
    let big5 = score(BIG5);
    if big5 > gb && big5 >= 8 { (BIG5, 0) }
    else if gb >= 8 { (GB18030, 0) }
    else { (WINDOWS_1252, 0) }
}

fn text_unit_width(bytes: &[u8], encoding: &'static Encoding) -> usize {
    let first = bytes[0];
    if encoding == UTF_8 {
        return match first {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => 1,
        };
    }
    if (encoding == GB18030 || encoding == BIG5) && (0x81..=0xfe).contains(&first) {
        return match bytes.get(1).copied() {
            None => 2,
            Some(b'0'..=b'9') if encoding == GB18030 => 4,
            Some(0x40..=0x7e | 0xa1..=0xfe) => 2,
            Some(0x80..=0xa0) if encoding == GB18030 => 2,
            _ => 1,
        };
    }
    1
}

fn read_text_segment(
    reader: &mut BufReader<&mut File>, buf: &mut Vec<u8>, encoding: &'static Encoding,
) -> std::io::Result<bool> {
    buf.clear();
    let mut complete = false;
    if encoding == UTF_16LE || encoding == UTF_16BE {
        let decode_unit = if encoding == UTF_16LE { u16::from_le_bytes } else { u16::from_be_bytes };
        while buf.len() < AUTO_CHUNK_BYTES {
            let available = reader.fill_buf()?;
            if available.is_empty() { return Ok(true); }
            let limit = available.len().min(AUTO_CHUNK_BYTES - buf.len()) & !1;
            if limit == 0 {
                let first = available[0];
                reader.consume(1);
                buf.push(first);
                let Some(second) = reader.fill_buf()?.first().copied() else { return Ok(true); };
                reader.consume(1);
                buf.push(second);
                complete = decode_unit([first, second]) == u16::from(b'\n');
            } else {
                let newline = available[..limit].chunks_exact(2)
                    .position(|pair| decode_unit([pair[0], pair[1]]) == u16::from(b'\n'));
                let taken = newline.map_or(limit, |index| 2 * (index + 1));
                buf.extend_from_slice(&available[..taken]);
                reader.consume(taken);
                complete = newline.is_some();
            }
            if complete { break; }
        }
        if !complete {
            let end = buf.len();
            let last = decode_unit([buf[end - 2], buf[end - 1]]);
            if (0xd800..=0xdbff).contains(&last) && !reader.fill_buf()?.is_empty() {
                buf.truncate(end - 2);
                reader.seek_relative(-2)?;
            }
        }
    } else {
        reader.by_ref().take(AUTO_CHUNK_BYTES as u64).read_until(b'\n', buf)?;
        complete = buf.last() == Some(&b'\n') || reader.fill_buf()?.is_empty();
        if !complete {
            let mut boundary = 0;
            while boundary < buf.len() {
                let width = text_unit_width(&buf[boundary..], encoding);
                if boundary + width > buf.len() { break; }
                boundary += width;
            }
            if boundary < buf.len() {
                reader.seek_relative(-((buf.len() - boundary) as i64))?;
                buf.truncate(boundary);
            }
        }
    }
    Ok(complete)
}

fn is_cjk_num_char(c: char) -> bool {
    c.is_ascii_digit()
        || matches!(
            c,
            '零' | '〇'
                | '一'
                | '二'
                | '两'
                | '三'
                | '四'
                | '五'
                | '六'
                | '七'
                | '八'
                | '九'
                | '十'
                | '百'
                | '千'
                | '万'
                | '壹'
                | '贰'
                | '貳'
                | '叁'
                | '參'
                | '肆'
                | '伍'
                | '陆'
                | '陸'
                | '柒'
                | '捌'
                | '玖'
                | '拾'
                | '佰'
                | '仟'
                | '萬'
        )
}

fn is_cjk_chapter_unit(c: char) -> bool {
    matches!(
        c,
        '章' | '回' | '节' | '節' | '卷' | '集' | '部' | '篇' | '幕' | '话' | '話' | '折' | '出' | '讲' | '講' | '场' | '場' | '辑' | '輯' | '案' | '首'
    )
}

fn is_standalone_heading(trimmed: &str) -> bool {
    const STANDALONE: &[&str] = &[
        "序言", "前言", "引子", "楔子", "尾声", "尾聲", "后记", "後記", "跋", "附录", "附錄",
        "自序", "译者序", "譯者序", "导言", "導言", "序章", "终章", "終章", "内容简介", "Contents",
        "Prologue", "Epilogue", "Preface", "Foreword", "Introduction", "Appendix",
    ];
    STANDALONE
        .iter()
        .any(|kw| trimmed.strip_prefix(*kw).is_some_and(|rest| {
            matches!(rest.chars().next(), None | Some(' ' | '：' | ':'))
        }))
}

fn strip_heading_brackets(s: &str) -> &str {
    let s = s.trim();
    if let Some(inner) = s.strip_prefix('【').and_then(|x| x.strip_suffix('】')) {
        return inner.trim();
    }
    if let Some(inner) = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        return inner.trim();
    }
    s
}

fn is_txt_heading_line(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('\u{3000}').trim();
    if trimmed.is_empty() {
        return None;
    }
    let char_count = trimmed.chars().count();
    if char_count > 68 {
        return None;
    }
    if trimmed.ends_with('。') || trimmed.ends_with('！') || trimmed.ends_with('？') {
        if char_count > 24 {
            return None;
        }
    }

    if is_standalone_heading(trimmed) {
        return Some(trimmed.to_string());
    }

    if let Some(rest) = trimmed.strip_prefix('#') {
        let heading = rest.trim_start_matches('#').trim();
        if !heading.is_empty() && heading.chars().count() <= 60 {
            return Some(heading.to_string());
        }
    }

    let check_target = strip_heading_brackets(trimmed);
    if let Some(after_di) = check_target.strip_prefix('第') {
        let after_ws = after_di.trim_start();
        let mut num_chars = 0usize;
        let mut byte_idx = 0usize;
        for (idx, ch) in after_ws.char_indices() {
            if is_cjk_num_char(ch) {
                num_chars += 1;
                byte_idx = idx + ch.len_utf8();
            } else {
                break;
            }
        }
        if num_chars > 0 {
            let tail = after_ws[byte_idx..].trim_start();
            if let Some(unit) = tail.chars().next() {
                if is_cjk_chapter_unit(unit) {
                    let after_unit = tail[unit.len_utf8()..].trim_start();
                    if after_unit.is_empty()
                        || after_unit.starts_with(' ')
                        || after_unit.starts_with(':')
                        || after_unit.starts_with('：')
                        || after_unit.starts_with('-')
                        || after_unit.starts_with('—')
                        || after_unit.chars().count() <= 36
                    {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
    }

    let lower = check_target.to_ascii_lowercase();
    for en_prefix in ["chapter ", "section ", "book ", "part ", "act ", "scene ", "canto "] {
        if let Some(rest) = lower.strip_prefix(en_prefix) {
            let tok = rest.trim_start();
            if tok
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit() || matches!(c, 'i' | 'v' | 'x' | 'l' | 'c' | 'd' | 'm'))
            {
                return Some(trimmed.to_string());
            }
        }
    }

    None
}

fn index_txt_file(file: &mut File) -> Result<(String, u64, Vec<TxtStreamChapterMeta>), String> {
    let total_bytes = file.metadata().map_err(|e| format!("Cannot inspect TXT file: {e}"))?.len();
    let mut sample = Vec::with_capacity(64 * 1024);
    let mut sampled = 0;
    loop {
        sample.clear();
        let count = file.by_ref().take(64 * 1024).read_to_end(&mut sample)
            .map_err(|e| format!("Cannot sample TXT file: {e}"))?;
        sampled += count as u64;
        if count == 0 || sampled >= total_bytes {
            break;
        }
        if !sample.iter().all(|&byte| byte != 0 && byte.is_ascii()) {
            // Include the next block so a legacy character at a block boundary is not mistaken for partial UTF-8.
            sampled += file.by_ref().take(64 * 1024).read_to_end(&mut sample)
                .map_err(|e| format!("Cannot sample TXT file: {e}"))? as u64;
            break;
        }
    }
    let (encoding, bom) = detect_txt_encoding(&sample, sampled < total_bytes);
    // A BOM only identifies the encoding at the very start of the file.
    let start = if sampled == sample.len() as u64 { bom as u64 } else { 0 };
    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("Cannot seek TXT file: {e}"))?;

    let mut chapters = Vec::new();
    let mut cur_start = start;
    const FRONT_MATTER: &str = "序言 / Front Matter";
    let mut cur_title = FRONT_MATTER.to_string();
    let mut cur_has_content = false;
    let mut cont_count = 1usize;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buffer = Vec::with_capacity(1024);
    let mut offset = start;
    let mut continued_line = false;

    let push_chapter = |chapters: &mut Vec<TxtStreamChapterMeta>, title, start_byte, end_byte| {
        chapters.push(TxtStreamChapterMeta { index: chapters.len(), title, start_byte, end_byte });
    };
    let segment_title = |title: &str, part| {
        if part == 1 { title.to_owned() }
        else if title == FRONT_MATTER { format!("Part {part}") }
        else { format!("{title} ({part})") }
    };
    loop {
        let complete = read_text_segment(&mut reader, &mut buffer, encoding)
            .map_err(|e| format!("Failed scanning TXT stream: {e}"))?;
        if buffer.is_empty() { break; }
        let line_start = offset;
        offset += buffer.len() as u64;
        let heading = if complete && !continued_line && buffer.len() <= 1024 {
            let (line, malformed) = encoding.decode_without_bom_handling(&buffer);
            if !malformed { is_txt_heading_line(&line) } else { None }
        } else {
            None
        };
        continued_line = !complete;

        if let Some(title) = heading {
            if cur_has_content && line_start > cur_start {
                push_chapter(&mut chapters, segment_title(&cur_title, cont_count), cur_start, line_start);
                cur_start = line_start;
            }
            cur_title = title;
            cont_count = 1;
            cur_has_content = false;
        } else {
            if !buffer.iter().all(u8::is_ascii_whitespace) { cur_has_content = true; }
            if offset - cur_start >= AUTO_CHUNK_BYTES as u64 {
                push_chapter(&mut chapters, segment_title(&cur_title, cont_count), cur_start, offset);
                cur_start = offset;
                cont_count += 1;
                cur_has_content = false;
            }
        }
    }

    if cur_start < offset || chapters.is_empty() {
        push_chapter(&mut chapters, segment_title(&cur_title, cont_count), cur_start, offset);
    }
    Ok((encoding.name().to_ascii_lowercase(), total_bytes, chapters))
}

fn read_txt_chapter_bytes(
    file: &mut File,
    start_byte: u64,
    end_byte: u64,
) -> Result<Vec<u8>, String> {
    let len = end_byte.checked_sub(start_byte).ok_or("Invalid TXT chapter byte range")?;
    if len > MAX_STREAM_CHAPTER_BYTES as u64 {
        return Err(format!("TXT chapter slice exceeds {} bytes limit", MAX_STREAM_CHAPTER_BYTES));
    }
    file.seek(SeekFrom::Start(start_byte))
        .map_err(|e| format!("Cannot seek TXT chapter: {e}"))?;
    let mut out = vec![0u8; len as usize];
    file.read_exact(&mut out)
        .map_err(|e| format!("Cannot read TXT chapter bytes: {e}"))?;
    Ok(out)
}

#[tauri::command]
pub async fn txt_open_stream(
    file_path: String,
) -> Result<TxtStreamMeta, String> {
    tokio::task::spawn_blocking(move || {
        let path = crate::commands::fs::authorize_read_path(&file_path, Some(&["txt", "md", "text"]))?;
        let mut file = File::open(&path).map_err(|e| format!("Cannot open TXT file: {e}"))?;
        let initial = file.metadata().map_err(|e| format!("Cannot inspect TXT file: {e}"))?;
        if !initial.is_file() { return Err("TXT source must be a regular file".into()); }
        let (encoding, total_bytes, chapters) = index_txt_file(&mut file)?;
        let current = file.metadata().map_err(|e| format!("Cannot inspect TXT file: {e}"))?;
        if current.len() != initial.len() || current.modified().ok() != initial.modified().ok() {
            return Err("TXT file changed while it was being indexed".into());
        }
        let seq = NEXT_STREAM_SEQ.fetch_add(1, Ordering::Relaxed);
        let stream_id = format!("txts_{seq}");
        let ranges: Vec<(u64, u64)> = chapters
            .iter()
            .map(|c| (c.start_byte, c.end_byte))
            .collect();

        let mut guard = streams_store()
            .lock()
            .map_err(|e| format!("TXT stream store poisoned: {e}"))?;
        if guard.len() >= MAX_ACTIVE_STREAMS {
            return Err("Too many TXT streams are open".into());
        }
        guard.insert(
            stream_id.clone(),
            TxtStreamSession {
                file: Arc::new(Mutex::new(file)),
                chapters: ranges,
                size: current.len(),
                modified: current.modified().ok(),
            },
        );
        Ok(TxtStreamMeta {
            stream_id,
            encoding,
            total_bytes,
            chapters,
        })
    })
    .await
    .map_err(|e| format!("TXT open stream worker failed: {e}"))?
}

#[tauri::command]
pub async fn txt_read_chapter(
    stream_id: String,
    chapter_index: usize,
) -> Result<Response, String> {
    let (file, start_byte, end_byte, size, modified) = {
        let guard = streams_store()
            .lock()
            .map_err(|e| format!("TXT stream store poisoned: {e}"))?;
        let sess = guard
            .get(&stream_id)
            .ok_or_else(|| format!("Unknown TXT stream id: {stream_id}"))?;
        let &(start_byte, end_byte) = sess
            .chapters
            .get(chapter_index)
            .ok_or_else(|| format!("Chapter index {chapter_index} out of bounds"))?;
        (sess.file.clone(), start_byte, end_byte, sess.size, sess.modified)
    };
    let bytes = tokio::task::spawn_blocking(move || {
        let mut file = file.lock().map_err(|e| format!("TXT reader lock poisoned: {e}"))?;
        let current = file.metadata().map_err(|e| format!("Cannot inspect TXT file: {e}"))?;
        if current.len() != size || current.modified().ok() != modified {
            return Err("TXT file changed after its chapters were indexed".into());
        }
        read_txt_chapter_bytes(&mut file, start_byte, end_byte)
    })
        .await
        .map_err(|e| format!("TXT read chapter worker failed: {e}"))??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn txt_close_stream(stream_id: String) -> bool {
    streams_store()
        .lock()
        .map(|mut g| g.remove(&stream_id).is_some())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_txt_stream_utf8_chapter_indexing_and_slice() {
        let dir = std::env::temp_dir().join(format!("linden_txt_stream_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("novel.txt");
        let content = "\u{FEFF}序言\n这是开篇简介。\n\n第一章 初入江湖\n少年背起行囊。\n第二章 风雨同舟\n长风破浪会有时。\n";
        std::fs::write(&file, content.as_bytes()).unwrap();

        let mut input = File::open(&file).unwrap();
        let (enc, total, chapters) = index_txt_file(&mut input).unwrap();
        assert_eq!(enc, "utf-8");
        assert_eq!(total as usize, content.as_bytes().len());
        assert_eq!(chapters.len(), 3);
        assert_eq!(chapters[0].title, "序言");
        assert_eq!(chapters[1].title, "第一章 初入江湖");
        assert_eq!(chapters[2].title, "第二章 风雨同舟");

        let ch1 = String::from_utf8(
            read_txt_chapter_bytes(&mut input, chapters[1].start_byte, chapters[1].end_byte).unwrap(),
        )
        .unwrap();
        assert!(ch1.starts_with("第一章 初入江湖"));
        assert!(ch1.contains("少年背起行囊"));

        let ch2 = String::from_utf8(
            read_txt_chapter_bytes(&mut input, chapters[2].start_byte, chapters[2].end_byte).unwrap(),
        )
        .unwrap();
        assert!(ch2.starts_with("第二章 风雨同舟"));
        drop(input);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_txt_stream_splits_giant_section_cleanly() {
        let dir = std::env::temp_dir().join(format!("linden_txt_giant_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("giant.txt");
        let line = "这是一段没有任何章节标题的正文内容用来测试大文件换行安全切分能力。\n";
        let mut text = String::with_capacity(240 * 1024);
        while text.len() < 400 * 1024 {
            text.push_str(line);
        }
        std::fs::write(&file, text.as_bytes()).unwrap();

        let mut input = File::open(&file).unwrap();
        let (_, _, chapters) = index_txt_file(&mut input).unwrap();
        assert_eq!(chapters.len(), 3);
        assert_eq!(chapters[1].title, "Part 2");
        assert_eq!(chapters[2].title, "Part 3");
        for c in &chapters {
            let bytes = read_txt_chapter_bytes(&mut input, c.start_byte, c.end_byte).unwrap();
            assert!(std::str::from_utf8(&bytes).is_ok(), "Each slice must remain valid UTF-8");
        }
        drop(input);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn streaming_keeps_large_legacy_encoded_titles_and_body() {
        use std::io::Write as _;
        let text = format!("第一章 歡迎來到臺灣\n{}{}\n第二章 同舟\n終章正文",
            "這是第一個故事，歡迎閱讀。".repeat(3_000), "abc".repeat(1_450_000));
        for encoding in [GB18030, BIG5, UTF_16LE, UTF_16BE] {
            let mut temp = tempfile::tempfile().unwrap();
            let mut bom = 0;
            if encoding == UTF_16LE || encoding == UTF_16BE {
                let little_endian = encoding == UTF_16LE;
                let mut bytes = Vec::with_capacity(text.len() * 2);
                bytes.extend_from_slice(if little_endian { &[0xff, 0xfe] } else { &[0xfe, 0xff] });
                for word in text.encode_utf16() {
                    bytes.extend_from_slice(&if little_endian { word.to_le_bytes() } else { word.to_be_bytes() });
                }
                temp.write_all(&bytes).unwrap();
                bom = 2;
            } else {
                let (bytes, _, malformed) = encoding.encode(&text);
                assert!(!malformed);
                temp.write_all(&bytes).unwrap();
            }
            temp.rewind().unwrap();
            let (name, size, chapters) = index_txt_file(&mut temp).unwrap();
            assert!(size > 4 * 1024 * 1024);
            assert_eq!(name, encoding.name().to_ascii_lowercase());
            assert_eq!(chapters[0].title, "第一章 歡迎來到臺灣");
            assert_eq!(chapters.last().unwrap().title, "第二章 同舟");
            let mut offset = bom;
            let mut decoded = String::new();
            for chapter in chapters {
                assert_eq!(offset, chapter.start_byte);
                let bytes = read_txt_chapter_bytes(&mut temp, chapter.start_byte, chapter.end_byte).unwrap();
                let (section, malformed) = encoding.decode_without_bom_handling(&bytes);
                assert!(!malformed, "Slice includes a partial {name} character");
                decoded.push_str(&section);
                offset = chapter.end_byte;
            }
            assert_eq!(offset, size);
            assert!(decoded == text, "{name} changed the decoded text");
        }
    }

    #[test]
    fn streaming_detects_legacy_text_after_a_long_ascii_prefix() {
        use std::io::Write as _;
        let text = "abc\n".repeat(1_120_000) + "第一章 歡迎閱讀\n這是一個故事。";
        let (bytes, _, malformed) = GB18030.encode(&text);
        assert!(!malformed);
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(&bytes).unwrap();
        file.rewind().unwrap();
        let (encoding, _, chapters) = index_txt_file(&mut file).unwrap();
        assert_eq!(encoding, "gb18030");
        assert_eq!(chapters.last().unwrap().title, "第一章 歡迎閱讀");
    }
}
