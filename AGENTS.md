# Working on archon-forge-gitlab

This repository hosts the GitLab Forge plugin on GitHub. Use GitHub for its
issues and pull requests. Exercise GitLab behavior with local fixtures.

## Development and verification

- Use English for code comments, tests, documentation and user-facing messages.
- Use the Bun version pinned in `package.json`. In a fresh checkout, run
  `bun install --frozen-lockfile`, then `bun run test` and `bun run build`.
  The build smoke-tests the native executable.
- For changes to Archon integration, also run `bun run smoke` after the build
  with Archon 0.21.0 on PATH. Use fake tokens and loopback servers. Keep real
  credentials, private repository details and request logs out of test data and PRs.
- Keep Forge capabilities, tests and README examples consistent. For protocol
  upgrades, follow [the snapshot instructions](vendor/README.md).

## Archon Software Factory

- During the build stage, commit only the requested changes on the assigned
  worktree branch. Push that branch with `git push -u origin HEAD`.
- Reuse the branch's existing PR for fixes. Otherwise open one draft PR against
  `main` using the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Link the
  source issue with `Closes #N` and finish with a `## Proof` section that maps
  each acceptance criterion to evidence. Report any checks that could not run.
- Leave merging to the land stage after human approval and a green
  `Test and build` check on the current PR revision. Never push directly to
  `main`, create release tags or publish releases from a factory run.
