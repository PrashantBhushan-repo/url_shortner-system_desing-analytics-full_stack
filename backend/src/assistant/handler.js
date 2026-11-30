import { routeAssistantQuery } from './routing/queryRouter.js';
import { allTools, assertToolIdentity, prepareToolCall, toolDefinition } from './tools/registry.js';
import { routingResponse, simpleResponse, clarificationResponse } from './responses/composeRoutingResponse.js';
import { toolResultMessage, synthesizeToolResult, needsNarration } from './responses/toolResult.js';
import { containsPrivateInput } from './routing/privateInput.js';
import { AssistantGatewayError } from './gateway/errors.js';
import { resolveFollowup, nextConversationState } from './conversation/followup.js';
import { timed } from './telemetry/stages.js';
import { suggestionsFor } from './responses/suggestions.js';
import { messageMeta } from './conversation/threadStore.js';

const isWriteRoute = route => Boolean(route?.tool) && toolDefinition(route.tool).risk !== 'READ';

/** "What can you do?" — generated from the live tool registry. */
export function capabilityMessage({ tools, knowledge }) {
  const lines = [];
  if (knowledge) lines.push('- Answer questions about PBUrls features from the help documentation, with sources');
  if (tools) for (const tool of allTools()) {
    const summary = tool.description.split(/(?<=\.)\s/)[0].replace(/\.$/, '');
    lines.push(`- ${summary}${tool.authentication === 'USER' ? ' (sign-in required)' : ''}`);
  }
  return `I can guide you around PBUrls and:\n${lines.join('\n')}\n\nChanges to your links always show a preview you confirm first.`;
}

/**
 * createAssistantHandler
 *
 * Pure business-logic handler — no HTTP concerns here.
 *
 * Flow (routing runs exactly once per request):
 *   1. Sync regex route of the raw message (free, <1 ms) — decides whether
 *      this can be a write. Writes never load or use conversation context.
 *   2. Read path: load conversation state → resolveFollowup() patches the
 *      message with typed context ("and for 7 days?" → link + range).
 *   3. Final route: sync router on the (possibly patched) message, with the
 *      LLM classifier as fallback only when it returns outside_scope.
 *   4. Dispatch: SIMPLE | REFUSE | KNOWLEDGE | DYNAMIC (tool).
 *   5. Save typed conversation state.
 *
 * @param {object}   opts
 * @param {string[]} [opts.allowedOrigins]      CORS origins for routing context
 * @param {Function} [opts.getExecutor]         () => Promise<ToolExecutor>
 * @param {Function} [opts.getKnowledge]        () => Promise<GroundedAnswerer>
 * @param {Function} [opts.getConversation]     () => Promise<ConversationRuntime>
 * @param {Function} [opts.getLlmClassifier]    () => Promise<ClassifierFn>
 * @param {Function} [opts.getToolSynthesizer]  () => Promise<GeminiProvider>
 *   Optional.  When present, READ tool results are narrated by the LLM for a
 *   more conversational tone.  Write tools always use the deterministic
 *   template regardless of this setting.  Any synthesis failure falls back
 *   silently to toolResultMessage() — the user always gets an answer.
 */
