# Waykr

Waykr explores an execution model for coding agents. The goal is to keep an agent responsive to users and events in the outside world while giving it the full expressive power of code to coordinate work.

We call the idea **recursively composable Codemode**. A program can start another program, wait for its result and use it in a loop, a branch or a larger calculation. A later program can do the same with the first program, even while it is still running.

Suppose a program is matching commits to issues. While it waits for the issue tracker, the user asks to exclude fixes that passed CI. A second program can start checking CI immediately. As soon as both results arrive, it can filter the matches without another model call.

The [prototype](docs/codemode.md) keeps commands alive across QuickJS calls. The [design](docs/design-principles.md) extends that guarantee to the programs that coordinate them. See the [architecture decisions](docs/adr/) and [planned experiments](docs/experiments/cross-turn-composition.md).
