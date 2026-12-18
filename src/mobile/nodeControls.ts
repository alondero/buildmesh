import type { AgentNode, Provider } from "./api";

export function providerForNode(
  node: Pick<AgentNode, "provider" | "launch_configuration">,
  providers: readonly Provider[] | undefined,
): Provider | undefined {
  const ids = [
    node.provider,
    node.launch_configuration?.spawn_option_id,
    node.launch_configuration?.id,
    node.launch_configuration?.resolved?.harness.id,
    node.launch_configuration?.resolved?.harness.harness,
  ].filter((id): id is string => Boolean(id));
  for (const id of ids) {
    const exact = providers?.find((provider) => provider.id === id);
    if (exact) return exact;
  }
  for (const id of ids) {
    const harness = providers?.find(
      (provider) => provider.harness_id === id && !provider.configuration,
    );
    if (harness) return harness;
  }
  return undefined;
}

export function supportsResumeForNode(
  node: Pick<AgentNode, "provider" | "launch_configuration">,
  providers: readonly Provider[] | undefined,
): boolean {
  return providerForNode(node, providers)?.capabilities?.supports_resume === true;
}

export function canRestartNode(
  node: Pick<AgentNode, "provider" | "launch_configuration" | "status">,
  providers: readonly Provider[] | undefined,
): boolean {
  return node.status === "error" && supportsResumeForNode(node, providers);
}

export function canResumeNode(
  node: Pick<AgentNode, "provider" | "launch_configuration" | "status" | "cli_session_id">,
  providers: readonly Provider[] | undefined,
): boolean {
  return (
    node.status === "suspended" &&
    Boolean(node.cli_session_id?.trim()) &&
    supportsResumeForNode(node, providers)
  );
}
