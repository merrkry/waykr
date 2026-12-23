# AGENTS.md

This repository contains the TypeScript prototype for Waykr’s [Recursive Codemode](docs/recursive-codemode.md) design, targeting Node.js and Bun.

## Project status

Waykr is in the design stage. Whenever design changes, break compatibility and rewrite for the new design.

## Dependencies

Prefer Effect and its ecosystem when choosing dependencies. Check for an existing Effect API before building shared infrastructure.

## Documentation

When changing the JavaScript API or how it works, check whether the initial prompt and the corresponding `api()` help need updates.

Keep the [README](README.md) focused on what Waykr does and the question it explores.

- [Architecture decisions](docs/adr/) use [MADR](https://adr.github.io/madr/). Record choices that would be costly to reverse, the alternatives, and the trade-offs. Keep changeable API details out of the decision.
- Keep internal API drafts and implementation plans outside version control.

## Verification

- `mise install` and `pnpm install --frozen-lockfile` for setup
- `mise run fmt` for formatting
- `mise run check` for static checks
- `mise run test` to build and run the suite, including scenarios on Node and Bun

## Version control

Scope commit messages to the subsystem or concern that changed.
