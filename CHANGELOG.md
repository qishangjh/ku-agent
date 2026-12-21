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
- Fix zero-hit memory recall leakage so importance, confidence, and pin bonuses cannot surface unrelated facts without a lexical/CJK match.
- Harden settings sanitization against null or malformed profile entries and retain safe defaults when no valid profiles remain.
- Remove the private API endpoint fallback, use the official DeepSeek API base URL, and correct the default model ID to `deepseek-flash`.
- Make write auto-approval opt-in for profiles without an explicit setting.
- Add automated regression tests for recall filtering, Chinese bigram matching, deleted facts, settings sanitization, legacy migration, fail-closed behavior, and tombstone preservation.
- Add `npm test` to the CI workflow; tests, build, and JavaScript syntax validation pass.
- Verify Android runtime basics on Obsidian: durable memory write, precise retrieval, and unrelated-query rejection.

