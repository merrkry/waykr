#!/usr/bin/env node
import { runMain } from "@effect/platform-node-shared/NodeRuntime";
import { layer as stdio } from "@effect/platform-node-shared/NodeStdio";
import { layer as terminal } from "@effect/platform-node-shared/NodeTerminal";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { application } from "./application.js";
import { auth } from "./cli/auth.js";
import { acp } from "./cli/acp.js";
import { server } from "./cli/server.js";
import { platform } from "./platform.js";

const waykr = Command.make(application.name).pipe(Command.withSubcommands([acp, auth, server]));
runMain(
  Command.run(waykr, { version: application.version }).pipe(
    Effect.provide(Layer.mergeAll(platform, stdio, terminal)),
  ),
  { disableErrorReporting: true },
);
