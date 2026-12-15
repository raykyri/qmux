use crate::transcript::{Turn, TurnBlock, TurnContextStatus, TurnStatus, TurnStatusReason};
use crate::workspace::AgentInfo;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static THREAD_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static GRAPH_CACHE_REVISION: AtomicU64 = AtomicU64::new(0);

/// How long the graph flusher lets a burst of mutations settle before writing.
/// A streaming turn appends transcript lines every tail tick; without this each
/// line re-wrote (and fsynced) the whole snapshot file.
const GRAPH_FLUSH_DEBOUNCE: Duration = Duration::from_millis(500);
const GRAPH_CACHE_CLEAN_TTL: Duration = Duration::from_secs(30);
const GRAPH_CACHE_CLEANUP_INTERVAL: Duration = Duration::from_secs(5);
const GRAPH_CACHE_MAX_CLEAN_BYTES: usize = 128 * 1024 * 1024;

/// In-memory authority for thread graphs, keyed by (storage root, thread id).
///
/// Every transcript line used to read+parse the whole snapshot off disk, mutate
/// it, and rewrite it with two fsyncs — O(conversation) I/O per appended line.
/// Mutations now run against this cache and only mark the entry dirty; a single
/// flusher thread writes dirty graphs on a debounce, and reads are served from
/// the cache while an update is dirty or being flushed so they always observe
/// the newest mutation rather than a yet-to-be-flushed disk file. Successfully
/// flushed entries stay warm briefly so the next transcript line does not
/// immediately read and parse the whole graph again. Clean entries are expired
/// by idle time and least-recently-used order under a byte cap. Tests bypass the
/// global cache unless they explicitly opt into the production cache path.
///
/// Healthy writes normally coalesce over the debounce window. Failed writes
/// stay dirty and are retried on the maintenance wake;
/// a crash before storage recovers can lose those buffered updates. Graph turns
/// derive from transcripts, which the next launch re-tails.
struct CachedGraph {
    // Validated outside the global lock. An append with an existing parent
    // cannot change the roots unless a root has a dangling parent reference.
    can_extend: bool,
    // Only in-place appends are replayable. Replacing the cache entry starts
    // a new chain, so collisions, rebinding and topology changes force a snapshot.
    appends: VecDeque<(u64, String)>,
    graph: ThreadGraph,
    dirty: bool,
    flushing: bool,
    revision: u64,
    serialized_bytes: usize,
    last_accessed_at: Instant,
    last_access_sequence: u64,
}

const MAX_GRAPH_APPENDS: usize = 256;

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GraphUpdate {
    Unchanged,
    Snapshot {
        revision: Option<u64>,
        graph: Box<ThreadGraph>,
    },
    Append {
        revision: u64,
        nodes: Vec<ThreadNode>,
    },
}

impl CachedGraph {
    fn update_since(&self, since: Option<u64>) -> GraphUpdate {
        if since == Some(self.revision) {
            return GraphUpdate::Unchanged;
        }
        if let Some(start) = self
            .appends
            .iter()
            .position(|(revision, _)| Some(*revision) == since)
        {
            // These nodes were allocated consecutively and each became the
            // sole head of its branch. No other field changes on this path.
            return GraphUpdate::Append {
                revision: self.revision,
                nodes: self
                    .appends
                    .iter()
                    .skip(start)
                    .map(|(_, id)| self.graph.nodes[id].clone())
                    .collect(),
            };
        }
        GraphUpdate::Snapshot {
            revision: Some(self.revision),
            graph: Box::new(self.graph.clone()),
        }
    }
}

struct PendingGraphFlush {
    key: (String, String),
    graph: ThreadGraph,
    revision: u64,
}

static GRAPH_CACHE: LazyLock<Mutex<HashMap<(String, String), CachedGraph>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static GRAPH_FLUSH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static GRAPH_FLUSH_PENDING: LazyLock<(Mutex<bool>, Condvar)> =
    LazyLock::new(|| (Mutex::new(false), Condvar::new()));
static GRAPH_FLUSHER_SPAWNED: AtomicBool = AtomicBool::new(false);
static GRAPH_CACHE_ACCESS_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
thread_local! {
    static TEST_GRAPH_CACHE_ENABLED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
static TEST_GRAPH_FLUSH_COMPLETIONS: LazyLock<Mutex<HashMap<(String, String), usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static TEST_GRAPH_IDLE_FLUSH_TIMES: LazyLock<Mutex<Vec<Instant>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));

fn graph_cache_enabled() -> bool {
    #[cfg(test)]
    return TEST_GRAPH_CACHE_ENABLED.with(|enabled| enabled.get());
    #[cfg(not(test))]
    true
}

fn cached_graph(storage_root: &str, thread_id: &str) -> Option<ThreadGraph> {
    read_cached(storage_root, thread_id, |entry| entry.graph.clone())
}

fn read_cached<T>(
    storage_root: &str,
    thread_id: &str,
    read: impl FnOnce(&CachedGraph) -> T,
) -> Option<T> {
    let now = Instant::now();
    let (graph, evicted) = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        let evicted = prune_clean_graphs(
            &mut cache,
            now,
            GRAPH_CACHE_CLEAN_TTL,
            GRAPH_CACHE_MAX_CLEAN_BYTES,
        );
        let graph = cache
            .get_mut(&(storage_root.to_string(), thread_id.to_string()))
            .map(|entry| {
                entry.last_accessed_at = now;
                entry.last_access_sequence =
                    GRAPH_CACHE_ACCESS_SEQUENCE.fetch_add(1, Ordering::Relaxed);
                read(entry)
            });
        (graph, evicted)
    };
    drop(evicted);
    graph
}

fn cache_dirty_graph(storage_root: &str, thread_id: &str, graph: ThreadGraph) {
    let can_extend = graph.nodes.values().all(|node| {
        let base = node_base(node);
        base.created_order < graph.next_created_order
            && base
                .parent_turn_ids
                .iter()
                .all(|id| graph.nodes.contains_key(id))
    });
    let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
    let now = Instant::now();
    let replaced = cache.insert(
        (storage_root.to_string(), thread_id.to_string()),
        CachedGraph {
            can_extend,
            appends: VecDeque::new(),
            graph,
            dirty: true,
            flushing: false,
            revision: GRAPH_CACHE_REVISION.fetch_add(1, Ordering::Relaxed),
            serialized_bytes: 0,
            last_accessed_at: now,
            last_access_sequence: GRAPH_CACHE_ACCESS_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        },
    );
    drop(cache);
    drop(replaced);
}

fn cache_clean_graph(
    storage_root: &str,
    thread_id: &str,
    graph: ThreadGraph,
    serialized_bytes: usize,
) -> ThreadGraph {
    let now = Instant::now();
    let (result, evicted) = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        let key = (storage_root.to_string(), thread_id.to_string());
        let result = if let Some(entry) = cache.get_mut(&key) {
            // A mutation may have populated a newer dirty graph while the disk
            // read was in flight. The in-memory authority wins.
            entry.last_accessed_at = now;
            entry.last_access_sequence =
                GRAPH_CACHE_ACCESS_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            entry.graph.clone()
        } else {
            cache.insert(
                key,
                CachedGraph {
                    can_extend: false,
                    appends: VecDeque::new(),
                    graph: graph.clone(),
                    dirty: false,
                    flushing: false,
                    revision: GRAPH_CACHE_REVISION.fetch_add(1, Ordering::Relaxed),
                    serialized_bytes,
                    last_accessed_at: now,
                    last_access_sequence: GRAPH_CACHE_ACCESS_SEQUENCE
                        .fetch_add(1, Ordering::Relaxed),
                },
            );
            graph
        };
        let evicted = prune_clean_graphs(
            &mut cache,
            now,
            GRAPH_CACHE_CLEAN_TTL,
            GRAPH_CACHE_MAX_CLEAN_BYTES,
        );
        (result, evicted)
    };
    drop(evicted);
    result
}

fn invalidate_clean_cached_graph(storage_root: &str, thread_id: &str) {
    let removed = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        let key = (storage_root.to_string(), thread_id.to_string());
        if cache
            .get(&key)
            .is_some_and(|entry| !entry.dirty && !entry.flushing)
        {
            cache.remove(&key)
        } else {
            None
        }
    };
    drop(removed);
}

/// Removes cached revisions and the snapshot of an already-deleted record.
/// Serialize with mutations and flushes so a previously queued retry cannot
/// recreate the file. This is not a tombstone: a later fresh mutation or an
/// already-started disk read can still populate a new cache entry.
pub fn remove_thread_snapshot(record: &ThreadRecord) -> Result<(), String> {
    let lease = thread_lock(&record.id)?;
    let _thread_guard = lease.acquire()?;
    let _flush_guard = GRAPH_FLUSH_LOCK
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let evicted = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        let keys = cache
            .keys()
            .filter(|(_, id)| id == &record.id)
            .cloned()
            .collect::<Vec<_>>();
        keys.into_iter()
            .filter_map(|key| cache.remove(&key))
            .collect::<Vec<_>>()
    };
    drop(evicted);
    match fs::remove_file(&record.snapshot_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "failed to remove thread graph {}: {err}",
            record.snapshot_path
        )),
    }
}

fn take_dirty_graphs(cache: &mut HashMap<(String, String), CachedGraph>) -> Vec<PendingGraphFlush> {
    cache
        .iter_mut()
        .filter(|(_, entry)| entry.dirty)
        .map(|(key, entry)| {
            entry.dirty = false;
            entry.flushing = true;
            PendingGraphFlush {
                key: key.clone(),
                graph: entry.graph.clone(),
                revision: entry.revision,
            }
        })
        .collect()
}

fn take_dirty_graph(
    cache: &mut HashMap<(String, String), CachedGraph>,
    key: &(String, String),
) -> Option<PendingGraphFlush> {
    let entry = cache.get_mut(key)?;
    if !entry.dirty {
        return None;
    }
    entry.dirty = false;
    entry.flushing = true;
    Some(PendingGraphFlush {
        key: key.clone(),
        graph: entry.graph.clone(),
        revision: entry.revision,
    })
}

fn complete_graph_flush(
    cache: &mut HashMap<(String, String), CachedGraph>,
    key: &(String, String),
    revision: u64,
    succeeded: bool,
    serialized_bytes: usize,
    now: Instant,
    clean_ttl: Duration,
    max_clean_bytes: usize,
) -> Vec<CachedGraph> {
    #[cfg(test)]
    {
        let mut completions = TEST_GRAPH_FLUSH_COMPLETIONS.lock().unwrap();
        *completions.entry(key.clone()).or_default() += 1;
    }
    let Some(entry) = cache.get_mut(key) else {
        return Vec::new();
    };
    // A mutation may have replaced this entry while its older snapshot was on
    // disk. Only the exact revision that was written may be marked clean or
    // retried.
    if entry.revision != revision {
        return Vec::new();
    }
    entry.flushing = false;
    if succeeded {
        if !entry.dirty {
            entry.serialized_bytes = serialized_bytes;
            entry.last_accessed_at = now;
            entry.last_access_sequence =
                GRAPH_CACHE_ACCESS_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        }
    } else {
        entry.dirty = true;
    }
    prune_clean_graphs(cache, now, clean_ttl, max_clean_bytes)
}

fn prune_clean_graphs(
    cache: &mut HashMap<(String, String), CachedGraph>,
    now: Instant,
    clean_ttl: Duration,
    max_clean_bytes: usize,
) -> Vec<CachedGraph> {
    let mut evicted = Vec::new();
    let expired = cache
        .iter()
        .filter_map(|(key, entry)| {
            (!entry.dirty
                && !entry.flushing
                && now.saturating_duration_since(entry.last_accessed_at) >= clean_ttl)
                .then_some(key.clone())
        })
        .collect::<Vec<_>>();
    for key in expired {
        if let Some(entry) = cache.remove(&key) {
            evicted.push(entry);
        }
    }

    let clean_bytes = cache
        .values()
        .filter(|entry| !entry.dirty && !entry.flushing)
        .map(|entry| entry.serialized_bytes)
        .sum::<usize>();
    if clean_bytes <= max_clean_bytes {
        return evicted;
    }
    let mut clean_lru = cache
        .iter()
        .filter_map(|(key, entry)| {
            (!entry.dirty && !entry.flushing).then_some((
                entry.last_access_sequence,
                key.clone(),
                entry.serialized_bytes,
            ))
        })
        .collect::<Vec<_>>();
    clean_lru.sort_by_key(|(sequence, _, _)| *sequence);
    let mut remaining = clean_bytes;
    for (_, key, bytes) in clean_lru {
        if remaining <= max_clean_bytes {
            break;
        }
        if let Some(entry) = cache.remove(&key) {
            remaining = remaining.saturating_sub(bytes);
            evicted.push(entry);
        }
    }
    evicted
}

