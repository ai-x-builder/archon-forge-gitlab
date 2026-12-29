# archon-forge-gitlab

Connect Archon Forge to GitLab.com or a self-managed GitLab instance. Workflows can
read issues, update progress comments, find or create draft merge requests (MRs) by
branch, and inspect GitLab CI checks and job logs.

This guide covers Archon **v0.21.0** and Forge protocol **1**.

## Installation

Installation requires a public GitHub release with a binary for your platform.
Archon reads [archon-plugin.json](archon-plugin.json) from the default branch and
the release tag, selects the binary, and verifies its SHA-256 checksum. The installed
plugin runs without Bun, Node.js, or `glab`.

```sh
archon plugin add ai-x-builder/archon-forge-gitlab
archon plugin list
archon forge resolve --json --data '{"remote":"git@gitlab.com:group/subgroup/project.git"}'
```

The last command works without a token. Check that `forge` and `plugin.name` both
equal `gitlab` and that `repo.path` is `group/subgroup/project`.

| Where to use it | Name |
| --- | --- |
| `archon plugin` commands | `ai-x-builder/archon-forge-gitlab` |
| Plugin manifest | `forge-gitlab` |
| Forge configuration | `gitlab` |

To install a specific version, append a tag such as `@v0.1.0` to the installation ID.
Use `archon plugin update ai-x-builder/archon-forge-gitlab` to update the plugin or
`archon plugin remove ai-x-builder/archon-forge-gitlab` to remove it. If you previously
installed a binary by hand or registered it under `forge.plugins`, check which copy
Archon discovers and remove any duplicate registration.

## Credentials and self-managed hosts

Archon uses `GITLAB_TOKEN` for GitLab.com by default. For self-managed instances, add
entries under `forge.hosts` in your user configuration at `~/.archon/config.yaml` or
`$ARCHON_HOME/config.yaml`. This example keeps GitLab.com available and assigns a
separate token variable to each self-managed host.

```yaml
forge:
  hosts:
    gitlab.example.com:
      plugin: gitlab
      token_env: GITLAB_WORK_TOKEN
    "code.example.org:8443":
      plugin: gitlab
      token_env: GITLAB_LAB_TOKEN
```

- **Hosts.** Keep only the hosts you use. Each key must match the `host[:port]` in
  the Git remote, without a scheme or path. Archon discovers the installed plugin
  automatically, so omit the binary path and `command`. Restart any long-running
  Archon processes after changing the configuration.
- **Token storage.** Set token values in Archon's environment or in a user-level
  Archon `.env` file that only you can read. Put only variable names in YAML.
  Archon reports `no_credential` if a configured variable is missing. Keep tokens
  out of repositories, remote URLs, CLI arguments, logs, and workflow files.
