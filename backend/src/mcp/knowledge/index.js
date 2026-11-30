import { z } from "zod";
import { randomUUID } from "node:crypto";
import { dynamicKnowledgeRegistry } from "./dynamicRegistry.js";
import { formatMcpError } from "../server/errors.js";
import { mcpLogger } from "../observability/mcpLogger.js";
import { searchApprovedKnowledge, getApprovedCorpus } from "../../assistant/knowledge/sharedSearch.js";

/**
 * MCP knowledge layer (docs/assistant/IMPROVEMENT_PLAN.md, A4).
 *
 * search_knowledge_base and the knowledge-doc resource read the SAME approved, source-pinned help corpus as the
 * website assistant (backend/src/assistant/knowledge/content), through assistant/knowledge/sharedSearch.js:
 * hybrid pgvector + lexical retrieval when the assistant's generation runtime is on (one embedding call, charged to
 * the user's daily assistant budget), otherwise a keyword ranker over the same sections (no provider call).
 *
 * Removed from MCP: the hand-written mcp/knowledge/docsRegistry.js articles (never reviewed against the code) and the
 * "dynamic-system-metrics" article, which exposed platform-wide totals (all users' links and clicks, domain count)
 * to any API-key holder. Kept: live public plan prices ("dynamic-subscription-plans"), the same data as the pricing page.
 */
const PLAN_DOC_ID = "dynamic-subscription-plans";
const planQuestion = /\b(?:plans?|pric(?:e|es|ing)|subscriptions?|quotas?|limits?|cost|upgrade|tiers?)\b/i;
const livePlanDoc = () => dynamicKnowledgeRegistry.dynamicDocs.find((doc) => doc.id === PLAN_DOC_ID) ?? null;

/** Triggers a manual background sync of the live (database-backed) plan article. */
export const syncKnowledgeBase = async () => {
  await dynamicKnowledgeRegistry.sync();
};

/**
 * Registers the knowledge tool and resource on an MCP server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {import("../server/context.js").UserContext} userContext
 */
export const registerKnowledgeLayer = (server, userContext) => {
  server.tool(
    "search_knowledge_base",
    "Search the official, reviewed PBUrls help documentation (the same source the website assistant answers from) and live public plan prices. Returns cited sections with their help-page link.",
    {
      query: z.string().min(2, "Query must be at least 2 characters").max(500).describe("The question or topic to search for (e.g. 'custom domain setup', 'unique visitors', 'refund policy')"),
      topic: z.string().max(40).optional().describe("Optional topic filter, e.g. analytics, links, domains, billing, security, integrations, settings"),
      limit: z.number().int().min(1).max(5).default(3).optional().describe("Maximum number of documentation sections to return (default 3)"),
    },
    async ({ query, topic, limit = 3 }) => {
      const startTime = performance.now();
      const requestId = userContext.requestId;
      try {
        const actor = { kind: "user", userId: String(userContext.userId) };
        const found = await searchApprovedKnowledge(query, { limit: topic ? 5 : limit, actor, requestId: randomUUID() });
        let results = found.results;
        if (topic) {
          const corpus = await getApprovedCorpus();
          const topicsOf = new Map(corpus.articles.map((article) => [article.id, article.topics ?? []]));
          const filtered = results.filter((r) => topicsOf.get(r.articleId)?.includes(topic.toLowerCase()));
          results = (filtered.length ? filtered : results).slice(0, limit);
        }
        const sections = results.map((r) => ({ articleId: r.articleId, sectionId: r.sectionId, title: r.title, text: r.text, helpPage: r.href, version: r.version }));
        const plans = planQuestion.test(query) ? livePlanDoc() : null;

        mcpLogger.logInvocation({
          requestId, userId: userContext.userId, clientType: userContext.clientType, toolName: "search_knowledge_base",
          riskLevel: "READ", latencyMs: performance.now() - startTime, status: "SUCCESS",
          metadata: { method: found.method, resultsCount: sections.length, livePlans: Boolean(plans) },
        });

        const payload = sections.length || plans
          ? { success: true, query, found: true, source: "approved-help-corpus", method: found.method, release: found.release ?? null,
              count: sections.length, sections, ...(plans ? { livePlans: { title: plans.title, content: plans.content.trim() } } : {}) }
          : { success: true, query, found: false, source: "approved-help-corpus", method: found.method,
              message: `The approved PBUrls documentation does not cover '${query}'. Do not guess; suggest the Help page or support.` };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
      } catch (error) {
        mcpLogger.logInvocation({
          requestId, userId: userContext.userId, clientType: userContext.clientType, toolName: "search_knowledge_base",
          riskLevel: "READ", latencyMs: performance.now() - startTime, status: "ERROR", error: error.message,
        });
        return formatMcpError("search_knowledge_base", error, { query });
      }
    }
  );

  // Resource: read one approved article (all its sections), or the live public plan article.
  server.resource(
    "knowledge-doc",
    "pburls://knowledge/docs/{docId}",
    async (uri, { docId }) => {
      if (docId === PLAN_DOC_ID) {
        const doc = livePlanDoc();
        if (!doc) throw new Error("Live plan information is not available yet.");
        return { contents: [{ uri: uri.href, text: `# ${doc.title}\n\n${doc.content}`, mimeType: "text/markdown" }] };
      }
      const corpus = await getApprovedCorpus();
      const article = corpus.articles.find((a) => a.id === docId && a.audience === "public");
      if (!article) throw new Error(`Documentation article with ID '${docId}' not found.`);
      const body = article.sections.map((section) => `## ${section.id}\n\n${section.text}`).join("\n\n");
      return { contents: [{ uri: uri.href, text: `# ${article.title}\n\n${body}`, mimeType: "text/markdown" }] };
    }
  );
};