fn prune_global_graph_cache() {
    let evicted = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        prune_clean_graphs(
            &mut cache,
            Instant::now(),
            GRAPH_CACHE_CLEAN_TTL,
            GRAPH_CACHE_MAX_CLEAN_BYTES,
        )
    };
    drop(evicted);
}

fn schedule_graph_flush() {
    schedule_graph_flush_with(&GRAPH_FLUSHER_SPAWNED, || {
        std::thread::Builder::new()
            .name("qmux-graph-flusher".into())
            .spawn(graph_flusher_loop)
            .map(|_| ())
    });
}

fn schedule_graph_flush_with(spawned: &AtomicBool, spawn: impl FnOnce() -> std::io::Result<()>) {
    if spawned
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        if let Err(err) = spawn() {
            // Do not permanently claim a worker that never started. Preserve
            // this mutation synchronously when possible; a later mutation can
            // try starting the worker again if thread resources recover.
            spawned.store(false, Ordering::SeqCst);
            eprintln!("qmux: failed to start graph flusher: {err}");
            flush_dirty_thread_graphs();
            return;
        }
    }
    let (pending, wake) = &*GRAPH_FLUSH_PENDING;
    let mut pending = pending.lock().unwrap_or_else(|err| err.into_inner());
    *pending = true;
    wake.notify_one();
}

fn graph_flusher_loop() {
    loop {
        let should_flush = {
            let (pending, wake) = &*GRAPH_FLUSH_PENDING;
            let mut pending = pending.lock().unwrap_or_else(|err| err.into_inner());
            while !*pending {
                let (next, timeout) = wake
                    .wait_timeout(pending, GRAPH_CACHE_CLEANUP_INTERVAL)
                    .unwrap_or_else(|err| err.into_inner());
                pending = next;
                if timeout.timed_out() {
                    break;
                }
            }
            let should_flush = *pending;
            *pending = false;
            should_flush
        };
        if !should_flush {
            // Any failed flush (including an explicit synchronous flush) leaves
            // dirty entries behind. The maintenance wake owns retries even if
            // no later mutation schedules work. A fixed five-second cadence
            // avoids a busy loop on unavailable storage; clean entries do no I/O.
            flush_dirty_thread_graphs();
            #[cfg(test)]
            TEST_GRAPH_IDLE_FLUSH_TIMES
                .lock()
                .unwrap()
                .push(Instant::now());
            prune_global_graph_cache();
            continue;
        }
        // Let the rest of the burst land; marks made during the sleep are
        // covered by the flush below, so absorb them instead of re-looping.
        std::thread::sleep(GRAPH_FLUSH_DEBOUNCE);
        {
            let (pending, _) = &*GRAPH_FLUSH_PENDING;
            *pending.lock().unwrap_or_else(|err| err.into_inner()) = false;
        }
        flush_dirty_thread_graphs();
    }
}

/// Writes every dirty cached graph to disk. Called by the flusher after each
/// debounce window and once at exit (alongside the state.json final snapshot)
/// to attempt a final commit. Failures stay dirty and are logged; neither a
/// retry nor exit can guarantee durability while storage is unavailable.
pub fn flush_dirty_thread_graphs() {
    // The background flusher can already be writing when the exit callback
    // reaches this function. Serialize whole flushes so exit waits for that
    // write, then snapshots any newer dirty revision that arrived meanwhile;
    // otherwise it would see the in-flight entry marked clean and return while
    // the process was still relying on a detached writer thread.
    let _flush_guard = GRAPH_FLUSH_LOCK
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    // Snapshot the dirty entries without holding the cache lock across disk
    // writes; clearing the flag in the same critical section means a mutation
    // racing the write simply re-marks the entry for the next cycle.
    let dirty = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        take_dirty_graphs(&mut cache)
    };
    for pending in dirty {
        let result = write_snapshot_to_disk(&pending.key.0, &pending.graph);
        if let Err(err) = &result {
            eprintln!(
                "qmux: failed to flush thread graph {}: {err}",
                pending.key.1
            );
        }
        let evicted = {
            let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
            complete_graph_flush(
                &mut cache,
                &pending.key,
                pending.revision,
                result.is_ok(),
                result.as_ref().copied().unwrap_or_default(),
                Instant::now(),
                GRAPH_CACHE_CLEAN_TTL,
                GRAPH_CACHE_MAX_CLEAN_BYTES,
            )
        };
        // A graph can own substantial transcript/tool-result content. Destroy
        // it after releasing the cache mutex so other reads and mutations do
        // not wait for that recursive drop.
        drop(evicted);
    }
}

/// Immediately commits one dirty graph and reports write failures to the
/// caller. Explicit user-authored mutations use this instead of the streaming
/// debounce because their data cannot be recovered by re-tailing JSONL.
fn flush_dirty_thread_graph(storage_root: &str, thread_id: &str) -> Result<(), String> {
    if !graph_cache_enabled() {
        return Ok(());
    }
    let _flush_guard = GRAPH_FLUSH_LOCK
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let key = (storage_root.to_string(), thread_id.to_string());
    let pending = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        take_dirty_graph(&mut cache, &key)
    };
    let Some(pending) = pending else {
        return Ok(());
    };
    let result = write_snapshot_to_disk(&pending.key.0, &pending.graph);
    let serialized_bytes = result.as_ref().copied().unwrap_or(0);
    let evicted = {
        let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
        complete_graph_flush(
            &mut cache,
            &pending.key,
            pending.revision,
            result.is_ok(),
            serialized_bytes,
            Instant::now(),
            GRAPH_CACHE_CLEAN_TTL,
            GRAPH_CACHE_MAX_CLEAN_BYTES,
        )
    };
    drop(evicted);
    result.map(|_| ())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRecord {
    pub id: String,
    pub storage_root: String,
    pub snapshot_path: String,
    pub default_focused_branch_id: String,
    pub created_at: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGraph {
    pub version: u32,
    pub thread_id: String,
    pub focused_branch_id: String,
    pub next_created_order: u64,
    pub root_turn_ids: Vec<String>,
    pub branches: HashMap<String, ThreadBranch>,
    pub nodes: HashMap<String, ThreadNode>,
    /// Immutable transcript snapshot captured when this conversation forked.
    /// The parent graph remains independently mutable, so history must never
    /// be reconstructed from a live inter-thread pointer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_history: Option<ConversationHistoryRef>,
    /// Legacy user-authored excerpts from assistant messages. Kept so older
    /// graph files still parse; the UI no longer creates or displays them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<TranscriptAnnotation>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHistoryRef {
    pub snapshot_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHistorySnapshot {
    pub id: String,
    pub adapter: String,
    pub turns: Vec<ConversationHistoryTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_snapshot_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHistoryTurn {
    pub id: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub role: String,
    pub blocks: Vec<TurnBlock>,
    pub source_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    pub participant: ThreadParticipant,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TurnStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<TurnStatusReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_status: Option<TurnContextStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_message_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptAnnotation {
    pub id: String,
    pub source_turn_id: String,
    pub text: String,
    pub created_at: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadBranch {
    pub id: String,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_branch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_from_turn_id: Option<String>,
    pub head_turn_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_actor_id: Option<String>,
    pub created_at: u64,
    pub status: ThreadBranchStatus,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadBranchStatus {
    Active,
    Archived,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ThreadNode {
    #[serde(rename = "turn")]
    Turn(TurnNode),
    #[serde(rename = "handoff")]
    Handoff(HandoffNode),
    #[serde(rename = "branchStart")]
    BranchStart(BranchStartNode),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnNode {
    #[serde(flatten)]
    pub base: BaseThreadNode,
    pub turn: ThreadTurnContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<NativeTurnRef>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffNode {
    #[serde(flatten)]
    pub base: BaseThreadNode,
    pub handoff: HandoffPayload,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchStartNode {
    #[serde(flatten)]
    pub base: BaseThreadNode,
    pub branch_start: BranchStartPayload,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseThreadNode {
    pub id: String,
    pub thread_id: String,
    pub branch_id: String,
    pub parent_turn_ids: Vec<String>,
    pub participant: ThreadParticipant,
    pub created_at: u64,
    pub created_order: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TurnStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<TurnStatusReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_status: Option<TurnContextStatus>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnContent {
    pub role: String,
    pub blocks: Vec<TurnBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadParticipant {
    pub kind: ThreadParticipantKind,
    pub actor_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadParticipantKind {
    User,
    Assistant,
    Qmux,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPayload {
    pub source_agent_id: String,
    pub source_adapter: String,
    pub source_branch_id: String,
    pub source_turn_id: String,
    pub target_agent_id: String,
    pub target_adapter: String,
    pub target_branch_id: String,
    pub context_path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchStartPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_branch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_turn_id: Option<String>,
    pub target_branch_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTurnRef {
    pub adapter: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_message_id: Option<String>,
    pub source_index: usize,
}

impl ThreadGraph {
    pub fn empty_for_agent(agent: &AgentInfo) -> Self {
        let thread_id = agent_thread_id(agent);
        let branch_id = agent_branch_id(agent);
        let mut branches = HashMap::new();
        branches.insert(
            branch_id.clone(),
            ThreadBranch {
                id: branch_id.clone(),
                thread_id: thread_id.clone(),
                parent_branch_id: None,
                base_turn_id: None,
                created_from_turn_id: None,
                head_turn_ids: Vec::new(),
                label: None,
                created_by_agent_id: Some(agent.id.clone()),
                created_by_actor_id: Some(agent.id.clone()),
                created_at: agent_created_at(agent),
                status: ThreadBranchStatus::Active,
            },
        );
        Self {
            version: 1,
            thread_id,
            focused_branch_id: branch_id,
            next_created_order: 0,
            root_turn_ids: Vec::new(),
            branches,
            nodes: HashMap::new(),
            conversation_history: None,
            annotations: Vec::new(),
        }
    }
}

pub fn agent_thread_id(agent: &AgentInfo) -> String {
    agent
        .thread_id
        .clone()
        .unwrap_or_else(|| format!("thread-{}", agent.id))
}

pub fn agent_branch_id(agent: &AgentInfo) -> String {
    agent
        .branch_id
        .clone()
        .unwrap_or_else(|| format!("branch-{}", agent.id))
}

fn focused_branch_id_for_agent(graph: &ThreadGraph, agent: &AgentInfo) -> String {
    agent
        .branch_id
        .as_deref()
        .map(str::trim)
        .filter(|branch_id| !branch_id.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let focused = graph.focused_branch_id.trim();
            (!focused.is_empty()).then(|| focused.to_string())
        })
        .unwrap_or_else(|| agent_branch_id(agent))
}

pub fn snapshot_path(storage_root: &str, thread_id: &str) -> PathBuf {
    Path::new(storage_root)
        .join(".qmux")
        .join("threads")
        .join(format!("{thread_id}.json"))
}

fn conversation_history_snapshot_path(
    storage_root: &str,
    snapshot_id: &str,
) -> Result<PathBuf, String> {
    let valid = snapshot_id.starts_with("history-")
        && snapshot_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if !valid {
        return Err("invalid conversation history snapshot id".to_string());
    }
    Ok(Path::new(storage_root)
        .join(".qmux")
        .join("conversation-history")
        .join(format!("{snapshot_id}.json")))
}

pub fn write_conversation_history_snapshot(
    storage_root: &Path,
    snapshot: &ConversationHistorySnapshot,
) -> Result<(), String> {
    let storage_root = storage_root.display().to_string();
    let path = conversation_history_snapshot_path(&storage_root, &snapshot.id)?;
    let parent = path
        .parent()
        .ok_or_else(|| "conversation history snapshot has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|err| {
        format!(
            "failed to create conversation history dir {}: {err}",
            parent.display()
        )
    })?;
    if let Some(state_dir) = parent.parent() {
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
            format!(
                "failed to set permissions on thread state dir {}: {err}",
                state_dir.display()
            )
        })?;
    }
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|err| {
        format!(
            "failed to set permissions on conversation history dir {}: {err}",
            parent.display()
        )
    })?;
    let raw = serde_json::to_vec(snapshot).map_err(|err| {
        format!(
            "failed to encode conversation history {}: {err}",
            snapshot.id
        )
    })?;
    atomic_write_owner_only(&path, &raw)
}

pub fn read_conversation_history_snapshot(
    storage_root: &Path,
    snapshot_id: &str,
) -> Result<Option<ConversationHistorySnapshot>, String> {
    let path =
        conversation_history_snapshot_path(&storage_root.display().to_string(), snapshot_id)?;
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "failed to read conversation history {}: {err}",
                path.display()
            ));
        }
    };
    let snapshot = serde_json::from_str::<ConversationHistorySnapshot>(&raw)
        .map_err(|err| format!("invalid conversation history {}: {err}", path.display()))?;
    if snapshot.id != snapshot_id {
        return Err(format!(
            "conversation history {} contains snapshot id {}, expected {snapshot_id}",
            path.display(),
            snapshot.id
        ));
    }
    if let Some(previous_snapshot_id) = snapshot.previous_snapshot_id.as_deref() {
        conversation_history_snapshot_path(
            storage_root.to_string_lossy().as_ref(),
            previous_snapshot_id,
        )
        .map_err(|_| {
            format!(
                "conversation history {} contains an invalid previous snapshot id",
                path.display()
            )
        })?;
        if previous_snapshot_id == snapshot_id {
            return Err(format!(
                "conversation history {} points to itself",
                path.display()
            ));
        }
    }
    Ok(Some(snapshot))
}

pub fn thread_record_for_agent(
    agent: &AgentInfo,
    default_focused_branch_id: &str,
    storage_root: &Path,
) -> ThreadRecord {
    let thread_id = agent_thread_id(agent);
    let storage_root = storage_root.display().to_string();
    ThreadRecord {
        id: thread_id.clone(),
        snapshot_path: snapshot_path(&storage_root, &thread_id)
            .display()
            .to_string(),
        storage_root,
        default_focused_branch_id: default_focused_branch_id.to_string(),
        created_at: agent_created_at(agent),
    }
}

pub fn migrate_record_to_storage_root(
    record: &mut ThreadRecord,
    storage_root: &Path,
) -> Result<bool, String> {
    let destination_root = storage_root.display().to_string();
    let destination_path = snapshot_path(&destination_root, &record.id);
    let record_is_current = record.storage_root == destination_root
        && Path::new(&record.snapshot_path) == destination_path;

    // Migration is metadata-only once the record points at global storage.
    // Reading here reparses the entire conversation archive on every launch;
    // current snapshots are loaded (and validated) when a consumer needs them.
    if record_is_current {
        return Ok(false);
    }

    if let Some(graph) = read_snapshot(&destination_root, &record.id)? {
        validate_snapshot_thread_id(&graph, &record.id, &destination_path)?;
        update_record_storage(record, destination_root, destination_path);
        return Ok(true);
    }

    if let Some(graph) = read_snapshot(&record.storage_root, &record.id)? {
        let source_path = snapshot_path(&record.storage_root, &record.id);
        validate_snapshot_thread_id(&graph, &record.id, &source_path)?;
        write_snapshot(&destination_root, &graph)?;
    }

    update_record_storage(record, destination_root, destination_path);
    Ok(true)
}

fn update_record_storage(record: &mut ThreadRecord, storage_root: String, snapshot_path: PathBuf) {
    record.storage_root = storage_root;
    record.snapshot_path = snapshot_path.display().to_string();
}

fn validate_snapshot_thread_id(
    graph: &ThreadGraph,
    expected_thread_id: &str,
    path: &Path,
) -> Result<(), String> {
    if graph.thread_id == expected_thread_id {
        return Ok(());
    }
    Err(format!(
        "thread graph {} contains thread id {}, expected {expected_thread_id}",
        path.display(),
        graph.thread_id
    ))
}

pub fn read_snapshot(storage_root: &str, thread_id: &str) -> Result<Option<ThreadGraph>, String> {
    if graph_cache_enabled() {
        if let Some(graph) = cached_graph(storage_root, thread_id) {
            return Ok(Some(graph));
        }
    }
    let loaded = read_snapshot_from_disk(storage_root, thread_id)?;
    match loaded {
        Some((graph, serialized_bytes)) if graph_cache_enabled() => Ok(Some(cache_clean_graph(
            storage_root,
            thread_id,
            graph,
            serialized_bytes,
        ))),
        Some((graph, _)) => Ok(Some(graph)),
        None => Ok(None),
    }
}

fn read_snapshot_from_disk(
    storage_root: &str,
    thread_id: &str,
) -> Result<Option<(ThreadGraph, usize)>, String> {
    let path = snapshot_path(storage_root, thread_id);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "failed to read thread graph {}: {err}",
                path.display()
            ));
        }
    };
    let serialized_bytes = raw.len();
    let graph = serde_json::from_str::<ThreadGraph>(&raw)
        .map_err(|err| format!("invalid thread graph {}: {err}", path.display()))?;
    validate_snapshot_thread_id(&graph, thread_id, &path)?;
    Ok(Some((graph, serialized_bytes)))
}

pub fn write_snapshot(storage_root: &str, graph: &ThreadGraph) -> Result<(), String> {
    // Direct writers are synchronous. There is no need to retain their clean
    // graph; any dirty cache entry is newer in-memory authority and remains for
    // the debounced flusher to persist.
    write_snapshot_to_disk(storage_root, graph)?;
    if graph_cache_enabled() {
        invalidate_clean_cached_graph(storage_root, &graph.thread_id);
    }
    Ok(())
}

fn write_snapshot_to_disk(storage_root: &str, graph: &ThreadGraph) -> Result<usize, String> {
    let path = snapshot_path(storage_root, &graph.thread_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "failed to create thread graph dir {}: {err}",
                parent.display()
            )
        })?;
        if let Some(state_dir) = parent.parent() {
            fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
                format!(
                    "failed to set permissions on thread state dir {}: {err}",
                    state_dir.display()
                )
            })?;
        }
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|err| {
            format!(
                "failed to set permissions on thread graph dir {}: {err}",
                parent.display()
            )
        })?;
    }
    // Compact rather than pretty: snapshots are machine-read only and rewritten
    // in full on every flush, so pretty encoding was pure serialize+write cost.
    let raw = serde_json::to_vec(graph)
        .map_err(|err| format!("failed to encode thread graph {}: {err}", path.display()))?;
    atomic_write_owner_only(&path, &raw)?;
    Ok(raw.len())
}

