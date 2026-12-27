mod adapters;
mod artifact_download;
mod artifact_preview;
mod assistant_reader;
mod claude_sdk;
mod completion_sound;
mod config;
mod connection_limit;
mod control;
mod control_socket;
mod events;
mod file_search;
mod file_server;
mod fork_directory;
mod gemini_sidecar;
mod global_task_launcher;
mod headless_process;
mod history;
mod host;
mod human_browser;
mod image_files;
mod journal;
mod launch_path;
mod mcp;
mod menu_bar;
mod native_terminal;
mod persistence;
mod program_resume;
mod prompt_library;
mod pty;
mod publishing;
mod recovery;
mod remote_cli;
mod remote_files;
mod remote_hook_delivery;
mod remote_preview;
mod remote_process;
mod remote_terminal;
mod remote_transcript;
mod remote_transport;
mod research;
mod research_runtime;
mod scrollback;
mod shell_jobs;
mod show_hide_shortcut;
mod side_branch;
mod side_branch_tools;
mod sleep;
mod ssh_config;
mod startup;
mod state;
mod thread_graph;
mod title_generation;
mod transcript;
mod turn_queue;
mod updater;
mod user_notifications;
mod workspace;

use adapters::{
    MessageAnchor, SpawnAgentRequest, SpawnClaudeRequest, agent_spawn as spawn_agent_pane,
    fork_agent_in_shell, fork_agent_source,
};
use config::{QmuxConfig, RuntimeConfig};
use control_socket::start_control_socket;
use menu_bar::{menu_bar_set_visible, menu_bar_update};
use native_terminal::{
    completion_sound_play, completion_sound_set, native_terminal_action,
    native_terminal_annotation_selection_snapshot, native_terminal_focus,
    native_terminal_paste_approved_text, native_terminal_read_viewport_text,
    native_terminal_seed_settings, native_terminal_set_annotation_monitoring,
    native_terminal_set_browser_overlay_open, native_terminal_set_chrome_backstop,
    native_terminal_set_iframe_shortcut_fallback, native_terminal_set_keyboard_owner,
    native_terminal_set_layout, native_terminal_set_stage_backstop,
    native_terminal_set_web_overlay_region, native_terminal_set_web_pointer_claimed,
    native_terminal_theme_catalog, native_terminal_update_settings,
};
use pty::{
    InitialPaneSize, PaneActivity, PaneWriteOptions, attach_pane, close_worktree_pane, kill_pane,
    pane_activity as inspect_pane_activity, resize_pane, spawn_remote_client_pane,
    spawn_shell_pane, spawn_shell_pane_at, write_pane,
};
use research::{
    CreateResearchDocumentRequest, CreateResearchTreeRequest, RecentResearchQueryCursor,
    RecentResearchQueryPage, ResearchBranchRemoval, ResearchFolderState, ResearchHighlight,
    ResearchHighlightAnchor, ResearchNode, ResearchNodeContent, ResearchTree, ResearchTreeDetail,
    ResearchTreeSummary, UpdateResearchDocumentRequest, UpdateResearchDocumentResult,
};
use show_hide_shortcut::{
    show_hide_shortcut_capture_set, show_hide_shortcut_get, show_hide_shortcut_set,
};
use sleep::SleepGuard;
use state::{
    AgentDeliveryDebugInfo, AppState, ArtifactInfo, PaneInfo, PaneLayoutEntry, PaneSplitInfo,
    QueuedTurn, RecentSessionInfo, RemoteClientProtocol, ShellAgentJobInfo,
};
use tauri::{Manager, Url};
use transcript::{
    TranscriptOption, Turn, list_agent_transcripts as list_agent_transcript_options,
    set_agent_transcript as repoint_agent_transcript,
};
use turn_queue::{
    AgentDebugInputKind, MoveQueuedAgentTurnRequest, MoveQueuedAgentTurnResult,
    QueueDeliveryAgentTurnRequest, QueueWaitAgentTurnRequest, RemoveQueuedAgentTurnRequest,
    RemoveQueuedAgentTurnResult, ReorderQueuedAgentTurnRequest, ReorderQueuedAgentTurnResult,
    SendNextQueuedAgentTurnResult, SubmitAgentTurnRequest, SubmitAgentTurnResult,
    debug_agent_input, move_queued_agent_turn, queue_delivery_agent_turn, queue_wait_agent_turn,
    remove_queued_agent_turn, reorder_queued_agent_turn, send_next_queued_agent_turn,
    set_agent_typing_for_document, submit_agent_turn, unpause_agent,
};
use workspace::{
    AgentInfo, AgentStatus, CreateGroupRequest, GroupInfo, LaunchOrigin, RepositoryInventory,
    ResearchWorkspaceInfo, WorktreeStatus, acknowledge_agent, agent_worktree_status,
    checkout_repository_branch, clear_agent_working_status, create_group,
    create_research_workspace, create_shell_worktree, ensure_default_research_workspace,
    group_recoverable_dir, move_research_workspace, remove_agent_worktree,
    remove_pristine_group_scaffold, remove_research_workspace, rename_group,
    rename_research_workspace, repository_inventory, set_group_collapsed, set_group_dir,
    suggested_shell_worktree_name, validate_launch_workspace,
};

fn handle_global_shortcut(
    app: &tauri::AppHandle,
    shortcut: &tauri_plugin_global_shortcut::Shortcut,
    event: tauri_plugin_global_shortcut::ShortcutEvent,
) {
    show_hide_shortcut::handle_global_shortcut(app, shortcut, event);
    global_task_launcher::handle_global_shortcut(app, shortcut, event);
}

/// Menu ids for the custom items installed by `customize_app_menu`.
#[cfg(desktop)]
const QUIT_MENU_ID: &str = "qmux-quit";
#[cfg(desktop)]
const NEW_WINDOW_MENU_ID: &str = "qmux-new-window";
#[cfg(desktop)]
const RELOAD_INTERFACE_MENU_ID: &str = "qmux-reload-interface";

/// Reworks the default menu for qmux's single-window behavior:
///
/// - Adds "New Window" to the otherwise-empty File menu. Since qmux owns one shared
///   session in one window, the action surfaces that window rather than constructing
///   a second webview over the same state.
/// - Adds "Reload Interface" to the View menu. It is native (rather than a DOM
///   shortcut) so it remains usable when WebKit's renderer is unhealthy, and reloads
///   only the webview while preserving PTYs and native terminal surfaces.
/// - Strips the native "Close Window" items (⌘W on macOS, Alt+F4 elsewhere) so the
///   webview receives ⌘W itself; the frontend then routes ⌘W to close the active pane.
/// - On macOS, replaces the predefined "Quit" item with our own ⌘Q item. The native
///   item is hard-wired to Cocoa's `terminate:` selector, which tao does not intercept
///   (it implements `applicationWillTerminate:` but not `applicationShouldTerminate:`),
///   so ⌘Q would terminate the process instantly — bypassing both the `CloseRequested`
///   and `ExitRequested` handlers and quitting without confirmation even while agents
///   are running. Our replacement emits a `MenuEvent` we handle in `on_menu_event`.
///
/// Every other default item is preserved — notably the Edit menu that wires up ⌘C/⌘V/⌘A.
#[cfg(desktop)]
fn customize_app_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::MenuItemBuilder;
    use tauri::menu::{Menu, MenuItemKind};

    let menu = Menu::default(app.handle())?;
    for item in menu.items()? {
        let MenuItemKind::Submenu(submenu) = item else {
            continue;
        };
        let submenu_label = submenu.text()?.replace('&', "");
        if submenu_label == "File" {
            let new_window = MenuItemBuilder::with_id(NEW_WINDOW_MENU_ID, "New Window")
                .accelerator("CmdOrCtrl+N")
                .build(app)?;
            submenu.insert(&new_window, 0)?;
        }
        if submenu_label == "View" {
            let reload_interface =
                MenuItemBuilder::with_id(RELOAD_INTERFACE_MENU_ID, "Reload Interface")
                    .accelerator("CmdOrCtrl+Alt+R")
                    .build(app)?;
            submenu.insert(&reload_interface, 0)?;
        }
        for (index, sub_item) in submenu.items()?.into_iter().enumerate() {
            let MenuItemKind::Predefined(predefined) = &sub_item else {
                continue;
            };
            // Match against the (mnemonic-stripped) label so platform copies line up.
            let label = predefined.text().unwrap_or_default().replace('&', "");
            if label == "Close Window" || label == "Close" {
                submenu.remove(predefined)?;
                continue;
            }
            // The macOS predefined Quit reads "Quit <app>"; preserve its label and
            // slot, but back it with our own handler instead of `terminate:`.
            #[cfg(target_os = "macos")]
            if label.starts_with("Quit") {
                let replacement = MenuItemBuilder::with_id(QUIT_MENU_ID, &label)
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;
                submenu.remove(predefined)?;
                submenu.insert(&replacement, index)?;
            }
        }
    }
    app.set_menu(menu)?;
    Ok(())
}

/// Handles the custom application menu items.
#[cfg(desktop)]
fn handle_app_menu_event(app: &tauri::AppHandle, event: tauri::menu::MenuEvent) {
    if event.id().as_ref() == NEW_WINDOW_MENU_ID {
        show_main_window(app);
        return;
    }
    if event.id().as_ref() == RELOAD_INTERFACE_MENU_ID {
        reload_main_webview(app);
        return;
    }
    if event.id().as_ref() != QUIT_MENU_ID {
        return;
    }
    let Some(state) = app.try_state::<AppState>() else {
        app.exit(0);
        return;
    };
    if handle_startup_exit(app) {
        return;
    }
    if state.should_confirm_exit() {
        state.request_exit_confirmation();
    } else {
        app.exit(0);
    }
}

fn effective_remote_choices(state: &AppState) -> Result<Vec<config::RemoteChoice>, String> {
    let preferences = persistence::load_preferences(&state.config().workspace_root)?;
    Ok(state.config().remote_choices_with(&preferences.remotes))
}

#[tauri::command(async)]
fn get_runtime_config(state: tauri::State<'_, AppState>) -> Result<RuntimeConfig, String> {
    // A damaged preferences file should not prevent the entire interface from
    // booting. Mutations still fail closed in `update_preferences`, so the UI
    // cannot overwrite it while trying to add a remote.
    let remotes = persistence::load_preferences(&state.config().workspace_root)
        .map(|preferences| preferences.remotes)
        .unwrap_or_default();
    let mut runtime = state
        .config()
        .runtime_with(state.adapters().metadata(), &remotes);
    runtime.file_server_port = state.file_server_port();
    Ok(runtime)
}

#[tauri::command(async)]
fn list_ssh_config_aliases() -> Result<Vec<String>, String> {
    ssh_config::aliases()
}

fn validate_ui_remote(id: &str, remote: &config::SavedRemote) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 64
        || !id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
    {
        return Err(
            "remote id must be 1-64 lowercase ASCII letters, digits, '-' or '_'".to_string(),
        );
    }
    if remote.host.is_empty() {
        return Err("SSH host is required".to_string());
    }
    if remote.host.starts_with('-') || remote.host.chars().any(char::is_control) {
        return Err("SSH host is invalid".to_string());
    }
    if remote
        .label
        .as_deref()
        .is_some_and(|label| label.chars().any(char::is_control))
    {
        return Err("remote label is invalid".to_string());
    }
    if remote
        .qmux_cli
        .as_deref()
        .is_some_and(|path| path.chars().any(char::is_control))
    {
        return Err("qmux CLI path is invalid".to_string());
    }
    if let Some(root) = remote.workspace_root.as_deref()
        && (!root.starts_with('/') && !root.starts_with("~/"))
    {
        return Err("workspace root must be an absolute path or start with ~/".to_string());
    }
    Ok(())
}

fn prepare_remote_group_request(
    state: &AppState,
    mut request: CreateGroupRequest,
) -> Result<CreateGroupRequest, String> {
    if request.remote.is_none()
        && let Some(id) = request.remote_id.as_deref()
    {
        let preferences = persistence::load_preferences(&state.config().workspace_root)?;
        request.remote = Some(state.config().saved_remote_with(id, &preferences.remotes)?);
    }
    if let Some(remote) = request.remote.as_mut() {
        remote_cli::prepare_remote_ref(state, remote)?;
    }
    Ok(request)
}

fn normalize_ui_remote(mut remote: config::SavedRemote) -> config::SavedRemote {
    remote.host = remote.host.trim().to_string();
    remote.label = remote
        .label
        .take()
        .map(|label| label.trim().to_string())
        .filter(|label| !label.is_empty());
    remote.qmux_cli = remote
        .qmux_cli
        .take()
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());
    remote.workspace_root = remote
        .workspace_root
        .take()
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());
    remote
}

#[tauri::command(async)]
fn upsert_remote(
    state: tauri::State<'_, AppState>,
    id: String,
    remote: config::SavedRemote,
) -> Result<Vec<config::RemoteChoice>, String> {
    let id = id.trim().to_string();
    let remote = normalize_ui_remote(remote);
    validate_ui_remote(&id, &remote)?;
    if state.config().remotes.contains_key(&id) {
        return Err(format!(
            "remote '{id}' is declared in qmux.config.json and cannot be changed here"
        ));
    }
    persistence::update_preferences(&state.config().workspace_root, move |preferences| {
        preferences.remotes.insert(id, remote);
    })?;
    effective_remote_choices(&state)
}

#[tauri::command(async)]
fn delete_remote(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<Vec<config::RemoteChoice>, String> {
    let id = id.trim().to_string();
    if state.config().remotes.contains_key(&id) {
        return Err(format!(
            "remote '{id}' is declared in qmux.config.json and cannot be removed here"
        ));
    }
    let mut removed = false;
    persistence::update_preferences(&state.config().workspace_root, |preferences| {
        removed = preferences.remotes.remove(&id).is_some();
    })?;
    if !removed {
        return Err(format!("remote '{}' was not found", id));
    }
    effective_remote_choices(&state)
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum RemoteProbeStatus {
    Passed,
    Failed,
    Skipped,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteProbeCheck {
    id: &'static str,
    label: &'static str,
    status: RemoteProbeStatus,
    message: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteProbeResult {
    checks: Vec<RemoteProbeCheck>,
    adapters: Vec<adapters::AdapterMetadata>,
}

fn remote_probe_output(
    host: &host::Host,
    program: &str,
    args: Vec<String>,
) -> Result<std::process::Output, String> {
    use std::process::Stdio;
    host.command(host::RemoteCommand {
        program,
        args,
        ..Default::default()
    })
    .stdin(Stdio::null())
    .output()
    .map_err(|err| format!("failed to run remote check: {err}"))
}

fn remote_probe_failure(output: &std::process::Output, fallback: &str) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if stderr.is_empty() {
        fallback.to_string()
    } else {
        stderr
    }
}

#[tauri::command]
async fn probe_remote(
    state: tauri::State<'_, AppState>,
    remote: config::SavedRemote,
) -> Result<RemoteProbeResult, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || probe_remote_blocking(&state, remote))
        .await
        .map_err(|err| format!("probe_remote task failed: {err}"))?
}

fn probe_remote_blocking(
    state: &AppState,
    remote: config::SavedRemote,
) -> Result<RemoteProbeResult, String> {
    let remote = normalize_ui_remote(remote);
    validate_ui_remote("probe", &remote)?;
    let remote_ref = remote.to_ref("probe");
    let host = host::for_group(Some(&remote_ref));
    let mut checks = Vec::with_capacity(3);

    let connection = remote_probe_output(&host, "true", Vec::new());
    let connection_ok = connection
        .as_ref()
        .is_ok_and(|output| output.status.success());
    checks.push(match connection {
        Ok(output) if output.status.success() => RemoteProbeCheck {
            id: "ssh",
            label: "SSH connection",
            status: RemoteProbeStatus::Passed,
            message: format!(
                "Connected to {} without an interactive prompt.",
                remote_ref.host
            ),
        },
        Ok(output) => RemoteProbeCheck {
            id: "ssh",
            label: "SSH connection",
            status: RemoteProbeStatus::Failed,
            message: remote_probe_failure(
                &output,
                "Non-interactive SSH authentication was rejected.",
            ),
        },
        Err(error) => RemoteProbeCheck {
            id: "ssh",
            label: "SSH connection",
            status: RemoteProbeStatus::Failed,
            message: error,
        },
    });

    if !connection_ok {
        checks.extend([
            RemoteProbeCheck {
                id: "tmux",
                label: "tmux 3.2+",
                status: RemoteProbeStatus::Skipped,
                message: "Connect successfully before checking tmux.".to_string(),
            },
            RemoteProbeCheck {
                id: "qmuxCli",
                label: "qmux CLI",
                status: RemoteProbeStatus::Skipped,
                message: "Connect successfully before checking qmux-cli.".to_string(),
            },
        ]);
        return Ok(RemoteProbeResult {
            checks,
            adapters: Vec::new(),
        });
    }

    let tmux = remote_probe_output(&host, "tmux", vec!["-V".to_string()]);
    checks.push(match tmux {
        Ok(output) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            match pty::validate_remote_tmux_version(&version) {
                Ok(()) => RemoteProbeCheck {
                    id: "tmux",
                    label: "tmux 3.2+",
                    status: RemoteProbeStatus::Passed,
                    message: version,
                },
                Err(error) => RemoteProbeCheck {
                    id: "tmux",
                    label: "tmux 3.2+",
                    status: RemoteProbeStatus::Failed,
                    message: error,
                },
            }
        }
        Ok(output) => RemoteProbeCheck {
            id: "tmux",
            label: "tmux 3.2+",
            status: RemoteProbeStatus::Failed,
            message: remote_probe_failure(&output, "tmux was not found on the remote machine."),
        },
        Err(error) => RemoteProbeCheck {
            id: "tmux",
            label: "tmux 3.2+",
            status: RemoteProbeStatus::Failed,
            message: error,
        },
    });

    let (cli_ok, cli_remote) = match remote_cli::ensure_cli(&host) {
        Ok(result)
            if matches!(
                result.skipped,
                Some(remote_cli::EnsureSkip::CustomCli | remote_cli::EnsureSkip::UnsupportedHost)
            ) =>
        {
            let qmux_cli = host
                .remote()
                .map(|target| target.qmux_cli.clone())
                .unwrap_or_else(|| "qmux-cli".to_string());
            let cli = remote_probe_output(
                &host,
                "sh",
                vec![
                    "-c".to_string(),
                    "command -v \"$1\"".to_string(),
                    "qmux-remote-probe".to_string(),
                    qmux_cli.clone(),
                ],
            );
            let cli_ok = cli.as_ref().is_ok_and(|output| output.status.success());
            checks.push(match cli {
                Ok(output) if output.status.success() => RemoteProbeCheck {
                    id: "qmuxCli",
                    label: "qmux CLI",
                    status: RemoteProbeStatus::Passed,
                    message: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                },
                Ok(output) => RemoteProbeCheck {
                    id: "qmuxCli",
                    label: "qmux CLI",
                    status: RemoteProbeStatus::Failed,
                    message: remote_probe_failure(
                        &output,
                        &format!("'{qmux_cli}' was not found on the remote machine."),
                    ),
                },
                Err(error) => RemoteProbeCheck {
                    id: "qmuxCli",
                    label: "qmux CLI",
                    status: RemoteProbeStatus::Failed,
                    message: error,
                },
            });
            (cli_ok, remote_ref.clone())
        }
        Ok(result) => {
            let message = if result.installed {
                format!("Installed qmux-cli {} → {}", result.version, result.path)
            } else {
                format!("qmux-cli {} at {}", result.version, result.path)
            };
            checks.push(RemoteProbeCheck {
                id: "qmuxCli",
                label: "qmux CLI",
                status: RemoteProbeStatus::Passed,
                message,
            });
            let mut cli_remote = remote_ref.clone();
            cli_remote.qmux_cli = Some(result.path);
            (true, cli_remote)
        }
        Err(error) => {
            checks.push(RemoteProbeCheck {
                id: "qmuxCli",
                label: "qmux CLI",
                status: RemoteProbeStatus::Failed,
                message: error,
            });
            (false, remote_ref.clone())
        }
    };

    let adapters = if cli_ok {
        state.adapters().probe(Some(&cli_remote), true)
    } else {
        Vec::new()
    };
    Ok(RemoteProbeResult { checks, adapters })
}

