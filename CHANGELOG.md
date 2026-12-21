# Changelog

## 1.1.0 — Memory 2.0

- Introduce schema-v2 memory storage with separate durable facts and episodic session records.
- Migrate legacy session-array data in memory without discarding existing sessions.
- Fail closed when the memory data block is missing, malformed, or uses an unsupported schema; preserve the original note instead of overwriting it.
- Add durable fact fields for category, source, confidence, importance, usage time, status, pinning, and tags.
- Add agent tools to remember, search, and forget durable facts.
- Retrieve relevant durable facts and inject them into both chat and agent system context.
- Require the normal write-approval path for memory mutations.
- Keep the existing session review workflow and memory-note location.
