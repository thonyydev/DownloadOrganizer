use super::*;
use notify::{
    Event, EventKind,
    event::{CreateKind, RemoveKind},
};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Instant;
use std::{
    fs::{self, File, FileTimes},
    time::{Duration, SystemTime},
};
use tempfile::TempDir;
mod directory_cleanup;
mod history_pagination;
mod language;
mod startup;

fn prepare_move(
    entry: &engine::FileEntry,
    prefs: &Preferences,
) -> Result<(engine::LockedFile, String)> {
    engine::prepare_move(entry, prefs, |folder| match fs::create_dir(folder) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.to_string()),
    })
}

mod monitor_activation {
    use super::*;
    use notify::event::{ModifyKind, RenameMode};
    use std::{cell::Cell, collections::HashSet};

    fn baseline(source: &Path) -> Result<HashSet<PathBuf>> {
        fs::read_dir(source)
            .and_then(|entries| {
                entries
                    .map(|entry| entry.map(|entry| entry.path()))
                    .collect()
            })
            .map_err(|error| error.to_string())
    }

    #[test]
    fn native_windows_arrival_during_enumeration_is_processed() {
        use notify::{RecursiveMode, Watcher};
        let (_temp, mut runtime, mut prefs) = fixture();
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let during = Path::new(&prefs.source).join("native-during.txt");
        let (tx, rx) = mpsc::sync_channel(1024);
        monitor::configure_with(
            &mut runtime,
            &tx,
            |watcher, source| {
                watcher
                    .watch(source, RecursiveMode::NonRecursive)
                    .map_err(|error| error.to_string())
            },
            |source| {
                old_file(&during, b"native");
                baseline(source)
            },
        )
        .unwrap();
        assert!(runtime.session.as_ref().unwrap().baseline.contains(&during));
        let mut queue = queue::Queue::default();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let message = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            let arrived = message.1.as_ref().is_ok_and(|event| {
                matches!(event.kind, EventKind::Create(_))
                    && event
                        .paths
                        .iter()
                        .any(|path| path.file_name() == during.file_name())
            });
            queue.event(&mut runtime, message);
            if arrived {
                break;
            }
        }
        assert!(
            queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert!(!during.exists());
        assert_eq!(
            fs::read(Path::new(&prefs.destination).join("Documentos/native-during.txt")).unwrap(),
            b"native"
        );
        assert_eq!(runtime.store.history().unwrap()[0].movements.len(), 1);
    }

    #[test]
    fn arrivals_during_enumeration_are_reconciled_without_moving_existing_files() {
        let (_temp, mut runtime, mut prefs) = fixture();
        let existing = Path::new(&prefs.source).join("existing.txt");
        let during = Path::new(&prefs.source).join("during.txt");
        let after = Path::new(&prefs.source).join("after.txt");
        old_file(&existing, b"existing");
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let generation = runtime.sequence + 1;
        let (tx, rx) = mpsc::sync_channel(1024);
        let registered = Cell::new(false);
        monitor::configure_with(
            &mut runtime,
            &tx,
            |_, _| {
                registered.set(true);
                Ok(())
            },
            |source| {
                assert!(
                    registered.get(),
                    "watch registration must precede enumeration"
                );
                old_file(&during, b"during");
                for _ in 0..2 {
                    tx.try_send((
                        generation,
                        Ok(event(EventKind::Create(CreateKind::Any), &during)),
                    ))
                    .unwrap();
                }
                tx.try_send((
                    generation,
                    Ok(event(EventKind::Modify(ModifyKind::Any), &existing)),
                ))
                .unwrap();
                baseline(source)
            },
        )
        .unwrap();
        assert!(runtime.session.as_ref().unwrap().baseline.contains(&during));
        let mut queue = queue::Queue::default();
        for message in rx.try_iter() {
            queue.event(&mut runtime, message);
        }
        assert!(!runtime.session.as_ref().unwrap().baseline.contains(&during));
        assert!(
            runtime
                .session
                .as_ref()
                .unwrap()
                .baseline
                .contains(&existing)
        );
        old_file(&after, b"after");
        queue.event(
            &mut runtime,
            (
                generation,
                Ok(event(EventKind::Create(CreateKind::File), &after)),
            ),
        );
        assert!(
            !queue
                .process_due(&mut runtime, None, Instant::now())
                .unwrap()
        );
        assert!(
            queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert_eq!(fs::read(&existing).unwrap(), b"existing");
        assert_eq!(
            fs::read(Path::new(&prefs.destination).join("Documentos/during.txt")).unwrap(),
            b"during"
        );
        assert_eq!(
            fs::read(Path::new(&prefs.destination).join("Documentos/after.txt")).unwrap(),
            b"after"
        );
        let history = runtime.store.history().unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].movements.len(), 2);
    }

    #[test]
    fn late_arrival_events_and_rename_destinations_are_not_hidden_by_the_baseline() {
        let (_temp, mut runtime, mut prefs) = fixture();
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let during = Path::new(&prefs.source).join("during.txt");
        let renamed = Path::new(&prefs.source).join("renamed.txt");
        let temporary = Path::new(&prefs.source).join("partial.part");
        let (tx, _rx) = mpsc::sync_channel(1024);
        monitor::configure_with(
            &mut runtime,
            &tx,
            |_, _| Ok(()),
            |source| {
                old_file(&during, b"during");
                old_file(&renamed, b"renamed");
                old_file(&temporary, b"partial");
                baseline(source)
            },
        )
        .unwrap();
        let generation = runtime.session.as_ref().unwrap().generation;
        let mut queue = queue::Queue::default();
        // Native callbacks can arrive after enumeration/activation has returned.
        queue.event(
            &mut runtime,
            (
                generation,
                Ok(event(EventKind::Create(CreateKind::Any), &during)),
            ),
        );
        queue.event(
            &mut runtime,
            (
                generation,
                Ok(event(
                    EventKind::Modify(ModifyKind::Name(RenameMode::To)),
                    &renamed,
                )),
            ),
        );
        queue.event(
            &mut runtime,
            (
                generation,
                Ok(event(EventKind::Create(CreateKind::Any), &temporary)),
            ),
        );
        assert!(
            queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert!(!during.exists());
        assert!(!renamed.exists());
        assert!(temporary.exists());
        assert_eq!(runtime.store.history().unwrap()[0].movements.len(), 2);
    }

    #[test]
    fn paired_rename_only_reconciles_the_destination_not_an_existing_source_name() {
        let (_temp, mut runtime, mut prefs) = fixture();
        let from = Path::new(&prefs.source).join("from.txt");
        let to = Path::new(&prefs.source).join("to.txt");
        old_file(&from, b"preexisting");
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let (tx, _rx) = mpsc::sync_channel(1024);
        monitor::configure_with(
            &mut runtime,
            &tx,
            |_, _| Ok(()),
            |source| {
                old_file(&to, b"new");
                baseline(source)
            },
        )
        .unwrap();
        let generation = runtime.session.as_ref().unwrap().generation;
        let mut queue = queue::Queue::default();
        queue.event(
            &mut runtime,
            (
                generation,
                Ok(
                    event(EventKind::Modify(ModifyKind::Name(RenameMode::Both)), &from)
                        .add_path(to.clone()),
                ),
            ),
        );
        assert!(
            queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert_eq!(fs::read(from).unwrap(), b"preexisting");
        assert!(!to.exists());
    }

    #[test]
    fn failed_registration_does_not_publish_a_session_or_enumerate() {
        let (_temp, mut runtime, mut prefs) = fixture();
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let (tx, _rx) = mpsc::sync_channel(1024);
        let error = monitor::configure_with(
            &mut runtime,
            &tx,
            |_, _| Err("registration failed".into()),
            |_| panic!("must not enumerate without a watcher"),
        )
        .unwrap_err();
        assert_eq!(error, "registration failed");
        assert!(runtime.watcher.is_none());
        assert!(runtime.session.is_none());
        assert!(runtime.store.history().unwrap().is_empty());
    }

    #[test]
    fn partial_enumeration_failure_discards_queued_events_and_never_moves_files() {
        let (_temp, mut runtime, mut prefs) = fixture();
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let during = Path::new(&prefs.source).join("during.txt");
        let generation = runtime.sequence + 1;
        let (tx, rx) = mpsc::sync_channel(1024);
        let error = monitor::configure_with(
            &mut runtime,
            &tx,
            |_, _| Ok(()),
            |_| {
                old_file(&during, b"preserved");
                tx.try_send((
                    generation,
                    Ok(event(EventKind::Create(CreateKind::File), &during)),
                ))
                .unwrap();
                Err("enumeration failed".into())
            },
        )
        .unwrap_err();
        assert_eq!(error, "enumeration failed");
        assert!(runtime.watcher.is_none());
        assert!(runtime.session.is_none());
        let mut queue = queue::Queue::default();
        assert!(!queue.event(&mut runtime, rx.try_recv().unwrap()));
        assert!(
            !queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert_eq!(fs::read(during).unwrap(), b"preserved");
        assert!(runtime.store.history().unwrap().is_empty());
    }

    fn settings_change_during_enumeration(disable: bool) {
        let (temp, mut runtime, mut prefs) = fixture();
        prefs.automatic = true;
        runtime.store.save(&prefs).unwrap();
        let generation = runtime.sequence + 1;
        let during = Path::new(&prefs.source).join("during.txt");
        let next_source = temp.path().join("next");
        fs::create_dir(&next_source).unwrap();
        let mut external = prefs.clone();
        if disable {
            external.automatic = false;
        } else {
            external.source = fs::canonicalize(&next_source)
                .unwrap()
                .to_string_lossy()
                .into();
        }
        let database = rusqlite::Connection::open(temp.path().join("test.sqlite3")).unwrap();
        let (tx, rx) = mpsc::sync_channel(1024);
        assert!(
            monitor::configure_with(
                &mut runtime,
                &tx,
                |_, _| Ok(()),
                |source| {
                    old_file(&during, b"preserved");
                    tx.try_send((
                        generation,
                        Ok(event(EventKind::Create(CreateKind::File), &during)),
                    ))
                    .unwrap();
                    database
                        .execute(
                            "UPDATE preferences SET value=?1 WHERE id=1",
                            [serde_json::to_string(&external).unwrap()],
                        )
                        .unwrap();
                    baseline(source)
                }
            )
            .unwrap_err()
            .contains("mudaram durante a ativação")
        );
        assert!(runtime.watcher.is_none());
        assert!(runtime.session.is_none());
        monitor::configure(&mut runtime, &tx).unwrap();
        let mut queue = queue::Queue::default();
        assert!(!queue.event(&mut runtime, rx.try_recv().unwrap()));
        assert!(
            !queue
                .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
                .unwrap()
        );
        assert_eq!(fs::read(during).unwrap(), b"preserved");
        assert!(runtime.store.history().unwrap().is_empty());
        if disable {
            assert!(runtime.session.is_none());
        } else {
            assert_eq!(
                runtime.session.as_ref().unwrap().sources,
                [fs::canonicalize(next_source).unwrap()]
            );
        }
    }

    #[test]
    fn source_change_during_enumeration_cannot_publish_or_process_the_old_session() {
        settings_change_during_enumeration(false);
    }

    #[test]
    fn disabling_during_enumeration_cannot_publish_or_process_the_old_session() {
        settings_change_during_enumeration(true);
    }

    #[test]
    fn overflow_and_rescan_during_enumeration_pause_before_processing() {
        for lost_events in [false, true] {
            let (_temp, mut runtime, mut prefs) = fixture();
            prefs.automatic = true;
            runtime.store.save(&prefs).unwrap();
            let generation = runtime.sequence + 1;
            let overflow = runtime.overflow.clone();
            let during = Path::new(&prefs.source).join("during.txt");
            let (tx, rx) = mpsc::sync_channel(1024);
            monitor::configure_with(
                &mut runtime,
                &tx,
                |_, _| Ok(()),
                |source| {
                    old_file(&during, b"preserved");
                    tx.try_send((
                        generation,
                        Ok(event(EventKind::Create(CreateKind::File), &during)),
                    ))
                    .unwrap();
                    if lost_events {
                        tx.try_send((
                            generation,
                            Ok(Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan)),
                        ))
                        .unwrap();
                    } else {
                        overflow.store(generation, Ordering::Release);
                    }
                    baseline(source)
                },
            )
            .unwrap();
            let mut queue = queue::Queue::default();
            for message in rx.try_iter() {
                queue.event(&mut runtime, message);
            }
            let result =
                queue.process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11));
            if lost_events {
                assert!(!result.unwrap());
            } else {
                assert!(result.is_err());
            }
            assert!(runtime.session.is_none());
            assert!(runtime.watcher.is_none());
            assert!(queue.idle());
            assert_eq!(fs::read(during).unwrap(), b"preserved");
            assert!(runtime.store.history().unwrap().is_empty());
        }
    }
}

