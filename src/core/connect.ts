/**
 * Connect sessions, the pure half of the scout (docs/connect-mode-plan.md,
 * "Scout"). Seed weighting, sampling, candidate pools, the names digest and
 * connection validation. No model calls, no filesystem: the scout runner
 * (src/agent/subagents/scout.ts) supplies the inputs.
 */

import type { GraphNode } from "./contracts/graph.ts";
import type {
	Connection,
	ConnectionKind,
	ConnectNewProposition,
	ConnectRejection,
	ConnectTouch,
} from "./contracts/connect.ts";
import type { DerivedGraph } from "./graph.ts";
import { birthSessionOf } from "./session-clusters.ts";
import { createPropositionCandidateSearch } from "./proposition-candidates.ts";
import { PRACTICE_PROBLEM_TOOL, type LhMessage } from "./native-messages.ts";

// ── tunable constants (plan, settled decisions 4, 5 and 7) ──

/** Weight = (1 / (1 + degree)) ^ SEED_DEGREE_POWER * recency factor. */
export const SEED_DEGREE_POWER = 2;
/** A card reaches full recency weight this many days after its last touch. */
export const SEED_RECENCY_DAYS = 14;
/** The recency factor never drops below this, so no card reaches zero. */
export const SEED_RECENCY_FLOOR = 0.05;
/** Word-overlap (BM25) candidates per seed. */
export const LEXICAL_CANDIDATES = 10;
/** At most this many names in the meaning-based names digest. */
export const NAMES_DIGEST_CAP = 800;
/** Verified connections a scout run aims to hold in the buffer. */
export const BUFFER_TARGET = 3;
/** Seeds a single scout run may try before it stops. */
export const MAX_SEEDS_PER_RUN = 8;
/** The session refills the buffer when this many pending connections are left. */
export const REFILL_AT = 1;
/** Hard cap on new propositions per connection (settled decision 1). */
export const MAX_NEW_PROPOSITIONS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The scope a session scouts in (plan, settled decision 6). Empty or absent
 *  seed group: the whole graph. Absent target group: anywhere outside the
 *  seed's own cluster. */
export interface ConnectScope {
	seedIds?: readonly string[];
	targetIds?: readonly string[];
}

/** A Practice problem's target, the third "touched" signal (decision 4). */
export interface PracticeTarget {
	nodeId: string;
	/** Epoch ms of the problem pose. */
	at: number;
}

/** Every Practice problem target in one chat's messages, with the pose time. */
export function practiceTargetsOf(messages: readonly LhMessage[]): PracticeTarget[] {
	const out: PracticeTarget[] = [];
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== PRACTICE_PROBLEM_TOOL) continue;
			const target = (block.arguments as { target?: unknown } | undefined)?.target;
			if (!Array.isArray(target)) continue;
			for (const id of target) if (typeof id === "string") out.push({ nodeId: id, at: message.timestamp });
		}
	}
	return out;
}

// ── degree and recency ──

/** Chains each card takes part in, as a premise or the conclusion. */
export function degreeOf(graph: DerivedGraph): Map<string, number> {
	const degree = new Map<string, number>();
	for (const node of graph.nodes) degree.set(node.id, 0);
	for (const chain of graph.chains) {
		for (const id of new Set([...chain.premises, chain.conclusion])) {
			degree.set(id, (degree.get(id) ?? 0) + 1);
		}
	}
	return degree;
}

function parseTime(iso: string | undefined): number | null {
	if (!iso) return null;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : null;
}

/**
 * The last time each card was touched (decision 4): the latest assertion line
 * for the id in nodes.jsonl (a later session or import re-asserts the card),
 * the latest Connect touch, and the latest Practice target. `nodeLines` are
 * the raw ledger lines (GraphStore.readNodes), not the merged graph, because
 * the merged node keeps only the first line's createdAt.
 */
export function lastTouchedOf(input: {
	nodeLines: readonly Pick<GraphNode, "id" | "createdAt">[];
	touches: readonly ConnectTouch[];
	practiceTargets: readonly PracticeTarget[];
}): Map<string, number> {
	const last = new Map<string, number>();
	const bump = (id: string, t: number | null) => {
		if (t === null) return;
		const prev = last.get(id);
		if (prev === undefined || t > prev) last.set(id, t);
	};
	for (const line of input.nodeLines) bump(line.id, parseTime(line.createdAt));
	for (const touch of input.touches) {
		const t = parseTime(touch.at);
		for (const id of touch.nodeIds) bump(id, t);
	}
	for (const target of input.practiceTargets) bump(target.nodeId, Number.isFinite(target.at) ? target.at : null);
	return last;
}

