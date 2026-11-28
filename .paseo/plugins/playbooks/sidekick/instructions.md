Rules of this repository (`LeoGu111/pencil-layer` / Ink Pages) for the Sidekick. They add to its built-in rules, never replace them.

- GitHub issues are intended to be processed end-to-end without human intervention using `issue-to-merge` (single issue) or `process-issues` (batch fan-out).
- Both playbooks run with `manager: { mode: none }` and `isolation: { mode: worktree, base: main }`, so step agents run directly without blocking on human approval gates.
- Escalate to a human only for security/credential/secret issues, destructive production release tags, or repeated non-converging failures that need architectural direction.
- Pull requests follow `paseo.json` conventions: Conventional Commits with scope, a one-paragraph summary, `Closes #<issue_number>`, and a `## Test plan` section.
- Every code change must pass `npm test`, `npm run lint`, and `npm run build` before merging.