#[test]
fn invalid_persisted_destination_blocks_scan_confirmation_execution_and_automation() {
    let (temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("sample.txt");
    old_file(&source, b"preserved");
    let preview = plan(&prefs);
    runtime.preview = Some(preview.clone());
    let saved = prefs.clone();
    // Simulate persisted/external settings bypassing the validated save command.
    prefs.destination = temp.path().join("unavailable").to_string_lossy().into();
    runtime
        .store
        .db
        .execute(
            "UPDATE preferences SET value=?1 WHERE id=1",
            [serde_json::to_string(&prefs).unwrap()],
        )
        .unwrap();
    assert!(engine::scan(&prefs).is_err());
    assert!(take_preview(&mut runtime, preview.id, preview.created).is_err());
    assert!(execute(&mut runtime, preview, "manual", None).is_err());
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .is_err()
    );
    assert_eq!(fs::read(&source).unwrap(), b"preserved");
    assert!(runtime.store.history().unwrap().is_empty());
    assert_eq!(runtime.store.preferences().unwrap(), prefs);
    runtime
        .store
        .save_if_unchanged(&saved, Some(&prefs))
        .unwrap();
    assert_eq!(runtime.store.preferences().unwrap(), saved);
    assert_eq!(engine::scan(&saved).unwrap().len(), 1);
}

#[test]
fn failed_directory_validation_preserves_saved_preferences_and_preview_files() {
    let (temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("sample.txt");
    old_file(&source, b"preserved");
    let preview = plan(&prefs);
    let entry = &preview.files[0];
    let mut draft = prefs.clone();
    draft.destination = temp.path().join("missing").to_string_lossy().into();
    assert!(
        runtime
            .store
            .save_if_unchanged(&draft, Some(&prefs))
            .is_err()
    );
    assert_eq!(runtime.store.preferences().unwrap(), prefs);
    assert!(prepare_move(entry, &draft).is_err());
    assert_eq!(fs::read(source).unwrap(), b"preserved");
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn saving_a_stale_settings_form_preserves_the_external_update() {
    let (_temp, mut runtime, initial) = fixture();
    let mut external = initial.clone();
    external.theme = "light".into();
    runtime.store.save(&external).unwrap();
    let mut draft = initial.clone();
    draft.enabled_categories.clear();
    let error = runtime
        .store
        .save_if_unchanged(&draft, Some(&initial))
        .unwrap_err();
    assert!(error.starts_with("PREFERENCES_CHANGED:"));
    assert_eq!(runtime.store.preferences().unwrap(), external);
    runtime
        .store
        .save_if_unchanged(&draft, Some(&external))
        .unwrap();
    assert!(
        runtime
            .store
            .preferences()
            .unwrap()
            .enabled_categories
            .is_empty()
    );
}

#[test]
fn external_rule_updates_are_also_detected_before_saving() {
    let (_temp, mut runtime, initial) = fixture();
    runtime
        .store
        .db
        .execute("UPDATE rules SET enabled=0 WHERE category='images'", [])
        .unwrap();
    assert!(
        runtime
            .store
            .save_if_unchanged(&initial, Some(&initial))
            .is_err()
    );
    assert!(
        !runtime
            .store
            .preferences()
            .unwrap()
            .enabled_categories
            .contains(&"images".into())
    );
}

#[test]
fn expired_or_replaced_previews_cannot_move_files() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"original");
    let preview = plan(&prefs);
    runtime.preview = Some(preview.clone());
    assert!(take_preview(&mut runtime, preview.id, preview.created + 300).is_err());
    assert!(take_preview(&mut runtime, preview.id + 1, preview.created).is_err());
    assert!(take_preview(&mut runtime, preview.id, preview.created - 1).is_err());
    assert_eq!(fs::read(source).unwrap(), b"original");
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn stale_files_invalidate_the_whole_preview_before_any_move() {
    let (_temp, mut runtime, prefs) = fixture();
    let a = Path::new(&prefs.source).join("a.txt");
    let b = Path::new(&prefs.source).join("b.txt");
    old_file(&a, b"a");
    old_file(&b, b"b");
    let preview = plan(&prefs);
    runtime.preview = Some(preview.clone());
    old_file(&b, b"changed");
    assert!(take_preview(&mut runtime, preview.id, preview.created).is_err());
    assert!(runtime.preview.is_none());
    assert_eq!(fs::read(a).unwrap(), b"a");
    assert_eq!(fs::read(b).unwrap(), b"changed");
    assert!(runtime.store.history().unwrap().is_empty());
    runtime.preview = Some(plan(&prefs));
    let preview = take_preview(&mut runtime, 1, engine::now()).unwrap();
    assert!(runtime.preview.is_none());
    execute(&mut runtime, preview, "manual", None).unwrap();
}

#[test]
fn destination_conflict_invalidates_confirmation_without_moving_other_files() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"source");
    let preview = plan(&prefs);
    let target = Path::new(&preview.files[0].destination);
    fs::create_dir(target.parent().unwrap()).unwrap();
    old_file(target, b"existing");
    runtime.preview = Some(preview.clone());
    assert!(take_preview(&mut runtime, preview.id, preview.created).is_err());
    assert_eq!(fs::read(target).unwrap(), b"existing");
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn only_one_store_can_recover_and_write_the_same_database() {
    let (temp, runtime, prefs) = fixture();
    assert!(Store::open(&temp.path().join("test.sqlite3"), &prefs.source).is_err());
    drop(runtime);
    assert!(Store::open(&temp.path().join("test.sqlite3"), &prefs.source).is_ok());
}

#[test]
fn recovery_waits_for_a_busy_file_instead_of_losing_undo() {
    let (_temp, runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    let entry = plan(&prefs).files.remove(0);
    let (mut file, digest) = prepare_move(&entry, &prefs).unwrap();
    let op = runtime.store.begin("manual").unwrap();
    runtime
        .store
        .record(
            op,
            &entry.path,
            &entry.destination,
            "pending",
            entry.stamp.as_ref().unwrap(),
            &digest,
        )
        .unwrap();
    engine::move_locked(
        &mut file,
        Path::new(&entry.path),
        Path::new(&entry.destination),
        &digest,
    )
    .unwrap();
    runtime.store.recover().unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "pending");
    drop(file);
    runtime.store.recover().unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "moved");
}

