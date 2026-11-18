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
import { EXTRACTION_CORE, PROPOSITION_NAME_CONVENTION, PROPOSITION_STATEMENT_DESCRIPTION } from "./extraction.ts";
import { getGraph, type DerivedGraph } from "../../core/graph.ts";
import { birthSessionOf } from "../../core/session-clusters.ts";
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
	MAX_HELD_PREMISES,
	cardSetKey,
	lexicalCandidates,
	namesDigest,
	practiceTargetsOf,
	sampleSeed,
	seedWeights,
	submissionCards,
	toConnection,
	validateConnection,
	type ConnectScope,
	type ConnectionSubmission,
	type PracticeTarget,
} from "../../core/connect.ts";
import { ModelsNotConfiguredError, ROLE_SLOT } from "../../core/settings.ts";

/** At most this many connections per seed: the seed's single strongest
 *  connection (owner, 2026-11-18). */
export const MAX_CONNECTIONS_PER_SEED = 1;
/** Turn budget per seed: a few get_statements lookups, then the submit. */
const SCOUT_MAX_TURNS = 8;
/** Held cards from the seed's own source shown in the prompt, at most. */
const HELD_CARDS_CAP = 60;
/** The never-submitted error text; a seed that ends this way is retried once. */
const NEVER_SUBMITTED = "the scout never submitted connections";
const RETRY_REMINDER = `REMINDER: the last attempt on this seed used every turn without calling submit_connections.
Read at most two batches of statements, then call submit_connections (an empty list is fine).`;

// ── the prompt ──
//
// GOAL-FIRST, like the extractor (owner, 2026-11-18): the goal, the two
// shapes and the existing graph rules, reused verbatim where they apply
// (EXTRACTION_CORE.entailment and .knowledge, the related rule's shared-topic
// line, continuation's re-derive line, submission's field-description line,
// the extractor's name and statement descriptions) or adapted (the teacher's
// "one step, one fact" and unconditional-truth bars, the auditor's identity
// test, the standalone rule). Mechanics the model cannot break (card sets,
// counts, read before use) are enforced by validation, not prose.

export const SCOUT_INSTRUCTIONS = `You look for a connection between ideas a learner already holds: cards in their knowledge graph.
You get one SEED card with the chains it takes part in, CANDIDATE cards found by word overlap (full
statements), the NAMES of every other-source card you may use, the HELD cards from the seed's own source (full
statements), and the connections ALREADY FOUND this session.
THE GOAL: find the strongest real connection between the seed and cards from other sources, the kind that
turns a loose fact, known to be true but held as "that's just how it is", into one seen to follow from
something more fundamental. Finding none is a common, valid outcome.

A connection has one of two shapes:
- chain: 1 to ${MAX_HELD_PREMISES} held cards, plus at most one new proposition, jointly entail another held card. The seed is
  one of the premises or the conclusion, and at least one card in the chain comes from another source. HELD
  cards from the seed's own source may serve as extra premises.
- root: one or two new propositions form a deeper idea from which BOTH the seed and one card from another
  source follow, and neither card follows from the other even with one added fact. Example: "water boils at
  a high temperature for so small a molecule" and "ice is less dense than liquid water" both follow from
  "water molecules hold each other through hydrogen bonds"; neither card explains the other.
A derivation that needs more than this is not a connection here.

${EXTRACTION_CORE.entailment}
A shared topic is not a connection. The conclusion is the whole card: a chain that proves only part of what a
card says does not connect to it.

${EXTRACTION_CORE.knowledge}

The teacher will teach each new proposition as one step: small enough to be fully understood at once, simple
enough to be accepted as-is, without nuance or caveats.
A new proposition is not new when a card in your input already represents its main knowledge point (a
paraphrase, compression or different explanation of that same knowledge point), or when ALREADY FOUND
already teaches it. Then use that card in the chain, or submit nothing.
Every new proposition must stand alone for a reader who never saw this prompt: its name and statement may not
lean on the prompt's scaffolding (the seed, the other cards, card ids).

The seed's chains show how the graph already derives it. Do not re-derive a conclusion the graph already holds
unless the route is genuinely different.

Use only cards whose full statement you have read: the seed, a candidate, a held card, or a name you read with
get_statements. A name is only a label.

Complete the task by CALLING submit_connections exactly once; "connections": [] when nothing truly connects.
The tool's field descriptions carry the details.`;