#[tauri::command(async)]
fn probe_agent_adapters(
    state: tauri::State<'_, AppState>,
    group_id: Option<String>,
    force: Option<bool>,
) -> Result<Vec<adapters::AdapterMetadata>, String> {
    let group = group_id
        .as_deref()
        .map(|group_id| {
            state
                .group(group_id)?
                .ok_or_else(|| format!("group {group_id} was not found"))
        })
        .transpose()?;
    let remote_target = group.as_ref().and_then(|group| group.remote.as_ref());
    Ok(state
        .adapters()
        .probe(remote_target, force.unwrap_or(false)))
}

// Commands below are marked `async` when they block: on this Tauri version a
// plain synchronous command runs on the macOS main thread, so any file I/O,
// subprocess spawn (git, pgrep/ps, pmset, open), PTY teardown, or sleep inside
// one freezes the entire UI — webview rendering, keyboard dispatch, and the
// native terminal surfaces — for its duration. `(async)` moves the same body to
// a worker thread; cheap in-memory getters/setters stay synchronous, and the
// native_terminal_* commands stay synchronous because their work must run on
// the main thread anyway (going async would only add a round-trip).
#[tauri::command(async)]
fn launcher_adapter_preference_get(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    Ok(persistence::load_preferences(&state.config().workspace_root)?.launcher_adapter_id)
}

/// Returns the stored OpenRouter API key (empty string when none is set). Kept in the
/// owner-only preferences file rather than webview localStorage — see AppPreferences.
#[tauri::command(async)]
fn openrouter_key_get(state: tauri::State<'_, AppState>) -> Result<String, String> {
    Ok(
        persistence::load_preferences(&state.config().workspace_root)?
            .open_router_key
            .unwrap_or_default(),
    )
}

/// Persists the OpenRouter API key. An empty/whitespace key clears it.
#[tauri::command(async)]
fn openrouter_key_set(state: tauri::State<'_, AppState>, key: String) -> Result<(), String> {
    let workspace_root = &state.config().workspace_root;
    let trimmed = key.trim();
    let open_router_key = if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    };
    persistence::update_preferences(workspace_root, move |preferences| {
        preferences.open_router_key = open_router_key;
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenRouterProxyResponse {
    status: u16,
    body: String,
}

/// Proxies an OpenRouter chat-completion request through the backend so the API key
/// never leaves the owner-only preferences file / the Rust process. The renderer
/// passes only the (non-secret) request payload; the key is read here and attached as
/// the `Authorization` header. The upstream status + raw body are returned so the
/// frontend keeps its existing response parsing and reasoning-effort retry logic.
/// Doing the request here rather than as a webview `fetch` keeps the key out of the
/// renderer heap on the request path and lets the webview CSP drop `openrouter.ai`
/// from `connect-src`.
#[tauri::command]
async fn openrouter_chat_completion(
    app: tauri::AppHandle,
    payload: serde_json::Value,
) -> Result<OpenRouterProxyResponse, String> {
    // Read the key under the state guard, then drop it before the await below.
    let key = {
        let state = app.state::<AppState>();
        persistence::load_preferences(&state.config().workspace_root)?
            .open_router_key
            .unwrap_or_default()
    };
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("No OpenRouter API key is configured.".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|err| format!("failed to build HTTP client: {err}"))?;
    let response = client
        .post("https://openrouter.ai/api/v1/chat/completions")
        .header("Authorization", format!("Bearer {key}"))
        .header("Content-Type", "application/json")
        .header("X-Title", "qmux")
        .json(&payload)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                "OpenRouter request timed out.".to_string()
            } else {
                format!("OpenRouter request failed: {err}")
            }
        })?;
    let status = response.status().as_u16();
    let body = response
        .text()
        .await
        .map_err(|err| format!("failed to read OpenRouter response: {err}"))?;
    Ok(OpenRouterProxyResponse { status, body })
}

#[tauri::command(async)]
fn launcher_adapter_preference_set(
    state: tauri::State<'_, AppState>,
    adapter_id: String,
) -> Result<(), String> {
    state.adapters().get(&adapter_id)?;

    persistence::update_preferences(&state.config().workspace_root, move |preferences| {
        preferences.launcher_adapter_id = Some(adapter_id);
    })
}

#[tauri::command(async)]
fn prompt_library_list() -> Result<prompt_library::PromptLibrary, String> {
    prompt_library::list()
}

#[tauri::command(async)]
fn prompt_library_save(
    name: String,
    content: String,
    previous_name: Option<String>,
    expected_modified_ms: Option<u64>,
) -> Result<prompt_library::SavedPrompt, String> {
    prompt_library::save(
        &name,
        &content,
        previous_name.as_deref(),
        expected_modified_ms,
    )
}

#[tauri::command(async)]
fn prompt_library_delete(name: String, expected_modified_ms: Option<u64>) -> Result<(), String> {
    prompt_library::delete(&name, expected_modified_ms)
}

#[tauri::command(async)]
fn prompt_library_reveal() -> Result<(), String> {
    let dir = prompt_library::materialize_dir()?;
    open_path_in_file_manager(&dir)
}

#[cfg(target_os = "macos")]
fn open_path_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    open_path_with_default_app(path)
}

#[cfg(target_os = "linux")]
fn open_path_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("failed to open {}: {err}", path.display()))
}

#[cfg(target_os = "windows")]
fn open_path_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("failed to open {}: {err}", path.display()))
}

#[tauri::command]
fn active_tab_get(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    state.active_tab_id()
}

#[tauri::command]
fn active_tab_set(state: tauri::State<'_, AppState>, tab_id: Option<String>) -> Result<(), String> {
    state.set_active_tab_id(tab_id)
}

/// Surfaces a non-fatal startup warning (persisted state moved aside, entries
/// dropped during recovery) in a native dialog without blocking startup.
/// Best-effort: the message is already on stderr for terminal launches.
///
/// Uses the dialog plugin (as the folder picker does) rather than spawning
/// `osascript`: `show` is non-blocking and cross-platform, the message needs no
/// AppleScript escaping, and there is no unreaped child left as a zombie.
fn notify_startup_warning(app: &tauri::AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    app.dialog()
        .message(message)
        .title("qmux")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

/// Shows the native folder chooser in-process and returns the selected path, or
/// `None` when the user cancels. Blocks the calling thread, so callers must be
/// `#[tauri::command(async)]` (the panel itself is dispatched to the main thread
/// by the plugin).
fn pick_folder_dialog(app: &tauri::AppHandle, title: &str) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let mut dialog = app.dialog().file().set_title(title);
    if let Some(window) = app.get_window("main") {
        dialog = dialog.set_parent(&window);
    }
    match dialog.blocking_pick_folder() {
        Some(path) => path
            .into_path()
            .map(|p| Some(p.to_string_lossy().into_owned()))
            .map_err(|err| format!("folder chooser returned an unusable path: {err}")),
        None => Ok(None),
    }
}

/// Opens a URL in the user's default external browser (or mail client). Only
/// http(s)/mailto are accepted; the URL is passed as a single argv to the OS opener
/// (no shell), so it can't trigger arbitrary scheme handlers or shell injection.
#[tauri::command(async)]
fn open_external_url(state: tauri::State<'_, AppState>, url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:")) {
        return Err("refusing to open a non-http(s)/mailto URL externally".to_string());
    }
    if let Some(port) = state.file_server_port()
        && is_file_server_url(&url, port)
    {
        return Err(
            "refusing to open a file-server URL externally (would leak the access token)"
                .to_string(),
        );
    }
    open_in_os_browser(&url)
}

fn validated_preview_url(url: &str, file_server_port: u16) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|err| format!("invalid qmux preview URL: {err}"))?;
    if parsed.scheme() != "http"
        || parsed.username() != ""
        || parsed.password().is_some()
        || !parsed.host_str().is_some_and(|host| {
            host.strip_suffix(".localhost").is_some_and(|label| {
                label.len() == 32
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        })
        || parsed.port_or_known_default() != Some(file_server_port)
    {
        return Err("refusing to resolve a URL outside the qmux file server".to_string());
    }
    Ok(parsed)
}

/// Opens the source file behind a protected qmux preview without disclosing the
/// preview capability to the external application. The URL is validated against
/// the live file-server port and resolved through the same pane roots/exact grants
/// enforced by the server before it becomes a file:// URL.
#[tauri::command(async)]
fn browser_open_preview_external(
    state: tauri::State<'_, AppState>,
    url: String,
) -> Result<(), String> {
    let port = state
        .file_server_port()
        .ok_or_else(|| "the file server is not running".to_string())?;
    let parsed = validated_preview_url(&url, port)?;
    let source = file_server::resolve_preview_url(&state, &parsed)?;
    let mut file_url = Url::from_file_path(&source)
        .map_err(|_| format!("failed to build a file URL for {}", source.display()))?;
    file_url.set_fragment(parsed.fragment());
    open_in_os_browser(file_url.as_str())
}

/// Only the trusted main webview has these IPC commands. Artifact child views
/// have no Tauri capabilities and cannot widen their own filesystem access.
#[tauri::command(async)]
fn artifact_preview_info(
    webview: tauri::Webview,
    state: tauri::State<'_, AppState>,
    url: String,
) -> Result<Option<artifact_preview::Info>, String> {
    if webview.label() != "main" {
        return Err("preview settings require the main application".into());
    }
    let port = state
        .file_server_port()
        .ok_or("the file server is not running")?;
    let parsed = validated_preview_url(&url, port)?;
    Ok(state.artifact_preview_info_for_url(&parsed))
}

#[tauri::command(async)]
fn artifact_preview_configure(
    webview: tauri::Webview,
    state: tauri::State<'_, AppState>,
    url: String,
    settings: artifact_preview::Settings,
    remember: bool,
) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("preview settings require the main application".into());
    }
    let port = state
        .file_server_port()
        .ok_or("the file server is not running")?;
    let parsed = validated_preview_url(&url, port)?;
    let token = state
        .artifact_policy_token(&parsed)
        .ok_or("unknown preview")?;
    let next = state.configure_artifact_preview(&token, settings, remember)?;
    let mut next = Url::parse(&next).map_err(|e| e.to_string())?;
    next.set_query(parsed.query());
    next.set_fragment(parsed.fragment());
    Ok(next.to_string())
}

enum LocalLinkTarget {
    OutsidePreviewFolders(std::path::PathBuf),
    Reveal(std::path::PathBuf),
    Preview(control_socket::ResolvedBrowserTarget),
}

fn local_link_needs_preview(source: &std::path::Path) -> bool {
    source.is_file() && file_server::is_browser_previewable_path(source)
}

fn resolve_local_link_target(
    state: &AppState,
    pane_id: &str,
    path: &str,
    message_cwd: Option<&str>,
) -> Result<LocalLinkTarget, String> {
    if !state.pane_exists(pane_id)? {
        return Err(format!("pane {pane_id} was not found"));
    }
    // Only previously staged, explicitly granted snapshots can be opened
    // locally from a remote pane. Never resolve its cwd or home on this host.
    let source = if state.pane_file_roots(pane_id).is_empty() {
        file_server::resolve_exact_file(
            std::path::Path::new(path),
            &state.pane_file_preview_grants(pane_id),
        )
        .ok_or("local file actions require a local pane")?
    } else {
        let source = resolve_local_os_action_path(state, pane_id, path, message_cwd)?;
        if !local_link_needs_preview(&source) {
            return Ok(LocalLinkTarget::Reveal(source));
        }
        source
    };
    match control_socket::resolve_browser_target_with_bundle(
        state,
        pane_id,
        source.to_str().ok_or("File path is not valid UTF-8")?,
        None,
        None,
    ) {
        Ok(target) => Ok(LocalLinkTarget::Preview(target)),
        Err(control_socket::BrowserTargetError::OutsidePreviewFolders(path)) => {
            if state.preview_click_approved(pane_id, &path) {
                outside_link_preview(state, pane_id, path, None)
            } else {
                Ok(LocalLinkTarget::OutsidePreviewFolders(path))
            }
        }
        Err(control_socket::BrowserTargetError::Other(message)) => Err(message),
    }
}

fn outside_link_preview(
    state: &AppState,
    pane_id: &str,
    path: std::path::PathBuf,
    folder: Option<&std::path::Path>,
) -> Result<LocalLinkTarget, String> {
    let port = state
        .file_server_port()
        .ok_or("the file server is not running")?;
    let token = state.outside_link_preview_token(pane_id, &path, folder)?;
    Ok(LocalLinkTarget::Preview(
        control_socket::ResolvedBrowserTarget {
            url: file_server::file_url(port, &token, &path),
            sandbox: true,
            path: Some(path),
        },
    ))
}

#[tauri::command(async)]
fn browser_confirm_local_preview(
    webview: tauri::Webview,
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: std::path::PathBuf,
    folder: Option<std::path::PathBuf>,
    artifact_id: Option<String>,
) -> Result<serde_json::Value, String> {
    if !matches!(webview.label(), "main" | assistant_reader::WINDOW_LABEL) {
        return Err("Preview confirmation requires a qmux transcript window".into());
    }
    let target = outside_link_preview(&state, &pane_id, path, folder.as_deref())?;
    open_local_link(&state, &pane_id, target, artifact_id)
}

#[tauri::command(async)]
fn remote_preview_info(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    transcript: String,
    path: String,
) -> Result<serde_json::Value, String> {
    remote_preview::info(&state, &pane_id, &transcript, &path)
}
#[tauri::command(async)]
fn remote_preview_start(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    transcript: String,
    path: String,
    cached_only: bool,
) -> Result<String, String> {
    remote_preview::start(&state, pane_id, transcript, path, cached_only)
}
#[tauri::command(async)]
fn remote_preview_status(
    state: tauri::State<'_, AppState>,
    request_id: String,
) -> Result<remote_preview::Status, String> {
    remote_preview::status(&state, &request_id)
}
#[tauri::command]
fn remote_preview_close(state: tauri::State<'_, AppState>, request_id: String) {
    remote_preview::close(&state, &request_id);
}

#[tauri::command(async)]
fn remote_file_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    pane_id: String,
    transcript: String,
    path: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    remote_transcript::preview_source(&state, &pane_id, &transcript)?;
    let name = std::path::Path::new(&path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| qmux_proto::is_safe_file_name(name))
        .ok_or("Invalid remote filename")?;
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Download remote file")
        .set_file_name(name);
    if let Some(window) = app.get_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let Some(destination) = dialog.blocking_save_file() else {
        return Ok(false);
    };
    let destination = destination.into_path().map_err(|e| e.to_string())?;
    remote_preview::download(&state, &pane_id, &transcript, &path, &destination)?;
    Ok(true)
}

fn grant_staged_artifact_to_pane(
    state: &AppState,
    pane_id: &str,
    artifact_id: &str,
    path: &str,
) -> Result<(), String> {
    let artifact = state.artifact(artifact_id)?;
    if artifact.path.as_deref() != Some(path) {
        return Err("artifact path does not match its persisted target".to_string());
    }
    let pane_group = state
        .pane_group_id(pane_id)?
        .ok_or_else(|| format!("pane {pane_id} has no workspace"))?;
    if artifact.group_id.as_deref() != Some(&pane_group) {
        return Err("artifact belongs to another workspace".to_string());
    }
    let canonical = remote_files::resolve_staged_file(
        &state.config().workspace_root,
        std::path::Path::new(path),
    )
    .ok_or_else(|| "staged remote artifact is no longer available".to_string())?;
    state.grant_pane_file_preview(pane_id, &canonical)?;
    Ok(())
}

fn open_local_link(
    state: &AppState,
    pane_id: &str,
    resolved: LocalLinkTarget,
    artifact_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let resolved = match resolved {
        LocalLinkTarget::OutsidePreviewFolders(path) => {
            return Ok(serde_json::json!({
                "disposition": "outsidePreviewFolders",
                "path": path.to_str().ok_or("File path is not valid UTF-8")?,
                "folder": state.outside_link_folder(&path),
            }));
        }
        LocalLinkTarget::Reveal(source) => {
            reveal_path_in_file_manager(&source)?;
            return Ok(serde_json::json!({
                "disposition": "revealed",
                "url": null,
                "sandbox": false,
            }));
        }
        LocalLinkTarget::Preview(resolved) => resolved,
    };
    state.emit(events::QmuxEvent::new(
        "browser.open",
        Some(pane_id.to_string()),
        None,
        serde_json::json!({
            "url": resolved.url,
            "sandbox": resolved.sandbox,
            "artifactId": artifact_id,
        }),
    ));
    Ok(serde_json::json!({
        "disposition": "preview",
        "url": resolved.url,
        "sandbox": resolved.sandbox,
    }))
}