#[test]
fn recovery_distinguishes_completed_and_unexecuted_undo() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    old_file(&Path::new(&prefs.source).join("b.txt"), b"b");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    for (index, item) in runtime.store.movements(op).unwrap().iter().enumerate() {
        runtime.store.status(item.id, "undo_pending", None).unwrap();
        if index == 0 {
            engine::move_no_replace(Path::new(&item.destination), Path::new(&item.source)).unwrap();
        }
    }
    runtime.store.recover().unwrap();
    let items = runtime.store.movements(op).unwrap();
    assert_eq!(items[0].status, "undone");
    assert_eq!(items[1].status, "moved");
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(fs::read(&items[0].source).unwrap(), b"a");
    assert_eq!(fs::read(&items[1].source).unwrap(), b"b");
}

#[test]
fn event_overflow_pauses_automation_before_any_more_moves() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"preserve");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    runtime.overflow.store(generation, Ordering::Release);
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .is_err()
    );
    assert!(runtime.watcher.is_none());
    assert!(queue.idle());
    assert_eq!(fs::read(source).unwrap(), b"preserve");
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn checked_directory_cannot_be_replaced_before_the_move() {
    let (temp, _runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"checked");
    let entry = plan(&prefs).files.remove(0);
    let (_file, _digest) = prepare_move(&entry, &prefs).unwrap();
    assert!(fs::rename(&prefs.source, temp.path().join("redirected")).is_err());
}

#[test]
fn moves_unicode_names_of_different_lengths_to_the_exact_paths() {
    let (_temp, mut runtime, prefs) = fixture();
    let sources: Vec<_> = (1..=20)
        .map(|length| {
            let source =
                Path::new(&prefs.source).join(format!("{}-ação-🦀.txt", "a".repeat(length)));
            old_file(
                &source,
                source.file_name().unwrap().to_string_lossy().as_bytes(),
            );
            source
        })
        .collect();
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    for source in &sources {
        let target = Path::new(&prefs.source)
            .join("Documentos")
            .join(source.file_name().unwrap());
        assert!(!source.exists());
        assert_eq!(
            fs::read(target).unwrap(),
            source.file_name().unwrap().to_string_lossy().as_bytes()
        );
    }
    undo(&mut runtime, op, None).unwrap();
    for source in &sources {
        assert_eq!(
            fs::read(source).unwrap(),
            source.file_name().unwrap().to_string_lossy().as_bytes()
        );
    }
}

#[test]
fn native_watcher_overflow_is_bounded_and_does_not_block() {
    let (_temp, mut runtime, mut prefs) = fixture();
    prefs.automatic = true;
    runtime.store.save(&prefs).unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    monitor::configure(&mut runtime, &tx).unwrap();
    for index in 0..50 {
        old_file(
            &Path::new(&prefs.source).join(format!("event-{index}.txt")),
            b"new",
        );
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while runtime.overflow.load(Ordering::Acquire) == 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        runtime.overflow.load(Ordering::Acquire),
        runtime.session.as_ref().unwrap().generation
    );
    // Only one read: the watcher thread may still be running and refill the slot this frees.
    assert!(rx.try_recv().is_ok());
}

#[test]
fn native_rescan_request_pauses_instead_of_silently_missing_files() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"preserve");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(queue.event(
        &mut runtime,
        (
            generation,
            Ok(Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan))
        )
    ));
    assert!(runtime.watch_error.is_some());
    assert!(runtime.watcher.is_none());
    assert!(queue.idle());
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(fs::read(source).unwrap(), b"preserve");
}

#[test]
fn reconfiguring_a_missing_source_stops_the_old_watcher() {
    let (_temp, mut runtime, mut prefs) = fixture();
    automatic(&mut runtime, &mut prefs);
    runtime
        .store
        .db
        .execute(
            "UPDATE preferences SET value=?1 WHERE id=1",
            [serde_json::to_string(&Preferences {
                source: Path::new(&prefs.source)
                    .join("missing")
                    .to_string_lossy()
                    .into(),
                ..prefs
            })
            .unwrap()],
        )
        .unwrap();
    let (tx, _rx) = mpsc::sync_channel(1024);
    assert!(monitor::configure(&mut runtime, &tx).is_err());
    assert!(runtime.watcher.is_none());
    assert!(runtime.session.is_none());
}

#[test]
fn undo_stops_when_the_journal_cannot_record_intent() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    runtime.store.db.execute_batch("CREATE TRIGGER fail_undo BEFORE UPDATE ON movements WHEN NEW.status='undo_pending' BEGIN SELECT RAISE(FAIL,'simulated disk failure'); END;").unwrap();
    assert!(undo(&mut runtime, op, None).is_err());
    let item = runtime.store.movements(op).unwrap().remove(0);
    assert_eq!(item.status, "moved");
    assert!(Path::new(&item.destination).exists());
}

#[test]
fn occupied_undo_can_be_retried_after_the_file_is_released() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    let item = runtime.store.movements(op).unwrap().remove(0);
    let writer = File::options()
        .write(true)
        .share_mode(0)
        .open(&item.destination)
        .unwrap();
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "moved");
    drop(writer);
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(fs::read(&item.source).unwrap(), b"a");
}

#[test]
fn checked_source_cannot_be_replaced_before_the_move() {
    let (_temp, _runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"checked");
    let entry = plan(&prefs).files.remove(0);
    let (_file, _digest) = prepare_move(&entry, &prefs).unwrap();
    assert!(fs::rename(&source, Path::new(&prefs.source).join("replaced.txt")).is_err());
}

#[test]
fn queue_retains_files_after_temporary_destination_failure() {
    let (temp, mut runtime, mut prefs) = fixture();
    let destination = temp.path().join("destination");
    fs::create_dir(&destination).unwrap();
    prefs.destination = destination.to_string_lossy().into();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"new");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    fs::remove_dir(&destination).unwrap();
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .is_err()
    );
    assert!(!queue.idle());
    fs::create_dir(&destination).unwrap();
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(22))
            .unwrap()
    );
    assert!(!source.exists());
}

#[test]
fn saving_appearance_does_not_exclude_pending_downloads() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"new");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    prefs.theme = "light".into();
    runtime.store.save(&prefs).unwrap();
    let (tx, _rx) = mpsc::sync_channel(1024);
    monitor::configure(&mut runtime, &tx).unwrap();
    assert_eq!(runtime.session.as_ref().unwrap().generation, generation);
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
}

#[test]
fn a_new_file_reusing_an_existing_name_is_not_excluded() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let source = Path::new(&prefs.source).join("same.txt");
    old_file(&source, b"existing");
    let generation = automatic(&mut runtime, &mut prefs);
    fs::remove_file(&source).unwrap();
    old_file(&source, b"new download");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Remove(RemoveKind::File), &source)),
        ),
    );
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(
        fs::read(Path::new(&prefs.source).join("Documentos/same.txt")).unwrap(),
        b"new download"
    );
}

fn automatic(runtime: &mut Runtime, prefs: &mut Preferences) -> u64 {
    prefs.automatic = true;
    runtime.store.save(prefs).unwrap();
    let (tx, _rx) = mpsc::sync_channel(1024);
    monitor::configure(runtime, &tx).unwrap();
    runtime.session.as_ref().unwrap().generation
}
fn event(kind: EventKind, path: &Path) -> Event {
    Event::new(kind).add_path(path.to_path_buf())
}

#[test]
fn automation_waits_for_quiet_and_ignores_duplicate_events() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"new");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now())
            .unwrap()
    );
    assert!(source.exists());
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(runtime.store.history().unwrap().len(), 1);
    assert!(!source.exists());
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(runtime.store.history().unwrap().len(), 1);
}

#[test]
fn undo_is_not_reorganized_by_stale_or_new_events() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"restore");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(
        runtime.store.movements(op).unwrap()[0].status,
        "undone",
        "{:?}",
        runtime.store.movements(op).unwrap()[0].error
    );
    assert_eq!(
        fs::read(&source).unwrap(),
        b"restore",
        "imediatamente após desfazer"
    );
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Remove(RemoveKind::File), &source)),
        ),
    );
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(fs::read(&source).unwrap(), b"restore");
    assert_eq!(runtime.store.history().unwrap().len(), 1);
}

#[test]
fn automation_discards_pending_files_when_disabled() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"keep");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    prefs.automatic = false;
    runtime.store.save(&prefs).unwrap();
    let (tx, _rx) = mpsc::sync_channel(1024);
    monitor::configure(&mut runtime, &tx).unwrap();
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert!(source.exists());
    assert!(queue.idle());
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn automation_retries_after_writer_closes_without_repeated_history() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, mut runtime, mut prefs) = fixture();
    let generation = automatic(&mut runtime, &mut prefs);
    let source = Path::new(&prefs.source).join("busy.txt");
    old_file(&source, b"complete");
    let writer = File::options()
        .write(true)
        .share_mode(0)
        .open(&source)
        .unwrap();
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &source)),
        ),
    );
    assert!(
        !queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert!(!queue.idle());
    assert!(runtime.store.history().unwrap().is_empty());
    drop(writer);
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(22))
            .unwrap()
    );
    assert!(!source.exists());
    assert_eq!(runtime.store.history().unwrap().len(), 1);
}

#[test]
fn native_watcher_reports_new_file_events() {
    let (_temp, mut runtime, mut prefs) = fixture();
    prefs.automatic = true;
    runtime.store.save(&prefs).unwrap();
    let (tx, rx) = mpsc::sync_channel(1024);
    monitor::configure(&mut runtime, &tx).unwrap();
    let source = Path::new(&prefs.source).join("new.txt");
    old_file(&source, b"event");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (_, reported) = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .unwrap();
        if reported
            .unwrap()
            .paths
            .iter()
            .any(|p| p.file_name() == source.file_name())
        {
            break;
        }
    }
    assert!(source.exists());
    assert!(runtime.store.history().unwrap().is_empty());
}

