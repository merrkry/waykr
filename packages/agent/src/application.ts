import manifest from "../package.json" with { type: "json" };

declare const WAYKR_BUILD_VERSION: string;
export const standalone = typeof WAYKR_BUILD_VERSION === "string";
export const application = {
  name: "waykr",
  version: standalone ? WAYKR_BUILD_VERSION : manifest.version,
};
