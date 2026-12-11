import type { SpawnConfiguration } from '../../../src/types/generated/SpawnConfiguration';

export function namedLaunchConfiguration(overrides: Partial<SpawnConfiguration> = {}): SpawnConfiguration {
  return {
    id: 'launch/iceman-contributor-free',
    name: '[GO] Iceman Contributor Free',
    spawn_option_id: 'opencode',
    model: null,
    effort: null,
    extra_args: null,
    resolved: {
      configuration_id: 'launch/iceman-contributor-free',
      configuration_name: '[GO] Iceman Contributor Free',
      spawn_option_id: 'opencode',
      harness: { id: 'opencode', name: 'OpenCode', harness: 'opencode2' },
      route: null,
      verification: null,
      model: null,
      effort: null,
      extra_args: null,
      agent: null,
    },
    ...overrides,
  };
}

export function bareLaunchSnapshot(overrides: Partial<SpawnConfiguration> = {}): SpawnConfiguration {
  return namedLaunchConfiguration({
    id: 'launch/opencode',
    name: 'OpenCode',
    resolved: {
      configuration_id: 'launch/opencode',
      configuration_name: 'OpenCode',
      spawn_option_id: 'opencode',
      harness: { id: 'opencode', name: 'OpenCode', harness: 'opencode2' },
      route: null,
      verification: null,
      model: null,
      effort: null,
      extra_args: null,
      agent: null,
    },
    ...overrides,
  });
}