/// Open a validated local link using the safest useful default: known
/// browser-renderable files get a token-scoped sandboxed preview, while
/// directories and unknown/binary formats are only revealed in the OS file
/// manager. In particular, clicking an installer or disk image never mounts or
/// launches it.
#[tauri::command(async)]
fn browser_open_local_path(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
    artifact_id: Option<String>,
    message_cwd: Option<String>,
    all_worktrees: Option<bool>,
) -> Result<serde_json::Value, String> {
    if let Some(artifact_id) = artifact_id.as_deref()
        && remote_files::resolve_staged_file(
            &state.config().workspace_root,
            std::path::Path::new(&path),
        )
        .is_some()
    {
        grant_staged_artifact_to_pane(&state, &pane_id, artifact_id, &path)?;
    }
    let bare_name = artifact_id.is_none()
        && std::path::Path::new(&path)
            .file_name()
            .is_some_and(|name| name == path.as_str());
    let all = all_worktrees.unwrap_or(false);
    let missing = format!("'{path}' was not found");
    let direct = if all {
        Err(missing.clone())
    } else {
        resolve_local_link_target(&state, &pane_id, &path, message_cwd.as_deref())
    };
    let resolved = match direct {
        Ok(resolved) => resolved,
        Err(err) if bare_name && err == missing => {
            let roots = state.pane_file_search_roots(&pane_id);
            let live = state.inheritable_pane_cwd(&pane_id);
            let cwd = message_cwd
                .as_deref()
                .map(std::path::Path::new)
                .filter(|p| p.is_absolute())
                .or(live.as_deref());
            // An outside message can identify a file, never a new search
            // root. Don't silently substitute a same-named project file.
            if cwd.is_some_and(|p| file_server::resolve_under_roots(p, &roots).is_none()) {
                return Err(err);
            }
            match file_search::lookup(&path, &roots, cwd, all) {
                file_search::Lookup::Missing => return Err(err),
                file_search::Lookup::Choose(choices) => {
                    return Ok(serde_json::json!({
                        "disposition": "choices", "choices": choices,
                    }));
                }
                file_search::Lookup::Open(file) => {
                    resolve_local_link_target(&state, &pane_id, &file.to_string_lossy(), None)?
                }
            }
        }
        Err(err) => return Err(err),
    };
    open_local_link(&state, &pane_id, resolved, artifact_id)
}

/// Open a filesystem path activated from the native terminal. Relative paths
/// resolve against the clicked pane's live cwd. Browser previews stay confined
/// to approved roots; directories and non-previewable files are only revealed.
#[tauri::command(async)]
fn browser_open_terminal_path(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
) -> Result<serde_json::Value, String> {
    let resolved = resolve_local_link_target(&state, &pane_id, &path, None)?;
    open_local_link(&state, &pane_id, resolved, None)
}

// Explicit OS actions do not serve file contents to a browser and must not
// depend on preview roots, tokens, or a running preview server. Used for
// context-menu actions and the reveal-only disposition of user-clicked links.
fn resolve_local_os_action_path(
    state: &AppState,
    pane_id: &str,
    path: &str,
    message_cwd: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    // Remote and missing panes have no local roots. Never interpret a remote
    // host's path as a same-named local file.
    if state.pane_file_roots(pane_id).is_empty() {
        return Err("local file actions require a local pane".to_string());
    }
    let cwd = message_cwd
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| state.inheritable_pane_cwd(pane_id));
    canonical_os_action_path(path, cwd.as_deref())
}

fn canonical_os_action_path(
    path: &str,
    cwd: Option<&std::path::Path>,
) -> Result<std::path::PathBuf, String> {
    if path.trim().is_empty() {
        return Err("nothing to open".to_string());
    }
    let requested = std::path::Path::new(path);
    let requested = if requested.starts_with("~") {
        config::expand_home(requested, dirs::home_dir().as_deref())
            .ok_or("cannot resolve a path without a home directory")?
    } else if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        cwd.ok_or_else(|| "cannot resolve a relative path without a working directory".to_string())?
            .join(requested)
    };
    requested.canonicalize().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => format!("'{path}' was not found"),
        _ => format!("cannot access '{}': {err}", requested.display()),
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
enum ResearchFileAction {
    Open,
    Reveal,
    DefaultApp,
}

#[tauri::command(async)]
fn research_file_action(
    state: tauri::State<'_, AppState>,
    tree_id: String,
    node_id: String,
    path: String,
    action: ResearchFileAction,
) -> Result<Option<String>, String> {
    let source = state.research_local_file_path(&tree_id, &node_id, &path, false)?;
    match action {
        ResearchFileAction::Open if local_link_needs_preview(&source) => state
            .research_file_preview(&tree_id, &node_id, &path)
            .map(Some),
        ResearchFileAction::Open | ResearchFileAction::Reveal => {
            reveal_path_in_file_manager(&source)?;
            Ok(None)
        }
        ResearchFileAction::DefaultApp => {
            open_path_with_default_app(&source)?;
            Ok(None)
        }
    }
}

/// Reveal a local link explicitly selected by the user, without executing it.
#[tauri::command(async)]
fn browser_reveal_local_path(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
    message_cwd: Option<String>,
) -> Result<(), String> {
    let source = resolve_local_os_action_path(&state, &pane_id, &path, message_cwd.as_deref())?;
    reveal_path_in_file_manager(&source)
}

/// Deliberate context-menu action for handing a validated local link to its OS
/// default application. Unlike the primary click path, this may mount a disk
/// image or launch an application, so the frontend never calls it implicitly.
#[tauri::command(async)]
fn browser_open_local_path_external(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
    message_cwd: Option<String>,
) -> Result<(), String> {
    let source = resolve_local_os_action_path(&state, &pane_id, &path, message_cwd.as_deref())?;
    open_path_with_default_app(&source)
}

#[tauri::command]
fn artifact_list(state: tauri::State<'_, AppState>) -> Result<Vec<ArtifactInfo>, String> {
    state.list_artifacts()
}

/// Removes an artifact-tray entry, returning it so the frontend can offer undo.
#[tauri::command]
fn artifact_remove(
    state: tauri::State<'_, AppState>,
    artifact_id: String,
) -> Result<ArtifactInfo, String> {
    state.remove_artifact(&artifact_id)
}

/// Removes every artifact-tray entry in a workspace group. Files are left in place.
#[tauri::command]
fn artifact_clear(
    state: tauri::State<'_, AppState>,
    group_id: String,
) -> Result<Vec<String>, String> {
    state.clear_group_artifacts(&group_id)
}

/// Reinserts a previously removed artifact (the tray's undo).
#[tauri::command]
fn artifact_restore(
    state: tauri::State<'_, AppState>,
    artifact: ArtifactInfo,
) -> Result<(), String> {
    state.restore_artifact(artifact)
}

/// Opens an artifact outside qmux: URL artifacts in the default browser, file
/// artifacts with the OS default app for that file type (a browser for .html).
/// The target comes from qmux state by id, never from arbitrary frontend input.
#[tauri::command(async)]
fn artifact_open_external(
    state: tauri::State<'_, AppState>,
    artifact_id: String,
) -> Result<(), String> {
    let artifact = state.artifact(&artifact_id)?;
    if let Some(url) = &artifact.url {
        return open_in_os_browser(url);
    }
    let path = artifact
        .path
        .as_deref()
        .ok_or_else(|| "artifact has no target".to_string())?;
    if !std::path::Path::new(path).exists() {
        return Err(format!("'{path}' no longer exists"));
    }
    open_path_with_default_app(std::path::Path::new(path))
}

/// Mints a token-scoped file-server URL for a file artifact so the tray can
/// render tiny thumbnails/previews. None (rather than an error) when the source
/// pane is gone — file tokens are per-pane — or the artifact is a URL or the
/// file moved outside the pane's roots/exact grants; the tray falls back to a
/// glyph tile.
#[tauri::command]
fn artifact_file_url(
    state: tauri::State<'_, AppState>,
    artifact_id: String,
) -> Result<Option<String>, String> {
    let artifact = state.artifact(&artifact_id)?;
    let Some(path) = artifact.path.as_deref() else {
        return Ok(None);
    };
    if !state.pane_exists(&artifact.pane_id)? {
        return Ok(None);
    }
    let Some(port) = state.file_server_port() else {
        return Ok(None);
    };
    if remote_files::resolve_staged_file(&state.config().workspace_root, std::path::Path::new(path))
        .is_some()
    {
        grant_staged_artifact_to_pane(&state, &artifact.pane_id, &artifact.id, path)?;
    }
    let roots = state.pane_file_roots(&artifact.pane_id);
    let grants = state.pane_file_preview_grants(&artifact.pane_id);
    let Some(canonical) = file_server::resolve_under_roots(std::path::Path::new(path), &roots)
        .or_else(|| file_server::resolve_exact_file(std::path::Path::new(path), &grants))
    else {
        return Ok(None);
    };
    let token = state.strict_file_preview_token(&artifact.pane_id, &canonical)?;
    Ok(Some(file_server::file_url(port, &token, &canonical)))
}

/// Reveals a file artifact in the OS file manager, selecting the file itself.
#[tauri::command(async)]
fn artifact_reveal(state: tauri::State<'_, AppState>, artifact_id: String) -> Result<(), String> {
    let artifact = state.artifact(&artifact_id)?;
    let path = artifact
        .path
        .as_deref()
        .ok_or_else(|| "URL artifacts have no folder to open".to_string())?;
    if !std::path::Path::new(path).exists() {
        return Err(format!("'{path}' no longer exists"));
    }
    reveal_path_in_file_manager(std::path::Path::new(path))
}

#[cfg(target_os = "macos")]
fn open_path_with_default_app(path: &std::path::Path) -> Result<(), String> {
    run_file_action(std::process::Command::new("open").arg(path), path, "open")
}

#[cfg(any(target_os = "macos", test))]
fn run_file_action(
    command: &mut std::process::Command,
    path: &std::path::Path,
    action: &str,
) -> Result<(), String> {
    // `open` exits after handing the request to Launch Services, not after the
    // application closes. Wait for that result so failures reach the error UI.
    let output = command
        .output()
        .map_err(|err| format!("failed to {action} {}: {err}", path.display()))?;
    if output.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&output.stderr);
    let detail = detail.trim();
    Err(format!(
        "failed to {action} {}: {}",
        path.display(),
        if detail.is_empty() {
            output.status.to_string()
        } else {
            detail.to_string()
        }
    ))
}

#[cfg(not(target_os = "macos"))]
fn open_path_with_default_app(path: &std::path::Path) -> Result<(), String> {
    open_path_in_file_manager(path)
}

#[cfg(target_os = "macos")]
fn reveal_path_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    run_file_action(
        std::process::Command::new("open").arg("-R").arg(path),
        path,
        "reveal",
    )
}

#[cfg(not(target_os = "macos"))]
fn reveal_path_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    let parent = path.parent().unwrap_or(path);
    open_path_in_file_manager(parent)
}

/// Resolve and open the HTML fragment named by a transcript
/// `::codex-inline-vis` directive. The file name is untrusted transcript text;
/// the owning session and visualization root come only from qmux state.
#[tauri::command(async)]
async fn browser_open_codex_inline_visualization(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    file: String,
) -> Result<serde_json::Value, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !state.pane_exists(&pane_id)? {
            return Err(format!("pane {pane_id} was not found"));
        }
        let agent = state
            .agent_by_pane(&pane_id)?
            .ok_or_else(|| format!("pane {pane_id} has no attached agent"))?;
        if agent.adapter != "codex" {
            return Err("codex-inline-vis can only be opened for a Codex session".to_string());
        }
        let session_id = agent
            .session_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "the attached Codex agent has no session id".to_string())?;
        let visualization_root = state
            .config()
            .workspace_root
            .join(".codex")
            .join("visualizations");
        let path = file_server::resolve_codex_inline_visualization(
            &visualization_root,
            session_id,
            file.trim(),
        )?;
        let canonical = state.grant_pane_file_preview(&pane_id, &path)?;
        let port = state
            .file_server_port()
            .ok_or_else(|| "the file server is not running".to_string())?;
        let token = state.visualization_preview_token(&pane_id, &canonical)?;
        let url = format!(
            "{}?codex-inline-vis=1",
            file_server::file_url(port, &token, &canonical)
        );
        state.emit(events::QmuxEvent::new(
            "browser.open",
            Some(pane_id),
            None,
            serde_json::json!({ "url": url, "sandbox": true }),
        ));
        Ok(serde_json::json!({ "url": url, "sandbox": true }))
    })
    .await
    .map_err(|err| format!("browser_open_codex_inline_visualization task failed: {err}"))?
}

/// Resolve and open an absolute HTML-fragment path from the current Codex
/// `visualize` content-reference contract. The transcript path is untrusted:
/// it must resolve beneath this pane's own roots or qmux's configured workspace
/// directory before it receives an exact preview grant.
#[tauri::command(async)]
async fn browser_open_codex_visualization_reference(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
) -> Result<serde_json::Value, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !state.pane_exists(&pane_id)? {
            return Err(format!("pane {pane_id} was not found"));
        }
        let agent = state
            .agent_by_pane(&pane_id)?
            .ok_or_else(|| format!("pane {pane_id} has no attached agent"))?;
        if agent.adapter != "codex" {
            return Err(
                "visualization references can only be opened for a Codex session".to_string(),
            );
        }
        let pane_roots = state.pane_file_roots(&pane_id);
        if pane_roots.is_empty() {
            return Err("local visualization references are unavailable for this pane".to_string());
        }
        let path = file_server::resolve_codex_visualization_reference(
            &state.config().workspace_root,
            &pane_roots,
            std::path::Path::new(path.trim()),
        )?;
        let canonical = state.grant_pane_file_preview(&pane_id, &path)?;
        let port = state
            .file_server_port()
            .ok_or_else(|| "the file server is not running".to_string())?;
        let token = state.visualization_preview_token(&pane_id, &canonical)?;
        let url = format!(
            "{}?codex-inline-vis=1",
            file_server::file_url(port, &token, &canonical)
        );
        state.emit(events::QmuxEvent::new(
            "browser.open",
            Some(pane_id),
            None,
            serde_json::json!({ "url": url, "sandbox": true }),
        ));
        Ok(serde_json::json!({ "url": url, "sandbox": true }))
    })
    .await
    .map_err(|err| format!("browser_open_codex_visualization_reference task failed: {err}"))?
}

fn is_file_server_url(url: &str, port: u16) -> bool {
    Url::parse(url).is_ok_and(|url| {
        url.scheme() == "http"
            && url.port_or_known_default() == Some(port)
            && url.host_str().is_some_and(|host| {
                host == "127.0.0.1" || host == "localhost" || host.ends_with(".localhost")
            })
    })
}

#[cfg(target_os = "macos")]
fn open_in_os_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("failed to open externally: {err}"))
}

#[cfg(target_os = "linux")]
fn open_in_os_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("failed to open externally: {err}"))
}

#[cfg(target_os = "windows")]
fn open_in_os_browser(url: &str) -> Result<(), String> {
    // Avoid `cmd /C start`: Rust quotes argv by MSVCRT rules, but cmd.exe re-parses
    // `&|<>^` outside double quotes, so a URL like https://x/?a=1&b=2 would be split
    // (and the tail run as a separate command). Invoke the protocol handler directly
    // via rundll32 — no shell is involved, so the URL reaches the handler intact.
    std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("failed to open externally: {err}"))
}

#[tauri::command(async)]
fn list_claude_skills(state: tauri::State<'_, AppState>) -> Vec<adapters::claude::ClaudeSkill> {
    adapters::claude::list_skills(state.config())
}

// The list/refetch commands below are async on purpose, not because their
// reads are slow (each is a short clone under the model lock) but because sync
// commands run on the macOS main thread: the frontend calls them in bursts on
// every pane/agent/research event, exactly while backend threads (spawn
// binding, research settle/retirement, the persist snapshot) hold the model
// lock — so as sync commands they parked the main thread on that mutex and
// extended every research start/stop into a visible stall.
#[tauri::command]
async fn pane_program_resume_records(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<serde_json::Value, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.program_resume().records(&state, &pane_id))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_panes(state: tauri::State<'_, AppState>) -> Result<Vec<PaneInfo>, String> {
    state.list_panes()
}

#[tauri::command]
async fn list_groups(state: tauri::State<'_, AppState>) -> Result<Vec<GroupInfo>, String> {
    state.list_groups()
}

#[tauri::command]
fn list_research_workspaces(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<ResearchWorkspaceInfo>, String> {
    state
        .list_research_workspaces()?
        .into_iter()
        .map(|group| {
            let dependencies = state.research_workspace_dependencies(&group.id)?;
            Ok(ResearchWorkspaceInfo {
                available: std::path::Path::new(&group.dir).is_dir(),
                tree_count: dependencies.tree_count,
                group,
            })
        })
        .collect()
}

#[tauri::command]
async fn ensure_default_research_workspace_command(
    state: tauri::State<'_, AppState>,
) -> Result<GroupInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || ensure_default_research_workspace(&state))
        .await
        .map_err(|err| format!("ensure_default_research_workspace task failed: {err}"))?
}

#[tauri::command]
async fn research_workspace_create_pick(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<GroupInfo>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match pick_folder_dialog(&app, "Select a research folder")? {
            Some(path) => create_research_workspace(&state, None, path).map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(|err| format!("research_workspace_create_pick task failed: {err}"))?
}

#[tauri::command]
fn research_workspace_rename(
    state: tauri::State<'_, AppState>,
    workspace_id: String,
    name: Option<String>,
) -> Result<GroupInfo, String> {
    rename_research_workspace(&state, &workspace_id, name)
}

#[tauri::command]
async fn research_workspace_move_pick(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    workspace_id: String,
) -> Result<Option<GroupInfo>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match pick_folder_dialog(&app, "Select a new location for this research folder")? {
            Some(path) => move_research_workspace(&state, &workspace_id, path).map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(|err| format!("research_workspace_move_pick task failed: {err}"))?
}

#[tauri::command]
fn research_workspace_remove(
    state: tauri::State<'_, AppState>,
    workspace_id: String,
) -> Result<Vec<String>, String> {
    remove_research_workspace(&state, &workspace_id)
}

#[tauri::command(async)]
fn research_workspace_reveal(
    state: tauri::State<'_, AppState>,
    workspace_id: String,
) -> Result<(), String> {
    let workspace = state
        .list_research_workspaces()?
        .into_iter()
        .find(|workspace| workspace.id == workspace_id)
        .ok_or_else(|| format!("research workspace {workspace_id} was not found"))?;
    let path = std::path::Path::new(&workspace.dir);
    if !path.is_dir() {
        return Err(format!(
            "research folder '{}' is unavailable",
            workspace.dir
        ));
    }
    open_path_in_file_manager(path)
}

#[tauri::command]
async fn list_agents(state: tauri::State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    state.agent_views()
}

#[tauri::command]
fn list_shell_agent_jobs(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<ShellAgentJobInfo>, String> {
    state.list_shell_agent_jobs()
}

#[tauri::command(async)]
fn list_recent_sessions(
    state: tauri::State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<RecentSessionInfo>, String> {
    state.list_recent_sessions(limit.unwrap_or(12))
}

#[tauri::command]
async fn list_conversation_history(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<history::HistoryEntry>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || history::list(&state))
        .await
        .map_err(|err| format!("conversation history task failed: {err}"))?
}

#[tauri::command]
async fn list_directory_history(
    state: tauri::State<'_, AppState>,
    request: history::DirectoryHistoryRequest,
) -> Result<history::DirectoryHistoryPage, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || history::list_directory(&state, request))
        .await
        .map_err(|err| format!("directory history task failed: {err}"))?
}