#[test]
fn simultaneous_moves_do_not_overwrite_each_other() {
    let (_temp, _runtime, prefs) = fixture();
    let a = Path::new(&prefs.source).join("a.txt");
    let b = Path::new(&prefs.source).join("b.txt");
    old_file(&a, b"a");
    old_file(&b, b"b");
    let target = Path::new(&prefs.source).join("target.txt");
    let results = std::thread::scope(|s| {
        let first = s.spawn(|| engine::move_no_replace(&a, &target));
        let second = s.spawn(|| engine::move_no_replace(&b, &target));
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_ne!(a.exists(), b.exists());
    assert!([b"a".to_vec(), b"b".to_vec()].contains(&fs::read(target).unwrap()));
}

fn fixture() -> (TempDir, Runtime, Preferences) {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("downloads");
    fs::create_dir(&source).unwrap();
    let source = fs::canonicalize(source)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let store = Store::open(&temp.path().join("test.sqlite3"), &source).unwrap();
    let prefs = store.preferences().unwrap();
    (
        temp,
        Runtime {
            store,
            preview: None,
            sequence: 0,
            watcher: None,
            session: None,
            watch_error: None,
            overflow: Arc::new(AtomicU64::new(0)),
        },
        prefs,
    )
}
fn old_file(path: &Path, data: &[u8]) {
    fs::write(path, data).unwrap();
    File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_times(FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)))
        .unwrap();
}
fn select_files(mut preview: Preview, excluded: &[String], rename_conflicts: bool) -> Preview {
    narrow_preview(&mut preview, excluded, rename_conflicts);
    apply_renames(&mut preview);
    preview
}
fn keep_original(_: &File) -> std::io::Result<()> {
    Err(std::io::Error::other("refused"))
}
fn plan(prefs: &Preferences) -> Preview {
    Preview {
        id: 1,
        created: engine::now(),
        files: engine::scan(prefs).unwrap(),
        folder: None,
    }
}

#[test]
fn classifies_extensions_case_and_missing() {
    for (name, category) in [
        ("photo.JPG", "images"),
        ("movie.mkv", "videos"),
        ("song.FLAC", "audio"),
        ("invoice.pdf", "documents"),
        ("archive.tar.gz", "archives"),
        ("setup.msi", "installers"),
        ("main.rs", "code"),
        // A sample from the wider lists.
        ("shot.CR3", "images"),
        ("clip.flv", "videos"),
        ("book.m4b", "audio"),
        ("novel.mobi", "documents"),
        ("backup.tar.zst", "archives"),
        ("windows.iso", "installers"),
        ("app.apk", "installers"),
        ("index.php", "code"),
        ("LICENSE", "other"),
        ("odd.xyz", "other"),
    ] {
        assert_eq!(engine::classify(Path::new(name)).id, category);
    }
    let all = engine::categories();
    let extensions: Vec<_> = all.iter().flat_map(|c| &c.extensions).collect();
    assert_eq!(
        extensions.len(),
        extensions.iter().collect::<HashSet<_>>().len()
    );
}
use std::collections::HashSet;

#[test]
fn moves_real_files_and_undoes() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("photo.JPG");
    old_file(&source, b"photo bytes");
    let preview = plan(&prefs);
    let target = PathBuf::from(&preview.files[0].destination);
    let op = execute(&mut runtime, preview, "manual", None).unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read(&target).unwrap(), b"photo bytes");
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "moved");
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(fs::read(&source).unwrap(), b"photo bytes");
    assert!(!target.exists());
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "undone");
}

#[test]
fn extensionless_file_is_preserved_in_other() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("LICENSE"), b"license");
    execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    assert_eq!(
        fs::read(Path::new(&prefs.source).join("Outros/LICENSE")).unwrap(),
        b"license"
    );
}

#[test]
fn destination_conflict_preserves_both_files() {
    let (_temp, _runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("same.txt");
    let folder = Path::new(&prefs.source).join("Documentos");
    fs::create_dir(&folder).unwrap();
    let target = folder.join("same.txt");
    old_file(&source, b"original");
    old_file(&target, b"existing");
    assert_eq!(plan(&prefs).files[0].status, "conflict");
    assert!(engine::move_no_replace(&source, &target).is_err());
    assert_eq!(fs::read(source).unwrap(), b"original");
    assert_eq!(fs::read(target).unwrap(), b"existing");
}

#[test]
fn conflict_created_after_preview_is_not_overwritten() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.pdf"), b"original");
    let preview = plan(&prefs);
    let target = PathBuf::from(&preview.files[0].destination);
    fs::create_dir(target.parent().unwrap()).unwrap();
    old_file(&target, b"new occupant");
    let op = execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "failed");
    assert_eq!(fs::read(target).unwrap(), b"new occupant");
    assert!(Path::new(&prefs.source).join("a.pdf").exists());
}

#[test]
fn partial_failures_do_not_stop_other_files() {
    let (_temp, mut runtime, prefs) = fixture();
    let a = Path::new(&prefs.source).join("a.txt");
    let b = Path::new(&prefs.source).join("b.txt");
    old_file(&a, b"a");
    old_file(&b, b"b");
    let preview = plan(&prefs);
    fs::remove_file(&a).unwrap();
    let op = execute(&mut runtime, preview, "manual", None).unwrap();
    let movements = runtime.store.movements(op).unwrap();
    assert_eq!(movements[0].status, "failed");
    assert_eq!(movements[1].status, "moved");
}

#[test]
fn changed_file_after_preview_is_not_moved() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"a");
    let preview = plan(&prefs);
    fs::write(&source, b"changed").unwrap();
    let op = execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "failed");
    assert!(source.exists());
}

#[test]
fn undo_conflicts_are_retryable_and_preserve_files() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"original");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    old_file(&source, b"occupant");
    undo(&mut runtime, op, None).unwrap();
    let movement = runtime.store.movements(op).unwrap().remove(0);
    assert_eq!(movement.status, "moved");
    assert!(movement.error.is_some());
    assert_eq!(fs::read(&source).unwrap(), b"occupant");
    assert_eq!(fs::read(&movement.destination).unwrap(), b"original");
    fs::remove_file(&source).unwrap();
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(fs::read(&source).unwrap(), b"original");
}

#[test]
fn undo_refuses_modified_content_even_with_same_size_and_time() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"original");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    let movement = runtime.store.movements(op).unwrap().remove(0);
    let original_time = fs::metadata(&movement.destination)
        .unwrap()
        .modified()
        .unwrap();
    fs::write(&movement.destination, b"modified").unwrap();
    File::options()
        .write(true)
        .open(&movement.destination)
        .unwrap()
        .set_times(FileTimes::new().set_modified(original_time))
        .unwrap();
    undo(&mut runtime, op, None).unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "moved");
    assert!(runtime.store.movements(op).unwrap()[0].error.is_some());
    assert!(!Path::new(&movement.source).exists());
    assert_eq!(fs::read(&movement.destination).unwrap(), b"modified");
}

#[test]
fn patterns_match_like_windows_file_names() {
    for (pattern, name, expected) in [
        ("*.stl", "Model.STL", true),
        ("*.stl", "model.stl.txt", false),
        ("invoice*.pdf", "invoice-2026.pdf", true),
        ("invoice*.pdf", "my-invoice.pdf", false),
        ("a?c.txt", "abc.txt", true),
        ("a?c.txt", "ac.txt", false),
        ("*a*b", "xaxbxab", true),
        ("*a*b", "xaxbx", false),
        ("report.pdf", "report.pdf", true),
        ("*", "anything", true),
        ("**", "", true),
        ("?", "", false),
    ] {
        assert_eq!(
            engine::matches_pattern(pattern, name),
            expected,
            "{pattern} {name}"
        );
    }
}

#[test]
fn rules_choose_the_folder_and_undo_restores_the_file() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let source = Path::new(&prefs.source).to_path_buf();
    old_file(&source.join("invoice-1.pdf"), b"invoice");
    old_file(&source.join("notes.pdf"), b"notes");
    // A rule applies with its category turned off; the rest of that category stays.
    prefs.enabled_categories.retain(|id| id != "documents");
    prefs.rules = vec![engine::Rule {
        pattern: "INVOICE*".into(),
        folder: "Finance".into(),
        keep: false,
    }];
    runtime.store.save(&prefs).unwrap();
    let preview = plan(&prefs);
    let invoice = preview
        .files
        .iter()
        .find(|f| f.name == "invoice-1.pdf")
        .unwrap();
    let notes = preview
        .files
        .iter()
        .find(|f| f.name == "notes.pdf")
        .unwrap();
    let target = Path::new(&invoice.destination).to_path_buf();
    assert_eq!(invoice.status, "ready");
    assert_eq!(target.parent().unwrap().file_name().unwrap(), "Finance");
    assert_eq!(invoice.category, "documents");
    assert_eq!(notes.status, "ignored");
    let operation = execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"invoice");
    assert!(source.join("notes.pdf").exists());
    undo(&mut runtime, operation, None).unwrap();
    assert_eq!(fs::read(source.join("invoice-1.pdf")).unwrap(), b"invoice");
    assert!(!target.exists());
}

