use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use crate::events::QmuxEvent;
use crate::state::AppState;

static APP_STATE: OnceLock<Mutex<Option<AppState>>> = OnceLock::new();
#[cfg(target_os = "macos")]
fn prepare_native_output(bytes: &[u8], replay: bool) -> std::borrow::Cow<'_, [u8]> {
    if replay {
        // Replies leave Ghostty through its IO thread after parsing returns.
        // Remove historical requests before enqueueing them instead of using
        // a timing flag around their eventual callbacks.
        std::borrow::Cow::Owned(crate::scrollback::sanitize_scrollback_replay(bytes))
    } else {
        std::borrow::Cow::Borrowed(bytes)
    }
}

#[cfg(target_os = "macos")]
const MAX_NATIVE_SCROLLBACK_ROWS: u32 = 50_000;

/// Main-thread delegate reports that need the model lock or the filesystem
/// (OSC title, cwd). They arrive on the AppKit main thread, and applying them
/// there parks the UI behind whatever backend thread currently holds the
/// model lock (persist snapshot, research launch/retire churn) — the same
/// stall `qmux_native_terminal_did_close`'s worker handoff already avoids. A
/// single draining worker preserves per-pane ordering and collapses bursts.
enum DeferredPaneReport {
    Title { pane_id: String, title: String },
    Cwd { pane_id: String, cwd: String },
}

impl DeferredPaneReport {
    fn pane_id(&self) -> &str {
        match self {
            DeferredPaneReport::Title { pane_id, .. } | DeferredPaneReport::Cwd { pane_id, .. } => {
                pane_id
            }
        }
    }

    /// A later report supersedes this one only when it carries the same fact
    /// for the same pane: a title never makes a cwd obsolete, or vice versa.
    fn superseded_by(&self, later: &DeferredPaneReport) -> bool {
        std::mem::discriminant(self) == std::mem::discriminant(later)
            && self.pane_id() == later.pane_id()
    }
}

/// Collapses a drained burst to the last report of each (pane, kind), keeping
/// the survivors in arrival order.
fn coalesce_deferred_reports(batch: Vec<DeferredPaneReport>) -> Vec<DeferredPaneReport> {
    let mut kept: Vec<DeferredPaneReport> = Vec::with_capacity(batch.len());
    for report in batch {
        kept.retain(|earlier| !earlier.superseded_by(&report));
        kept.push(report);
    }
    kept
}

static DEFERRED_REPORT_TX: std::sync::LazyLock<std::sync::mpsc::Sender<DeferredPaneReport>> =
    std::sync::LazyLock::new(|| {
        let (tx, rx) = std::sync::mpsc::channel::<DeferredPaneReport>();
        std::thread::spawn(move || {
            while let Ok(first) = rx.recv() {
                // Drain the burst before applying: a later report of the same
                // kind for the same pane supersedes an earlier one (last title,
                // last cwd). Kinds never supersede each other: an OSC 7
                // followed by an OSC 2 in one burst must keep the cwd.
                let mut batch = vec![first];
                while let Ok(report) = rx.try_recv() {
                    batch.push(report);
                }
                for report in coalesce_deferred_reports(batch) {
                    apply_deferred_pane_report(&report);
                }
            }
        });
        tx
    });

fn apply_deferred_pane_report(report: &DeferredPaneReport) {
    with_app_state(|state| match report {
        DeferredPaneReport::Title { pane_id, title } => {
            let event_title = match state.update_last_osc_title(pane_id, title) {
                Ok(title) => title.unwrap_or_default(),
                Err(err) => {
                    eprintln!("qmux: failed to record native title for pane {pane_id}: {err}");
                    // Persistence is best-effort. Preserve the pre-existing live
                    // behavior even if the model is temporarily unavailable; the
                    // frontend still applies its own sanitization.
                    title.clone()
                }
            };
            state.emit(QmuxEvent::new(
                "terminal.title_changed",
                Some(pane_id.clone()),
                None,
                serde_json::json!({ "title": event_title }),
            ));
        }
        DeferredPaneReport::Cwd { pane_id, cwd } => {
            if let Err(err) = state.update_pane_cwd(pane_id, cwd.clone()) {
                eprintln!("qmux: rejected native cwd update for pane {pane_id}: {err}");
            }
        }
    });
}
/// Whether the webview's qmux-event listener is live. The native shortcut
/// classifiers report a chord as "handled" — which makes Swift consume its
/// keyDown and keyUp — purely by emitting an event; while no listener exists
/// (startup, a page reload) that emit is dropped by Tauri and the chord would
/// be consumed and then do nothing. Set by the frontend once its subscription
/// resolves, cleared whenever the webview starts loading a page.
static EVENTS_LISTENER_READY: AtomicBool = AtomicBool::new(false);

pub fn set_events_listener_ready(ready: bool) {
    EVENTS_LISTENER_READY.store(ready, Ordering::Release);
}