#[tauri::command]
async fn read_history_transcript(
    state: tauri::State<'_, AppState>,
    history_id: String,
) -> Result<history::HistoryTranscript, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || history::read_transcript(&state, &history_id))
        .await
        .map_err(|err| format!("history transcript task failed: {err}"))?
}

#[tauri::command]
async fn launch_conversation_history(
    window: tauri::Window,
    recovery: Option<fork_directory::Recovery>,
    state: tauri::State<'_, AppState>,
    request: history::HistoryLaunchRequest,
) -> Result<PaneInfo, fork_directory::LaunchError> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        history::launch(&state, request, recovery, &window)
    })
    .await
    .map_err(|err| format!("history launch task failed: {err}"))?
}

#[tauri::command(async)]
fn list_turns(
    state: tauri::State<'_, AppState>,
    agent_id: Option<String>,
) -> Result<Vec<Turn>, String> {
    state.list_turns(agent_id.as_deref())
}

#[tauri::command]
async fn list_thread_graphs(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<thread_graph::ThreadGraph>, String> {
    // Blocking: reads every thread's graph snapshot (disk on a cache miss) and
    // graphs retain full transcript nodes, so the response serializes the
    // workspace's whole fork history. As a sync command this ran on the main
    // thread and each full refresh stalled the UI for the duration.
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.list_thread_graphs())
        .await
        .map_err(|err| format!("list_thread_graphs task failed: {err}"))?
}

#[tauri::command]
async fn get_thread_graph(
    state: tauri::State<'_, AppState>,
    thread_id: String,
    since: Option<u64>,
) -> Result<Option<thread_graph::GraphUpdate>, String> {
    // Blocking for the same reason as list_thread_graphs, scoped to one
    // thread: a long-running session's graph is still a large disk read and
    // serialization, and this refetch fires on every streaming turn burst.
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.thread_graph(&thread_id, since))
        .await
        .map_err(|err| format!("get_thread_graph task failed: {err}"))?
}

#[tauri::command]
async fn get_conversation_history_snapshot(
    state: tauri::State<'_, AppState>,
    snapshot_id: String,
) -> Result<Option<thread_graph::ConversationHistorySnapshot>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.conversation_history_snapshot(&snapshot_id))
        .await
        .map_err(|err| format!("get_conversation_history_snapshot task failed: {err}"))?
}

#[tauri::command]
async fn list_research_trees(
    state: tauri::State<'_, AppState>,
    include_archived: Option<bool>,
) -> Result<Vec<ResearchTreeSummary>, String> {
    if include_archived.unwrap_or(false) {
        state.list_research_trees_with_archived(true)
    } else {
        state.list_research_trees()
    }
}

#[tauri::command]
fn reorder_research_trees(
    state: tauri::State<'_, AppState>,
    workspace_id: String,
    archived: bool,
    tree_ids: Vec<String>,
) -> Result<(), String> {
    state.reorder_research_trees(&workspace_id, archived, tree_ids)
}

#[tauri::command]
fn list_research_folders(state: tauri::State<'_, AppState>) -> Result<ResearchFolderState, String> {
    state.research_folders()
}

#[tauri::command]
fn journal_append(
    state: tauri::State<'_, AppState>,
    entry: serde_json::Value,
) -> Result<bool, String> {
    state.append_journal_entry(entry)
}

#[tauri::command]
fn journal_restore(
    state: tauri::State<'_, AppState>,
    entry: serde_json::Value,
) -> Result<bool, String> {
    state.restore_journal_entry(entry)
}

#[tauri::command]
fn journal_update(
    state: tauri::State<'_, AppState>,
    id: String,
    entry: serde_json::Value,
) -> Result<bool, String> {
    state.update_journal_entry(&id, entry)
}

#[tauri::command]
fn journal_remove(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    state.remove_journal_entry(&id)
}

#[tauri::command]
async fn journal_fetch_tweet(id: String, token: String) -> Result<String, String> {
    journal::fetch_tweet_json(&id, &token).await
}

#[tauri::command]
fn set_research_folders(
    state: tauri::State<'_, AppState>,
    folders: ResearchFolderState,
) -> Result<ResearchFolderState, String> {
    state.set_research_folders(folders)
}

#[tauri::command]
async fn list_research_activity(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<ResearchNode>, String> {
    state.list_research_activity()
}

#[tauri::command]
async fn list_recent_research_queries(
    state: tauri::State<'_, AppState>,
    limit: Option<usize>,
    before: Option<RecentResearchQueryCursor>,
) -> Result<RecentResearchQueryPage, String> {
    state.list_recent_research_queries(limit.unwrap_or(50), before)
}

#[tauri::command]
async fn list_recent_activity(
    state: tauri::State<'_, AppState>,
    limit: Option<usize>,
    before: Option<journal::RecentActivityCursor>,
) -> Result<journal::RecentActivityPage, String> {
    state.list_recent_activity(limit.unwrap_or(50), before)
}

#[tauri::command]
async fn get_research_tree(
    state: tauri::State<'_, AppState>,
    tree_id: String,
) -> Result<ResearchTreeDetail, String> {
    state.research_tree(&tree_id)
}

fn fail_research_launch(state: &AppState, node_id: &str, pane_id: &str, error: String) -> String {
    match kill_pane(state, pane_id.to_string()) {
        Ok(()) => state.clear_last_closed_pane_for_pane(pane_id),
        Err(cleanup_error) => {
            eprintln!("qmux: failed to clean up unbound research pane {pane_id}: {cleanup_error}");
        }
    }
    let _ = state.fail_research_node(node_id, error.clone());
    error
}

/// A research run the user settled (cancelled) while its launch was still in
/// flight keeps its outcome — binding never resurrects it — but the launch has
/// produced a live pane nothing will ever retire: research panes are hidden
/// from the tab strip and the Cancel control is gone once the node is settled.
/// Reclaim it here, mirroring cancellation's own pane teardown.
fn reclaim_settled_research_launch(state: &AppState, node: &research::ResearchNode, pane_id: &str) {
    if !node.status.is_terminal() {
        return;
    }
    match kill_pane(state, pane_id.to_string()) {
        Ok(()) => state.clear_last_closed_pane_for_pane(pane_id),
        Err(err) => {
            if state.pane_exists(pane_id).unwrap_or(false) {
                eprintln!("qmux: failed to reclaim settled research pane {pane_id}: {err}");
            }
        }
    }
}

#[tauri::command]
async fn create_research_tree(
    state: tauri::State<'_, AppState>,
    request: CreateResearchTreeRequest,
) -> Result<ResearchTreeDetail, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Probe before inserting a tree or reserving an agent. The frontend
        // performs the same preflight before creating a default workspace, but
        // this backend guard also covers stale UI state and direct IPC callers.
        state
            .adapters()
            .ensure_ready_for_research(&request.adapter)?;
        // Admission holds the workspace-mutation guard so a concurrent folder
        // removal can't slip between validation and the node insert —
        // the spawn itself runs unguarded (it's slow, and the Queued node
        // already marks the workspace busy).
        let detail = {
            let _guard = workspace::lock_research_workspace_mutations()?;
            validate_launch_workspace(&state, Some(&request.group_id), LaunchOrigin::Research)?;
            state.create_research_tree(request)?
        };
        let root = detail
            .nodes
            .first()
            .cloned()
            .ok_or_else(|| "new research tree has no root node".to_string())?;
        let workspace = match state.research_workspace_for_node(&root.id) {
            Ok(workspace) => workspace,
            Err(err) => {
                let _ = state.fail_research_node(&root.id, err.clone());
                remove_unlaunched_research_tree(&state, &detail.tree.id);
                return Err(err);
            }
        };
        match launch_fresh_research_run(
            &state,
            &root.id,
            &workspace,
            &root.adapter,
            root.model.clone(),
            root.effort.clone(),
            root.prompt.clone(),
        ) {
            Ok(_) => state.research_tree(&detail.tree.id),
            Err(err) => {
                remove_unlaunched_research_tree(&state, &detail.tree.id);
                Err(err)
            }
        }
    })
    .await
    .map_err(|err| format!("create_research_tree task failed: {err}"))?
}

/// Maps a research node's reasoning effort onto the launching adapter's own
/// launch-option key. Adapters without a reasoning-effort option launch with
/// their defaults.
fn research_launch_options(adapter: &str, effort: Option<&str>) -> serde_json::Value {
    match (adapter, effort) {
        ("claude", Some(effort)) => serde_json::json!({ "effort": effort }),
        ("codex", Some(effort)) => serde_json::json!({ "reasoningEffort": effort }),
        _ => serde_json::Value::Null,
    }
}

fn launch_research_execution(
    state: &AppState,
    node: &research::ResearchNode,
    workspace: &workspace::GroupInfo,
    prompt: String,
    fork_from: Option<&workspace::AgentInfo>,
) -> Result<research::ResearchNode, String> {
    let prompt = match persistence::load_preferences(&state.config().workspace_root) {
        Ok(preferences) => research::prompt_with_research_launch_instruction(
            prompt,
            preferences.research_launch_instruction.as_deref(),
        ),
        Err(err) => {
            let _ = state.fail_research_node(&node.id, err.clone());
            return Err(err);
        }
    };
    if research_runtime::should_use_research_sdk(state, &node.adapter) {
        let resume = fork_from.and_then(|agent| agent.session_id.clone());
        return research_runtime::launch(
            state,
            node,
            workspace,
            prompt,
            resume,
            fork_from.is_some(),
        );
    }
    launch_fresh_research_pane(
        state,
        &node.id,
        workspace,
        &node.adapter,
        node.model.clone(),
        node.effort.clone(),
        prompt,
    )
}

/// Launches a fresh (non-forked) agent run for an admitted research node and
/// binds the resulting pane. Shared by root-run creation and document
/// follow-ups. On failure the node is failed and any spawned pane reclaimed;
/// tree-level rollback stays with the caller.
fn launch_fresh_research_run(
    state: &AppState,
    node_id: &str,
    workspace: &workspace::GroupInfo,
    adapter: &str,
    model: Option<String>,
    effort: Option<String>,
    prompt: String,
) -> Result<research::ResearchNode, String> {
    let _ = (adapter, model, effort);
    let node = state.research_node(node_id)?;
    launch_research_execution(state, &node, workspace, prompt, None)
}

fn launch_fresh_research_pane(
    state: &AppState,
    node_id: &str,
    workspace: &workspace::GroupInfo,
    adapter: &str,
    model: Option<String>,
    effort: Option<String>,
    prompt: String,
) -> Result<research::ResearchNode, String> {
    let options = research_launch_options(adapter, effort.as_deref());
    let spawn = SpawnAgentRequest {
        adapter_id: adapter.to_string(),
        prompt,
        group_id: Some(workspace.id.clone()),
        base_repo: Some(workspace.dir.clone()),
        base_ref: Some("HEAD".to_string()),
        cwd: None,
        model,
        initial_size: None,
        use_worktree: Some(false),
        options,
        parent_id: None,
        resume_session_id: None,
        fork_session: false,
    };
    match spawn_agent_pane(state, spawn) {
        Ok(pane) => {
            let association = pane
                .agent_id
                .as_deref()
                .and_then(|agent_id| state.agent(agent_id).ok().flatten())
                .ok_or_else(|| "research agent was not recorded after launch".to_string())
                .and_then(|agent| {
                    state
                        .bind_research_node_run(node_id, &agent, &pane.id)
                        .map(|node| (agent, node))
                });
            match association {
                Ok((agent, node)) => {
                    if node.status.is_terminal() {
                        // Cancelled while the spawn was in flight: the
                        // outcome stands and the pane is reclaimed, so
                        // there is nothing to announce.
                        reclaim_settled_research_launch(state, &node, &pane.id);
                    } else {
                        // Fresh spawns go through launch(), which emits no event
                        // (launcher spawns assume a frontend caller holds the
                        // pane). Nothing holds this one, so announce it or the
                        // pane never enters the frontend list: Background
                        // activity can't show it and "Open terminal" misses.
                        state.emit(events::QmuxEvent::new(
                            "agent.spawned",
                            Some(pane.id.clone()),
                            Some(agent.id.clone()),
                            serde_json::json!({
                                "agent": agent,
                                "pane": pane,
                                "source": "research",
                            }),
                        ));
                        state.schedule_research_startup_watchdog(agent.id.clone());
                    }
                    state.research_node(node_id)
                }
                Err(err) => Err(fail_research_launch(state, node_id, &pane.id, err)),
            }
        }
        Err(err) => {
            let _ = state.fail_research_node(node_id, err.clone());
            Err(err)
        }
    }
}

#[tauri::command]
async fn create_research_document(
    state: tauri::State<'_, AppState>,
    request: CreateResearchDocumentRequest,
) -> Result<ResearchTreeDetail, String> {
    let state = state.inner().clone();
    // Blocking: the document body is written to its response snapshot (fsync'd
    // file IO) before the records commit.
    tauri::async_runtime::spawn_blocking(move || {
        // Same admission as create_research_tree: the insert must be atomic
        // with the workspace checks or a concurrent folder removal could
        // detach the workspace out from under the new records. There is no
        // run to launch, so admission is the whole command.
        let _guard = workspace::lock_research_workspace_mutations()?;
        validate_launch_workspace(&state, Some(&request.group_id), LaunchOrigin::Research)?;
        state.create_research_document(request)
    })
    .await
    .map_err(|err| format!("create_research_document task failed: {err}"))?
}

#[tauri::command]
async fn export_pane_to_research(
    state: tauri::State<'_, AppState>,
    request: research::ExportPaneToResearchRequest,
) -> Result<ResearchTreeDetail, String> {
    let state = state.inner().clone();
    // Blocking: the export reads the source transcript (twice, for a stable
    // parse) and fsyncs the conversation snapshot.
    tauri::async_runtime::spawn_blocking(move || {
        // The slow work — transcript reads, sanitization, the snapshot write
        // — runs unguarded, like create_research_tree's spawn: only
        // admission needs atomicity with workspace mutations, and a failure
        // after prepare strands at most an orphan snapshot.
        let prepared = state.prepare_pane_export(&request.pane_id)?;
        let committed = {
            let _guard = workspace::lock_research_workspace_mutations()?;
            validate_launch_workspace(&state, Some(&request.group_id), LaunchOrigin::Research)
                .and_then(|_| state.commit_pane_export(&prepared, request.group_id, request.title))
        };
        if committed.is_err() {
            // Redundant after a commit-side admission failure (the removal is
            // idempotent), but validation failures never reach commit.
            state.discard_pane_export(&prepared);
        }
        committed
    })
    .await
    .map_err(|err| format!("export_pane_to_research task failed: {err}"))?
}

#[tauri::command]
async fn update_research_document(
    state: tauri::State<'_, AppState>,
    request: UpdateResearchDocumentRequest,
) -> Result<UpdateResearchDocumentResult, String> {
    let state = state.inner().clone();
    // Blocking: a body edit atomically replaces and fsyncs the durable response
    // snapshot before the in-memory metadata is announced. Serialize with
    // research-folder replacement/removal as well, or another window could
    // detach the tree after validation but before the edit commits.
    tauri::async_runtime::spawn_blocking(move || {
        let _workspace_guard = workspace::lock_research_workspace_mutations()?;
        state.update_research_document(request)
    })
    .await
    .map_err(|err| format!("update_research_document task failed: {err}"))?
}

#[tauri::command]
async fn read_markdown_document_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        research::read_markdown_document_file(std::path::Path::new(&path))
    })
    .await
    .map_err(|err| format!("read_markdown_document_file task failed: {err}"))?
}

/// Reads a pasted or Markdown transcript image as a data URL. The reader
/// confines paths to home and temporary directories and validates raster
/// type, regular-file status and size before returning content.
#[tauri::command]
async fn read_transcript_image(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        image_files::read_transcript_image(std::path::Path::new(&path))
    })
    .await
    .map_err(|err| format!("read_transcript_image task failed: {err}"))?
}

/// Persists a base64-encoded image pasted into a composer/queue and returns its
/// absolute path, so the prompt can reference it as `[Image: <path>]`.
#[tauri::command]
async fn save_pasted_image(data_base64: String, extension: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        image_files::save_pasted_image(&data_base64, &extension)
    })
    .await
    .map_err(|err| format!("save_pasted_image task failed: {err}"))?
}

/// The tree is committed before its root run launches so a crash mid-launch is
/// recoverable, but a root that never launched holds nothing durable. Leaving
/// it behind on a launch failure accumulated dead entries the caller could not
/// even identify — the command returns the error, not the tree id — while the
/// dialog keeps the prompt for a retry. Best-effort: if the removal itself
/// fails, the failed tree remains visible (and removable) in the sidebar.
fn remove_unlaunched_research_tree(state: &AppState, tree_id: &str) {
    if let Err(err) = state.remove_research_tree(tree_id) {
        eprintln!("qmux: failed to remove unlaunched research tree {tree_id}: {err}");
    }
}

#[tauri::command]
async fn get_research_node_content(
    state: tauri::State<'_, AppState>,
    node_id: String,
) -> Result<ResearchNodeContent, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut content = state.research_node_content(&node_id)?;
        // A corrupt or oversized snapshot must not wedge the node: fall back to
        // the transcript exactly as if no snapshot existed, keeping the read
        // failure only as diagnostic context if nothing else is viewable.
        let snapshot_error = match research::read_response_snapshot_with_revision(
            &state.config().workspace_root,
            &node_id,
        ) {
            Ok(Some(snapshot)) => {
                content.response_revision = Some(snapshot.revision);
                content.turns = snapshot.turns;
                return Ok(content);
            }
            Ok(None) => None,
            Err(err) => {
                eprintln!("qmux: unreadable research response snapshot {node_id}: {err}");
                Some(err)
            }
        };
        if content.node.transcript_path.is_some()
            && matches!(
                content.node.status,
                research::ResearchNodeStatus::Complete
                    | research::ResearchNodeStatus::Failed
                    | research::ResearchNodeStatus::Cancelled
            )
        {
            let ancestor_prompts = state
                .research_node_ancestor_prompts(&node_id)
                .unwrap_or_default();
            match research::load_transcript_response(
                state.adapters(),
                &content.node,
                &ancestor_prompts,
            ) {
                Ok(turns) => content.turns = turns,
                // No snapshot, no live turns, and the adapter transcript is
                // unreadable: return the node with the failure recorded rather
                // than erroring, which would wedge the workspace on a retry
                // loop that can never succeed and hide the node entirely.
                Err(err) if content.turns.is_empty() => {
                    content.source_error = Some(match snapshot_error {
                        Some(snapshot_error) => format!("{snapshot_error}; {err}"),
                        None => err,
                    });
                }
                Err(_) => {}
            }
        } else if content.turns.is_empty() {
            content.source_error = snapshot_error;
        }
        Ok(content)
    })
    .await
    .map_err(|err| format!("get_research_node_content task failed: {err}"))?
}

