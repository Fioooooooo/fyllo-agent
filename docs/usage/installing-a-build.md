# Installing a build of Fyllo without a registry

Fyllo isn't published to a package registry yet. An application installs a **pinned build** instead: tarballs of the packages, packed from a Fyllo commit and committed to the application's repository. Installs then need no registry and no token, and the application runs exactly the code it was tested with until someone updates the tarballs.

The steps are for pnpm (10 or later).

## 1. Pack a build

In a checkout of Fyllo, with every change committed:

```bash
pnpm install
pnpm pack:vendor ../my-app/vendor/fyllo
```

This cleans and builds every package, then writes into the folder:

- one tarball per package: `fyllo-agent-core-0.0.0.tgz`, `fyllo-agent-source-github-0.0.0.tgz`, … (`@fyllo-agent/core` includes these usage docs under `docs/`);
- `fyllo-build.json`: the Fyllo commit, its date, and the packages:

```json
{
  "commit": "4d46264889d37472ad86c16060aee8eb9aa233be",
  "committedAt": "2026-12-03T03:07:54-08:00",
  "dirty": false,
  "packages": [{ "name": "@fyllo-agent/core", "version": "0.0.0", "file": "fyllo-agent-core-0.0.0.tgz" }]
}
```

Earlier tarballs and `fyllo-build.json` in the folder are replaced; other files are left alone. A relative folder is resolved against the directory you run the command from.

The script refuses to pack a checkout with uncommitted changes, so every build matches a commit. `--allow-dirty` packs anyway and records `"dirty": true`; use it only for throwaway builds.

## 2. Install the tarballs

In the application's `package.json`, point each Fyllo dependency at its tarball:

```json
{
  "dependencies": {
    "@fyllo-agent/core": "file:vendor/fyllo/fyllo-agent-core-0.0.0.tgz",
    "@fyllo-agent/source-github": "file:vendor/fyllo/fyllo-agent-source-github-0.0.0.tgz",
    "@fyllo-agent/store-sqlite": "file:vendor/fyllo/fyllo-agent-store-sqlite-0.0.0.tgz"
  }
}
```

Every Fyllo package except core depends on `@fyllo-agent/core@0.0.0`. Without an override, pnpm looks for that version on the npm registry: today that fails, and if anyone ever published a package under that name, you would install theirs. Override it in `pnpm-workspace.yaml` (create the file next to `package.json` if there is none):

```yaml
overrides:
  '@fyllo-agent/core': file:vendor/fyllo/fyllo-agent-core-0.0.0.tgz
```

Add an override the same way for any other Fyllo package that one of your Fyllo dependencies needs: `@fyllo-agent/testing`, if you install it, only requires `core`.

Then run `pnpm install` and commit `vendor/fyllo/`, `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`. The lockfile records each tarball's integrity hash, so a changed tarball shows up in review.

Check that every package uses the one core, so `instanceof PermanentError` and friends work across packages:

```ts
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fromGitHub = createRequire(realpathSync(require.resolve('@fyllo-agent/source-github')));
console.assert(
  realpathSync(fromGitHub.resolve('@fyllo-agent/core')) ===
    realpathSync(require.resolve('@fyllo-agent/core')),
);
```

## 3. Update

Commit in Fyllo, pack into the same folder, install, and commit:

```bash
(cd ../fyllo-agent && pnpm pack:vendor ../my-app/vendor/fyllo)
pnpm install
git add vendor/fyllo pnpm-lock.yaml && git commit -m "Fyllo $(node -p "require('./vendor/fyllo/fyllo-build.json').commit.slice(0, 7)")"
```

All packages share one version number, `0.0.0` for now, so the file names don't change between builds: `fyllo-build.json` and the lockfile's integrity hashes do. `pnpm install` picks up replaced tarballs and updates their hashes in the lockfile.

Install with `pnpm install --frozen-lockfile` in CI and in container builds. It fails when a tarball doesn't match the hash in the lockfile, so a deployment never runs a build other than the one that was committed and reviewed.
