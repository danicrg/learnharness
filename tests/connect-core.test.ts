/**
 * Connect sessions, the pure scout core (src/core/connect.ts) and the
 * ledger/buffer store (src/store/connect.ts). docs/connect-mode-plan.md.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-connect-core-"));
process.env.LH_DATA_DIR = testData;
after(() => fs.rmSync(testData, { recursive: true, force: true }));

const {
	SEED_RECENCY_FLOOR,
	activeRejections,
	candidatePool,
	chainLinks,
	connectionId,
	degreeOf,
	lastTouchedOf,
	lexicalCandidates,
	namesDigest,
	pairKey,
	practiceTargetsOf,
	sampleSeed,
	seedWeight,
	seedWeights,
	toConnection,
	validateConnection,
} = await import("../src/core/connect.ts");
const { connectStore, memoryConnectStore } = await import("../src/store/connect.ts");
const { CONNECT_REJECTIONS_FILE, GRAPH_FORMAT_FILE } = await import("../config.ts");
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-17T12:00:00.000Z");

function node(id: string, birth: string, name: string, statement: string, createdAt = "2026-11-01T00:00:00.000Z"): GraphNode {
	return { id, name, statement, aliases: [], createdAt, provenance: [{ chatId: birth, messageId: "" }] };
}
function chain(id: string, premises: string[], conclusion: string): GraphChain {
	return { id, premises, conclusion, provenance: [{ chatId: "x", messageId: "" }], createdAt: "2026-11-01T00:00:00.000Z" };
}

// Two clusters: biochemistry notes (src_bio) and a fermentation chat (chat_fer).
const nodes = [
	node("n_cov", "src_bio", "Covalent bond", "A covalent bond is two atoms sharing a pair of electrons."),
	node("n_en", "src_bio", "Electronegativity", "Oxygen and nitrogen pull shared electrons harder than carbon and hydrogen."),
	node("n_pol", "src_bio", "Polar bond", "O-H and N-H bonds share electrons unequally."),
	node("n_be", "chat_fer", "Bond energetics", "Breaking a chemical bond requires energy; forming one releases energy."),
	node("n_ox", "chat_fer", "Energy from food oxidation", "Oxidizing sugar releases energy as electrons move to oxygen."),
	node("n_atp", "chat_fer", "ATP hydrolysis energetics", "ATP hydrolysis energy comes from conversion to more stable products."),
];
const graph = {
	nodes,
	chains: [chain("arg_1", ["n_en"], "n_pol"), chain("arg_2", ["n_be"], "n_ox"), chain("arg_3", ["n_be"], "n_atp")],
};

describe("seed weighting", () => {
	it("counts each chain once per card, as premise or conclusion", () => {
		const degree = degreeOf(graph);
		assert.equal(degree.get("n_be"), 2);
		assert.equal(degree.get("n_pol"), 1);
		assert.equal(degree.get("n_cov"), 0);
	});

	it("takes the latest of re-assertions, Connect touches and Practice targets", () => {
		const last = lastTouchedOf({
			nodeLines: [
				{ id: "n_cov", createdAt: "2026-11-01T00:00:00.000Z" },
				{ id: "n_cov", createdAt: "2026-11-10T00:00:00.000Z" },
				{ id: "n_en", createdAt: "2026-11-01T00:00:00.000Z" },
				{ id: "n_be", createdAt: "2026-11-01T00:00:00.000Z" },
			],
			touches: [{ nodeIds: ["n_en"], chatId: "c", at: "2026-11-12T00:00:00.000Z" }],
			practiceTargets: [{ nodeId: "n_be", at: Date.parse("2026-11-15T00:00:00.000Z") }],
		});
		assert.equal(last.get("n_cov"), Date.parse("2026-11-10T00:00:00.000Z"));
		assert.equal(last.get("n_en"), Date.parse("2026-11-12T00:00:00.000Z"));
		assert.equal(last.get("n_be"), Date.parse("2026-11-15T00:00:00.000Z"));
	});

	it("weighs loose and long-untouched cards most, never zero", () => {
		const old = NOW - 30 * DAY;
		assert.ok(seedWeight(0, old, NOW) > seedWeight(2, old, NOW), "looser card weighs more");
		assert.ok(seedWeight(0, old, NOW) > seedWeight(0, NOW - DAY, NOW), "untouched for longer weighs more");
		assert.equal(seedWeight(0, undefined, NOW), 1, "a never-touched loose card has full weight");
		assert.equal(seedWeight(0, NOW, NOW), SEED_RECENCY_FLOOR, "a card touched just now keeps the floor");
		assert.ok(seedWeight(5, NOW, NOW) > 0);
	});

	it("restricts seeds to the seed group when one is set", () => {
		const all = seedWeights(graph, new Map(), NOW);
		assert.equal(all.size, nodes.length);
		const scoped = seedWeights(graph, new Map(), NOW, { seedIds: ["n_cov", "n_pol"] });
		assert.deepEqual([...scoped.keys()].sort(), ["n_cov", "n_pol"]);
	});

	it("samples by weight, skips excluded ids, and returns null when nothing is left", () => {
		const weights = new Map([["a", 1], ["b", 3]]);
		assert.equal(sampleSeed(weights, new Set(), () => 0.1), "a");
		assert.equal(sampleSeed(weights, new Set(), () => 0.5), "b");
		assert.equal(sampleSeed(weights, new Set(["b"]), () => 0.99), "a");
		assert.equal(sampleSeed(weights, new Set(["a", "b"]), () => 0.5), null);
	});
});

describe("candidates", () => {
	it("draws from other clusters, or only the target group when set", () => {
		assert.deepEqual(candidatePool(graph, "n_cov").map((n) => n.id), ["n_be", "n_ox", "n_atp"]);
		assert.deepEqual(candidatePool(graph, "n_cov", { targetIds: ["n_atp", "n_cov"] }).map((n) => n.id), ["n_atp"]);
		assert.deepEqual(candidatePool(graph, "n_missing"), []);
	});

	it("ranks word-overlap candidates for the seed's text", () => {
		const seed = nodes.find((n) => n.id === "n_cov")!;
		const hits = lexicalCandidates(seed, candidatePool(graph, "n_cov"), 2);
		assert.equal(hits[0]?.id, "n_be", "shares 'bond'");
		assert.ok(hits.length <= 2);
	});

	it("caps the names digest with the loosest cards first", () => {
		const pool = candidatePool(graph, "n_cov");
		const full = namesDigest(pool, degreeOf(graph));
		assert.equal(full.omitted, 0);
		assert.deepEqual(full.lines, ["n_be | Bond energetics", "n_ox | Energy from food oxidation", "n_atp | ATP hydrolysis energetics"]);
		const capped = namesDigest(pool, degreeOf(graph), 2);
		assert.equal(capped.omitted, 1);
		assert.ok(!capped.lines.some((l) => l.startsWith("n_be")), "the hub card (degree 2) is the one dropped");
	});
});

describe("validation", () => {
	const ctx = (over: Partial<Parameters<typeof validateConnection>[1]> = {}) => ({
		graph, seedId: "n_cov", poolIds: new Set(["n_be", "n_ox", "n_atp"]), rejected: new Set<string>(), taken: new Set<string>(), ...over,
	});
	const base = { kind: "premise" as const, otherId: "n_be", newPropositions: [{ name: "Bonded state is lower", statement: "Bonded atoms are lower in energy than separate atoms." }], sketch: ["step"], whyItHolds: "because" };

	it("accepts a well-formed connection", () => {
		assert.equal(validateConnection(base, ctx()), null);
	});

	it("enforces the new-proposition count per kind", () => {
		assert.match(validateConnection({ ...base, kind: "direct" }, ctx()) ?? "", /exactly 0/);
		assert.match(validateConnection({ ...base, newPropositions: [] }, ctx()) ?? "", /exactly 1/);
		const three = [base.newPropositions[0]!, base.newPropositions[0]!, base.newPropositions[0]!];
		assert.match(validateConnection({ ...base, kind: "root", newPropositions: three }, ctx()) ?? "", /1 to 2/);
		assert.equal(validateConnection({ ...base, kind: "root" }, ctx()), null);
	});

	it("refuses unknown cards, the seed, own-cluster cards, rejected, taken and already-chained pairs", () => {
		assert.match(validateConnection({ ...base, otherId: "n_nope" }, ctx()) ?? "", /not a card id/);
		assert.match(validateConnection({ ...base, otherId: "n_cov" }, ctx()) ?? "", /other than the seed/);
		assert.match(validateConnection({ ...base, otherId: "n_pol" }, ctx()) ?? "", /not among the candidate/);
		assert.match(validateConnection(base, ctx({ rejected: new Set([pairKey("n_be", "n_cov")]) })) ?? "", /rejected/);
		assert.match(validateConnection(base, ctx({ taken: new Set([pairKey("n_cov", "n_be")]) })) ?? "", /already in this session/);
		const linked = { ...graph, chains: [...graph.chains, chain("arg_x", ["n_cov"], "n_be")] };
		assert.match(validateConnection(base, ctx({ graph: linked })) ?? "", /already links/);
	});

	it("detects direct chain links in either direction only", () => {
		assert.ok(chainLinks(graph, "n_en", "n_pol"));
		assert.ok(chainLinks(graph, "n_pol", "n_en"));
		assert.ok(!chainLinks(graph, "n_ox", "n_atp"), "siblings of one premise are not linked");
	});

	it("builds a stored connection with a stable, order-free id", () => {
		const c = toConnection({ ...base, sketch: [" a "] }, "n_cov", "2026-11-17T00:00:00.000Z");
		assert.equal(c.id, connectionId("premise", "n_be", "n_cov"));
		assert.deepEqual(c.endpointIds, ["n_cov", "n_be"]);
		assert.deepEqual(c.sketch, ["a"]);
		assert.notEqual(connectionId("direct", "n_be", "n_cov"), c.id, "the kind is part of the id");
	});

	it("keeps only rejections whose cards still exist", () => {
		const keys = activeRejections([
			{ pair: ["n_be", "n_cov"], kind: "direct", reason: "skipped", at: "t" },
			{ pair: ["n_cov", "n_gone"], kind: "direct", reason: "skipped", at: "t" },
		], new Set(nodes.map((n) => n.id)));
		assert.deepEqual([...keys], [pairKey("n_cov", "n_be")]);
	});
});

describe("practice targets", () => {
	it("reads problem targets with the pose time", () => {
		const messages = [
			{ id: "m1", role: "assistant", timestamp: 100, content: [{ type: "toolCall", id: "t1", name: "problem", arguments: { target: ["n_be", "n_ox"] } }] },
			{ id: "m2", role: "assistant", timestamp: 200, content: [{ type: "toolCall", id: "t2", name: "conclude", arguments: {} }] },
			{ id: "m3", role: "user", timestamp: 300, content: "hi" },
		] as unknown as LhMessage[];
		assert.deepEqual(practiceTargetsOf(messages), [{ nodeId: "n_be", at: 100 }, { nodeId: "n_ox", at: 100 }]);
	});
});

describe("connect store", () => {
	it("appends and reads rejections and touches, skipping corrupt lines, and stamps the graph format", () => {
		connectStore.appendRejection({ pair: ["a", "b"], kind: "direct", reason: "skipped", at: "t1", chatId: "chat_1" });
		fs.appendFileSync(CONNECT_REJECTIONS_FILE, "{not json\n{\"pair\":[\"x\"]}\n");
		connectStore.appendRejection({ pair: ["c", "d"], kind: "root", reason: "teacher-rejected", at: "t2" });
		assert.deepEqual(connectStore.readRejections().map((r) => r.pair), [["a", "b"], ["c", "d"]]);
		connectStore.appendTouch({ nodeIds: ["a", "b"], chatId: "chat_1", at: "t3" });
		assert.equal(connectStore.readTouches().length, 1);
		assert.ok(fs.existsSync(GRAPH_FORMAT_FILE));
	});

	it("round-trips a buffer atomically and refuses unsafe chat ids", () => {
		assert.equal(connectStore.readBuffer("chat_1"), null);
		const c = toConnection({ kind: "direct", otherId: "b", newPropositions: [], sketch: ["s"], whyItHolds: "w" }, "a", "t");
		connectStore.writeBuffer({ version: 1, chatId: "chat_1", pending: [c], posed: [{ id: "conn_x", pair: ["a", "z"] }], skipped: [] });
		const back = connectStore.readBuffer("chat_1");
		assert.equal(back?.pending[0]?.id, c.id);
		assert.deepEqual(back?.posed, [{ id: "conn_x", pair: ["a", "z"] }]);
		assert.throws(() => connectStore.readBuffer("../evil"), /Invalid chat id/);
		connectStore.deleteBuffer("chat_1");
		assert.equal(connectStore.readBuffer("chat_1"), null);
	});

	it("keeps the in-memory store isolated from what callers mutate", () => {
		const mem = memoryConnectStore();
		const touch = { nodeIds: ["a"], chatId: "c", at: "t" };
		mem.appendTouch(touch);
		touch.nodeIds.push("b");
		assert.deepEqual(mem.readTouches()[0]?.nodeIds, ["a"]);
	});
});