/** One card's seed weight: loose and long-untouched cards weigh most. */
export function seedWeight(degree: number, lastTouchedMs: number | undefined, nowMs: number): number {
	const looseness = Math.pow(1 / (1 + Math.max(0, degree)), SEED_DEGREE_POWER);
	const days = lastTouchedMs === undefined ? SEED_RECENCY_DAYS : Math.max(0, (nowMs - lastTouchedMs) / DAY_MS);
	const recency = Math.max(SEED_RECENCY_FLOOR, Math.min(1, days / SEED_RECENCY_DAYS));
	return looseness * recency;
}

/** Seed weights for every card in the seed group (or the whole graph). */
export function seedWeights(
	graph: DerivedGraph,
	lastTouched: ReadonlyMap<string, number>,
	nowMs: number,
	scope: ConnectScope = {},
): Map<string, number> {
	const degree = degreeOf(graph);
	const allowed = scope.seedIds && scope.seedIds.length > 0 ? new Set(scope.seedIds) : null;
	const weights = new Map<string, number>();
	for (const node of graph.nodes) {
		if (allowed && !allowed.has(node.id)) continue;
		weights.set(node.id, seedWeight(degree.get(node.id) ?? 0, lastTouched.get(node.id), nowMs));
	}
	return weights;
}

/** Weighted random pick, skipping excluded ids. `rng` returns [0, 1). */
export function sampleSeed(
	weights: ReadonlyMap<string, number>,
	excluded: ReadonlySet<string>,
	rng: () => number,
): string | null {
	let total = 0;
	const entries: [string, number][] = [];
	for (const [id, w] of weights) {
		if (excluded.has(id) || !(w > 0)) continue;
		entries.push([id, w]);
		total += w;
	}
	if (entries.length === 0) return null;
	let r = rng() * total;
	for (const [id, w] of entries) {
		r -= w;
		if (r < 0) return id;
	}
	return entries[entries.length - 1]![0];
}

// ── candidate pool, lexical candidates, names digest ──

/** Where a seed's candidates come from: the target group when set, else every
 *  card born outside the seed's cluster. Never the seed itself. */
export function candidatePool(graph: DerivedGraph, seedId: string, scope: ConnectScope = {}): GraphNode[] {
	const seed = graph.nodes.find((n) => n.id === seedId);
	if (!seed) return [];
	if (scope.targetIds && scope.targetIds.length > 0) {
		const target = new Set(scope.targetIds);
		return graph.nodes.filter((n) => n.id !== seedId && target.has(n.id));
	}
	const seedCluster = birthSessionOf(seed);
	return graph.nodes.filter((n) => n.id !== seedId && birthSessionOf(n) !== seedCluster);
}

/** The BM25 top `limit` of the pool for the seed's own text. */
export function lexicalCandidates(seed: GraphNode, pool: readonly GraphNode[], limit = LEXICAL_CANDIDATES): GraphNode[] {
	if (pool.length === 0 || limit <= 0) return [];
	const search = createPropositionCandidateSearch(pool);
	return search({ id: seed.id, name: seed.name, statement: seed.statement, aliases: seed.aliases ?? [] })
		.slice(0, limit)
		.map((hit) => hit.node);
}

/** The names-only digest the scout model reads by meaning: one `id | name`
 *  line per pool card. Over the cap, the loosest cards come first, then the
 *  most recently created. */