- **Permissions.** Use a [GitLab API token](https://docs.gitlab.com/api/rest/authentication/)
  with access to the project. For read-only operations, use `read_api` where supported.
  Writes require `api` and the corresponding project permissions. Archon passes the
  selected token to the plugin only through `ARCHON_FORGE_TOKEN`. Git uses separate
  SSH or HTTPS credentials for clone, fetch, and push.
- **API connection.** The plugin defaults to HTTPS on the remote's host and port
  and refuses redirects. GitLab must run at the site root with a certificate the
  plugin runtime trusts. Deployments under a URL subpath are unsupported. If SSH
  and HTTPS use different ports, prefer the HTTPS remote. The `--host` and
  `--api-origin` debugging options must use the same hostname. Plain HTTP is
  allowed only for loopback tests.

### Verify the configuration

These commands check URL resolution and host configuration without contacting GitLab.

```sh
archon forge resolve --json --data '{"remote":"https://gitlab.example.com/group/subgroup/project/-/issues/17","web":true}'
archon forge check --json --data '{"host":"gitlab.example.com","operations":["workitem.view","workitem.comment.upsert","pr.create","pr.view","checks.state","checks.logs"]}'
```

Check that `credentialSource` is `GITLAB_WORK_TOKEN`. To test project access, replace
the host and path below with a project you can access. This read-only check looks up
an MR by branch. It cannot verify write permissions.

```sh
archon forge check --json --data '{"repo":{"host":"gitlab.example.com","path":"group/subgroup/project"},"operations":["pr.view","pr.create"]}'
```

## From an issue to a draft MR

Archon uses `workitem` for issues and `pr` for merge requests. Use the project-specific
**IID** for each item, such as `#17` for an issue or `!21` for an MR. Pass the full
`repo` object returned by `resolve` to preserve any explicit port and `claimHost`.

1. **Choose an issue.** Start from an issue URL, poll with `workitem.opened`, or
   select entries with `kind: "issue"` from the results of `workitem.list`. Read the
   context with `workitem.view` and `workitem.comments`. Before starting automated
   work, check who authorized it, which labels apply, and what the task covers.
2. **Track progress.** Call `workitem.comment.upsert` with a stable, unique marker
   as the first line of the comment. Reuse it to update the same comment.
   `workitem.create` also requires the first line of the issue body to match
   `marker` exactly. Requested labels must already exist. Repeating the request
   won't add missing labels to an existing issue.
3. **Prepare the branch.** The workflow creates the workspace, changes and tests
   the code, pushes the branch, and verifies the full commit SHA on the remote.
4. **Find or create the MR.** Use `pr.view` to look for a matching target project,
   source project, and branches. If there is no match, call `pr.create` with the
   verified SHA as `headRevision`. The plugin checks the remote branch before
   creating the MR, then reads the MR back to verify it.
5. **Follow up.** Add the MR link to the progress comment. Pass the job's `unit`
   from `checks.state` to `checks.logs`. Once review and CI meet the project's
   requirements, the workflow can call `pr.ready`.

### Read an issue, find an MR, and check CI

These examples are read-only. Replace the host, project, branches, and IIDs with
your own values.

```sh
archon forge workitem.view --json --data '{"ref":{"repo":{"host":"gitlab.example.com","path":"group/subgroup/project"},"number":17}}'
archon forge pr.view --json --data '{"selector":{"kind":"head","repo":{"host":"gitlab.example.com","path":"group/subgroup/project"},"headRepo":{"host":"gitlab.example.com","path":"group/subgroup/project"},"head":"fix/17","base":"main"}}'
archon forge checks.state --json --data '{"ref":{"repo":{"host":"gitlab.example.com","path":"group/subgroup/project"},"number":21}}'
```

### Create a draft MR

Save the following example as `create.json`. Replace the project and branch details
and use the actual SHA of the pushed branch in `headRevision`.

```json
{
  "repo": { "host": "gitlab.example.com", "path": "group/subgroup/project" },
  "headRepo": { "host": "gitlab.example.com", "path": "group/subgroup/project" },
  "head": "fix/17",
  "headRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "base": "main",
  "title": "Handle empty input",
  "body": "Closes #17",
  "draft": true
}
```

Run `archon forge pr.create --json --data-file create.json` only in a project where
you have permission to **create an MR**. This command writes to GitLab.

The plugin provides Forge operations. To automate development, configure an Archon
workflow, its trigger, and the identity it runs under. The plugin does not receive
GitLab webhooks, clone repositories, push code, or start models. The
[isolated smoke test](scripts/smoke.ts) shows the full requests and how to reuse
a comment marker.

## Supported capabilities

Run `archon-forge-gitlab metadata` to see the capabilities advertised by your
binary. The plugin covers all [26 operations](test/sdlc-operations.yaml) that
the Archon v0.21.0 SDLC pack checks at startup. Individual calls still depend
on the GitLab API version, account permissions, and project policies.

| Area | Capabilities |
| --- | --- |
| Repository and identity | `resolve`, `resolve:subject`, `actor.self`, `repo.file`, `repo.labels.list`, `repo.label.ensure` |
| Work items and polling | `workitem.view`, `workitem.create`, `workitem.edit-body`, `workitem.close`, `workitem.search`, `workitem.list`, `workitem.opened`, `workitem.label.added` |
| Comments and labels | `workitem.comments`, `workitem.comment.upsert`, `workitem.label.add`, `workitem.label.remove`, `comment.upsert` |
| Merge requests | `pr.view`, `pr.view:any-state`, `pr.create`, `pr.edit-body`, `pr.draft`, `pr.ready`, `pr.close`, `pr.head`, `pr.files`, `pr.merge-state`, `pr.merge` |
| Discussions | `pr.threads`, `pr.thread.reply`, `pr.thread.resolve` |
| CI | `checks.state`, `checks.commit`, `checks.logs`, `checks.rerun` |

Archon rejects operations the plugin does not advertise, including submitting
formal reviews, uploading attachments, assigning users, and replacing all labels.

### Compatibility and limitations

- **Remotes and links.** The plugin supports GitLab subgroups, SSH and SCP-style
  remotes, HTTP(S) remotes, and both current and legacy issue and MR URLs. It
  handles only project-level issues and treats `/-/work_items/` links as issues.
- **Descriptions and comments.** The plugin rejects lines that could trigger
  GitLab quick actions in issue or MR descriptions and comments. To ensure
  GitLab stores the exact text the plugin verifies, omit carriage returns and
  any whitespace at the end of the comment.
- **Drafts and diffs.** [GitLab CE 12.10.8](https://gitlab.com/gitlab-org/gitlab-foss/-/raw/v12.10.8/doc/api/merge_requests.md)
  uses `WIP:` and `work_in_progress`. Modern versions use
  [draft merge requests](https://docs.gitlab.com/user/project/merge_requests/drafts/).
  The plugin queries `/api/v4/version` when needed and refuses to create an MR
  if it cannot determine how GitLab will interpret the title. On older versions,
  it falls back to `/changes` for the file list and rejects results if it cannot
  verify the file count. `pr.head` is available only for open MRs.
- **Issue closure and labels.** The plugin records the reason for closing an
  issue in a regular comment. Label updates use `add_labels` and `remove_labels`.
  If an older instance lacks these fields, the plugin never falls back to replacing
  the entire label set. It refuses to add a scoped label if doing so could silently
  replace another label. Polling for label changes requires
  [resource label events](https://docs.gitlab.com/api/resource_label_events/).
- **Merging.** `pr.merge` can enforce only `conditions.head` atomically. It cannot
  guarantee that `base` or `tree` stays unchanged. The plugin follows existing
  merge and squash policies and never changes them or enables auto-merge. If the
  plugin cannot verify the result, check the merged commit manually.
- **Required checks.** For MRs and named branches, the plugin returns
  `required: null`. A passing pipeline cannot establish that all branch
  requirements are met or that no jobs are pending. Archon triggers that rely
  on `settledChecks` therefore won't fire on that evidence alone. Older instances
  may omit the pipeline source, making it impossible to distinguish all manual
  runs on the same commit.
- **Retries and logs.** `checks.rerun` accepts only retryable jobs that match the
  current failed attempt. `checks.logs` streams the job trace and returns its
  tail, up to 64 KiB by default and 1 MiB at most. Job logs can contain sensitive
  information.

### Write outcomes and retries

Writes report `applied`, `refused`, `verification_failed`, or `outcome_unknown`.
For `verification_failed` or `outcome_unknown`, check the current state in GitLab
before deciding whether to retry.

For issues and comments with markers, the plugin coordinates local processes
through SQLite locks in `~/.cache/archon-forge-gitlab/marker-locks`. The locks
store no tokens. Concurrent writes from different machines can still create
duplicates.

## Development and testing

Use English for documentation, code comments, test descriptions, and user-facing
messages.

Use Bun 1.4.5. The repository includes an [Archon protocol snapshot](vendor/README.md),
so builds and unit tests run without a separate Archon checkout.

```sh
bun install --frozen-lockfile
bun run test
bun run build
bun run smoke
```

`bun run smoke` requires the Archon v0.21.0 CLI on your `PATH`. It loads the local
binary in temporary `HOME` and `ARCHON_HOME` directories and uses fake tokens and
a loopback GitLab server. It tests discovery for GitLab.com and self-managed hosts,
host-specific credentials, polling, comments, WIP merge requests, and CI. It never
contacts a real project. Writes to a live GitLab CE instance remain unverified.

### Optional installer test

Set `ARCHON_SOURCE` to an Archon v0.21.0 source checkout with its dependencies
installed, then run the installer test.

```sh
bun --no-env-file scripts/smoke-install.ts "$ARCHON_SOURCE"
```

The test runs Archon's `pluginCommand` against local Git and release servers.
It verifies installation without a version pin, the installation receipt, plugin
discovery, listing, removal, and rejection of a checksum mismatch. It requires
no published release and leaves existing installations untouched.

## Releases

1. Set the stable version in `package.json`. Ensure that the root of both the
   default branch and the release tag contains `archon-plugin.json`. Run the
   tests and build locally.
2. Trigger the [release workflow](.github/workflows/release.yml) manually to
   build and verify all targets without publishing. To publish a GitHub release,
   push a matching `vX.Y.Z` tag, such as `v0.1.0`. The workflow needs permission
   to write repository contents.
3. The workflow builds and smoke-tests each binary on its target platform, then
   collects the binaries and verifies their SHA-256 checksums. The release includes
   five standalone binaries, `checksums.txt`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`.
   Once published, the release is available through the [installation commands](#installation).

| Platform | Release assets |
| --- | --- |
| macOS | `archon-forge-gitlab-darwin-arm64`, `archon-forge-gitlab-darwin-x64` |
| Linux | `archon-forge-gitlab-linux-arm64`, `archon-forge-gitlab-linux-x64` |
| Windows | `archon-forge-gitlab-windows-x64.exe` |

To cross-compile locally for every platform, run `bun run build --all`. To build a
single target, use a command such as `bun run build --target=bun-linux-x64`.
The build writes to `dist/` and lists only the selected targets in `checksums.txt`.
A native build also produces a copy without the platform suffix for local testing.
Keep the full `dist/` directory out of Archon's plugin scan path to avoid duplicate
registrations.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
