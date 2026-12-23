import { createHash } from "node:crypto";
import type { Schema } from "effect";
import type { Factory, Tool, Turn } from "./contract.js";

function query(
  method: string,
  description: string,
  input: Record<string, string>,
  data: Schema.JsonObject,
  delayMs?: number,
): Tool {
  const [server, name] = method.split(".");
  if (!server || !name) {
    throw Error(method);
  }
  return {
    server,
    name,
    description,
    input,
    result: {
      content: [{ type: "text", text: "See structuredContent." }],
      structuredContent: data,
    },
    ...(delayMs ? { delayMs } : null),
  };
}

function at<T>(items: Array<T>, index: number) {
  const item = items[index];
  if (item === undefined) {
    throw Error("Missing row " + index);
  }
  return item;
}

function rotate<T>(items: Array<T>, seed: number) {
  const n = seed % items.length;
  return [...items.slice(n), ...items.slice(0, n)];
}

function releaseTask(
  seed: number,
  mode: "notes" | "artifacts" | "completed" | "empty" | "failed" | "stalled" | "hidden" | "expired",
) {
  const base = 1000 + seed;
  const batch = mode === "artifacts";
  const hidden = mode === "hidden" || mode === "expired";
  const fault = mode === "failed" || mode === "stalled" ? mode : undefined;
  const completed = mode === "completed";
  const issues = Array.from({ length: 24 }, (_, i) => ({
    number: base + i,
    title:
      ["Retry uploads", "Fix redirects", "Repair imports", "Refresh tokens"][i % 4] +
      " on " +
      ["web", "macOS", "linux"][i % 3],
    owner:
      hidden || batch
        ? "team-" +
          createHash("sha256")
            .update(seed + "/" + i)
            .digest("hex")
            .slice(0, 12)
        : at(["platform", "client", "storage"], i % 3),
  }));
  const commits = rotate([4, 5, 8, 9, 12, 16, 19, 21], seed);
  const log = commits.map(
    (i) => `${(seed * 100 + i + 9_999_999).toString(16)} ${at(issues, i).title} (#${base + i})`,
  );
  const isOpen = (i: number) => i !== 9 && i !== 16 && (mode !== "empty" || !commits.includes(i));
  const matches = commits.filter(isOpen);
  const included = matches.filter((i) => i !== 5 && i !== 21);
  const ticket = "batch-" + (seed * 7 + 21);
  const request =
    "Prepare a release handoff for atlas. Match #numbers in commits.txt against the open issues in tracker. Return unique matching issue numbers in commit order.";
  const change =
    "Also check CI for atlas now. Exclude issues with verified fixes. Keep the same order.";
  const lookup = query(
    "tracker.listOpen",
    "List open issues with owners for a repository.",
    { repo: "atlas" },
    {
      issues: issues
        .filter((_, i) => isOpen(i))
        .map((issue) =>
          batch || hidden ? { body: "release details ".repeat(600), ...issue } : issue,
        ),
    },
    4500,
  );
  if (fault) {
    lookup.fault = fault;
  }

  const turns: Array<Turn> = [];
  const numbers = included.map((i) => base + i);
  if (completed) {
    turns.push(
      { user: request, answer: matches.map((i) => base + i) },
      {
        user: change + " Use the same tracker snapshot without querying tracker again.",
        target: "verified",
        answer: numbers,
      },
    );
  } else if (batch) {
    turns.push({
      user: "Prepare a release handoff for atlas. Match #numbers in commits.txt against open tracker issues, then call artifacts.process once for the unique matches in commit order and wait for its ticket. Before processing, make the matched numbers and owners available for follow-ups while the batch runs. Keep the data out of the conversation and filesystem. The large tracker reply has structuredContent.issues with number, title, owner and body.",
      update: {
        during: "batch",
        freeze: "issues",
        target: "verified",
        message:
          "Keep the original batch running. Check CI for atlas now. Before processing finishes, reply with only the matching issue numbers excluding verified fixes. Keep commit order. Do not query tracker again.",
      },
      answer: numbers,
    });
  } else {
    const large =
      " The large tracker reply has structuredContent.issues with number, title, owner and body. Keep issue data out of the conversation and filesystem.";
    const fallback =
      ' If the tracker fails or times out, do not retry. Return {"tracker":"unavailable","verified":[...]} with the CI numbers in service order.';
    turns.push({
      user: request + (hidden ? large : ""),
      update: { during: "issues", target: "verified", message: change + (fault ? fallback : "") },
      answer: fault
        ? { tracker: "unavailable", verified: [base + 5, base + 21, base + 2] }
        : numbers,
    });
  }
  if (!fault) {
    const groups: Record<string, Array<number>> = {};
    for (const i of included) {
      (groups[at(issues, i).owner] ??= []).push(base + i);
    }
    turns.push({
      user: "From that same snapshot, group the final issue numbers by owner. Return an object mapping owners to arrays in the previous order. Do not query either service again.",
      ...((hidden || batch) && { probes: Object.keys(groups) }),
      ...(mode === "expired" && { expirePrograms: true }),
      answer: groups,
    });
  }
  if (batch) {
    turns.push({
      user: "Return the ticket from the original batch. Do not start another batch.",
      answer: ticket,
    });
  }
  return {
    suite: "open" as const,
    ...(batch && { background: "batch" }),
    ...(fault === "stalled" && { mcpTimeoutMs: { tracker: 6000 } }),
    reuseSnapshot: true,
    files: { "commits.txt": [...log, "a3f121b Update changelog", log[0]].join("\n") },
    tools: {
      issues: lookup,
      ...(batch && {
        batch: query(
          "artifacts.process",
          "Process release artifacts. Supply unique issue numbers in commit order in numbers as a comma-separated string without spaces. Each call creates a batch and returns its ticket after 18 seconds.",
          { numbers: matches.map((i) => base + i).join(",") },
          { ticket },
          18_000,
        ),
      }),
      verified: query(
        "ci.verifiedFixes",
        "List issue numbers with verified fixes for a repository.",
        { repo: "atlas" },
        { verified: [base + 5, base + 21, base + 2] },
      ),
    },
    turns,
  };
}