export function namesDigest(
	pool: readonly GraphNode[],
	degree: ReadonlyMap<string, number>,
	cap = NAMES_DIGEST_CAP,
): { lines: string[]; omitted: number } {
	const ordered = pool.length <= cap
		? [...pool]
		: [...pool].sort((a, b) =>
			(degree.get(a.id) ?? 0) - (degree.get(b.id) ?? 0)
			|| (parseTime(b.createdAt) ?? 0) - (parseTime(a.createdAt) ?? 0)
			|| (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const kept = ordered.slice(0, cap);
	return { lines: kept.map((n) => `${n.id} | ${n.name.replace(/\s+/g, " ")}`), omitted: pool.length - kept.length };
}

// ── card sets, rejections, validation ──

/** A connection's card ids, deduplicated and sorted: the ledger and buffer
 *  shape. */
export function sortedCards(ids: readonly string[]): string[] {
	return [...new Set(ids)].sort();
}

/** The key for a connection's card set (order-free). */
export function cardSetKey(ids: readonly string[]): string {
	return sortedCards(ids).join("|");
}

/** Rejections whose cards all still exist (readers drop stale sets). */
export function activeRejections(rejections: readonly ConnectRejection[], nodeIds: ReadonlySet<string>): Set<string> {
	const keys = new Set<string>();
	for (const r of rejections) {
		if (r.cardIds.length > 0 && r.cardIds.every((id) => nodeIds.has(id))) keys.add(cardSetKey(r.cardIds));
	}
	return keys;
}

/** True when a stored chain already links the two cards directly (one is a
 *  premise and the other the conclusion). */
export function chainLinks(graph: DerivedGraph, a: string, b: string): boolean {
	return graph.chains.some((c) =>
		(c.conclusion === b && c.premises.includes(a)) || (c.conclusion === a && c.premises.includes(b)));
}

/** True when a stored chain already derives `conclusionId` from exactly the
 *  premises `premiseIds` (owner, 2026-11-18): the graph already holds that
 *  route. A chain that adds a card the stored chain never used is a new route. */
export function derivedAlready(graph: DerivedGraph, premiseIds: readonly string[], conclusionId: string): boolean {
	const key = cardSetKey(premiseIds);
	return graph.chains.some((c) => c.conclusion === conclusionId && c.premises.length > 0 && cardSetKey(c.premises) === key);
}

/** FNV-1a, for deterministic connection ids without a crypto import. */
function fnv1a(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

export function connectionId(kind: ConnectionKind, cardIds: readonly string[], conclusionId: string | null): string {
	return `conn_${fnv1a(`${kind}:${conclusionId ?? "-"}:${cardSetKey(cardIds)}`)}`;
}

/** Held premises a chain may use (chain shape, owner 2026-11-18). */
export const MAX_HELD_PREMISES = 3;
/** New propositions a chain may add. A root adds 1 to MAX_NEW_PROPOSITIONS. */
export const MAX_CHAIN_NEW_PROPOSITIONS = 1;

/** What the scout model submits for one connection (the wire shape). */
export interface ConnectionSubmission {
	kind: "chain" | "root";
	/** chain: the held premises (1 to MAX_HELD_PREMISES). */
	premiseIds?: string[];
	/** chain: the held card the premises entail. */
	conclusionId?: string;
	/** root: the other card that follows, with the seed, from the new propositions. */
	otherId?: string;
	newPropositions: ConnectNewProposition[];
	sketch: string[];
	whyItHolds: string;
}

export interface ValidationContext {
	graph: DerivedGraph;
	seedId: string;
	/** Cards from outside the seed's own source the scout may use (the candidate pool). */
	poolIds: ReadonlySet<string>;
	/** Cards from the seed's own source the scout may use as extra premises. */
	heldIds: ReadonlySet<string>;
	/** Cards whose full statement the scout has seen (read before connect). */
	readIds: ReadonlySet<string>;
	/** Active rejected card-set keys. */
	rejected: ReadonlySet<string>;
	/** Card-set keys already pending, posed or skipped in this session. */
	taken: ReadonlySet<string>;
}

/** The held cards, premises and conclusion a submission names. */
export function submissionCards(s: ConnectionSubmission, seedId: string): { cardIds: string[]; premiseIds: string[]; conclusionId: string | null } {
	if (s.kind === "root") {
		return { cardIds: [seedId, ...(s.otherId ? [s.otherId] : [])], premiseIds: [], conclusionId: null };
	}
	const premiseIds = s.premiseIds ?? [];
	const conclusionId = s.conclusionId ?? null;
	const cardIds = [seedId, ...premiseIds.filter((id) => id !== seedId), ...(conclusionId && conclusionId !== seedId ? [conclusionId] : [])];
	return { cardIds: [...new Set(cardIds)], premiseIds, conclusionId };
}

/** The kind the teacher sees: derived from the new-proposition count for a
 *  chain (owner, 2026-11-18). */
export function connectionKind(s: Pick<ConnectionSubmission, "kind" | "newPropositions">): ConnectionKind {
	if (s.kind === "root") return "root";
	return s.newPropositions.length === 0 ? "direct" : "premise";
}

function cardProblem(id: string, ctx: ValidationContext, ids: ReadonlySet<string>): string | null {
	if (!ids.has(id)) return `"${id}" is not a card id in the graph`;
	if (id === ctx.seedId) return null;
	if (!ctx.poolIds.has(id) && !ctx.heldIds.has(id)) return `"${id}" is not a card you may use (outside the target group)`;
	if (!ctx.readIds.has(id)) return `read "${id}" with get_statements before using it`;
	return null;
}

/** Validate one submission; a problem string goes back to the model. */
export function validateConnection(s: ConnectionSubmission, ctx: ValidationContext): string | null {
	const ids = new Set(ctx.graph.nodes.map((n) => n.id));
	const n = s.newPropositions.length;
	if (s.kind === "root") {
		if (!s.otherId) return "a root needs otherId";
		if (s.otherId === ctx.seedId) return "a root needs a card other than the seed";
		const problem = cardProblem(s.otherId, ctx, ids);
		if (problem) return problem;
		if (!ctx.poolIds.has(s.otherId)) return `a root's other card must come from outside the seed's own source; "${s.otherId}" does not`;
		if (n < 1 || n > MAX_NEW_PROPOSITIONS) return `a root needs 1 to ${MAX_NEW_PROPOSITIONS} new propositions, got ${n}`;
		if (chainLinks(ctx.graph, ctx.seedId, s.otherId)) return `a chain already links the seed and "${s.otherId}"; that connection is already in the graph`;
	} else {
		const premiseIds = s.premiseIds ?? [];
		if (!s.conclusionId) return "a chain needs conclusionId";
		if (premiseIds.length < 1 || premiseIds.length > MAX_HELD_PREMISES) return `a chain needs 1 to ${MAX_HELD_PREMISES} held premises, got ${premiseIds.length}`;
		if (new Set(premiseIds).size !== premiseIds.length) return "a premise is listed twice";
		if (premiseIds.includes(s.conclusionId)) return "the conclusion cannot also be a premise";
		if (!premiseIds.includes(ctx.seedId) && s.conclusionId !== ctx.seedId) return "the seed must be a premise or the conclusion";
		for (const id of [...premiseIds, s.conclusionId]) {
			const problem = cardProblem(id, ctx, ids);
			if (problem) return problem;
		}
		if (![...premiseIds, s.conclusionId].some((id) => ctx.poolIds.has(id))) return "at least one card in the chain must come from outside the seed's own source";
		if (n > MAX_CHAIN_NEW_PROPOSITIONS) return `a chain adds at most ${MAX_CHAIN_NEW_PROPOSITIONS} new proposition, got ${n}`;
		if (derivedAlready(ctx.graph, premiseIds, s.conclusionId)) return "the graph already has a chain from exactly these premises to that conclusion";
	}
	if (s.newPropositions.some((p) => p.name.trim() === "" || p.statement.trim() === "")) return "every new proposition needs a name and a statement";
	if (s.sketch.length === 0 || s.sketch.some((step) => step.trim() === "")) return "the sketch needs at least one non-empty step";
	if (s.whyItHolds.trim() === "") return "whyItHolds is empty";
	const key = cardSetKey(submissionCards(s, ctx.seedId).cardIds);
	if (ctx.rejected.has(key)) return "this set of cards was rejected before; do not offer it";
	if (ctx.taken.has(key)) return "this set of cards is already in this session";
	return null;
}

/** Turn a validated submission into the stored Connection. */
export function toConnection(s: ConnectionSubmission, seedId: string, foundAt: string): Connection {
	const kind = connectionKind(s);
	const { cardIds, premiseIds, conclusionId } = submissionCards(s, seedId);
	return {
		id: connectionId(kind, cardIds, conclusionId),
		kind,
		cardIds,
		premiseIds,
		conclusionId,
		newPropositions: s.newPropositions.map((p) => ({ name: p.name.trim(), statement: p.statement.trim() })),
		sketch: s.sketch.map((step) => step.trim()),
		whyItHolds: s.whyItHolds.trim(),
		seedId,
		foundAt,
	};
}
