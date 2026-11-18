/**
 * Connect scout dry run (docs/connect-mode-plan.md, Phase 1 quality gate):
 * runs the real scout against a COPY of a LearnHarness data directory and
 * prints the connections it finds, per-seed outcomes and token usage. Nothing
 * is written: the Connect ledgers and buffer live in memory for the run.
 *
 *   cp -Rp "<profile>/data" /tmp/lh-connect-dry/data
 *   npx tsx scripts/connect-scout-dry-run.ts --data /tmp/lh-connect-dry/data \
 *     [--count 10] [--max-seeds 40] [--seed-source "Biochemistry"] [--target-source "fermentation"] \
 *     [--rng 7] [--out report.md]
 *
 * Models come from the copy's settings.json (the `scout` role: its override,
 * else the Strong slot). With LH_NATIVE_PROVIDER_CONFIG set, native provider
 * modules are imported as ESM up front, because tsx's CommonJS hook cannot
 * require them.
 */
import * as fs from "node:fs";
import * as path from "node:path";

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

const dataDir = arg("data");
if (!dataDir) {
	console.error("Pass --data <dir>: a COPY of a LearnHarness data directory.");
	process.exit(2);
}
const resolvedData = path.resolve(dataDir);
if (resolvedData.includes(`${path.sep}Application Support${path.sep}`) || resolvedData.includes(`${path.sep}AppData${path.sep}`)) {
	console.error("Refusing to run against a live app profile. Copy the data directory first.");
	process.exit(2);
}
if (!fs.existsSync(path.join(resolvedData, "graph"))) {
	console.error(`No graph/ under ${resolvedData}.`);
	process.exit(2);
}
process.env.LH_DATA_DIR = resolvedData;

const count = Number(arg("count") ?? 10);
const maxSeeds = Number(arg("max-seeds") ?? 40);
const rngSeed = arg("rng");

// Native providers: import modules as ESM, then hand the registry a loader.
const manifestPath = process.env.LH_NATIVE_PROVIDER_CONFIG;
if (manifestPath) {
	const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as { providers?: { module?: string }[] };
	const modules = new Map<string, unknown>();
	for (const entry of manifest.providers ?? []) {
		if (entry.module && !modules.has(entry.module)) modules.set(entry.module, await import(entry.module));
	}
	const { createNativeProviderRegistry } = await import("../src/server/native-providers.ts");
	(globalThis as { __lhNativeProviders?: unknown }).__lhNativeProviders = createNativeProviderRegistry({
		configPath: () => manifestPath,
		loadModule: (specifier: string) => modules.get(specifier),
	});
}

const { stores } = await import("../src/server/stores.ts");
const { resolveEngine } = await import("../src/server/chat-handler.ts");
const { runScout, practiceTargetsFrom } = await import("../src/agent/subagents/scout.ts");
const { memoryConnectStore } = await import("../src/store/connect.ts");
const { getGraph, graphSessionIndex } = await import("../src/core/graph.ts");
const { birthSessionOf } = await import("../src/core/session-clusters.ts");

const graph = getGraph(stores.graphStore);
const sessions = graphSessionIndex({ chatStore: stores.chatStore, graphStore: stores.graphStore });
const sessionName = new Map(sessions.map((s) => [s.id, s.name]));
const byId = new Map(graph.nodes.map((n) => [n.id, n]));
const clusterName = (id: string) => sessionName.get(birthSessionOf(byId.get(id)!) ?? "") ?? "(unnamed)";

function idsFromSource(match: string | undefined): string[] | undefined {
	if (!match) return undefined;
	const wanted = new Set(sessions.filter((s) => s.name.toLowerCase().includes(match.toLowerCase())).map((s) => s.id));
	if (wanted.size === 0) {
		console.error(`No graph source name contains "${match}". Sources:\n${sessions.map((s) => `  ${s.name}`).join("\n")}`);
		process.exit(2);
	}
	return graph.nodes.filter((n) => wanted.has(birthSessionOf(n) ?? "")).map((n) => n.id);
}

// Deterministic rng when --rng is given (mulberry32).
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const connectStore = memoryConnectStore({
	rejections: stores.connectStore.readRejections(),
	touches: stores.connectStore.readTouches(),
});
const usage = { calls: 0, input: 0, output: 0, cacheRead: 0, cost: 0, model: "" };
const seedLog: string[] = [];
const started = Date.now();

const result = await runScout({
	graphStore: stores.graphStore,
	connectStore,
	practiceTargets: () => practiceTargetsFrom(stores.chatStore),
	engineFor: () => resolveEngine("scout"),
	...(rngSeed ? { rng: mulberry32(Number(rngSeed)) } : {}),
	onStep: (u, model) => {
		usage.calls++;
		usage.input += u.input ?? 0;
		usage.output += u.output ?? 0;
		usage.cacheRead += u.cacheRead ?? 0;
		usage.cost += u.cost?.total ?? 0;
		usage.model = model;
	},
	onSeed: (r) => {
		const seed = byId.get(r.seedId);
		const line = `- ${seed?.name ?? r.seedId} (${clusterName(r.seedId)}): ${r.error ? `error: ${r.error}` : `${r.connections.length} found`}`;
		seedLog.push(line);
		console.error(line);
	},
}, {
	chatId: "dry_run",
	scope: { seedIds: idsFromSource(arg("seed-source")), targetIds: idsFromSource(arg("target-source")) },
	bufferTarget: count,
	maxSeeds,
});

const kindLabel = { direct: "Direct link", premise: "Missing premise", root: "Common root" } as const;
const out: string[] = [
	`# Connect scout dry run`,
	"",
	`Graph: ${graph.nodes.length} cards, ${graph.chains.length} chains, ${sessions.length} sources. ` +
		`Found ${result.found.length} connections from ${result.seedsTried.length} seeds (status: ${result.status}) in ${((Date.now() - started) / 1000).toFixed(0)}s.`,
	"",
	`Usage: ${usage.calls} model calls on ${usage.model}, ${usage.input} input tokens (${usage.cacheRead} cache reads), ${usage.output} output tokens` +
		(usage.cost > 0 ? `, about $${usage.cost.toFixed(2)}` : "") + ".",
	"",
];
result.found.forEach((c, i) => {
	const [a, b] = c.endpointIds;
	out.push(`## ${i + 1}. ${kindLabel[c.kind]}: ${byId.get(a)?.name} <-> ${byId.get(b)?.name}`);
	out.push("");
	out.push(`- **Seed:** ${byId.get(a)?.name} (${clusterName(a)}): ${byId.get(a)?.statement}`);
	out.push(`- **Other:** ${byId.get(b)?.name} (${clusterName(b)}): ${byId.get(b)?.statement}`);
	for (const p of c.newPropositions) out.push(`- **New:** ${p.name}: ${p.statement}`);
	out.push(`- **Sketch:**`);
	c.sketch.forEach((s, j) => out.push(`  ${j + 1}. ${s}`));
	out.push(`- **Why it holds:** ${c.whyItHolds}`);
	out.push("");
});
out.push("## Seeds tried", "", ...seedLog, "");
const report = out.join("\n");
const outFile = arg("out");
if (outFile) fs.writeFileSync(outFile, report);
console.log(report);
process.exit(0);
