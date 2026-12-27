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
    /// An explicitly approved ancestor of the document folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_root: Option<PathBuf>,
    pub allow_json: bool,
    pub allow_network: bool,
}

impl Settings {
    /// A static site always receives JSON and network access; a single file
    /// can never read JSON and keeps only its network choice.
    pub fn normalized(self) -> Self {
        Self {
            static_site: self.static_site,
            site_root: self.site_root.filter(|_| self.static_site),
            allow_json: self.static_site,
            allow_network: self.static_site || self.allow_network,
        }
    }
}

#[derive(Clone)]
pub struct Grant {
    pub owner: String,
    pub source: PathBuf,
    pub root: Option<PathBuf>,
    /// None preserves the explicit CLI bundle policy.
    pub settings: Option<Settings>,
    pub configurable: bool,
    /// A confirmed outside link starts offline and never inherits or saves
    /// site preferences from another workspace.
    pub session_only: bool,
    pub blocked: HashSet<PathBuf>,
    pub network_blocked: bool,
    pub replaces: Option<String>,
}

impl Grant {
    pub fn suggested_root(&self) -> Option<&Path> {
        if self.blocked.is_empty() {
            return None;
        }
        self.source
            .parent()?
            .ancestors()
            .find(|root| self.blocked.iter().all(|path| path.starts_with(root)))
    }

    // Group nested dependencies by the first folder under the proposed root.
    pub fn blocked_paths(&self) -> Vec<String> {
        let Some(root) = self.suggested_root() else {
            return Vec::new();
        };
        self.blocked
            .iter()
            .filter_map(|path| {
                let mut parts = path.strip_prefix(root).ok()?.iter();
                let first = parts.next()?.to_string_lossy();
                Some(if parts.next().is_some() {
                    format!("{first}/")
                } else {
                    first.into_owned()
                })
            })
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .take(3)
            .collect()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub source: String,
    /// For display only; the home directory is abbreviated to `~`.
    pub folder: String,
    pub settings: Settings,
    pub remembered: bool,
    pub session_only: bool,
    pub blocked_assets: usize,
    pub blocked_paths: Vec<String>,
    pub blocked_styles_and_scripts: bool,
    pub suggested_root: Option<PathBuf>,
    pub network_blocked: bool,
}

/// Display form of the site folder, with the home directory written as `~`.
pub fn display_folder(folder: &Path) -> String {
    match dirs::home_dir().and_then(|home| folder.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) if rest.as_os_str().is_empty() => "~".to_string(),
        Some(rest) => format!("~/{}", rest.to_string_lossy()),
        None => folder.to_string_lossy().to_string(),
    }
}

pub const CSP_REPORT_PATH: &str = "/__qmux/csp-report";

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_sites_always_allow_json_and_network() {
        let site = Settings {
            static_site: true,
            ..Default::default()
        }
        .normalized();
        assert!(site.allow_json && site.allow_network);
        let file = Settings {
            static_site: false,
            allow_json: true,
            allow_network: true,
            ..Default::default()
        }
        .normalized();
        assert!(!file.allow_json && file.allow_network);
    }

    #[test]
    fn display_folder_abbreviates_home() {
        let Some(home) = dirs::home_dir() else { return };
        assert_eq!(display_folder(&home), "~");
        assert_eq!(display_folder(&home.join("Code/site")), "~/Code/site");
        assert_eq!(display_folder(Path::new("/opt/site")), "/opt/site");
    }
}