fn events_listener_ready() -> bool {
    EVENTS_LISTENER_READY.load(Ordering::Acquire)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalLayout {
    pub pane_id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
    pub accepts_pointer_input: bool,
    /// Whether a pointer gesture may optimistically grant this pane the
    /// keyboard before React confirms the desired owner. False when the keyboard denial
    /// is hard policy (read-only research panes, blocked input) rather than a
    /// transient focus state.
    pub accepts_keyboard_claim: bool,
    pub defer_geometry: bool,
    /// Monotonic frontend revision. Stale invokes (revision ≤ last applied for
    /// this pane) are successful no-ops so out-of-order Tauri completions cannot
    /// shrink a surface after a newer layout already landed.
    pub revision: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalKeyboardOwnerUpdate {
    pub pane_id: Option<String>,
    pub revision: u64,
}

/// A DOM rectangle that keeps pointer events routed to the webview even where
/// it overlaps a native terminal surface (floating controls drawn over the
/// terminal). `visible: false` removes the region.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWebOverlayRegion {
    pub region_id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalSettings {
    pub pane_id: String,
    pub revision: u64,
    pub font_size: f64,
    pub font_family: String,
    pub letter_spacing: f64,
    pub line_height: f64,
    pub cursor_blink: bool,
    pub cursor_style: String,
    pub scrollback_rows: u32,
    pub scroll_on_user_input: bool,
    pub scroll_sensitivity: f64,
    pub copy_on_select: bool,
    pub selection_clear_on_copy: bool,
    pub theme_name: String,
}

/// A settings snapshot not bound to any pane. Seeded by the frontend at
/// startup and on every settings change so Swift can create a new pane's
/// Ghostty surface immediately at creation time instead of holding it back
/// until that pane's first per-pane settings update arrives.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalSeedSettings {
    pub revision: u64,
    pub font_size: f64,
    pub font_family: String,
    pub letter_spacing: f64,
    pub line_height: f64,
    pub cursor_blink: bool,
    pub cursor_style: String,
    pub scrollback_rows: u32,
    pub scroll_on_user_input: bool,
    pub scroll_sensitivity: f64,
    pub copy_on_select: bool,
    pub selection_clear_on_copy: bool,
    pub theme_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AppShortcutCommand {
    FontZoomIn,
    FontZoomOut,
    FontZoomReset,
    FocusTab(u8),
    HomeOrCycleAdapter,
    ToggleSidebarMode,
    CyclePaneTab(i8),
    CycleAllTab(i8),
    MoveSidebarItem(i8),
    OpenSettings,
    OpenCommandPalette,
    OpenConversationHistory,
    ToggleLeftSidebar,
    ToggleRightBar,
    FocusFollowups,
    OpenFolderMenu,
    ToggleBrowser,
    ToggleTranscriptOrBrowser,
    ToggleTerminalExpanded,
    SplitPaneBelow,
    SplitPaneRight,
    RestoreClosedPane,
    ClosePane,
    NewGroup,
    NewPane,
}

impl AppShortcutCommand {
    fn event_fields(self) -> (&'static str, Option<u8>) {
        match self {
            Self::FontZoomIn => ("fontZoomIn", None),
            Self::FontZoomOut => ("fontZoomOut", None),
            Self::FontZoomReset => ("fontZoomReset", None),
            Self::FocusTab(index) => ("focusTab", Some(index)),
            Self::HomeOrCycleAdapter => ("homeOrCycleAdapter", None),
            Self::ToggleSidebarMode => ("toggleSidebarMode", None),
            Self::CyclePaneTab(-1) => ("cyclePaneTabPrevious", None),
            Self::CyclePaneTab(_) => ("cyclePaneTabNext", None),
            Self::CycleAllTab(-1) => ("cycleAllTabPrevious", None),
            Self::CycleAllTab(_) => ("cycleAllTabNext", None),
            Self::MoveSidebarItem(-1) => ("moveSidebarItemUp", None),
            Self::MoveSidebarItem(_) => ("moveSidebarItemDown", None),
            Self::OpenSettings => ("openSettings", None),
            Self::OpenCommandPalette => ("openCommandPalette", None),
            Self::OpenConversationHistory => ("openConversationHistory", None),
            Self::ToggleLeftSidebar => ("toggleLeftSidebar", None),
            Self::ToggleRightBar => ("toggleRightBar", None),
            Self::FocusFollowups => ("focusFollowups", None),
            Self::OpenFolderMenu => ("openFolderMenu", None),
            Self::ToggleBrowser => ("toggleBrowser", None),
            Self::ToggleTranscriptOrBrowser => ("toggleTranscriptOrBrowser", None),
            Self::ToggleTerminalExpanded => ("toggleTerminalExpanded", None),
            Self::SplitPaneBelow => ("splitPaneBelow", None),
            Self::SplitPaneRight => ("splitPaneRight", None),
            Self::RestoreClosedPane => ("restoreClosedPane", None),
            Self::ClosePane => ("closePane", None),
            Self::NewGroup => ("newGroup", None),
            Self::NewPane => ("newPane", None),
        }
    }
}

fn classify_app_shortcut(
    key: &str,
    shift: bool,
    control: bool,
    option: bool,
    command: bool,
) -> Option<AppShortcutCommand> {
    let normalized_key = key.to_lowercase();
    let key = match normalized_key.as_str() {
        "{" => "[",
        "}" => "]",
        other => other,
    };

    if command && !control && option && !shift && (key == "arrowup" || key == "arrowdown") {
        return Some(AppShortcutCommand::MoveSidebarItem(if key == "arrowup" {
            -1
        } else {
            1
        }));
    }

    if command && !control && !option {
        if key == "+" || key == "=" {
            return Some(AppShortcutCommand::FontZoomIn);
        }
        if key == "-" && !shift {
            return Some(AppShortcutCommand::FontZoomOut);
        }
        if key == "0" && !shift {
            return Some(AppShortcutCommand::FontZoomReset);
        }
    }

    if command && !control && !option && !shift && key.len() == 1 {
        let digit = key.as_bytes()[0];
        if (b'1'..=b'9').contains(&digit) {
            return Some(AppShortcutCommand::FocusTab(digit - b'1'));
        }
    }
    if command && !control && !option && !shift && key == "n" {
        return Some(AppShortcutCommand::HomeOrCycleAdapter);
    }
    if command && !control && !option && shift && key == "h" {
        return Some(AppShortcutCommand::OpenConversationHistory);
    }
    if command && !control && !option && shift && key == "g" {
        return Some(AppShortcutCommand::ToggleLeftSidebar);
    }
    if command && !control && !option && shift && key == "l" {
        return Some(AppShortcutCommand::ToggleRightBar);
    }
    if command && !control && !option && shift && key == "r" {
        return Some(AppShortcutCommand::ToggleSidebarMode);
    }
    if !command && control && !option && key == "tab" {
        return Some(AppShortcutCommand::CyclePaneTab(if shift { -1 } else { 1 }));
    }
    if command && !control && !option && shift && (key == "[" || key == "]") {
        return Some(AppShortcutCommand::CycleAllTab(if key == "[" {
            -1
        } else {
            1
        }));
    }
    if command && !control && !option && !shift && key == "," {
        return Some(AppShortcutCommand::OpenSettings);
    }
    if command && !control && !option && shift && key == "enter" {
        return Some(AppShortcutCommand::ToggleTerminalExpanded);
    }
    // ⌘K is deliberately NOT classified here: with a terminal focused it stays
    // native (clear screen). The command palette binds it only for web targets,
    // in appShortcuts.ts.
    if command && !control && !option && shift && key == "b" {
        return Some(AppShortcutCommand::ToggleBrowser);
    }
    if command && !control && !option && shift && key == "e" {
        return Some(AppShortcutCommand::ToggleTranscriptOrBrowser);
    }
    // Research-surface commands, claimed even for a focused terminal so they
    // keep working on research-scoped live terminals. Ghostty binds neither
    // chord, so a terminal loses nothing (its AppKit layer swallows unbound
    // Command chords anyway); the frontend no-ops them outside research mode.
    if command && !control && !option && !shift && key == "j" {
        return Some(AppShortcutCommand::FocusFollowups);
    }
    if command && !control && !option && !shift && key == "o" {
        return Some(AppShortcutCommand::OpenFolderMenu);
    }
    if command && !control && !option && !shift && key == "d" {
        return Some(AppShortcutCommand::SplitPaneBelow);
    }
    if command && !control && !option && shift && key == "d" {
        return Some(AppShortcutCommand::SplitPaneRight);
    }
    if command && !control && !option && shift && key == "t" {
        return Some(AppShortcutCommand::RestoreClosedPane);
    }
    if command && !control && !option && shift && key == "n" {
        return Some(AppShortcutCommand::NewGroup);
    }
    if command && !control && !option && !shift && key == "w" {
        return Some(AppShortcutCommand::ClosePane);
    }
    if command && !control && !option && !shift && key == "t" {
        return Some(AppShortcutCommand::NewPane);
    }

    None
}

/// Native shortcut routing without a live terminal has web-target semantics.
/// In particular, Cmd-K opens qmux's palette there, while the terminal
/// classifier above must leave the same chord to Ghostty's clear-screen binding.
fn classify_web_app_shortcut(
    key: &str,
    shift: bool,
    control: bool,
    option: bool,
    command: bool,
) -> Option<AppShortcutCommand> {
    if command && !control && !option && !shift && key.eq_ignore_ascii_case("k") {
        return Some(AppShortcutCommand::OpenCommandPalette);
    }
    // Opening terminal expansion requires a terminal target. Healthy app DOM
    // controls handle restore themselves; browser pages must keep this chord.
    match classify_app_shortcut(key, shift, control, option, command) {
        Some(AppShortcutCommand::ToggleTerminalExpanded) => None,
        command => command,
    }
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
mod imp {
    use super::APP_STATE;
    use super::NativeTerminalKeyboardOwnerUpdate;
    use super::NativeTerminalLayout;
    use super::NativeTerminalSeedSettings;
    use super::NativeTerminalSettings;
    use super::NativeWebOverlayRegion;
    use crate::state::AppState;
    use std::ffi::{CString, c_char, c_void};
    use std::sync::Mutex;

    const IOSKELEY_MONO_FONTS: &[(&str, &[u8])] = &[
        (
            "regular",
            include_bytes!("../../src/assets/fonts/IoskeleyMonoTerm-Regular.ttf"),
        ),
        (
            "bold",
            include_bytes!("../../src/assets/fonts/IoskeleyMonoTerm-Bold.ttf"),
        ),
        (
            "italic",
            include_bytes!("../../src/assets/fonts/IoskeleyMonoTerm-Italic.ttf"),
        ),
        (
            "bold italic",
            include_bytes!("../../src/assets/fonts/IoskeleyMonoTerm-BoldItalic.ttf"),
        ),
    ];

    unsafe extern "C" {
        fn qmux_native_application_is_active() -> i32;
        fn qmux_native_application_activate() -> i32;
        fn qmux_native_completion_sound_play(system_name: *const c_char) -> i32;
        fn qmux_native_completion_sound_play_file(system_path: *const c_char) -> i32;
        fn qmux_native_completion_sound_play_data(
            name: *const c_char,
            bytes: *const u8,
            bytes_len: usize,
        ) -> i32;
        fn qmux_native_terminal_bridge_available() -> i32;
        fn qmux_native_terminal_register_font(bytes: *const u8, bytes_len: usize) -> i32;
        fn qmux_native_terminal_should_claim_web_app_shortcut(
            has_terminal_keyboard_owner: i32,
            responder_state: i32,
            iframe_fallback_eligible: i32,
        ) -> i32;
        fn qmux_native_terminal_should_claim_browser_escape(
            browser_overlay_open: i32,
            key: *const c_char,
            control: i32,
            option: i32,
            command: i32,
        ) -> i32;
        fn qmux_native_terminal_human_browser_defers_editable_sensitive_shortcut(
            key: *const c_char,
            shift: i32,
            control: i32,
            option: i32,
            command: i32,
        ) -> i32;
        fn qmux_native_terminal_should_forward_left_mouse_down_to_web(click_count: i32) -> i32;
        fn qmux_native_terminal_initialize(native_view: *mut c_void) -> i32;
        fn qmux_native_terminal_create_host_managed(
            pane_id: *const c_char,
            working_directory: *const c_char,
        ) -> i32;
        fn qmux_native_terminal_receive(
            pane_id: *const c_char,
            bytes: *const u8,
            bytes_len: usize,
        ) -> i32;
        fn qmux_native_terminal_is_ready_for_replay(pane_id: *const c_char) -> i32;
        fn qmux_native_terminal_remove(pane_id: *const c_char);
        fn qmux_native_terminal_set_stage_backstop(x: f64, y: f64, width: f64, height: f64) -> i32;
        fn qmux_native_terminal_set_chrome_backstop(
            sidebar_width: f64,
            red: f64,
            green: f64,
            blue: f64,
        ) -> i32;
        fn qmux_native_terminal_set_layout(
            pane_id: *const c_char,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: i32,
            accepts_pointer_input: i32,
            accepts_keyboard_claim: i32,
            defer_geometry: i32,
            revision: u64,
        ) -> i32;
        fn qmux_native_terminal_set_keyboard_owner(pane_id: *const c_char, revision: u64) -> i32;
        /// `mode`: 0 released, 1 gesture (retired on pointer-up), 2 overlay.
        fn qmux_native_terminal_set_web_pointer_claimed(mode: i32) -> i32;
        fn qmux_native_terminal_set_web_overlay_region(
            region_id: *const c_char,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: i32,
        ) -> i32;
        fn qmux_native_terminal_set_iframe_shortcut_fallback(active: i32) -> i32;
        fn qmux_native_terminal_set_browser_overlay_open(active: i32) -> i32;
        fn qmux_native_terminal_set_annotation_monitoring(
            pane_id: *const c_char,
            enabled: i32,
        ) -> i32;
        fn qmux_native_terminal_set_human_browser_webview(
            native_view: *mut c_void,
            active: i32,
        ) -> i32;
        fn qmux_native_terminal_set_human_browser_loading_background(
            native_view: *mut c_void,
            active: i32,
        ) -> i32;
        fn qmux_native_terminal_human_browser_history_state(native_view: *mut c_void) -> i32;
        fn qmux_native_terminal_apply_browser_surface(
            native_view: *mut c_void,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: i32,
            retire: i32,
        ) -> i32;
        fn qmux_native_terminal_prepare_for_webview_reload() -> i32;
        fn qmux_native_terminal_focus(pane_id: *const c_char) -> i32;
        fn qmux_native_terminal_send_text(pane_id: *const c_char, text: *const c_char) -> i32;
        fn qmux_native_terminal_submit(pane_id: *const c_char) -> i32;
        fn qmux_native_terminal_paste_approved_text(
            pane_id: *const c_char,
            text: *const u8,
            text_len: usize,
            include_captured_image: i32,
        ) -> i32;
        fn qmux_native_terminal_action(pane_id: *const c_char, action: *const c_char) -> i32;
        fn qmux_native_terminal_update_settings(
            pane_id: *const c_char,
            revision: u64,
            font_size: f64,
            font_family: *const c_char,
            letter_spacing: f64,
            line_height: f64,
            cursor_blink: i32,
            cursor_style: *const c_char,
            scrollback_rows: u32,
            scroll_on_user_input: i32,
            scroll_sensitivity: f64,
            copy_on_select: i32,
            selection_clear_on_copy: i32,
            theme_name: *const c_char,
        ) -> i32;
        fn qmux_native_terminal_seed_settings(
            revision: u64,
            font_size: f64,
            font_family: *const c_char,
            letter_spacing: f64,
            line_height: f64,
            cursor_blink: i32,
            cursor_style: *const c_char,
            scrollback_rows: u32,
            scroll_on_user_input: i32,
            scroll_sensitivity: f64,
            copy_on_select: i32,
            selection_clear_on_copy: i32,
            theme_name: *const c_char,
        ) -> i32;
        fn qmux_native_terminal_theme_catalog() -> *const c_char;
        fn qmux_native_terminal_read_viewport_text(pane_id: *const c_char) -> *mut c_char;
        fn qmux_native_terminal_annotation_selection_snapshot(
            pane_id: *const c_char,
        ) -> *mut c_char;
        fn qmux_native_terminal_free_string(pointer: *mut c_char);
        fn qmux_native_terminal_shutdown();
    }

    fn cstring(value: &str, label: &str) -> Result<CString, String> {
        CString::new(value).map_err(|_| format!("{label} contains an interior NUL byte"))
    }

    pub fn available() -> bool {
        // SAFETY: the function has no arguments or borrowed state and is linked
        // from the pinned QmuxNativeTerminal Swift package in build.rs.
        unsafe { qmux_native_terminal_bridge_available() == 1 }
    }

    pub fn application_is_active() -> bool {
        // SAFETY: the function has no borrowed state and synchronously reads
        // NSApplication.isActive on the main actor.
        unsafe { qmux_native_application_is_active() == 1 }
    }

    pub fn activate_application() -> Result<(), String> {
        // SAFETY: Swift performs activation on the main actor and retains any
        // state needed by its asynchronous Launch Services recovery request.
        if unsafe { qmux_native_application_activate() == 1 } {
            Ok(())
        } else {
            Err(
                "macOS rejected application activation and no app bundle is available for recovery"
                    .to_string(),
            )
        }
    }

    pub fn play_system_sound(system_name: &str) -> Result<(), String> {
        let system_name = cstring(system_name, "completion system sound name")?;
        // SAFETY: Swift copies the string synchronously and plays an allowlisted
        // NSSound name resolved by the Rust catalog on the main actor.
        if unsafe { qmux_native_completion_sound_play(system_name.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("completion sound was not recognized or could not be played".to_string())
        }
    }

    pub fn play_system_sound_file(system_path: &str) -> Result<(), String> {
        let system_path = cstring(system_path, "completion system sound path")?;
        // SAFETY: Swift copies the allowlisted path synchronously and loads the
        // OS-provided audio file on the main actor.
        if unsafe { qmux_native_completion_sound_play_file(system_path.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("completion system sound file could not be played".to_string())
        }
    }

    pub fn play_bundled_sound(name: &str, bytes: &[u8]) -> Result<(), String> {
        let name = cstring(name, "bundled completion sound name")?;
        // SAFETY: Swift copies the name and audio data synchronously before this
        // call returns, then caches the resulting NSSound on the main actor.
        if unsafe {
            qmux_native_completion_sound_play_data(name.as_ptr(), bytes.as_ptr(), bytes.len())
        } == 1
        {
            Ok(())
        } else {
            Err("bundled completion sound could not be played".to_string())
        }
    }

    pub fn should_claim_web_app_shortcut(
        has_terminal_keyboard_owner: bool,
        responder_state: i32,
        iframe_fallback_eligible: bool,
    ) -> bool {
        // SAFETY: all arguments are scalar values. Swift validates the
        // responder-state discriminant before exercising the pure routing
        // helper linked from the same package as the terminal bridge.
        unsafe {
            qmux_native_terminal_should_claim_web_app_shortcut(
                i32::from(has_terminal_keyboard_owner),
                responder_state,
                i32::from(iframe_fallback_eligible),
            ) == 1
        }
    }

    pub fn should_claim_browser_escape(
        browser_overlay_open: bool,
        key: &str,
        control: bool,
        option: bool,
        command: bool,
    ) -> bool {
        let Ok(key) = CString::new(key) else {
            return false;
        };
        // SAFETY: the key is a valid NUL-terminated string for the duration of
        // this pure routing probe and all remaining arguments are scalar.
        unsafe {
            qmux_native_terminal_should_claim_browser_escape(
                i32::from(browser_overlay_open),
                key.as_ptr(),
                i32::from(control),
                i32::from(option),
                i32::from(command),
            ) == 1
        }
    }

    pub fn human_browser_defers_editable_sensitive_shortcut(
        key: &str,
        shift: bool,
        control: bool,
        option: bool,
        command: bool,
    ) -> bool {
        let Ok(key) = CString::new(key) else {
            return false;
        };
        // SAFETY: the key is a valid NUL-terminated string for the duration of
        // the synchronous call and all remaining arguments are scalar values.
        unsafe {
            qmux_native_terminal_human_browser_defers_editable_sensitive_shortcut(
                key.as_ptr(),
                i32::from(shift),
                i32::from(control),
                i32::from(option),
                i32::from(command),
            ) == 1
        }
    }

    pub fn should_forward_left_mouse_down_to_web(click_count: i32) -> bool {
        // SAFETY: the argument is scalar and the linked Swift helper is pure.
        unsafe { qmux_native_terminal_should_forward_left_mouse_down_to_web(click_count) == 1 }
    }

    pub fn initialize(native_view: *mut c_void, state: AppState) -> Result<(), String> {
        if native_view.is_null() {
            return Err("Tauri returned a null native content view".to_string());
        }
        register_ioskeley_mono()?;
        // SAFETY: Tauri owns this NSView for the duration of the application and
        // Swift retains only a weak reference to its window plus a child view.
        if unsafe { qmux_native_terminal_initialize(native_view) } == 1 {
            let state_slot = APP_STATE.get_or_init(|| Mutex::new(None));
            *state_slot
                .lock()
                .map_err(|_| "native terminal state lock poisoned".to_string())? = Some(state);
            Ok(())
        } else {
            Err("failed to attach the native terminal host beneath WKWebView".to_string())
        }
    }

    pub(super) fn register_ioskeley_mono() -> Result<(), String> {
        for (style, font) in IOSKELEY_MONO_FONTS {
            // SAFETY: each buffer is compiled into the executable and therefore
            // remains valid for the process lifetime. Swift copies, parses, and
            // registers the Core Graphics font synchronously.
            if unsafe { qmux_native_terminal_register_font(font.as_ptr(), font.len()) } != 1 {
                return Err(format!(
                    "failed to register bundled Ioskeley Mono Term {style} font"
                ));
            }
        }
        Ok(())
    }

    pub fn create_host_managed(
        pane_id: &str,
        working_directory: Option<&str>,
    ) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        let working_directory = working_directory
            .map(|value| cstring(value, "working directory"))
            .transpose()?;
        let working_directory_ptr = working_directory
            .as_ref()
            .map_or(std::ptr::null(), |value| value.as_ptr());
        // SAFETY: Swift copies both strings synchronously before returning.
        if unsafe {
            qmux_native_terminal_create_host_managed(pane_id.as_ptr(), working_directory_ptr)
        } == 1
        {
            Ok(())
        } else {
            Err("failed to create the host-managed native terminal surface".to_string())
        }
    }

    pub fn receive(pane_id: &str, bytes: &[u8], replay: bool) -> Result<(), String> {
        let pane_id_c = cstring(pane_id, "pane id")?;
        let bytes = super::prepare_native_output(bytes, replay);
        // SAFETY: Swift copies the byte buffer synchronously before queueing it.
        let received = unsafe {
            qmux_native_terminal_receive(pane_id_c.as_ptr(), bytes.as_ptr(), bytes.len()) == 1
        };
        if received {
            Ok(())
        } else {
            Err("host-managed native terminal surface was not found".to_string())
        }
    }

    /// True once the pane's surface exists and has been fitted to a real
    /// (nonzero) frame, so replayed scrollback renders at the width the pane
    /// will actually keep instead of the zero-frame default grid.
    pub fn is_ready_for_replay(pane_id: &str) -> Result<bool, String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the string synchronously before returning.
        Ok(unsafe { qmux_native_terminal_is_ready_for_replay(pane_id.as_ptr()) } == 1)
    }

    pub fn remove(pane_id: &str) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the string synchronously before returning.
        unsafe { qmux_native_terminal_remove(pane_id.as_ptr()) };
        Ok(())
    }

    /// Positions the opaque terminal-colored backstop under the webview's
    /// terminal stage. Pane surfaces chase their DOM rects asynchronously, so
    /// the backstop is what shows through transient gaps (pane spawn,
    /// Home→pane switches, split-resize lag) instead of the window's vibrancy
    /// material.
    pub fn set_stage_backstop(x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
        if !x.is_finite()
            || !y.is_finite()
            || !width.is_finite()
            || !height.is_finite()
            || width < 0.0
            || height < 0.0
        {
            return Err("native terminal backstop has invalid geometry".to_string());
        }
        // SAFETY: scalar arguments are copied synchronously on the main actor.
        if unsafe { qmux_native_terminal_set_stage_backstop(x, y, width, height) } == 1 {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    /// Sets an opaque workspace background to the right of the sidebar, below
    /// the stage backstop and panes. This covers the window's vibrancy material
    /// when the transparent webview has no frame to display.
    pub fn set_chrome_backstop(
        sidebar_width: f64,
        red: f64,
        green: f64,
        blue: f64,
    ) -> Result<(), String> {
        if !sidebar_width.is_finite() || sidebar_width < 0.0 {
            return Err("native chrome backstop has invalid geometry".to_string());
        }
        if [red, green, blue]
            .iter()
            .any(|channel| !(0.0..=1.0).contains(channel))
        {
            return Err("native chrome backstop has an invalid color".to_string());
        }
        // SAFETY: scalar arguments are copied synchronously on the main actor.
        if unsafe { qmux_native_terminal_set_chrome_backstop(sidebar_width, red, green, blue) } == 1
        {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    pub fn set_layout(layout: NativeTerminalLayout) -> Result<(), String> {
        if !layout.x.is_finite()
            || !layout.y.is_finite()
            || !layout.width.is_finite()
            || !layout.height.is_finite()
            || layout.width < 0.0
            || layout.height < 0.0
        {
            return Err("native terminal layout contains invalid geometry".to_string());
        }
        let pane_id = cstring(&layout.pane_id, "pane id")?;
        // SAFETY: Swift copies the string and scalar layout synchronously.
        let success = unsafe {
            qmux_native_terminal_set_layout(
                pane_id.as_ptr(),
                layout.x,
                layout.y,
                layout.width,
                layout.height,
                i32::from(layout.visible),
                i32::from(layout.accepts_pointer_input),
                i32::from(layout.accepts_keyboard_claim),
                i32::from(layout.defer_geometry),
                layout.revision,
            )
        };
        if success == 1 {
            Ok(())
        } else {
            Err(format!(
                "native terminal pane {} was not found",
                layout.pane_id
            ))
        }
    }

    pub fn set_keyboard_owner(update: NativeTerminalKeyboardOwnerUpdate) -> Result<(), String> {
        let pane_id = update
            .pane_id
            .as_deref()
            .map(|pane_id| cstring(pane_id, "pane id"))
            .transpose()?;
        // SAFETY: Swift copies the optional string and scalar revision
        // synchronously on the main actor before returning.
        if unsafe {
            qmux_native_terminal_set_keyboard_owner(
                pane_id
                    .as_ref()
                    .map_or(std::ptr::null(), |pane_id| pane_id.as_ptr()),
                update.revision,
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal host rejected the keyboard owner update".to_string())
        }
    }

    pub fn set_web_pointer_claimed(claimed: bool, sticky: bool) -> Result<(), String> {
        // SAFETY: the scalar is copied synchronously on the main actor.
        if unsafe {
            qmux_native_terminal_set_web_pointer_claimed(super::web_pointer_claim_mode(
                claimed, sticky,
            ))
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    /// Marks whether DOM focus sits inside a cross-document iframe (the
    /// browser overlay's page). While set, the native key monitor claims
    /// recognized ⌘ app shortcuts even though the responder is a healthy
    /// WKWebView descendant — the host document's window-level handlers never
    /// see keys typed into a framed document.
    pub fn set_iframe_shortcut_fallback(active: bool) -> Result<(), String> {
        // SAFETY: the scalar is copied synchronously on the main actor.
        if unsafe { qmux_native_terminal_set_iframe_shortcut_fallback(i32::from(active)) } == 1 {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    pub fn set_browser_overlay_open(active: bool) -> Result<(), String> {
        // SAFETY: the scalar is copied synchronously on the main actor.
        if unsafe { qmux_native_terminal_set_browser_overlay_open(i32::from(active)) } == 1 {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    pub fn set_annotation_monitoring(pane_id: &str, enabled: bool) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the string and scalar synchronously on main.
        if unsafe {
            qmux_native_terminal_set_annotation_monitoring(pane_id.as_ptr(), i32::from(enabled))
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal pane was not found".to_string())
        }
    }

    /// Registers the separately hosted WKWebView used by human-browser mode.
    /// Its descendants need native app-shortcut routing because they are not
    /// part of the privileged application's DOM responder tree.
    pub fn set_human_browser_webview(native_view: *mut c_void, active: bool) -> Result<(), String> {
        if active && native_view.is_null() {
            return Err("human browser native view is null".to_string());
        }
        // SAFETY: Tauri owns the WKWebView for the duration of this synchronous
        // call. Swift stores it weakly and never assumes ownership of it.
        if unsafe { qmux_native_terminal_set_human_browser_webview(native_view, i32::from(active)) }
            == 1
        {
            Ok(())
        } else {
            Err("native terminal host rejected the human browser webview".to_string())
        }
    }

    /// Temporarily replaces WKWebView's white under-page canvas while an
    /// external document is between navigations. The Swift host resolves the
    /// live terminal theme; clearing this after load restores ordinary browser
    /// rendering for pages whose root background is transparent.
    pub fn set_human_browser_loading_background(
        native_view: *mut c_void,
        active: bool,
    ) -> Result<(), String> {
        if native_view.is_null() {
            return Err("human browser native view is null".to_string());
        }
        // SAFETY: Tauri owns the WKWebView for this synchronous call, and Swift
        // changes only its public underPageBackgroundColor property.
        if unsafe {
            qmux_native_terminal_set_human_browser_loading_background(
                native_view,
                i32::from(active),
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal host rejected the human browser background update".to_string())
        }
    }

    pub fn human_browser_history_state(native_view: *mut c_void) -> u8 {
        if native_view.is_null() {
            return 0;
        }
        // SAFETY: Tauri owns the WKWebView for this synchronous query. Swift
        // reads only WebKit's navigation-list state on the main actor.
        unsafe { qmux_native_terminal_human_browser_history_state(native_view) }.clamp(0, 3) as u8
    }

    pub fn apply_browser_surface(
        native_view: *mut c_void,
        bounds: [f64; 4],
        visible: bool,
        retire: bool,
    ) -> Result<(), String> {
        // SAFETY: called synchronously on Tauri's main thread while the
        // platform webview is borrowed. Swift verifies the resulting state.
        let applied = unsafe {
            qmux_native_terminal_apply_browser_surface(
                native_view,
                bounds[0],
                bounds[1],
                bounds[2],
                bounds[3],
                i32::from(visible),
                i32::from(retire),
            )
        };
        if applied == 1 {
            Ok(())
        } else {
            Err("native browser surface transition failed".into())
        }
    }

    pub fn prepare_for_webview_reload() -> Result<(), String> {
        // SAFETY: the reset is synchronous main-actor state bookkeeping. It
        // preserves every pane and Ghostty surface.
        if unsafe { qmux_native_terminal_prepare_for_webview_reload() } == 1 {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    pub fn set_web_overlay_region(region: NativeWebOverlayRegion) -> Result<(), String> {
        if !region.x.is_finite()
            || !region.y.is_finite()
            || !region.width.is_finite()
            || !region.height.is_finite()
            || region.width < 0.0
            || region.height < 0.0
        {
            return Err("native web overlay region has invalid geometry".to_string());
        }
        let region_id = cstring(&region.region_id, "region id")?;
        // SAFETY: Swift copies the string and scalars synchronously.
        if unsafe {
            qmux_native_terminal_set_web_overlay_region(
                region_id.as_ptr(),
                region.x,
                region.y,
                region.width,
                region.height,
                i32::from(region.visible),
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal host is not attached".to_string())
        }
    }

    pub fn focus(pane_id: &str) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the string synchronously before returning.
        if unsafe { qmux_native_terminal_focus(pane_id.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("native terminal pane is unavailable or hidden".to_string())
        }
    }

    pub fn send_text(pane_id: &str, text: &str) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        let text = cstring(text, "terminal input")?;
        // SAFETY: Swift copies both strings synchronously before returning.
        if unsafe { qmux_native_terminal_send_text(pane_id.as_ptr(), text.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("native terminal pane was not found or its surface is not ready".to_string())
        }
    }

    pub fn submit(pane_id: &str) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the string and dispatches a synthetic Return key
        // press/release synchronously on the main actor.
        if unsafe { qmux_native_terminal_submit(pane_id.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("native terminal pane was not found, not ready, or rejected submit".to_string())
        }
    }

    pub fn paste_approved_text(pane_id: &str, text: &str) -> Result<(), String> {
        paste_approved(pane_id, text, false)
    }

    pub fn paste_approved(
        pane_id: &str,
        text: &str,
        include_captured_image: bool,
    ) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift copies the UTF-8 bytes synchronously before returning.
        if unsafe {
            qmux_native_terminal_paste_approved_text(
                pane_id.as_ptr(),
                text.as_bytes().as_ptr(),
                text.len(),
                i32::from(include_captured_image),
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal pane was not found or rejected the paste".to_string())
        }
    }

    pub fn action(pane_id: &str, action: &str) -> Result<(), String> {
        let pane_id = cstring(pane_id, "pane id")?;
        let action = cstring(action, "terminal action")?;
        // SAFETY: Swift copies both strings synchronously before returning.
        if unsafe { qmux_native_terminal_action(pane_id.as_ptr(), action.as_ptr()) } == 1 {
            Ok(())
        } else {
            Err("native terminal action was not performed".to_string())
        }
    }

    pub fn update_settings(settings: NativeTerminalSettings) -> Result<(), String> {
        if !settings.font_size.is_finite()
            || settings.font_size <= 0.0
            || !settings.letter_spacing.is_finite()
            || !settings.line_height.is_finite()
            || settings.line_height <= 0.0
            || !settings.scroll_sensitivity.is_finite()
            || settings.scroll_sensitivity <= 0.0
            || settings.scrollback_rows == 0
            || settings.scrollback_rows > super::MAX_NATIVE_SCROLLBACK_ROWS
        {
            return Err("native terminal settings contain invalid numeric values".to_string());
        }
        let pane_id = cstring(&settings.pane_id, "pane id")?;
        let font_family = cstring(&settings.font_family, "font family")?;
        let cursor_style = cstring(&settings.cursor_style, "cursor style")?;
        let theme_name = cstring(&settings.theme_name, "theme name")?;
        // SAFETY: Swift copies strings and scalar settings synchronously.
        if unsafe {
            qmux_native_terminal_update_settings(
                pane_id.as_ptr(),
                settings.revision,
                settings.font_size,
                font_family.as_ptr(),
                settings.letter_spacing,
                settings.line_height,
                i32::from(settings.cursor_blink),
                cursor_style.as_ptr(),
                settings.scrollback_rows,
                i32::from(settings.scroll_on_user_input),
                settings.scroll_sensitivity,
                i32::from(settings.copy_on_select),
                i32::from(settings.selection_clear_on_copy),
                theme_name.as_ptr(),
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal pane was not found or rejected its settings".to_string())
        }
    }

    /// Hands Swift a pane-independent settings snapshot to cache, so panes
    /// created later can build their Ghostty surface at creation time instead
    /// of waiting for their first per-pane settings update.
    pub fn seed_settings(settings: NativeTerminalSeedSettings) -> Result<(), String> {
        if !settings.font_size.is_finite()
            || settings.font_size <= 0.0
            || !settings.letter_spacing.is_finite()
            || !settings.line_height.is_finite()
            || settings.line_height <= 0.0
            || !settings.scroll_sensitivity.is_finite()
            || settings.scroll_sensitivity <= 0.0
            || settings.scrollback_rows == 0
            || settings.scrollback_rows > super::MAX_NATIVE_SCROLLBACK_ROWS
        {
            return Err("native terminal settings contain invalid numeric values".to_string());
        }
        let font_family = cstring(&settings.font_family, "font family")?;
        let cursor_style = cstring(&settings.cursor_style, "cursor style")?;
        let theme_name = cstring(&settings.theme_name, "theme name")?;
        // SAFETY: Swift copies strings and scalar settings synchronously.
        if unsafe {
            qmux_native_terminal_seed_settings(
                settings.revision,
                settings.font_size,
                font_family.as_ptr(),
                settings.letter_spacing,
                settings.line_height,
                i32::from(settings.cursor_blink),
                cursor_style.as_ptr(),
                settings.scrollback_rows,
                i32::from(settings.scroll_on_user_input),
                settings.scroll_sensitivity,
                i32::from(settings.copy_on_select),
                i32::from(settings.selection_clear_on_copy),
                theme_name.as_ptr(),
            )
        } == 1
        {
            Ok(())
        } else {
            Err("native terminal host rejected the settings seed".to_string())
        }
    }

    /// Returns the theme catalog as JSON: the qmux default plus every bundled
    /// Ghostty color scheme, with the colors the settings UI needs for
    /// previews.
    pub fn theme_catalog() -> Result<String, String> {
        // SAFETY: Swift returns a pointer to a process-lifetime JSON buffer
        // (or null if encoding failed); the bytes are copied before returning.
        let catalog = unsafe { qmux_native_terminal_theme_catalog() };
        if catalog.is_null() {
            return Err("native terminal theme catalog is unavailable".to_string());
        }
        // SAFETY: the pointer is non-null, NUL-terminated, and never freed.
        unsafe { std::ffi::CStr::from_ptr(catalog) }
            .to_str()
            .map(ToString::to_string)
            .map_err(|_| "native terminal theme catalog is not valid UTF-8".to_string())
    }

    /// Visible Ghostty viewport as plain text (no scrollback, no SGR colors).
    /// Used by the expanded-transcript terminal PiP preview.
    pub fn read_viewport_text(pane_id: &str) -> Result<String, String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift returns a freshly strdup'd buffer (or null) that this
        // call owns and must free via qmux_native_terminal_free_string.
        let pointer = unsafe { qmux_native_terminal_read_viewport_text(pane_id.as_ptr()) };
        if pointer.is_null() {
            return Err(
                "native terminal pane was not found or its surface is not ready".to_string(),
            );
        }
        // SAFETY: non-null, NUL-terminated, allocated by Swift strdup for us.
        let text = unsafe { std::ffi::CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned();
        unsafe { qmux_native_terminal_free_string(pointer) };
        Ok(text)
    }

    pub fn annotation_selection_snapshot(pane_id: &str) -> Result<String, String> {
        let pane_id = cstring(pane_id, "pane id")?;
        // SAFETY: Swift returns an owned, NUL-terminated JSON buffer. It is
        // copied before being released through the matching Swift allocator.
        let pointer =
            unsafe { qmux_native_terminal_annotation_selection_snapshot(pane_id.as_ptr()) };
        if pointer.is_null() {
            return Err("native terminal has no readable selection snapshot".to_string());
        }
        let json = unsafe { std::ffi::CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned();
        unsafe { qmux_native_terminal_free_string(pointer) };
        Ok(json)
    }

    pub fn shutdown() {
        // SAFETY: shutdown is idempotent and synchronously tears down Swift-owned
        // views on the main thread.
        unsafe { qmux_native_terminal_shutdown() };
        if let Some(state) = APP_STATE.get()
            && let Ok(mut state) = state.lock()
        {
            *state = None;
        }
    }
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
mod imp {
    use super::NativeTerminalKeyboardOwnerUpdate;
    use super::NativeTerminalLayout;
    use super::NativeTerminalSeedSettings;
    use super::NativeTerminalSettings;
    use super::NativeWebOverlayRegion;
    use crate::state::AppState;
    use std::ffi::c_void;

    pub fn available() -> bool {
        false
    }

    pub fn application_is_active() -> bool {
        false
    }

    pub fn activate_application() -> Result<(), String> {
        Err("native application activation is only available on macOS".to_string())
    }

    pub fn play_system_sound(_system_name: &str) -> Result<(), String> {
        Err("completion sounds are only available on macOS".to_string())
    }

    pub fn play_system_sound_file(_system_path: &str) -> Result<(), String> {
        Err("completion sounds are only available on macOS".to_string())
    }

    pub fn play_bundled_sound(_name: &str, _bytes: &[u8]) -> Result<(), String> {
        Err("completion sounds are only available on macOS".to_string())
    }

    pub fn initialize(_native_view: *mut c_void, _state: AppState) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn create_host_managed(
        _pane_id: &str,
        _working_directory: Option<&str>,
    ) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn receive(_pane_id: &str, _bytes: &[u8], _replay: bool) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn is_ready_for_replay(_pane_id: &str) -> Result<bool, String> {
        // The portable renderer replays through the webview, which has no
        // pre-layout default grid to protect; never defer.
        Ok(true)
    }

    pub fn remove(_pane_id: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn set_stage_backstop(_x: f64, _y: f64, _width: f64, _height: f64) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_chrome_backstop(
        _sidebar_width: f64,
        _red: f64,
        _green: f64,
        _blue: f64,
    ) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_layout(_layout: NativeTerminalLayout) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_keyboard_owner(_update: NativeTerminalKeyboardOwnerUpdate) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_web_pointer_claimed(_claimed: bool, _sticky: bool) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_web_overlay_region(_region: NativeWebOverlayRegion) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_iframe_shortcut_fallback(_active: bool) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_browser_overlay_open(_active: bool) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_annotation_monitoring(_pane_id: &str, _enabled: bool) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn set_human_browser_webview(
        _native_view: *mut c_void,
        _active: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    pub fn set_human_browser_loading_background(
        _native_view: *mut c_void,
        _active: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    pub fn human_browser_history_state(_native_view: *mut c_void) -> u8 {
        0
    }

    pub fn apply_browser_surface(
        _native_view: *mut c_void,
        _bounds: [f64; 4],
        _visible: bool,
        _retire: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    pub fn prepare_for_webview_reload() -> Result<(), String> {
        Ok(())
    }

    pub fn focus(_pane_id: &str) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn send_text(_pane_id: &str, _text: &str) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn submit(_pane_id: &str) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn paste_approved_text(_pane_id: &str, _text: &str) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn paste_approved(
        _pane_id: &str,
        _text: &str,
        _include_captured_image: bool,
    ) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn action(_pane_id: &str, _action: &str) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn update_settings(_settings: NativeTerminalSettings) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn seed_settings(_settings: NativeTerminalSeedSettings) -> Result<(), String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn theme_catalog() -> Result<String, String> {
        // No native themes off macOS; the settings UI treats an empty catalog
        // as "only the built-in default is available".
        Ok("[]".to_string())
    }

    pub fn read_viewport_text(_pane_id: &str) -> Result<String, String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn annotation_selection_snapshot(_pane_id: &str) -> Result<String, String> {
        Err("native terminals are only available on macOS".to_string())
    }

    pub fn shutdown() {}
}

#[allow(unused_imports)]
pub use imp::{
    action, activate_application, annotation_selection_snapshot, application_is_active,
    apply_browser_surface, available, create_host_managed, focus, human_browser_history_state,
    initialize, is_ready_for_replay, paste_approved_text, play_bundled_sound, play_system_sound,
    prepare_for_webview_reload, read_viewport_text, receive, remove, seed_settings, send_text,
    set_annotation_monitoring, set_browser_overlay_open, set_chrome_backstop,
    set_human_browser_loading_background, set_human_browser_webview, set_iframe_shortcut_fallback,
    set_layout, set_stage_backstop, set_web_overlay_region, set_web_pointer_claimed, shutdown,
    submit, update_settings,
};

/// Runs `operation` against a clone of the registered state. The slot lock is
/// held only for the clone (AppState is a single Arc), never across the
/// operation: the deferred title/cwd worker takes the model lock and runs a
/// `git rev-parse` probe inside its operation, and holding the slot across
/// that parks every main-thread callback (each keystroke's did_write,
/// did_resize, did_commit_geometry) behind it. A nested call can no longer
/// self-deadlock either.
fn with_app_state(operation: impl FnOnce(&AppState)) {
    let Some(slot) = APP_STATE.get() else { return };
    let state = match slot.lock() {
        Ok(state) => state.clone(),
        Err(_) => return,
    };
    let Some(state) = state else { return };
    operation(&state);
}

fn callback_string(pointer: *const std::ffi::c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    // SAFETY: Swift supplies a valid, NUL-terminated UTF-8 string for the
    // synchronous duration of each callback.
    unsafe { std::ffi::CStr::from_ptr(pointer) }
        .to_str()
        .ok()
        .map(ToString::to_string)
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_close(
    pane_id: *const std::ffi::c_char,
    process_alive: i32,
) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    with_app_state(|state| {
        // This delegate fires on the main thread, but the close handler walks
        // the pane's process tree (a `ps` fork), captures the pane (model lock
        // + scrollback read), and drains waiter queues — and a queue drain
        // submits turns, which takes pane send locks the main thread must
        // never contend for (see write_pane). Hand the whole sequence to a
        // worker; the handler's closing-set and pane-registration checks make
        // a deferred or duplicate delivery a no-op.
        let state = state.clone();
        std::thread::spawn(move || {
            crate::pty::native_pane_did_close(&state, &pane_id, process_alive == 1);
        });
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_change_title(
    pane_id: *const std::ffi::c_char,
    title: *const std::ffi::c_char,
) {
    let (Some(pane_id), Some(title)) = (callback_string(pane_id), callback_string(title)) else {
        return;
    };
    // Fires on the AppKit main thread (agents stream OSC titles at startup and
    // while working); the model lock + persist mark happen on the worker.
    let _ = DEFERRED_REPORT_TX.send(DeferredPaneReport::Title { pane_id, title });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_change_cwd(
    pane_id: *const std::ffi::c_char,
    cwd: *const std::ffi::c_char,
) {
    let (Some(pane_id), Some(cwd)) = (callback_string(pane_id), callback_string(cwd)) else {
        return;
    };
    // Fires on the AppKit main thread; the directory stat, model lock, and
    // persist mark happen on the worker.
    let _ = DEFERRED_REPORT_TX.send(DeferredPaneReport::Cwd { pane_id, cwd });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_resize(
    pane_id: *const std::ffi::c_char,
    columns: i32,
    rows: i32,
) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    let (Ok(columns), Ok(rows)) = (u16::try_from(columns), u16::try_from(rows)) else {
        return;
    };
    if columns == 0 || rows == 0 {
        return;
    }
    with_app_state(|state| {
        if let Err(err) = crate::pty::resize_native_host_pane(state, &pane_id, columns, rows) {
            eprintln!("qmux: failed to resize native pane {pane_id}: {err}");
        }
        // A grid resize is also the surest sign the surface can replay at its
        // real width now; finish any attach that was parked waiting for it.
        // Cheap when nothing is parked (a set lookup), and safe on the main
        // thread — the flush itself is handed to a worker.
        crate::pty::complete_pending_attach(state, &pane_id);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_change_annotation_viewport(
    pane_id: *const std::ffi::c_char,
    json: *const std::ffi::c_char,
) {
    let (Some(pane_id), Some(json)) = (callback_string(pane_id), callback_string(json)) else {
        return;
    };
    let Ok(payload) = serde_json::from_str::<serde_json::Value>(&json) else {
        return;
    };
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "terminal.annotation_viewport_changed",
            Some(pane_id),
            None,
            payload,
        ));
    });
}

/// Fired once per pane, from the first `applyGeometry` that fits the surface
/// to a real (nonzero) frame. Completes an attach that `pane_attach` parked
/// because replaying scrollback into the pre-layout default grid would be
/// reflowed — and scrambled — by this very fit.
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_commit_geometry(pane_id: *const std::ffi::c_char) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    with_app_state(|state| crate::pty::complete_pending_attach(state, &pane_id));
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_write(
    pane_id: *const std::ffi::c_char,
    bytes: *const u8,
    bytes_len: usize,
) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    if bytes.is_null() || bytes_len == 0 {
        return;
    }
    // SAFETY: Swift keeps the Data buffer alive for the synchronous duration
    // of this callback; copy it before returning across FFI.
    let bytes = unsafe { std::slice::from_raw_parts(bytes, bytes_len) }.to_vec();
    with_app_state(|state| {
        if let Err(err) = crate::pty::write_native_host_input(state, &pane_id, bytes) {
            eprintln!("qmux: failed to write native terminal input for pane {pane_id}: {err}");
        }
    });
}

fn emit_native_event(event_type: &str, pane_id: *const std::ffi::c_char) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            event_type,
            Some(pane_id),
            None,
            serde_json::json!({}),
        ));
    });
}

/// Remote recovery runs even when the window is hidden. Interface health
/// checks are visibility-gated and must not own transport recovery.
#[cfg(target_os = "macos")]
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_system_sleep_changed(sleeping: i32) {
    with_app_state(|state| {
        crate::pty::remote_system_sleep_changed(state, sleeping != 0);
    });
}

/// AppKit observed a wake, suspension gap, memory-pressure recovery, or display
/// transition while qmux has an active visible window. Start the document
/// event-loop half of the health check. A stale readiness flag is intentional:
/// if the old document died without a navigation, the probe is dropped and the
/// timeout reloads it.
#[cfg(target_os = "macos")]
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_begin_interface_health_check() -> u64 {
    if !events_listener_ready() {
        return 0;
    }
    let mut generation = 0;
    with_app_state(|state| {
        generation = crate::begin_interface_health_probe(state.clone());
    });
    generation
}

#[cfg(target_os = "macos")]
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_cancel_interface_health_check() {
    crate::cancel_interface_health_probe();
}

/// The native WKWebView snapshot failed or timed out during a recovery check,
/// which exercises the compositor even if JavaScript remains responsive after
/// a GPU-process loss.
#[cfg(target_os = "macos")]
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_detect_unhealthy_webview(generation: u64) {
    if generation == 0 {
        return;
    }
    with_app_state(|state| {
        crate::request_unhealthy_interface_reload(
            state.clone(),
            generation,
            false,
            "WKWebView compositor failed its interface recovery health check",
        );
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_request_search(pane_id: *const std::ffi::c_char) {
    emit_native_event("terminal.search_requested", pane_id);
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_request_paste(
    pane_id: *const std::ffi::c_char,
    text: *const std::ffi::c_char,
    has_image: i32,
) {
    let (Some(pane_id), Some(text)) = (callback_string(pane_id), callback_string(text)) else {
        return;
    };
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "terminal.paste_requested",
            Some(pane_id),
            None,
            serde_json::json!({ "text": text, "hasImage": has_image != 0 }),
        ));
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_receive_user_input(pane_id: *const std::ffi::c_char) {
    emit_native_event("terminal.user_input", pane_id);
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_receive_escape(pane_id: *const std::ffi::c_char) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    with_app_state(|state| crate::workspace::watch_agent_after_escape(state, &pane_id));
}

/// AppKit claimed Escape while the currently selected browser overlay was
/// open, before dispatch could choose Ghostty or either browser document.
/// Consume the key only once the frontend event listener is live; otherwise
/// Swift lets it continue through the original responder chain.
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_request_browser_escape() -> i32 {
    if !events_listener_ready() {
        return 0;
    }
    let mut emitted = false;
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "browser.escape_requested",
            None,
            None,
            serde_json::json!({}),
        ));
        emitted = true;
    });
    i32::from(emitted)
}

/// How long after a Ctrl-D keystroke a remote pane's EOF still counts as a
/// user-initiated exit rather than a dropped connection.
const REMOTE_CTRL_D_CLOSE_WINDOW_MS: u128 = 1_000;

/// Per-pane wall-clock stamps of Ctrl-D keystrokes typed in remote panes. The
/// map only ever holds stamps from the last window, so it is bounded by panes
/// with recent Ctrl-Ds; the lock is held only for insert/remove.
static REMOTE_CTRL_D_KEYSTROKES: std::sync::LazyLock<
    Mutex<std::collections::HashMap<String, u128>>,
> = std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

/// Records that the user typed Ctrl-D in `pane_id`, stamping the wall clock so
/// the reader thread's EOF path can tell a deliberate exit from a drop.
pub fn record_remote_ctrl_d(pane_id: &str) {
    let now = crate::state::now_millis();
    let mut stamps = REMOTE_CTRL_D_KEYSTROKES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    stamps.retain(|_, stamped| now.saturating_sub(*stamped) <= REMOTE_CTRL_D_CLOSE_WINDOW_MS);
    stamps.insert(pane_id.to_string(), now);
}

/// Whether a Ctrl-D keystroke within [`REMOTE_CTRL_D_CLOSE_WINDOW_MS`] precedes
/// this call. Consumes the stamp so a single keystroke can only close one pane.
pub fn take_recent_remote_ctrl_d(pane_id: &str) -> bool {
    let now = crate::state::now_millis();
    REMOTE_CTRL_D_KEYSTROKES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(pane_id)
        .is_some_and(|stamped| now.saturating_sub(stamped) <= REMOTE_CTRL_D_CLOSE_WINDOW_MS)
}

fn is_remote_close_shortcut(
    key: &str,
    shift: i32,
    control: i32,
    option: i32,
    command: i32,
    repeat: i32,
) -> bool {
    key == "d" && shift == 0 && control == 1 && option == 0 && command == 0 && repeat == 0
}

/// A possible application shortcut typed while a native pane owned the
/// keyboard. Only exact qmux commands are consumed; every unrecognized chord
/// returns to AppKit/Ghostty unchanged.
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_receive_shortcut(
    pane_id: *const std::ffi::c_char,
    key: *const std::ffi::c_char,
    shift: i32,
    control: i32,
    option: i32,
    command: i32,
    repeat: i32,
) -> i32 {
    let (Some(pane_id), Some(key)) = (callback_string(pane_id), callback_string(key)) else {
        return 0;
    };
    // Remote tmux owns the screen: Ghostty's local clear_screen cannot
    // clear it. Send Ctrl-L through the ordered PTY writer before consulting
    // the web listener; terminal input must also work while WebKit is down.
    if key == "k" && command == 1 && shift == 0 && control == 0 && option == 0 {
        let mut handled = false;
        with_app_state(|state| {
            handled = crate::pty::clear_remote_native_screen(state, &pane_id);
        });
        if handled {
            return 1;
        }
    }
    // Claiming a chord is a promise the frontend will execute it. Without a
    // live event listener the emit below is dropped, so decline instead —
    // the chord stays in the native responder chain rather than being
    // consumed into nothing.
    if is_remote_close_shortcut(&key, shift, control, option, command, repeat) {
        let mut emitted = false;
        with_app_state(|state| {
            let remote_pane = state.list_panes().ok().and_then(|panes| {
                panes
                    .into_iter()
                    .find(|pane| pane.id == pane_id && pane.remote_session.is_some())
            });
            if let Some(pane) = remote_pane.as_ref() {
                // Stamp the keystroke even while the pane is connected: if the
                // EOT ends the remote session, the reader thread's EOF path
                // closes the pane outright instead of parking it on the
                // reconnect banner for an exit the user typed on purpose.
                record_remote_ctrl_d(&pane_id);
                let closeable = pane.remote_connection.as_ref().is_none_or(|connection| {
                    connection.state != crate::state::RemoteConnectionState::Connected
                });
                if closeable && events_listener_ready() {
                    state.emit(QmuxEvent::new(
                        "terminal.shortcut",
                        Some(pane_id.clone()),
                        None,
                        serde_json::json!({
                            "command": "closeUnavailableRemotePane",
                            "tabIndex": null,
                            "repeat": false,
                        }),
                    ));
                    emitted = true;
                }
            }
        });
        if emitted {
            return 1;
        }
    }
    if !events_listener_ready() {
        return 0;
    }
    let Some(shortcut) =
        classify_app_shortcut(&key, shift == 1, control == 1, option == 1, command == 1)
    else {
        return 0;
    };
    let (command, tab_index) = shortcut.event_fields();
    let mut emitted = false;
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "terminal.shortcut",
            Some(pane_id),
            None,
            serde_json::json!({
                "command": command,
                "tabIndex": tab_index,
                "repeat": repeat == 1,
            }),
        ));
        emitted = true;
    });
    i32::from(emitted)
}

/// A possible application shortcut typed while web keyboard ownership is
/// stranded outside a healthy WebKit content responder. Emit the same semantic
/// command without tying it to a terminal pane.
#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_receive_app_shortcut(
    key: *const std::ffi::c_char,
    shift: i32,
    control: i32,
    option: i32,
    command: i32,
    repeat: i32,
) -> i32 {
    let Some(key) = callback_string(key) else {
        return 0;
    };
    // Same delivery gate as the terminal-scoped classifier above: never
    // consume a chord the frontend cannot receive.
    if !events_listener_ready() {
        return 0;
    }
    let Some(shortcut) =
        classify_web_app_shortcut(&key, shift == 1, control == 1, option == 1, command == 1)
    else {
        return 0;
    };
    let (command, tab_index) = shortcut.event_fields();
    let mut emitted = false;
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "app.shortcut",
            None,
            None,
            serde_json::json!({
                "command": command,
                "tabIndex": tab_index,
                "repeat": repeat == 1,
            }),
        ));
        emitted = true;
    });
    i32::from(emitted)
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_change_command_modifier(
    pane_id: *const std::ffi::c_char,
    active: i32,
) {
    let Some(pane_id) = callback_string(pane_id) else {
        return;
    };
    with_app_state(|state| {
        state.emit(QmuxEvent::new(
            "terminal.command_modifier_changed",
            Some(pane_id),
            None,
            serde_json::json!({ "active": active == 1 }),
        ));
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_activate(pane_id: *const std::ffi::c_char) {
    emit_native_event("terminal.activated", pane_id);
}

#[unsafe(no_mangle)]
pub extern "C" fn qmux_native_terminal_did_open_url(
    pane_id: *const std::ffi::c_char,
    url: *const std::ffi::c_char,
    kind: i32,
) {
    let (Some(pane_id), Some(url)) = (callback_string(pane_id), callback_string(url)) else {
        return;
    };
    with_app_state(|state| {
        let kind = match kind {
            1 => "text",
            2 => "html",
            _ => "unknown",
        };
        state.emit(QmuxEvent::new(
            "terminal.open_url",
            Some(pane_id),
            None,
            serde_json::json!({ "url": url, "kind": kind }),
        ));
    });
}

#[tauri::command]
pub fn native_terminal_set_layout(layout: NativeTerminalLayout) -> Result<(), String> {
    set_layout(layout)
}

#[tauri::command]
pub fn native_terminal_set_keyboard_owner(
    update: NativeTerminalKeyboardOwnerUpdate,
) -> Result<(), String> {
    imp::set_keyboard_owner(update)
}

#[tauri::command]
pub fn native_terminal_set_web_pointer_claimed(
    claimed: bool,
    sticky: Option<bool>,
) -> Result<(), String> {
    // A document loaded before this API change omits `sticky`. Keep its claim
    // transient so a missed release can still be retired on pointer-up.
    set_web_pointer_claimed(claimed, sticky.unwrap_or(false))
}

/// Semantic ABI shared with TerminalWebPointerClaim in the Swift bridge.
#[cfg(any(target_os = "macos", test))]
fn web_pointer_claim_mode(claimed: bool, sticky: bool) -> i32 {
    match (claimed, sticky) {
        (false, _) => 0,
        (true, false) => 1,
        (true, true) => 2,
    }
}

#[cfg(test)]
mod web_pointer_claim_tests {
    use super::web_pointer_claim_mode;

    #[test]
    fn web_pointer_claim_modes_match_swift_bridge() {
        assert_eq!(web_pointer_claim_mode(false, false), 0);
        assert_eq!(web_pointer_claim_mode(false, true), 0);
        assert_eq!(web_pointer_claim_mode(true, false), 1);
        assert_eq!(web_pointer_claim_mode(true, true), 2);
    }
}

#[tauri::command]
pub fn native_terminal_set_web_overlay_region(
    region: NativeWebOverlayRegion,
) -> Result<(), String> {
    set_web_overlay_region(region)
}

#[tauri::command]
pub fn native_terminal_set_iframe_shortcut_fallback(active: bool) -> Result<(), String> {
    set_iframe_shortcut_fallback(active)
}

#[tauri::command]
pub fn native_terminal_set_browser_overlay_open(active: bool) -> Result<(), String> {
    set_browser_overlay_open(active)
}

#[tauri::command]
pub fn native_terminal_set_annotation_monitoring(
    pane_id: String,
    enabled: bool,
) -> Result<(), String> {
    set_annotation_monitoring(&pane_id, enabled)
}

#[tauri::command]
pub fn native_terminal_set_stage_backstop(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    set_stage_backstop(x, y, width, height)
}

#[tauri::command]
pub fn native_terminal_set_chrome_backstop(
    sidebar_width: f64,
    red: f64,
    green: f64,
    blue: f64,
) -> Result<(), String> {
    set_chrome_backstop(sidebar_width, red, green, blue)
}

#[tauri::command]
pub fn native_terminal_focus(pane_id: String) -> Result<(), String> {
    focus(&pane_id)
}

pub fn play_completion_sound(sound_id: &str) -> Result<(), String> {
    use crate::completion_sound::CompletionSound;

    match crate::completion_sound::sound_for_id(sound_id)? {
        Some(CompletionSound::System(name)) => imp::play_system_sound(name),
        Some(CompletionSound::SystemFile(path)) => imp::play_system_sound_file(path),
        Some(CompletionSound::Bundled { name, bytes }) => imp::play_bundled_sound(name, bytes),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn completion_sound_play(sound_id: String) -> Result<(), String> {
    play_completion_sound(&sound_id)
}

#[tauri::command]
pub fn completion_sound_set(
    state: tauri::State<'_, AppState>,
    sound_id: String,
) -> Result<(), String> {
    state.set_completion_sound(&sound_id)
}

#[tauri::command]
pub fn native_terminal_action(pane_id: String, action: String) -> Result<(), String> {
    imp::action(&pane_id, &action)
}

#[tauri::command]
pub fn native_terminal_paste_approved_text(
    pane_id: String,
    text: String,
    include_captured_image: Option<bool>,
) -> Result<(), String> {
    // The paste boundary must stay unforgeable here just like on the pane_write
    // path: Ghostty frames these bytes in bracketed-paste markers, and the qmux
    // approval dialog this text passed through suppresses Ghostty's own
    // unsafe-paste prompt — so an embedded end marker would terminate the paste
    // early and hand the remainder to the shell as typed input.
    let text = crate::pty::strip_bracketed_paste_markers(&text);
    imp::paste_approved(&pane_id, &text, include_captured_image.unwrap_or(false))
}

#[tauri::command]
pub fn native_terminal_update_settings(settings: NativeTerminalSettings) -> Result<(), String> {
    imp::update_settings(settings)
}

#[tauri::command]
pub fn native_terminal_seed_settings(settings: NativeTerminalSeedSettings) -> Result<(), String> {
    imp::seed_settings(settings)
}

#[tauri::command]
pub fn native_terminal_theme_catalog() -> Result<String, String> {
    imp::theme_catalog()
}

#[tauri::command]
pub fn native_terminal_read_viewport_text(pane_id: String) -> Result<String, String> {
    imp::read_viewport_text(&pane_id)
}

#[tauri::command]
pub fn native_terminal_annotation_selection_snapshot(pane_id: String) -> Result<String, String> {
    imp::annotation_selection_snapshot(&pane_id)
}

#[cfg(test)]
mod deferred_report_tests {
    use super::{DeferredPaneReport, coalesce_deferred_reports};

    fn title(pane: &str, title: &str) -> DeferredPaneReport {
        DeferredPaneReport::Title {
            pane_id: pane.into(),
            title: title.into(),
        }
    }

    fn cwd(pane: &str, cwd: &str) -> DeferredPaneReport {
        DeferredPaneReport::Cwd {
            pane_id: pane.into(),
            cwd: cwd.into(),
        }
    }

    fn describe(reports: &[DeferredPaneReport]) -> Vec<String> {
        reports
            .iter()
            .map(|report| match report {
                DeferredPaneReport::Title { pane_id, title } => format!("{pane_id} title {title}"),
                DeferredPaneReport::Cwd { pane_id, cwd } => format!("{pane_id} cwd {cwd}"),
            })
            .collect()
    }

    #[test]
    fn a_title_never_supersedes_a_cwd_for_the_same_pane() {
        // fish: `cd` emits OSC 7 and the next prompt OSC 2. When both queue
        // while the worker is busy, both must still be applied.
        let applied = coalesce_deferred_reports(vec![cwd("p", "/a"), title("p", "~/a")]);
        assert_eq!(describe(&applied), ["p cwd /a", "p title ~/a"]);
        let applied = coalesce_deferred_reports(vec![title("p", "~/a"), cwd("p", "/a")]);
        assert_eq!(describe(&applied), ["p title ~/a", "p cwd /a"]);
    }

    #[test]
    fn same_kind_bursts_keep_only_the_last_report_per_pane() {
        let applied = coalesce_deferred_reports(vec![
            title("p", "1"),
            cwd("p", "/a"),
            title("q", "q1"),
            title("p", "2"),
            cwd("p", "/b"),
            title("p", "3"),
        ]);
        assert_eq!(describe(&applied), ["q title q1", "p cwd /b", "p title 3"]);
    }
}

#[cfg(test)]
mod shortcut_tests {
    use super::{is_remote_close_shortcut, record_remote_ctrl_d, take_recent_remote_ctrl_d};

    #[test]
    fn only_plain_nonrepeating_control_d_is_the_remote_close_chord() {
        assert!(is_remote_close_shortcut("d", 0, 1, 0, 0, 0));
        for modifiers in [
            (1, 1, 0, 0, 0),
            (0, 0, 0, 0, 0),
            (0, 1, 1, 0, 0),
            (0, 1, 0, 1, 0),
            (0, 1, 0, 0, 1),
        ] {
            assert!(!is_remote_close_shortcut(
                "d",
                modifiers.0,
                modifiers.1,
                modifiers.2,
                modifiers.3,
                modifiers.4,
            ));
        }
        assert!(!is_remote_close_shortcut("x", 0, 1, 0, 0, 0));
    }

    #[test]
    fn fresh_ctrl_d_stamp_closes_remote_pane_exactly_once() {
        record_remote_ctrl_d("pane-fresh");
        assert!(take_recent_remote_ctrl_d("pane-fresh"));
        // The stamp is consumed: a later EOF for the same pane (or one that
        // never saw Ctrl-D) must not auto-close.
        assert!(!take_recent_remote_ctrl_d("pane-fresh"));
        assert!(!take_recent_remote_ctrl_d("pane-untouched"));
    }

    #[test]
    fn stale_ctrl_d_stamp_does_not_close_remote_pane() {
        let mut stamps = super::REMOTE_CTRL_D_KEYSTROKES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        stamps.insert("pane-stale".to_string(), 0);
        drop(stamps);
        assert!(!take_recent_remote_ctrl_d("pane-stale"));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn replay_queries_are_removed_before_the_async_native_boundary() {
        let bytes =
            b"\x1b[31mhistory\x1b[0m\r\n\x1b[6n\x1b[>0c\x1b]11;?\x07\x1bP+q544e\x1b\\\x05\x1bZ";
        assert_eq!(
            super::prepare_native_output(bytes, true).as_ref(),
            b"\x1b[31mhistory\x1b[0m\r\n"
        );
        assert_eq!(super::prepare_native_output(bytes, false).as_ref(), bytes);
    }

    #[test]
    fn live_terminal_mode_reset_bypasses_replay_sanitizing() {
        let reset = b"\x18\x1b>\x1b[0m\x1b[?7h\x1b[?1004l\x1b[=0u";
        assert_eq!(super::prepare_native_output(reset, false).as_ref(), reset);
    }

    #[test]
    fn swift_ghostty_bridge_is_linked() {
        assert!(super::available());
    }

    #[test]
    fn bundled_ioskeley_mono_faces_register_with_core_text() {
        super::imp::register_ioskeley_mono().unwrap();
    }

    #[test]
    fn swift_web_app_shortcut_routing_preserves_terminal_and_dom_ownership() {
        const OUTSIDE_WEB_VIEW: i32 = 0;
        const OUTER_WEB_VIEW: i32 = 1;
        const WEB_VIEW_DESCENDANT: i32 = 2;
        const HUMAN_BROWSER: i32 = 3;

        for responder_state in [
            OUTSIDE_WEB_VIEW,
            OUTER_WEB_VIEW,
            WEB_VIEW_DESCENDANT,
            HUMAN_BROWSER,
        ] {
            for iframe_fallback_eligible in [false, true] {
                assert!(!super::imp::should_claim_web_app_shortcut(
                    true,
                    responder_state,
                    iframe_fallback_eligible
                ));
            }
        }
        assert!(super::imp::should_claim_web_app_shortcut(
            false,
            OUTSIDE_WEB_VIEW,
            false
        ));
        assert!(super::imp::should_claim_web_app_shortcut(
            false,
            OUTER_WEB_VIEW,
            false
        ));
        assert!(!super::imp::should_claim_web_app_shortcut(
            false,
            WEB_VIEW_DESCENDANT,
            false
        ));
        // A ⌘ chord typed while a cross-document iframe holds DOM focus must
        // be claimed natively: the host document's window-level handlers never
        // see keys delivered to the framed document.
        assert!(super::imp::should_claim_web_app_shortcut(
            false,
            WEB_VIEW_DESCENDANT,
            true
        ));
        // A child WKWebView is outside the app document, so neither its outer
        // responder nor its content descendants can deliver qmux shortcuts to
        // the React window listener.
        assert!(super::imp::should_claim_web_app_shortcut(
            false,
            HUMAN_BROWSER,
            false
        ));
    }

    #[test]
    fn browser_escape_is_claimed_before_terminal_or_browser_responder_routing() {
        let escape = "\u{1b}";
        assert!(!super::imp::should_claim_browser_escape(
            false, escape, false, false, false
        ));
        assert!(super::imp::should_claim_browser_escape(
            true, escape, false, false, false
        ));
        assert!(!super::imp::should_claim_browser_escape(
            true, "x", false, false, false
        ));
        for (control, option, command) in [
            (true, false, false),
            (false, true, false),
            (false, false, true),
        ] {
            assert!(!super::imp::should_claim_browser_escape(
                true, escape, control, option, command
            ));
        }
    }

    #[test]
    fn human_browser_leaves_editable_sensitive_shortcuts_with_the_page() {
        assert!(
            super::imp::human_browser_defers_editable_sensitive_shortcut(
                "ArrowUp", false, false, true, true
            )
        );
        assert!(
            super::imp::human_browser_defers_editable_sensitive_shortcut(
                "ArrowDown",
                false,
                false,
                true,
                true
            )
        );
        assert!(
            super::imp::human_browser_defers_editable_sensitive_shortcut(
                "w", false, true, false, false
            )
        );
        assert!(
            !super::imp::human_browser_defers_editable_sensitive_shortcut(
                "ArrowUp", true, false, true, true
            )
        );
        assert!(
            !super::imp::human_browser_defers_editable_sensitive_shortcut(
                "w", false, false, false, true
            )
        );
        assert!(
            !super::imp::human_browser_defers_editable_sensitive_shortcut(
                "t", false, false, false, true
            )
        );
    }

    #[test]
    fn swift_terminal_pointer_routing_keeps_second_and_later_clicks_native() {
        assert!(super::imp::should_forward_left_mouse_down_to_web(1));
        assert!(!super::imp::should_forward_left_mouse_down_to_web(2));
        assert!(!super::imp::should_forward_left_mouse_down_to_web(3));
        assert!(!super::imp::should_forward_left_mouse_down_to_web(4));
    }

    #[test]
    fn rejects_invalid_layout_geometry_before_ffi() {
        let result = super::set_layout(super::NativeTerminalLayout {
            pane_id: "pane-1".to_string(),
            x: f64::NAN,
            y: 0.0,
            width: 100.0,
            height: 100.0,
            visible: true,
            accepts_pointer_input: true,
            accepts_keyboard_claim: true,
            defer_geometry: false,
            revision: 1,
        });
        assert_eq!(
            result.unwrap_err(),
            "native terminal layout contains invalid geometry"
        );
    }

    #[test]
    fn rejects_invalid_chrome_backstop_before_ffi() {
        assert_eq!(
            super::set_chrome_backstop(-1.0, 0.1, 0.1, 0.1).unwrap_err(),
            "native chrome backstop has invalid geometry"
        );
        assert_eq!(
            super::set_chrome_backstop(268.0, f64::NAN, 0.1, 0.1).unwrap_err(),
            "native chrome backstop has an invalid color"
        );
    }

    #[test]
    fn rejects_invalid_backstop_geometry_before_ffi() {
        let result = super::set_stage_backstop(0.0, 0.0, -1.0, 100.0);
        assert_eq!(
            result.unwrap_err(),
            "native terminal backstop has invalid geometry"
        );
    }

    #[test]
    fn command_shortcuts_leave_control_counterparts_unclaimed() {
        use super::AppShortcutCommand;

        let mut chords: Vec<(String, bool, AppShortcutCommand)> = (1..=9)
            .map(|digit| {
                (
                    digit.to_string(),
                    false,
                    AppShortcutCommand::FocusTab(digit - 1),
                )
            })
            .collect();
        chords.extend([
            (",".into(), false, AppShortcutCommand::OpenSettings),
            ("b".into(), true, AppShortcutCommand::ToggleBrowser),
            (
                "e".into(),
                true,
                AppShortcutCommand::ToggleTranscriptOrBrowser,
            ),
            ("w".into(), false, AppShortcutCommand::ClosePane),
        ]);
        for (key, shift, expected) in chords {
            for classify in [
                super::classify_app_shortcut,
                super::classify_web_app_shortcut,
            ] {
                assert_eq!(classify(&key, shift, false, false, true), Some(expected));
                assert_eq!(
                    classify(&key, shift, true, false, false),
                    None,
                    "control counterpart of command-{key} must remain unclaimed"
                );
            }
        }
    }

    #[test]
    fn native_shortcut_classifier_only_claims_qmux_commands() {
        use super::AppShortcutCommand;

        assert_eq!(
            super::classify_app_shortcut("t", false, false, false, true),
            Some(AppShortcutCommand::NewPane)
        );
        assert_eq!(
            super::classify_app_shortcut("n", false, false, false, true),
            Some(AppShortcutCommand::HomeOrCycleAdapter)
        );
        assert_eq!(
            super::classify_app_shortcut("n", true, false, false, true),
            Some(AppShortcutCommand::NewGroup)
        );
        assert_eq!(
            super::classify_app_shortcut("Tab", true, true, false, false),
            Some(AppShortcutCommand::CyclePaneTab(-1))
        );
        assert_eq!(
            super::classify_app_shortcut("4", false, false, false, true),
            Some(AppShortcutCommand::FocusTab(3))
        );
        assert_eq!(
            super::classify_app_shortcut("r", true, false, false, true),
            Some(AppShortcutCommand::ToggleSidebarMode)
        );
        assert_eq!(
            super::classify_app_shortcut("h", true, false, false, true),
            Some(AppShortcutCommand::OpenConversationHistory)
        );
        assert_eq!(
            super::classify_app_shortcut("g", true, false, false, true),
            Some(AppShortcutCommand::ToggleLeftSidebar)
        );
        assert_eq!(
            super::classify_app_shortcut("l", true, false, false, true),
            Some(AppShortcutCommand::ToggleRightBar)
        );
        assert_eq!(
            super::classify_app_shortcut("r", false, false, true, true),
            None,
            "command-option-r belongs to the native Reload Interface menu item"
        );
        assert_eq!(
            super::classify_app_shortcut("`", false, false, false, true),
            None
        );
        assert_eq!(
            super::classify_app_shortcut("ArrowUp", false, false, true, true),
            Some(AppShortcutCommand::MoveSidebarItem(-1))
        );
        assert_eq!(
            super::classify_app_shortcut("ArrowDown", false, false, true, true),
            Some(AppShortcutCommand::MoveSidebarItem(1))
        );
        assert_eq!(
            super::classify_app_shortcut("ArrowUp", false, false, true, false),
            None
        );
        assert_eq!(
            AppShortcutCommand::MoveSidebarItem(-1).event_fields(),
            ("moveSidebarItemUp", None)
        );
        assert_eq!(
            super::classify_app_shortcut("j", false, false, false, true),
            Some(AppShortcutCommand::FocusFollowups)
        );
        assert_eq!(
            super::classify_app_shortcut("o", false, false, false, true),
            Some(AppShortcutCommand::OpenFolderMenu)
        );
        assert_eq!(
            super::classify_app_shortcut("j", true, false, false, true),
            None,
            "shift-command-j is not a qmux chord"
        );
        assert_eq!(
            super::classify_app_shortcut("d", false, false, false, true),
            Some(AppShortcutCommand::SplitPaneBelow)
        );
        assert_eq!(
            super::classify_app_shortcut("d", true, false, false, true),
            Some(AppShortcutCommand::SplitPaneRight)
        );
        assert_eq!(
            super::classify_app_shortcut("Enter", true, false, false, true),
            Some(AppShortcutCommand::ToggleTerminalExpanded)
        );
        assert_eq!(
            super::classify_web_app_shortcut("Enter", true, false, false, true),
            None,
            "web pages and text fields must retain the expansion chord"
        );
        assert_eq!(
            AppShortcutCommand::ToggleTerminalExpanded.event_fields(),
            ("toggleTerminalExpanded", None)
        );
        for key in [";", "k", "a", "z", "Enter"] {
            assert_eq!(
                super::classify_app_shortcut(key, false, false, false, true),
                None,
                "command-{key} must remain native"
            );
        }
        assert_eq!(
            super::classify_web_app_shortcut("k", false, false, false, true),
            Some(AppShortcutCommand::OpenCommandPalette)
        );
        assert_eq!(
            super::classify_web_app_shortcut("`", false, false, false, true),
            None
        );
        assert_eq!(
            super::classify_web_app_shortcut(",", false, false, false, true),
            Some(AppShortcutCommand::OpenSettings)
        );
        assert_eq!(
            super::classify_app_shortcut("w", false, true, false, false),
            None,
            "control-w belongs to a focused terminal"
        );
    }
}
