# Pi Kit in a multi-client agent setup

Pi Kit owns the Pi client, including session compaction and distribution. It currently
ships `pi-project-memory` for local memory. A shared project directory on one
machine does not establish cross-machine memory. The optional cross-client
extension is installed separately at user scope; do not register it twice.
When using that service, disable local project memory to avoid duplicate writes.

## Toolchain across clients and services

Prefer TypeScript and Bun for new local tools, adapters and services. Pi Kit and
Fleet both pin Bun 1.5.0 in CI and use the native TypeScript 7 compiler. Keep the
host contract where it matters: Node for npm Pi compatibility, pnpm's hoisted
plugin layout, and Python's PTY support for isolated binary verification.

For new executables, compare Bun AOT against the existing launch path with the
same inputs and feature checks. Measure startup for short-lived tools; for a
long-running Hub also measure request latency, throughput and resident memory.
Keep a fallback and pin the compiler before promoting experimental changes.
Pi's dynamically loaded extensions must still support reloads; Fleet clients and
cloud MCP consumers must not require a local Pi runtime.

## Shared memory requirements (not implemented here)

A decision corrected in Gemini App should be visible to an active Pi session and
retrievable in Antigravity without the user specifying a repository path. No client
owns a separate authoritative copy. A project's location is a search hint, not its
identity or the limit of what can be recalled.

| Client | Query and write | Passive updates |
| --- | --- | --- |
| Pi | Yes | Notify relevant active sessions at a model boundary. |
| Gemini App via MCP | Yes, including corrections | None. No subscription, background polling or wake-ups. Fetch current state on request. |
| Antigravity via MCP | Yes | Verify lifecycle support before promising delivery. Otherwise refresh on query. |

The no-notification rule applies to the **recipient**. A successful Gemini write
still invalidates stale copies in subscribed clients. Do not equate an MCP server
notification with a message that actually reaches a running model. Native Gemini
personalization is outside this contract.

## Proposed integration and acceptance checks

Use an authenticated MCP entry point for narrowly scoped memory tools.
A memory client should not need shell, job or arbitrary code execution privileges.
A live account test must establish tool discovery, authentication and actual read/write
behavior before treating a client as connected.

1. Pi reads decision D at revision 3. Gemini queries D and corrects it. Only after
   the shared store accepts revision 4 should the client report it as shared.
2. Pi gets a short stale-version notice before its next relevant model request. It
   can reread D, without injecting the entire history or waking idle sessions.
   Antigravity can query D from a different machine and see revision 4.
3. Pi updates D again. Gemini receives nothing unsolicited. Its next query returns
   the current revision. A correction based on revision 4 must not silently overwrite
   the later decision. Reconcile compatible evidence; ask about unresolved conflicts.
4. An offline node can record pending changes. On reconnect, reconcile revisions and
   missed invalidations before marking its copy current. A delayed write must not
   resurrect a forgotten decision.

Keep task ownership and execution receipts in the coordination service. Memory can
explain a decision or point to a job; it cannot grant a task claim or prove a job stopped.