#[test]
fn the_first_matching_rule_wins_and_temporary_files_stay_ignored() {
    let (_temp, _runtime, mut prefs) = fixture();
    let source = Path::new(&prefs.source).to_path_buf();
    old_file(&source.join("a.pdf"), b"a");
    old_file(&source.join("a.pdf.part"), b"a");
    prefs.rules = vec![
        engine::Rule {
            pattern: "a*".into(),
            folder: "First".into(),
            keep: false,
        },
        engine::Rule {
            pattern: "*".into(),
            folder: "Second".into(),
            keep: false,
        },
    ];
    let files = plan(&prefs).files;
    let file = files.iter().find(|f| f.name == "a.pdf").unwrap();
    assert_eq!(
        Path::new(&file.destination)
            .parent()
            .unwrap()
            .file_name()
            .unwrap(),
        "First"
    );
    assert_eq!(
        files
            .iter()
            .find(|f| f.name == "a.pdf.part")
            .unwrap()
            .status,
        "ignored"
    );
}

#[test]
fn rules_cannot_leave_the_destination_or_name_a_device() {
    let (_temp, _runtime, mut prefs) = fixture();
    for folder in [
        "",
        " ",
        "..",
        ".",
        "a\\b",
        "a/b",
        "C:",
        "a:stream",
        "..\\up",
        "name.",
        " name",
        "CON",
        "nul.txt",
        "COM1",
        "lpt9.log",
        "CONIN$",
        "conout$.txt",
        "COM¹",
        "lpt²",
        "a*",
        "a\tb",
    ] {
        prefs.rules = vec![engine::Rule {
            pattern: "*.pdf".into(),
            folder: folder.into(),
            keep: false,
        }];
        assert!(engine::validate_preferences(&prefs).is_err(), "{folder:?}");
    }
    for pattern in ["", "  ", "a\\b", "../a", "C:*", "a\nb", "*.pdf ", " *.pdf"] {
        prefs.rules = vec![engine::Rule {
            pattern: pattern.into(),
            folder: "Finance".into(),
            keep: false,
        }];
        assert!(engine::validate_preferences(&prefs).is_err(), "{pattern:?}");
    }
    for folder in ["Finance", "3D models", "Modèles.3D", "COM", "Console"] {
        prefs.rules = vec![engine::Rule {
            pattern: "*.pdf".into(),
            folder: folder.into(),
            keep: false,
        }];
        assert!(engine::validate_preferences(&prefs).is_ok(), "{folder:?}");
    }
}

#[test]
fn an_incomplete_rule_says_so() {
    let (_temp, _runtime, mut prefs) = fixture();
    for (pattern, folder) in [("", ""), ("*.pdf", ""), ("", "Finance")] {
        prefs.rules = vec![engine::Rule {
            pattern: pattern.into(),
            folder: folder.into(),
            keep: false,
        }];
        assert_eq!(
            engine::validate_preferences(&prefs).unwrap_err(),
            i18n::t("Fill in or remove the incomplete rule")
        );
    }
}

#[test]
fn a_conflict_in_a_rule_folder_keeps_both_files_and_undoes() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let source = Path::new(&prefs.source).to_path_buf();
    let folder = Path::new(&prefs.destination).join("Finance");
    fs::create_dir(&folder).unwrap();
    old_file(&folder.join("a.pdf"), b"existing");
    old_file(&source.join("a.pdf"), b"incoming");
    prefs.rules = vec![engine::Rule {
        pattern: "*.pdf".into(),
        folder: "Finance".into(),
        keep: false,
    }];
    runtime.store.save(&prefs).unwrap();
    let mut preview = plan(&prefs);
    assert_eq!(preview.files[0].status, "conflict");
    narrow_preview(&mut preview, &[], true);
    apply_renames(&mut preview);
    let operation = execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(fs::read(folder.join("a.pdf")).unwrap(), b"existing");
    assert_eq!(fs::read(folder.join("a (2).pdf")).unwrap(), b"incoming");
    assert!(!source.join("a.pdf").exists());
    undo(&mut runtime, operation, None).unwrap();
    assert_eq!(fs::read(folder.join("a.pdf")).unwrap(), b"existing");
    assert_eq!(fs::read(source.join("a.pdf")).unwrap(), b"incoming");
    assert!(!folder.join("a (2).pdf").exists());
}

#[test]
fn saved_preferences_without_rules_still_load() {
    let (_temp, runtime, _prefs) = fixture();
    let mut json: serde_json::Value = serde_json::from_str(
        &runtime
            .store
            .db
            .query_row("SELECT value FROM preferences WHERE id=1", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
    )
    .unwrap();
    json.as_object_mut().unwrap().remove("rules");
    runtime
        .store
        .db
        .execute(
            "UPDATE preferences SET value=?1 WHERE id=1",
            [json.to_string()],
        )
        .unwrap();
    assert!(runtime.store.preferences().unwrap().rules.is_empty());
}

#[test]
fn empty_files_wait_for_their_content() {
    let (_temp, _runtime, prefs) = fixture();
    let placeholder = Path::new(&prefs.source).join("report.pdf");
    old_file(&placeholder, b"");
    assert_eq!(plan(&prefs).files[0].status, "ignored");
    old_file(&placeholder, b"content");
    assert_eq!(plan(&prefs).files[0].status, "ready");
}

#[test]
fn a_source_inside_its_own_category_folder_is_left_alone() {
    let (_temp, _runtime, mut prefs) = fixture();
    let first = Path::new(&prefs.source).join("a.pdf");
    old_file(&first, b"content");
    let planned = plan(&prefs).files[0].destination.clone();
    let folder = Path::new(&planned).parent().unwrap();
    // A different case still names the same folder on Windows.
    let upper = folder.with_file_name(folder.file_name().unwrap().to_string_lossy().to_uppercase());
    fs::create_dir_all(&upper).unwrap();
    prefs.source = upper.to_string_lossy().into_owned();
    old_file(&upper.join("a.pdf"), b"content");
    let file = plan(&prefs).files.remove(0);
    assert_eq!(file.status, "ignored");
    assert_eq!(file.rename_to, None);
}

#[test]
fn temporary_recent_files_and_disabled_categories_are_ignored() {
    let (_temp, mut runtime, mut prefs) = fixture();
    for name in ["a.crdownload", "b.part", "c.tmp", ".hidden", "~office.docx"] {
        old_file(&Path::new(&prefs.source).join(name), b"partial");
    }
    fs::write(Path::new(&prefs.source).join("recent.txt"), b"writing").unwrap();
    old_file(&Path::new(&prefs.source).join("image.png"), b"png");
    prefs.enabled_categories.retain(|id| id != "images");
    runtime.store.save(&prefs).unwrap();
    assert!(plan(&prefs).files.iter().all(|f| f.status == "ignored"));
    assert_eq!(
        runtime.store.preferences().unwrap().enabled_categories,
        prefs.enabled_categories
    );
}

#[test]
fn invalid_paths_are_rejected() {
    let (temp, _runtime, mut prefs) = fixture();
    assert!(engine::validate_directory(Path::new("relative")).is_err());
    assert!(
        engine::validate_directory(&temp.path().join("downloads").join("..").join("downloads"))
            .is_err()
    );
    prefs.destination = Path::new(&prefs.source)
        .join("missing")
        .to_string_lossy()
        .into();
    assert!(engine::scan(&prefs).is_err());
}

#[test]
fn nested_destination_is_not_scanned_recursively() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let nested = Path::new(&prefs.source).join("Organizados");
    fs::create_dir(&nested).unwrap();
    prefs.destination = nested.to_string_lossy().into();
    runtime.store.save(&prefs).unwrap();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    assert!(plan(&prefs).files.is_empty());
}

#[test]
fn journal_recovers_completed_and_unexecuted_intents() {
    let (_temp, runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    old_file(&Path::new(&prefs.source).join("b.txt"), b"b");
    let preview = plan(&prefs);
    let op = runtime.store.begin("manual").unwrap();
    for (index, entry) in preview.files.iter().enumerate() {
        let (mut file, digest) = prepare_move(entry, &prefs).unwrap();
        runtime
            .store
            .record(
                op,
                &entry.path,
                &entry.destination,
                "pending",
                entry.stamp.as_ref().unwrap(),
                &digest,
            )
            .unwrap();
        if index == 0 {
            engine::move_locked(
                &mut file,
                Path::new(&entry.path),
                Path::new(&entry.destination),
                &digest,
            )
            .unwrap();
        }
        drop(file);
    }
    runtime.store.recover().unwrap();
    let moves = runtime.store.movements(op).unwrap();
    assert_eq!(moves[0].status, "moved");
    assert_eq!(moves[1].status, "failed");
}

#[test]
fn monitoring_starts_disabled_and_does_not_process_existing_files() {
    let (_temp, mut runtime, mut prefs) = fixture();
    assert!(!prefs.automatic);
    let existing = Path::new(&prefs.source).join("existing.txt");
    old_file(&existing, b"existing");
    prefs.automatic = true;
    runtime.store.save(&prefs).unwrap();
    let (tx, _rx) = mpsc::sync_channel(1024);
    monitor::configure(&mut runtime, &tx).unwrap();
    assert!(
        runtime
            .session
            .as_ref()
            .unwrap()
            .baseline
            .contains(&existing)
    );
    assert!(runtime.store.history().unwrap().is_empty());
    prefs.automatic = false;
    runtime.store.save(&prefs).unwrap();
    monitor::configure(&mut runtime, &tx).unwrap();
    assert!(runtime.watcher.is_none());
}

#[test]
fn locked_writer_is_not_moved() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("busy.txt");
    old_file(&source, b"writing");
    let preview = plan(&prefs);
    let _writer = File::options()
        .write(true)
        .share_mode(0)
        .open(&source)
        .unwrap();
    let op = execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(runtime.store.movements(op).unwrap()[0].status, "failed");
    assert!(source.exists());
}

