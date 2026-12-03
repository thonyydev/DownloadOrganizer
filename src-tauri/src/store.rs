use crate::engine::{self, Preferences, Result, Stamp};
use crate::i18n::t;
use crate::startup::StartupError;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    path::Path,
};

pub(crate) const HISTORY_SUMMARIES_SQL: &str = "SELECT o.id,o.created,o.kind,count(m.id),
    coalesce(sum(m.status='moved'),0),coalesce(sum(m.status='undone'),0),
    coalesce(sum((m.error IS NOT NULL AND m.error<>'') OR m.status IN ('failed','uncertain','pending','undo_pending')),0)
    FROM (SELECT id,created,kind FROM operations WHERE id>=?1 AND id<=?2 ORDER BY id DESC LIMIT ?3) o
    LEFT JOIN movements m ON m.operation_id=o.id GROUP BY o.id ORDER BY o.id DESC";

#[derive(Clone, Serialize)]
pub struct Movement {
    pub id: i64,
    pub source: String,
    pub destination: String,
    pub status: String,
    pub error: Option<String>,
    pub size: i64,
    pub modified: i64,
    pub digest: String,
}

/// What the Statistics page and the share card show for a period: counts and sizes of the files
/// that are organized now (undone moves count only as undone), plus the largest files' names.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Statistics {
    /// One entry per operation that still has organized files, oldest first.
    pub operations: Vec<OperationStat>,
    /// Category id, files and bytes, most files first.
    pub categories: Vec<(String, i64, i64)>,
    /// The most common extensions ("" for none) and their files, at most 8.
    pub extensions: Vec<(String, i64)>,
    /// File name, size and category id of the largest organized files, at most 5.
    pub largest: Vec<(String, i64, String)>,
    pub undone: i64,
    /// Moves that failed or whose result could not be confirmed.
    pub failed: i64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct OperationStat {
    pub created: i64,
    pub automatic: bool,
    pub files: i64,
    pub bytes: i64,
}

/// A move found by a search of the whole history, with the operation it belongs to.
#[derive(Serialize)]
pub struct FoundMovement {
    pub id: i64,
    pub operation_id: i64,
    pub created: i64,
    pub source: String,
    pub destination: String,
    pub status: String,
}

#[derive(Serialize)]
pub struct Operation {
    pub id: i64,
    pub created: i64,
    pub kind: String,
    pub movements: Vec<Movement>,
}

#[derive(Serialize)]
pub struct OperationSummary {
    pub id: i64,
    pub created: i64,
    pub kind: String,
    pub total: i64,
    pub moved: i64,
    pub undone: i64,
    pub errors: i64,
}

#[derive(Serialize)]
pub struct HistoryPage {
    pub operations: Vec<OperationSummary>,
    pub next_cursor: Option<i64>,
}

#[derive(Serialize)]
pub struct DestinationSummary {
    pub folders: Vec<(String, i64)>,
    pub other_folders: i64,
    pub other_files: i64,
}

pub struct Store {
    pub db: Connection,
    _lock: File,
}