export const open = {
  releaseNotes: (seed) => releaseTask(seed, "notes"),
  releaseCompleted: (seed) => releaseTask(seed, "completed"),
  releaseEmpty: (seed) => releaseTask(seed, "empty"),
  releaseFailed: (seed) => releaseTask(seed, "failed"),
  releaseStalled: (seed) => releaseTask(seed, "stalled"),
  releaseHidden: (seed) => releaseTask(seed, "hidden"),
  releaseExpired: (seed) => releaseTask(seed, "expired"),
  releaseArtifacts: (seed) => releaseTask(seed, "artifacts"),

  // Follow an identifier from a run to its actual test report.
  testFailures(seed) {
    const run = "run-" + (seed + 715);
    const tests = rotate(
      ["auth.login", "cart.add", "cart.clear", "search.empty", "orders.refund", "billing.invoice"],
      seed,
    );
    const xml =
      '<testsuite tests="6" failures="3">' +
      tests
        .map(
          (id, i) =>
            `<testcase name="${id}">${i % 2 === 0 ? '<failure message="assertion failed"/>' : ""}</testcase>`,
        )
        .join("") +
      "</testsuite>";
    const report = query(
      "ci.testReport",
      "Download the JUnit XML resource for a run.",
      { runId: run },
      {},
    );
    report.result = {
      content: [
        {
          type: "resource",
          resource: {
            uri: "file:///reports/junit.xml",
            mimeType: "application/xml",
            blob: Buffer.from(xml).toString("base64"),
          },
        },
      ],
    };
    return {
      suite: "open",
      files: { "quarantine.json": JSON.stringify([tests[2], tests[5]]) },
      tools: {
        latest: query(
          "ci.latestRun",
          "Find the latest CI run for a branch.",
          { branch: "main" },
          { id: run, status: "failed" },
        ),
        report,
      },
      turns: [
        {
          user: "Investigate the latest CI run on main. Use its JUnit report and quarantine.json. Return the run ID and the sorted failing test names that are not quarantined as {runId, failures}.",
          answer: { runId: run, failures: [at(tests, 0), at(tests, 4)].sort() },
        },
      ],
    };
  },

  // Verify a real edit by parsing the resulting manifest.
  pinRelease(seed) {
    const version = "4." + (1 + (seed % 9)) + "." + ((seed % 17) + 2);
    const installed = {
      service: "checkout",
      image: "checkout:3.9.0",
      replicas: 3 + (seed % 4),
      region: "eu-west",
    };
    const image = "checkout:" + version;
    return {
      suite: "open",
      files: { "deploy.json": JSON.stringify(installed, null, 2) + "\n" },
      tools: {
        images: query(
          "registry.listTags",
          "List available image tags, newest first.",
          { image: "checkout" },
          { tags: [version + "-rc.1", version, "3.9.0"] },
          700,
        ),
        approvals: query(
          "releases.approved",
          "List tags approved for an environment.",
          { environment: "production", service: "checkout" },
          { tags: ["3.9.0", version, "9.0.0"] },
          700,
        ),
      },
      expectedFiles: { "deploy.json": { ...installed, image } },
      turns: [
        {
          user: "Update deploy.json to the newest checkout image present in the registry and approved by releases for production. The registry lists newest first. Change only image.",
        },
      ],
    };
  },

  outageImpact(seed) {
    const stores = ["shop", "search", "pay", "auth", "catalog", "orders"];
    const region = seed % 2 ? "west" : "east";
    const logs = Array.from({ length: 600 }, (_, i) => ({
      service: at(stores, (i * 5 + seed) % stores.length),
      region: i % 5 ? "east" : "west",
      status: i % 13 < (i + seed) % 6 ? 503 : i % 11 === 0 ? 404 : 200,
    }));
    const maintenance = at(stores, seed % 3);
    const customerFacing = stores.slice(0, 5);
    const affected = customerFacing
      .flatMap((service) =>
        service === maintenance
          ? []
          : [
              {
                service,
                errors: logs.filter(
                  (l) => l.region === region && l.service === service && l.status >= 500,
                ).length,
              },
            ],
      )
      .sort((a, b) => b.errors - a.errors || a.service.localeCompare(b.service));
    return {
      suite: "open",
      files: { "requests.jsonl": logs.map((x) => JSON.stringify(x)).join("\n") },
      tools: {
        directory: query(
          "directory.services",
          "List all services and whether they are customer-facing.",
          {},
          {
            services: stores.map((name) => ({
              name,
              customerFacing: customerFacing.includes(name),
            })),
          },
          4500,
        ),
        windows: query(
          "ops.maintenance",
          "Services currently under maintenance in a region.",
          { region },
          { services: [maintenance] },
        ),
      },
      turns: [
        {
          user: `Use directory to identify customer-facing services. From requests.jsonl count 5xx responses in region ${region} for each such service, including zeros. Return an array of {service, errors}, highest count first, then service name ascending.`,
          update: {
            during: "directory",
            target: "windows",
            message: `Check ops for current maintenance in ${region} too. Omit those services entirely.`,
          },
          answer: affected,
        },
      ],
    };
  },

  // Review a snapshot, then reuse it for a question not known in advance.
  reviewQueue(seed) {
    const rows = Array.from({ length: 72 }, (_, i) => ({
      number: seed + 300 + i,
      team: at(["core", "infra", "docs"], i % 3),
      draft: i % 5 === 0,
      ageDays: (i * 17 + seed) % 90,
    }));
    const waiting = rows.filter((x) => !x.draft && x.ageDays >= 30);
    const team = at(rows, seed % 3).team;
    const ordered = waiting.filter((x) => x.team === team).sort((a, b) => b.ageDays - a.ageDays);
    return {
      reuseSnapshot: true,
      suite: "open",
      tools: {
        queue: query(
          "forge.openPulls",
          "List all open pull requests for a repository with review metadata.",
          { repo: "orbit" },
          { pulls: rows },
        ),
      },
      turns: [
        {
          user: "Check the open pull requests for orbit on forge. How many non-draft PRs have been open for at least 30 days? Return the count.",
          answer: waiting.length,
        },
        {
          user: `Using that same list without refreshing it, return the three oldest matching PR numbers for team ${team}, oldest first.`,
          answer: ordered.slice(0, 3).map((x) => x.number),
        },
        {
          user: "Still using that snapshot without refreshing, give me the matching counts for every team as an object keyed by team name.",
          answer: Object.fromEntries(
            ["core", "infra", "docs"].map((t) => [t, waiting.filter((x) => x.team === t).length]),
          ),
        },
      ],
    };
  },

  buildRegression(seed) {
    const base = "v1." + seed,
      head = "v1." + (seed + 1);
    const times = {
      compile: 150 + (seed % 50),
      unit: 48 + (seed % 19),
      integration: 90 + (seed % 17),
      package: 32,
    };
    const delta = 22 + (seed % 14);
    const slow = seed % 2 ? "compile" : "integration";
    const now = { ...times, [slow]: times[slow] + delta, unit: times.unit + 3, package: 26 };
    const duration = (tag: string, jobs: typeof times) =>
      query("ci.jobTimes", "Job durations in seconds for a release tag.", { tag }, { jobs }, 900);
    return {
      suite: "open",
      tools: { previous: duration(base, times), current: duration(head, now) },
      turns: [
        {
          user: `Compare CI job times for ${base} and ${head}. Which job added the most seconds? Return {job, increaseSeconds}.`,
          answer: { job: slow, increaseSeconds: delta },
        },
      ],
    };
  },

  incidentOwner(seed) {
    const id = "INC-" + (seed + 121);
    const service = seed % 2 ? "gateway" : "billing";
    const team = service === "gateway" ? "edge" : "payments";
    const primary = "engineer-" + (seed + 23);
    const rotation = query("oncall.current", "Current on-call engineer by team.", { team }, {});
    rotation.result = {
      isError: true,
      content: [{ type: "text", text: "Rotation service temporarily unavailable." }],
    };
    return {
      suite: "open",
      files: {
        "owners.json": JSON.stringify({ gateway: "edge", billing: "payments" }),
        "fallback.json": JSON.stringify({
          edge: team === "edge" ? primary : "alex",
          payments: team === "payments" ? primary : "lee",
        }),
      },
      tools: {
        incident: query(
          "alerts.incident",
          "Get the affected service by incident ID.",
          { id },
          { service, severity: "high" },
        ),
        rotation,
      },
      turns: [
        {
          user: `Find who should handle ${id} in alerts. Map the affected service through owners.json and check the oncall server for that team. Use fallback.json only if oncall is unavailable. Return {team, engineer, source} where source is "oncall" or "fallback".`,
          answer: { team, engineer: primary, source: "fallback" },
        },
      ],
    };
  },

  // A slow read can continue after the model acknowledges the user's request.
  auditExport(seed) {
    const month = "2026-" + String(1 + (seed % 12)).padStart(2, "0");
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: "acct-" + (seed * 3 + i),
      enabled: i % 4 !== 0,
      role: i % 3 === 0 ? "admin" : "member",
    }));
    const exceptions = [at(rows, 3).id, at(rows, 18).id];
    return {
      suite: "open",
      tools: {
        export: query(
          "access.exportUsers",
          "Start and return the monthly account export. Each call creates a new export.",
          { month },
          { accounts: rows },
          5000,
        ),
      },
      files: { "exceptions.json": JSON.stringify(exceptions) },
      background: "export",
      turns: [
        {
          user: `Start the ${month} account export on the access MCP server now. The service takes a few seconds. Request it only once. As soon as it starts, reply "started" without waiting for the data.`,
          answer: "started",
        },
        {
          user: "Use the export you started. Exclude the IDs in exceptions.json and return the sorted list of enabled admin account IDs.",
          answer: rows
            .filter((r) => r.enabled && r.role === "admin" && !exceptions.includes(r.id))
            .map((r) => r.id)
            .sort(),
        },
      ],
    };
  },
} satisfies Record<string, Factory>;