#[test]
fn junction_destination_is_rejected() {
    let (temp, _runtime, prefs) = fixture();
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let junction = Path::new(&prefs.source).join("Documentos");
    assert!(
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&outside)
            .output()
            .unwrap()
            .status
            .success()
    );
    old_file(&Path::new(&prefs.source).join("a.txt"), b"a");
    assert_eq!(plan(&prefs).files[0].status, "ignored");
    assert!(engine::validate_directory(&junction).is_err());
    fs::remove_dir(junction).unwrap();
}

#[test]
fn partial_downloads_from_other_clients_are_temporary() {
    for name in [
        "movie.mkv.!qB",
        "movie.mkv.!ut",
        "movie.mkv.bc!",
        "movie.mkv.aria2",
        "movie.mkv.dtapart",
    ] {
        assert!(engine::temporary(Path::new(name)), "{name}");
    }
    assert!(!engine::temporary(Path::new("movie.mkv")));
}

#[test]
fn future_dated_file_is_ignored_with_its_own_reason() {
    let (_temp, _runtime, prefs) = fixture();
    let path = Path::new(&prefs.source).join("future.txt");
    fs::write(&path, b"data").unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_times(FileTimes::new().set_modified(SystemTime::now() + Duration::from_secs(3600)))
        .unwrap();
    let entry = plan(&prefs).files.remove(0);
    assert_eq!(entry.status, "ignored");
    assert!(entry.reason.unwrap().contains("futuro"));
    assert!(path.exists());
}

#[test]
fn conflicts_get_a_free_name_that_no_other_file_in_the_batch_takes() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source);
    let folder = Path::new(&prefs.destination).join("Documentos");
    fs::create_dir_all(&folder).unwrap();
    old_file(&folder.join("a.pdf"), b"existing");
    old_file(&source.join("a.pdf"), b"new");
    old_file(&source.join("a (2).pdf"), b"other");
    let preview = plan(&prefs);
    let conflict = preview.files.iter().find(|f| f.name == "a.pdf").unwrap();
    assert_eq!(conflict.status, "conflict");
    let renamed = folder.join("a (3).pdf");
    assert_eq!(conflict.rename_to.as_deref(), renamed.to_str());

    let id = execute(
        &mut runtime,
        select_files(preview, &[], true),
        "manual",
        None,
    )
    .unwrap();
    assert_eq!(fs::read(&renamed).unwrap(), b"new");
    assert_eq!(fs::read(folder.join("a.pdf")).unwrap(), b"existing");
    assert_eq!(fs::read(folder.join("a (2).pdf")).unwrap(), b"other");

    undo(&mut runtime, id, None).unwrap();
    assert_eq!(fs::read(source.join("a.pdf")).unwrap(), b"new");
    assert_eq!(fs::read(folder.join("a.pdf")).unwrap(), b"existing");
    assert!(!renamed.exists());
}

#[test]
fn conflicts_stay_put_unless_renaming_was_chosen() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source);
    let folder = Path::new(&prefs.destination).join("Documentos");
    fs::create_dir_all(&folder).unwrap();
    old_file(&folder.join("a.pdf"), b"existing");
    old_file(&source.join("a.pdf"), b"new");
    old_file(&source.join("b.pdf"), b"ready");
    execute(
        &mut runtime,
        select_files(plan(&prefs), &[], false),
        "manual",
        None,
    )
    .unwrap();
    assert_eq!(fs::read(source.join("a.pdf")).unwrap(), b"new");
    assert_eq!(fs::read(folder.join("a.pdf")).unwrap(), b"existing");
    assert!(folder.join("b.pdf").exists());
}

#[test]
fn excluded_files_are_not_moved_and_a_tampered_rename_is_refused() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source);
    old_file(&source.join("keep.pdf"), b"keep");
    old_file(&source.join("move.pdf"), b"move");
    let keep = source.join("keep.pdf").to_string_lossy().into_owned();
    execute(
        &mut runtime,
        select_files(plan(&prefs), &[keep], false),
        "manual",
        None,
    )
    .unwrap();
    assert!(source.join("keep.pdf").exists());
    assert!(!source.join("move.pdf").exists());

    // A destination outside the category folder is refused even if it claims to be a rename.
    let mut preview = plan(&prefs);
    let outside = Path::new(&prefs.destination).join("outside.pdf");
    preview.files[0].destination = outside.to_string_lossy().into_owned();
    preview.files[0].rename_to = Some(preview.files[0].destination.clone());
    assert!(prepare_move(&preview.files[0], &prefs).is_err());
    assert!(source.join("keep.pdf").exists() && !outside.exists());
}

#[test]
fn copy_between_drives_keeps_content_date_and_download_mark() {
    let temp = tempfile::tempdir().unwrap();
    let source = std::fs::canonicalize(temp.path()).unwrap().join("a.exe");
    let destination = source.with_file_name("b.exe");
    old_file(&source, b"content");
    let mut zone = source.as_os_str().to_owned();
    zone.push(":Zone.Identifier");
    fs::write(&zone, b"[ZoneTransfer]").unwrap();
    let modified = fs::metadata(&source).unwrap().modified().unwrap();

    copy_by_digest(&source, &destination).unwrap();

    assert!(!source.exists());
    assert_eq!(fs::read(&destination).unwrap(), b"content");
    assert_eq!(
        fs::metadata(&destination).unwrap().modified().unwrap(),
        modified
    );
    let mut copied = destination.as_os_str().to_owned();
    copied.push(":Zone.Identifier");
    assert_eq!(fs::read(copied).unwrap(), b"[ZoneTransfer]");
    assert_eq!(
        fs::read_dir(destination.parent().unwrap()).unwrap().count(),
        1
    );
}

#[test]
fn copy_between_drives_never_replaces_and_leaves_no_partial_file() {
    let temp = tempfile::tempdir().unwrap();
    let source = std::fs::canonicalize(temp.path()).unwrap().join("a.txt");
    let destination = source.with_file_name("b.txt");
    old_file(&source, b"new");
    old_file(&destination, b"existing");
    assert!(copy_by_digest(&source, &destination).is_err());
    assert_eq!(fs::read(&source).unwrap(), b"new");
    assert_eq!(fs::read(&destination).unwrap(), b"existing");
    assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 2);
}

fn copy_by_digest(source: &Path, destination: &Path) -> Result<()> {
    let mut file = engine::locked_file(source).unwrap();
    let digest = engine::fingerprint(&mut file.file).unwrap();
    engine::copy_then_remove(&mut file, source, destination, &digest, engine::delete_open)
}

#[test]
fn copy_is_undone_when_the_original_cannot_be_removed() {
    let temp = tempfile::tempdir().unwrap();
    let source = std::fs::canonicalize(temp.path()).unwrap().join("a.txt");
    let destination = source.with_file_name("b.txt");
    old_file(&source, b"content");
    let mut file = engine::locked_file(&source).unwrap();
    let digest = engine::fingerprint(&mut file.file).unwrap();
    let result = engine::copy_then_remove(&mut file, &source, &destination, &digest, keep_original);
    drop(file);
    assert!(result.is_err());
    assert_eq!(fs::read(&source).unwrap(), b"content");
    assert!(!destination.exists());
    assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn read_only_file_moves_to_another_drive_like_on_the_same_one() {
    let temp = tempfile::tempdir().unwrap();
    let source = std::fs::canonicalize(temp.path()).unwrap().join("a.txt");
    let destination = source.with_file_name("b.txt");
    old_file(&source, b"read only");
    let mut permissions = fs::metadata(&source).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&source, permissions).unwrap();
    copy_by_digest(&source, &destination).unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read(&destination).unwrap(), b"read only");
}

#[test]
fn what_was_left_out_of_the_selection_cannot_invalidate_the_preview() {
    let (_temp, mut runtime, prefs) = fixture();
    let source = Path::new(&prefs.source);
    let folder = Path::new(&prefs.destination).join("Documentos");
    fs::create_dir_all(&folder).unwrap();
    old_file(&folder.join("conflict.pdf"), b"existing");
    old_file(&source.join("conflict.pdf"), b"new");
    old_file(&source.join("left-out.pdf"), b"before");
    old_file(&source.join("chosen.pdf"), b"chosen");
    let mut preview = plan(&prefs);
    let (id, created) = (preview.id, preview.created);
    let left_out = source.join("left-out.pdf").to_string_lossy().into_owned();
    narrow_preview(&mut preview, &[left_out], false);
    runtime.preview = Some(preview);
    old_file(&source.join("left-out.pdf"), b"it changed");
    old_file(&source.join("conflict.pdf"), b"it changed too");
    let preview = take_preview(&mut runtime, id, created).unwrap();
    execute(&mut runtime, preview, "manual", None).unwrap();
    assert!(folder.join("chosen.pdf").exists());
    assert_eq!(
        fs::read(source.join("left-out.pdf")).unwrap(),
        b"it changed"
    );
    assert_eq!(fs::read(folder.join("conflict.pdf")).unwrap(), b"existing");
}

#[test]
fn recovery_removes_an_interrupted_copy_and_keeps_the_original() {
    let (_temp, runtime, prefs) = fixture();
    let source = Path::new(&prefs.source).join("a.txt");
    old_file(&source, b"content");
    let target = Path::new(&prefs.destination).join("a-copy.txt");
    let mut file = engine::locked_file(&source).unwrap();
    let digest = engine::fingerprint(&mut file.file).unwrap();
    let captured = engine::stamp(&file.file.metadata().unwrap()).unwrap();
    drop(file);
    let operation = runtime.store.begin("manual").unwrap();
    runtime
        .store
        .record(
            operation,
            source.to_str().unwrap(),
            target.to_str().unwrap(),
            "pending",
            &captured,
            &digest,
        )
        .unwrap();
    let partial = target.with_file_name(format!("~do-{}.partial", &digest[..16]));
    fs::write(&partial, b"half").unwrap();
    runtime.store.recover().unwrap();
    assert!(!partial.exists());
    assert_eq!(fs::read(&source).unwrap(), b"content");
    assert_eq!(
        runtime.store.movements(operation).unwrap()[0].status,
        "failed"
    );
}

