# Contributing

## What we expect from a pull request

Required:

- Add a test for any change in behavior.
- Make sure that `pnpm run test:container:exec pnpm verify` passes. If you change only `.md` files or files in `docs/` or `openspec/`, `pnpm verify:fast` is sufficient. See [Running the checks](#running-the-checks).
- Say what you tested and what you could not test in the pull request description.

Before you submit:

- For larger changes, open an issue first so we can agree on the approach. At roughly 400 changed lines, propose a stack of smaller pull requests.
- Keep each pull request to one concern. Put unrelated refactors and reformatting in separate pull requests.
- Start the description with what changed and why. Put the details below.
- Follow the conventions in the code you change. Read the applicable part of [ARCHITECTURE.md](ARCHITECTURE.md) before you change an adapter or a store.
- If a change affects protocol behavior, compare it with [SPEC.md](SPEC.md). Explain each deviation in the description.
- If you use a coding agent, read the [AI policy](AI-POLICY.md).

## Commits and history

We merge pull requests with a rebase. The commits on your branch become part of the history of `main`.

- Keep each commit focused on one logical change. Put a behavior change and its test in the same commit.
- Make sure that the tests pass at each commit. Do not bypass the git hooks.
- Use [Conventional Commits](https://www.conventionalcommits.org/). commitlint checks each message. The commit type controls releases: use `feat` or `fix` only for a change that users of a package receive.
- Rebase your branch on `main` instead of merging `main` into it. Keep merge commits off your branch.
- While your changes are local, mark corrections with `git commit --fixup <sha>`. Before you share or push your work, fold them into the original commits with `git rebase -i --autosquash main`. After review starts, add corrections in separate commits. Do not rewrite reviewed history without agreement.

## Quality Assurance

This project maintains high code quality through automated checks that run on every commit and every PR.

### Automatic Checks

`pnpm install` enables the git hooks. CI sets `HUSKY=0`, which prevents this.

**Pre-commit hook** — runs automatically on every `git commit`:

- `lint-staged` formats and lints staged files (ESLint + Prettier)
- Unit tests of core and the framework adapters, without coverage, if source/test/config files changed
- Commit message validation via commitlint

### Local Quality Commands

Run these before committing:

| Command                            | Purpose                                         |
| ---------------------------------- | ----------------------------------------------- |
| `pnpm run check`                   | Lint + format check                             |
| `pnpm run lint`                    | ESLint only                                     |
| `pnpm run format:check`            | Prettier check only                             |
| `pnpm run test`                    | Unit tests, no services required                |
| `pnpm run test:verify-coverage`    | **Verify 100% coverage** (required before push) |
| `pnpm run test:coverage`           | Detailed coverage report                        |
| `pnpm run test:spec`               | Spec tests (Cucumber)                           |
| `pnpm run test:integration`        | Integration tests                               |
| `pnpm run test:bun`                | Bun runtime tests                               |
| `pnpm run test:mutation`           | Optional: mutation tests of the changed lines   |
| `pnpm run test:mutation:protected` | Survivor limits of protected files, run by CI   |

### Coverage Requirements

**100% coverage is required** — all statements, branches, functions, and lines must be covered.

```bash
# Verify coverage before you push
pnpm run test:container:exec pnpm run test:verify-coverage

# Debug uncovered lines
pnpm run test:container:exec pnpm run test:coverage
```

The coverage commands include the integration suites, because the Postgres
store is only fully covered by them. Start the containers before running
them (see [Running Integration Tests Locally](#running-integration-tests-locally)).
`pnpm run test` excludes those suites and needs no services.

### CI (GitHub Actions)

Every PR runs the same checks as local:

- Lint + Prettier
- Commit message validation
- Dead code detection
- Spec consistency with website
- Type check of the package source and of the declarations that the adapters publish
- Tests on Node 22, 24, 26 with coverage verification
- Bun runtime tests
- Spec compliance tests (Cucumber)
- Workflow validation
- Survivor limits of the protected files (`pnpm run test:mutation:protected`, or with `core`, `frameworks` or `stores` for one folder, or with a part such as `core/1`), if the PR changes more than documentation

---

## Running Integration Tests Locally

The integration tests need Redis, Postgres and MySQL. `scripts/container.sh` runs
them with apple/container, or with Docker if apple/container is not installed.

### Requirements

- One of these container runtimes:
  - [apple/container](https://github.com/apple/container), on an Apple Silicon Mac with macOS 26+
  - Docker
- `nc` (netcat). On macOS, install it with `brew install netcat`

### Running the checks

`pnpm verify` runs most of the checks of CI: lint, formatting, the spec classification
and test split checks, the dead code check, the audit of new complexity and
duplication, the type check of the package source and of the published adapters,
the tap suite at 100% coverage, the Cucumber suite and the Bun suite. It needs
the development containers:

```bash
pnpm run test:container:exec pnpm verify
```

`test:container:exec` starts the containers if necessary, and runs the command with
their ports in `REDIS_PORT`, `POSTGRES_PORT` and `MYSQL_PORT`. To use a different
server, set its variable. If you set all three, no container starts.

CI also runs these checks:

- The commit messages of the branch
- The comparison of the spec file with the website
- The tests of the spec classification checker
- The tests on each supported Node.js version
- The validation of the workflows
- The dependency review and the internal links of the documentation

The tap, Cucumber and Bun suites run at the same time. The first suite that fails
stops the others.

`pnpm verify:fast` runs only the static checks and needs no services.

The git hooks use neither in full. `pre-commit` runs lint-staged plus a fast unit
subset (`pnpm test:unit`, no services), and `pre-push` runs `pnpm verify:fast`.
The complete gate is CI's job and yours before a pull request.

### Setup

With Docker, go to step 3.

1. Download and install the latest apple/container from [GitHub releases](https://github.com/apple/container/releases)

2. Start the system service:

```bash
container system start
```

3. Start the development containers:

```bash
pnpm run test:container:start
```

With apple/container, this starts Redis (port 6379), Postgres (port 5433) and MySQL
(port 3307) in a lightweight VM. Postgres and MySQL are published on uncommon host ports so that
they do not collide with services already installed on the default ports 5432
and 3306.

If you ran the containers before this port change, run
`pnpm run test:container:restart` once: an existing container keeps its old port
mapping, and the script will not find it.

With Docker, each worktree has its own containers on free ports of `127.0.0.1`.
Thus tests in different worktrees cannot conflict. The data stays in memory. The
default ports of the tests do not reach these containers, so run each command that
needs a server with `pnpm run test:container:exec`.

### Cleanup

Stop and remove the containers:

```bash
pnpm run test:container:stop
```

With Docker, do this before you remove a worktree. If you did not, find the
containers with `docker ps --all --filter name=idempot-js-dev`.

### Troubleshooting

- Check container status: `pnpm run test:container:status`
- View container logs: `pnpm run test:container:logs`
- Restart containers: `pnpm run test:container:restart`

For more apple/container commands, see the [apple/container documentation](https://apple.github.io/container/documentation/).
