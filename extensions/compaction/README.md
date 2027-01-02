# Session compaction

Pi Kit loads this extension directly. Its source and regression tests come from
[pi-self-compact v0.4.0](https://github.com/Yikai-Liao/pi-self-compact/tree/a02e0b6d9043852c2713b7c3bd0a728ec90d0f06)
([MIT](LICENSE)). Development and release checks use Pi 1.12.0.

**0.4.1:** V2 projects delivered steers, system updates and sticky session headers
like the main request. Both summary paths preserve pi-subagents notice markers and
omit view-only slash reports. New records carry `details.metrics.projectionVersion: 2`.
This identifies the client projection, not a provider cache hit. Recheck the
notice types and markup against `context_with_system` on pi-subagents upgrades.

**0.4.0 change:** New compactions no longer classify skills or add a skill ledger by default. Existing records still replay, including their stored ledgers. No migration is needed. To restore classification, explicitly enable `skillLedger` below.

- **OpenAI Remote V2** (`openai-responses`, `openai-codex-responses`): sends the full active window with `compaction_trigger` and saves encrypted state. Only the matching provider, API and model receive that state on replay. The verbatim suffix is bracketed with `<suffix_in_previous_context> ... </suffix_in_previous_context>` at request time, not written as extra session entries.
- **Warm-prefix checkpoint:** `/compact <instructions>` bypasses V2 and passes the focus instructions to the summarizer. Other APIs and unavailable V2 also use this fallback. It summarizes only the evicted prefix with `toolChoice: "none"`. Cache reuse, cost and latency depend on the provider and request; none is guaranteed.
- **Automatic compaction:** at a completed `turn_end`, the extension appends its proposal after existing proposals and skips a boundary with a compaction already proposed. Pi's own manual, threshold and overflow hooks remain supported. `compaction.enabled: false` disables automatic compaction, not `/compact`.

## Upgrading

Load [Pi Kit](../../README.md#install) only once. If a profile explicitly loads the
standalone package, remove that entry before enabling Pi Kit. If the profile
filters extensions by path, replace `node_modules/pi-self-compact/src/index.ts`
with `extensions/compaction/index.ts` in the filter. Keep the existing settings
key, environment variables and session files.

## Configuration

Both `thresholdTokens` and `keepRecentTokens` can be configured via programmatic options, environment variables, or `~/.pi/agent/settings.json` / `.pi/settings.json` (reloaded live on `/reload`). Resolution precedence:

`options` > environment variables > `"pi-self-compact".modelOverrides["<provider>/<model>"]` > `"pi-self-compact"` > `"compaction".modelOverrides["<provider>/<model>"]` > `"compaction"` > defaults (`250000` / `8000`).

```json
{
  "compaction": {
    "enabled": true,
    "modelOverrides": {
      "openai/gpt-6.3-astra": { "reserveTokens": 16384 }
    }
  },
  "pi-self-compact": {
    "skillLedger": false,
    "modelOverrides": {
      "openai/gpt-6.3-astra": { "thresholdTokens": 272000, "keepRecentTokens": 8000 }
    }
  }
}
```

| Environment Variable | Default | Description |
| --- | --- | --- |
| `PI_COMPACT_THRESHOLD_TOKENS` | `250000` | Strict positive integer token ceiling before deterministic threshold compaction fires |
| `PI_COMPACT_KEEP_RECENT_TOKENS` | `8000` | Strict non-negative integer verbatim recent suffix token budget (`0` disables kept suffix) |

The example is optional. The extension fires at or above the smaller of `thresholdTokens` and the model window minus Pi's reserve. Pi resolves `compaction.modelOverrides["provider/modelId"].reserveTokens` before `compaction.reserveTokens`, then `16384`. Keys are exact and case-sensitive; reserve values must be non-negative safe integers. With a 272000-token window, the example's effective threshold is **255616**. A native `compaction.keepRecentTokens` of 20000 still overrides the extension default unless a higher priority value is set.

`keepRecentTokens` is a cut-point estimate, not a hard cap on retained tokens or the next request. Pi keeps tool calls and results together. The next request can also include the system prompt, tools, V2 state and new input. A zero budget disables the suffix; overflow recovery may retry with zero if no valid cut exists.

### Optional skill ledger

Set `"pi-self-compact": { "skillLedger": true }`, or use a per-model boolean in the same section. Programmatic `createSelfCompactExtension({ skillLedger: true })` takes precedence. Only boolean `true` opts in. With candidates, this adds one full-window classification request (`skill_triage`); without candidates, none.

Candidates come from Pi's current skill registry, explicit `/skill:name` commands or matching expanded skill blocks, successful paired `read` calls, and successful nested Code Mode reads. Reads match the skill file or its bundled `references/`, `scripts/` or `assets/` under the directory containing `SKILL.md`, not a shared package root. Mentions in arbitrary messages, code and tool output are not evidence. Only `ACTIVE` and `ON_DEMAND` carry forward automatically; `COMPLETED` and `IRRELEVANT` require fresh evidence. Unloaded skills drop out on the next classification.

### Inspecting a compaction

For successful new records, `details.metrics` contains the hook, requested and effective extension thresholds, reserve, applied suffix budget, estimated kept tokens, and elapsed milliseconds for model work (including any triage and fallback). The extension threshold is diagnostic on Pi-initiated compactions; `details.trigger` identifies the actual reason. These metrics contain no text or encrypted payload. Existing V2 state, summary, usage, and opt-in ledger fields remain separate. A `turn_end` draft is not a native `session_compact` event.

## License

MIT