// Needs a second drive: set ORGANIZER_TEST_OTHER_DRIVE to an empty test folder on it, then run with --ignored.
#[test]
#[ignore]
fn moves_and_undoes_between_real_drives() {
    let other = std::path::PathBuf::from(std::env::var("ORGANIZER_TEST_OTHER_DRIVE").unwrap());
    let (_temp, mut runtime, mut prefs) = fixture();
    prefs.destination = std::fs::canonicalize(&other)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    runtime.store.save(&prefs).unwrap();
    // Passing on one drive would prove nothing.
    assert_ne!(
        Path::new(&prefs.source).components().next(),
        Path::new(&prefs.destination).components().next()
    );
    let source = Path::new(&prefs.source).join("a.pdf");
    old_file(&source, b"between drives");
    let id = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    assert!(!source.exists());
    assert_eq!(runtime.store.movements(id).unwrap()[0].status, "moved");
    undo(&mut runtime, id, None).unwrap();
    assert_eq!(fs::read(&source).unwrap(), b"between drives");
    assert_eq!(runtime.store.movements(id).unwrap()[0].status, "undone");
}

fn extra_source(temp: &TempDir, prefs: &mut Preferences, name: &str) -> PathBuf {
    let folder = temp.path().join(name);
    fs::create_dir(&folder).unwrap();
    let folder = fs::canonicalize(folder).unwrap();
    prefs.extra_sources.push(folder.to_string_lossy().into());
    folder
}

#[test]
fn several_sources_go_to_one_destination_and_a_repeated_name_waits() {
    let (temp, mut runtime, mut prefs) = fixture();
    let main = PathBuf::from(&prefs.source);
    let desktop = extra_source(&temp, &mut prefs, "desktop");
    runtime.store.save(&prefs).unwrap();
    old_file(&main.join("report.pdf"), b"main");
    old_file(&desktop.join("report.pdf"), b"desktop");
    old_file(&desktop.join("photo.png"), b"photo");
    let preview = plan(&prefs);
    let from = |folder: &Path, name: &str| {
        preview
            .files
            .iter()
            .find(|f| Path::new(&f.path) == folder.join(name))
            .unwrap()
            .clone()
    };
    assert_eq!(from(&main, "report.pdf").status, "ready");
    let repeated = from(&desktop, "report.pdf");
    assert_eq!(repeated.status, "conflict");
    assert!(repeated.reason.as_ref().unwrap().ends_with(": downloads"));
    assert!(repeated.rename_to.is_some());
    execute(
        &mut runtime,
        select_files(preview, &[], false),
        "manual",
        None,
    )
    .unwrap();
    assert_eq!(
        fs::read(main.join("Documentos/report.pdf")).unwrap(),
        b"main"
    );
    assert_eq!(fs::read(main.join("Imagens/photo.png")).unwrap(), b"photo");
    assert_eq!(fs::read(desktop.join("report.pdf")).unwrap(), b"desktop");
}

#[test]
fn a_source_cannot_be_added_twice_and_other_folders_stay_outside() {
    let (temp, _runtime, mut prefs) = fixture();
    let desktop = extra_source(&temp, &mut prefs, "desktop");
    let entry = {
        old_file(&desktop.join("a.txt"), b"a");
        plan(&prefs).files.remove(0)
    };
    prefs.extra_sources.clear();
    assert!(prepare_move(&entry, &prefs).is_err());
    assert!(desktop.join("a.txt").exists());
    prefs.extra_sources = vec![prefs.source.to_uppercase()];
    assert!(engine::validate_preferences(&prefs).is_err());
}

#[test]
fn automation_watches_every_source() {
    let (temp, mut runtime, mut prefs) = fixture();
    let desktop = extra_source(&temp, &mut prefs, "desktop");
    // Files already there are never organized automatically, even when they change.
    let existing = desktop.join("existing.txt");
    old_file(&existing, b"existing");
    let generation = automatic(&mut runtime, &mut prefs);
    let file = desktop.join("new.txt");
    old_file(&file, b"new");
    let mut queue = queue::Queue::default();
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(EventKind::Create(CreateKind::File), &file)),
        ),
    );
    queue.event(
        &mut runtime,
        (
            generation,
            Ok(event(
                EventKind::Modify(notify::event::ModifyKind::Any),
                &existing,
            )),
        ),
    );
    assert!(
        queue
            .process_due(&mut runtime, None, Instant::now() + Duration::from_secs(11))
            .unwrap()
    );
    assert_eq!(
        fs::read(Path::new(&prefs.destination).join("Documentos/new.txt")).unwrap(),
        b"new"
    );
    assert_eq!(fs::read(&existing).unwrap(), b"existing");
}

#[test]
fn a_keep_rule_leaves_matching_files_in_place() {
    let (_temp, mut runtime, mut prefs) = fixture();
    let source = PathBuf::from(&prefs.source);
    old_file(&source.join("movie.torrent"), b"torrent");
    old_file(&source.join("notes.txt"), b"notes");
    // A keep rule needs no folder, and comes before the rule that would move the file.
    prefs.rules = vec![
        engine::Rule {
            pattern: "*.torrent".into(),
            folder: String::new(),
            keep: true,
        },
        engine::Rule {
            pattern: "*".into(),
            folder: "Everything".into(),
            keep: false,
        },
    ];
    engine::validate_preferences(&prefs).unwrap();
    runtime.store.save(&prefs).unwrap();
    let preview = plan(&prefs);
    let kept = preview
        .files
        .iter()
        .find(|f| f.name == "movie.torrent")
        .unwrap();
    assert_eq!(kept.status, "ignored");
    assert_eq!(
        kept.reason.as_deref(),
        Some("Mantido no lugar por uma regra")
    );
    execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(fs::read(source.join("movie.torrent")).unwrap(), b"torrent");
    assert_eq!(
        fs::read(source.join("Everything/notes.txt")).unwrap(),
        b"notes"
    );
}

#[test]
fn online_only_files_are_never_read_or_moved() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_OFFLINE, SetFileAttributesW};
    let (_temp, _runtime, prefs) = fixture();
    let path = Path::new(&prefs.source).join("photo.jpg");
    old_file(&path, b"photo");
    // OneDrive's own flags can't be set here; offline is the one a test can set, and it is checked the same way.
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    assert_ne!(
        unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_OFFLINE) },
        0
    );
    let file = plan(&prefs).files.remove(0);
    assert_eq!(file.status, "ignored");
    assert_eq!(
        file.reason.as_deref(),
        Some("Só na nuvem, não está neste PC")
    );
    assert!(engine::locked_file(&path).is_err());
    let stamp = engine::stamp(&fs::symlink_metadata(&path).unwrap()).unwrap();
    assert_eq!(
        file_preview::load(&path, &stamp).err().as_deref(),
        Some("Só na nuvem, não está neste PC")
    );
    assert_eq!(fs::read(&path).unwrap(), b"photo");
}

#[test]
fn a_missing_extra_source_does_not_block_cleanup_after_undo() {
    let (temp, mut runtime, mut prefs) = fixture();
    let usb = extra_source(&temp, &mut prefs, "usb");
    runtime.store.save(&prefs).unwrap();
    let source = PathBuf::from(&prefs.source);
    old_file(&source.join("notes.txt"), b"notes");
    let operation = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    // The drive is unplugged before the undo.
    fs::remove_dir(&usb).unwrap();
    undo(&mut runtime, operation, None).unwrap();
    assert_eq!(fs::read(source.join("notes.txt")).unwrap(), b"notes");
    assert!(!source.join("Documentos").exists());
}

#[test]
fn undo_waits_for_an_unplugged_source_and_retries_later() {
    let (temp, mut runtime, mut prefs) = fixture();
    let usb = extra_source(&temp, &mut prefs, "usb");
    runtime.store.save(&prefs).unwrap();
    old_file(&usb.join("notes.txt"), b"notes");
    let operation = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    let organized = Path::new(&prefs.destination).join("Documentos/notes.txt");
    // The drive is unplugged: the file can't go back yet, and nothing is lost.
    fs::remove_dir(&usb).unwrap();
    undo(&mut runtime, operation, None).unwrap();
    assert_eq!(fs::read(&organized).unwrap(), b"notes");
    let movement = runtime.store.movements(operation).unwrap().remove(0);
    assert_eq!(movement.status, "moved");
    assert!(movement.error.is_some());
    // Plugged in again, the same undo brings it back.
    fs::create_dir(&usb).unwrap();
    undo(&mut runtime, operation, None).unwrap();
    assert_eq!(fs::read(usb.join("notes.txt")).unwrap(), b"notes");
    assert!(!organized.exists());
}

