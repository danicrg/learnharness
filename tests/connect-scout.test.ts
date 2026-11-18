/**
 * The Connect scout run loop (src/agent/subagents/scout.ts) with scripted
 * faux engines: buffer fill, the seed cutoff, validation retries, the
 * read-before-use rule, rejected card sets, single flight, refusal without a
 * model, and pruning of deleted cards. docs/connect-mode-plan.md.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-connect-scout-"));
process.env.LH_DATA_DIR = testData;
after(() => fs.rmSync(testData, { recursive: true, force: true }));

const { runScout } = await import("../src/agent/subagents/scout.ts");
const { memoryConnectStore } = await import("../src/store/connect.ts");
const { ModelsNotConfiguredError } = await import("../src/core/settings.ts");
const { toConnection } = await import("../src/core/connect.ts");
import type { ConnectionSubmission } from "../src/core/connect.ts";
const asSubmission = (c: unknown) => c as ConnectionSubmission;
import type { PiEngine } from "../src/agent/models.ts";
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";

function node(id: string, birth: string, name: string, statement: string): GraphNode {
	return { id, name, statement, aliases: [], createdAt: "2026-10-01T00:00:00.000Z", provenance: [{ chatId: birth, messageId: "" }] };
}
function graphStore(nodes: GraphNode[], chains: GraphChain[] = []) {
	return { readNodes: () => nodes.map((n) => ({ ...n })), readChains: () => chains.map((c) => ({ ...c })) };
}

/** Cards in two clusters that all share the word "energy", so every seed has
 *  word-overlap candidates in the other cluster. */
function twoClusters(perCluster: number): GraphNode[] {
	const out: GraphNode[] = [];
	for (let i = 0; i < perCluster; i++) out.push(node(`n_a${i}`, "src_a", `A${i}`, `Bond energy fact ${i} about electrons.`));
	for (let i = 0; i < perCluster; i++) out.push(node(`n_b${i}`, "chat_b", `B${i}`, `Food energy fact ${i} about oxidation.`));
	return out;
}

interface Turn { seedId: string; prompt: string; turn: number; lastToolResult: string }

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : "")).join("");
	return "";
}

/** A faux engine whose every call is answered by `answer`, given the seed of
 *  the current run and the turn number within it. */
function scripted(answer: (t: Turn) => { name: string; args: Record<string, unknown> }, calls = 64): PiEngine {
	const faux = createFauxCore({});
	const step: FauxResponseStep = (context) => {
		const messages = context.messages as Array<{ role: string; content: unknown }>;
		const prompt = textOf(messages.find((m) => m.role === "user")?.content);
		const seedId = /SEED\n {2}(\S+) \|/.exec(prompt)?.[1] ?? "?";
		const turn = messages.filter((m) => m.role === "assistant").length;
		const results = messages.filter((m) => m.role === "toolResult");
		const call = answer({ seedId, prompt, turn, lastToolResult: textOf(results.at(-1)?.content) });
		return fauxAssistantMessage([fauxToolCall(call.name, call.args as ToolCall["arguments"], { id: `call-${seedId}-${turn}` })], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: calls }, () => step));
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

/** The first word-overlap candidate id in the seed's prompt. */
function firstCandidate(prompt: string): string {
	const section = prompt.split("CANDIDATES BY WORD OVERLAP")[1] ?? "";
	return /\n {2}(n_\w+) \|/.exec(section)?.[1] ?? "none";
}

/** A direct link: the seed alone entails the other card. */
const direct = (seedId: string, otherId: string) => ({ kind: "chain", premiseIds: [seedId], conclusionId: otherId, newPropositions: [] as { name: string; statement: string }[], sketch: ["one step"], whyItHolds: "it follows" });
const fact = { name: "Fact", statement: "A fact." };
const submit = (connections: unknown[]) => ({ name: "submit_connections", args: { connections } });
const first = () => 0; // rng: always the first remaining seed by weight order

