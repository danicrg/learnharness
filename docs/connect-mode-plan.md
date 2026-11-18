# Connect sessions: implementation plan

**Status:** draft for owner review. Nothing is built until this plan is approved.

## Goal

A Connect session finds a connection between ideas the learner already holds in the graph, has the learner predict it or teaches it, and lets the connection enter the graph only because the session stated it. It turns loose facts into derivations (the click, `docs/teaching-methodology.md` section 3) without inventing edges no source argued.

## Settled design (grilling session, 2026-11-17)

1. **Connection shapes (revised 2026-11-18):** a **chain** is 1 to 3 held cards plus at most 1 new proposition that jointly entail another held card; the seed is a premise or the conclusion, held cards from the seed's own source may be extra premises, and at least one card comes from another source. A **common root** is 1 or 2 new propositions from which the seed and one other-source card both follow. The kind the teacher sees is derived: a chain with 0 new propositions is a direct link, with 1 a missing premise. Deferred: held cards deriving a new conclusion (a later Connect variant).
2. **Where it lives:** a Teach session with a `connect` flag, not a new `ChatKind`. It inherits the teacher, predict and check cards, `send_to_user`, compaction and extraction. No prober: the scout replaces probing. It can be promoted to its own kind later.
3. **Scout:** a background step, run at session start, hands over one connection at a time. New background model role `scout`, default slot Strong, overridable in Settings.
4. **Seeds:** one random card at a time, weighted toward loose cards (few chains) and cards not touched lately. "Touched" means any of: a card of a completed Connect connection, new provenance from a later session or import, Practice target. No connection for a seed: move to the next seed.
5. **Closest cards:** word-overlap (BM25) top 10 from other clusters, plus a model that reads the names of every card outside the seed's cluster. Every candidate is then checked against its full statement. The names list is capped for large graphs.
6. **Picker:** a seed group (sources or folders) and an optional target group. No target group: candidates from anywhere. No picks: seeds from the whole graph.
7. **Budget:** buffer of 3 verified connections, at most 8 seeds per scout run, refill when 1 is left. 8 seeds without a result: "no more connections in this scope".
8. **Flow:** a stream. Each connection is predict, teach, check, then a pause until the learner presses Next connection or Skip.
9. **Question style per kind:** real prediction for a direct link, a nudge toward the gap for a missing premise, a nudge toward the deeper cause for a common root. Any new fact is taught as one step.
10. **Faded cards:** no separate recall step. The prediction is the check; if a card has faded, the teacher repairs it in one step, then connects.
11. **Graph write:** extraction runs after each connection, with the connected cards (and any premise or root) pinned into the extractor's related ideas so chains attach to existing ids. Only stated teacher prose enters the graph.
12. **Skip:** writes nothing to the graph and records the connection's card set as rejected, so the scout never offers it again. The teacher may also reject a connection that does not hold up when it checks it before posing.
13. **Instructions:** Connect doctrine is a conditional teacher segment `prompts/teacher/60-connect.md` (only in Connect sessions, editable in Settings). Each connection's data arrives as a context message.
14. **Display:** a Connect badge in the sidebar. The plan panel reveals connections as they are posed; upcoming ones stay hidden.

Defaults confirmed with the design: extraction runs on Next (after the check); Skip writes nothing; Connect is offered only when the graph is enabled; Next connection and Skip sit where Practice's Next problem sits; the rejected card sets live under the graph data folder and loses entries whose cards are deleted.

## How a session runs