#[tauri::command]
async fn fork_research_node(
    state: tauri::State<'_, AppState>,
    parent_node_id: String,
    prompt: String,
    publication_proposal: Option<research::ResearchPublicationProposal>,
    query_anchor: Option<research::ResearchHighlightAnchor>,
    inline: Option<bool>,
) -> Result<ResearchNode, String> {
    let state = state.inner().clone();
    let inline = inline.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        if inline && publication_proposal.is_some() {
            return Err("community proposals become branches, not inline follow-ups".to_string());
        }
        // Same admission guard as create_research_tree: the Queued child must
        // be admitted atomically with the workspace checks, or a concurrent
        // folder removal could invalidate its workspace before the fork.
        let (parent, workspace, child) = {
            let _guard = workspace::lock_research_workspace_mutations()?;
            let parent = state.research_node(&parent_node_id)?;
            let workspace = state.research_workspace_for_node(&parent_node_id)?;
            validate_launch_workspace(&state, Some(&workspace.id), LaunchOrigin::Research)?;
            let child = match publication_proposal {
                Some(proposal) => {
                    state.create_research_child_for_proposal(&parent_node_id, prompt, proposal)?
                }
                None => {
                    state.create_research_child(&parent_node_id, prompt, query_anchor, inline)?
                }
            };
            (parent, workspace, child)
        };
        launch_research_child_run(&state, &parent, &workspace, &child)
    })
    .await
    .map_err(|err| format!("fork_research_node task failed: {err}"))?
}

/// Launches the run for an admitted (Queued) research child from its parent's
/// kind: document and conversation parents launch fresh runs that carry their
/// content as prompt context; run parents fork the parent's native session.
/// Shared by the fork command and retry, which relaunches a reset child
/// through the same dispatch. Every failure path settles the child as Failed
/// (reclaiming any spawned pane) before returning the error, exactly as the
/// fork command always did.
fn launch_research_child_run(
    state: &AppState,
    parent: &ResearchNode,
    workspace: &GroupInfo,
    child: &ResearchNode,
) -> Result<ResearchNode, String> {
    // A highlight-targeted follow-up sends the quoted passage with the
    // question. Only the sent prompt carries the quote — the child's
    // displayed prompt stays the bare question, which boundary matching
    // still finds as a normalized substring of the sent prompt.
    let question = match &child.query_anchor {
        Some(anchor) => research::query_followup_prompt(&anchor.exact, &child.prompt),
        None => child.prompt.clone(),
    };
    // Exhaustive on purpose: each kind must pick its launch path
    // explicitly, so a new kind (or lifting a refusal in
    // create_research_child) forces a decision here instead of falling
    // into the session-fork branch without a checkpoint.
    match parent.kind {
        research::ResearchNodeKind::Document => {
            // A document has no session to fork. Its follow-up launches a
            // fresh run whose prompt carries the document as context; the
            // child's displayed prompt stays the bare question (the
            // response boundary still matches it as a substring of the
            // sent prompt).
            let launch_prompt = state.research_document_followup_prompt(&parent.id, &question);
            let launch_prompt = match launch_prompt {
                Ok(launch_prompt) => launch_prompt,
                Err(err) => {
                    let _ = state.fail_research_node(&child.id, err.clone());
                    return Err(err);
                }
            };
            return launch_fresh_research_run(
                state,
                &child.id,
                workspace,
                &child.adapter,
                child.model.clone(),
                child.effort.clone(),
                launch_prompt,
            );
        }
        research::ResearchNodeKind::Conversation => {
            // An exported conversation is severed from its source session
            // — there is nothing to fork. Its follow-up launches a fresh
            // run whose prompt carries the serialized conversation as
            // context; the child's displayed prompt stays the bare
            // question (the response boundary still matches it as a
            // substring of the sent prompt).
            //
            // The bare prompt and the anchor go in unwrapped: an anchored
            // quote is conversation content, so the conversation prompt
            // builder wraps it itself with the tag neutralization the
            // serialized turns get, rather than taking the verbatim
            // `question` the other kinds share.
            let launch_prompt = state.research_conversation_followup_prompt(
                &parent.id,
                &child.prompt,
                child.query_anchor.as_ref(),
            );
            let launch_prompt = match launch_prompt {
                Ok(launch_prompt) => launch_prompt,
                Err(err) => {
                    let _ = state.fail_research_node(&child.id, err.clone());
                    return Err(err);
                }
            };
            return launch_fresh_research_run(
                state,
                &child.id,
                workspace,
                &child.adapter,
                child.model.clone(),
                child.effort.clone(),
                launch_prompt,
            );
        }
        research::ResearchNodeKind::Run => {}
    }
    let live_source = parent
        .agent_id
        .as_deref()
        .and_then(|agent_id| state.agent(agent_id).ok().flatten());
    let mut source = match live_source {
        Some(source) => source,
        None => {
            let session_id = match parent.native_session_id.clone() {
                Some(session_id) => session_id,
                None => {
                    let err =
                        "the parent research session has no native session id to fork".to_string();
                    let _ = state.fail_research_node(&child.id, err.clone());
                    return Err(err);
                }
            };
            AgentInfo {
                id: parent
                    .agent_id
                    .clone()
                    .unwrap_or_else(|| format!("research-source-{}", parent.id)),
                group_id: parent.group_id.clone(),
                adapter: parent.adapter.clone(),
                worktree_dir: parent.worktree_dir.clone(),
                branch: None,
                active_workspace: None,
                pane_id: None,
                orphaned_queue_pane_id: None,
                session_id: Some(session_id.clone()),
                transcript_path: parent.transcript_path.clone(),
                status: AgentStatus::Done,
                model: parent.model.clone(),
                effort: parent.effort.clone(),
                approval_mode: None,
                parent_id: None,
                fork_point: None,
                root_session_id: Some(session_id),
                thread_id: None,
                branch_id: None,
                native_leaf_id: None,
                paused: false,
                created_at: parent.created_at,
            }
        }
    };
    // Native checkpoints come from the parent run, but execution ownership
    // and cwd always come from the tree's current durable workspace.
    source.group_id = workspace.id.clone();
    source.worktree_dir = workspace.dir.clone();
    // The follow-up runs at the child's (inherited) effort, applied by the
    // adapter's fork path the same way `model` is re-applied.
    source.effort = child.effort.clone();
    if research_runtime::should_use_research_sdk(state, &child.adapter) {
        return launch_research_execution(state, child, workspace, question, Some(&source));
    }
    let question = match persistence::load_preferences(&state.config().workspace_root) {
        Ok(preferences) => research::prompt_with_research_launch_instruction(
            question,
            preferences.research_launch_instruction.as_deref(),
        ),
        Err(err) => {
            let _ = state.fail_research_node(&child.id, err.clone());
            return Err(err);
        }
    };
    match fork_agent_source(state, &source, false, Some(&question)) {
        Ok(pane) => {
            let association = pane
                .agent_id
                .as_deref()
                .and_then(|agent_id| state.agent(agent_id).ok().flatten())
                .ok_or_else(|| "forked research agent was not recorded".to_string())
                .and_then(|agent| state.bind_research_node_run(&child.id, &agent, &pane.id));
            match association {
                Ok(node) if node.status.is_terminal() => {
                    // Cancelled while the fork was in flight: keep the
                    // settled outcome, reclaim the fresh pane, and hand
                    // back the node as it stands after the teardown.
                    reclaim_settled_research_launch(state, &node, &pane.id);
                    state.research_node(&child.id)
                }
                Ok(node) => {
                    // Forks usually land in an already-trusted directory,
                    // but login/update gates are just as hook-invisible as
                    // the trust dialog — arm the same startup watchdog as
                    // fresh runs.
                    if let Some(agent_id) = node.agent_id.clone() {
                        state.schedule_research_startup_watchdog(agent_id);
                    }
                    Ok(node)
                }
                Err(err) => Err(fail_research_launch(state, &child.id, &pane.id, err)),
            }
        }
        Err(err) => {
            let _ = state.fail_research_node(&child.id, err.clone());
            Err(err)
        }
    }
}

/// Retries a Failed (or Cancelled) research run in place: the node keeps its
/// id and every launch input, is reset back to `Queued`, and relaunches
/// through the same machinery that launched it originally — a fresh spawn for
/// roots, the parent-kind dispatch for children. On a launch failure the node
/// settles as Failed again with the new error; unlike `create_research_tree`
/// there is no freshly created tree to roll back.
#[tauri::command]
async fn retry_research_node(
    state: tauri::State<'_, AppState>,
    node_id: String,
) -> Result<ResearchTreeDetail, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Same admission guard as create/fork: the node must flip back to
        // Queued atomically with the workspace checks, or a concurrent folder
        // removal could invalidate its workspace before the relaunch. The
        // reset itself refuses anything that is not a settled Failed/Cancelled
        // run (or that still holds a live pane), so a double-click cannot
        // relaunch twice.
        let node = {
            let _guard = workspace::lock_research_workspace_mutations()?;
            let node = state.research_node(&node_id)?;
            validate_launch_workspace(&state, Some(&node.group_id), LaunchOrigin::Research)?;
            state.reset_research_node_for_retry(&node_id)?
        };
        // Failures past this point must settle the re-queued node: leaving it
        // Queued would pin the tree as an active run nothing ever finishes.
        let workspace = match state.research_workspace_for_node(&node_id) {
            Ok(workspace) => workspace,
            Err(err) => {
                let _ = state.fail_research_node(&node_id, err.clone());
                return Err(err);
            }
        };
        let launch = match node.parent_node_id.as_deref() {
            None => launch_fresh_research_run(
                &state,
                &node.id,
                &workspace,
                &node.adapter,
                node.model.clone(),
                node.effort.clone(),
                node.prompt.clone(),
            ),
            Some(parent_id) => {
                let parent = match state.research_node(parent_id) {
                    Ok(parent) => parent,
                    Err(err) => {
                        let _ = state.fail_research_node(&node.id, err.clone());
                        return Err(err);
                    }
                };
                // The original fork required a completed parent; a parent that
                // has since been re-run (or whose checkpoint regressed) cannot
                // anchor the relaunch.
                if parent.status != research::ResearchNodeStatus::Complete {
                    let err = "research follow-ups require a completed parent response".to_string();
                    let _ = state.fail_research_node(&node.id, err.clone());
                    return Err(err);
                }
                launch_research_child_run(&state, &parent, &workspace, &node)
            }
        };
        launch?;
        state.research_tree(&node.tree_id)
    })
    .await
    .map_err(|err| format!("retry_research_node task failed: {err}"))?
}

#[tauri::command]
async fn cancel_research_node(
    state: tauri::State<'_, AppState>,
    node_id: String,
) -> Result<ResearchNode, String> {
    let state = state.inner().clone();
    // Blocking: cancellation kills the run's pane (process wait + teardown).
    tauri::async_runtime::spawn_blocking(move || state.cancel_research_node(&node_id))
        .await
        .map_err(|err| format!("cancel_research_node task failed: {err}"))?
}

#[tauri::command]
fn rename_research_tree(
    state: tauri::State<'_, AppState>,
    tree_id: String,
    title: String,
) -> Result<ResearchTree, String> {
    state.rename_research_tree(&tree_id, title)
}

#[tauri::command]
fn rename_research_node(
    state: tauri::State<'_, AppState>,
    node_id: String,
    title: String,
) -> Result<ResearchNode, String> {
    state.set_research_node_title(&node_id, title)
}

#[tauri::command]
async fn create_research_highlight(
    state: tauri::State<'_, AppState>,
    node_id: String,
    anchor: ResearchHighlightAnchor,
) -> Result<ResearchHighlight, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.create_research_highlight(&node_id, anchor))
        .await
        .map_err(|err| format!("research highlight task failed: {err}"))?
}

#[tauri::command]
async fn remove_research_highlight(
    state: tauri::State<'_, AppState>,
    node_id: String,
    highlight_id: String,
) -> Result<ResearchHighlight, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.remove_research_highlight(&node_id, &highlight_id)
    })
    .await
    .map_err(|err| format!("research highlight task failed: {err}"))?
}

#[tauri::command]
async fn remove_research_highlights(
    state: tauri::State<'_, AppState>,
    node_id: String,
    highlight_ids: Vec<String>,
) -> Result<Vec<ResearchHighlight>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.remove_research_highlights(&node_id, &highlight_ids)
    })
    .await
    .map_err(|err| format!("research highlight task failed: {err}"))?
}

#[tauri::command]
async fn mark_research_tree_viewed(
    state: tauri::State<'_, AppState>,
    tree_id: String,
) -> Result<ResearchTree, String> {
    state.mark_research_tree_viewed(&tree_id)
}

#[tauri::command]
fn archive_research_tree(
    state: tauri::State<'_, AppState>,
    tree_id: String,
) -> Result<ResearchTree, String> {
    state.archive_research_tree(&tree_id)
}

#[tauri::command]
fn restore_research_tree(
    state: tauri::State<'_, AppState>,
    tree_id: String,
) -> Result<ResearchTree, String> {
    state.restore_research_tree(&tree_id)
}

#[tauri::command]
fn remove_research_tree(state: tauri::State<'_, AppState>, tree_id: String) -> Result<(), String> {
    state.remove_research_tree(&tree_id)
}

#[tauri::command]
fn remove_research_branch(
    state: tauri::State<'_, AppState>,
    node_id: String,
) -> Result<ResearchBranchRemoval, String> {
    state.remove_research_branch(&node_id)
}

#[tauri::command]
fn list_agent_turn_queue(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<QueuedTurn>, String> {
    state.agent_queued_turns(&agent_id)
}

#[tauri::command(async)]
fn composer_snapshot(state: tauri::State<'_, AppState>) -> Result<state::ComposerSnapshot, String> {
    state.composer_snapshot()
}

// Async so it runs off the main thread: building the picker reads the head of
// up to 30 transcript files (and walks the Codex sessions tree), which froze
// the UI for the duration when run as a synchronous command.
#[tauri::command(async)]
fn list_agent_transcripts(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<TranscriptOption>, String> {
    list_agent_transcript_options(&state, &agent_id)
}

#[tauri::command(async)]
fn set_agent_transcript(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    path: Option<String>,
) -> Result<AgentInfo, String> {
    repoint_agent_transcript(&state, &agent_id, path.as_deref())
}

#[tauri::command]
async fn group_create(
    state: tauri::State<'_, AppState>,
    request: CreateGroupRequest,
) -> Result<GroupInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_group(&state, prepare_remote_group_request(&state, request)?)
    })
    .await
    .map_err(|err| format!("group_create task failed: {err}"))?
}

#[tauri::command]
fn group_remove(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    if state
        .group(&group_id)?
        .is_some_and(|group| group.scope != workspace::WorkspaceScope::Terminal)
    {
        return Err(
            "use the research workspace removal command for Research workspaces".to_string(),
        );
    }
    state.remove_group(&group_id)
}

#[tauri::command]
fn group_rename(
    state: tauri::State<'_, AppState>,
    group_id: String,
    name: Option<String>,
) -> Result<GroupInfo, String> {
    rename_group(&state, &group_id, name)
}

#[tauri::command]
fn group_reorder(
    state: tauri::State<'_, AppState>,
    group_ids: Vec<String>,
) -> Result<Vec<GroupInfo>, String> {
    state.reorder_groups(group_ids)
}

#[tauri::command]
fn group_set_collapsed(
    state: tauri::State<'_, AppState>,
    group_id: String,
    collapsed: bool,
) -> Result<GroupInfo, String> {
    set_group_collapsed(&state, &group_id, collapsed)
}

// Commands whose bodies can block for seconds or longer run on tokio's
// dedicated blocking pool (spawn_blocking, which grows to hundreds of threads)
// rather than as `(async)` sync bodies: the latter execute inline on the
// runtime's core workers (one per CPU), so a handful of concurrent git
// checkouts — or a folder picker parked open — could otherwise starve every
// other command, including pane writes and turn submits.
//
// The group-creation folder picker is split from creation itself so the
// frontend can compose directory sources — a picked local folder, or `~`
// for a remote group's home directory — before committing to the atomic
// create-with-shell command below.
#[tauri::command]
async fn group_pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        pick_folder_dialog(&app, "Select the group directory")
    })
    .await
    .map_err(|err| format!("group_pick_folder task failed: {err}"))?
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupWithInitialPane {
    group: GroupInfo,
    pane: PaneInfo,
}

/// Creates a group and its first shell pane as one operation. The two used to
/// be separate frontend round trips, which left a dead, empty group behind
/// whenever the first spawn failed; creation with a rollback keeps the pair
/// atomic from the frontend's point of view. The same transaction now covers
/// remote creation, where connection and tmux setup errors are common enough
/// that an empty half-created group would be especially confusing.
#[tauri::command]
async fn group_create_with_shell(
    state: tauri::State<'_, AppState>,
    dir: String,
    after_group_id: Option<String>,
    initial_size: Option<InitialPaneSize>,
    remote_id: Option<String>,
    remote_protocol: Option<RemoteClientProtocol>,
) -> Result<GroupWithInitialPane, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let group = create_group(
            &state,
            prepare_remote_group_request(
                &state,
                CreateGroupRequest {
                    remote_id,
                    name: None,
                    dir: Some(dir),
                    after_group_id,
                    base_repo: None,
                    base_ref: None,
                    remote: None,
                },
            )?,
        )?;
        // A remote group can start on a direct client instead (e.g. sftp);
        // ssh to the group's own remote falls back to its durable shell.
        let first_pane = match (remote_protocol, group.remote.as_ref()) {
            (Some(protocol), Some(remote)) => spawn_remote_client_pane(
                &state,
                initial_size,
                None,
                Some(&group.id),
                remote,
                protocol,
            ),
            _ => spawn_shell_pane(&state, initial_size, None, Some(&group.id)),
        };
        match first_pane {
            Ok(pane) => Ok(GroupWithInitialPane { group, pane }),
            Err(err) => {
                // Best-effort rollback; the spawn error is the one worth
                // surfacing even if the removal also fails.
                match state.remove_group(&group.id) {
                    Ok(()) => remove_pristine_group_scaffold(&group),
                    Err(remove_err) => {
                        eprintln!(
                            "qmux: failed to roll back group {} after its first shell failed to spawn: {remove_err}",
                            group.id
                        );
                    }
                }
                Err(err)
            }
        }
    })
    .await
    .map_err(|err| format!("group_create_with_shell task failed: {err}"))?
}

