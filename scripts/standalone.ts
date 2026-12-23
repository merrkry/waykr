declare const WAYKR_ENTRY: string;
if (process.argv[2] === "--waykr-history-reader") {
  await import("#agent/session/query.js");
} else {
  await import(WAYKR_ENTRY);
}
