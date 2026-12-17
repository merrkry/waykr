import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  // mise runs tsc separately.
  options: { typeCheck: false },
  overrides: [
    {
      // These tests run as scripts and print the runtime name for the integration runner.
      files: ["test/scenarios/*.ts"],
      rules: {
        "no-console": ["error", { allow: ["log"] }],
        "@nkzw/no-instanceof": "off",
        "typescript/no-non-null-assertion": "off",
      },
    },
    {
      // These scenarios assert on raw JSON from model requests and transcripts.
      files: ["test/scenarios/{exec,harness}.ts"],
      rules: {
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-return": "off",
      },
    },
  ],
});