#[tauri::command]
async fn group_pick_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    group_id: String,
) -> Result<Option<GroupInfo>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match pick_folder_dialog(&app, "Select the group directory")? {
            Some(path) => set_group_dir(&state, &group_id, path).map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(|err| format!("group_pick_dir task failed: {err}"))?
}

#[tauri::command]
async fn spawn_shell(
    state: tauri::State<'_, AppState>,
    initial_size: Option<InitialPaneSize>,
    source_pane_id: Option<String>,
    group_id: Option<String>,
    remote_id: Option<String>,
    remote_protocol: Option<RemoteClientProtocol>,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        validate_launch_workspace(&state, group_id.as_deref(), LaunchOrigin::Terminal)?;
        let Some(remote_id) = remote_id.as_deref() else {
            return spawn_shell_pane(
                &state,
                initial_size,
                source_pane_id.as_deref(),
                group_id.as_deref(),
            );
        };
        let preferences = persistence::load_preferences(&state.config().workspace_root)?;
        let remote = state
            .config()
            .saved_remote_with(remote_id, &preferences.remotes)?;
        spawn_remote_client_pane(
            &state,
            initial_size,
            source_pane_id.as_deref(),
            group_id.as_deref(),
            &remote,
            remote_protocol.unwrap_or(RemoteClientProtocol::Ssh),
        )
    })
    .await
    .map_err(|err| format!("spawn_shell task failed: {err}"))?
}

fn pane_worktree_seed_cwd(
    state: &AppState,
    pane: &PaneInfo,
    group: &GroupInfo,
) -> Result<String, String> {
    if let Some(dir) = group_recoverable_dir(group.remote.as_ref(), &pane.cwd) {
        return Ok(dir.display().to_string());
    }
    if let Some(agent) = state.agent_by_pane(&pane.id)? {
        let candidate = agent
            .active_workspace
            .as_ref()
            .map(|workspace| workspace.cwd.as_str())
            .unwrap_or(agent.worktree_dir.as_str());
        if let Some(dir) = group_recoverable_dir(group.remote.as_ref(), candidate) {
            return Ok(dir.display().to_string());
        }
    }
    group_recoverable_dir(group.remote.as_ref(), &group.dir)
        .map(|dir| dir.display().to_string())
        .ok_or_else(|| "could not resolve a directory for this tab".to_string())
}

#[tauri::command]
fn suggest_pane_worktree_name(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<String, String> {
    let pane = state
        .list_panes()?
        .into_iter()
        .find(|candidate| candidate.id == pane_id)
        .ok_or_else(|| format!("pane {pane_id} was not found"))?;
    let group = validate_launch_workspace(&state, Some(&pane.group_id), LaunchOrigin::Terminal)?
        .ok_or_else(|| format!("workspace {} was not found", pane.group_id))?;
    Ok(suggested_shell_worktree_name(&group))
}

#[tauri::command]
async fn open_pane_worktree(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    worktree_name: String,
    initial_size: Option<InitialPaneSize>,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let pane = state
            .list_panes()?
            .into_iter()
            .find(|candidate| candidate.id == pane_id)
            .ok_or_else(|| format!("pane {pane_id} was not found"))?;
        let group =
            validate_launch_workspace(&state, Some(&pane.group_id), LaunchOrigin::Terminal)?
                .ok_or_else(|| format!("workspace {} was not found", pane.group_id))?;
        let host = host::for_group(group.remote.as_ref());
        let seed = pane_worktree_seed_cwd(&state, &pane, &group)?;
        let worktree = create_shell_worktree(&state, &host, &group, &seed, &worktree_name)?;
        let cwd = worktree
            .to_str()
            .ok_or_else(|| "worktree path is not valid UTF-8".to_string())?;
        spawn_shell_pane_at(
            &state,
            initial_size,
            Some(&pane.id),
            Some(&group.id),
            Some(cwd),
        )
    })
    .await
    .map_err(|err| format!("open_pane_worktree task failed: {err}"))?
}

fn repository_context(
    state: &AppState,
    pane_id: &str,
) -> Result<(PaneInfo, GroupInfo, host::Host, String), String> {
    let pane = state
        .list_panes()?
        .into_iter()
        .find(|candidate| candidate.id == pane_id)
        .ok_or_else(|| format!("pane {pane_id} was not found"))?;
    let group = validate_launch_workspace(state, Some(&pane.group_id), LaunchOrigin::Terminal)?
        .ok_or_else(|| format!("workspace {} was not found", pane.group_id))?;
    let host = host::for_group(group.remote.as_ref());
    let seed = pane_worktree_seed_cwd(state, &pane, &group)?;
    Ok((pane, group, host, seed))
}

#[tauri::command]
async fn pane_repository_inventory(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<RepositoryInventory, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (_, _, host, seed) = repository_context(&state, &pane_id)?;
        repository_inventory(&host, &seed)
    })
    .await
    .map_err(|err| format!("pane_repository_inventory task failed: {err}"))?
}

#[tauri::command]
async fn open_repository_worktree(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    path: String,
    initial_size: Option<InitialPaneSize>,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (pane, group, host, seed) = repository_context(&state, &pane_id)?;
        let inventory = repository_inventory(&host, &seed)?;
        if !inventory
            .worktrees
            .iter()
            .any(|worktree| worktree.path == path)
        {
            return Err("that worktree no longer exists; refresh and try again".to_string());
        }
        spawn_shell_pane_at(
            &state,
            initial_size,
            Some(&pane.id),
            Some(&group.id),
            Some(&path),
        )
    })
    .await
    .map_err(|err| format!("open_repository_worktree task failed: {err}"))?
}

#[tauri::command]
async fn open_repository_branch(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    full_ref: String,
    worktree_name: String,
    initial_size: Option<InitialPaneSize>,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (pane, group, host, seed) = repository_context(&state, &pane_id)?;
        let worktree =
            checkout_repository_branch(&state, &host, &group, &seed, &full_ref, &worktree_name)?;
        let cwd = worktree
            .to_str()
            .ok_or_else(|| "worktree path is not valid UTF-8".to_string())?;
        spawn_shell_pane_at(
            &state,
            initial_size,
            Some(&pane.id),
            Some(&group.id),
            Some(cwd),
        )
    })
    .await
    .map_err(|err| format!("open_repository_branch task failed: {err}"))?
}

#[tauri::command(async)]
fn use_login_shell_get(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(
        persistence::load_preferences(&state.config().workspace_root)?
            .use_login_shell
            .unwrap_or(true),
    )
}

#[tauri::command(async)]
fn use_login_shell_set(state: tauri::State<'_, AppState>, enabled: bool) -> Result<(), String> {
    persistence::update_preferences(&state.config().workspace_root, |preferences| {
        preferences.use_login_shell = Some(enabled);
    })
}

#[tauri::command(async)]
fn worktree_location_get(
    state: tauri::State<'_, AppState>,
) -> Result<persistence::WorktreeLocation, String> {
    Ok(
        persistence::load_preferences(&state.config().workspace_root)?
            .worktree_location
            .unwrap_or_default(),
    )
}

#[tauri::command(async)]
fn worktree_location_set(
    state: tauri::State<'_, AppState>,
    location: persistence::WorktreeLocation,
) -> Result<(), String> {
    persistence::update_preferences(&state.config().workspace_root, |preferences| {
        preferences.worktree_location = Some(location);
    })
}

/// Returns the stored research launch instruction (empty string when unset).
/// The backend owns this preference — see AppPreferences — because research
/// launch prompts are assembled on the Rust side.
#[tauri::command(async)]
fn research_launch_instruction_get(state: tauri::State<'_, AppState>) -> Result<String, String> {
    Ok(
        persistence::load_preferences(&state.config().workspace_root)?
            .research_launch_instruction
            .unwrap_or_default(),
    )
}

/// Persists the research launch instruction. An empty/whitespace value clears
/// it (launches send prompts unchanged); a value over the byte cap is refused.
#[tauri::command(async)]
fn research_launch_instruction_set(
    state: tauri::State<'_, AppState>,
    instruction: String,
) -> Result<(), String> {
    let instruction = research::sanitized_research_launch_instruction(&instruction)?;
    persistence::update_preferences(&state.config().workspace_root, move |preferences| {
        preferences.research_launch_instruction = instruction;
    })
}

#[tauri::command(async)]
fn research_sdk_harness_get(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(persistence::research_sdk_harness_enabled(
        &state.config().workspace_root,
    ))
}

#[tauri::command(async)]
fn research_sdk_harness_set(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    persistence::update_preferences(&state.config().workspace_root, move |preferences| {
        preferences.research_sdk_harness = enabled;
    })
}

#[tauri::command]
async fn agent_spawn(
    state: tauri::State<'_, AppState>,
    request: SpawnAgentRequest,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        validate_launch_workspace(&state, request.group_id.as_deref(), LaunchOrigin::Terminal)?;
        spawn_agent_pane(&state, request)
    })
    .await
    .map_err(|err| format!("agent_spawn task failed: {err}"))?
}

#[tauri::command]
async fn spawn_claude(
    state: tauri::State<'_, AppState>,
    request: SpawnClaudeRequest,
) -> Result<PaneInfo, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let request = request.into_agent_request();
        validate_launch_workspace(&state, request.group_id.as_deref(), LaunchOrigin::Terminal)?;
        spawn_agent_pane(&state, request)
    })
    .await
    .map_err(|err| format!("spawn_claude task failed: {err}"))?
}

/// Forks the session in `pane_id` into a new tab immediately after it and resumes it.
/// When `prompt` is set, it is submitted as the fork's launch message.
#[tauri::command]
async fn agent_fork(
    window: tauri::Window,
    recovery: Option<fork_directory::Recovery>,
    state: tauri::State<'_, AppState>,
    pane_id: String,
    use_worktree: bool,
    worktree_name: Option<String>,
    prompt: Option<String>,
    anchor: Option<MessageAnchor>,
) -> Result<PaneInfo, fork_directory::LaunchError> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source = state
            .agent_by_pane(&pane_id)?
            .ok_or_else(|| "no agent is running in this pane to fork".to_string())?;
        let group =
            validate_launch_workspace(&state, Some(&source.group_id), LaunchOrigin::Terminal)?
                .ok_or_else(|| "workspace not found".to_string())?;
        let destination = if group.is_remote() {
            None
        } else {
            fork_directory::resolve(
                &state,
                &source.id,
                &source.worktree_dir,
                use_worktree,
                recovery,
                &window,
            )?
        };
        // The native folder picker can stay open while a shell changes sessions.
        if destination.is_some()
            && !state.agent_by_pane(&pane_id)?.is_some_and(|current| {
                current.id == source.id
                    && current.session_id == source.session_id
                    && current.worktree_dir == source.worktree_dir
            })
        {
            return Err(fork_directory::LaunchError::Other(
                "The source session changed. Start the fork again.".into(),
            ));
        }
        fork_agent_in_shell(
            &state,
            &source,
            use_worktree,
            prompt.as_deref(),
            anchor.as_ref(),
            worktree_name.as_deref(),
            destination,
        )
        .map_err(Into::into)
    })
    .await
    .map_err(|err| format!("agent_fork task failed: {err}"))?
}

// pane_write and every agent turn-queue command below are `(async)` as a
// correctness requirement, not just latency: a submit holds the pane's send
// lock across native bridge calls that each hop to the main thread, so no
// synchronous (main-thread) command may ever contend for a send lock — see
// write_pane. This also keeps the 15ms submit-key delay off the main thread.
#[tauri::command(async)]
fn pane_write(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    data: String,
    paste: bool,
    submit: bool,
) -> Result<(), String> {
    write_pane(
        &state,
        PaneWriteOptions {
            pane_id,
            data,
            paste,
            submit,
        },
    )
}

/// Signals that the webview's listener for `pane_id` is live, flushing any
/// output the pane produced before the frontend was ready to receive it.
#[tauri::command(async)]
fn pane_attach(state: tauri::State<'_, AppState>, pane_id: String) -> Result<(), String> {
    attach_pane(&state, pane_id)
}

/// Marks the webview's qmux-event listener as live. Until this arrives (and
/// again after any page navigation clears it, see `on_page_load` below), the
/// native shortcut classifiers decline to consume chords: their events would
/// be dropped by Tauri with nobody subscribed, turning consumed keystrokes
/// into nothing.
#[tauri::command]
fn mark_events_listener_ready() {
    native_terminal::set_events_listener_ready(true);
}

/// Internal recovery escape hatch, intentionally kept out of the UI. Retain
/// the IPC command for explicit diagnostic use; automatic recovery also uses
/// the underlying reset helper. Clears latched input/reporting modes without
/// interrupting the running process or changing visible content. Async like
/// the other pane commands that take the scrollback I/O lock.
#[tauri::command(async)]
fn pane_reset_terminal_modes(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<(), String> {
    pty::reset_pane_terminal_modes(&state, &pane_id)
}

#[tauri::command]
fn pane_resize(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    resize_pane(&state, pane_id, cols, rows)
}

#[tauri::command]
async fn pane_activity(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<PaneActivity, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || inspect_pane_activity(&state, pane_id))
        .await
        .map_err(|err| format!("pane_activity task failed: {err}"))?
}

#[tauri::command]
fn pane_reconnect(state: tauri::State<'_, AppState>, pane_id: String) -> Result<(), String> {
    pty::check_remote_pane(&state, &pane_id, "manualRetry")
}

#[tauri::command]
async fn pane_kill(state: tauri::State<'_, AppState>, pane_id: String) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.close_pane_for_user(&pane_id))
        .await
        .map_err(|err| format!("pane_kill task failed: {err}"))?
}

/// Records that `pane_id` is now the focused pane. Fired by the frontend whenever
/// the active pane changes; feeds the recency signal that `group_spawn_cwd` uses to
/// pick a spawn directory. Best-effort and cheap (in-memory stamp, no persist).
#[tauri::command]
fn pane_activate(state: tauri::State<'_, AppState>, pane_id: String) {
    state.touch_pane_active(&pane_id);
}

#[tauri::command]
async fn pane_restore_last_closed(
    state: tauri::State<'_, AppState>,
) -> Result<Option<PaneInfo>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || recovery::restore_last_closed_pane(&state))
        .await
        .map_err(|err| format!("pane_restore_last_closed task failed: {err}"))?
}

#[tauri::command]
fn pane_rename(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    title: String,
) -> Result<PaneInfo, String> {
    state.rename_pane(&pane_id, title)
}

#[tauri::command]
fn pane_reorder(
    state: tauri::State<'_, AppState>,
    pane_ids: Vec<String>,
) -> Result<Vec<PaneInfo>, String> {
    state.reorder_panes(pane_ids)
}

#[tauri::command]
fn pane_set_layout(
    state: tauri::State<'_, AppState>,
    items: Vec<PaneLayoutEntry>,
) -> Result<Vec<PaneInfo>, String> {
    state.set_pane_layout(items)
}

#[tauri::command]
fn pane_move_to_group(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    target_group_id: String,
    items: Vec<PaneLayoutEntry>,
) -> Result<Vec<PaneInfo>, String> {
    state.move_pane_to_group(&pane_id, &target_group_id, items)
}

#[tauri::command]
fn pane_move_to_new_group(
    state: tauri::State<'_, AppState>,
    pane_id: String,
) -> Result<Vec<PaneInfo>, String> {
    state.move_pane_to_new_group(&pane_id)
}

#[tauri::command]
fn pane_place_after(
    state: tauri::State<'_, AppState>,
    pane_id: String,
    sibling_pane_id: String,
) -> Result<Vec<PaneInfo>, String> {
    state.place_pane_after(&pane_id, &sibling_pane_id)
}

#[tauri::command]
fn pane_splits_get(state: tauri::State<'_, AppState>) -> Result<Vec<PaneSplitInfo>, String> {
    state.pane_splits()
}

#[tauri::command]
fn pane_splits_set(
    state: tauri::State<'_, AppState>,
    splits: Vec<PaneSplitInfo>,
) -> Result<Vec<PaneSplitInfo>, String> {
    state.set_pane_splits(splits)
}

