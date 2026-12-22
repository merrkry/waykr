import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { createModels, fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai";
import { SessionError } from "@waykr/client/contract";
import { Deferred, Effect } from "effect";
import { makeLocalEnvironment } from "../environment.js";
import { platform } from "../platform.js";
import { openSessionStore } from "../session/store.js";
import { makeHarness } from "./agent.js";

it.live(
  "serializes model switches with run admission, concurrent switches and queued submissions",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "waykr-switch-")));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(root, { recursive: true, force: true })),
      );

      const faux = fauxProvider({
        models: [
          { id: "model-a", input: ["text"] },
          { id: "model-b", input: ["text"] },
        ],
      });
      const baseModels = createModels();
      baseModels.setProvider(faux.provider);
      const seenModels: Array<string> = [];
      const models = {
        getModel: (provider: string, id: string) => baseModels.getModel(provider, id),
        streamSimple: (
          model: Parameters<typeof baseModels.streamSimple>[0],
          context: Parameters<typeof baseModels.streamSimple>[1],
          options?: Parameters<typeof baseModels.streamSimple>[2],
        ) => {
          seenModels.push(model.id);
          return baseModels.streamSimple(model, context, options);
        },
      };
      const modelA = faux.getModel("model-a");
      const modelB = faux.getModel("model-b");
      if (!modelA || !modelB) {
        throw new Error("Missing faux models");
      }

      let calls = 0;
      const entered = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const store = yield* openSessionStore(join(root, "sessions.db"));
      const session = yield* store.open();
      const environment = yield* makeLocalEnvironment(root);
      const harness = yield* makeHarness({
        model: modelA,
        models,
        store,
        session,
        environment,
        loadSections: Effect.gen(function* () {
          if (++calls === 2) {
            Deferred.doneUnsafe(entered, Effect.void);
            yield* Deferred.await(release);
          }
          return {};
        }),
      });

      const switching = harness.switchModel({ model: modelB, handoff: true });
      yield* Deferred.await(entered);

      // Run admission and concurrent switches are rejected while the switch is reserved.
      const runError = yield* Effect.promise(() =>
        harness.run("concurrent").catch((error: unknown) => error),
      );
      expect(runError instanceof SessionError ? runError.code : runError).toBe("runActive");

      const switchError = yield* Effect.promise(() =>
        harness.switchModel({ model: modelB }).catch((error: unknown) => error),
      );
      expect(switchError instanceof SessionError ? switchError.code : switchError).toBe(
        "runActive",
      );

      // Submissions queue until the switch finishes, then run against the new model.
      faux.setResponses([reply("handled on model-b")]);
      let accepted = false;
      const submitted = harness.submit("queued during switch").then((receipt) => {
        accepted = true;
        return receipt;
      });
      yield* Effect.sleep("20 millis");
      expect(accepted).toBe(false);
      expect(seenModels).toEqual([]);

      Deferred.doneUnsafe(release, Effect.void);
      const outcome = yield* Effect.promise(() => switching);
      expect(outcome.mode).toBe("handoff");

      const receipt = yield* Effect.promise(() => submitted);
      if (!receipt.completion) {
        throw new Error("Expected completion promise");
      }
      const completion = receipt.completion;
      const finished = yield* Effect.promise(() => completion);
      expect(finished.reason).toBe("completed");
      expect(seenModels).toEqual(["model-b"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);
