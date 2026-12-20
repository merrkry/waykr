import manifest from "../package.json" with { type: "json" };

export const application = { name: manifest.name, version: manifest.version };
