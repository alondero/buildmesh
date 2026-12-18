const NOT_SET = 'Not set';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function namedPair(item: unknown, left: string, right: string, joiner: string): string {
  if (!isRecord(item)) return JSON.stringify(item);
  return `${String(item[left] ?? '')}${joiner}${String(item[right] ?? '')}`;
}

export function formatSetupValue(setting: string, value: unknown): string[] {
  if (value === null || value === undefined || value === '') return [NOT_SET];
  if (typeof value === 'boolean') return [value ? 'On' : 'Off'];
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  if (setting === 'custom_commands' && Array.isArray(value)) {
    return value.length === 0 ? ['None'] : value.map(item => namedPair(item, 'name', 'command', ': '));
  }
  if (setting === 'worktree_environment' && isRecord(value)) {
    const setup = typeof value.setup_command === 'string' && value.setup_command ? value.setup_command : NOT_SET;
    const variables = Array.isArray(value.variables) ? value.variables : [];
    return [`Setup command: ${setup}`, ...variables.map(item => namedPair(item, 'name', 'value', '='))];
  }
  return [JSON.stringify(value)];
}
