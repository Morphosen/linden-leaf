use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::State;

const MAX_INDEX_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;

// This file is a disposable index of IndexedDB snapshots. On affected SQLite
// versions the exclusive, single connection prevents competing WAL writers.
pub struct SearchDb(Arc<Mutex<Connection>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSection {
    folded_text: String,
    section: Value,
}

impl SearchDb {
    pub fn open(cache_dir: Option<PathBuf>) -> Result<Self, String> {
        if let Some(dir) = cache_dir {
            let opened = (|| {
                std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                let connection = Connection::open(dir.join("search_index.db"))
                    .map_err(|error| error.to_string())?;
                Self::initialize(connection, true).map_err(|error| error.to_string())
            })();
            match opened {
                Ok(index) => return Ok(index),
                Err(error) => eprintln!("[Search] Opening the derived disk index failed: {error}"),
            }
        }
        Self::initialize(
            Connection::open_in_memory().map_err(|error| error.to_string())?,
            false,
        )
        .map_err(|error| error.to_string())
    }

    fn initialize(connection: Connection, file_backed: bool) -> rusqlite::Result<Self> {
        connection.busy_timeout(Duration::from_secs(2))?;
        if file_backed {
            connection.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
            connection.pragma_update(None, "journal_mode", "WAL")?;
            connection.pragma_update(None, "synchronous", "NORMAL")?;
        }
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS search_books (
                id TEXT PRIMARY KEY, revision TEXT NOT NULL, extractor TEXT NOT NULL
             );
             CREATE VIRTUAL TABLE IF NOT EXISTS search_sections USING fts5(
                book_key, body, book_id UNINDEXED, ordinal UNINDEXED, payload UNINDEXED,
                tokenize = 'trigram case_sensitive 1'
             );",
        )?;
        Ok(Self(Arc::new(Mutex::new(connection))))
    }

    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let index = self.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut connection = index
                .lock()
                .map_err(|_| "Search index lock is unavailable".to_string())?;
            operation(&mut connection)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

fn book_key(id: &str) -> String {
    format!("{:x}", Sha256::digest(id.as_bytes()))
}

fn replace_book(
    connection: &mut Connection,
    id: &str,
    revision: &str,
    version: &str,
    sections: Vec<SearchSection>,
) -> Result<(), String> {
    if id.is_empty() || revision.is_empty() || version.is_empty() || sections.len() > 100_000 {
        return Err("Invalid search index input".into());
    }
    let key = book_key(id);
    let tx = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    remove_book(&tx, id).map_err(|error| error.to_string())?;
    let mut bytes = 0usize;
    {
        let mut insert = tx
            .prepare("INSERT INTO search_sections VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|error| error.to_string())?;
        for (ordinal, row) in sections.into_iter().enumerate() {
            let payload = serde_json::to_string(&row.section).map_err(|error| error.to_string())?;
            bytes = bytes
                .saturating_add(row.folded_text.len())
                .saturating_add(payload.len());
            if bytes > MAX_INDEX_BYTES {
                return Err("Book exceeds the native search index size limit".into());
            }
            insert
                .execute(params![key, row.folded_text, id, ordinal, payload])
                .map_err(|error| error.to_string())?;
        }
    }
    tx.execute(
        "INSERT INTO search_books VALUES (?1, ?2, ?3)",
        params![id, revision, version],
    )
    .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())
}

fn phrase(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}

fn query_book(
    connection: &Connection,
    id: &str,
    revision: &str,
    version: &str,
    terms: &[String],
) -> Result<Option<Vec<Value>>, String> {
    let present = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM search_books WHERE id = ?1 AND revision = ?2 AND extractor = ?3)",
        params![id, revision, version], |row| row.get::<_, bool>(0),
    ).map_err(|error| error.to_string())?;
    if !present {
        return Ok(None);
    }
    let mut predicate = format!("book_key : {}", phrase(&book_key(id)));
    for term in terms
        .iter()
        .take(16)
        .filter(|term| term.len() <= 4096 && !term.contains('\0') && term.chars().count() >= 3)
    {
        predicate.push_str(&format!(" AND body : {}", phrase(term)));
    }
    let mut query = connection.prepare(
        "SELECT payload FROM search_sections WHERE search_sections MATCH ?1 AND book_id = ?2 ORDER BY ordinal",
    ).map_err(|error| error.to_string())?;
    let mut rows = query
        .query(params![predicate, id])
        .map_err(|error| error.to_string())?;
    let mut found = Vec::new();
    let mut bytes = 0usize;
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let payload: String = row.get(0).map_err(|error| error.to_string())?;
        bytes += payload.len();
        if bytes > MAX_RESULT_BYTES {
            return Ok(None);
        }
        found.push(serde_json::from_str(&payload).map_err(|error| error.to_string())?);
    }
    Ok(Some(found))
}

fn remove_book(connection: &Connection, id: &str) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM search_sections WHERE search_sections MATCH ?1 AND book_id = ?2",
        params![format!("book_key : {}", phrase(&book_key(id))), id],
    )?;
    connection.execute("DELETE FROM search_books WHERE id = ?1", [id])?;
    Ok(())
}

