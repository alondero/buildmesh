import type { SavedPrompt } from '../types/generated/SavedPrompt';

export const MESH_SETUP_PROMPT_ID = 'builtin:mesh-setup';

// Built-ins stay immutable; the editor saves a personalized copy into preferences.
export const BUILT_IN_PROMPTS: readonly SavedPrompt[] = [
  { id: MESH_SETUP_PROMPT_ID, name: 'Set up this Mesh for Buildmesh', body: "You are running inside Buildmesh, which runs coding agents side by side in Git worktrees of this repository. Inspect this repository and propose the Buildmesh settings for its Mesh so that building, running and parallel worktrees work well. You only propose: the user reviews and applies the proposal in Project settings.\n\nUse the Buildmesh Mesh Setup tools get_mesh_setup and propose_mesh_setup. If you do not have them, send JSON-RPC by HTTP POST to the URL in the BUILDMESH_MCP_URL environment variable with the header \"Authorization: Bearer <BUILDMESH_SETUP_TOKEN>\", for example the body {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"get_mesh_setup\",\"arguments\":{}}}; the answer is in result.content[0].text. Inside WSL, use curl.exe: Linux curl cannot reach Buildmesh on Windows. Never print the token. If those variables are missing, stop and tell the user to start this prompt from Buildmesh.\n\nStart with get_mesh_setup: it lists every setting with its current value and meaning, what Buildmesh detected, any proposal still pending, and the checklist to follow. Ask the user before changing project files. Finish by summarising what you proposed, what you left unchanged and any follow-up work." },
  { id: 'builtin:review', name: 'Review project quality', body: 'Read the project instructions and review the code on this checkout for actionable bugs. Prioritize important workflows and inspect their tests. Report findings with file locations, severity, and concrete failure scenarios. Separate required fixes from optional suggestions. You are a fresh agent; no previous conversation or another agent’s changes are provided.' },
  { id: 'builtin:diagnose', name: 'Diagnose a failing check', body: 'Find the failing build, test, or lint check in this project. Reproduce the failure, trace its cause, and implement a focused fix. Run the affected checks and explain what changed and any remaining failures.' },
  { id: 'builtin:orient', name: 'Explore this project', body: 'Read the project instructions and inspect the codebase. Explain the architecture, main workflows, key modules, and how to build and test it. Highlight the best entry points for making changes.' },
  { id: 'builtin:tests', name: 'Find missing test coverage', body: 'Read the project instructions and inspect the code and tests on this checkout. Identify important behavior that is untested, prioritize realistic failure scenarios, and add focused regression tests. Run the affected tests and summarize the coverage added.' },
];

export function searchPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const words = query.toLocaleLowerCase().trim().split(/\s+/);
  return prompts.filter(prompt => words.every(word => `${prompt.name}\n${prompt.body}`.toLocaleLowerCase().includes(word)));
}
