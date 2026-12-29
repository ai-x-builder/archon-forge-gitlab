# Archon protocol snapshot

[Archon v0.21.0](https://github.com/coleam00/Archon/tree/d9d71c8ff73dfc708ed4d6aff8075d9a5d295ac1)
does not publish its Forge contract to npm. The exact commit is in
`ARCHON_COMMIT`. Its MIT notice is in `LICENSE`.

* `forge/{checks,events,identity,lifecycle,operations,remote-url,repo-identity,repo-overview,response-match}.ts`
  come from `packages/forge/src`. The only change is the import of
  `./plugin-command` in `operations.ts`.
* `forge/plugin-command.ts` contains the Zod import, `PLUGIN_NAME_PATTERN`
  and `pluginNameSchema` from `packages/paths/src/plugin-command.ts`.
* `forge/discovery.ts` and `forge/plugin-config.ts` contain only `DispatchHosts`
  and `normalizeHost` respectively, for the upstream response matcher used by tests.
* `../test/sdlc-operations.yaml` is the operations list in
  `.archon/workflows/sdlc/.pack/pack.yaml`.

For an upgrade, replace these files from one upstream commit, update the
pinned Zod dependency and notices, and compare request and response shapes
before changing the advertised capabilities. Run the unit, installer and
CLI smoke tests against that same release.