fn prune_books(connection: &mut Connection, valid_ids: Vec<String>) -> rusqlite::Result<usize> {
    let valid: HashSet<_> = valid_ids.into_iter().collect();
    let tx = connection.transaction()?;
    let mut removed = 0;
    let existing = {
        let mut list = tx.prepare("SELECT id FROM search_books")?;
        let ids = list.query_map([], |row| row.get::<_, String>(0))?;
        ids.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in existing {
        if !valid.contains(&id) {
            remove_book(&tx, &id)?;
            removed += 1;
        }
    }
    tx.commit()?;
    Ok(removed)
}

#[tauri::command]
pub async fn search_index_replace_book(
    db: State<'_, SearchDb>,
    book_id: String,
    revision: String,
    version: String,
    sections: Vec<SearchSection>,
) -> Result<(), String> {
    db.run(move |connection| replace_book(connection, &book_id, &revision, &version, sections))
        .await
}

#[tauri::command]
pub async fn search_index_query(
    db: State<'_, SearchDb>,
    book_id: String,
    revision: String,
    version: String,
    terms: Vec<String>,
) -> Result<Option<Vec<Value>>, String> {
    db.run(move |connection| query_book(connection, &book_id, &revision, &version, &terms))
        .await
}

#[tauri::command]
pub async fn search_index_remove_book(
    db: State<'_, SearchDb>,
    book_id: String,
) -> Result<(), String> {
    db.run(move |connection| {
        let tx = connection
            .transaction()
            .map_err(|error| error.to_string())?;
        remove_book(&tx, &book_id).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
pub async fn search_index_prune(
    db: State<'_, SearchDb>,
    valid_ids: Vec<String>,
) -> Result<usize, String> {
    db.run(move |connection| prune_books(connection, valid_ids).map_err(|error| error.to_string()))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn section(text: &str) -> SearchSection {
        SearchSection {
            folded_text: text.to_lowercase(),
            section: json!({ "text": text }),
        }
    }

    #[test]
    fn fts_scopes_revisions_and_preserves_order_and_literals() {
        let db = SearchDb::open(None).unwrap();
        let mut connection = db.0.lock().unwrap();
        replace_book(
            &mut connection,
            "a",
            "r1",
            "v1",
            vec![
                section("A rainforest 阅读体验"),
                section("literal \"OR\" term"),
            ],
        )
        .unwrap();
        replace_book(
            &mut connection,
            "b",
            "r1",
            "v1",
            vec![section("rainforest")],
        )
        .unwrap();
        for (term, expected) in [
            ("forest", "A rainforest 阅读体验"),
            ("阅读体", "A rainforest 阅读体验"),
            ("\"or\"", "literal \"OR\" term"),
        ] {
            assert_eq!(
                query_book(&connection, "a", "r1", "v1", &[term.into()])
                    .unwrap()
                    .unwrap(),
                [json!({ "text": expected })]
            );
        }
        assert_eq!(
            query_book(&connection, "a", "r1", "v1", &["阅读".into()])
                .unwrap()
                .unwrap()
                .len(),
            2
        );
        assert!(query_book(&connection, "a", "wrong", "v1", &[])
            .unwrap()
            .is_none());
        assert!(query_book(&connection, "a", "r1", "old", &[])
            .unwrap()
            .is_none());
        replace_book(
            &mut connection,
            "a",
            "r2",
            "v1",
            vec![section("replacement")],
        )
        .unwrap();
        assert!(query_book(&connection, "a", "r1", "v1", &[])
            .unwrap()
            .is_none());
        assert!(query_book(&connection, "a", "r2", "v1", &["forest".into()])
            .unwrap()
            .unwrap()
            .is_empty());
        assert_eq!(prune_books(&mut connection, vec!["a".into()]).unwrap(), 1);
        assert!(query_book(&connection, "b", "r1", "v1", &[])
            .unwrap()
            .is_none());
    }

    #[test]
    fn file_cache_uses_wal_and_reopens_derived_rows() {
        let dir = std::env::temp_dir().join(format!(
            "linden-search-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = SearchDb::open(Some(dir.clone())).unwrap();
        {
            let mut connection = db.0.lock().unwrap();
            let journal: String = connection
                .pragma_query_value(None, "journal_mode", |row| row.get(0))
                .unwrap();
            assert_eq!(journal, "wal");
            replace_book(
                &mut connection,
                "a",
                "r1",
                "v1",
                vec![section("recoverable")],
            )
            .unwrap();
        }
        drop(db);
        let reopened = SearchDb::open(Some(dir.clone())).unwrap();
        let connection = reopened.0.lock().unwrap();
        assert_eq!(
            query_book(&connection, "a", "r1", "v1", &["cover".into()])
                .unwrap()
                .unwrap()
                .len(),
            1
        );
        drop(connection);
        drop(reopened);
        std::fs::remove_file(dir.join("search_index.db")).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
