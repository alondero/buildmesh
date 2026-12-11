export function MeshCreateExplainer({ id }: { id: string }) {
  return (
    <section
      aria-label="What a mesh is"
      className="mb-4 rounded-md border border-border-subtle bg-bg-card px-3 py-2.5"
    >
      <div id={id}>
      <p className="text-micro text-text-primary">
        A <span className="font-semibold">mesh</span> is one project workspace: a local folder plus
        the agents you run against it.
      </p>
      <p className="mt-1.5 text-micro text-text-secondary">
        In a Git repository, each agent gets its own isolated worktree and writes there — not in
        your checkout. Without one, agents work directly in the folder you pick.
      </p>
      <p className="mt-1.5 text-micro text-text-muted">
        Next: create the mesh → spawn an agent → inspect its diff → review the changes.
      </p>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-micro text-accent-cyan">Learn more</summary>
        <ul className="mt-1.5 space-y-1 text-micro text-text-secondary">
          <li>
            <span className="text-text-primary">Worktree nodes.</span> Each agent owns a separate
            checkout of the repository, cut from the mesh&apos;s base ref. It is removed together
            with the agent.
          </li>
          <li>
            <span className="text-text-primary">Root nodes.</span> An agent can also run directly in
            the mesh folder, bypassing isolation.
          </li>
          <li>
            <span className="text-text-primary">Warm pool.</span> Buildmesh can pre-cut a worktree so
            a new agent starts immediately instead of waiting for the checkout.
          </li>
          <li>
            <span className="text-text-primary">No repository.</span> A folder with no Git repository
            — or a bare one — cannot cut worktrees, so its agents run in the folder itself.
          </li>
          <li>
            <span className="text-text-primary">Changeable later.</span> Worktree strategy, starting
            point and default provider live in Project Settings.
          </li>
        </ul>
      </details>
    </section>
  );
}
