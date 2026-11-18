/**
 * The Connect scout run loop (src/agent/subagents/scout.ts) with scripted
 * faux engines: buffer fill, the seed cutoff, validation retries, the
 * read-before-connect rule, rejected pairs, single flight, refusal without a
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

const direct = (otherId: string) => ({ kind: "direct", otherId, newPropositions: [], sketch: ["one step"], whyItHolds: "it follows" });
const submit = (connections: unknown[]) => ({ name: "submit_connections", args: { connections } });
const first = () => 0; // rng: always the first remaining seed by weight order

describe("scout run", () => {
	it("fills the buffer to the target and stops", async () => {
		const store = memoryConnectStore();
		const result = await runScout({
			graphStore: graphStore(twoClusters(4)), connectStore: store, rng: first,
			engineFor: () => scripted((t) => submit([direct(firstCandidate(t.prompt))])),
		}, { chatId: "chat_fill" });
		assert.equal(result.status, "ok");
		assert.equal(result.buffer.pending.length, 3);
		assert.ok(result.seedsTried.length >= 3 && result.seedsTried.length <= 8);
		const pairs = new Set(result.buffer.pending.map((c) => [...c.endpointIds].sort().join("|")));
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
				? submit([{ ...direct(firstCandidate(t.prompt)), kind: "premise" }]) // premise without its new proposition
				: submit([direct(firstCandidate(t.prompt))])),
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
				if (t.turn === 0) return submit([direct("n_far")]);
				if (t.turn === 1) return { name: "get_statements", args: { ids: ["n_far"] } };
				return submit([direct("n_far")]);
			}),
		}, { chatId: "chat_read", bufferTarget: 1, maxSeeds: 1 });
		assert.match(seen[1] ?? "", /get_statements before connecting/);
		assert.match(seen[2] ?? "", /Particles cross classically forbidden barriers/);
		assert.deepEqual(result.found.map((c) => c.endpointIds), [["n_a0", "n_far"]]);
	});

	it("never offers a rejected pair", async () => {
		const store = memoryConnectStore({ rejections: [{ pair: ["n_a0", "n_b0"], kind: "direct", reason: "skipped", at: "t" }] });
		const seen: string[] = [];
		const result = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: store, rng: first,
			engineFor: () => scripted((t) => { seen.push(t.lastToolResult); return t.turn === 0 ? submit([direct("n_b0")]) : submit([]); }),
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

	it("drops pending connections whose cards were deleted", async () => {
		const store = memoryConnectStore();
		const stale = toConnection({ kind: "direct", otherId: "n_gone", newPropositions: [], sketch: ["s"], whyItHolds: "w" }, "n_a0", "t");
		const kept = toConnection({ kind: "direct", otherId: "n_b0", newPropositions: [], sketch: ["s"], whyItHolds: "w" }, "n_a0", "t");
		store.writeBuffer({ version: 1, chatId: "chat_prune", pending: [stale, kept], posed: [], skipped: [] });
		const result = await runScout({
			graphStore: graphStore(twoClusters(1)), connectStore: store,
			engineFor: () => scripted(() => submit([])),
		}, { chatId: "chat_prune", bufferTarget: 1 });
		assert.deepEqual(result.buffer.pending.map((c) => c.id), [kept.id]);
		assert.equal(result.seedsTried.length, 0, "the buffer was already full");
	});
});