export function createAssistantHandler({ allowedOrigins = [], getExecutor, getKnowledge, getConversation, getLlmClassifier, getToolSynthesizer, toolNarrationMode = 'true', getActorHash, getThreads } = {}) {

  // ── Routing helper with LLM fallback ───────────────────────────────────────
  // Uses the synchronous regex router first. If the result is outside_scope
  // AND the LLM classifier is configured, tries one Gemini call to recover
  // the intent. Falls back silently on any error or low-confidence result.
  async function route(input, signal, actorHash, requestId, syncRoute = routeAssistantQuery(input, { allowedOrigins })) {
    // Security refusals and confident matches (greeting, navigation, explicit
    // actions, how-to questions) never go to the LLM. Only unplaced messages
    // and weak keyword-only matches are planned.
    const plannable = syncRoute.intent === 'outside_scope' || syncRoute.confidence === 'low';
    // B6: a message carrying a credential or e-mail anywhere (URLs included) is never sent to the LLM planner.
    if (!plannable || !getLlmClassifier || containsPrivateInput(input.message)) return syncRoute;

    try {
      const classifier = await getLlmClassifier();
      if (!classifier) return syncRoute;
      const hash = await actorHash();
      const llmRoute = await timed('route.planner', () => classifier(input, {
        allowedOrigins,
        context: { requestId, actorHash: hash, signal },
      }));
      // LLM returned a validated decision — use it.
      return llmRoute ?? syncRoute;
    } catch {
      // Classifier failure is non-fatal. The sync router result stands.
      return syncRoute;
    }
  }

  return async context => {
    const { actor, signal, networkKey } = context;
    // HMAC actor hash for provider budget accounting — computed only when an
    // LLM call (planner / tool narration) actually needs it.
    let actorHashValue = context.actorHash;
    const actorHash = async () => {
      if (actorHashValue === undefined && getActorHash) {
        try { actorHashValue = await getActorHash(actor, networkKey); } catch { actorHashValue = null; }
      }
      return actorHashValue ?? undefined;
    };
    const original = context.input;
    let input = original;
    const syncRoute = routeAssistantQuery(original, { allowedOrigins });
    let currentRoute = syncRoute;
    let conversation, conversations, response;

    try {
      signal?.throwIfAborted();

      // Read path only: follow-up context is never used for writes.
      if (getConversation && !isWriteRoute(syncRoute)) {
        conversations = await getConversation();
        conversation = await timed('conversation.load', () => conversations.store.load({ id: input.conversationId, actor, networkKey }));
        input = resolveFollowup(input, conversation.state, conversations.articles);
      }

      // Single routing pass (classifier fallback runs at most once).
      currentRoute = await timed('route', () => route(input, signal, actorHash, context.requestId, input === original ? syncRoute : undefined));

      // Defence in depth: a message patched with history must never become a
      // mutation. Fall back to the user's literal words.
      if (input !== original && isWriteRoute(currentRoute)) {
        input = original;
        currentRoute = syncRoute;
      }
      const isWrite = isWriteRoute(currentRoute);


      if (currentRoute.category === 'SIMPLE') {
        response = simpleResponse(currentRoute);
      } else if (currentRoute.disposition === 'REFUSE') {
        response = routingResponse(currentRoute, {
          code: 'UNSUPPORTED_OPERATION',
          message: 'This operation is not available through the assistant. Use the normal PBUrls account flow.',
        });
      } else if (currentRoute.category === 'KNOWLEDGE') {
        response = getKnowledge
          ? await timed('knowledge', async () => (await getKnowledge()).answer({ ...context, input, route: currentRoute }))
          : routingResponse(currentRoute, {
              code: 'KNOWLEDGE_NOT_READY',
              message: 'The approved knowledge base is being prepared. Please use the Help page for now.',
              actions: [{ type: 'navigate', href: '/help', label: 'Help and guides' }],
            });
      } else {
        if (currentRoute.tool) assertToolIdentity(currentRoute.tool, actor);
        if (currentRoute.disposition === 'CLARIFY') {
          response = clarificationResponse(currentRoute);
        } else {
          const prepared = prepareToolCall(currentRoute.tool, currentRoute.arguments, actor);
          signal?.throwIfAborted();
          if (getExecutor) {
            const data = await timed('tool.execute', async () => (await getExecutor()).execute({
              name: prepared.name, args: prepared.arguments, actor, signal,
              conversationId: input.conversationId, execution: input.execution,
            }));

            // READ tools: LLM narration (non-throwing, falls back to template).
            // WRITE tools and confirmation prompts: deterministic template.
            let provider = null;
            // auto mode decides before fetching the provider, so fact lookups never touch the LLM runtime.
            if (getToolSynthesizer && data.status !== 'confirmation_required' && !containsPrivateInput(input.message) && (toolNarrationMode !== 'auto' || needsNarration(input.message))) {
              try { provider = await getToolSynthesizer(); } catch { /* non-fatal */ }
            }
            const message = await synthesizeToolResult(
              prepared.name, data, input.message, provider,
              { requestId: context.requestId, actorHash: provider ? await actorHash() : context.actorHash, signal },
            );

            response = routingResponse(currentRoute, {
              success: true,
              outcome: data.status === 'confirmation_required' ? 'CONFIRM' : 'ANSWER',
              code: data.status === 'confirmation_required' ? 'CONFIRMATION_REQUIRED' : 'TOOL_RESULT',
              message,
              data,
            });
          } else {
            response = routingResponse(currentRoute, {
              code: 'TOOL_NOT_READY',
              message: 'This account operation is not enabled in the new assistant yet. Please use the normal PBUrls page.',
              data: { operation: prepared.name, executionEnabled: false },
            });
          }
        }
      }

      signal?.throwIfAborted();

      if (currentRoute.intent === 'capabilities' && (getExecutor || getKnowledge)) {
        response = { ...response, message: capabilityMessage({ tools: Boolean(getExecutor), knowledge: Boolean(getKnowledge) }) };
      }

      // History availability must not hide a committed write or block a retry.
      // Explicit mutations never recover their target or arguments from history.
      if (getConversation && isWrite && !conversation && input.conversationId && response.success) {
        try {
          conversations = await getConversation();
          conversation = await timed('conversation.load', () => conversations.store.load({ id: input.conversationId, actor, networkKey }));
        } catch { /* The explicit tool result remains authoritative. */ }
      }

      if (conversation) {
        const saveResult = await timed('conversation.save', () => conversations.store.save(conversation, nextConversationState(response, currentRoute)));
        // limitReached: the short-lived context reached its 20-turn cap. The
        // answer (possibly a committed change) is already in `response`, so it is
        // kept and the limit is reported explicitly; the client continues with a
        // fresh context ID inside the same saved conversation thread.
        response = { ...response, conversation: { id: conversation.id, contextSaved: saveResult.saved, ...(saveResult.limitReached ? { limitReached: true } : {}) } };
      }

      // UI hints: which tool produced the data (for result cards) and
      // registry-derived follow-up chips. Neither executes anything.
      const suggestions = suggestionsFor(response, currentRoute, { tools: Boolean(getExecutor), knowledge: Boolean(getKnowledge) });
      response = {
        ...response,
        ...(currentRoute.tool && response.code === 'TOOL_RESULT' ? { tool: currentRoute.tool } : {}),
        ...(suggestions.length ? { suggestions } : {}),
      };
    } catch (error) {
      if (!(error instanceof AssistantGatewayError)) throw error;
      response = routingResponse(currentRoute, {
        httpStatus: error.status,
        outcome: error.status === 401 ? 'AUTH_REQUIRED' : 'ERROR',
        code: error.code,
        message: error.message,
        ...(error.status === 401 ? { actions: [{ type: 'navigate', href: '/auth', label: 'Sign in' }] } : {}),
      });
    }
    return persistToThread(context, original, response);
  };

  /**
   * Saved conversation history (signed-in users, opt-in by threadId).
   * Both sides of the exchange are appended. Failures never affect the answer;
   * the client is told whether the turn was saved.
   */
  async function persistToThread({ actor, signal }, original, response) {
    if (!getThreads || actor?.kind !== 'user' || !original.threadId) return response;
    if (signal?.aborted || !persistable(response)) return response;
    // B6: never store a message that carries a credential or personal e-mail (it was refused, but the text is still secret).
    if (response.code === 'REMOVE_PRIVATE_INPUT' || containsPrivateInput(original.message)) return response;
    try {
      const threads = await getThreads();
      const saved = await timed('history.persist', () => threads.append({
        userId: actor.userId, threadId: original.threadId,
        messages: [
          { role: 'user', content: original.execution?.confirmationToken ? 'Confirm the displayed change' : original.message },
          { role: 'assistant', content: response.message, meta: messageMeta(response) },
        ],
      }));
      return saved ? { ...response, thread: { id: saved.id, title: saved.title, expiresAt: saved.expiresAt, saved: true, ...(saved.assistantMessageId ? { messageId: saved.assistantMessageId } : {}) } } : response;
    } catch (error) {
      return { ...response, thread: { id: original.threadId, saved: false, ...(error?.code === 'THREAD_NOT_FOUND' ? { reason: 'NOT_FOUND' } : {}) } };
    }
  }
}

// Server faults, rate limits and cancellations are not conversation content.
function persistable(response) {
  const status = response.httpStatus ?? 200;
  return typeof response.message === 'string' && response.message.trim() !== ''
    && status < 500 && status !== 429 && !['CLIENT_DISCONNECTED', 'REQUEST_TIMEOUT'].includes(response.code);
}
