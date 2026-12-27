//! Pane-scoped credentials, file-preview grants, and their revocation.
//! AppState retains the same shared model and lock ownership.

use super::*;
use std::path::Path;

#[derive(Clone, Copy, PartialEq)]
enum PreviewPolicy {
    Local,
    Fixed,
    OutsideLink,
}

impl AppState {
    /// Returns the read-only file-preview token scoped to one pane.
    pub fn pane_file_token(&self, pane_id: &str) -> Result<String, String> {
        let mut tokens = self
            .inner
            .file_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = tokens.get(pane_id) {
            return Ok(existing.clone());
        }
        let token = random_token()?;
        Ok(tokens.entry(pane_id.to_string()).or_insert(token).clone())
    }

    pub fn pane_for_file_token(&self, token: &str) -> Option<String> {
        let tokens = self
            .inner
            .file_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens
            .iter()
            .find_map(|(pane_id, pane_token)| (pane_token == token).then(|| pane_id.clone()))
    }

    pub fn exact_file_preview_token(
        &self,
        pane_id: &str,
        path: &std::path::Path,
    ) -> Result<String, String> {
        self.file_preview_token_with_policy(pane_id, path, None, PreviewPolicy::Local)
    }

    pub fn visualization_preview_token(
        &self,
        pane_id: &str,
        path: &std::path::Path,
    ) -> Result<String, String> {
        self.file_preview_token_with_policy(pane_id, path, None, PreviewPolicy::Fixed)
    }

    /// A snapshot capability never inherits the viewing pane's filesystem roots.
    pub fn strict_file_preview_token(
        &self,
        pane_id: &str,
        path: &std::path::Path,
    ) -> Result<String, String> {
        self.file_preview_token_with_policy(pane_id, path, None, PreviewPolicy::Fixed)
    }