// ── the wire ──

const newPropositionSchema = Type.Object({
	name: Type.String({ minLength: 1, description: `${PROPOSITION_NAME_CONVENTION}.` }),
	statement: Type.String({ minLength: 1, description: PROPOSITION_STATEMENT_DESCRIPTION }),
}, { additionalProperties: false });

const connectionSchema = Type.Object({
	kind: Type.Union([Type.Literal("chain"), Type.Literal("root")], { description: "chain or root, as defined in the instructions." }),
	premiseIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
		description: `chain only: the held premise cards' ids, verbatim (1 to ${MAX_HELD_PREMISES}). A new proposition, if any, is the other premise.`,
	})),
	conclusionId: Type.Optional(Type.String({ minLength: 1, description: "chain only: the id of the held card the premises entail, verbatim." })),
	otherId: Type.Optional(Type.String({ minLength: 1, description: "root only: the id of the card from another source that follows, with the seed, from the new propositions." })),
	newPropositions: Type.Array(newPropositionSchema, { description: `chain: none or one. root: one or two.` }),
	sketch: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "The derivation as ordered single reasoning steps, from what is held to the conclusion." }),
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

/** A connection already in the session, as the scout sees it. */
export interface FoundSummary {
	/** "A + B -> C" for a chain, "A <-> B (root)" for a root, by card name. */
	line: string;
	newPropositions: { name: string; statement: string }[];
}

/** The ALREADY FOUND line for a connection. */
export function foundSummary(c: Connection, nameOf: ReadonlyMap<string, string>): FoundSummary {
	const label = (id: string) => nameOf.get(id) ?? id;
	const line = c.conclusionId === null
		? `${c.cardIds.map(label).join(" <-> ")} (root)`
		: `${[...c.premiseIds.map(label), ...(c.newPropositions.length > 0 ? ["(new)"] : [])].join(" + ")} -> ${label(c.conclusionId)}`;
	return { line, newPropositions: c.newPropositions.map((p) => ({ name: p.name, statement: p.statement })) };
}