1. The learner chooses **Connect** on the new-session screen, optionally picks a seed group and a target group, and starts.
2. `POST /api/chats` creates a Teach record with `connect: { seedNodeIds, targetNodeIds }` and starts a scout job for that chat.
3. The scout samples seeds, finds and verifies connections, and fills the session's buffer. When the first connection is ready, the server appends a `connect-connection` context marker and wakes the teacher through the existing wake pipeline (`src/server/jobs.ts`).
4. The teacher runs from turn 1 (no prober). It reads the connection marker, checks the connection itself (it may call `reject_connection`), and calls `plan_init` with one plan node per connection posed so far, so the plan panel shows finished and current connections only.
5. Predict card, resolution, any new fact as one step, check card. Every `quiz`/`explain` call is tagged with the current connection's plan node id, so plan statuses keep working unchanged.
6. The learner presses **Next connection**: the server records the connection's cards as touched, forces extraction of the connection's teacher prose with the connection's cards pinned, pops the next buffered connection as a new marker, and refills the buffer in the background when one is left.
7. **Skip** records the card set as rejected, marks the connection's teacher prose as covered without extracting it, and pops the next connection.
8. Scope exhausted: the server appends a `connect-exhausted` marker; the teacher says so and suggests widening the groups.

## Architecture

### Record and storage

- `ChatRecord.connect?: { seedNodeIds: string[]; targetNodeIds: string[] }` in `src/core/contracts/chat.ts`. Absent means an ordinary Teach session. No `CURRENT_CHAT_VERSION` bump: an older build ignores the field and runs the chat as Teach with probing, which is the accepted fallback.
- `ChatSummary.connect: boolean` for the sidebar badge (`src/store/chats.ts` summary projection).
- Scout buffer, per session: `data/connect/<chatId>.json` (atomic replace): pending connections, posed and skipped ids, seeds tried, last run status. Kept out of the chat record so the buffer, which holds the answers, never enters the model context or the chat format.
- Rejected card sets: `graph/connect-rejections.jsonl`, one line per sorted card set plus kind, reason (`skipped` or `teacher-rejected`) and time. It joins the graph-family format guard (`graph/format.json`); readers drop sets whose cards no longer exist, and node deletion prunes them.
- Touch log: `graph/connect-touches.jsonl`, one line per completed connection's cards at Next, used for the recency signal.

### Scout (`src/agent/subagents/scout.ts`, new)

Pure parts in `src/core/connect.ts` (new), tested without a model:

- `seedWeights(graph, touches, practiceTargets, now)`. Degree = chains where the card is a premise or conclusion. Last touched = latest of: last assertion `createdAt` for the id in `nodes.jsonl` (the ledger already re-asserts on later provenance), latest Connect touch, latest Practice `problem` target in practice chat records. Proposed weight: `1 / (1 + degree)^2 * min(1, daysSinceTouched / 14)`, with a floor so nothing reaches zero. Constants are exported and tunable.
- `sampleSeed(weights, excluded, rng)`. Seeds come from the seed group when set; tried seeds are excluded for the run.
- `lexicalCandidates(seed, pool, 10)` on `createPropositionCandidateSearch` (`src/core/proposition-candidates.ts`). The pool is the target group when set, otherwise every card outside the seed's birth cluster (`birthSessionPartition`, `src/core/session-clusters.ts`).
- `namesDigest(pool, cap)`: one line per card (`id | name`), capped at a constant (proposed 800 names, which takes the most recent and the loosest first when over the cap).
- `validateConnection(c, ctx)`: ids exist; the seed is in the chain; 1 to 3 held premises, at most 1 new proposition (root: 1 or 2); at least one card from another source (or the target group); every card read before use; card set not rejected or taken (cards may recur across a session's connections, an exact card set may not; owner, 2026-11-18); no stored chain derives the conclusion from exactly those premises; a chain that adds a card is a new route (owner, 2026-11-18; root: no chain already links the two cards).

Model step, one run per seed, role `scout`:

- Input: the seed's full statement and its chains, the 10 lexical candidates with full statements, and the names digest.
- Tools: `get_statements(ids)` (full statements for names it wants to check) and `submit_connections` (at most one connection per seed: `kind` chain or root, `premiseIds` and `conclusionId` for a chain, `otherId` for a root, `newPropositions[{ name, statement }]`, `sketch` as ordered derivation steps, `whyItHolds`). The prompt is goal-first like the extractor (owner, 2026-11-18): it reuses `EXTRACTION_CORE.entailment` and `.knowledge` verbatim, the related rule's shared-topic line, continuation's re-derive line, the extractor's name and statement descriptions (exported constants, byte-identical), and adapts the teacher's one-step and unconditional-truth bars, the auditor's identity test and the standalone rule. It adds one scout-specific line: the conclusion is the whole card. Mechanics are validated, not written as rules.
- Runs through the shared worker admission gate like the extractor and auditor, and records usage under the chat.

Runner: `runScout(chatId)` loops seeds until the buffer holds 3 or 8 seeds are tried, writes the buffer, then delivers the first marker if the session is waiting for one. A single-flight registry per chat prevents two runs at once.

### Session plumbing

- `app/api/chats/route.ts`: accept `connect: { seedNodeIds, targetNodeIds }` (validated against the graph, at most a few hundred ids each, only when the graph is enabled), stamp it on the record, start the scout.
- `src/server/chat-handler.ts`:
  - agent branch: `teaching = hasProbeDone(agentMessages) || record.connect != null`, so a Connect session builds the teacher from turn 1;
  - pass `connect: true` into the teacher options so `composeInstructions` includes `teacher/60-connect.md`;
  - extraction: on a `connect-next` input, call `triggerExtraction` regardless of the token threshold, with `pinnedIds` from the current connection marker.
- Conditional segment: `src/agent/prompt-segments.ts` gains a per-segment condition (`teacher/60-connect.md` only when `connect` is set). The `composedInstructions` cache in `src/agent/teacher-agent.ts` becomes keyed by `kind + connect`. The prompt-override API and Settings list it like other teacher segments.
- Markers in `src/core/native-messages.ts`: `connect-connection` (the context message: kind, premise and conclusion ids with statements, new propositions, sketch, plan node slug) and `connect-exhausted`. Both flatten to user-role text in `toLlmMessages`, like `graph-context`.
- Inputs in `src/core/input-events.ts`: `connect-next` and `connect-skip`, accepted only on Connect records with no open question. `next` stays Practice-only.
- Teacher tool `reject_connection({ reason })` in `src/agent/tools/connect.ts` (new), registered only in Connect sessions and added to `CONVERSATION_TOOL_NAMES`.
- Extraction pins: `relatedDigest` in `src/agent/subagents/extraction.ts` gains an optional `pinnedIds` argument; pinned cards are listed first in the same RELATED IDEAS block and never cut by the 20 limit. The block's wording and `EXTRACTOR_INSTRUCTIONS` stay unchanged, so the extractor prompt hash pin is untouched.
- Skip coverage: on `connect-skip`, checkpoint the connection's teacher messages in the coverage ledger without extraction (`src/core/coverage.ts`), so a later Next does not extract the skipped prose.
- Phase: `phaseAt3Lh` returns `teach` for Connect records (no probe phase chip).

### Model role

- `config.ts` `ModelRole` gains `scout`; `src/core/settings.ts` `ROLE_SLOT.scout = "strong"` and `BACKGROUND_MODEL_ROLES` includes it; the role-override UI in Settings lists it with a one-line description.

### UI

- Start: a third **Connect** choice next to Teach and Practice in `components/home.tsx` and `components/new-session.tsx` (`/chat/new?mode=connect`). It opens two picker slots on the existing `ChainTableOverlay` in select mode: **Connect from** (required only if you want to narrow) and **Connect to** (optional). Selecting sources or folders selects their cards. Hidden when the graph is disabled.
- `components/start-session.ts`: send `{ title, connect: { seedNodeIds, targetNodeIds } }`.
- `components/chat.tsx`: **Next connection** and **Skip** in the slot used by Practice's Next problem, shown when no question is open and a connection is current. A Connect tag in place of the phase chip.
- `components/sidebar.tsx`: a Connect badge on Teach rows with `connect: true`; the Teach filter includes them.
- Plan panel: unchanged; it renders the teacher's `plan_init` tree, which only ever contains posed connections.

## Phases

Each phase ends with its tests green and a short owner check.

1. **Scout core and quality gate.** `src/core/connect.ts`, `src/agent/subagents/scout.ts`, the rejections and touches ledgers, the `scout` role. A dry-run script (`scripts/connect-scout-dry-run.ts`) runs the scout against a copy of the real data (the method from the import dry runs) and prints 10 connections. **Owner gate:** you review those 10 before any session plumbing is built. If connections are weak, tune the scout prompt and weights here.
2. **Session plumbing.** Record field, `/api/chats`, the teacher-from-turn-1 branch, conditional segment, markers, inputs, `reject_connection`, pinned and per-connection extraction, skip coverage, phase. Scripted flow test with a fake engine. Before anything writes the Connect files: deleting a chat removes its `data/connect/<chatId>.json` (it holds the answers), and card or source deletion prunes both ledgers (`src/core/graph-deletion.ts`, `src/server/source-deletion.ts`; app-safety audit, 2026-11-18). The setup dialog's Strong row lists the scout.
3. **UI.** Start choice and pickers, Next and Skip, badge, Settings role. Render tests, then a real session in the local build launched with `~/.learnharness-amazon/launch.command`.
4. **Docs and fixtures.** A real app-written Connect record copied into `tests/fixtures/golden-data/chats/` (marker-coverage law), docs updates below.

## Tests

- New: `tests/connect-core.test.ts` (weights, sampling, candidate pools, validation, rejection pruning), `tests/connect-scout.test.ts` (fake engine: buffer fill, 8-seed cutoff, single flight, exhausted marker), `tests/connect-flow.test.ts` (start, first marker, teacher from turn 1, Next extracts with pins, Skip writes nothing and checkpoints coverage, refill at 1 left).
- Touched: `tests/graph-context.test.ts` (connect body on `POST /api/chats`), `tests/chat-kind.test.ts` (summary `connect` flag), `tests/prompt-overrides.test.ts` (teacher segment list with and without connect), `tests/settings-pure.test.ts` (scout role), `tests/extraction.test.ts` (pinned ids; hash pin unchanged), `tests/render-new-session.test.tsx`, `tests/render-sidebar.test.tsx`, `tests/golden-fixtures.test.ts` (new marker types need a fixture).

## Docs

- `docs/getting-started.md`: a Connect paragraph after Practice.
- `docs/architecture.md`: Conversations and turns (the connect flag), Teaching and practice (no prober in Connect, `reject_connection`), Knowledge graph (pinned extraction, skip coverage, the two new ledgers), Read model (who reads the graph).
- `src/agent/prompts/README.md`: conditional segments.
- `README.md`: one line on Connect in the product description.

## Risks

- **Scout quality decides everything.** Phase 1's gate exists so a weak scout is found before any UI is built.
- **Teacher plan discipline.** The teacher must re-call `plan_init` with each new connection and keep earlier slugs. If it slips, quiz calls fail nodeId validation. Mitigation: the connection marker carries the slug to use and the doctrine segment states the rule. Fallback if it proves unreliable: the server writes the plan tree itself when it posts a connection.
- **Cost.** Up to 8 Strong calls per scout run plus one extraction per connection. The dry-run script reports token usage in phase 1.
- **Names digest at scale.** The 800-name cap hides part of a large graph from the meaning-based search; BM25 still covers it.
- **Coverage checkpoint on Skip.** This is a new way of writing the coverage ledger without extraction; it must stay limited to the skipped connection's messages.

## Out of scope

- A separate `connect` session kind, plugin targeting of Connect, embeddings, and a standing precomputed list of connections.
- Fixing `scripts/import-notes.ts` (it does not pass `engineFor`); that is a separate small fix.