    /// Suggest a checkout (including linked worktrees), falling back to the
    /// containing folder. Never suggest a whole home or qmux state directory.
    pub fn outside_link_folder<'a>(&self, source: &'a Path) -> Option<&'a Path> {
        let folder = source.parent()?;
        let home = dirs::home_dir().map(|path| path.canonicalize().unwrap_or(path));
        let workspace = &self.inner.config.workspace_root;
        let workspace = workspace
            .canonicalize()
            .unwrap_or_else(|_| workspace.clone());
        let eligible = |dir: &Path| {
            dir.parent().is_some()
                && !home.as_ref().is_some_and(|home| home.starts_with(dir))
                && !workspace.starts_with(dir)
        };
        if !eligible(folder) {
            return None;
        }
        Some(
            folder
                .ancestors()
                .take_while(|dir| eligible(dir))
                .find(|dir| dir.join(".git").exists())
                .unwrap_or(folder),
        )
    }

    pub fn preview_click_approved(&self, pane_id: &str, canonical: &Path) -> bool {
        self.inner
            .preview_click_folders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(pane_id)
            .is_some_and(|folders| folders.iter().any(|dir| canonical.starts_with(dir)))
    }

    /// Called only for a confirmed click or a subsequent click within its
    /// canonical folder. Each preview gets just its own source file.
    pub fn outside_link_preview_token(
        &self,
        pane_id: &str,
        source: &Path,
        remember: Option<&Path>,
    ) -> Result<String, String> {
        if !source.is_absolute()
            || self.pane_file_roots(pane_id).is_empty()
            || !crate::local_link_needs_preview(source)
        {
            return Err("Preview requires a local pane and a previewable file".into());
        }
        if remember.is_some() && remember != self.outside_link_folder(source) {
            return Err("The suggested folder changed. Reopen the link.".into());
        }
        let token =
            self.file_preview_token_with_policy(pane_id, source, None, PreviewPolicy::OutsideLink)?;
        if let Some(folder) = remember {
            self.inner
                .preview_click_folders
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(pane_id.to_string())
                .or_default()
                .insert(folder.to_path_buf());
        }
        Ok(token)
    }

    /// Explicitly grant this artifact access to a bundle directory. The caller
    /// must obtain the root from an authenticated open request, never page content.
    pub fn bundle_file_preview_token(
        &self,
        pane_id: &str,
        path: &std::path::Path,
        root: &std::path::Path,
    ) -> Result<String, String> {
        let root = crate::file_server::resolve_under_roots(root, &self.pane_file_roots(pane_id))
            .filter(|root| root.is_dir())
            .ok_or("bundle root is outside this pane's preview folders or is not a directory")?;
        let source = std::fs::canonicalize(path)
            .ok()
            .filter(|source| source.starts_with(&root))
            .ok_or("artifact source is outside the bundle root")?;
        self.file_preview_token_with_policy(pane_id, &source, Some(root), PreviewPolicy::Local)
    }

    fn file_preview_token_with_policy(
        &self,
        pane_id: &str,
        path: &std::path::Path,
        bundle_root: Option<std::path::PathBuf>,
        policy: PreviewPolicy,
    ) -> Result<String, String> {
        if !self.pane_exists(pane_id)? {
            return Err(format!("pane {pane_id} was not found"));
        }
        self.mint_file_preview_token(pane_id, path, bundle_root, policy)
    }

    pub fn research_local_file_path(
        &self,
        tree_id: &str,
        node_id: &str,
        path: &str,
        preview: bool,
    ) -> Result<std::path::PathBuf, String> {
        let node = self.research_node(node_id)?;
        if node.tree_id != tree_id {
            return Err("file link belongs to another research tree".to_string());
        }
        if node.origin.is_some() {
            return Err("this research import has no verified local file context".to_string());
        }
        let workspace = self.research_workspace_for_node(node_id)?;
        if workspace.is_remote() || workspace.imported_research_archive_id.is_some() {
            return Err(
                "local file actions are unavailable for remote or imported research".to_string(),
            );
        }
        let cwd = std::path::Path::new(if node.worktree_dir.is_empty() {
            &workspace.dir
        } else {
            &node.worktree_dir
        });
        let canonical = crate::canonical_os_action_path(path, Some(cwd))?;
        let mut preview_roots = vec![cwd.to_path_buf(), std::path::PathBuf::from(&workspace.dir)];
        if let Some(brain_dir) = crate::adapters::antigravity::antigravity_brain_dir() {
            preview_roots.push(brain_dir);
        }
        if preview && crate::file_server::resolve_under_roots(&canonical, &preview_roots).is_none()
        {
            return Err("file is outside this research node's preview folders; use Reveal or Open with default app".to_string());
        }
        Ok(canonical)
    }

    pub fn research_file_preview(
        &self,
        tree_id: &str,
        node_id: &str,
        path: &str,
    ) -> Result<String, String> {
        let canonical = self.research_local_file_path(tree_id, node_id, path, true)?;
        let port = self
            .file_server_port()
            .ok_or("the file server is not running")?;
        let token = self.mint_file_preview_token(
            &format!("__research_node__:{node_id}"),
            &canonical,
            None,
            PreviewPolicy::Local,
        )?;
        Ok(crate::file_server::file_url(port, &token, &canonical))
    }

    fn mint_file_preview_token(
        &self,
        pane_id: &str,
        path: &std::path::Path,
        bundle_root: Option<std::path::PathBuf>,
        policy: PreviewPolicy,
    ) -> Result<String, String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|err| format!("failed to resolve {}: {err}", path.display()))?;
        let session_only = policy == PreviewPolicy::OutsideLink;
        if session_only && canonical != path {
            return Err("Preview source changed. Reopen the link.".into());
        }
        if !canonical.is_file() {
            return Err(format!("{} is not a file", canonical.display()));
        }
        // Recheck the final canonical source against the fixed grant, including
        // when a filesystem writer replaces a component during grant creation.
        if bundle_root
            .as_ref()
            .is_some_and(|root| !canonical.starts_with(root))
        {
            return Err("artifact source is outside the bundle root".to_string());
        }
        let configurable = crate::artifact_preview::html(&canonical)
            && match policy {
                PreviewPolicy::Local => self.preview_folder_authorized(pane_id, &canonical),
                PreviewPolicy::Fixed => false,
                PreviewPolicy::OutsideLink => self.outside_link_folder(&canonical).is_some(),
            };
        let settings = if bundle_root.is_some() {
            None
        } else {
            let remembered = if configurable && !session_only {
                persistence::load_preferences(&self.inner.config.workspace_root)
                    .ok()
                    .and_then(|p| {
                        p.artifact_preview_folders
                            .get(&canonical.parent()?.to_string_lossy().to_string())
                            .cloned()
                    })
                    .map(crate::artifact_preview::Settings::normalized)
                    .filter(|settings| {
                        settings.site_root.as_deref().is_none_or(|root| {
                            self.preview_site_root_authorized(pane_id, &canonical, root, false)
                        })
                    })
            } else {
                None
            };
            // Local HTML and confirmed outside links start offline.
            // Remote snapshots and private visualizations have no folder-mode UI;
            // preserve their existing network behavior rather than stranding them.
            Some(
                remembered.unwrap_or_else(|| crate::artifact_preview::Settings {
                    allow_network: !configurable && !session_only,
                    ..Default::default()
                }),
            )
        };
        let bundle_root = if settings.as_ref().is_some_and(|p| p.static_site) {
            settings
                .as_ref()
                .and_then(|s| s.site_root.clone())
                .or_else(|| canonical.parent().map(std::path::Path::to_path_buf))
        } else {
            bundle_root
        };
        let mut tokens = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if configurable {
            tokens.retain(|_, grant| {
                !(grant.configurable
                    && grant.owner == pane_id
                    && grant.source == canonical
                    && grant.session_only == session_only)
                    || (grant.root == bundle_root && grant.settings == settings)
            });
        }
        if let Some(existing) = tokens.iter().find_map(|(token, grant)| {
            (grant.owner == pane_id
                && grant.source == canonical
                && grant.root == bundle_root
                && grant.settings == settings
                && grant.session_only == session_only
                && grant.configurable == configurable)
                .then(|| token.clone())
        }) {
            return Ok(existing);
        }
        let token = random_token()?;
        tokens.insert(
            token.clone(),
            crate::artifact_preview::Grant {
                owner: pane_id.to_string(),
                source: canonical,
                root: bundle_root,
                settings,
                configurable,
                session_only,
                blocked: HashSet::new(),
                network_blocked: false,
                replaces: None,
            },
        );
        Ok(token)
    }

    pub fn exact_file_for_preview_token(
        &self,
        token: &str,
    ) -> Option<(String, std::path::PathBuf)> {
        let entry = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .get(token)
            .map(|grant| (grant.owner.clone(), grant.source.clone()));
        if let Some((owner, path)) = &entry
            && let Some(node_id) = owner.strip_prefix("__research_node__:")
        {
            let node = self.research_node(node_id).ok()?;
            self.research_local_file_path(&node.tree_id, node_id, path.to_str()?, true)
                .ok()?;
        }
        entry
    }

    fn preview_folder_authorized(&self, owner: &str, source: &std::path::Path) -> bool {
        let Some(folder) = source.parent() else {
            return false;
        };
        if let Some(node_id) = owner.strip_prefix("__research_node__:") {
            return self.research_node(node_id).ok().is_some_and(|node| {
                self.research_local_file_path(
                    &node.tree_id,
                    node_id,
                    &folder.to_string_lossy(),
                    true,
                )
                .is_ok()
            });
        }
        crate::file_server::resolve_under_roots(folder, &self.pane_file_roots(owner)).is_some()
    }

    pub fn artifact_policy_token(&self, url: &tauri::Url) -> Option<String> {
        self.inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .find(|token| crate::file_server::is_preview_host(url.host_str().unwrap_or(""), token))
            .cloned()
    }

    pub fn preview_settings(&self, token: &str) -> Option<crate::artifact_preview::Settings> {
        self.inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(token)
            .and_then(|g| g.settings.clone())
    }

    // Wider site roots must stay inside the project. In particular, a pane's
    // implicit access to temporary files does not make /tmp a site root.
    fn preview_site_root_authorized(
        &self,
        owner: &str,
        source: &std::path::Path,
        root: &std::path::Path,
        session_only: bool,
    ) -> bool {
        if !source
            .parent()
            .is_some_and(|folder| folder.starts_with(root))
            || root.parent().is_none()
            || dirs::home_dir().as_deref() == Some(root)
            || std::fs::canonicalize(root).ok().as_deref() != Some(root)
        {
            return false;
        }
        if session_only {
            // A separate View as site approval may include sibling assets
            // in the same checkout. Never suggest an enclosing projects dir.
            return self
                .outside_link_folder(source)
                .is_some_and(|folder| root.starts_with(folder));
        }
        if let Some(id) = owner.strip_prefix("__research_node__:") {
            let Ok(node) = self.research_node(id) else {
                return false;
            };
            let Ok(workspace) = self.research_workspace_for_node(id) else {
                return false;
            };
            let mut roots = vec![std::path::PathBuf::from(&workspace.dir)];
            if !node.worktree_dir.is_empty() {
                roots.push(node.worktree_dir.into());
            }
            return crate::file_server::resolve_under_roots(root, &roots).is_some();
        }
        crate::file_server::resolve_under_roots(root, &self.pane_file_search_roots(owner)).is_some()
    }

    pub fn record_blocked_preview_asset(&self, token: &str, path: &std::path::Path) {
        let (owner, source, active_root, session_only) = {
            let tokens = self
                .inner
                .exact_file_tokens
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(grant) = tokens.get(token) else {
                return;
            };
            if !grant.configurable || grant.blocked.len() >= 128 || grant.blocked.contains(path) {
                return;
            }
            (
                grant.owner.clone(),
                grant.source.clone(),
                grant.root.clone(),
                grant.session_only,
            )
        };
        let Some(folder) = source.parent() else {
            return;
        };
        let Some((root, relative)) = folder.ancestors().find_map(|root| {
            path.strip_prefix(root)
                .ok()
                .map(|relative| (root, relative))
        }) else {
            return;
        };
        if active_root
            .as_ref()
            .is_some_and(|active| path.starts_with(active))
            || !crate::artifact_preview::asset_allowed(relative, true)
            || (root != folder
                && !self.preview_site_root_authorized(&owner, &source, root, session_only))
            || std::fs::canonicalize(path).ok().as_deref() != Some(path)
            || !path.is_file()
        {
            return;
        }
        let mut tokens = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(grant) = tokens.get_mut(token)
            && grant.blocked.len() < 128
        {
            grant.blocked.insert(path.to_path_buf());
        }
    }

    pub fn record_blocked_preview_network(&self, host: &str) {
        let mut tokens = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(grant) = tokens.iter_mut().find_map(|(token, grant)| {
            crate::file_server::is_preview_host(host, token).then_some(grant)
        }) && grant.configurable
            && grant.settings.as_ref().is_some_and(|s| !s.allow_network)
        {
            grant.network_blocked = true;
        }
    }

    pub fn retire_replaced_preview(&self, token: &str) {
        let mut tokens = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut replaced = tokens
            .get_mut(token)
            .and_then(|grant| grant.replaces.take());
        while let Some(old) = replaced {
            replaced = tokens.remove(&old).and_then(|grant| grant.replaces);
        }
    }

    pub fn record_root_relative_preview_asset(&self, host: &str, relative: &std::path::Path) {
        let candidate = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find_map(|(token, grant)| {
                (grant.configurable
                    && grant.root.is_none()
                    && !relative.starts_with(std::path::Path::new(token))
                    && crate::file_server::is_preview_host(host, token))
                .then(|| {
                    grant
                        .source
                        .parent()
                        .map(|folder| (token.clone(), folder.join(relative)))
                })
                .flatten()
            });
        if let Some((token, path)) = candidate {
            self.record_blocked_preview_asset(&token, &path);
        }
    }

    pub fn artifact_preview_info_for_url(
        &self,
        url: &tauri::Url,
    ) -> Option<crate::artifact_preview::Info> {
        let token = self.artifact_policy_token(url)?;
        let mut info = self.artifact_preview_info(&token)?;
        if let Ok(current) = crate::file_server::resolve_preview_url(self, url) {
            info.source = current.to_string_lossy().to_string();
        }
        Some(info)
    }

    pub fn artifact_preview_info(&self, token: &str) -> Option<crate::artifact_preview::Info> {
        let grant = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(token)?
            .clone();
        if !grant.configurable
            || (!grant.session_only && !self.preview_folder_authorized(&grant.owner, &grant.source))
        {
            return None;
        }
        let blocked_paths = grant.blocked_paths();
        let suggested_root = grant
            .suggested_root()
            .filter(|root| Some(*root) != grant.source.parent())
            .map(|root| root.to_path_buf());
        let settings = grant.settings?;
        let folder = grant.source.parent()?.to_string_lossy().to_string();
        let remembered = !grant.session_only
            && persistence::load_preferences(&self.inner.config.workspace_root)
                .ok()
                .is_some_and(|p| {
                    p.artifact_preview_folders
                        .get(&folder)
                        .is_some_and(|saved| saved.clone().normalized() == settings)
                });
        Some(crate::artifact_preview::Info {
            source: grant.source.to_string_lossy().to_string(),
            folder: crate::artifact_preview::display_folder(std::path::Path::new(&folder)),
            settings,
            remembered,
            session_only: grant.session_only,
            blocked_assets: grant.blocked.len(),
            blocked_paths,
            blocked_styles_and_scripts: grant
                .blocked
                .iter()
                .any(|p| p.extension().is_some_and(|ext| ext == "css"))
                && grant
                    .blocked
                    .iter()
                    .any(|p| p.extension().is_some_and(|ext| ext == "js" || ext == "mjs")),
            suggested_root,
            network_blocked: grant.network_blocked,
        })
    }

    pub fn configure_artifact_preview(
        &self,
        token: &str,
        settings: crate::artifact_preview::Settings,
        remember: bool,
    ) -> Result<String, String> {
        let settings = settings.normalized();
        let mut grant = self
            .inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(token)
            .cloned()
            .ok_or("preview is no longer available")?;
        if !grant.configurable
            || grant.settings.is_none()
            || (!grant.session_only && !self.preview_folder_authorized(&grant.owner, &grant.source))
        {
            return Err("this preview cannot grant a local site folder".into());
        }
        let canonical = std::fs::canonicalize(&grant.source).map_err(|e| e.to_string())?;
        if canonical != grant.source || !canonical.is_file() {
            return Err("preview source changed; reopen it first".into());
        }
        let folder = canonical
            .parent()
            .ok_or("missing preview folder")?
            .to_path_buf();
        let port = self
            .file_server_port()
            .ok_or("the file server is not running")?;
        let next = random_token()?;
        let key = folder.to_string_lossy().to_string();
        if let Some(root) = settings.site_root.as_deref()
            && ((grant.suggested_root() != Some(root) && grant.root.as_deref() != Some(root))
                || !self.preview_site_root_authorized(
                    &grant.owner,
                    &canonical,
                    root,
                    grant.session_only,
                ))
        {
            return Err("The suggested site folder changed. Reopen preview settings.".into());
        }
        grant.root = settings
            .static_site
            .then(|| settings.site_root.clone().unwrap_or(folder));
        grant.settings = Some(settings.clone());
        grant.blocked.clear();
        grant.network_blocked = false;
        grant.replaces = Some(token.to_string());
        let session_only = grant.session_only;
        {
            let mut tokens = self
                .inner
                .exact_file_tokens
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            // Rotate the origin on every policy change. The old capability is
            // revoked once the new origin serves its first request.
            if !tokens.contains_key(token) {
                return Err("preview was closed while applying its settings".into());
            }
            tokens.retain(|_, pending| pending.replaces.as_deref() != Some(token));
            tokens.insert(next.clone(), grant);
        }
        if !session_only
            && let Err(error) =
                persistence::update_preferences(&self.inner.config.workspace_root, |preferences| {
                    if remember {
                        preferences
                            .artifact_preview_folders
                            .insert(key.clone(), settings.clone());
                    } else {
                        preferences.artifact_preview_folders.remove(&key);
                    }
                })
        {
            let mut tokens = self
                .inner
                .exact_file_tokens
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tokens.remove(&next);
            return Err(error);
        }
        Ok(crate::file_server::file_url(port, &next, &canonical))
    }

    /// Returns only an explicitly granted bundle scope, never the pane roots.
    pub fn preview_resource_scope(&self, token: &str) -> Option<std::path::PathBuf> {
        self.inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(token)
            .and_then(|grant| grant.root.clone())
    }

    /// Root-relative bundle resources are authorized by the same unguessable host.
    pub fn preview_token_for_host(&self, host: &str) -> Option<String> {
        self.inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find_map(|(token, grant)| {
                (grant.root.is_some() && crate::file_server::is_preview_host(host, token))
                    .then(|| token.clone())
            })
    }

    pub fn revoke_snapshot_preview(&self, path: &std::path::Path) {
        self.inner
            .exact_file_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, grant| grant.root.is_some() || grant.source != path);
    }

    /// Add one exact file to a pane's read-only preview capability. The caller
    /// must perform its own semantic authorization first (for example, proving
    /// a Codex visualization belongs to this pane's session); canonicalizing
    /// here makes the eventual file-server comparison resistant to `..` and
    /// symlink swaps.
    pub fn grant_pane_file_preview(
        &self,
        pane_id: &str,
        path: &std::path::Path,
    ) -> Result<std::path::PathBuf, String> {
        if !self.pane_exists(pane_id)? {
            return Err(format!("pane {pane_id} was not found"));
        }
        let canonical = std::fs::canonicalize(path)
            .map_err(|err| format!("failed to resolve {}: {err}", path.display()))?;
        if !canonical.is_file() {
            return Err(format!("{} is not a file", canonical.display()));
        }
        let mut grants = self
            .inner
            .file_preview_grants
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        grants
            .entry(pane_id.to_string())
            .or_default()
            .insert(canonical.clone());
        Ok(canonical)
    }

    pub fn pane_file_preview_grants(&self, pane_id: &str) -> Vec<std::path::PathBuf> {
        self.inner
            .file_preview_grants
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .get(pane_id)
            .map(|paths| paths.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Roots a preview from a pane may read. This deliberately excludes other
    /// qmux groups and any cwd at or above the private workspace root. Local
    /// temporary directories and Antigravity's brain artifact directory are
    /// explicit shared roots because agents write disposable and conversation
    /// artifacts there rather than beneath their cwd.
    pub fn pane_file_roots(&self, pane_id: &str) -> Vec<std::path::PathBuf> {
        self.pane_file_roots_inner(pane_id, true)
    }

    /// Project roots for a filename search. Shared temporary and agent artifact
    /// directories are valid for explicit previews, but far too broad for a
    /// basename lookup.
    pub fn pane_file_search_roots(&self, pane_id: &str) -> Vec<std::path::PathBuf> {
        self.pane_file_roots_inner(pane_id, false)
    }

    pub(super) fn pane_file_roots_inner(
        &self,
        pane_id: &str,
        include_temporary: bool,
    ) -> Vec<std::path::PathBuf> {
        let model = self
            .inner
            .model
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(pane) = model.panes.get(pane_id) {
            // A remote group's dir and cwd are paths on its host. Serving them
            // through the local file server would resolve those strings against
            // the local filesystem — at best a wrong file, at worst a same-named
            // local path leaking into a preview. Remote panes get no roots.
            if model
                .groups
                .get(&pane.info.group_id)
                .is_some_and(GroupInfo::is_remote)
            {
                return Vec::new();
            }
            let mut roots = Vec::new();
            let group_dir = model
                .groups
                .get(&pane.info.group_id)
                .map(|group| std::path::PathBuf::from(&group.dir));
            if let Some(group_dir) = &group_dir {
                roots.push(group_dir.clone());
            }
            let cwd = std::path::PathBuf::from(&pane.info.cwd);
            let workspace_root = &self.inner.config.workspace_root;
            let cwd_at_or_above_workspace = path_is_ancestor_or_equal(&cwd, workspace_root);
            let cwd_inside_workspace = path_is_ancestor_or_equal(workspace_root, &cwd);
            let cwd_under_own_group = group_dir
                .as_deref()
                .is_some_and(|group_dir| path_is_ancestor_or_equal(group_dir, &cwd));
            if !cwd_at_or_above_workspace && (!cwd_inside_workspace || cwd_under_own_group) {
                roots.push(cwd);
            }
            for agent in model.agents.values() {
                if agent.pane_id.as_deref() == Some(pane_id) {
                    roots.push(std::path::PathBuf::from(&agent.worktree_dir));
                }
            }
            // Include both conventional macOS spellings even though `/tmp`
            // normally canonicalizes to `/private/tmp`; `temp_dir` also covers
            // a host whose configured temporary directory lives elsewhere.
            // Also include Antigravity's brain directory so conversation and
            // subagent artifact links preview cleanly across panes.
            if include_temporary {
                for extra_root in [
                    Some(std::env::temp_dir()),
                    Some(std::path::PathBuf::from("/tmp")),
                    Some(std::path::PathBuf::from("/private/tmp")),
                    crate::adapters::antigravity::antigravity_brain_dir(),
                ]
                .into_iter()
                .flatten()
                {
                    if !roots.contains(&extra_root) {
                        roots.push(extra_root);
                    }
                }
            }
            return roots;
        }
        Vec::new()
    }

    /// Returns the control-socket token scoped to a single pane, minting one on first
    /// use. Each pane gets its own unguessable token so a process running in one pane
    /// cannot drive another pane (or the control plane) through the socket.
    pub fn pane_token(&self, pane_id: &str) -> Result<String, String> {
        let mut tokens = self
            .inner
            .pane_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = tokens.get(pane_id) {
            return Ok(existing.clone());
        }
        // Mint outside the entry API so a CSPRNG failure returns an error to this one
        // call rather than panicking inside or_insert_with and aborting the whole
        // app (killing every running agent and unsaved draft).
        let token = random_token()?;
        Ok(tokens.entry(pane_id.to_string()).or_insert(token).clone())
    }

    /// Resolves the pane a presented control token is authorized for, if any.
    pub fn pane_for_token(&self, token: &str) -> Option<String> {
        let tokens = self
            .inner
            .pane_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens
            .iter()
            .find_map(|(pane_id, pane_token)| (pane_token == token).then(|| pane_id.clone()))
    }

    /// Returns the restricted control credential injected into a remote pane.
    /// It deliberately has a separate namespace from `pane_token`: callers on
    /// the far side of SSH must pass the remote command policy in control_socket.
    pub fn pane_remote_token(&self, pane_id: &str) -> Result<String, String> {
        let mut tokens = self
            .inner
            .remote_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = tokens.get(pane_id) {
            return Ok(existing.clone());
        }
        let token = random_token()?;
        Ok(tokens.entry(pane_id.to_string()).or_insert(token).clone())
    }

    /// Whether this process already knows the surviving remote pane's token.
    pub(crate) fn has_pane_remote_token(&self, pane_id: &str) -> bool {
        self.inner
            .remote_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .contains_key(pane_id)
    }

    /// Restore only remote authority from the authenticated SSH session being
    /// reattached. Never let a host rebind another pane's or a local credential.
    pub(crate) fn restore_pane_remote_token(
        &self,
        pane_id: &str,
        token: &str,
    ) -> Result<(), String> {
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("remote session has an invalid hook credential".into());
        }
        if self.pane_for_token(token).is_some() || self.pane_for_user_token(token).is_some() {
            return Err("remote hook credential conflicts with local authority".into());
        }
        // Hold the model lock until registration completes so removal cannot
        // revoke the token and then have a late recovery put it back.
        let model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        if !model
            .panes
            .get(pane_id)
            .is_some_and(|pane| pane.info.recovered && pane.info.remote_session.is_some())
        {
            return Err("hook credential recovery requires a surviving remote pane".into());
        }
        let mut tokens = self
            .inner
            .remote_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if tokens
            .iter()
            .any(|(id, value)| id != pane_id && value == token)
        {
            return Err("remote hook credential belongs to another pane".into());
        }
        if let Some(existing) = tokens.get(pane_id) {
            return if existing == token {
                Ok(())
            } else {
                Err("remote hook credential changed during recovery".into())
            };
        }
        tokens.insert(pane_id.to_string(), token.to_string());
        Ok(())
    }

    /// Resolves a restricted SSH-forwarded credential to its owning pane.
    pub fn pane_for_remote_token(&self, token: &str) -> Option<String> {
        let tokens = self
            .inner
            .remote_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens
            .iter()
            .find_map(|(pane_id, pane_token)| (pane_token == token).then(|| pane_id.clone()))
    }

    pub fn pane_user_token(&self, pane_id: &str) -> Result<String, String> {
        let mut tokens = self
            .inner
            .user_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = tokens.get(pane_id) {
            return Ok(existing.clone());
        }
        let token = random_token()?;
        Ok(tokens.entry(pane_id.to_string()).or_insert(token).clone())
    }

    pub fn pane_for_user_token(&self, token: &str) -> Option<String> {
        let tokens = self
            .inner
            .user_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens
            .iter()
            .find_map(|(pane_id, pane_token)| (pane_token == token).then(|| pane_id.clone()))
    }

    /// Returns the least-privilege Herdr lifecycle token scoped to one local pane.
    /// Accepted only by the Herdr JSON-RPC bridge (never by `ControlRequest`).
    pub fn pane_herdr_token(&self, pane_id: &str) -> Result<String, String> {
        let mut tokens = self
            .inner
            .herdr_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = tokens.get(pane_id) {
            return Ok(existing.clone());
        }
        let token = random_token()?;
        Ok(tokens.entry(pane_id.to_string()).or_insert(token).clone())
    }

    /// Mints a fresh Herdr lifecycle token for `pane_id`, invalidating any prior
    /// token issued to an earlier `fx` invocation in the same shell pane.
    pub fn rotate_pane_herdr_token(&self, pane_id: &str) -> Result<String, String> {
        let token = random_token()?;
        let mut tokens = self
            .inner
            .herdr_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens.insert(pane_id.to_string(), token.clone());
        Ok(token)
    }

    pub fn revoke_pane_herdr_token(&self, pane_id: &str) {
        if let Ok(mut tokens) = self.inner.herdr_tokens.lock() {
            tokens.remove(pane_id);
        }
    }

    pub fn pane_for_herdr_token(&self, token: &str) -> Option<String> {
        let tokens = self
            .inner
            .herdr_tokens
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        tokens
            .iter()
            .find_map(|(pane_id, pane_token)| (pane_token == token).then(|| pane_id.clone()))
    }

    pub(crate) fn mark_fx_initial_prompt_pending(&self, agent_id: &str) {
        const TTL: std::time::Duration = std::time::Duration::from_secs(30);
        let now = std::time::Instant::now();
        let mut pending = self
            .inner
            .fx_initial_prompt_pending
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        pending.retain(|_, state| now.saturating_duration_since(state.created_at) < TTL);
        pending.insert(
            agent_id.to_string(),
            FxInitialPromptState {
                suppress_startup_idle: true,
                awaiting_first_working: true,
                created_at: now,
            },
        );
    }

    /// Consumes the one-shot startup `idle` suppression while preserving
    /// `awaiting_first_working` so the subsequent `working` report still emits
    /// `agent.prompt_submitted` and releases any fork barrier.
    pub(crate) fn consume_fx_startup_idle_suppression(&self, agent_id: &str) -> bool {
        const TTL: std::time::Duration = std::time::Duration::from_secs(30);
        let now = std::time::Instant::now();
        let mut pending = self
            .inner
            .fx_initial_prompt_pending
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        pending.retain(|_, state| now.saturating_duration_since(state.created_at) < TTL);
        if let Some(entry) = pending.get_mut(agent_id)
            && entry.suppress_startup_idle
        {
            entry.suppress_startup_idle = false;
            return true;
        }
        false
    }

    /// Consumes and clears the initial-prompt pending record when `fx` enters
    /// `working`, returning `true` if this is the initial prompt's first turn.
    pub(crate) fn consume_fx_awaiting_first_working(&self, agent_id: &str) -> bool {
        const TTL: std::time::Duration = std::time::Duration::from_secs(30);
        let now = std::time::Instant::now();
        let mut pending = self
            .inner
            .fx_initial_prompt_pending
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        pending.retain(|_, state| now.saturating_duration_since(state.created_at) < TTL);
        pending
            .remove(agent_id)
            .is_some_and(|entry| entry.awaiting_first_working)
    }

    pub(crate) fn clear_fx_initial_prompt_pending(&self, agent_id: &str) {
        let mut pending = self
            .inner
            .fx_initial_prompt_pending
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        pending.remove(agent_id);
    }

    pub(crate) fn set_fx_blocked_on_dialog(&self, agent_id: &str, blocked: bool) {
        let mut set = self
            .inner
            .fx_blocked_on_dialog
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if blocked {
            set.insert(agent_id.to_string());
        } else {
            set.remove(agent_id);
        }
    }

    pub(crate) fn take_fx_blocked_on_dialog(&self, agent_id: &str) -> bool {
        let mut set = self
            .inner
            .fx_blocked_on_dialog
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        set.remove(agent_id)
    }

    /// Advances the high-water `seq` for an `fx` agent's observed user prompts on
    /// `transcript_path`. Returns `true` only when `(transcript_path, seq)` is
    /// strictly newer than any previously seen prompt on that file.
    pub(crate) fn advance_fx_last_prompt_seq(
        &self,
        agent_id: &str,
        transcript_path: &str,
        seq: u64,
    ) -> bool {
        let mut map = self
            .inner
            .fx_last_prompt_seq
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some((prev_path, prev_seq)) = map.get(agent_id)
            && prev_path == transcript_path
            && seq <= *prev_seq
        {
            return false;
        }
        map.insert(agent_id.to_string(), (transcript_path.to_string(), seq));
        true
    }

    pub(crate) fn clear_fx_agent_runtime_state(&self, agent_id: &str) {
        self.clear_fx_initial_prompt_pending(agent_id);
        self.set_fx_blocked_on_dialog(agent_id, false);
        let mut map = self
            .inner
            .fx_last_prompt_seq
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        map.remove(agent_id);
    }

    pub(super) fn revoke_pane_credentials(&self, pane_id: &str) {
        // Pane credentials are captured by in-pane processes; once the pane is gone
        // for good they can never legitimately be used again. Revoke every namespace
        // rather than leave a credential resolving to a pane that no longer exists.
        // These locks stay separate from `model`.
        if let Ok(mut tokens) = self.inner.pane_tokens.lock() {
            tokens.remove(pane_id);
        }
        if let Ok(mut tokens) = self.inner.remote_tokens.lock() {
            tokens.remove(pane_id);
        }
        if let Ok(mut tokens) = self.inner.user_tokens.lock() {
            tokens.remove(pane_id);
        }
        if let Ok(mut tokens) = self.inner.herdr_tokens.lock() {
            tokens.remove(pane_id);
        }
        if let Ok(mut tokens) = self.inner.file_tokens.lock() {
            tokens.remove(pane_id);
        }
        if let Ok(mut tokens) = self.inner.exact_file_tokens.lock() {
            tokens.retain(|_, grant| grant.owner != pane_id);
        }
        if let Ok(mut grants) = self.inner.file_preview_grants.lock() {
            grants.remove(pane_id);
        }
        if let Ok(mut folders) = self.inner.preview_click_folders.lock() {
            folders.remove(pane_id);
        }
        // Drop the pane's send lock so the map doesn't grow for the process lifetime.
        // Separate lock from `model`.
        if let Ok(mut locks) = self.inner.pane_send_locks.lock() {
            locks.remove(pane_id);
        }
    }
}
