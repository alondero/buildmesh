const LONG_CONFIG_ID = 'launch/careful-reviewer-for-the-long-running-payment-migration-2026';
const LONG_CONFIG_LABEL = 'Careful reviewer for the long-running payment migration';

const capabilities = {
  harness_id: 'anthropic', background_inference: null,
  supports_resume: true, auto_resume_on_startup: true,
  requires_attention_hook: true,
  attention_capability: { kind: 'hook', events: ['turn_completed'], launch_mode: 'skip_permissions', trust: null, min_version: null },
  supports_passive_turn_watcher: false, supports_native_turn_pull: false,
  supports_result_file_handoff: true,
  produces_readable_transcript: true,
  supports_model_override: true, supports_model_effort_discovery: false, supports_agent: false, supports_effort_override: true,
  supports_extra_args: true, supports_prefill: true, accepts_initial_prompt: true, is_plain_terminal: false,
  effort_control: { kind: 'closed', allowed: ['low', 'medium', 'high'] },
  permission_modes: [], default_permission_mode: null,
  available_on: ['windows', 'macos', 'linux'],
};

const providers = [
  {
    id: 'anthropic', label: 'Claude', color: '#d97757', icon: 'C',
    resumable: true, harness_id: 'anthropic', provider_id: null,
    is_proxied: false, group_key: 'anthropic', capabilities,
  },
  {
    id: LONG_CONFIG_ID, label: LONG_CONFIG_LABEL, color: '#d97757', icon: 'C',
    resumable: true, harness_id: 'codex', provider_id: null,
    is_proxied: false, group_key: 'codex',
    capabilities: { ...capabilities, harness_id: 'codex' },
    configuration: {
      id: LONG_CONFIG_ID, name: LONG_CONFIG_LABEL, spawn_option_id: 'codex',
      model: null, effort: null, extra_args: null,
    },
  },
];

export default {
  list_providers: providers,
  list_routing_options: providers,
};
