/**
 * The Connect scout (docs/connect-mode-plan.md, "Scout"): samples a seed card,
 * gathers its closest cards from other clusters (BM25 top 10 plus a names-only
 * digest read by meaning), and asks the `scout` role to find real connections
 * of the three kinds. Valid connections fill the session's buffer.
 *
 * One model run per seed (runSubmitAgent with a get_statements tool beside the
 * submit call). A run tries at most MAX_SEEDS_PER_RUN seeds and stops once the
 * buffer holds BUFFER_TARGET connections. Runs are single-flight per chat.
 */

import { Type, type Static } from "typebox";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../models.ts";
import { serverExecute } from "../tool-execute.ts";
import { runSubmitAgent } from "./submit-agent.ts";
import { EXTRACTION_CORE } from "./extraction.ts";
import { getGraph, type DerivedGraph } from "../../core/graph.ts";
import type { ChatStore, ConnectStore, GraphStore } from "../../core/ports.ts";
import type { Connection, ConnectBuffer, ScoutRunStatus } from "../../core/contracts/connect.ts";
import type { GraphNode } from "../../core/contracts/graph.ts";
import {
	BUFFER_TARGET,
	MAX_SEEDS_PER_RUN,
	activeRejections,
	candidatePool,
	degreeOf,
	lastTouchedOf,
	lexicalCandidates,
	namesDigest,
	pairKey,
	practiceTargetsOf,
	sampleSeed,
	seedWeights,
	toConnection,
	validateConnection,
	type ConnectScope,
	type ConnectionSubmission,
	type PracticeTarget,
} from "../../core/connect.ts";
import { ModelsNotConfiguredError, ROLE_SLOT } from "../../core/settings.ts";

/** At most this many connections per seed. */
export const MAX_CONNECTIONS_PER_SEED = 2;
/** Turn budget per seed: a few get_statements lookups, then the submit. */
const SCOUT_MAX_TURNS = 8;

// ── the prompt (draft for owner review) ──

export const SCOUT_INSTRUCTIONS = `You look for connections between ideas a learner already holds. The ideas are cards in their
knowledge graph. You get one SEED card, a few CANDIDATE cards found by word overlap (with full statements), and
the NAMES of every card the seed may connect to. Find the strongest real connections between the seed and other
cards, if any exist. Finding none is a common, valid outcome.

A connection is one of three kinds:
- direct: one card entails the other with nothing added. Either direction.
- premise: exactly one new proposition is needed. One card plus the new proposition jointly entail the other card.
- root: one or two new propositions form a deeper idea from which BOTH cards follow.

THE BAR. ${EXTRACTION_CORE.entailment}
A shared topic is not a connection: two cards about the same molecule, organism or method are not connected
unless one follows from the other. A historical or narrative link is not a connection. If the derivation needs a
fact you cannot state as a true, self-contained proposition, there is no connection.

NEW PROPOSITIONS. Each is one true, self-contained idea at full precision, simple enough to accept as given or a
standard textbook fact. Never restate either card as a new proposition, and never add a third held card's
content as one. ${EXTRACTION_CORE.knowledge}

READ BEFORE YOU CONNECT. You may connect the seed to a candidate (its statement is in your input) or to a card
from the names list after reading its full statement with get_statements. Never connect to a card whose
statement you have not read: a name is only a label.

PREFER connections that join different fields or explain why a loose fact is true. Return at most
${MAX_CONNECTIONS_PER_SEED} connections; one strong connection beats two weak ones.

For each connection give: kind; otherId (the other card's id, verbatim); newPropositions (name and statement;
none for direct, exactly one for premise, one or two for root); sketch (the derivation as ordered single steps,
from what is held to the conclusion); whyItHolds (one or two sentences on why the premises entail the
conclusion).

Complete the task by CALLING submit_connections exactly once. Use "connections": [] when nothing truly connects.`;

// ── the wire ──

