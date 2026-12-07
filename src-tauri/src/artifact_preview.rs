//! Restricted static-site previews configured only through the trusted app UI.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub static_site: bool,
    pub allow_json: bool,
    pub allow_network: bool,
}

#[derive(Clone)]
pub struct Grant {
    pub owner: String,
    pub source: PathBuf,
    pub root: Option<PathBuf>,
    /// None preserves the explicit CLI bundle policy.
    pub settings: Option<Settings>,
    pub configurable: bool,
    pub blocked: HashSet<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub source: String,
    pub folder: String,
    pub settings: Settings,
    pub remembered: bool,
    pub blocked_assets: usize,
}

pub fn asset_allowed(relative: &Path, allow_json: bool) -> bool {
    if relative.components().any(|part| match part {
        Component::Normal(name) => name.to_string_lossy().starts_with('.'),
        _ => true,
    }) {
        return false;
    }
    let ext = relative
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "html"
            | "htm"
            | "css"
            | "js"
            | "mjs"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "avif"
            | "svg"
            | "ico"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "wasm"
    ) || (allow_json && ext == "json")
}

pub fn html(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}
