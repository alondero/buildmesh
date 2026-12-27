use crate::agent::capabilities::HarnessDescriptor;
use crate::agent::launch::{default_prepare, HarnessLaunchInput, PreparedHarnessLaunch};
use crate::agent::provider::{
    claude_direct_recipe, AgentProvider, LaunchRuntime, Platform, SpawnRecipe, UiMeta,
};
use crate::env::ResolvedPath;
use crate::models::EnvType;

pub struct ClaudeCloudAdapter;
pub static CLAUDE_CLOUD: ClaudeCloudAdapter = ClaudeCloudAdapter;

fn cloud_arg(value: &str) -> String {
    format!("--cloud={value}")
}

impl AgentProvider for ClaudeCloudAdapter {
    fn prepare_launch(&self, input: HarnessLaunchInput<'_>) -> PreparedHarnessLaunch {
        let mut input = input;
        if matches!(
            input.session,
            crate::agent::launch::SessionIdModeRef::Resume { .. }
        ) && input.prefill.take().is_some()
        {
            tracing::warn!("claude cloud: a prompt cannot be added while reopening a session");
        }
        input.prefill = input.prefill.map(str::trim).filter(|task| !task.is_empty());
        let mut prepared = default_prepare(self, input);
        if !prepared
            .recipe
            .base_args
            .iter()
            .any(|arg| arg.starts_with("--cloud="))
        {
            prepared.recipe.base_args.push("--cloud".into());
        }
        prepared
            .environment
            .env_remove
            .extend(crate::services::claude_cloud::removed_environment().map(str::to_string));
        prepared
    }

    fn descriptor(&self) -> &'static HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<HarnessDescriptor> =
            std::sync::LazyLock::new(|| HarnessDescriptor {
                supports_resume: true,
                remote_session: true,
                requires_initial_prompt: true,
                supports_extra_args: true,
                supports_prefill: true,
                prefill_auto_submits: true,
                available_on: &[Platform::Windows, Platform::Macos, Platform::Linux],
                ..Default::default()
            });
        &DESCRIPTOR
    }

    fn id(&self) -> &'static str {
        "claude-cloud"
    }

    fn ui(&self) -> UiMeta {
        UiMeta {
            label: "Claude Cloud".into(),
            color: "#1d7cfc".into(),
            icon: "C".into(),
        }
    }

    fn spawn_recipe(&self, platform: Platform, _env_type: EnvType) -> SpawnRecipe {
        claude_direct_recipe(platform)
    }

    fn ensure_workspace_trusted(
        &self,
        resolved: &ResolvedPath,
        _runtime: &LaunchRuntime,
    ) -> Result<(), String> {
        crate::agent::workspace_trust::ensure_trusted(resolved);
        Ok(())
    }

    fn self_assigns_session_id(&self) -> bool {
        true
    }

    fn session_assign_args(&self, _id: &str) -> Vec<String> {
        Vec::new()
    }

    fn pty_session_id_extractor(&self) -> crate::session_capture::SessionIdExtractor {
        crate::services::claude_cloud::SESSION_ID_EXTRACTOR
    }

    fn resume_args(&self, id: &str) -> Vec<String> {
        vec![cloud_arg(id)]
    }

    fn prefill_args(&self, text: &str) -> Vec<String> {
        vec![cloud_arg(text)]
    }
}

#[cfg(test)]
#[path = "claude_cloud_tests.rs"]
mod tests;
