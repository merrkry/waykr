# Waykr

Waykr is an experimental execution environment for composing programs across turns. Its supervisor manages running programs and their results. A coding agent is one client of the supervisor.

> How can an agent change its plan while earlier programs keep running, and use their results directly in new programs?

Suppose a program is matching Git commits to issues. While it waits for the issue tracker, the user asks to exclude fixes that passed CI. A second program can start checking CI immediately and filter the first program's result when it arrives. The same code should work if the first program has already finished.

The [current prototype](docs/codemode.md) keeps commands alive across QuickJS calls. The [design](docs/design-principles.md) extends that guarantee to the programs that coordinate them. See the [architecture decisions](docs/adr/) and [planned experiments](docs/experiments/cross-turn-composition.md).