/** The scout's prompt for one seed. Exported for tests and the dry run. */
export function seedPrompt(input: {
	graph: DerivedGraph;
	seed: GraphNode;
	lexical: readonly GraphNode[];
	digest: { lines: string[]; omitted: number };
	held?: readonly GraphNode[];
	alreadyFound?: readonly FoundSummary[];
	reminder?: string;
}): string {
	const held = input.held ?? [];
	const shownHeld = held.slice(0, HELD_CARDS_CAP);
	const alreadyFound = input.alreadyFound ?? [];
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
		`NAMES OF EVERY OTHER-SOURCE CARD YOU MAY USE (${input.digest.lines.length}${input.digest.omitted > 0 ? `, ${input.digest.omitted} more not listed` : ""})`,
		...input.digest.lines.map((line) => `  ${line}`),
		"",
		`HELD CARDS FROM THE SEED'S OWN SOURCE (${shownHeld.length}${held.length > shownHeld.length ? `, ${held.length - shownHeld.length} more not listed` : ""}; usable as extra premises)`,
		...(shownHeld.length > 0
			? shownHeld.map((n) => `  ${n.id} | ${oneLine(n.name)} | ${oneLine(n.statement)}`)
			: ["  (none)"]),
		"",
		`ALREADY FOUND THIS SESSION (${alreadyFound.length})`,
		...(alreadyFound.length > 0
			? alreadyFound.flatMap((f) => [
				`  ${oneLine(f.line)}`,
				...f.newPropositions.map((p) => `    new: ${oneLine(p.name)} | ${oneLine(p.statement)}`),
			])
			: ["  (none)"]),
		...(input.reminder ? ["", input.reminder] : []),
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
	alreadyFound?: readonly FoundSummary[];
	reminder?: string;
	now: () => number;
	signal?: AbortSignal;
	chatId?: string;
	onStep?: (usage: Usage, model: string) => void;
}): Promise<SeedResult> {
	const seed = opts.graph.nodes.find((n) => n.id === opts.seedId);
	if (!seed) return { seedId: opts.seedId, connections: [], error: "seed not in graph" };
	const pool = candidatePool(opts.graph, seed.id, opts.scope);
	if (pool.length === 0) return { seedId: seed.id, connections: [] };
	const seedSource = birthSessionOf(seed);
	const held = opts.graph.nodes.filter((n) =>
		n.id !== seed.id && seedSource !== null && birthSessionOf(n) === seedSource);
	const shownHeld = held.slice(0, HELD_CARDS_CAP);
	const poolIds = new Set(pool.map((n) => n.id));
	const heldIds = new Set(shownHeld.map((n) => n.id));
	const lexical = lexicalCandidates(seed, pool);
	const digest = namesDigest(pool, degreeOf(opts.graph));
	const byId = new Map(opts.graph.nodes.map((n) => [n.id, n]));
	// Cards whose full statement the model has seen: the lexical candidates
	// and the shown held cards, then every card it reads through get_statements.
	const read = new Set([...lexical.map((n) => n.id), ...heldIds]);

	const tools: Record<string, AgentTool<any>> = {
		get_statements: {
			name: "get_statements",
			label: "get_statements",
			description: "Read the full statements of cards from the names list before you use any of them.",
			parameters: getStatementsSchema,
			execute: serverExecute("get_statements", getStatementsSchema, async ({ ids }) => {
				const lines = ids.map((id) => {
					const node = byId.get(id);
					if (!node || !poolIds.has(id)) return `${id} | not a card you may use`;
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
		toolDescription: "Submit the connection you found for this seed (an empty list when none holds).",
		parameters: submitSchema,
		fill: (input) => ({ connections: Array.isArray(input?.connections) ? input.connections : [] }),
		validate: (value) => {
			const problems: string[] = [];
			const seen = new Set<string>();
			for (const c of value.connections) {
				const problem = validateConnection(c as ConnectionSubmission, {
					graph: opts.graph, seedId: seed.id, poolIds, heldIds, readIds: read,
					rejected: opts.rejected, taken: opts.taken,
				});
				if (problem) {
					problems.push(problem);
					continue;
				}
				const key = cardSetKey(submissionCards(c as ConnectionSubmission, seed.id).cardIds);
				if (seen.has(key)) problems.push("the same set of cards appears twice; submit one connection per set");
				seen.add(key);
			}
			return problems.length > 0 ? problems.join("; ") : null;
		},
		systemPrompt: SCOUT_INSTRUCTIONS,
		prompt: seedPrompt({ graph: opts.graph, seed, lexical, digest, held, alreadyFound: opts.alreadyFound, reminder: opts.reminder }),
		engine: opts.engine,
		signal: opts.signal,
		onStep: (usage, model) => opts.onStep?.(usage, model),
		neverSubmitted: NEVER_SUBMITTED,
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
	buffer.pending = buffer.pending.filter((c) => c.cardIds.every((id) => nodeIds.has(id)));
	const taken = new Set<string>([
		...buffer.pending.map((c) => cardSetKey(c.cardIds)),
		...buffer.posed.map((r) => cardSetKey(r.cardIds)),
		...buffer.skipped.map((r) => cardSetKey(r.cardIds)),
	]);

	// Cards may recur across a session's connections; only an exact card set
	// may not (owner, 2026-11-18), which `taken` covers.
	const nameOf = new Map(graph.nodes.map((n) => [n.id, n.name]));

	const tried = new Set<string>();
	const found: Connection[] = [];
	let errors = 0;
	let lastError: string | undefined;
	while (buffer.pending.length < bufferTarget && tried.size < maxSeeds) {
		req.signal?.throwIfAborted();
		const seedId = sampleSeed(weights, tried, rng);
		if (seedId === null) break;
		tried.add(seedId);
		const attempt = (reminder?: string) => scoutSeed({
			engine, graph, seedId, scope, rejected, taken,
			alreadyFound: buffer.pending.map((c) => foundSummary(c, nameOf)), reminder, now,
			signal: req.signal, chatId: req.chatId, onStep: deps.onStep,
		});
		let result: SeedResult;
		try {
			try {
				result = await attempt();
			} catch (err) {
				// A seed that used every turn without submitting gets one retry.
				if (req.signal?.aborted || !(err instanceof Error) || err.message !== NEVER_SUBMITTED) throw err;
				result = await attempt(RETRY_REMINDER);
			}
		} catch (err) {
			if (req.signal?.aborted) throw err;
			errors++;
			lastError = err instanceof Error ? err.message : String(err);
			result = { seedId, connections: [], error: lastError };
		}
		deps.onSeed?.(result);
		for (const c of result.connections) {
			const key = cardSetKey(c.cardIds);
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
