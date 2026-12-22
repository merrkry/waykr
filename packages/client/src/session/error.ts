import { Data, Record, Schema } from "effect";

const messages = {
  notFound: "Unknown session",
  busy: "Session already active",
  detached: "Session handle detached",
  detachLimit: "Too many detached sessions",
  runActive: "Run already active",
  noActiveRun: "No active run",
  queueFull: "Too many pending prompts",
  invalidCursor: "Invalid session cursor",
  invalidForkPoint: "Fork requires the end of a completed agent turn",
  incompatibleModel:
    "Target model cannot reuse the current conversation context; use an explicit handoff",
  missingModel: "Select a model in the session options or configuration file",
  unknownModel: "Unknown model",
};

export const SessionErrorCode = Schema.Literals(Record.keys(messages));

/** Safe to report to a client without exposing storage or provider details. */
export class SessionError extends Data.TaggedError("SessionError")<{
  code: keyof typeof messages;
}> {
  override get message() {
    return messages[this.code];
  }
}