#[derive(Clone, Debug)]
pub struct ThreadStore {
    storage_root: PathBuf,
}

impl ThreadStore {
    pub fn new(storage_root: impl Into<PathBuf>) -> Self {
        Self {
            storage_root: storage_root.into(),
        }
    }

    pub fn read_thread(&self, thread_id: &str) -> Result<Option<ThreadGraph>, String> {
        read_snapshot(&self.storage_root_string(), thread_id)
    }

    pub fn read_update(
        &self,
        thread_id: &str,
        since: Option<u64>,
    ) -> Result<Option<GraphUpdate>, String> {
        let root = self.storage_root_string();
        if graph_cache_enabled()
            && let Some(update) = read_cached(&root, thread_id, |entry| entry.update_since(since))
        {
            return Ok(Some(update));
        }
        // Capture the snapshot and its revision together. A concurrent mutation
        // can replace a cold disk read, or a large clean graph can be evicted.
        let loaded = read_snapshot(&root, thread_id)?;
        if graph_cache_enabled()
            && let Some(update) = read_cached(&root, thread_id, |entry| entry.update_since(since))
        {
            return Ok(Some(update));
        }
        Ok(loaded.map(|graph| GraphUpdate::Snapshot {
            revision: None,
            graph: Box::new(graph),
        }))
    }

    pub fn set_conversation_history(
        &self,
        agent: &AgentInfo,
        history: ConversationHistoryRef,
    ) -> Result<ThreadGraph, String> {
        let thread_id = agent_thread_id(agent);
        let graph = self
            .with_agent_graph(agent, |graph| {
                graph.conversation_history = Some(history);
            })
            .map_err(|err| format!("thread {thread_id}: {err}"))?;
        // Unlike streamed turns, this edge cannot be reconstructed by tailing
        // the child's transcript, so commit it before the fork proceeds.
        flush_dirty_thread_graph(&self.storage_root_string(), &thread_id)
            .map_err(|err| format!("thread {thread_id}: {err}"))?;
        Ok(graph)
    }

    pub fn append_turn_node(&self, agent: &AgentInfo, turn: &Turn) -> Result<(), String> {
        let thread_id = agent_thread_id(agent);
        let lock = thread_lock(&thread_id)?;
        let _guard = lock.acquire()?;
        let root = self.storage_root_string();
        if graph_cache_enabled() && extend_cached_branch(&root, &thread_id, agent, turn) {
            schedule_graph_flush();
            return Ok(());
        }
        // Cold reads, new branches and reused IDs need full reconciliation.
        let mut graph = read_snapshot(&root, &thread_id)?
            .unwrap_or_else(|| ThreadGraph::empty_for_agent(agent));
        append_to_graph(&mut graph, agent, turn);
        if graph_cache_enabled() {
            cache_dirty_graph(&root, &thread_id, graph);
            schedule_graph_flush();
            Ok(())
        } else {
            write_snapshot_to_disk(&root, &graph).map(|_| ())
        }
    }

    pub fn replace_agent_branch_turns(
        &self,
        agent: &AgentInfo,
        turns: &[Turn],
    ) -> Result<ThreadGraph, String> {
        let thread_id = agent_thread_id(agent);
        self.with_agent_graph(agent, |graph| {
            ensure_next_created_order(graph);
            let branch_id = agent_branch_id(agent);
            ensure_branch(graph, agent, &branch_id);

            let scoped_nodes = graph
                .nodes
                .iter()
                .filter_map(|(node_id, node)| match node {
                    ThreadNode::Turn(turn_node)
                        if turn_node.base.branch_id == branch_id
                            && turn_node.native.as_ref().is_some_and(|native| {
                                native.agent_id == agent.id && native.adapter == agent.adapter
                            }) =>
                    {
                        Some((node_id.clone(), turn_node.clone()))
                    }
                    _ => None,
                })
                .collect::<HashMap<_, _>>();
            let scoped_ids = scoped_nodes.keys().cloned().collect::<HashSet<_>>();
            let base_parent_turn_ids = scoped_nodes
                .values()
                .min_by_key(|node| node.base.created_order)
                .map(|node| node.base.parent_turn_ids.clone())
                .unwrap_or_else(|| {
                    graph
                        .branches
                        .get(&branch_id)
                        .map(|branch| branch.head_turn_ids.clone())
                        .unwrap_or_default()
                })
                .into_iter()
                .filter(|id| !scoped_ids.contains(id))
                .collect::<Vec<_>>();

            for node_id in scoped_ids {
                graph.nodes.remove(&node_id);
            }

            // Turn ids are positional (`{agent}-{source line}`), so a rewritten or
            // rotated transcript (a codex rewind that reuses line indexes, a rebind
            // onto a replayed rollout) can reuse an id for different content at a
            // different position. Keeping an id-matched node's created_order is only
            // sound while the kept orders, read in list order, stay strictly
            // increasing and no unmatched turn precedes a matched one — a fresh
            // allocation always exceeds every existing order, so a kept order after
            // it would sort the branch out of transcript order (continued turns
            // rendering above the last message). On any conflict, reassign the whole
            // list in order instead of inheriting.
            let mut kept_orders_consistent = true;
            let mut last_kept_order: Option<u64> = None;
            let mut needs_fresh_order = false;
            for turn in turns {
                match scoped_nodes.get(&turn.id) {
                    Some(existing) => {
                        let order = existing.base.created_order;
                        if needs_fresh_order
                            || last_kept_order.is_some_and(|previous| previous >= order)
                        {
                            kept_orders_consistent = false;
                            break;
                        }
                        last_kept_order = Some(order);
                    }
                    None => needs_fresh_order = true,
                }
            }

            let mut previous_turn_id: Option<String> = None;
            for turn in turns {
                let parent_turn_ids = previous_turn_id
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .into_iter()
                    .chain(if previous_turn_id.is_none() {
                        base_parent_turn_ids.clone()
                    } else {
                        Vec::new()
                    })
                    .collect::<Vec<_>>();
                let mut node = turn_node_from_turn(agent, turn, parent_turn_ids, 0);
                match scoped_nodes.get(&turn.id) {
                    Some(existing) if kept_orders_consistent => {
                        node.base.created_at = existing.base.created_at;
                        node.base.created_order = existing.base.created_order;
                    }
                    Some(existing) => {
                        node.base.created_at = existing.base.created_at;
                        node.base.created_order = allocate_created_order(graph);
                    }
                    None => {
                        node.base.created_order = allocate_created_order(graph);
                    }
                }
                graph.nodes.insert(turn.id.clone(), ThreadNode::Turn(node));
                previous_turn_id = Some(turn.id.clone());
            }

            if let Some(branch) = graph.branches.get_mut(&branch_id) {
                branch.head_turn_ids = previous_turn_id
                    .into_iter()
                    .collect::<Vec<_>>()
                    .into_iter()
                    .chain(base_parent_turn_ids)
                    .filter(|id| graph.nodes.contains_key(id))
                    .collect();
            }
            recompute_root_turn_ids(graph);
        })
        .map_err(|err| format!("thread {thread_id}: {err}"))
    }