impl Store {
    pub fn open(path: &Path, default_source: &str) -> std::result::Result<Self, StartupError> {
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_extension("lock"))
            .map_err(|_| StartupError::StorageAccess)?;
        lock.try_lock().map_err(|_| StartupError::DatabaseLocked)?;
        let new_database = !path.try_exists().map_err(|_| StartupError::StorageAccess)?;
        let db = Connection::open(path)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS preferences(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS rules(category TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS operations(id INTEGER PRIMARY KEY, created INTEGER NOT NULL, kind TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS movements(id INTEGER PRIMARY KEY, operation_id INTEGER NOT NULL REFERENCES operations(id), source TEXT NOT NULL, destination TEXT NOT NULL, status TEXT NOT NULL, error TEXT, size INTEGER NOT NULL, modified INTEGER NOT NULL, digest TEXT NOT NULL);")?;
        let version: u32 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        match version {
            0 => db.execute_batch("BEGIN IMMEDIATE;
                CREATE TABLE created_directories(id INTEGER PRIMARY KEY, operation_id INTEGER NOT NULL REFERENCES operations(id), path TEXT NOT NULL, identity TEXT, state TEXT NOT NULL, error TEXT);
                CREATE INDEX directories_operation ON created_directories(operation_id);
                PRAGMA user_version=1; COMMIT;")?,
            1 => (),
            _ => return Err(StartupError::NewerVersion),
        }
        let prefs = Preferences {
            source: default_source.into(),
            destination: default_source.into(),
            automatic: false,
            enabled_categories: engine::categories().iter().map(|c| c.id.clone()).collect(),
            theme: "dark".into(),
            language: crate::i18n::SYSTEM.into(),
            notifications: true,

            updates: true,
            autostart: false,
            context_menu: true,
            rules: Vec::new(),
            extra_sources: Vec::new(),
            seasonal: true,
        };
        // Defaults belong only to a new database, never to an incomplete existing one.
        if new_database {
            db.execute(
                "INSERT INTO preferences VALUES(1,?1)",
                [serde_json::to_string(&prefs).map_err(|_| StartupError::Preferences)?],
            )?;
        }
        for c in engine::categories() {
            db.execute("INSERT OR IGNORE INTO rules VALUES(?1,1)", [&c.id])?;
        }
        db.execute_batch(
            "CREATE INDEX IF NOT EXISTS movements_operation ON movements(operation_id);",
        )?;
        let store = Self { db, _lock: lock };
        store.preferences().map_err(|_| StartupError::Preferences)?;
        store.recover().map_err(|_| StartupError::Recovery)?;
        Ok(store)
    }

    pub fn preferences(&self) -> Result<Preferences> {
        Self::read_preferences(&self.db)
    }

    fn read_preferences(db: &Connection) -> Result<Preferences> {
        let json: String = db
            .query_row("SELECT value FROM preferences WHERE id=1", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let mut prefs: Preferences = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        let mut query = db
            .prepare("SELECT category FROM rules WHERE enabled=1 ORDER BY category")
            .map_err(|e| e.to_string())?;
        prefs.enabled_categories = query
            .query_map([], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| e.to_string())?;
        Ok(prefs)
    }

    #[cfg(test)]
    pub fn save(&mut self, prefs: &Preferences) -> Result<()> {
        self.save_if_unchanged(prefs, None)
    }

    pub fn save_if_unchanged(
        &mut self,
        prefs: &Preferences,
        expected: Option<&Preferences>,
    ) -> Result<()> {
        engine::validate_preferences(prefs)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(expected) = expected
            && Self::read_preferences(&tx)? != *expected
        {
            return Err(t("PREFERENCES_CHANGED: The settings were updated outside this form. Review the current version before saving.").into());
        }
        tx.execute(
            "UPDATE preferences SET value=?1 WHERE id=1",
            [serde_json::to_string(prefs).map_err(|e| e.to_string())?],
        )
        .map_err(|e| e.to_string())?;
        for c in engine::categories() {
            tx.execute(
                "UPDATE rules SET enabled=?1 WHERE category=?2",
                params![prefs.enabled_categories.contains(&c.id), c.id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn begin(&self, kind: &str) -> Result<i64> {
        self.db
            .execute(
                "INSERT INTO operations(created,kind) VALUES(?1,?2)",
                params![engine::now(), kind],
            )
            .map_err(|e| e.to_string())?;
        Ok(self.db.last_insert_rowid())
    }

    pub fn record(
        &self,
        operation: i64,
        source: &str,
        destination: &str,
        state: &str,
        stamp: &Stamp,
        digest: &str,
    ) -> Result<i64> {
        self.db.execute("INSERT INTO movements(operation_id,source,destination,status,size,modified,digest) VALUES(?1,?2,?3,?4,?5,?6,?7)", params![operation,source,destination,state,stamp.size,stamp.modified,digest]).map_err(|e| e.to_string())?;
        Ok(self.db.last_insert_rowid())
    }

    pub fn status(&self, id: i64, state: &str, error: Option<&str>) -> Result<()> {
        self.db
            .execute(
                "UPDATE movements SET status=?1,error=?2 WHERE id=?3",
                params![state, error, id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Statistics of the operations created at or after `since` and before `until` (no bound for None).
    pub fn statistics(&self, since: Option<i64>, until: Option<i64>) -> Result<Statistics> {
        let mut statement = self.db.prepare("SELECT m.source,m.size,m.status,m.operation_id,o.kind,o.created FROM movements m JOIN operations o ON o.id=m.operation_id WHERE o.created>=?1 AND o.created<?2 ORDER BY m.operation_id").map_err(|e| e.to_string())?;
        let rows = statement
            .query_map(
                [since.unwrap_or(i64::MIN), until.unwrap_or(i64::MAX)],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        let mut stats = Statistics::default();
        let mut categories = HashMap::<&'static str, (i64, i64)>::new();
        let mut extensions = HashMap::<String, i64>::new();
        let mut last_operation = None;
        for row in rows {
            let (source, size, status, operation, kind, created) =
                row.map_err(|e| e.to_string())?;
            match status.as_str() {
                "moved" => (),
                "undone" => {
                    stats.undone += 1;
                    continue;
                }
                "failed" | "uncertain" => {
                    stats.failed += 1;
                    continue;
                }
                _ => continue,
            }
            if last_operation != Some(operation) {
                last_operation = Some(operation);
                stats.operations.push(OperationStat {
                    created,
                    automatic: kind == "automatic",
                    files: 0,
                    bytes: 0,
                });
            }
            if let Some(current) = stats.operations.last_mut() {
                current.files += 1;
                current.bytes += size;
            }
            let path = Path::new(&source);
            let category = engine::classify(path).id.as_str();
            let totals = categories.entry(category).or_default();
            totals.0 += 1;
            totals.1 += size;
            let extension = path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            *extensions.entry(extension).or_default() += 1;
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            stats.largest.push((name, size, category.to_owned()));
            // Keeps only the top five while scanning, so a long history never holds every name.
            stats.largest.sort_by_key(|file| std::cmp::Reverse(file.1));
            stats.largest.truncate(5);
        }
        stats.categories = categories
            .into_iter()
            .map(|(id, (files, bytes))| (id.to_owned(), files, bytes))
            .collect();
        stats
            .categories
            .sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        stats.extensions = extensions.into_iter().collect();
        stats
            .extensions
            .sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        stats.extensions.truncate(8);
        Ok(stats)
    }

    /// Up to `limit` moves whose file name contains `query`, newest first. The match ignores case
    /// in every language, which SQLite's LIKE only does for ASCII, so the names are compared here.
    pub fn search_movements(&self, query: &str, limit: usize) -> Result<Vec<FoundMovement>> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let mut statement = self.db.prepare("SELECT m.id,m.operation_id,o.created,m.source,m.destination,m.status FROM movements m JOIN operations o ON o.id=m.operation_id ORDER BY m.id DESC").map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |r| {
                Ok(FoundMovement {
                    id: r.get(0)?,
                    operation_id: r.get(1)?,
                    created: r.get(2)?,
                    source: r.get(3)?,
                    destination: r.get(4)?,
                    status: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut found = Vec::new();
        for row in rows {
            let row = row.map_err(|e| e.to_string())?;
            let name = Path::new(&row.source)
                .file_name()
                .map(|name| name.to_string_lossy().to_lowercase());
            if name.is_some_and(|name| name.contains(&query)) {
                found.push(row);
                if found.len() == limit {
                    break;
                }
            }
        }
        Ok(found)
    }

    pub fn movements(&self, operation: i64) -> Result<Vec<Movement>> {
        let mut query = self.db.prepare("SELECT id,source,destination,status,error,size,modified,digest FROM movements WHERE operation_id=?1 ORDER BY id").map_err(|e| e.to_string())?;
        query
            .query_map([operation], |r| {
                Ok(Movement {
                    id: r.get(0)?,
                    source: r.get(1)?,
                    destination: r.get(2)?,
                    status: r.get(3)?,
                    error: r.get(4)?,
                    size: r.get(5)?,
                    modified: r.get(6)?,
                    digest: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn create_directory(&self, operation: i64, path: &Path) -> Result<()> {
        match fs::symlink_metadata(path) {
            Ok(_) => {
                engine::validate_directory(path)?;
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
        }
        let path_text = path.to_str().ok_or(t("Invalid folder path"))?;
        self.db
            .execute(
                "INSERT INTO created_directories(operation_id,path,state) VALUES(?1,?2,'intent')",
                params![operation, path_text],
            )
            .map_err(|e| e.to_string())?;
        let id = self.db.last_insert_rowid();
        let created = crate::directories::create(path);
        match created {
            Ok(Some(directory)) => {
                // Keep the creation handle alive until its identity is durably committed.
                let identity = directory.identity()?;
                self.db
                    .execute(
                        "UPDATE created_directories SET identity=?1,state='created' WHERE id=?2",
                        params![identity, id],
                    )
                    .map_err(|e| e.to_string())?;
            }
            Ok(None) => {
                self.db
                    .execute(
                        "UPDATE created_directories SET state='unowned' WHERE id=?1",
                        [id],
                    )
                    .map_err(|e| e.to_string())?;
            }
            Err(error) => {
                self.db
                    .execute(
                        "UPDATE created_directories SET state='unverified',error=?1 WHERE id=?2",
                        params![error, id],
                    )
                    .map_err(|e| e.to_string())?;
                return Err(error);
            }
        }
        Ok(())
    }

    pub fn cleanup_directories(&self, operation: Option<i64>) -> Result<()> {
        let errors = self.reconcile_directories(operation)?;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "{}: {}",
                t("The files were preserved, but the folder cleanup could not be finished"),
                errors.join("; ")
            ))
        }
    }

    fn reconcile_directories(&self, operation: Option<i64>) -> Result<Vec<String>> {
        // Missing evidence is never reconstructed from a path or from old movement records.
        self.db
            .execute(
                "UPDATE created_directories SET state='unverified',error=?1 WHERE state='intent'",
                [t(
                    "Creation interrupted without a confirmed identity; folder preserved",
                )],
            )
            .map_err(|e| e.to_string())?;
        // Earlier operations cannot own this newly created directory instance, even at the same path.
        let mut query = self
            .db
            .prepare(
                "SELECT id,path,identity,operation_id FROM created_directories d
            WHERE state='created' AND identity IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM movements m
                WHERE m.operation_id=d.operation_id AND m.status NOT IN ('undone','failed'))
            AND NOT EXISTS(SELECT 1 FROM movements m WHERE m.operation_id>d.operation_id AND m.status NOT IN ('undone','failed')
                AND (substr(m.destination,1,length(d.path)+1)=(d.path||char(92)) COLLATE NOCASE
                    OR substr(m.destination,1,length(d.path)+1)=(d.path||'/') COLLATE NOCASE))
            ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        drop(query);
        let protected = self.preferences().and_then(|prefs| {
            engine::sources(&prefs)
                .chain([prefs.destination.as_str()])
                .filter_map(|path| match fs::canonicalize(path) {
                    Ok(path) => Some(Ok(path)),
                    // A folder that isn't there can't be emptied here, so an unplugged source doesn't block cleanup.
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    Err(error) => Some(Err(format!(
                        "{}: {error}",
                        t("Could not validate the configured folders before cleanup")
                    ))),
                })
                .collect::<Result<Vec<_>>>()
        });
        let mut errors = Vec::new();
        for (id, path, identity, owner) in rows {
            if protected.as_ref().is_ok_and(|paths| {
                paths
                    .iter()
                    .any(|protected| protected.starts_with(Path::new(&path)))
            }) {
                self.db
                    .execute(
                        "UPDATE created_directories SET error=?1 WHERE id=?2",
                        params![t("Folder used by the current settings; preserved"), id],
                    )
                    .map_err(|e| e.to_string())?;
                continue;
            }
            let result = match (&protected, fs::symlink_metadata(&path)) {
                (Err(error), _) => Err(error.clone()),
                (_, Err(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
                (_, Err(error)) => Err(error.to_string()),
                (_, Ok(_)) => crate::directories::remove(Path::new(&path), &identity),
            };
            let (state, error) = match result {
                Ok(true) => ("removed", None),
                Ok(false) => ("created", Some(t("Folder not empty; preserved").to_owned())),
                Err(error) => {
                    // Old cleanup failures remain journaled without failing an unrelated operation.
                    if operation.is_none_or(|op| op == owner) {
                        errors.push(error.clone());
                    }
                    ("created", Some(error))
                }
            };
            self.db
                .execute(
                    "UPDATE created_directories SET state=?1,error=?2 WHERE id=?3",
                    params![state, error, id],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(errors)
    }

    pub fn history_page(&self, before: Option<i64>) -> Result<HistoryPage> {
        if before.is_some_and(|id| id <= 0) {
            return Err(t("Invalid history cursor").into());
        }
        let bound = before.map_or(i64::MAX, |id| id - 1);
        let operations = self.summaries(1, bound, 100)?;
        let next_cursor = if let Some(last) = operations.last() {
            let more: bool = self
                .db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM operations WHERE id<?1)",
                    [last.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            more.then_some(last.id)
        } else {
            None
        };
        Ok(HistoryPage {
            operations,
            next_cursor,
        })
    }

    pub fn operation_summary(&self, id: i64) -> Result<OperationSummary> {
        self.summaries(id, id, 1)?
            .pop()
            .ok_or(t("Operation not found").into())
    }

    fn summaries(&self, lower: i64, upper: i64, limit: i64) -> Result<Vec<OperationSummary>> {
        let mut query = self
            .db
            .prepare(HISTORY_SUMMARIES_SQL)
            .map_err(|e| e.to_string())?;
        query
            .query_map(params![lower, upper, limit], |r| {
                Ok(OperationSummary {
                    id: r.get(0)?,
                    created: r.get(1)?,
                    kind: r.get(2)?,
                    total: r.get(3)?,
                    moved: r.get(4)?,
                    undone: r.get(5)?,
                    errors: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn operation(&self, id: i64) -> Result<Operation> {
        let (created, kind) = self
            .db
            .query_row(
                "SELECT created,kind FROM operations WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .ok_or(t("Operation not found"))?;
        Ok(Operation {
            id,
            created,
            kind,
            movements: self.movements(id)?,
        })
    }

    pub fn operation_destinations(&self, id: i64) -> Result<DestinationSummary> {
        let mut query = self.db.prepare("SELECT folder,count(*) FROM (
            SELECT rtrim(destination,replace(replace(destination,'/',''),char(92),'')) folder
            FROM movements WHERE operation_id=?1) WHERE folder<>'' GROUP BY folder ORDER BY count(*) DESC,folder").map_err(|e| e.to_string())?;
        let mut folders = Vec::new();
        let mut other_folders = 0;
        let mut other_files = 0;
        let mut rows = query.query([id]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let count: i64 = row.get(1).map_err(|e| e.to_string())?;
            if folders.len() < 5 {
                folders.push((row.get(0).map_err(|e| e.to_string())?, count));
            } else {
                other_folders += 1;
                other_files += count;
            }
        }
        Ok(DestinationSummary {
            folders,
            other_folders,
            other_files,
        })
    }

    #[cfg(test)]
    pub fn history(&self) -> Result<Vec<Operation>> {
        self.history_page(None)?
            .operations
            .into_iter()
            .map(|summary| self.operation(summary.id))
            .collect()
    }

    // A committed intent precedes each rename; reconcile interrupted operations without moving anything.
    pub fn recover(&self) -> Result<()> {
        let mut query = self.db.prepare("SELECT DISTINCT operation_id FROM movements WHERE status IN ('pending','undo_pending')").map_err(|e| e.to_string())?;
        let ids = query
            .query_map([], |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        for op in ids {
            for item in self.movements(op)? {
                if !["pending", "undo_pending"].contains(&item.status.as_str()) {
                    continue;
                }
                let expected = Stamp {
                    size: item.size,
                    modified: item.modified,
                };
                let source = engine::verify_file(Path::new(&item.source), &expected, &item.digest);
                let target =
                    engine::verify_file(Path::new(&item.destination), &expected, &item.digest);
                if source.as_ref().err().is_some_and(|e| engine::is_busy(e))
                    || target.as_ref().err().is_some_and(|e| engine::is_busy(e))
                {
                    self.status(item.id, &item.status, Some(t("File is busy; release it and restart to check the interrupted operation")))?;
                    continue;
                }
                let at_source = source.is_ok();
                let at_target = target.is_ok();
                if at_source {
                    engine::remove_partial(Path::new(&item.destination), &item.digest);
                }
                if at_target {
                    engine::remove_partial(Path::new(&item.source), &item.digest);
                }
                let source_absent = fs::symlink_metadata(&item.source)
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
                let target_absent = fs::symlink_metadata(&item.destination)
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
                let state = if at_target && source_absent {
                    "moved"
                } else if at_source && target_absent {
                    if item.status == "undo_pending" {
                        "undone"
                    } else {
                        "failed"
                    }
                } else {
                    "uncertain"
                };
                self.status(
                    item.id,
                    state,
                    Some(t("Operation interrupted; state checked at startup")),
                )?;
            }
        }
        // Cleanup failures stay in the journal for retry; they must not prevent startup.
        self.reconcile_directories(None)?;
        Ok(())
    }
}