const newPropositionSchema = Type.Object({
	name: Type.String({ minLength: 1, description: "A very short label for the new proposition." }),
	statement: Type.String({ minLength: 1, description: "The proposition: one true, self-contained idea at full precision." }),
}, { additionalProperties: false });

const connectionSchema = Type.Object({
	kind: Type.Union([Type.Literal("direct"), Type.Literal("premise"), Type.Literal("root")]),
	otherId: Type.String({ minLength: 1, description: "The other card's id, verbatim." }),
	newPropositions: Type.Array(newPropositionSchema, { description: "None for direct, exactly one for premise, one or two for root." }),
	sketch: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "The derivation as ordered single reasoning steps." }),
	whyItHolds: Type.String({ minLength: 1, description: "One or two sentences on why the premises entail the conclusion." }),
}, { additionalProperties: false });

const submitSchema = Type.Object({
	connections: Type.Array(connectionSchema, { maxItems: MAX_CONNECTIONS_PER_SEED }),
}, { additionalProperties: false });

type SubmitValue = Static<typeof submitSchema>;

const getStatementsSchema = Type.Object({
	ids: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 20, description: "Card ids from the names list." }),
}, { additionalProperties: false });

// ── the per-seed input ──

function chainLines(graph: DerivedGraph, seedId: string, names: ReadonlyMap<string, string>): string[] {
	const label = (id: string) => names.get(id) ?? id;
	return graph.chains
		.filter((c) => c.conclusion === seedId || c.premises.includes(seedId))
		.map((c) => `  ${c.premises.map(label).join(" + ")} -> ${label(c.conclusion)}`);
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The scout's prompt for one seed. Exported for tests and the dry run. */
export function seedPrompt(input: {
	graph: DerivedGraph;
	seed: GraphNode;
	lexical: readonly GraphNode[];
	digest: { lines: string[]; omitted: number };
}): string {
	const names = new Map(input.graph.nodes.map((n) => [n.id, n.name]));
	const chains = chainLines(input.graph, input.seed.id, names);
	const parts = [
		"SEED",
		`  ${input.seed.id} | ${oneLine(input.seed.name)}`,
		`  ${oneLine(input.seed.statement)}`,
		chains.length > 0 ? `  Chains it takes part in:\n${chains.join("\n")}` : "  It takes part in no chains yet.",
		"",
		`CANDIDATES BY WORD OVERLAP (${input.lexical.length}, full statements)`,
		...(input.lexical.length > 0
			? input.lexical.map((n) => `  ${n.id} | ${oneLine(n.name)} | ${oneLine(n.statement)}`)
			: ["  (none)"]),
		"",
		`NAMES OF EVERY CARD YOU MAY CONNECT TO (${input.digest.lines.length}${input.digest.omitted > 0 ? `, ${input.digest.omitted} more not listed` : ""})`,
		...input.digest.lines.map((line) => `  ${line}`),
	];
	return parts.join("\n");
}

// ── one seed ──

export interface SeedResult {
	seedId: string;
	connections: Connection[];
	error?: string;
}

/** Run the scout model on one seed and return its valid connections. */
export async function scoutSeed(opts: {
	engine: PiEngine;
	graph: DerivedGraph;
	seedId: string;
	scope: ConnectScope;
	rejected: ReadonlySet<string>;
	taken: ReadonlySet<string>;
	now: () => number;
	signal?: AbortSignal;
	chatId?: string;
	onStep?: (usage: Usage, model: string) => void;
}): Promise<SeedResult> {
	const seed = opts.graph.nodes.find((n) => n.id === opts.seedId);
	if (!seed) return { seedId: opts.seedId, connections: [], error: "seed not in graph" };
	const pool = candidatePool(opts.graph, seed.id, opts.scope);
	if (pool.length === 0) return { seedId: seed.id, connections: [] };
	const poolIds = new Set(pool.map((n) => n.id));
	const lexical = lexicalCandidates(seed, pool);
	const digest = namesDigest(pool, degreeOf(opts.graph));
	const byId = new Map(opts.graph.nodes.map((n) => [n.id, n]));
	// Cards whose full statement the model has seen: the lexical candidates,
	// then every card it reads through get_statements.
	const read = new Set(lexical.map((n) => n.id));

	const tools: Record<string, AgentTool<any>> = {
		get_statements: {
			name: "get_statements",
			label: "get_statements",
			description: "Read the full statements of cards from the names list before you connect to any of them.",
			parameters: getStatementsSchema,
			execute: serverExecute("get_statements", getStatementsSchema, async ({ ids }) => {
				const lines = ids.map((id) => {
					const node = byId.get(id);
					if (!node || !poolIds.has(id)) return `${id} | not a card you may connect to`;
					read.add(id);
					return `${id} | ${oneLine(node.name)} | ${oneLine(node.statement)}`;
				});
				return lines.join("\n");
			}),
		},
	};

	const submitted = await runSubmitAgent<SubmitValue>({
		role: "scout",
		chatId: opts.chatId,
		toolName: "submit_connections",
		toolDescription: "Submit the connections you found for this seed (an empty list when none hold).",
		parameters: submitSchema,
		fill: (input) => ({ connections: Array.isArray(input?.connections) ? input.connections : [] }),
		validate: (value) => {
			const problems: string[] = [];
			const seen = new Set<string>();
			for (const c of value.connections) {
				if (!read.has(c.otherId) && poolIds.has(c.otherId)) {
					problems.push(`read "${c.otherId}" with get_statements before connecting to it`);
					continue;
				}
				const key = pairKey(seed.id, c.otherId);
				if (seen.has(key)) {
					problems.push(`"${c.otherId}" appears twice; submit one connection per card`);
					continue;
				}
				seen.add(key);
				const problem = validateConnection(c as ConnectionSubmission, {
					graph: opts.graph, seedId: seed.id, poolIds, rejected: opts.rejected, taken: opts.taken,
				});
				if (problem) problems.push(problem);
			}
			return problems.length > 0 ? problems.join("; ") : null;
		},
		systemPrompt: SCOUT_INSTRUCTIONS,
		prompt: seedPrompt({ graph: opts.graph, seed, lexical, digest }),
		engine: opts.engine,
		signal: opts.signal,
		onStep: (usage, model) => opts.onStep?.(usage, model),
		neverSubmitted: "the scout never submitted connections",
		extraTools: tools,
		maxTurns: SCOUT_MAX_TURNS,
	});
	const foundAt = new Date(opts.now()).toISOString();
	return {
		seedId: seed.id,
		connections: submitted.connections.map((c) => toConnection(c as ConnectionSubmission, seed.id, foundAt)),
	};
}

// ── a run ──

export interface ScoutDeps {
	graphStore: Pick<GraphStore, "readNodes" | "readChains">;
	connectStore: ConnectStore;
	/** Practice targets for the recency signal (practiceTargetsFrom). */
	practiceTargets?: () => PracticeTarget[];
	/** The settings-resolved `scout` engine, read fresh per run. */
	engineFor: () => PiEngine | undefined;
	now?: () => number;
	rng?: () => number;
	onStep?: (usage: Usage, model: string) => void;
	onSeed?: (result: SeedResult) => void;
}

export interface ScoutRequest {
	chatId: string;
	scope?: ConnectScope;
	/** Overrides for the dry run; the session uses the plan's constants. */
	bufferTarget?: number;
	maxSeeds?: number;
	signal?: AbortSignal;
}

export interface ScoutRunResult {
	buffer: ConnectBuffer;
	found: Connection[];
	seedsTried: string[];
	status: ScoutRunStatus;
}

/** Every Practice target across the learner's practice sessions. */
export function practiceTargetsFrom(chatStore: Pick<ChatStore, "listChats" | "getChat">): PracticeTarget[] {
	const out: PracticeTarget[] = [];
	for (const summary of chatStore.listChats()) {
		if (summary.kind !== "practice") continue;
		const record = chatStore.getChat(summary.id);
		if (record) out.push(...practiceTargetsOf(record.messages));
	}
	return out;
}

function emptyBuffer(chatId: string): ConnectBuffer {
	return { version: 1, chatId, pending: [], posed: [], skipped: [] };
}

const running = new Map<string, Promise<ScoutRunResult>>();

/** Fill the chat's buffer. A second call while one runs shares its promise. */
export function runScout(deps: ScoutDeps, req: ScoutRequest): Promise<ScoutRunResult> {
	const existing = running.get(req.chatId);
	if (existing) return existing;
	const run = runScoutOnce(deps, req).finally(() => running.delete(req.chatId));
	running.set(req.chatId, run);
	return run;
}

async function runScoutOnce(deps: ScoutDeps, req: ScoutRequest): Promise<ScoutRunResult> {
	const engine = deps.engineFor();
	if (!engine) throw new ModelsNotConfiguredError([ROLE_SLOT.scout]);
	const now = deps.now ?? Date.now;
	const rng = deps.rng ?? Math.random;
	const scope = req.scope ?? {};
	const bufferTarget = req.bufferTarget ?? BUFFER_TARGET;
	const maxSeeds = req.maxSeeds ?? MAX_SEEDS_PER_RUN;

	const nodeLines = deps.graphStore.readNodes();
	const graph = getGraph(deps.graphStore);
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	const rejected = activeRejections(deps.connectStore.readRejections(), nodeIds);
	const lastTouched = lastTouchedOf({
		nodeLines,
		touches: deps.connectStore.readTouches(),
		practiceTargets: deps.practiceTargets?.() ?? [],
	});
	const weights = seedWeights(graph, lastTouched, now(), scope);

	const buffer = deps.connectStore.readBuffer(req.chatId) ?? emptyBuffer(req.chatId);
	// Drop pending connections whose cards were deleted since they were found.
	buffer.pending = buffer.pending.filter((c) => nodeIds.has(c.endpointIds[0]) && nodeIds.has(c.endpointIds[1]));
	const taken = new Set<string>([
		...buffer.pending.map((c) => pairKey(c.endpointIds[0], c.endpointIds[1])),
		...buffer.posed.map((r) => pairKey(r.pair[0], r.pair[1])),
		...buffer.skipped.map((r) => pairKey(r.pair[0], r.pair[1])),
	]);

	const tried = new Set<string>();
	const found: Connection[] = [];
	let errors = 0;
	let lastError: string | undefined;
	while (buffer.pending.length < bufferTarget && tried.size < maxSeeds) {
		req.signal?.throwIfAborted();
		const seedId = sampleSeed(weights, tried, rng);
		if (seedId === null) break;
		tried.add(seedId);
		let result: SeedResult;
		try {
			result = await scoutSeed({
				engine, graph, seedId, scope, rejected, taken, now,
				signal: req.signal, chatId: req.chatId, onStep: deps.onStep,
			});
		} catch (err) {
			if (req.signal?.aborted) throw err;
			errors++;
			lastError = err instanceof Error ? err.message : String(err);
			result = { seedId, connections: [], error: lastError };
		}
		deps.onSeed?.(result);
		for (const c of result.connections) {
			const key = pairKey(c.endpointIds[0], c.endpointIds[1]);
			if (taken.has(key)) continue;
			taken.add(key);
			buffer.pending.push(c);
			found.push(c);
		}
	}

	const status: ScoutRunStatus = found.length > 0 || buffer.pending.length > 0
		? "ok"
		: errors > 0 && errors === tried.size
			? "error"
			: "exhausted";
	buffer.lastRun = {
		at: new Date(now()).toISOString(),
		seedsTried: [...tried],
		found: found.length,
		status,
		...(status === "error" && lastError ? { error: lastError } : {}),
	};
	deps.connectStore.writeBuffer(buffer);
	return { buffer, found, seedsTried: [...tried], status };
}
