/**
 * Connect sessions' filesystem adapter (docs/connect-mode-plan.md, "Record and
 * storage"):
 *
 *   graph/connect-rejections.jsonl  card sets the scout must never offer again
 *   graph/connect-touches.jsonl     cards of connections a Connect session completed
 *   connect/<chatId>.json           the per-session scout buffer
 *
 * The two ledgers join the graph-family format guard: reads refuse a newer
 * stamp, the first write stamps lazily. Both are append-only; readers skip
 * corrupt lines and the scout drops sets whose cards no longer exist. The
 * buffer holds the answers, so it lives outside the chat record and is
 * replaced atomically.
 */

import fs from "node:fs";
import path from "node:path";
import { CONNECT_BUFFER_DIR, CONNECT_REJECTIONS_FILE, CONNECT_TOUCHES_FILE } from "../../config.ts";
import type { ConnectBuffer, ConnectionRef, ConnectRejection, ConnectTouch, Connection } from "../core/contracts/connect.ts";
import type { ConnectStore } from "../core/ports.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KINDS = new Set(["direct", "premise", "root"]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isString = (v: unknown): v is string => typeof v === "string";
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

const isRejection = (v: unknown): v is ConnectRejection =>
	isRecord(v) && isStringArray(v.cardIds) && v.cardIds.length > 0 &&
	isString(v.kind) && KINDS.has(v.kind) &&
	(v.reason === "skipped" || v.reason === "teacher-rejected") && isString(v.at) &&
	(v.chatId === undefined || isString(v.chatId));

const isTouch = (v: unknown): v is ConnectTouch =>
	isRecord(v) && isStringArray(v.nodeIds) && isString(v.chatId) && isString(v.at);

const isRef = (v: unknown): v is ConnectionRef =>
	isRecord(v) && isString(v.id) && isStringArray(v.cardIds) && v.cardIds.length > 0;

const isConnection = (v: unknown): v is Connection =>
	isRecord(v) && isString(v.id) && isString(v.kind) && KINDS.has(v.kind) &&
	isStringArray(v.cardIds) && v.cardIds.length > 0 && isStringArray(v.premiseIds) &&
	(v.conclusionId === null || isString(v.conclusionId)) &&
	Array.isArray(v.newPropositions) && v.newPropositions.every((p) => isRecord(p) && isString(p.name) && isString(p.statement)) &&
	isStringArray(v.sketch) && isString(v.whyItHolds) && isString(v.seedId) && isString(v.foundAt);

function appendLine(file: string, record: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	ensureGraphFormat();
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf-8");
}

function readLines<T>(file: string, valid: (v: unknown) => v is T): T[] {
	assertGraphFormat();
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch {
		return [];
	}
	const out: T[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (valid(parsed)) out.push(parsed);
		} catch {
			// a torn append never takes the reader down
		}
	}
	return out;
}

function bufferFile(chatId: string): string {
	if (!CHAT_ID.test(chatId)) throw new Error("Invalid chat id for a Connect buffer");
	return path.join(CONNECT_BUFFER_DIR, `${chatId}.json`);
}

function parseBuffer(chatId: string, raw: unknown): ConnectBuffer | null {
	if (!isRecord(raw) || raw.version !== 1 || raw.chatId !== chatId) return null;
	if (!Array.isArray(raw.pending) || !Array.isArray(raw.posed) || !Array.isArray(raw.skipped)) return null;
	return {
		version: 1,
		chatId,
		pending: raw.pending.filter(isConnection),
		posed: raw.posed.filter(isRef),
		skipped: raw.skipped.filter(isRef),
		...(isRecord(raw.lastRun) ? { lastRun: raw.lastRun as unknown as ConnectBuffer["lastRun"] } : {}),
	};
}

export const connectStore: ConnectStore = {
	appendRejection(rejection) {
		appendLine(CONNECT_REJECTIONS_FILE, rejection);
	},
	readRejections() {
		return readLines(CONNECT_REJECTIONS_FILE, isRejection);
	},
	appendTouch(touch) {
		appendLine(CONNECT_TOUCHES_FILE, touch);
	},
	readTouches() {
		return readLines(CONNECT_TOUCHES_FILE, isTouch);
	},
	readBuffer(chatId) {
		const file = bufferFile(chatId); // an unsafe id throws, never reads as "no buffer"
		let raw: string;
		try {
			raw = fs.readFileSync(file, "utf-8");
		} catch {
			return null;
		}
		try {
			return parseBuffer(chatId, JSON.parse(raw));
		} catch {
			return null;
		}
	},
	writeBuffer(buffer) {
		const file = bufferFile(buffer.chatId);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, `${JSON.stringify(buffer, null, "\t")}\n`);
	},
	deleteBuffer(chatId) {
		const file = bufferFile(chatId);
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// nothing to remove
		}
	},
};

/** An in-memory ConnectStore: tests and the dry-run script, which must never
 *  write to the learner's data. */
export function memoryConnectStore(seed: { rejections?: ConnectRejection[]; touches?: ConnectTouch[] } = {}): ConnectStore {
	const rejections = [...(seed.rejections ?? [])];
	const touches = [...(seed.touches ?? [])];
	const buffers = new Map<string, ConnectBuffer>();
	const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
	return {
		appendRejection: (r) => void rejections.push(clone(r)),
		readRejections: () => clone(rejections),
		appendTouch: (t) => void touches.push(clone(t)),
		readTouches: () => clone(touches),
		readBuffer: (chatId) => (buffers.has(chatId) ? clone(buffers.get(chatId)!) : null),
		writeBuffer: (b) => void buffers.set(b.chatId, clone(b)),
		deleteBuffer: (chatId) => void buffers.delete(chatId),
	};
}
