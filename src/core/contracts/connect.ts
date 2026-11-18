/**
 * Connect sessions (docs/connect-mode-plan.md): the scout's connection
 * records, the session buffer, and the two graph-side ledgers (rejected
 * pairs, Connect touches). Pure shapes only.
 */

/** The three connection kinds (plan, settled decision 1). */
export type ConnectionKind = "direct" | "premise" | "root";

/** A proposition the session would teach to make the connection hold. */
export interface ConnectNewProposition {
	name: string;
	statement: string;
}

/** One verified connection the scout found for a seed card. */
export interface Connection {
	/** "conn_" + a deterministic hash of the kind and the sorted endpoints. */
	id: string;
	kind: ConnectionKind;
	/** The two held cards the connection links: the seed first. */
	endpointIds: [string, string];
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

/** A posed or skipped connection: its id and its sorted endpoint pair. */
export interface ConnectionRef {
	id: string;
	pair: [string, string];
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

/** One line of graph/connect-rejections.jsonl: a pair the scout must never
 *  offer again. */
export interface ConnectRejection {
	/** The two endpoint ids, sorted ascending. */
	pair: [string, string];
	kind: ConnectionKind;
	reason: ConnectRejectionReason;
	at: string;
	chatId?: string;
}

/** One line of graph/connect-touches.jsonl: endpoints a Connect session
 *  completed (Next pressed), the recency signal for seed weighting. */
export interface ConnectTouch {
	nodeIds: string[];
	chatId: string;
	at: string;
}