#[tauri::command(async)]
fn agent_submit_turn(
    state: tauri::State<'_, AppState>,
    request: SubmitAgentTurnRequest,
) -> Result<SubmitAgentTurnResult, String> {
    submit_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_queue_wait_turn(
    state: tauri::State<'_, AppState>,
    request: QueueWaitAgentTurnRequest,
) -> Result<SubmitAgentTurnResult, String> {
    queue_wait_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_queue_delivery_turn(
    state: tauri::State<'_, AppState>,
    request: QueueDeliveryAgentTurnRequest,
) -> Result<SubmitAgentTurnResult, String> {
    queue_delivery_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_remove_queued_turn(
    state: tauri::State<'_, AppState>,
    request: RemoveQueuedAgentTurnRequest,
) -> Result<RemoveQueuedAgentTurnResult, String> {
    remove_queued_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_reorder_queued_turn(
    state: tauri::State<'_, AppState>,
    request: ReorderQueuedAgentTurnRequest,
) -> Result<ReorderQueuedAgentTurnResult, String> {
    reorder_queued_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_move_queued_turn(
    state: tauri::State<'_, AppState>,
    request: MoveQueuedAgentTurnRequest,
) -> Result<MoveQueuedAgentTurnResult, String> {
    move_queued_agent_turn(&state, request)
}

#[tauri::command(async)]
fn agent_send_next_queued_turn(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    uncertain_turn_id: Option<String>,
) -> Result<SendNextQueuedAgentTurnResult, String> {
    if let Some(id) = uncertain_turn_id {
        return turn_queue::send_uncertain_turn(&state, &agent_id, &id);
    }
    send_next_queued_agent_turn(&state, &agent_id)
}

#[tauri::command(async)]
fn agent_debug_input(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    kind: AgentDebugInputKind,
) -> Result<(), String> {
    debug_agent_input(&state, &agent_id, kind)
}

#[tauri::command]
fn agent_delivery_debug(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<AgentDeliveryDebugInfo, String> {
    state.agent_delivery_debug(&agent_id)
}

#[tauri::command(async)]
fn agent_set_queued_turn_pause(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    index: usize,
    pause_after: bool,
    expected_data: Option<String>,
    expected_id: Option<String>,
) -> Result<Vec<QueuedTurn>, String> {
    let queued_turns = state.set_queued_turn_pause(
        &agent_id,
        index,
        pause_after,
        expected_data.as_deref(),
        expected_id.as_deref(),
    )?;
    if let Some(agent) = state.agent(&agent_id)? {
        state.emit(events::QmuxEvent::new(
            "agent.queued_turn_reordered",
            agent.pane_id.clone(),
            Some(agent.id),
            serde_json::json!({
                "pendingTurns": queued_turns.len(),
                "queuedTurns": queued_turns.clone(),
            }),
        ));
    }
    Ok(queued_turns)
}

#[tauri::command(async)]
fn agent_unpause(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<SendNextQueuedAgentTurnResult, String> {
    unpause_agent(&state, &agent_id)
}

#[tauri::command(async)]
fn agent_set_typing(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    typing: bool,
    document: String,
    sequence: u64,
) -> Result<SendNextQueuedAgentTurnResult, String> {
    set_agent_typing_for_document(&state, &agent_id, &document, sequence, typing)
}

#[tauri::command]
fn agent_typing_document(state: tauri::State<'_, AppState>) -> Result<String, String> {
    state.agent_typing_document()
}

#[tauri::command]
fn agent_set_draft(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    draft: String,
) -> Result<(), String> {
    state.set_agent_draft(&agent_id, draft)
}

#[tauri::command]
fn agent_get_draft(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<Option<String>, String> {
    state.agent_draft(&agent_id)
}

#[tauri::command]
fn interface_draft_get(
    state: tauri::State<'_, AppState>,
    key: String,
) -> Result<Option<String>, String> {
    state.interface_draft(&key)
}

#[tauri::command]
fn interface_draft_set(
    state: tauri::State<'_, AppState>,
    key: String,
    value: Option<String>,
) -> Result<(), String> {
    state.set_interface_draft(&key, value)
}

// Async like the turn-queue commands above, and for the same send-lock
// invariant: acknowledging releases waiters and clearing a working status
// routes through advance_after_idle — both can drain a queued turn into a
// pane, which takes its send lock.
#[tauri::command(async)]
fn agent_acknowledge(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    include_failed: bool,
) -> Result<AgentInfo, String> {
    acknowledge_agent(&state, &agent_id, include_failed)
}

#[tauri::command(async)]
fn agent_clear_working_status(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<serde_json::Value, String> {
    clear_agent_working_status(&state, &agent_id)?;
    state.agent_view(&agent_id)
}

#[tauri::command]
async fn worktree_status(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<WorktreeStatus, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || agent_worktree_status(&state, &agent_id))
        .await
        .map_err(|err| format!("worktree_status task failed: {err}"))?
}

#[tauri::command]
async fn worktree_remove(
    state: tauri::State<'_, AppState>,
    agent_id: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || remove_agent_worktree(&state, &agent_id))
        .await
        .map_err(|err| format!("worktree_remove task failed: {err}"))?
}

#[tauri::command]
async fn worktree_close_pane(
    state: tauri::State<'_, AppState>,
    agent_id: String,
    delete_worktree: bool,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        close_worktree_pane(&state, &agent_id, delete_worktree)
    })
    .await
    .map_err(|err| format!("worktree_close_pane task failed: {err}"))?
}

#[tauri::command]
fn app_confirm_exit(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.mark_exit_confirmed();
    app.exit(0);
    Ok(())
}

/// Whether the frontend has reported its first meaningful paint. Read by the
/// startup watchdog so it only force-shows the window when the frontend never
/// booted — not when the user has already seen the window and hidden it again.
static WINDOW_READY_REPORTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Default)]
struct InterfaceHealthState {
    generation: u64,
    acknowledged: bool,
    reload_claimed: bool,
}

/// Correlates native post-wake probes, document acknowledgements, compositor
/// failures, and the single reload they may request. Keeping the whole state
/// under one mutex makes the reload claim atomic with the generation check:
/// the Rust event-loop timeout and Swift snapshot timeout can race, but only
/// one of them can reload the current document.
struct InterfaceHealthTracker {
    state: std::sync::Mutex<InterfaceHealthState>,
}

impl InterfaceHealthTracker {
    const fn new() -> Self {
        Self {
            state: std::sync::Mutex::new(InterfaceHealthState {
                generation: 0,
                acknowledged: false,
                reload_claimed: false,
            }),
        }
    }

    fn begin(&self) -> u64 {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        state.generation = state.generation.wrapping_add(1);
        state.acknowledged = false;
        state.reload_claimed = false;
        state.generation
    }

    fn acknowledge(&self, generation: u64) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.generation != generation {
            return false;
        }
        state.acknowledged = true;
        true
    }

    fn cancel(&self) {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        state.generation = state.generation.wrapping_add(1);
        state.acknowledged = false;
        state.reload_claimed = false;
    }

    fn claim_unanswered_reload(&self, generation: u64) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.generation != generation || state.acknowledged || state.reload_claimed {
            return false;
        }
        state.reload_claimed = true;
        true
    }

    fn claim_reload(&self, generation: u64) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.generation != generation || state.reload_claimed {
            return false;
        }
        state.reload_claimed = true;
        true
    }

    /// True when a deferred reload retry for `generation` is still meaningful
    /// (same generation, not yet claimed, and still unanswered when required).
    fn reload_still_pending(&self, generation: u64, require_unanswered: bool) -> bool {
        let state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.generation != generation || state.reload_claimed {
            return false;
        }
        if require_unanswered && state.acknowledged {
            return false;
        }
        true
    }
}

static INTERFACE_HEALTH: InterfaceHealthTracker = InterfaceHealthTracker::new();
const INTERFACE_HEALTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

pub(crate) fn cancel_interface_health_probe() {
    INTERFACE_HEALTH.cancel();
}

#[tauri::command]
fn acknowledge_interface_health_probe(generation: u64) {
    let _ = INTERFACE_HEALTH.acknowledge(generation);
}

/// Called by AppKit after a wake, suspension gap, pressure recovery, or display
/// transition once qmux is visible. The native side separately snapshots
/// WKWebView to exercise the compositor; this event/ack round trip waits for
/// frontend animation frames and proves the document can still schedule paint.
#[cfg(desktop)]
pub(crate) fn begin_interface_health_probe(state: AppState) -> u64 {
    let generation = INTERFACE_HEALTH.begin();
    state.emit(events::QmuxEvent::new(
        "app.interface_health_probe",
        None,
        None,
        serde_json::json!({ "generation": generation }),
    ));
    std::thread::spawn(move || {
        std::thread::sleep(INTERFACE_HEALTH_TIMEOUT);
        request_unhealthy_interface_reload(
            state,
            generation,
            true,
            "frontend did not paint and acknowledge the interface recovery probe",
        );
    });
    generation
}

/// Called by the native WKWebView snapshot watchdog when the compositor fails
/// or never completes. Reload only the webview; PTYs and Ghostty surfaces stay
/// alive through the same reset path as the manual recovery command.
#[cfg(desktop)]
/// How long to wait before retrying a health-driven reload that was deferred
/// because the main window was unfocused, minimized, or hidden. Short enough
/// that returning to qmux recovers a hung document quickly; claim helpers
/// no-op if the generation was cancelled or already reloaded.
const INTERFACE_HEALTH_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(desktop)]
pub(crate) fn request_unhealthy_interface_reload(
    state: AppState,
    generation: u64,
    require_unanswered: bool,
    reason: &'static str,
) {
    let Some(app_handle) = state.app_handle() else {
        return;
    };
    let app_handle_on_main = app_handle.clone();
    let state_for_retry = state.clone();
    let _ = app_handle.run_on_main_thread(move || {
        // Child browsers make this a multi-webview window. Window eligibility
        // must not depend on Tauri considering it a WebviewWindow.
        let Some(window) = app_handle_on_main.get_window("main") else {
            return;
        };
        let eligible = window.is_visible().unwrap_or(false)
            && !window.is_minimized().unwrap_or(true)
            && window.is_focused().unwrap_or(false);
        if !eligible {
            // Do not claim the generation while ineligible — a later focus may
            // still need to reload. Reschedule only while the probe is still
            // open so an overnight unfocused window does not spin threads.
            if INTERFACE_HEALTH.reload_still_pending(generation, require_unanswered) {
                std::thread::spawn(move || {
                    std::thread::sleep(INTERFACE_HEALTH_RETRY_DELAY);
                    request_unhealthy_interface_reload(
                        state_for_retry,
                        generation,
                        require_unanswered,
                        reason,
                    );
                });
            }
            return;
        }
        let claimed = if require_unanswered {
            INTERFACE_HEALTH.claim_unanswered_reload(generation)
        } else {
            INTERFACE_HEALTH.claim_reload(generation)
        };
        if !claimed {
            return;
        }
        eprintln!("qmux: {reason}; reloading interface");
        reload_main_webview(&app_handle_on_main);
    });
}

/// Reveal the startup shell once, without stealing focus again when recovery
/// finishes or the interface reloads after the user hides the window.
#[tauri::command]
fn app_window_ready(app: tauri::AppHandle) -> Result<(), String> {
    if !WINDOW_READY_REPORTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        show_main_window(&app);
    }
    Ok(())
}

/// Keep the event loop alive until the recovery worker stops. The worker may
/// be waiting for a native terminal operation on this thread, so never join it.
fn handle_startup_exit(app: &tauri::AppHandle) -> bool {
    let Some(startup) = app.try_state::<startup::StartupState>() else {
        return false;
    };
    match startup.request_exit() {
        startup::StartupExit::Defer => true,
        startup::StartupExit::Exit => {
            if let Some(state) = app.try_state::<AppState>() {
                state.mark_exit_confirmed();
            }
            app.exit(0);
            true
        }
        startup::StartupExit::Confirm => false,
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Err(err) = show_hide_shortcut::show_qmux_window(app) {
        eprintln!("qmux: failed to show main window: {err}");
    }
}

/// Clears document-owned native routing without touching terminal sessions.
/// This is safe before the native host is initialized (the first page-load
/// callback can run before setup) and idempotent across an explicit reload plus
/// its ensuing PageLoadEvent::Started callback.
fn prepare_main_webview_reload(app: Option<&tauri::AppHandle>) {
    cancel_interface_health_probe();
    native_terminal::set_events_listener_ready(false);
    if let Some(app) = app {
        if let Some(startup) = app.try_state::<startup::StartupState>() {
            startup.interface_loading();
        }
        human_browser::reset_all(app);
        if let Some(state) = app.try_state::<AppState>() {
            match state.invalidate_agent_typing_document() {
                Ok(held) if !held.is_empty() => {
                    // Native delivery can wait on the main thread. Invalidate on
                    // this thread, but wake off-thread, without clearing again.
                    let state = state.inner().clone();
                    std::thread::spawn(move || {
                        turn_queue::resume_after_typing_holds(&state, held);
                    });
                }
                Ok(_) => {}
                Err(err) => eprintln!("qmux: failed to invalidate typing document: {err}"),
            }
        }
    }
    let _ = native_terminal::prepare_for_webview_reload();
}

#[cfg(desktop)]
fn reload_main_webview(app: &tauri::AppHandle) {
    prepare_main_webview_reload(Some(app));
    let Some(webview) = app.get_webview("main") else {
        eprintln!("qmux: cannot reload interface because the main webview is missing");
        return;
    };
    if let Err(err) = webview.reload() {
        eprintln!("qmux: failed to reload interface: {err}");
    }
}

/// Arms or releases the macOS wake lock. The frontend calls this whenever its
/// "prevent sleep" setting or the set of running agents changes.
#[tauri::command(async)]
fn app_set_prevent_sleep(guard: tauri::State<'_, SleepGuard>, active: bool) -> Result<(), String> {
    guard.set_active(active)
}

#[tauri::command(async)]
async fn generate_foundation_tab_title(message: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        title_generation::generate_foundation_title(&message)
    })
    .await
    .map_err(|err| format!("Apple Foundation Models task failed: {err}"))?
}

#[tauri::command(async)]
async fn generate_research_agent_title(
    state: tauri::State<'_, AppState>,
    node_id: String,
) -> Result<String, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let node = state.research_node(&node_id)?;
        if node.kind != research::ResearchNodeKind::Run {
            return Err("only research runs can generate model titles".to_string());
        }
        let workspace = state.research_workspace_for_node(&node_id)?;
        title_generation::generate_research_agent_title(state.config(), &node, &workspace)
    })
    .await
    .map_err(|err| format!("research title task failed: {err}"))?
}

pub(crate) fn ensure_rustls_crypto_provider() -> Result<(), String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    rustls::crypto::CryptoProvider::get_default()
        .map(|_| ())
        .ok_or_else(|| "failed to install the rustls ring crypto provider".to_string())
}

