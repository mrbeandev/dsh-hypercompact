# Release checklist

`dsh-hypercompact` `0.2.4` is published. Unpublished `0.2.5` mounts DSH's
code-mode executor (`tool-executor-ptc`) in the generated preset on DSH 0.2.2+,
verbatim from dsh's own `ptc` preset (`--no-ptc` opts out), declares
`engines.dsh` so the plugin-manager compatibility check enforces the supported
DSH range at install time (upgrade guide v0.2.1-alpha.3), and adds dsh
`0.2.2-alpha.3`, `0.2.2-rc.1` and `0.2.2-rc.3` to the tested versions.

The repository is `https://github.com/mrbeandev/dsh-hypercompact`. The package
is MIT-licensed. `prepublishOnly` runs `npm run verify`: both test passes and
the release gate (`scripts/check-release.mjs`). The gate blocks a publish if
package metadata is wrong, a runtime file is missing from the tarball, a
forbidden mechanism (client bundle, settings UI, LLM call, `eval`) appears, a
source or doc contains an absolute user path, or anything private (session
logs, fixtures, `.env`, `.npmrc`, caches, review notes) would be packed.

1. Verify the npm name is still free (`npm view dsh-hypercompact` → 404) or
   owned by the publishing account.
2. Confirm the version in `package.json` has not been published.
3. Confirm the tested DSH versions (`TESTED_DSH_VERSIONS` in `index.mjs`) and the
   supported range (`SUPPORTED_DSH_RANGE`, `dsh.engines.dsh` in `package.json`).
   To add a release: `DSH_ENTRY=<its lib/bin.js> npm test`, then boot a
   disposable `DSH_HOME` with `create-preset.mjs` and check that the preset mounts.
4. Run `npm run verify`.
5. Run `npm run measure -- <a large local session>` and confirm PASS.
6. Run `npm pack --dry-run` and inspect every packed file.
7. Publish only on explicit owner instruction:

```sh
npm whoami
npm publish --dry-run --json
npm publish
```

After publishing:

1. `npm view dsh-hypercompact` shows the new version.
2. In a disposable `DSH_HOME`: `dsh plugin --profile web add dsh-hypercompact`,
   run `create-preset.mjs`, restart, start a session on the preset, run
   `/hypercompact`, then `create-preset.mjs --remove` and
   `dsh plugin --profile web remove dsh-hypercompact`, and confirm a clean boot.