    fn with_agent_graph<F>(&self, agent: &AgentInfo, mutate: F) -> Result<ThreadGraph, String>
    where
        F: FnOnce(&mut ThreadGraph),
    {
        self.with_agent_graph_result(agent, |graph| {
            mutate(graph);
            Ok(())
        })
    }

    fn with_agent_graph_result<F>(
        &self,
        agent: &AgentInfo,
        mutate: F,
    ) -> Result<ThreadGraph, String>
    where
        F: FnOnce(&mut ThreadGraph) -> Result<(), String>,
    {
        let thread_id = agent_thread_id(agent);
        self.with_existing_or_else_result(
            &thread_id,
            || ThreadGraph::empty_for_agent(agent),
            mutate,
        )
    }

    fn with_existing_or_else_result<F, G>(
        &self,
        thread_id: &str,
        default_graph: G,
        mutate: F,
    ) -> Result<ThreadGraph, String>
    where
        F: FnOnce(&mut ThreadGraph) -> Result<(), String>,
        G: FnOnce() -> ThreadGraph,
    {
        let lock = thread_lock(thread_id)?;
        let _guard = lock.acquire()?;
        let storage_root = self.storage_root_string();
        let mut graph = read_snapshot(&storage_root, thread_id)?.unwrap_or_else(default_graph);
        mutate(&mut graph)?;
        if graph_cache_enabled() {
            // Mutations are memory-first: update the cache (the read authority)
            // and let the debounced flusher batch the disk write. Tests keep the
            // synchronous write below so snapshot files can be asserted directly.
            cache_dirty_graph(&storage_root, thread_id, graph.clone());
            schedule_graph_flush();
        } else {
            write_snapshot_to_disk(&storage_root, &graph)?;
        }
        Ok(graph)
    }

    fn storage_root_string(&self) -> String {
        self.storage_root.display().to_string()
    }
}

// The caller holds the per-thread lock. Construct potentially large payloads
// before taking the global cache lock. Flush snapshots own their prior revision.
fn extend_cached_branch(root: &str, thread_id: &str, agent: &AgentInfo, turn: &Turn) -> bool {
    let mut node = turn_node_from_turn(agent, turn, Vec::new(), 0);
    let key = (root.to_owned(), thread_id.to_owned());
    let mut cache = GRAPH_CACHE.lock().unwrap_or_else(|err| err.into_inner());
    let Some(entry) = cache.get_mut(&key) else {
        return false;
    };
    let graph = &mut entry.graph;
    if !entry.can_extend
        || graph.nodes.contains_key(&turn.id)
        || graph.next_created_order == u64::MAX
    {
        return false;
    }
    let Some(branch) = graph.branches.get_mut(&node.base.branch_id) else {
        return false;
    };
    if branch.head_turn_ids.is_empty()
        || !branch
            .head_turn_ids
            .iter()
            .all(|id| graph.nodes.contains_key(id))
    {
        return false;
    }
    node.base.parent_turn_ids = std::mem::replace(&mut branch.head_turn_ids, vec![turn.id.clone()]);
    node.base.created_order = graph.next_created_order;
    graph.next_created_order += 1;
    graph.nodes.insert(turn.id.clone(), ThreadNode::Turn(node));
    entry.dirty = true;
    entry.flushing = false;
    if entry.appends.len() == MAX_GRAPH_APPENDS {
        entry.appends.pop_front();
    }
    entry.appends.push_back((entry.revision, turn.id.clone()));
    entry.revision = GRAPH_CACHE_REVISION.fetch_add(1, Ordering::Relaxed);
    entry.serialized_bytes = 0;
    entry.last_accessed_at = Instant::now();
    entry.last_access_sequence = GRAPH_CACHE_ACCESS_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    true
}

fn append_to_graph(graph: &mut ThreadGraph, agent: &AgentInfo, turn: &Turn) {
    ensure_next_created_order(graph);
    let branch_id = agent_branch_id(agent);
    ensure_branch(graph, agent, &branch_id);
    if let Some(existing) = graph.nodes.get(&turn.id) {
        let mut node = turn_node_from_turn(agent, turn, Vec::new(), 0);
        if let ThreadNode::Turn(existing) = existing {
            node.base.parent_turn_ids = existing.base.parent_turn_ids.clone();
            node.base.created_at = existing.base.created_at;
            node.base.created_order = existing.base.created_order;
        }
        // An appended turn is the branch's newest. A same-id re-delivery of
        // the branch tail keeps its slot, but a positional id collision with
        // a mid-branch node (a rotated/rewritten transcript's numbering
        // overlapping a longer past one) must not inherit that slot — every
        // later turn would render above this one. Re-tail it instead.
        let lands_mid_branch = branch_max_turn_order(graph, &branch_id)
            .is_some_and(|max_order| node.base.created_order < max_order);
        if lands_mid_branch {
            // Splice the old slot out of the parent chain before reusing
            // its ID. Otherwise B → C followed by a new B creates B ↔ C.
            let old_parents = &node.base.parent_turn_ids;
            for child in graph.nodes.values_mut() {
                let base = match child {
                    ThreadNode::Turn(n) => &mut n.base,
                    ThreadNode::Handoff(n) => &mut n.base,
                    ThreadNode::BranchStart(n) => &mut n.base,
                };
                if !base.parent_turn_ids.contains(&turn.id) {
                    continue;
                }
                base.parent_turn_ids.retain(|id| *id != turn.id);
                for parent in old_parents {
                    if parent != &turn.id
                        && parent != &base.id
                        && !base.parent_turn_ids.contains(parent)
                    {
                        base.parent_turn_ids.push(parent.clone());
                    }
                }
            }
            node.base.parent_turn_ids = graph
                .branches
                .get(&branch_id)
                .map(|branch| branch.head_turn_ids.clone())
                .unwrap_or_default()
                .into_iter()
                .filter(|head_id| head_id != &turn.id)
                .collect();
            node.base.created_order = allocate_created_order(graph);
            graph.nodes.insert(turn.id.clone(), ThreadNode::Turn(node));
            if let Some(branch) = graph.branches.get_mut(&branch_id) {
                branch.head_turn_ids = vec![turn.id.clone()];
            }
            recompute_root_turn_ids(graph);
            return;
        }
        graph.nodes.insert(turn.id.clone(), ThreadNode::Turn(node));
        recompute_root_turn_ids(graph);
        return;
    }

    let parent_turn_ids = graph
        .branches
        .get(&branch_id)
        .map(|branch| branch.head_turn_ids.clone())
        .unwrap_or_default();
    let created_order = allocate_created_order(graph);
    graph.nodes.insert(
        turn.id.clone(),
        ThreadNode::Turn(turn_node_from_turn(
            agent,
            turn,
            parent_turn_ids,
            created_order,
        )),
    );
    if let Some(branch) = graph.branches.get_mut(&branch_id) {
        branch.head_turn_ids = vec![turn.id.clone()];
    }
    recompute_root_turn_ids(graph);
}

fn ensure_branch(graph: &mut ThreadGraph, agent: &AgentInfo, branch_id: &str) {
    if graph.branches.contains_key(branch_id) {
        return;
    }
    graph.branches.insert(
        branch_id.to_string(),
        ThreadBranch {
            id: branch_id.to_string(),
            thread_id: graph.thread_id.clone(),
            parent_branch_id: None,
            base_turn_id: None,
            created_from_turn_id: None,
            head_turn_ids: Vec::new(),
            label: None,
            created_by_agent_id: Some(agent.id.clone()),
            created_by_actor_id: Some(agent.id.clone()),
            created_at: agent_created_at(agent),
            status: ThreadBranchStatus::Active,
        },
    );
    if graph.focused_branch_id.trim().is_empty() {
        graph.focused_branch_id = branch_id.to_string();
    }
}

fn turn_node_from_turn(
    agent: &AgentInfo,
    turn: &Turn,
    parent_turn_ids: Vec<String>,
    created_order: u64,
) -> TurnNode {
    TurnNode {
        base: BaseThreadNode {
            id: turn.id.clone(),
            thread_id: agent_thread_id(agent),
            branch_id: agent_branch_id(agent),
            parent_turn_ids,
            participant: participant_for_turn(agent, turn),
            created_at: agent_created_at(agent),
            created_order,
            status: turn.status,
            status_reason: turn.status_reason,
            context_status: turn.context_status,
        },
        turn: ThreadTurnContent {
            role: turn.role.clone(),
            blocks: turn.blocks.clone(),
            source_index: Some(turn.source_index),
            timestamp: turn.timestamp,
        },
        native: Some(NativeTurnRef {
            adapter: agent.adapter.clone(),
            agent_id: agent.id.clone(),
            session_id: turn.session_id.clone().or_else(|| agent.session_id.clone()),
            transcript_path: agent.transcript_path.clone(),
            native_id: turn.native_id.clone(),
            parent_native_id: turn.parent_native_id.clone(),
            native_message_id: turn.native_message_id.clone(),
            source_index: turn.source_index,
        }),
    }
}

