/**
 * Connect sessions (docs/connect-mode-plan.md): the scout's connection
 * records, the session buffer, and the two graph-side ledgers (rejected
 * card sets, Connect touches). Pure shapes only.
 */

/** The connection kinds the teacher sees (plan, settled decision 1, chain
 *  shape 2026-11-18): a chain with no new proposition is a direct link, a
 *  chain with one is a missing premise; a root explains two cards. The
 *  teacher's question style follows the kind. */
export type ConnectionKind = "direct" | "premise" | "root";

/** A proposition the session would teach to make the connection hold. */
export interface ConnectNewProposition {
	name: string;
	statement: string;
}

/** One verified connection the scout found for a seed card. A chain: 1 to 3
 *  held cards plus at most one new proposition jointly entail a held card;
 *  the seed is a premise or the conclusion. A root: one or two new
 *  propositions from which the seed and one other card both follow. */
export interface Connection {
	/** "conn_" + a deterministic hash of the kind, conclusion and card set. */
	id: string;
	kind: ConnectionKind;
	/** Every held card the connection uses, the seed first. Cards may recur
	 *  across a session's connections; the exact set may not (owner, 2026-11-18). */
	cardIds: string[];
	/** Chain: the held premises (the new proposition, if any, is the other
	 *  premise). Root: empty. */
	premiseIds: string[];
	/** Chain: the held card the premises entail. Root: null (both cards
	 *  follow from the new propositions). */
	conclusionId: string | null;
	/** direct: none; premise: exactly one; root: one or two. */
	newPropositions: ConnectNewProposition[];
	/** The derivation as ordered single steps. */
	sketch: string[];
	/** Why the premises entail the conclusion, in one or two sentences. */
	whyItHolds: string;
	seedId: string;
	/** ISO time the scout verified it. */
	foundAt: string;
}

/** A posed or skipped connection: its id and its card set, sorted. */
export interface ConnectionRef {
	id: string;
	cardIds: string[];
}

/** How a scout run ended. */
export type ScoutRunStatus = "ok" | "exhausted" | "error";

export interface ScoutRunRecord {
	at: string;
	seedsTried: string[];
	found: number;
	status: ScoutRunStatus;
	error?: string;
}

/** The per-session scout buffer, data/connect/<chatId>.json. Holds the
 *  answers, so it never enters the chat record or the model context. */
export interface ConnectBuffer {
	version: 1;
	chatId: string;
	/** Verified, not yet posed. */
	pending: Connection[];
	/** Connections already posed in this session, in order. */
	posed: ConnectionRef[];
	/** Connections skipped in this session. */
	skipped: ConnectionRef[];
	lastRun?: ScoutRunRecord;
}

export type ConnectRejectionReason = "skipped" | "teacher-rejected";

/** One line of graph/connect-rejections.jsonl: a card set the scout must
 *  never offer again. */
export interface ConnectRejection {
	/** The connection's card ids, sorted ascending. */
	cardIds: string[];
	kind: ConnectionKind;
	reason: ConnectRejectionReason;
	at: string;
	chatId?: string;
}

/** One line of graph/connect-touches.jsonl: the cards of a connection a
 *  Connect session completed (Next pressed), the recency signal for seed
 *  weighting. */
export interface ConnectTouch {
	nodeIds: string[];
	chatId: string;
	at: string;
}
