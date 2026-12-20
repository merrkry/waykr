import { Console, Effect, Option, Predicate } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { AuthError } from "../auth/error.js";
import type { Account } from "../auth/store.js";
import { resolveDataDir } from "../config.js";

const dataDir = Flag.String("data-dir").pipe(
  Flag.withDescription("Use this data directory instead of the user default"),
  Flag.optional,
);
const account = Flag.Int("account").pipe(
  Flag.filter(
    (n) => Number.isSafeInteger(n) && n > 0,
    () => "Expected a positive account number",
  ),
  Flag.withDescription("Account number from waykr auth status"),
  Flag.optional,
);

function select(accounts: Array<Account>, requested: Option.Option<number>) {
  if (Option.isSome(requested)) {
    if (!accounts.some((a) => a.id === requested.value)) {
      throw new AuthError("Unknown ChatGPT account. Run waykr auth status");
    }
    return requested.value;
  }
  const active = accounts.find((a) => a.active);
  if (!active && accounts.length > 1) {
    throw new AuthError("Choose an account from waykr auth status with --account");
  }
  return active?.id ?? accounts[0]?.id;
}

function status(accounts: Array<Account>) {
  if (!accounts.length) {
    return "No ChatGPT accounts. Run waykr auth login to sign in.";
  }
  return accounts
    .map(({ id, email, signedIn, active }) => {
      const label = email ? " " + email.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "") : "";
      return (
        "#" +
        id +
        label +
        (signedIn ? " (signed in)" : " (signed out)") +
        (active ? " [selected]" : "")
      );
    })
    .join("\n");
}

type Action =
  | { kind: "status" }
  | { kind: "login"; account: Option.Option<number>; create: boolean }
  | { kind: "logout"; account: Option.Option<number> };

const run = Effect.fn("auth")(function* (directory: Option.Option<string>, action: Action) {
  const path = yield* resolveDataDir(Option.getOrUndefined(directory)).pipe(
    Effect.mapError(
      () => new CliError.UserError({ cause: undefined, userMessage: "Invalid data directory" }),
    ),
  );
  const message = yield* Effect.tryPromise({
    try: async (signal) => {
      const { chatGPT } = await import("../auth/chatgpt.js");
      const client = chatGPT({ dataDir: path });
      if (action.kind === "login" && action.create && Option.isSome(action.account)) {
        throw new AuthError("Choose either --account or --new");
      }
      const accounts = await client.accounts();
      if (action.kind === "status") {
        return status(accounts);
      }
      if (action.kind === "login") {
        const selected = action.create ? "new" : (select(accounts, action.account) ?? "new");
        process.stderr.write("Complete ChatGPT sign-in in your browser. Press Ctrl+C to cancel.\n");
        const id = await client.login({ account: selected, signal });
        return "Signed in with ChatGPT as account #" + id;
      }
      const id = select(accounts, action.account);
      if (id === undefined) {
        return "No ChatGPT accounts.";
      }
      const result = await client.logout(id, signal);
      if (result === "unconfirmed") {
        throw new AuthError("Signed out locally. Could not confirm revocation with ChatGPT");
      }
      return "ChatGPT account #" + id + " is signed out.";
    },
    catch: (error) =>
      new CliError.UserError({
        cause: undefined,
        userMessage:
          Predicate.isTagged(error, "AuthError") && Predicate.isError(error)
            ? error.message
            : "Could not access ChatGPT credentials",
      }),
  });
  yield* Console.log(message);
});

const login = Command.make(
  "login",
  {
    dataDir,
    account,
    create: Flag.Boolean("new").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Register another ChatGPT account"),
    ),
  },
  ({ dataDir, account, create }) => run(dataDir, { kind: "login", account, create }),
).pipe(Command.withDescription("Sign in with ChatGPT in the system browser"));
const list = Command.make("status", { dataDir }, ({ dataDir }) =>
  run(dataDir, { kind: "status" }),
).pipe(Command.withDescription("Show saved ChatGPT accounts and the current selection"));
const logout = Command.make("logout", { dataDir, account }, ({ dataDir, account }) =>
  run(dataDir, { kind: "logout", account }),
).pipe(Command.withDescription("Revoke access and remove local tokens for the selected account"));
export const auth = Command.make("auth").pipe(
  Command.withDescription("Manage ChatGPT accounts"),
  Command.withSubcommands([login, list, logout]),
);
