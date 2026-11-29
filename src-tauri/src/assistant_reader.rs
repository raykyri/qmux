//! A document window for one assistant response.
//!
//! The focused reader used to cover the terminal inside the main window. This
//! window is a second webview in the same process: it reads turns from the
//! shared backend and follows `qmux-event`, and closing it only hides the
//! window. The main window's close path still owns app exit.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindowBuilder};

pub const WINDOW_LABEL: &str = "assistant-reader";
pub const TARGET_EVENT: &str = "assistant-reader-target";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantReaderTarget {
    pub agent_id: String,
    pub pane_id: String,
    pub item_key: String,
    pub assistant_label: String,
}

pub struct AssistantReaderState {
    target: Mutex<Option<AssistantReaderTarget>>,
}

impl Default for AssistantReaderState {
    fn default() -> Self {
        Self {
            target: Mutex::new(None),
        }
    }
}

impl AssistantReaderState {
    pub fn target(&self) -> Option<AssistantReaderTarget> {
        self.target
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn store(&self, target: AssistantReaderTarget) {
        *self
            .target
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(target);
    }
}

pub fn hides_on_close(label: &str) -> bool {
    label == WINDOW_LABEL
}

pub fn window_title(assistant_label: &str) -> String {
    let label = assistant_label.trim();
    if label.is_empty() {
        "Assistant response".to_string()
    } else {
        format!("{label} response")
    }
}

fn validate(target: &AssistantReaderTarget) -> Result<(), String> {
    if target.agent_id.trim().is_empty()
        || target.pane_id.trim().is_empty()
        || target.item_key.trim().is_empty()
    {
        return Err("assistant reader target is incomplete".to_string());
    }
    Ok(())
}

/// Shows the reader, creating it the first time. The page reads the stored
/// target on load, so a window that is still booting does not miss the open.
/// Later opens emit as well, without moving a window the user has already placed.
pub fn open(
    app: &AppHandle,
    state: &AssistantReaderState,
    target: AssistantReaderTarget,
) -> Result<(), String> {
    validate(&target)?;
    let title = window_title(&target.assistant_label);
    state.store(target.clone());
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window
            .set_title(&title)
            .map_err(|error| error.to_string())?;
        window.unminimize().map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        app.emit_to(EventTarget::webview(WINDOW_LABEL), TARGET_EVENT, &target)
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(
        app,
        WINDOW_LABEL,
        WebviewUrl::App("index.html?assistant-reader=1".into()),
    )
    .title(title)
    .inner_size(880.0, 960.0)
    .min_inner_size(520.0, 420.0)
    .resizable(true)
    .decorations(true)
    .shadow(true)
    .build()
    .map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn assistant_reader_target(
    state: tauri::State<'_, AssistantReaderState>,
) -> Option<AssistantReaderTarget> {
    state.target()
}

#[tauri::command]
pub fn open_assistant_reader(
    app: tauri::AppHandle,
    state: tauri::State<'_, AssistantReaderState>,
    agent_id: String,
    pane_id: String,
    item_key: String,
    assistant_label: String,
) -> Result<(), String> {
    open(
        &app,
        &state,
        AssistantReaderTarget {
            agent_id,
            pane_id,
            item_key,
            assistant_label,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_use_the_assistant_label() {
        assert_eq!(window_title("Codex"), "Codex response");
        assert_eq!(window_title("  "), "Assistant response");
    }

    #[test]
    fn only_the_reader_window_hides_instead_of_quitting() {
        assert!(hides_on_close(WINDOW_LABEL));
        assert!(!hides_on_close("main"));
        assert!(!hides_on_close("global-task-launcher"));
    }

    #[test]
    fn stored_target_is_what_a_booting_window_reads() {
        let state = AssistantReaderState::default();
        assert_eq!(state.target(), None);
        state.store(AssistantReaderTarget {
            agent_id: "agent-1".to_string(),
            pane_id: "pane-1".to_string(),
            item_key: "message-assistant-turn-1:0".to_string(),
            assistant_label: "Codex".to_string(),
        });
        let target = state.target().unwrap();
        assert_eq!(target.agent_id, "agent-1");
        assert_eq!(target.item_key, "message-assistant-turn-1:0");
    }

    #[test]
    fn incomplete_targets_are_rejected() {
        let state = AssistantReaderState::default();
        let error = validate(&AssistantReaderTarget {
            agent_id: "agent-1".to_string(),
            pane_id: " ".to_string(),
            item_key: "key".to_string(),
            assistant_label: "Codex".to_string(),
        })
        .unwrap_err();
        assert!(error.contains("incomplete"));
        assert_eq!(state.target(), None);
    }
}
