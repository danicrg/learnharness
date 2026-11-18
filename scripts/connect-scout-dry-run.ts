/**
 * Connect scout dry run (docs/connect-mode-plan.md, Phase 1 quality gate):
 * runs the real scout against a COPY of a LearnHarness data directory and
 * prints the connections it finds, per-seed outcomes and token usage. The
 * Connect ledgers and buffer live in memory for the run. Importing the server
 * stores still runs their startup housekeeping against the COPY (legacy
 * ledger cleanup, custom-endpoint registration), so the copy must live under
 * a temporary directory.
 *
 *   cp -Rp "<profile>/data" /tmp/lh-connect-dry/data   (must be under a temp dir)
 *   npx tsx scripts/connect-scout-dry-run.ts --data /tmp/lh-connect-dry/data \
 *     [--count 10] [--max-seeds 40] [--seed-source "Biochemistry"] [--target-source "fermentation"] \
 *     [--rng 7] [--out report.md] [--seed-names "Card A;Card B"] [--trace trace.md]
 *
 * --seed-names limits seeds to cards with exactly those names. --trace writes
 * every scout model call: what came back to the model (tool results, so
 * validation refusals) and what it answered (thinking, text, tool calls).
 *
 * Models come from the copy's settings.json (the `scout` role: its override,
 * else the Strong slot). With LH_NATIVE_PROVIDER_CONFIG set, native provider
 * modules are imported as ESM up front, because tsx's CommonJS hook cannot
 * require them.
 */
import * as fs from "node:fs";
import * as os from "node:os";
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
const tempRoots = [os.tmpdir(), "/tmp"].map((dir) => fs.realpathSync(dir) + path.sep);
if (!tempRoots.some((root) => fs.realpathSync(resolvedData).startsWith(root))) {
	console.error(`Refusing to run outside a temporary directory (${tempRoots.join(" or ")}). Copy the data directory there first.`);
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

// ── --seed-names and --trace (diagnostics) ──

function seedIdsFor(scoped: string[] | undefined): string[] | undefined {
	const names = arg("seed-names")?.split(";").map((n) => n.trim()).filter(Boolean);
	if (!names) return scoped;
	const allowed = scoped ? new Set(scoped) : undefined;
	const ids = graph.nodes.filter((n) => names.includes(n.name) && (!allowed || allowed.has(n.id))).map((n) => n.id);
	const missing = names.filter((name) => !graph.nodes.some((n) => n.name === name && ids.includes(n.id)));
	if (missing.length > 0) {
		console.error(`No seed card named: ${missing.join("; ")}`);
		process.exit(2);
	}
	return ids;
}

const traceFile = arg("trace");
const trace: string[] = [];
const textOf = (content: unknown): string => typeof content === "string"
	? content
	: Array.isArray(content)
		? content.map((b: any) => b?.type === "text" ? b.text
			: b?.type === "thinking" ? `[thinking] ${b.thinking ?? ""}`
				: b?.type === "toolCall" ? `[call ${b.name}] ${JSON.stringify(b.arguments)}`
					: `[${b?.type}]`).join("\n")
		: JSON.stringify(content);

function traced<E extends { streamFn: (...a: any[]) => any } | undefined>(engine: E): E {
	if (!engine || !traceFile) return engine;
	return {
		...engine,
		streamFn: (model: unknown, context: any, options: unknown) => {
			const messages: any[] = context?.messages ?? [];
			const firstUser = messages.find((m) => m.role === "user");
			const seed = /SEED\n {2}\S+ \| ([^\n]+)/.exec(textOf(firstUser?.content))?.[1] ?? "?";
			// What reached the model since its last answer: tool results.
			const tail: string[] = [];
			for (let i = messages.length - 1; i >= 0 && messages[i].role !== "assistant"; i--) {
				if (messages[i].role === "toolResult") tail.unshift(`  <- ${messages[i].toolName}: ${textOf(messages[i].content)}`);
			}
			const stream = engine.streamFn(model, context, options);
			void stream.result().then((msg: any) => {
				trace.push(`### ${seed} (call ${messages.filter((m) => m.role === "assistant").length + 1})`, "", ...tail, "", textOf(msg?.content), "");
			}, () => undefined);
			return stream;
		},
	} as E;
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
	engineFor: () => traced(resolveEngine("scout")),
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
	scope: { seedIds: seedIdsFor(idsFromSource(arg("seed-source"))), targetIds: idsFromSource(arg("target-source")) },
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
const card = (id: string) => `${byId.get(id)?.name} (${clusterName(id)}): ${byId.get(id)?.statement}`;
result.found.forEach((c, i) => {
	const name = (id: string) => byId.get(id)?.name ?? id;
	const title = c.conclusionId === null
		? `${c.cardIds.map(name).join(" <-> ")}`
		: `${[...c.premiseIds.map(name), ...(c.newPropositions.length > 0 ? ["new fact"] : [])].join(" + ")} -> ${name(c.conclusionId)}`;
	out.push(`## ${i + 1}. ${kindLabel[c.kind]}: ${title}`);
	out.push("");
	if (c.conclusionId === null) {
		for (const id of c.cardIds) out.push(`- **${id === c.seedId ? "Seed" : "Other"}:** ${card(id)}`);
	} else {
		for (const id of c.premiseIds) out.push(`- **Premise${id === c.seedId ? " (seed)" : ""}:** ${card(id)}`);
		out.push(`- **Conclusion${c.conclusionId === c.seedId ? " (seed)" : ""}:** ${card(c.conclusionId)}`);
	}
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
if (traceFile) fs.writeFileSync(traceFile, `# Scout trace\n\n${trace.join("\n")}\n`);
console.log(report);
process.exit(0);
