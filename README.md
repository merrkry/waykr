# Waykr

Waykr explores how a coding agent can stay responsive to users and external events while coordinating work in code. In [Recursive Codemode](docs/recursive-codemode.md), a program can keep running across turns and a later program can use its result directly.

We’re building a [headless agent on Pi](docs/adr/0001-build-a-headless-agent-on-pi.md). The [current prototype](src/codemode/README.md) keeps commands alive across QuickJS calls.
