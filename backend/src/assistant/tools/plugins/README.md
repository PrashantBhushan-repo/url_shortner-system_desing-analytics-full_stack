# Assistant tool plugins

Drop a `*.js` file in this folder to add a **read-only** assistant tool. It is
discovered at server start. No routing, prompt, classifier or UI changes are needed:

- The LLM planner gets it as a function declaration. The name, description,
  examples and JSON Schema all come from your Zod schema.
- Arguments are validated with the same Zod schema before execution.
- Sign-in is enforced for `authentication: 'USER'` tools: the session, token
  version and account status are re-checked by the executor.
- Results are filtered to `resultFields` and summarized (by `summarize()` or by the LLM).
- The tool can be stored as conversation context for follow-ups.

```js
// src/assistant/tools/plugins/getMyLinkCount.js
import { defineTool, toolArgs } from '../registry.js';

export default defineTool({
  name: 'getMyLinkCount',
  description: 'How many short links the signed-in user owns, split into active and inactive.',
  examples: ['how many links do I have?'],
  schema: toolArgs.noArgs,
  resultFields: ['total', 'active', 'asOf'],
  async handler({ actor, db, now }) {
    const [total, active] = await Promise.all([
      db.url.count({ where: { user_id: actor.userId } }),
      db.url.count({ where: { user_id: actor.userId, is_active: true } }),
    ]);
    return { total, active, asOf: now().toISOString() };
  },
  summarize: data => `You have **${data.total}** links, ${data.active} active.`,
});
```

## Rules (enforced by `defineTool`)

| Rule | Why |
|---|---|
| READ-only (`risk` other than `READ` is rejected) | Writes need the reviewed preview → confirm → idempotency flow in `executor.js` |
| `description` 10–400 chars | The planner chooses tools only from descriptions |
| `resultFields` allow-list required | Only listed fields reach the user and the LLM |
| Handler must scope every query to `actor.userId` | Tools may only read the caller's own data |
| `timeoutMs` 100–10000 | Bounded latency |

Link IDs and short codes the planner extracts must appear in the user's own
message, or be the link selected in the UI. Otherwise the assistant asks for them
instead of guessing.
