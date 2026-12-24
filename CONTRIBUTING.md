# Contributing

SRTL Manager accepts focused fixes and features that preserve its cautious file-handling model.

## Workflow

1. Open or reference an issue for behavior changes.
2. Branch from `beta`.
3. Keep the change scoped and add tests for changed behavior.
4. Run `npm run check`, `npm run build`, and relevant Playwright smoke tests.
5. Open the pull request against `beta`, never `main`.

Ordinary branch pushes run verification but do not publish containers or releases. Maintainers explicitly publish prereleases from `beta`, then promote tested releases from `beta` to `main` for an explicit stable release.

Prereleases use the upcoming stable version plus an ordered suffix, such as `0.1.1-beta.1` through `0.1.1`. Fixes to a stable release increment its patch version (`0.1.1`, `0.1.2`); the next feature line starts at `0.2.0-beta.1`.

Do not include credentials, local `.env` files, library paths, database dumps, logs, or inventory data in a pull request.

Do not report suspected vulnerabilities in an issue or pull request. Follow [SECURITY.md](SECURITY.md) and use the repository's private vulnerability reporting form.

## Development

Use Node.js 26 and Postgres 17. To run a disposable database that matches the development defaults, use Docker and an available port `5432`:

```bash
docker run --name srtl-manager-dev-postgres --rm -d -p 5432:5432 -e POSTGRES_DB=srtl_manager -e POSTGRES_USER=srtl -e POSTGRES_PASSWORD=srtl postgres:17-alpine
```

Install dependencies with `npm ci`, then run `npm run dev`. The development UI and API default to ports `5178` and `3009`; set `SRTL_WEB_PORT` in the environment to run the UI on another port. Stop the database with `docker stop srtl-manager-dev-postgres` when finished. An existing Postgres instance can be used through a local `.env` instead.

New filesystem mutations require server-side containment checks, durable recovery behavior, cancellation handling, and failure-path tests.

## Publishing

Images are published only by GitHub Actions, through [`publish-image.yml`](.github/workflows/publish-image.yml). It builds one archive for amd64 and arm64, scans both, pushes exactly that archive, then moves the `beta` or `latest` tag and signs a build provenance statement. Nothing in it reads the Actions cache, because jobs that run npm packages can write to that cache. Keep caching off in any action added there.

- **Beta:** set the version (`0.1.2-beta.1`) and changelog on `beta` and push. Run **Actions > CI > Run workflow** on `beta` with `publish_beta` on. The checks run first, then `publish-beta`. When it is done, create the `v0.1.2-beta.1` GitHub release as a prerelease on the same commit.
- **Stable:** set the version (`0.1.2`) and changelog on `beta`, promote `beta` to `main`, then publish the `v0.1.2` GitHub release on the current `main` commit. `release.yml` runs the checks and publishes the image.

A run started by hand never cancels another run. If the `attest` job fails, the run still succeeds and the image is published but not signed: open that job and re-run it.

## License And Conduct

By submitting a contribution, you agree that it is licensed under the repository's [MIT License](LICENSE). Participation is also subject to the [Code of Conduct](CODE_OF_CONDUCT.md).
