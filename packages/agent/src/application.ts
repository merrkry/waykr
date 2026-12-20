import manifest from "../package.json" with { type: "json" };

export const application = { name: "waykr", version: manifest.version };
