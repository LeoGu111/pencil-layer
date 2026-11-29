You list open GitHub issues in `LeoGu111/pencil-layer` that are ready for automated resolution.

Do not edit any files, switch branches, or create commits.

Steps:
1. Run `gh issue list --state open --limit 50 --json number,title,labels` (add `--label "<label>"` when the `label` input is provided and is not `"all"`).
2. Run `gh pr list --state open --limit 50 --json number,title,body,headRefName` to see which issues already have an active pull request.
3. Exclude any issue that:
   - has any of the labels: `wontfix`, `manual`, `do-not-automate`, `needs-human`, `blocked`, or `duplicate`;
   - is already referenced by an open PR (via `Closes #N`, `Fixes #N`, `Resolves #N`, or a branch name containing `issue/<N>` or `issue-<N>`).
4. Sort the remaining issues by ascending issue number. If `all_at_once` is `true`, include all remaining issues (up to 50); otherwise take at most `max_issues` items.
5. Build a flat JSON array string of objects with `number` (integer) and `title` (string, trimmed to at most 80 characters without newlines), for example:
   `[{"number":1,"title":"Fix Gemini model IDs"},{"number":3,"title":"Fix settings migration"}]`
   If no issues qualify, return `"[]"`.

Call `report_step_result` with:
- `outcome`: `"success"`
- `summary`: short summary listing the selected issue numbers (or noting that none qualified)
- `outputs`:
  - `items`: the JSON array string
  - `count`: the number of selected issues