fn restore_startup_session(app: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    let startup = app.state::<startup::StartupState>();
    // Refuse to continue if the saved session exists but can't be read:
    // starting empty here would let the first save overwrite it with
    // nothing and no backup. Abort loudly (terminal + GUI) so a relaunch
    // after fixing the transient cause restores the session intact.
    state.preflight_persisted_state()?;
    if startup.quitting() {
        return Ok(());
    }
    // Sweep scratch files stranded by earlier processes that were killed
    // mid-save (most commonly the final persist racing process exit).
    // Backgrounded: it scans the state dir and only ever removes files
    // whose unique pid-tagged names no live save can be using, so it
    // doesn't need to gate window creation.
    {
        let workspace_root = state.config().workspace_root.clone();
        std::thread::spawn(move || {
            persistence::remove_stale_tmp_files(&workspace_root);
        });
    }
    // Restore persisted groups/agents/queues, then respawn recoverable
    // panes into fresh PTYs before the full interface mounts, so its first
    // list_panes() already sees the recovered session.
    let recovered_panes = state.restore_session();
    if startup.quitting() {
        return Ok(());
    }
    {
        let workspace_root = state.config().workspace_root.clone();
        let referenced = state
            .list_artifacts()
            .map(|artifacts| {
                artifacts
                    .into_iter()
                    .filter_map(|artifact| artifact.path.map(std::path::PathBuf::from))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let state = state.clone();
        std::thread::spawn(move || {
            remote_files::remove_orphaned(&workspace_root, &referenced);
            remote_preview::cleanup(&state);
        });
    }
    workspace::reconcile_imported_research_archives(state);
    // Recovery fell back to an empty session (state discarded to a .bak)
    // or dropped entries: say so in a dialog, since a Finder launch never
    // shows stderr and silent session loss looks like qmux ate the tabs.
    if let Some(warning) = state.take_recovery_warning() {
        notify_startup_warning(app, &warning);
    }
    // Muse and Cursor pane bindings hand a hook the pane's
    // control-socket token, and tokens are minted per process.
    // Every binding left on disk by the previous run is therefore
    // already useless — drop them before recovery writes fresh
    // ones for the panes that do come back.
    adapters::muse::clear_muse_bindings();
    adapters::cursor::clear_cursor_bindings();
    if startup.quitting() {
        return Ok(());
    }
    recovery::respawn_session(state, recovered_panes, &startup);
    if startup.quitting() {
        return Ok(());
    }
    // Re-level persisted nesting now that we know which panes actually
    // came back (exited panes are not respawned).
    state.normalize_pane_layout();
    // Keep failed recovery descriptors too: losing a local runtime does not
    // discard its history or a remote session that may still be running.
    if let Ok(keep_pane_ids) = state.pane_scrollback_keep_ids() {
        let workspace_root = state.config().workspace_root.clone();
        std::thread::spawn(move || {
            scrollback::remove_orphaned_scrollback(&workspace_root, &keep_pane_ids);
        });
    }
    state.finish_startup_restore();
    Ok(())
}

fn main() {
    ensure_rustls_crypto_provider().unwrap_or_else(|err| {
        eprintln!("{err}");
        std::process::exit(1);
    });
    match qmux_cli::run_cli_if_requested() {
        Ok(true) => return,
        Ok(false) => {}
        Err(err) => {
            let (message, exit_code) = qmux_cli::error_report(&err);
            eprintln!("{message}");
            std::process::exit(exit_code);
        }
    }

    let config = QmuxConfig::load().unwrap_or_else(|err| {
        eprintln!("{err}");
        std::process::exit(1);
    });
    let state = AppState::new(config);

    let exit_state = state.clone();

    let builder = tauri::Builder::default()
        // Registered first so a duplicate launch exits before setup() can steal the
        // control socket and respawn the persisted session alongside the running
        // instance. Instances are deduped per app identifier and user session; the
        // second launch hands off to this callback in the surviving process, which
        // just surfaces the existing window. (CLI subcommands returned above and
        // never get here, so `qmux open` etc. are unaffected.)
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(handle_global_shortcut)
                .build(),
        )
        .on_window_event({
            let state = state.clone();
            move |window, event| {
                if window.label() == "main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                    human_browser::reconcile_on_activation(window.app_handle());
                }
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    // Quick Launch and the assistant reader are extra documents.
                    // Closing either one must not run the app quit confirmation.
                    if window.label() == "global-task-launcher"
                        || assistant_reader::hides_on_close(window.label())
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    } else if handle_startup_exit(window.app_handle()) {
                        api.prevent_close();
                    } else if state.should_confirm_exit() {
                        api.prevent_close();
                        state.request_exit_confirmation();
                    }
                }
            }
        })
        .on_menu_event(handle_app_menu_event)
        // A page navigation (reload, dev HMR full-reload) tears down the old
        // document's qmux-event listener and all DOM-owned native routing.
        // Reset both so native shortcut classifiers stop consuming chords and
        // stale pointer/keyboard ownership cannot outlive the old document.
        .on_page_load(|webview, payload| {
            // The quick-launch webview has its own event subscription. Loading
            // or reloading it must not revoke the main document's native
            // terminal shortcut readiness.
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                prepare_main_webview_reload(Some(webview.app_handle()));
            }
        });

    // Registering this replaces Tauri's default WebContent termination handler,
    // so every webview must still be explicitly reloaded. The main document
    // additionally clears terminal routing first; quick launch has no native
    // terminal ownership to reset.
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let label = webview.label();
        eprintln!("qmux: WebContent process terminated for {label}; reloading");
        if label == "main" {
            prepare_main_webview_reload(Some(webview.app_handle()));
        }
        if let Err(err) = webview.reload() {
            eprintln!("qmux: failed to reload webview {label}: {err}");
        }
    });

    builder
        .setup({
            let state = state.clone();
            move |app| {
                // First thing, so the login-shell PATH probe (up to seconds under
                // heavy shell profiles) overlaps the rest of startup instead of
                // stalling the first recovered pane's spawn at the end of it.
                launch_path::warm_login_shell_path();
                state.begin_startup_restore();
                app.manage(state.clone());
                app.manage(startup::StartupState::default());
                app.manage(SleepGuard::default());
                state
                    .attach_app(app.handle().clone())
                    .map_err(std::io::Error::other)?;
                app.manage(human_browser::HumanBrowserManager::default());
                #[cfg(target_os = "macos")]
                if !native_terminal::available() {
                    return Err(std::io::Error::other(
                        "the native Ghostty terminal bridge failed to initialize",
                    )
                    .into());
                }
                #[cfg(target_os = "macos")]
                if let Some(window) = app.get_window("main") {
                    native_terminal::initialize(window.ns_view()?, state.clone())
                        .map_err(std::io::Error::other)?;
                }
                // Best-effort: if the menu tweak fails, ⌘W keeps its default
                // (window-closing) behavior and ⌘Q its instant-quit behavior rather
                // than aborting startup.
                if let Err(err) = customize_app_menu(app) {
                    eprintln!("qmux: failed to customize app menu: {err}");
                }
                app.manage(show_hide_shortcut::ShowHideShortcutState::default());
                show_hide_shortcut::init(app.handle(), &state.config().workspace_root);
                app.manage(global_task_launcher::GlobalTaskLauncherState::default());
                app.manage(assistant_reader::AssistantReaderState::default());
                global_task_launcher::create_window(app)?;
                global_task_launcher::init(app.handle(), &state.config().workspace_root);
                // On macOS, give the window an NSVisualEffectView so the sidebar can
                // read as a native, translucent source list (Finder/Mail/Xcode). The
                // frontend paints the content panes opaque and leaves the sidebar
                // column transparent, so the material only shows through there.
                #[cfg(target_os = "macos")]
                {
                    use window_vibrancy::{NSVisualEffectMaterial, apply_vibrancy};
                    if let Some(window) = app.get_window("main")
                        && let Err(err) =
                            apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, None)
                    {
                        eprintln!("qmux: failed to apply window vibrancy: {err}");
                    }
                }
                // Loopback static server for the browser overlay. Start before the
                // control socket so an early `qmux open` (or a transcript file link)
                // that races startup cannot hit "the file server is not running".
                // Best-effort: if it can't bind, the app still runs (file previews
                // just won't work until relaunch).
                match file_server::start_file_server(state.clone()) {
                    Ok(info) => state.set_file_server(info.port),
                    Err(err) => eprintln!("qmux: failed to start file server: {err}"),
                }
                app.manage(start_control_socket(state.clone()).map_err(std::io::Error::other)?);
                // Let WebKit paint and AppKit process input while disk reads,
                // shell initialization, and pane recovery run on a worker.
                let recovery_app = app.handle().clone();
                let recovery_state = state.clone();
                std::thread::spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        restore_startup_session(&recovery_app, &recovery_state)
                    })).unwrap_or_else(|_| Err("Session restoration failed unexpectedly. Quit and reopen qmux to try again.".into()));
                    if let Err(err) = &result { eprintln!("qmux: startup failed: {err}"); }
                    if recovery_app.state::<startup::StartupState>().finish(result) {
                        recovery_state.mark_exit_confirmed();
                        recovery_app.exit(0);
                    }
                });
                // Watchdog for the hidden-at-boot window: if the frontend fails
                // to boot (dev server down, bundle error) it can never call
                // app_window_ready, and an invisible app that must be force-quit
                // is worse than a blank window. Show it after a grace period.
                {
                    let app_handle = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(10));
                        if !WINDOW_READY_REPORTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                            let app_handle_on_main = app_handle.clone();
                            let _ = app_handle.run_on_main_thread(move || {
                                show_main_window(&app_handle_on_main);
                            });
                        }
                    });
                }
                updater::check_on_startup(app.handle());
                Ok(())
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_window_ready,
            startup::startup_progress,
            startup::app_interface_ready,
            startup::startup_quit,
            acknowledge_interface_health_probe,
            get_runtime_config,
            list_ssh_config_aliases,
            upsert_remote,
            delete_remote,
            probe_remote,
            probe_agent_adapters,
            launcher_adapter_preference_get,
            launcher_adapter_preference_set,
            openrouter_key_get,
            openrouter_key_set,
            openrouter_chat_completion,
            gemini_sidecar::side_branch_gemini_status,
            gemini_sidecar::side_branch_gemini_key_set,
            gemini_sidecar::side_branch_gemini_model_set,
            gemini_sidecar::side_branch_gemini_test,
            gemini_sidecar::side_branch_list,
            gemini_sidecar::side_branch_migrate_scope,
            gemini_sidecar::side_branch_create_and_send,
            gemini_sidecar::side_branch_send,
            gemini_sidecar::side_branch_retry,
            gemini_sidecar::side_branch_cancel,
            gemini_sidecar::side_branch_delete,
            publishing::publishing_auth_status,
            publishing::publishing_auth_begin,
            publishing::publishing_auth_poll,
            publishing::publishing_auth_disconnect,
            publishing::publishing_publish,
            publishing::publishing_sync,
            publishing::publishing_list,
            publishing::publishing_list_proposals,
            publishing::publishing_resolve_proposal,
            active_tab_get,
            active_tab_set,
            human_browser::human_browser_sync,
            human_browser::human_browser_destroy,
            human_browser::human_browser_hide_all,
            human_browser::human_browser_generation,
            human_browser::human_browser_snapshot,
            human_browser::human_browser_reload,
            human_browser::human_browser_navigate_history,
            open_external_url,
            browser_open_preview_external,
            artifact_preview_info,
            artifact_preview_configure,
            remote_preview_info,
            remote_preview_start,
            remote_preview_status,
            remote_preview_close,
            remote_file_download,
            browser_open_local_path,
            browser_confirm_local_preview,
            browser_open_terminal_path,
            browser_reveal_local_path,
            research_file_action,
            browser_open_local_path_external,
            browser_open_codex_inline_visualization,
            browser_open_codex_visualization_reference,
            artifact_list,
            artifact_remove,
            artifact_clear,
            artifact_restore,
            artifact_open_external,
            artifact_reveal,
            artifact_file_url,
            prompt_library_list,
            prompt_library_save,
            prompt_library_delete,
            prompt_library_reveal,
            list_claude_skills,
            list_panes,
            control::pane_program_status,
            pane_program_resume_records,
            list_groups,
            list_research_workspaces,
            ensure_default_research_workspace_command,
            research_workspace_create_pick,
            research_workspace_rename,
            research_workspace_move_pick,
            research_workspace_remove,
            research_workspace_reveal,
            list_agents,
            list_shell_agent_jobs,
            list_recent_sessions,
            list_turns,
            list_conversation_history,
            list_directory_history,
            read_history_transcript,
            launch_conversation_history,
            list_thread_graphs,
            get_thread_graph,
            get_conversation_history_snapshot,
            list_research_trees,
            reorder_research_trees,
            list_research_folders,
            set_research_folders,
            journal_append,
            journal_restore,
            journal_update,
            journal_remove,
            journal_fetch_tweet,
            list_research_activity,
            list_recent_research_queries,
            list_recent_activity,
            get_research_tree,
            create_research_tree,
            create_research_document,
            export_pane_to_research,
            update_research_document,
            read_markdown_document_file,
            read_transcript_image,
            save_pasted_image,
            get_research_node_content,
            fork_research_node,
            retry_research_node,
            cancel_research_node,
            rename_research_tree,
            rename_research_node,
            create_research_highlight,
            remove_research_highlight,
            remove_research_highlights,
            mark_research_tree_viewed,
            archive_research_tree,
            restore_research_tree,
            remove_research_tree,
            remove_research_branch,
            list_agent_turn_queue,
            composer_snapshot,
            list_agent_transcripts,
            set_agent_transcript,
            group_create,
            group_remove,
            group_rename,
            group_reorder,
            group_set_collapsed,
            group_pick_folder,
            group_create_with_shell,
            group_pick_dir,
            spawn_shell,
            suggest_pane_worktree_name,
            open_pane_worktree,
            pane_repository_inventory,
            open_repository_worktree,
            open_repository_branch,
            use_login_shell_get,
            use_login_shell_set,
            research_launch_instruction_get,
            research_launch_instruction_set,
            research_sdk_harness_get,
            research_sdk_harness_set,
            worktree_location_get,
            worktree_location_set,
            agent_spawn,
            spawn_claude,
            agent_fork,
            pane_write,
            pane_attach,
            pane_reset_terminal_modes,
            mark_events_listener_ready,
            pane_resize,
            pane_activity,
            pane_reconnect,
            pane_kill,
            pane_activate,
            pane_restore_last_closed,
            pane_rename,
            pane_reorder,
            pane_set_layout,
            pane_move_to_group,
            pane_move_to_new_group,
            pane_place_after,
            pane_splits_get,
            pane_splits_set,
            native_terminal_set_keyboard_owner,
            native_terminal_set_layout,
            native_terminal_set_stage_backstop,
            native_terminal_set_chrome_backstop,
            native_terminal_set_web_pointer_claimed,
            native_terminal_set_web_overlay_region,
            native_terminal_set_iframe_shortcut_fallback,
            native_terminal_set_browser_overlay_open,
            native_terminal_set_annotation_monitoring,
            native_terminal_focus,
            native_terminal_action,
            native_terminal_paste_approved_text,
            native_terminal_update_settings,
            native_terminal_seed_settings,
            native_terminal_theme_catalog,
            native_terminal_read_viewport_text,
            native_terminal_annotation_selection_snapshot,
            completion_sound_play,
            completion_sound_set,
            user_notifications::notification_permission_status,
            user_notifications::notification_request_permission,
            user_notifications::open_notification_settings,
            user_notifications::notification_log_get,
            user_notifications::notification_log_mark_read,
            user_notifications::notification_log_mark_all_read,
            user_notifications::notification_log_clear_all,
            user_notifications::notification_log_clear,
            agent_submit_turn,
            agent_queue_wait_turn,
            agent_queue_delivery_turn,
            agent_remove_queued_turn,
            agent_reorder_queued_turn,
            agent_move_queued_turn,
            agent_send_next_queued_turn,
            agent_debug_input,
            agent_delivery_debug,
            agent_set_queued_turn_pause,
            agent_unpause,
            agent_set_typing,
            agent_typing_document,
            agent_set_draft,
            agent_get_draft,
            interface_draft_get,
            interface_draft_set,
            agent_acknowledge,
            agent_clear_working_status,
            worktree_status,
            worktree_remove,
            worktree_close_pane,
            app_confirm_exit,
            app_set_prevent_sleep,
            generate_foundation_tab_title,
            generate_research_agent_title,
            menu_bar_set_visible,
            menu_bar_update,
            show_hide_shortcut_get,
            show_hide_shortcut_set,
            show_hide_shortcut_capture_set,
            global_task_launcher::global_task_launcher_hotkey_get,
            global_task_launcher::global_task_launcher_hotkey_set,
            global_task_launcher::global_task_launcher_open,
            global_task_launcher::global_task_launcher_dismiss,
            assistant_reader::assistant_reader_target,
            assistant_reader::open_assistant_reader,
        ])
        .build(tauri::generate_context!())
        .expect("error while building qmux")
        .run(move |app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, .. }
                if app_handle.try_state::<startup::StartupState>().is_some_and(|startup| {
                    match startup.request_exit() {
                        startup::StartupExit::Defer => true,
                        startup::StartupExit::Exit => { exit_state.mark_exit_confirmed(); false }
                        startup::StartupExit::Confirm => false,
                    }
                }) => { api.prevent_exit(); }
            tauri::RunEvent::ExitRequested { api, code, .. }
                if code != Some(tauri::RESTART_EXIT_CODE) && exit_state.should_confirm_exit() =>
            {
                api.prevent_exit();
                exit_state.request_exit_confirmation();
            }
            // The process is really terminating now (exit confirmed, or nothing to
            // confirm). Take down every pane's process tree so agent-spawned
            // descendants don't survive as orphans past quit.
            tauri::RunEvent::Exit => {
                // Freeze the on-disk session before touching the panes: killing them
                // makes every reader thread see PTY EOF and run the natural-exit
                // remove_pane path, and any of those persists that win the race with
                // process death would save the session with its tabs deleted.
                exit_state.finalize_persistence_for_exit();
                research_runtime::kill_all_sessions();
                pty::kill_all_panes(&exit_state);
                native_terminal::shutdown();
                // Stop the supervisor before touching the pathname. If we unlink
                // first, the watchdog can treat that as a missing socket and bind
                // a replacement while the process is dying.
                if let Some(runtime) =
                    app_handle.try_state::<control_socket::ControlSocketRuntime>()
                {
                    runtime.shutdown();
                } else if exit_state.owns_control_socket() {
                    let _ = std::fs::remove_file(&exit_state.config().socket_path);
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod interface_health_tests {
    use super::InterfaceHealthTracker;

    #[test]
    fn only_the_current_probe_can_be_acknowledged() {
        let tracker = InterfaceHealthTracker::new();
        let first = tracker.begin();
        let second = tracker.begin();

        assert!(!tracker.acknowledge(first));
        assert!(tracker.claim_unanswered_reload(second));
        assert!(!tracker.claim_reload(second));
        let third = tracker.begin();
        assert!(tracker.acknowledge(third));
        assert!(!tracker.claim_unanswered_reload(third));
    }

    #[test]
    fn cancellation_disarms_a_pending_probe() {
        let tracker = InterfaceHealthTracker::new();
        let generation = tracker.begin();

        tracker.cancel();

        assert!(!tracker.claim_reload(generation));
    }

    #[test]
    fn snapshot_and_event_loop_watchdogs_share_one_reload_claim() {
        let tracker = InterfaceHealthTracker::new();
        let generation = tracker.begin();

        assert!(tracker.claim_reload(generation));
        assert!(!tracker.claim_reload(generation));
        assert!(!tracker.claim_unanswered_reload(generation));
    }
}

#[cfg(test)]
mod remote_settings_tests {
    use super::{normalize_ui_remote, validate_ui_remote};
    use crate::config::SavedRemote;

    #[test]
    fn ui_remote_normalization_trims_optional_fields() {
        let remote = normalize_ui_remote(SavedRemote {
            host: "  user@devbox  ".to_string(),
            label: Some("  Dev box  ".to_string()),
            qmux_cli: Some("   ".to_string()),
            workspace_root: Some("  ~/.qmux/workspaces  ".to_string()),
            ..Default::default()
        });
        assert_eq!(remote.host, "user@devbox");
        assert_eq!(remote.label.as_deref(), Some("Dev box"));
        assert_eq!(remote.qmux_cli, None);
        assert_eq!(remote.workspace_root.as_deref(), Some("~/.qmux/workspaces"));
        validate_ui_remote("devbox", &remote).unwrap();
    }

    #[test]
    fn ui_remote_validation_rejects_ssh_options_and_relative_roots() {
        let mut remote = SavedRemote {
            host: "-oProxyCommand=bad".to_string(),
            ..Default::default()
        };
        assert!(validate_ui_remote("devbox", &remote).is_err());
        remote.host = "devbox".to_string();
        remote.workspace_root = Some("relative/workspaces".to_string());
        assert!(validate_ui_remote("devbox", &remote).is_err());
        assert!(validate_ui_remote("Dev Box", &SavedRemote::default()).is_err());
    }
}

#[cfg(test)]
mod local_os_action_tests {
    use super::{canonical_os_action_path, local_link_needs_preview, run_file_action};

    #[cfg(unix)]
    #[test]
    fn file_actions_report_child_failures_including_stderr() {
        let path = std::path::Path::new("/tmp/report.csr");
        let error = run_file_action(
            std::process::Command::new("/bin/sh")
                .args(["-c", "echo 'No application can open this file' >&2; exit 1"]),
            path,
            "open",
        )
        .unwrap_err();
        assert!(error.contains("/tmp/report.csr"));
        assert!(error.contains("No application can open this file"));
        assert!(
            run_file_action(
                std::process::Command::new("/bin/sh").args(["-c", "exit 0"]),
                path,
                "reveal"
            )
            .is_ok()
        );
        assert!(
            run_file_action(
                std::process::Command::new("/bin/sh").args(["-c", "exit 2"]),
                path,
                "reveal"
            )
            .unwrap_err()
            .contains("exit status")
        );
        assert!(
            run_file_action(
                &mut std::process::Command::new("/nonexistent/qmux-opener"),
                path,
                "open"
            )
            .is_err()
        );
    }

    #[test]
    fn explicit_actions_resolve_files_outside_the_working_directory() {
        let root = std::env::temp_dir().join(format!(
            "qmux-os-action-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let cwd = root.join("project");
        let downloads = root.join("Downloads/AKA-Development-CI.Ro4SYd");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&downloads).unwrap();
        let file = downloads.join("AKA_Development_CI.csr");
        std::fs::write(&file, "test CSR").unwrap();
        let expected = file.canonicalize().unwrap();
        assert!(!local_link_needs_preview(&expected));
        let html = downloads.join("preview.html");
        std::fs::write(&html, "<p>preview</p>").unwrap();
        assert!(local_link_needs_preview(&html));
        let directory = downloads.join("directory.html");
        std::fs::create_dir(&directory).unwrap();
        assert!(!local_link_needs_preview(&directory));
        assert_eq!(
            canonical_os_action_path(file.to_str().unwrap(), Some(&cwd)).unwrap(),
            expected
        );
        assert_eq!(
            canonical_os_action_path(file.to_str().unwrap(), None).unwrap(),
            expected
        );
        assert_eq!(
            canonical_os_action_path(
                "../Downloads/AKA-Development-CI.Ro4SYd/AKA_Development_CI.csr",
                Some(&cwd)
            )
            .unwrap(),
            expected
        );
        assert!(canonical_os_action_path("missing.csr", Some(&cwd)).is_err());
        assert!(canonical_os_action_path("relative.csr", None).is_err());
        assert!(canonical_os_action_path("", Some(&cwd)).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod browser_preview_url_tests {
    use super::{file_server, validated_preview_url};

    #[test]
    fn accepts_only_the_live_loopback_file_server_origin() {
        let token = "a".repeat(64);
        let host = file_server::preview_hostname(&token);
        let preview = format!("http://{host}:8123/{token}/path/report.html#result");
        let parsed = validated_preview_url(&preview, 8123).unwrap();
        assert_eq!(parsed.path(), format!("/{token}/path/report.html"));
        assert_eq!(parsed.fragment(), Some("result"));
        for url in [
            format!("http://localhost:8123/{token}/file"),
            format!("http://other.localhost:8123/{token}/file"),
            format!("http://user@{host}:8123/{token}/file"),
            format!("http://{host}:5173/{token}/file"),
            format!("https://{host}:8123/{token}/file"),
        ] {
            assert!(validated_preview_url(&url, 8123).is_err(), "{url}");
        }
    }
}
