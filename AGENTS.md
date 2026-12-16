# AGENTS.md

Waykr is an execution environment for composing programs across turns. The supervisor can run independently of the agent harness.

## Project status

Waykr is in the design stage. Favor the current design over compatibility with earlier drafts. When an interface changes, migrate its callers, update affected tests and usage documentation, and remove obsolete paths.

## Documentation

Keep the [README](README.md) focused on what Waykr does and the question it explores.

- [Architecture decisions](docs/adr/) use [MADR](https://adr.github.io/madr/). Record choices that would be costly to reverse, the alternatives, and the trade-offs. Keep changeable API details out of the decision.
- [Experiments](docs/experiments/) describe hypotheses, comparisons, and observations that could change a decision. Label planned work clearly. Link reports to the decisions they inform.

## Verification

- `mise install` and `pnpm install --frozen-lockfile` for setup
- `mise run fmt` for formatting
- `mise run check` for static checks
- `mise run test` to build and run the suite, including scenarios on Node and Bun

## Version control

Scope commit messages to the subsystem or concern that changed.