describe("scout run", () => {
	it("fills the buffer to the target and stops", async () => {
		const store = memoryConnectStore();
		const result = await runScout({
			graphStore: graphStore(twoClusters(4)), connectStore: store, rng: first,
			engineFor: () => scripted((t) => submit([direct(t.seedId, firstCandidate(t.prompt))])),
		}, { chatId: "chat_fill" });
		assert.equal(result.status, "ok");
		assert.equal(result.buffer.pending.length, 3);
		assert.ok(result.seedsTried.length >= 3 && result.seedsTried.length <= 8);
		const pairs = new Set(result.buffer.pending.map((c) => [...c.cardIds].sort().join("|")));
		assert.equal(pairs.size, 3, "no pair twice");
		assert.equal(store.readBuffer("chat_fill")?.pending.length, 3, "the buffer is persisted");
		assert.equal(store.readBuffer("chat_fill")?.lastRun?.status, "ok");
	});

	it("tries at most eight seeds, then reports the scope exhausted", async () => {
		let calls = 0;
		const result = await runScout({
			graphStore: graphStore(twoClusters(6)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted(() => { calls++; return submit([]); }),
		}, { chatId: "chat_dry" });
		assert.equal(result.seedsTried.length, 8);
		assert.equal(calls, 8);
		assert.equal(result.status, "exhausted");
		assert.equal(result.buffer.pending.length, 0);
	});

	it("sends validation problems back so the model can correct itself", async () => {
		const result = await runScout({
			graphStore: graphStore(twoClusters(2)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => t.turn === 0
				? submit([{ ...direct(t.seedId, firstCandidate(t.prompt)), newPropositions: [fact, fact] }]) // a chain adds at most one
				: submit([direct(t.seedId, firstCandidate(t.prompt))])),
		}, { chatId: "chat_retry", bufferTarget: 1 });
		assert.equal(result.found.length, 1);
		assert.equal(result.found[0]?.kind, "direct");
	});

	it("refuses a names-list card until its statement is read", async () => {
		const nodes = [...twoClusters(1), node("n_far", "chat_b", "Quantum tunnelling", "Particles cross classically forbidden barriers.")];
		const seen: string[] = [];
		const result = await runScout({
			graphStore: graphStore(nodes), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => {
				seen.push(t.lastToolResult);
				if (t.turn === 0) return submit([direct(t.seedId, "n_far")]);
				if (t.turn === 1) return { name: "get_statements", args: { ids: ["n_far"] } };
				return submit([direct(t.seedId, "n_far")]);
			}),
		}, { chatId: "chat_read", bufferTarget: 1, maxSeeds: 1 });
		assert.match(seen[1] ?? "", /read "n_far" with get_statements/);
		assert.match(seen[2] ?? "", /Particles cross classically forbidden barriers/);
		assert.deepEqual(result.found.map((c) => c.cardIds), [["n_a0", "n_far"]]);
	});

	it("never offers a rejected card set", async () => {
		const store = memoryConnectStore({ rejections: [{ cardIds: ["n_a0", "n_b0"], kind: "direct", reason: "skipped", at: "t" }] });
		const seen: string[] = [];
		const result = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: store, rng: first,
			engineFor: () => scripted((t) => { seen.push(t.lastToolResult); return t.turn === 0 ? submit([direct(t.seedId, "n_b0")]) : submit([]); }),
		}, { chatId: "chat_rej", maxSeeds: 1 });
		assert.match(seen[1] ?? "", /rejected before/);
		assert.equal(result.found.length, 0);
	});

	it("shares one run per chat while it is in flight", async () => {
		const deps = {
			graphStore: graphStore(twoClusters(2)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted(() => submit([])),
		};
		const a = runScout(deps, { chatId: "chat_once" });
		const b = runScout(deps, { chatId: "chat_once" });
		assert.equal(a, b);
		await a;
	});

	it("refuses without a scout model", async () => {
		await assert.rejects(
			runScout({ graphStore: graphStore(twoClusters(1)), connectStore: memoryConnectStore(), engineFor: () => undefined }, { chatId: "chat_none" }),
			(err: unknown) => err instanceof ModelsNotConfiguredError && err.envelope.missing.includes("strong"),
		);
	});

	it("reuses cards across connections but never an exact card set", async () => {
		const store = memoryConnectStore();
		const pending = toConnection(asSubmission(direct("n_a0", "n_b0")), "n_a0", "t");
		const posed = toConnection(asSubmission(direct("n_a9", "n_b0")), "n_a9", "t");
		store.writeBuffer({ version: 1, chatId: "chat_reuse", pending: [pending], posed: [{ id: posed.id, cardIds: posed.cardIds }], skipped: [] });
		const prompts: string[] = [];
		const seen: string[] = [];
		const result = await runScout({
			graphStore: graphStore([...twoClusters(3), node("n_a9", "src_a", "A9", "Bond energy fact 9 about electrons.")]), connectStore: store, rng: first,
			engineFor: () => scripted((t) => {
				prompts.push(t.prompt);
				seen.push(t.lastToolResult);
				// First the posed set again, then n_b0 in a new set with a held card.
				return t.turn === 0
					? submit([direct(t.seedId, "n_b0")])
					: submit([{ ...direct(t.seedId, "n_b0"), premiseIds: [t.seedId, "n_a0"], newPropositions: [fact] }]);
			}),
		}, { chatId: "chat_reuse", bufferTarget: 2, scope: { seedIds: ["n_a9"] } });
		assert.match(seen[1] ?? "", /already in this session/);
		assert.deepEqual(result.found.map((c) => c.cardIds), [["n_a9", "n_a0", "n_b0"]], "n_b0 and n_a0 recur in a new set");
		assert.equal(result.buffer.pending.length, 2);
		assert.ok(prompts[0]?.includes("n_b0 |"), "a card of an earlier connection is still offered");
		assert.match(prompts[0] ?? "", /ALREADY FOUND THIS SESSION \(1\)\n {2}A0 -> B0/);
	});

	it("accepts a held card from the seed's source as an extra premise", async () => {
		const result = await runScout({
			graphStore: graphStore(twoClusters(3)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => {
				const other = firstCandidate(t.prompt);
				const held = /HELD CARDS[^\n]*\n {2}(n_\w+) \|/.exec(t.prompt)?.[1];
				return held && other !== "none"
					? submit([{ ...direct(t.seedId, other), premiseIds: [t.seedId, held], newPropositions: [fact] }])
					: submit([]);
			}),
		}, { chatId: "chat_multi", bufferTarget: 3 });
		const first3 = result.buffer.pending[0]!;
		assert.equal(first3.kind, "premise");
		assert.equal(first3.premiseIds.length, 2);
		assert.equal(first3.cardIds.length, 3);
		const sets = result.buffer.pending.map((c) => [...c.cardIds].sort().join("|"));
		assert.equal(new Set(sets).size, sets.length, "no card set twice");
	});

	it("shows the seed's own source as held cards", async () => {
		const prompts: string[] = [];
		await runScout({
			graphStore: graphStore(twoClusters(2)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => { prompts.push(t.prompt); return submit([]); }),
		}, { chatId: "chat_held", maxSeeds: 1 });
		const held = (prompts[0] ?? "").split("HELD CARDS FROM THE SEED'S OWN SOURCE")[1] ?? "";
		assert.match(held, /^ \(1;/);
		assert.match(held, /\n {2}n_a1 \| A1 \| Bond energy fact 1/);
	});

	it("retries a seed once when it never submits", async () => {
		let runs = 0;
		const result = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => {
				if (t.turn === 0) runs++;
				return t.prompt.includes("REMINDER:") ? submit([direct(t.seedId, "n_b0")]) : { name: "get_statements", args: { ids: ["n_b0"] } };
			}),
		}, { chatId: "chat_retry_once", maxSeeds: 1 });
		assert.equal(runs, 2);
		assert.equal(result.found.length, 1);

		let stubborn = 0;
		const failed = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: memoryConnectStore(), rng: first,
			engineFor: () => scripted((t) => { if (t.turn === 0) stubborn++; return { name: "get_statements", args: { ids: ["n_b0"] } }; }),
		}, { chatId: "chat_retry_fail", maxSeeds: 1 });
		assert.equal(stubborn, 2, "one retry, not more");
		assert.equal(failed.status, "error");
	});

	it("drops pending connections whose cards were deleted", async () => {
		const store = memoryConnectStore();
		const stale = toConnection(asSubmission(direct("n_a0", "n_gone")), "n_a0", "t");
		const kept = toConnection(asSubmission(direct("n_a0", "n_b0")), "n_a0", "t");
		store.writeBuffer({ version: 1, chatId: "chat_prune", pending: [stale, kept], posed: [], skipped: [] });
		const result = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: store,
			engineFor: () => scripted(() => submit([])),
		}, { chatId: "chat_prune", bufferTarget: 1 });
		assert.deepEqual(result.buffer.pending.map((c) => c.id), [kept.id]);
		assert.equal(result.seedsTried.length, 0, "the buffer was already full");
	});
});