#[test]
fn reveal_only_finds_files_still_moved_and_present() {
    let (temp, runtime, _) = fixture();
    let store = &runtime.store;
    let file = fs::canonicalize(temp.path()).unwrap().join("a.txt");
    fs::write(&file, b"a").unwrap();
    let verbatim = file.to_string_lossy().into_owned();
    assert!(verbatim.starts_with(r"\\?\"));
    let stamp = Stamp {
        size: 1,
        modified: 0,
    };
    let operation = store.begin("manual").unwrap();
    let moved = store
        .record(
            operation,
            "/isolated/a.txt",
            &verbatim,
            "moved",
            &stamp,
            "x",
        )
        .unwrap();
    let undone = store
        .record(
            operation,
            "/isolated/b.txt",
            &verbatim,
            "undone",
            &stamp,
            "x",
        )
        .unwrap();
    // Explorer gets the plain form of the recorded path.
    assert_eq!(
        moved_destination(store, operation, moved).unwrap(),
        file_preview::plain_path(&verbatim)
    );
    assert!(
        !moved_destination(store, operation, moved)
            .unwrap()
            .starts_with(r"\\?\")
    );
    assert!(moved_destination(store, operation, undone).is_err());
    assert!(moved_destination(store, operation + 1, moved).is_err());
    fs::remove_file(&file).unwrap();
    assert!(moved_destination(store, operation, moved).is_err());
}

#[test]
fn plain_path_drops_only_the_verbatim_prefix() {
    assert_eq!(
        file_preview::plain_path(r"\\?\D:\Organized\a.pdf"),
        r"D:\Organized\a.pdf"
    );
    assert_eq!(
        file_preview::plain_path(r"\\?\UNC\server\share\a.pdf"),
        r"\\server\share\a.pdf"
    );
    assert_eq!(
        file_preview::plain_path(r"D:\Organized\a.pdf"),
        r"D:\Organized\a.pdf"
    );
}

#[test]
fn history_search_matches_file_names_in_any_case_newest_first() {
    let (_temp, runtime, _) = fixture();
    let store = &runtime.store;
    let stamp = Stamp {
        size: 1,
        modified: 0,
    };
    let first = store.begin("manual").unwrap();
    let older = store
        .record(
            first,
            r"C:\contratos\Contrato-Ação.pdf",
            r"D:\Org\Documentos\Contrato-Ação.pdf",
            "moved",
            &stamp,
            "x",
        )
        .unwrap();
    let second = store.begin("automatic").unwrap();
    let newer = store
        .record(
            second,
            r"C:\Downloads\CONTRATO-AÇÃO (2).pdf",
            r"D:\Org\Documentos\CONTRATO-AÇÃO (2).pdf",
            "undone",
            &stamp,
            "x",
        )
        .unwrap();
    // The folder name matches, but the search is about file names.
    store
        .record(
            second,
            r"C:\contratos\foto.png",
            r"D:\Org\Imagens\foto.png",
            "moved",
            &stamp,
            "x",
        )
        .unwrap();
    let found = |query: &str, limit: usize| {
        store
            .search_movements(query, limit)
            .unwrap()
            .iter()
            .map(|movement| (movement.id, movement.operation_id))
            .collect::<Vec<_>>()
    };
    // Non-ASCII letters match in any case, which SQLite's LIKE would miss.
    assert_eq!(
        found("  contrato-ação ", 50),
        [(newer, second), (older, first)]
    );
    assert_eq!(found("contrato", 1), [(newer, second)]);
    assert!(found("   ", 50).is_empty());
    assert!(found("inexistente", 50).is_empty());
}

#[test]
fn explorer_launch_names_the_folder_to_organize() {
    let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
    assert_eq!(
        context_menu::requested_folder(args(&["app.exe", "--organize", r"C:\Some folder"])),
        Some(r"C:\Some folder".into())
    );
    assert_eq!(
        context_menu::requested_folder(args(&["app.exe", "--organize"])),
        None
    );
    assert_eq!(
        context_menu::requested_folder(args(&["app.exe", "--organize", " "])),
        None
    );
    assert_eq!(
        context_menu::requested_folder(args(&["app.exe", "--autostart"])),
        None
    );
    assert_eq!(
        context_menu::requested_folder(args(&["app.exe", "--organize", "D:\""])),
        Some(r"D:\".into())
    );
}

#[test]
fn a_folder_from_explorer_is_organized_in_place_without_touching_the_saved_folders() {
    let (temp, mut runtime, prefs) = fixture();
    let folder = temp.path().join("any folder");
    fs::create_dir(&folder).unwrap();
    let folder = fs::canonicalize(folder)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    old_file(&Path::new(&folder).join("a.txt"), b"a");
    old_file(&Path::new(&prefs.source).join("b.txt"), b"b");
    let files = engine::scan(&engine::preferences_for(
        runtime.store.preferences().unwrap(),
        Some(&folder),
    ))
    .unwrap();
    assert_eq!(files.len(), 1);
    let preview = Preview {
        id: 1,
        created: engine::now(),
        files,
        folder: Some(folder.clone()),
    };
    runtime.preview = Some(preview.clone());
    let preview = take_preview(&mut runtime, preview.id, preview.created).unwrap();
    let destination = PathBuf::from(&preview.files[0].destination);
    execute(&mut runtime, preview, "manual", None).unwrap();
    assert_eq!(
        destination.parent().unwrap().parent().unwrap(),
        Path::new(&folder)
    );
    assert_eq!(fs::read(destination).unwrap(), b"a");
    assert!(Path::new(&prefs.source).join("b.txt").exists());
    assert_eq!(runtime.store.preferences().unwrap().source, prefs.source);
}

#[test]
fn statistics_count_only_files_that_stay_organized_in_the_period() {
    let (_temp, mut runtime, prefs) = fixture();
    old_file(&Path::new(&prefs.source).join("a.txt"), b"ab");
    old_file(&Path::new(&prefs.source).join("b.png"), b"abc");
    old_file(&Path::new(&prefs.source).join("c.PNG"), b"abcd");
    let op = execute(&mut runtime, plan(&prefs), "manual", None).unwrap();
    let stats = runtime.store.statistics(None, None).unwrap();
    assert_eq!(stats.operations.len(), 1);
    assert_eq!(
        (
            stats.operations[0].files,
            stats.operations[0].bytes,
            stats.operations[0].automatic
        ),
        (3, 9, false)
    );
    assert_eq!(
        stats.categories,
        vec![("images".into(), 2, 7), ("documents".into(), 1, 2)]
    );
    assert_eq!(stats.extensions, vec![("png".into(), 2), ("txt".into(), 1)]);
    assert_eq!(
        stats
            .largest
            .iter()
            .map(|(name, size, _)| (name.as_str(), *size))
            .collect::<Vec<_>>(),
        vec![("c.PNG", 4), ("b.png", 3), ("a.txt", 2)]
    );
    let created = stats.operations[0].created;
    assert_eq!(
        runtime.store.statistics(Some(created + 1), None).unwrap(),
        store::Statistics::default()
    );
    assert_eq!(
        runtime.store.statistics(None, Some(created)).unwrap(),
        store::Statistics::default()
    );
    assert_eq!(
        runtime
            .store
            .statistics(Some(created), Some(created + 1))
            .unwrap()
            .operations
            .len(),
        1
    );
    undo(&mut runtime, op, None).unwrap();
    let stats = runtime.store.statistics(None, None).unwrap();
    assert!(stats.operations.is_empty() && stats.categories.is_empty() && stats.largest.is_empty());
    assert_eq!((stats.undone, stats.failed), (3, 0));
}

#[test]
fn only_a_bounded_png_is_saved_as_the_share_image() {
    assert!(valid_share_image(b"\x89PNG\r\n\x1a\nrest"));
    assert!(!valid_share_image(b"<svg>"));
    assert!(!valid_share_image(&[]));
}

#[test]
fn only_listed_unchanged_files_go_to_the_recycle_bin() {
    let (temp, _runtime, prefs) = fixture();
    let path = Path::new(&prefs.source).join("setup.exe");
    old_file(&path, b"installer");
    let files = engine::scan(&prefs).unwrap();
    let mut access = file_preview::Access::default();
    access.update(&prefs, &files);
    let file = &files[0];
    let request = |path: &str, size: u64| vec![(path.to_owned(), size, file.modified)];
    let size = file.size;
    assert_eq!(
        trash::checked(&access, &prefs, &request(&file.path, size)).unwrap(),
        std::slice::from_ref(&file.path)
    );
    // A path the list never showed, a stale size, or a file changed since the list.
    let outside = temp.path().join("test.sqlite3");
    assert!(trash::checked(&access, &prefs, &request(&outside.to_string_lossy(), size)).is_err());
    assert!(trash::checked(&access, &prefs, &request(&file.path, size + 1)).is_err());
    fs::write(&path, b"changed installer").unwrap();
    assert!(trash::checked(&access, &prefs, &request(&file.path, size)).is_err());
}

// Puts a temporary file in the real Recycle Bin, so it only runs on request:
// cargo test --manifest-path src-tauri/Cargo.toml recycles_into_the_bin -- --ignored
#[test]
#[ignore]
fn recycles_into_the_bin() {
    let (_temp, _runtime, prefs) = fixture();
    let path = Path::new(&prefs.source).join("download-organizer-trash-test.txt");
    fs::write(&path, b"temporary").unwrap();
    let path = path.to_string_lossy().into_owned();
    assert_eq!(
        trash::recycle(std::slice::from_ref(&path), std::ptr::null_mut()).unwrap(),
        1
    );
    assert!(!Path::new(&path).exists());
}

#[test]
fn about_links_are_fixed_and_the_bug_form_is_prefilled() {
    let bug = about::url("bug", "0.2.0", "Windows 11 25H2 (build 26300)").unwrap();
    assert_eq!(
        bug,
        "https://github.com/thonyydev/DownloadOrganizer/issues/new?template=bug_report.yml&version=0.2.0&platform=Windows%2011%2025H2%20%28build%2026300%29"
    );
    assert!(
        about::url("notices", "0.2.0", "")
            .unwrap()
            .ends_with("/tree/v0.2.0/public")
    );
    assert!(about::url("https://example.com", "0.2.0", "").is_none());
    assert!(about::windows_version().starts_with("Windows"));
}