fn focused_branch_turn_nodes<'a>(graph: &'a ThreadGraph, branch_id: &str) -> Vec<&'a TurnNode> {
    let mut selection = HashMap::<String, Option<u64>>::new();
    let mut current_branch_id = Some(branch_id.to_string());
    let mut max_created_order = None;
    let mut visited = HashSet::new();
    while let Some(current) = current_branch_id {
        if !visited.insert(current.clone()) {
            break;
        }
        selection.insert(current.clone(), max_created_order);
        let Some(branch) = graph.branches.get(&current) else {
            break;
        };
        let base_turn_id = branch
            .base_turn_id
            .as_ref()
            .or(branch.created_from_turn_id.as_ref());
        max_created_order = base_turn_id
            .and_then(|turn_id| graph.nodes.get(turn_id))
            .map(node_created_order);
        current_branch_id = branch.parent_branch_id.clone();
    }

    let mut nodes = graph
        .nodes
        .values()
        .filter_map(|node| match node {
            ThreadNode::Turn(turn) => {
                let max_order = selection.get(&turn.base.branch_id)?;
                if max_order.is_none_or(|order| turn.base.created_order <= order) {
                    Some(turn)
                } else {
                    None
                }
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    nodes.sort_by(|left, right| {
        left.base
            .created_order
            .cmp(&right.base.created_order)
            .then(left.base.id.cmp(&right.base.id))
    });
    nodes
}

/// Captures the visible source prefix for an immutable fork-history snapshot.
/// Anchored forks branch immediately before the selected message; head forks
/// inherit the source branch through its current tail.
pub fn conversation_history_turns(
    graph: &ThreadGraph,
    agent: &AgentInfo,
    anchor_native_id: Option<&str>,
    anchor_source_index: Option<usize>,
) -> Vec<ConversationHistoryTurn> {
    let branch_id = focused_branch_id_for_agent(graph, agent);
    let turns = focused_branch_turn_nodes(graph, &branch_id);
    let through_position = match anchor_source_index {
        None => turns.len().checked_sub(1),
        Some(source_index) => {
            let anchor_position = anchor_native_id
                .and_then(|native_id| {
                    turns.iter().position(|turn| {
                        turn.native
                            .as_ref()
                            .and_then(|native| native.native_id.as_deref())
                            == Some(native_id)
                    })
                })
                .or_else(|| {
                    turns.iter().position(|turn| {
                        turn.native.as_ref().map(|native| native.source_index) == Some(source_index)
                    })
                });
            anchor_position
                .and_then(|position| position.checked_sub(1))
                .or_else(|| {
                    // A live transcript append can be ahead of the debounced
                    // graph snapshot. The nearest earlier native record remains
                    // the correct cutoff even if the selected record is absent.
                    turns.iter().rposition(|turn| {
                        turn.native
                            .as_ref()
                            .is_some_and(|native| native.source_index < source_index)
                    })
                })
        }
    };
    through_position
        .map(|position| &turns[..=position])
        .unwrap_or_default()
        .iter()
        .map(|turn| ConversationHistoryTurn {
            id: turn.base.id.clone(),
            agent_id: turn
                .native
                .as_ref()
                .map(|native| native.agent_id.clone())
                .or_else(|| turn.base.participant.agent_id.clone())
                .unwrap_or_else(|| agent.id.clone()),
            session_id: turn
                .native
                .as_ref()
                .and_then(|native| native.session_id.clone()),
            role: turn.turn.role.clone(),
            blocks: turn.turn.blocks.clone(),
            source_index: turn
                .turn
                .source_index
                .or_else(|| turn.native.as_ref().map(|native| native.source_index))
                .unwrap_or_default(),
            timestamp: turn.turn.timestamp,
            participant: turn.base.participant.clone(),
            status: turn.base.status,
            status_reason: turn.base.status_reason,
            context_status: turn.base.context_status,
            native_id: turn
                .native
                .as_ref()
                .and_then(|native| native.native_id.clone()),
            parent_native_id: turn
                .native
                .as_ref()
                .and_then(|native| native.parent_native_id.clone()),
            native_message_id: turn
                .native
                .as_ref()
                .and_then(|native| native.native_message_id.clone()),
        })
        .collect()
}

fn participant_for_turn(agent: &AgentInfo, turn: &Turn) -> ThreadParticipant {
    if turn.role == "user" {
        ThreadParticipant {
            kind: ThreadParticipantKind::User,
            actor_id: "local-user".to_string(),
            adapter: None,
            agent_id: None,
            label: Some("You".to_string()),
        }
    } else {
        ThreadParticipant {
            kind: ThreadParticipantKind::Assistant,
            actor_id: agent.id.clone(),
            adapter: Some(agent.adapter.clone()),
            agent_id: Some(agent.id.clone()),
            label: Some(adapter_label(&agent.adapter).to_string()),
        }
    }
}

fn adapter_label(adapter: &str) -> &str {
    match adapter {
        "claude" => "Claude",
        "codex" => "Codex",
        "opencode" => "OpenCode",
        "grok" => "Grok",
        "muse" => "Muse",
        "cursor" => "Cursor",
        "devin" => "Devin",
        "antigravity" => "Antigravity",
        "fx" => "fx",
        _ => "Agent",
    }
}

fn agent_created_at(agent: &AgentInfo) -> u64 {
    agent.created_at.min(u64::MAX as u128) as u64
}

fn ensure_next_created_order(graph: &mut ThreadGraph) {
    let next = graph
        .nodes
        .values()
        .map(node_created_order)
        .max()
        .map(|order| order.saturating_add(1))
        .unwrap_or(0);
    if graph.next_created_order < next {
        graph.next_created_order = next;
    }
}

// Mutation entry points repair legacy order counters once before the loop.
fn allocate_created_order(graph: &mut ThreadGraph) -> u64 {
    let order = graph.next_created_order;
    graph.next_created_order = graph.next_created_order.saturating_add(1);
    order
}

fn recompute_root_turn_ids(graph: &mut ThreadGraph) {
    let mut roots = graph
        .nodes
        .iter()
        .filter_map(|(node_id, node)| {
            let base = node_base(node);
            if base
                .parent_turn_ids
                .iter()
                .any(|parent_id| graph.nodes.contains_key(parent_id))
            {
                None
            } else {
                Some((base.created_order, node_id.clone()))
            }
        })
        .collect::<Vec<_>>();
    roots.sort_by_key(|(order, node_id)| (*order, node_id.clone()));
    graph.root_turn_ids = roots.into_iter().map(|(_, node_id)| node_id).collect();
}

fn node_base(node: &ThreadNode) -> &BaseThreadNode {
    match node {
        ThreadNode::Turn(node) => &node.base,
        ThreadNode::Handoff(node) => &node.base,
        ThreadNode::BranchStart(node) => &node.base,
    }
}

fn node_created_order(node: &ThreadNode) -> u64 {
    node_base(node).created_order
}

/// Highest created_order among a branch's turn nodes — the branch tail's slot.
fn branch_max_turn_order(graph: &ThreadGraph, branch_id: &str) -> Option<u64> {
    graph
        .nodes
        .values()
        .filter_map(|node| match node {
            ThreadNode::Turn(turn_node) if turn_node.base.branch_id == branch_id => {
                Some(turn_node.base.created_order)
            }
            _ => None,
        })
        .max()
}

struct ThreadLockLease {
    thread_id: String,
    lock: Arc<Mutex<()>>,
}

impl ThreadLockLease {
    fn acquire(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.lock
            .lock()
            .map_err(|_| format!("thread graph lock poisoned for {}", self.thread_id))
    }
}

impl Drop for ThreadLockLease {
    fn drop(&mut self) {
        let mut locks = THREAD_LOCKS.lock().unwrap_or_else(|err| err.into_inner());
        let is_last_lease = locks.get(&self.thread_id).is_some_and(|registered| {
            Arc::ptr_eq(registered, &self.lock) && Arc::strong_count(registered) == 2
        });
        if is_last_lease {
            locks.remove(&self.thread_id);
        }
    }
}

fn thread_lock(thread_id: &str) -> Result<ThreadLockLease, String> {
    let mut locks = THREAD_LOCKS
        .lock()
        .map_err(|_| "thread graph lock map poisoned".to_string())?;
    let lock = locks
        .entry(thread_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone();
    Ok(ThreadLockLease {
        thread_id: thread_id.to_string(),
        lock,
    })
}

fn atomic_write_owner_only(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("thread graph path {} has no parent", path.display()))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp = parent.join(format!(
        ".{}.{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("thread"),
        pid,
        seq
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|err| format!("failed to create {}: {err}", tmp.display()))?;
    let result = (|| {
        file.write_all(bytes)
            .map_err(|err| format!("failed to write {}: {err}", tmp.display()))?;
        file.write_all(b"\n")
            .map_err(|err| format!("failed to write {}: {err}", tmp.display()))?;
        file.sync_all()
            .map_err(|err| format!("failed to sync {}: {err}", tmp.display()))?;
        drop(file);
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("failed to set permissions on {}: {err}", tmp.display()))?;
        fs::rename(&tmp, path)
            .map_err(|err| format!("failed to replace {}: {err}", path.display()))?;
        let _ = OpenOptions::new()
            .read(true)
            .open(parent)
            .and_then(|dir| dir.sync_all());
        Ok(())
    })();
    if result.is_err() {
        // Retrying a persistent write or rename failure must not accumulate
        // partial or full snapshots in the storage directory.
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::TurnBlock;
    use crate::workspace::AgentStatus;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn sample_agent(worktree_dir: String) -> AgentInfo {
        sample_agent_with("agent-1", "codex", "thread-1", "branch-1", worktree_dir)
    }

    fn sample_agent_with(
        id: &str,
        adapter: &str,
        thread_id: &str,
        branch_id: &str,
        worktree_dir: String,
    ) -> AgentInfo {
        AgentInfo {
            id: id.to_string(),
            group_id: "group-1".to_string(),
            adapter: adapter.to_string(),
            worktree_dir,
            branch: None,
            active_workspace: None,
            pane_id: None,
            orphaned_queue_pane_id: None,
            session_id: Some(format!("{id}-session")),
            transcript_path: Some(format!("/tmp/{id}-session.jsonl")),
            status: AgentStatus::Done,
            model: None,
            effort: None,
            approval_mode: None,
            parent_id: None,
            fork_point: None,
            root_session_id: None,
            thread_id: Some(thread_id.to_string()),
            branch_id: Some(branch_id.to_string()),
            native_leaf_id: None,
            paused: false,
            created_at: 123,
        }
    }

    fn sample_turn(agent_id: &str, id: &str, role: &str, source_index: usize) -> Turn {
        Turn {
            id: id.to_string(),
            agent_id: agent_id.to_string(),
            session_id: None,
            role: role.to_string(),
            blocks: vec![TurnBlock::Text {
                text: format!("{role} text"),
            }],
            source_index,
            timestamp: None,
            status: None,
            status_reason: None,
            context_status: None,
            native_id: Some(format!("native-{id}")),
            parent_native_id: None,
            message_cwd: None,
            native_message_id: None,
        }
    }

    fn temp_worktree(prefix: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or_default();
        let dir =
            std::env::temp_dir().join(format!("{prefix}-{}-{millis}-{seq}", std::process::id(),));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cached_entry(
        agent: &AgentInfo,
        dirty: bool,
        revision: u64,
        now: Instant,
        last_access_sequence: u64,
        serialized_bytes: usize,
    ) -> CachedGraph {
        CachedGraph {
            can_extend: false,
            appends: VecDeque::new(),
            graph: ThreadGraph::empty_for_agent(agent),
            dirty,
            flushing: false,
            revision,
            serialized_bytes,
            last_accessed_at: now,
            last_access_sequence,
        }
    }

    #[test]
    #[ignore = "manual pane benchmark, run alone with --ignored --nocapture"]
    fn bench_panes_graph() {
        TEST_GRAPH_CACHE_ENABLED.with(|enabled| enabled.set(true));
        for size in [200, 2000, 10000] {
            let root = temp_worktree("qmux-bench");
            let agent = sample_agent(root.display().to_string());
            let store = ThreadStore::new(root.clone());
            let turns: Vec<_> = (0..size)
                .map(|i| sample_turn(&agent.id, &format!("t{i}"), "assistant", i))
                .collect();
            let graph = store.replace_agent_branch_turns(&agent, &turns).unwrap();
            let start = Instant::now();
            let bytes = serde_json::to_vec(&graph).unwrap().len();
            let serialization = start.elapsed();
            let start = Instant::now();
            for i in size..size + 10 {
                let turn = sample_turn(&agent.id, &format!("t{i}"), "assistant", i);
                store.append_turn_node(&agent, &turn).unwrap();
            }
            eprintln!(
                "{size} nodes: serialize {bytes} bytes {serialization:?}, mean append {:?}",
                start.elapsed() / 10
            );
            flush_dirty_thread_graphs();
            fs::remove_dir_all(root).unwrap();
        }
        TEST_GRAPH_CACHE_ENABLED.with(|enabled| enabled.set(false));
    }

    #[test]
    fn conversation_history_captures_cutoff_and_persists_snapshot_reference() {
        let worktree = temp_worktree("qmux-thread-conversation-history");
        let parent = sample_agent(worktree.display().to_string());
        let parent_turns = vec![
            sample_turn("agent-1", "agent-1-0", "user", 0),
            sample_turn("agent-1", "agent-1-1", "assistant", 1),
            sample_turn("agent-1", "agent-1-2", "user", 2),
        ];
        let parent_graph = ThreadStore::new(worktree.clone())
            .replace_agent_branch_turns(&parent, &parent_turns)
            .unwrap();

        let head = conversation_history_turns(&parent_graph, &parent, None, None);
        assert_eq!(
            head.iter().map(|turn| turn.id.as_str()).collect::<Vec<_>>(),
            vec!["agent-1-0", "agent-1-1", "agent-1-2"]
        );

        let anchored =
            conversation_history_turns(&parent_graph, &parent, Some("native-agent-1-2"), Some(2));
        assert_eq!(
            anchored
                .iter()
                .map(|turn| turn.id.as_str())
                .collect::<Vec<_>>(),
            vec!["agent-1-0", "agent-1-1"]
        );

        let snapshot = ConversationHistorySnapshot {
            id: "history-123-1".to_string(),
            adapter: "codex".to_string(),
            turns: anchored,
            previous_snapshot_id: Some("history-122-1".to_string()),
        };
        write_conversation_history_snapshot(&worktree, &snapshot).unwrap();
        ThreadStore::new(worktree.clone())
            .replace_agent_branch_turns(
                &parent,
                &[sample_turn("agent-1", "replacement", "assistant", 9)],
            )
            .unwrap();
        let loaded = read_conversation_history_snapshot(&worktree, &snapshot.id)
            .unwrap()
            .expect("history snapshot exists");
        assert_eq!(loaded.id, snapshot.id);
        assert_eq!(loaded.turns.len(), 2);
        assert_eq!(loaded.previous_snapshot_id, snapshot.previous_snapshot_id);

        let mismatched_snapshot = ConversationHistorySnapshot {
            id: "history-other".to_string(),
            adapter: "codex".to_string(),
            turns: Vec::new(),
            previous_snapshot_id: None,
        };
        let mismatched_path = conversation_history_snapshot_path(
            worktree.to_string_lossy().as_ref(),
            "history-mismatched",
        )
        .unwrap();
        atomic_write_owner_only(
            &mismatched_path,
            &serde_json::to_vec(&mismatched_snapshot).unwrap(),
        )
        .unwrap();
        let mismatch =
            read_conversation_history_snapshot(&worktree, "history-mismatched").unwrap_err();
        assert!(mismatch.contains("contains snapshot id history-other"));

        let child = sample_agent_with(
            "agent-2",
            "codex",
            "thread-2",
            "branch-2",
            worktree.display().to_string(),
        );
        let history = ConversationHistoryRef {
            snapshot_id: snapshot.id,
        };
        ThreadStore::new(worktree.clone())
            .set_conversation_history(&child, history.clone())
            .unwrap();
        let child_graph = read_snapshot(&child.worktree_dir, "thread-2")
            .unwrap()
            .expect("child graph exists");
        assert_eq!(child_graph.conversation_history, Some(history));

        fs::remove_dir_all(worktree).unwrap();
    }

    // Only this test's mutations opt into the real global cache. Existing
    // synchronous tests and mutations on other test threads keep their policy.
    static PRODUCTION_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

    struct ProductionCacheTest {
        _guard: MutexGuard<'static, ()>,
        root: PathBuf,
        agent: AgentInfo,
    }

    impl ProductionCacheTest {
        fn new(name: &str) -> Self {
            let guard = PRODUCTION_CACHE_TEST_LOCK
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            TEST_GRAPH_CACHE_ENABLED.with(|enabled| assert!(!enabled.replace(true)));
            let root = temp_worktree(name);
            let thread_id = root.file_name().unwrap().to_str().unwrap();
            let agent = sample_agent_with(
                "cache-agent",
                "codex",
                thread_id,
                "cache-branch",
                root.display().to_string(),
            );
            Self {
                _guard: guard,
                root,
                agent,
            }
        }

        fn key(&self) -> (String, String) {
            (
                self.root.display().to_string(),
                agent_thread_id(&self.agent),
            )
        }

        fn path(&self) -> PathBuf {
            let (root, id) = self.key();
            snapshot_path(&root, &id)
        }

        fn store(&self) -> ThreadStore {
            ThreadStore::new(&self.root)
        }

        fn append(&self, id: &str) {
            self.store()
                .append_turn_node(&self.agent, &sample_turn(&self.agent.id, id, "user", 0))
                .unwrap();
        }

        fn completions(&self) -> usize {
            *TEST_GRAPH_FLUSH_COMPLETIONS
                .lock()
                .unwrap()
                .get(&self.key())
                .unwrap_or(&0)
        }

        fn wait_for(&self, description: &str, predicate: impl Fn() -> bool) {
            let deadline = Instant::now() + GRAPH_CACHE_CLEANUP_INTERVAL + Duration::from_secs(3);
            while !predicate() {
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for {description}"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        fn block_writes(&self) {
            fs::create_dir_all(self.path()).unwrap();
        }

        fn restore_writes(&self) {
            fs::remove_dir(self.path()).unwrap();
        }

        fn disk_has(&self, id: &str) -> bool {
            let (root, thread_id) = self.key();
            read_snapshot_from_disk(&root, &thread_id)
                .ok()
                .flatten()
                .is_some_and(|(graph, _)| graph.nodes.contains_key(id))
        }
    }

    impl Drop for ProductionCacheTest {
        fn drop(&mut self) {
            TEST_GRAPH_CACHE_ENABLED.with(|enabled| enabled.set(false));
            let _flush_guard = GRAPH_FLUSH_LOCK
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            GRAPH_CACHE.lock().unwrap().remove(&self.key());
            TEST_GRAPH_FLUSH_COMPLETIONS
                .lock()
                .unwrap()
                .remove(&self.key());
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn production_cache_retries_failed_write_without_another_mutation() {
        let test = ProductionCacheTest::new("qmux-idle-retry");
        // Seed a clean cached graph first. A directory at the JSON destination
        // then makes the real atomic rename fail, independent of user privileges.
        test.append("old");
        flush_dirty_thread_graphs();
        fs::remove_file(test.path()).unwrap();
        test.block_writes();
        let before = test.completions();
        test.append("new");
        test.wait_for("first failed background write", || {
            test.completions() > before
        });
        let cached = test
            .store()
            .read_thread(&agent_thread_id(&test.agent))
            .unwrap()
            .unwrap();
        assert!(cached.nodes.contains_key("new"));
        test.restore_writes();
        test.wait_for("durable idle retry after storage recovery", || {
            test.disk_has("new")
        });
        let disk = read_snapshot_from_disk(&test.key().0, &test.key().1)
            .unwrap()
            .unwrap()
            .0;
        assert!(disk.nodes.contains_key("old"));
    }

    #[test]
    fn production_cache_repeated_failures_wait_between_idle_attempts() {
        let test = ProductionCacheTest::new("qmux-repeated-retry");
        test.append("latest");
        flush_dirty_thread_graphs();
        fs::remove_file(test.path()).unwrap();
        test.block_writes();
        let before = test.completions();
        test.append("new");
        test.wait_for("first failed background write", || {
            test.completions() > before
        });
        // Other tests may finalize AppState and explicitly flush every graph.
        // Those legitimate immediate writes are not maintenance retries. Observe
        // two actual idle wakes to verify the background worker does not spin.
        let idle_before = TEST_GRAPH_IDLE_FLUSH_TIMES.lock().unwrap().len();
        test.wait_for("first idle retry while storage still fails", || {
            TEST_GRAPH_IDLE_FLUSH_TIMES.lock().unwrap().len() > idle_before
        });
        test.wait_for("second idle retry while storage still fails", || {
            TEST_GRAPH_IDLE_FLUSH_TIMES.lock().unwrap().len() > idle_before + 1
        });
        let times = TEST_GRAPH_IDLE_FLUSH_TIMES.lock().unwrap();
        assert!(
            times[idle_before + 1].duration_since(times[idle_before])
                >= GRAPH_CACHE_CLEANUP_INTERVAL
        );
        drop(times);
        assert!(test.completions() > before + 1);
        let cached = test.store().read_thread(&test.key().1).unwrap().unwrap();
        assert!(cached.nodes.contains_key("new"));
        test.restore_writes();
        test.wait_for("successful retry after repeated failures", || {
            test.disk_has("new")
        });
    }

    #[test]
    fn production_cache_retries_latest_revision_and_explicit_failure() {
        let test = ProductionCacheTest::new("qmux-latest-retry");
        test.append("first");
        flush_dirty_thread_graphs();
        fs::remove_file(test.path()).unwrap();
        test.block_writes();
        let before = test.completions();
        test.append("second");
        test.wait_for("failed older revision", || test.completions() > before);
        let before_newer = test.completions();
        test.append("latest");
        test.wait_for("failed newer revision", || {
            test.completions() > before_newer
        });
        assert!(flush_dirty_thread_graph(&test.key().0, &test.key().1).is_err());
        test.restore_writes();
        test.wait_for("latest revision after idle recovery", || {
            test.disk_has("latest")
        });
        assert!(test.disk_has("first"));
        assert!(test.disk_has("second"));
        let _flush_guard = GRAPH_FLUSH_LOCK.lock().unwrap();
        let cache = GRAPH_CACHE.lock().unwrap();
        let entry = cache.get(&test.key()).unwrap();
        assert!(!entry.dirty && !entry.flushing);
    }

    #[test]
    fn production_cache_final_flush_commits_recovered_storage_immediately() {
        let test = ProductionCacheTest::new("qmux-final-retry");
        test.append("saved-at-exit");
        flush_dirty_thread_graphs();
        fs::remove_file(test.path()).unwrap();
        test.block_writes();
        let before = test.completions();
        test.append("last");
        test.wait_for("failed background write", || test.completions() > before);
        test.restore_writes();
        // Same synchronous entry point used by AppState's final exit flush.
        flush_dirty_thread_graphs();
        assert!(test.disk_has("last"));
    }

    #[test]
    fn production_cache_removal_fences_flushes_and_cancels_idle_retry() {
        let test = ProductionCacheTest::new("qmux-remove-retry");
        test.append("removed");
        flush_dirty_thread_graphs();
        fs::remove_file(test.path()).unwrap();
        test.block_writes();
        let before = test.completions();
        test.append("dirty");
        test.wait_for("failed background write", || test.completions() > before);
        test.restore_writes();
        let record = thread_record_for_agent(&test.agent, "cache-branch", &test.root);
        let flush_guard = GRAPH_FLUSH_LOCK.lock().unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let remove = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = remove_thread_snapshot(&record);
            done_tx.send(result).unwrap();
        });
        started_rx.recv().unwrap();
        assert!(done_rx.recv_timeout(Duration::from_millis(100)).is_err());
        // Finish a real write while retaining the flush lock, as the flusher
        // does. Deletion must wait and then remove this completed snapshot.
        let graph = test.store().read_thread(&test.key().1).unwrap().unwrap();
        write_snapshot_to_disk(&test.key().0, &graph).unwrap();
        drop(flush_guard);
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
        remove.join().unwrap();
        assert!(!test.path().exists());
        assert!(!GRAPH_CACHE.lock().unwrap().contains_key(&test.key()));
        std::thread::sleep(GRAPH_CACHE_CLEANUP_INTERVAL + GRAPH_FLUSH_DEBOUNCE);
        assert!(
            !test.path().exists(),
            "the queued retry recreated a removed graph"
        );
    }

    #[test]
    fn graph_flusher_spawn_failure_falls_back_and_releases_ownership() {
        let test = ProductionCacheTest::new("qmux-flusher-spawn");
        let graph = ThreadGraph::empty_for_agent(&test.agent);
        cache_dirty_graph(&test.key().0, &test.key().1, graph);
        let spawned = AtomicBool::new(false);
        schedule_graph_flush_with(&spawned, || {
            Err(std::io::Error::other("injected spawn failure"))
        });
        assert!(!spawned.load(Ordering::SeqCst));
        assert!(
            test.path().is_file(),
            "synchronous fallback did not save the graph"
        );
        let called = std::cell::Cell::new(false);
        schedule_graph_flush_with(&spawned, || {
            called.set(true);
            Ok(())
        });
        assert!(called.get());
        assert!(spawned.load(Ordering::SeqCst));
        schedule_graph_flush_with(&spawned, || panic!("duplicate worker"));
    }

    #[test]
    fn failed_atomic_graph_writes_do_not_accumulate_temporary_files() {
        let root = temp_worktree("qmux-graph-retry-tempfiles");
        let agent = sample_agent(root.display().to_string());
        let graph = ThreadGraph::empty_for_agent(&agent);
        let path = snapshot_path(&root.display().to_string(), &graph.thread_id);
        fs::create_dir_all(&path).unwrap();
        for _ in 0..3 {
            assert!(write_snapshot_to_disk(&root.display().to_string(), &graph).is_err());
        }
        let entries = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(
            entries.len(),
            1,
            "failed retries leaked temporary snapshots"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn graph_updates_are_revision_scoped_and_bounded() {
        let test = ProductionCacheTest::new("qmux-graph-updates");
        test.append("one");
        let read = |since| {
            test.store()
                .read_update(&test.key().1, since)
                .unwrap()
                .unwrap()
        };
        let GraphUpdate::Snapshot {
            revision: Some(first),
            ..
        } = read(None)
        else {
            panic!()
        };
        assert!(matches!(read(Some(first)), GraphUpdate::Unchanged));
        test.append("two");
        test.append("three");
        let GraphUpdate::Append { revision, nodes } = read(Some(first)) else {
            panic!()
        };
        assert_eq!(
            nodes
                .iter()
                .map(|n| node_base(n).id.as_str())
                .collect::<Vec<_>>(),
            ["two", "three"]
        );
        test.append("two");
        assert!(matches!(read(Some(revision)), GraphUpdate::Snapshot { .. }));
        let GraphUpdate::Snapshot {
            revision: Some(base),
            ..
        } = read(None)
        else {
            panic!()
        };
        for i in 0..=MAX_GRAPH_APPENDS {
            test.append(&format!("tail-{i}"));
        }
        assert!(matches!(read(Some(base)), GraphUpdate::Snapshot { .. }));
    }

    #[test]
    fn cached_append_matches_full_mutation_across_reused_ids_and_flushes() {
        let test = ProductionCacheTest::new("qmux-cached-append");
        let mut reference = ThreadGraph::empty_for_agent(&test.agent);
        for id in ["one", "two", "three", "two", "four", "five"] {
            let turn = sample_turn(&test.agent.id, id, "user", 0);
            append_to_graph(&mut reference, &test.agent, &turn);
            test.append(id);
            let actual = test.store().read_thread(&test.key().1).unwrap().unwrap();
            assert_eq!(
                serde_json::to_value(actual).unwrap(),
                serde_json::to_value(&reference).unwrap()
            );
            if id == "three" {
                flush_dirty_thread_graph(&test.key().0, &test.key().1).unwrap();
            }
        }
    }

    #[test]
    fn successful_flush_keeps_matching_clean_graph_warm() {
        let agent = sample_agent("/tmp/qmux-thread-graph-cache".to_string());
        let key = ("root".to_string(), "thread-1".to_string());
        let now = Instant::now();
        let mut cache = HashMap::from([(key.clone(), cached_entry(&agent, true, 7, now, 1, 0))]);

        let pending = take_dirty_graphs(&mut cache);
        assert_eq!(pending.len(), 1);
        assert!(!cache.get(&key).unwrap().dirty);
        assert!(cache.get(&key).unwrap().flushing);

        let evicted = complete_graph_flush(
            &mut cache,
            &key,
            pending[0].revision,
            true,
            4096,
            now,
            Duration::from_secs(30),
            8192,
        );
        assert!(evicted.is_empty());
        let retained = cache.get(&key).expect("a freshly flushed graph stays warm");
        assert!(!retained.dirty);
        assert!(!retained.flushing);
        assert_eq!(retained.serialized_bytes, 4096);
    }

    #[test]
    fn stale_flush_completion_preserves_newer_dirty_graph() {
        let agent = sample_agent("/tmp/qmux-thread-graph-cache-race".to_string());
        let key = ("root".to_string(), "thread-1".to_string());
        let now = Instant::now();
        let mut cache = HashMap::from([(key.clone(), cached_entry(&agent, true, 11, now, 1, 0))]);
        let pending = take_dirty_graphs(&mut cache);
        cache.insert(key.clone(), cached_entry(&agent, true, 12, now, 2, 0));

        let evicted = complete_graph_flush(
            &mut cache,
            &key,
            pending[0].revision,
            true,
            4096,
            now,
            Duration::from_secs(30),
            8192,
        );

        assert!(evicted.is_empty());
        let retained = cache.get(&key).expect("newer graph remains cached");
        assert!(retained.dirty);
        assert_eq!(retained.revision, 12);
    }

    #[test]
    fn failed_flush_marks_matching_graph_dirty_for_retry() {
        let agent = sample_agent("/tmp/qmux-thread-graph-cache-retry".to_string());
        let key = ("root".to_string(), "thread-1".to_string());
        let now = Instant::now();
        let mut cache = HashMap::from([(key.clone(), cached_entry(&agent, true, 17, now, 1, 0))]);
        let pending = take_dirty_graphs(&mut cache);

        let evicted = complete_graph_flush(
            &mut cache,
            &key,
            pending[0].revision,
            false,
            0,
            now,
            Duration::from_secs(30),
            8192,
        );

        assert!(evicted.is_empty());
        assert!(cache.get(&key).unwrap().dirty);
        assert!(!cache.get(&key).unwrap().flushing);
    }

    #[test]
    fn clean_graph_cache_expires_idle_entries_and_evicts_lru_over_byte_cap() {
        let agent = sample_agent("/tmp/qmux-thread-graph-cache-bounds".to_string());
        let now = Instant::now();
        let expired_key = ("root".to_string(), "expired".to_string());
        let oldest_key = ("root".to_string(), "oldest".to_string());
        let newest_key = ("root".to_string(), "newest".to_string());
        let dirty_key = ("root".to_string(), "dirty".to_string());
        let mut cache = HashMap::from([
            (
                expired_key.clone(),
                cached_entry(&agent, false, 1, now - Duration::from_secs(31), 1, 4),
            ),
            (
                oldest_key.clone(),
                cached_entry(&agent, false, 2, now, 2, 6),
            ),
            (
                newest_key.clone(),
                cached_entry(&agent, false, 3, now, 3, 6),
            ),
            (
                dirty_key.clone(),
                cached_entry(&agent, true, 4, now - Duration::from_secs(60), 0, 100),
            ),
        ]);

        let evicted = prune_clean_graphs(&mut cache, now, Duration::from_secs(30), 6);

        assert_eq!(evicted.len(), 2);
        assert!(!cache.contains_key(&expired_key));
        assert!(!cache.contains_key(&oldest_key));
        assert!(cache.contains_key(&newest_key));
        assert!(
            cache.contains_key(&dirty_key),
            "dirty graphs are never evicted"
        );
    }

    #[test]
    fn last_thread_lock_lease_removes_registry_entry() {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let thread_id = format!("thread-lock-cleanup-{seq}");
        let first = thread_lock(&thread_id).unwrap();
        let second = thread_lock(&thread_id).unwrap();
        assert!(Arc::ptr_eq(&first.lock, &second.lock));

        drop(first);
        assert!(
            THREAD_LOCKS
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .contains_key(&thread_id),
            "the registry must retain a lock while another lease exists"
        );

        drop(second);
        assert!(
            !THREAD_LOCKS
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .contains_key(&thread_id),
            "the registry should release the last unused lock"
        );
    }

    #[test]
    fn snapshot_round_trips_owner_only_graph() {
        let worktree = temp_worktree("qmux-thread-graph-roundtrip");
        let agent = sample_agent(worktree.display().to_string());
        let mut turn = sample_turn("agent-1", "turn-1", "user", 0);
        turn.context_status = Some(TurnContextStatus::RolledBack);
        let turns = vec![turn];
        let store = ThreadStore::new(worktree.clone());

        store.replace_agent_branch_turns(&agent, &turns).unwrap();

        let path = snapshot_path(&agent.worktree_dir, "thread-1");
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "snapshot must be owner-only");
        let dir_mode = fs::metadata(path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(dir_mode & 0o077, 0, "thread directory must be owner-only");

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        assert_eq!(graph.nodes.len(), 1);
        assert!(graph.nodes.contains_key("turn-1"));
        let Some(ThreadNode::Turn(turn)) = graph.nodes.get("turn-1") else {
            panic!("missing turn node");
        };
        assert_eq!(
            turn.base.context_status,
            Some(TurnContextStatus::RolledBack)
        );

        fs::remove_dir_all(worktree).unwrap();
    }

    #[test]
    fn duplicate_append_preserves_graph_position() {
        let worktree = temp_worktree("qmux-thread-graph-append");
        let agent = sample_agent(worktree.display().to_string());
        let first = sample_turn("agent-1", "turn-1", "user", 0);
        let second = sample_turn("agent-1", "turn-2", "assistant", 1);
        let store = ThreadStore::new(worktree.clone());
        store.append_turn_node(&agent, &first).unwrap();
        store.append_turn_node(&agent, &second).unwrap();

        let mut updated = second.clone();
        updated.blocks = vec![TurnBlock::Text {
            text: "updated text".to_string(),
        }];
        store.append_turn_node(&agent, &updated).unwrap();

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        let Some(ThreadNode::Turn(node)) = graph.nodes.get("turn-2") else {
            panic!("missing updated turn");
        };
        assert_eq!(node.base.parent_turn_ids, vec!["turn-1"]);
        assert_eq!(node.base.created_order, 1);
        assert_eq!(graph.next_created_order, 2);
        match node.turn.blocks.as_slice() {
            [TurnBlock::Text { text }] => assert_eq!(text, "updated text"),
            blocks => panic!("unexpected blocks: {blocks:?}"),
        }

        fs::remove_dir_all(worktree).unwrap();
    }

    fn branch_turn_ids_in_created_order(graph: &ThreadGraph) -> Vec<String> {
        let mut nodes = graph
            .nodes
            .values()
            .filter_map(|node| match node {
                ThreadNode::Turn(turn_node) => {
                    Some((turn_node.base.created_order, turn_node.base.id.clone()))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        nodes.sort();
        nodes.into_iter().map(|(_, id)| id).collect()
    }

    // A rebind onto a rotated/replayed rollout re-parses the transcript with
    // shifted line indexes, so some replacement ids collide with nodes that held
    // *different* content at other positions. Inheriting those nodes' created
    // orders while unmatched ids allocate fresh (max+1) orders interleaves old
    // and new orders — the branch then renders out of transcript order, with
    // continued turns appearing above the last message. The replace must fall
    // back to reassigning the whole list in order.
    #[test]
    fn replace_reassigns_orders_when_reused_ids_would_break_list_order() {
        let worktree = temp_worktree("qmux-thread-graph-reused-ids");
        let agent = sample_agent(worktree.display().to_string());
        let store = ThreadStore::new(worktree.clone());
        for (id, index) in [
            ("agent-1-3", 3),
            ("agent-1-4", 4),
            ("agent-1-6", 6),
            ("agent-1-7", 7),
        ] {
            store
                .append_turn_node(&agent, &sample_turn("agent-1", id, "user", index))
                .unwrap();
        }

        // The re-parsed file names its newest turn with a previously used id
        // ("agent-1-7") while earlier turns use previously unseen ids.
        let replacement = vec![
            sample_turn("agent-1", "agent-1-1", "user", 1),
            sample_turn("agent-1", "agent-1-2", "assistant", 2),
            sample_turn("agent-1", "agent-1-5", "user", 5),
            sample_turn("agent-1", "agent-1-7", "assistant", 7),
        ];
        store
            .replace_agent_branch_turns(&agent, &replacement)
            .unwrap();

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        assert_eq!(
            branch_turn_ids_in_created_order(&graph),
            vec!["agent-1-1", "agent-1-2", "agent-1-5", "agent-1-7"],
        );

        // Turns appended after the reassignment continue at the branch tail.
        store
            .append_turn_node(&agent, &sample_turn("agent-1", "agent-1-9", "user", 9))
            .unwrap();
        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        assert_eq!(
            branch_turn_ids_in_created_order(&graph),
            vec![
                "agent-1-1",
                "agent-1-2",
                "agent-1-5",
                "agent-1-7",
                "agent-1-9"
            ],
        );

        fs::remove_dir_all(worktree).unwrap();
    }

    // The hot path — a same-content window re-parse (every Claude typed prompt,
    // every codex abort/rollback marker) — must keep created orders untouched so
    // graph identity and downstream memoization survive the refresh.
    #[test]
    fn consistent_replace_keeps_created_orders_without_reallocating() {
        let worktree = temp_worktree("qmux-thread-graph-consistent-replace");
        let agent = sample_agent(worktree.display().to_string());
        let store = ThreadStore::new(worktree.clone());
        let turns = vec![
            sample_turn("agent-1", "agent-1-0", "user", 0),
            sample_turn("agent-1", "agent-1-1", "assistant", 1),
            sample_turn("agent-1", "agent-1-2", "user", 2),
        ];
        for turn in &turns {
            store.append_turn_node(&agent, turn).unwrap();
        }

        store.replace_agent_branch_turns(&agent, &turns).unwrap();

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        let orders = ["agent-1-0", "agent-1-1", "agent-1-2"]
            .into_iter()
            .map(|id| graph.nodes.get(id).map(node_created_order).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(orders, vec![0, 1, 2]);
        assert_eq!(graph.next_created_order, 3);

        fs::remove_dir_all(worktree).unwrap();
    }

    // An appended turn is by definition the branch's newest. When its positional
    // id collides with a mid-branch node left from a longer past numbering (a
    // stale tail racing a rebind), inheriting that slot would pin the branch's
    // real tail below it and render every continued message above the last one.
    #[test]
    fn colliding_append_moves_to_the_branch_tail() {
        let worktree = temp_worktree("qmux-thread-graph-colliding-append");
        let agent = sample_agent(worktree.display().to_string());
        let store = ThreadStore::new(worktree.clone());
        for (id, index) in [("agent-1-5", 5), ("agent-1-9", 9), ("agent-1-12", 12)] {
            store
                .append_turn_node(&agent, &sample_turn("agent-1", id, "user", index))
                .unwrap();
        }

        let mut continued = sample_turn("agent-1", "agent-1-9", "assistant", 9);
        continued.blocks = vec![TurnBlock::Text {
            text: "continued".to_string(),
        }];
        store.append_turn_node(&agent, &continued).unwrap();

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        assert_eq!(
            branch_turn_ids_in_created_order(&graph),
            vec!["agent-1-5", "agent-1-12", "agent-1-9"],
        );
        let Some(ThreadNode::Turn(node)) = graph.nodes.get("agent-1-9") else {
            panic!("missing re-tailed turn");
        };
        assert_eq!(node.base.parent_turn_ids, ["agent-1-12"]);
        assert_eq!(
            node_base(&graph.nodes["agent-1-12"]).parent_turn_ids,
            ["agent-1-5"]
        );
        assert_eq!(graph.root_turn_ids, ["agent-1-5"]);
        match node.turn.blocks.as_slice() {
            [TurnBlock::Text { text }] => assert_eq!(text, "continued"),
            blocks => panic!("unexpected blocks: {blocks:?}"),
        }
        let branch = graph.branches.get("branch-1").expect("branch exists");
        assert_eq!(branch.head_turn_ids, vec!["agent-1-9"]);

        fs::remove_dir_all(worktree).unwrap();
    }

    // A truncating replace (a rewind whose shrink the tail observed) keeps the
    // retained prefix in place; the continuation that reuses the dropped line
    // indexes appends cleanly at the tail.
    #[test]
    fn append_after_truncating_replace_lands_at_the_branch_tail() {
        let worktree = temp_worktree("qmux-thread-graph-truncating-replace");
        let agent = sample_agent(worktree.display().to_string());
        let store = ThreadStore::new(worktree.clone());
        let full = (0..5)
            .map(|index| {
                sample_turn(
                    "agent-1",
                    &format!("agent-1-{index}"),
                    if index % 2 == 0 { "user" } else { "assistant" },
                    index,
                )
            })
            .collect::<Vec<_>>();
        for turn in &full {
            store.append_turn_node(&agent, turn).unwrap();
        }

        store
            .replace_agent_branch_turns(&agent, &full[..3])
            .unwrap();
        let mut rewound = sample_turn("agent-1", "agent-1-3", "user", 3);
        rewound.blocks = vec![TurnBlock::Text {
            text: "edited message".to_string(),
        }];
        store.append_turn_node(&agent, &rewound).unwrap();

        let graph = read_snapshot(&agent.worktree_dir, "thread-1")
            .unwrap()
            .expect("snapshot exists");
        assert_eq!(
            branch_turn_ids_in_created_order(&graph),
            vec!["agent-1-0", "agent-1-1", "agent-1-2", "agent-1-3"],
        );
        let Some(ThreadNode::Turn(node)) = graph.nodes.get("agent-1-3") else {
            panic!("missing rewound turn");
        };
        match node.turn.blocks.as_slice() {
            [TurnBlock::Text { text }] => assert_eq!(text, "edited message"),
            blocks => panic!("unexpected blocks: {blocks:?}"),
        }

        fs::remove_dir_all(worktree).unwrap();
    }

    #[test]
    fn snapshot_read_rejects_a_different_thread_identity() {
        let root = temp_worktree("qmux-thread-graph-wrong-identity");
        let agent = sample_agent(root.display().to_string());
        ThreadStore::new(root.clone())
            .replace_agent_branch_turns(&agent, &[sample_turn("agent-1", "turn-1", "user", 0)])
            .unwrap();
        let root_string = root.display().to_string();
        fs::copy(
            snapshot_path(&root_string, "thread-1"),
            snapshot_path(&root_string, "thread-other"),
        )
        .unwrap();

        let err = read_snapshot(&root_string, "thread-other").unwrap_err();
        assert!(err.contains("expected thread-other"), "{err}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn current_record_migration_does_not_read_snapshot() {
        let root = temp_worktree("qmux-thread-graph-already-migrated");
        let agent = sample_agent(root.display().to_string());
        let mut record = thread_record_for_agent(&agent, "branch-1", &root);
        let path = snapshot_path(&record.storage_root, &record.id);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"invalid JSON: defer validation until requested").unwrap();

        assert!(!migrate_record_to_storage_root(&mut record, &root).unwrap());
        assert!(read_snapshot(&record.storage_root, &record.id).is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migration_rejects_invalid_destination_without_repointing_record() {
        let legacy_root = temp_worktree("qmux-thread-graph-invalid-legacy");
        let global_root = temp_worktree("qmux-thread-graph-invalid-global");
        let agent = sample_agent(legacy_root.display().to_string());
        let mut record = thread_record_for_agent(&agent, "branch-1", &legacy_root);
        let path = snapshot_path(&global_root.display().to_string(), &record.id);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"invalid JSON").unwrap();

        assert!(migrate_record_to_storage_root(&mut record, &global_root).is_err());
        assert_eq!(record.storage_root, legacy_root.display().to_string());

        fs::remove_dir_all(legacy_root).unwrap();
        fs::remove_dir_all(global_root).unwrap();
    }

    #[test]
    fn legacy_record_migrates_without_removing_source_snapshot() {
        let legacy_root = temp_worktree("qmux-thread-graph-legacy");
        let global_root = temp_worktree("qmux-thread-graph-global");
        let agent = sample_agent(legacy_root.display().to_string());
        ThreadStore::new(legacy_root.clone())
            .replace_agent_branch_turns(&agent, &[sample_turn("agent-1", "legacy-turn", "user", 0)])
            .unwrap();
        let mut record = thread_record_for_agent(&agent, "branch-1", &legacy_root);

        assert!(migrate_record_to_storage_root(&mut record, &global_root).unwrap());

        let global_root_string = global_root.display().to_string();
        assert_eq!(record.storage_root, global_root_string);
        assert_eq!(
            record.snapshot_path,
            snapshot_path(&global_root.display().to_string(), "thread-1")
                .display()
                .to_string()
        );
        assert!(
            read_snapshot(&global_root.display().to_string(), "thread-1")
                .unwrap()
                .expect("global snapshot exists")
                .nodes
                .contains_key("legacy-turn")
        );
        assert!(
            read_snapshot(&legacy_root.display().to_string(), "thread-1")
                .unwrap()
                .is_some(),
            "legacy snapshot is retained as a recovery copy"
        );

        fs::remove_dir_all(legacy_root).unwrap();
        fs::remove_dir_all(global_root).unwrap();
    }

    #[test]
    fn existing_global_snapshot_wins_during_migration() {
        let legacy_root = temp_worktree("qmux-thread-graph-stale");
        let global_root = temp_worktree("qmux-thread-graph-current");
        let agent = sample_agent(legacy_root.display().to_string());
        ThreadStore::new(legacy_root.clone())
            .replace_agent_branch_turns(&agent, &[sample_turn("agent-1", "stale-turn", "user", 0)])
            .unwrap();
        ThreadStore::new(global_root.clone())
            .replace_agent_branch_turns(
                &agent,
                &[sample_turn("agent-1", "current-turn", "user", 0)],
            )
            .unwrap();
        let mut record = thread_record_for_agent(&agent, "branch-1", &legacy_root);

        assert!(migrate_record_to_storage_root(&mut record, &global_root).unwrap());

        let graph = read_snapshot(&global_root.display().to_string(), "thread-1")
            .unwrap()
            .expect("global snapshot exists");
        assert!(graph.nodes.contains_key("current-turn"));
        assert!(!graph.nodes.contains_key("stale-turn"));

        fs::remove_dir_all(legacy_root).unwrap();
        fs::remove_dir_all(global_root).unwrap();
    }

    #[test]
    fn scoped_refresh_preserves_graph_nodes_and_other_branches() {
        let worktree = temp_worktree("qmux-thread-graph-shared");
        let source = sample_agent_with(
            "agent-source",
            "claude",
            "thread-shared",
            "branch-source",
            worktree.display().to_string(),
        );
        let target = sample_agent_with(
            "agent-target",
            "codex",
            "thread-shared",
            "branch-target",
            worktree.display().to_string(),
        );
        let store = ThreadStore::new(worktree.clone());

        store
            .append_turn_node(
                &source,
                &sample_turn("agent-source", "source-turn-1", "user", 0),
            )
            .unwrap();
        store
            .append_turn_node(
                &target,
                &sample_turn("agent-target", "target-turn-1", "assistant", 0),
            )
            .unwrap();

        store
            .replace_agent_branch_turns(
                &target,
                &[sample_turn("agent-target", "target-turn-1", "assistant", 0)],
            )
            .unwrap();

        let graph = store
            .read_thread("thread-shared")
            .unwrap()
            .expect("shared graph exists");
        assert!(graph.nodes.contains_key("source-turn-1"));
        assert!(graph.nodes.contains_key("target-turn-1"));
        assert!(graph.branches.contains_key("branch-source"));
        assert!(graph.branches.contains_key("branch-target"));

        fs::remove_dir_all(worktree).unwrap();
    }

    #[test]
    fn created_order_is_monotonic_across_contributors() {
        let worktree = temp_worktree("qmux-thread-graph-order");
        let first = sample_agent_with(
            "agent-first",
            "claude",
            "thread-order",
            "branch-first",
            worktree.display().to_string(),
        );
        let second = sample_agent_with(
            "agent-second",
            "codex",
            "thread-order",
            "branch-second",
            worktree.display().to_string(),
        );
        let store = ThreadStore::new(worktree.clone());
        store
            .append_turn_node(&first, &sample_turn("agent-first", "first-turn", "user", 0))
            .unwrap();
        store
            .append_turn_node(
                &second,
                &sample_turn("agent-second", "second-turn", "assistant", 0),
            )
            .unwrap();
        store
            .append_turn_node(&first, &sample_turn("agent-first", "third-turn", "user", 1))
            .unwrap();

        let graph = store
            .read_thread("thread-order")
            .unwrap()
            .expect("graph exists");
        let orders = ["first-turn", "second-turn", "third-turn"]
            .into_iter()
            .map(|id| graph.nodes.get(id).map(node_created_order).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(orders, vec![0, 1, 2]);
        assert_eq!(graph.next_created_order, 3);

        fs::remove_dir_all(worktree).unwrap();
    }
}
