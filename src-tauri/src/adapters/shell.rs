use super::{
    PrepareShellAgentLaunchRequest, PreparedShellAgentLaunch, apply_shell_cli_model,
    prepared_shell_agent, record_shell_session_lineage, reusable_session_agent, same_dir,
    shell_cli_model,
};
use crate::state::AppState;
use crate::workspace::{AgentInfo, PrepareAgentWorkspaceRequest, prepare_agent_workspace};

impl PrepareShellAgentLaunchRequest {
    pub(super) fn passthrough(self, binary: String) -> PreparedShellAgentLaunch {
        PreparedShellAgentLaunch {
            binary,
            cwd: self.cwd,
            args: self.args,
            envs: Vec::new(),
            supervised: false,
        }
    }
}

/// Provider-specific selectors, after parsing native flags. The caller supplies
/// the effective cwd (which can differ from the shell's cwd, e.g. `codex -C`).
#[derive(Default)]
pub(super) struct ShellSession<'a> {
    pub resume_id: Option<&'a str>,
    pub fork_point: Option<&'a str>,
    pub resume_latest: bool,
    pub effort: Option<String>,
}

impl ShellSession<'_> {
    pub(super) fn resolve(
        self,
        state: &AppState,
        request: &PrepareShellAgentLaunchRequest,
        adapter_id: &str,
        group_id: String,
        cwd: &str,
    ) -> Result<AgentInfo, String> {
        // A reserved launch takes precedence. An invalid reservation must
        // fail, never silently fall back to a different session.
        let existing = match prepared_shell_agent(
            state,
            adapter_id,
            request.prepared_agent_id.as_deref(),
            &request.pane_id,
            &group_id,
            cwd,
        )? {
            Some(agent) => Some(agent),
            None if self.resume_latest && self.resume_id.is_none() => state
                .list_agents()?
                .into_iter()
                .filter(|agent| {
                    agent.adapter == adapter_id
                        && agent.pane_id.is_none()
                        && agent.session_id.is_some()
                        && same_dir(&agent.worktree_dir, cwd)
                })
                .max_by_key(|agent| agent.created_at),
            None => reusable_session_agent(state, adapter_id, self.resume_id, cwd)?,
        };
        let model = shell_cli_model(&request.args);
        let agent = match existing {
            Some(agent) => agent,
            None => prepare_agent_workspace(
                state,
                PrepareAgentWorkspaceRequest {
                    group_id: Some(group_id),
                    base_repo: Some(cwd.to_owned()),
                    base_ref: Some("HEAD".to_owned()),
                    adapter: adapter_id.to_owned(),
                    model: model.clone(),
                    effort: self.effort,
                    use_worktree: false,
                },
            )?,
        };
        let agent = record_shell_session_lineage(
            state,
            agent,
            adapter_id,
            self.fork_point,
            self.resume_id,
            cwd,
        )?;
        apply_shell_cli_model(state, agent, model)
    }
}
