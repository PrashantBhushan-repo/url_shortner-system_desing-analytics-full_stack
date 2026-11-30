import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createMcpServer } from "../createMcpServer.js";
import { authenticateApiKey } from "../auth/mcpAuth.js";

// In-memory store for active SSE client sessions
const activeSessions = new Map();

// ── Session limits (docs/assistant/IMPROVEMENT_PLAN.md, A9) ───────────────────
// Before: no cap, so one API key could open sessions until the process ran out of memory, and a session lived
// 24 h even when unused. Now: per-user and total caps, and idle sessions are closed.
const intEnv = (name, fallback, min, max) => {
  const value = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
};
const MAX_SESSIONS_PER_USER = intEnv("MCP_MAX_SESSIONS_PER_USER", 5, 1, 100);
const MAX_SESSIONS_TOTAL = intEnv("MCP_MAX_SESSIONS_TOTAL", 500, 1, 100000);
const IDLE_MS = intEnv("MCP_SESSION_IDLE_MINUTES", 30, 1, 1440) * 60 * 1000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const closeSession = (sessionId, session) => {
  try { session.transport.close(); } catch (_) {}
  activeSessions.delete(sessionId);
};

/** Close sessions idle for longer than IDLE_MS or older than 24 h. Exported for tests. */
export const sweepMcpSessions = (now = Date.now()) => {
  for (const [sessionId, session] of activeSessions.entries()) {
    if (now - session.lastSeenAt > IDLE_MS || now - session.createdAt.getTime() > MAX_AGE_MS) closeSession(sessionId, session);
  }
};
setInterval(() => sweepMcpSessions(), 5 * 60 * 1000).unref?.();

/** Session counts for tests and diagnostics (no ids, no user data). */
export const mcpSessionStats = () => ({ total: activeSessions.size, limits: { perUser: MAX_SESSIONS_PER_USER, total: MAX_SESSIONS_TOTAL, idleMs: IDLE_MS } });

/**
 * Handle incoming SSE connection request (GET /api/v1/mcp/sse)
 */
export const handleSseConnection = async (req, res, next) => {
  try {
    // A9 (owner decision 2026-11-30): headers only. A key in the URL ends up in proxy, load-balancer and browser logs.
    if (req.query.apiKey) {
      return res.status(400).json({
        success: false,
        error: "API keys in the URL are no longer accepted. Send the key in the x-api-key header (or Authorization: Bearer). Consider rotating any key that was sent in a URL.",
      });
    }
    const rawKey =
      req.headers["x-api-key"] ||
      (req.headers.authorization?.startsWith("Bearer ")
        ? req.headers.authorization.slice(7)
        : null);

    if (!rawKey) {
      return res.status(401).json({
        success: false,
        error: "Missing API Key. Send it in the x-api-key header or as Authorization: Bearer snap_...",
      });
    }

    const { user } = await authenticateApiKey(rawKey);

    // A9: bounded sessions, checked after authentication so unauthenticated callers learn nothing.
    let userSessions = 0;
    for (const session of activeSessions.values()) if (String(session.user?.id) === String(user.id)) userSessions++;
    if (userSessions >= MAX_SESSIONS_PER_USER) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ success: false, error: `Too many open MCP sessions for this account (limit ${MAX_SESSIONS_PER_USER}). Close an existing client and retry.` });
    }
    if (activeSessions.size >= MAX_SESSIONS_TOTAL) {
      res.setHeader("Retry-After", "60");
      return res.status(503).json({ success: false, error: "The MCP gateway is at capacity. Please retry shortly." });
    }

    // Create a new MCP Gateway instance bound to this user context
    const mcpServer = await createMcpServer(user, "sse");

    // Instantiate SSE transport pointing incoming POSTs to /api/v1/mcp/messages
    const transport = new SSEServerTransport("/api/v1/mcp/messages", res);

    const sessionId = transport.sessionId;
    activeSessions.set(sessionId, {
      transport,
      mcpServer,
      user,
      createdAt: new Date(),
      lastSeenAt: Date.now(),
    });

    transport.onclose = () => {
      activeSessions.delete(sessionId);
    };

    req.on("close", () => {
      activeSessions.delete(sessionId);
    });

    // Connect transport to the server (starts the stream & sends endpoint event)
    await mcpServer.connect(transport);
  } catch (err) {
    if (!res.headersSent) {
      // A9: only deliberate client errors (auth, plan) carry their message; server faults are generic.
      const status = err.statusCode || 500;
      res.status(status).json({
        success: false,
        error: status < 500 ? err.message : "The MCP gateway could not open a session. Please retry.",
      });
    }
  }
};

/**
 * Handle incoming JSON-RPC POST messages from client (POST /api/v1/mcp/messages)
 */
export const handlePostMessage = async (req, res, next) => {
  try {
    const sessionId = req.query.sessionId || req.headers["x-session-id"];

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        error: "Missing sessionId parameter in query string (?sessionId=...)",
      });
    }

    const session = activeSessions.get(sessionId);
    if (!session) {
      return res.status(404).json({
        success: false,
        error: `Active MCP session '${sessionId}' not found or has expired. Please reconnect.`,
      });
    }

    session.lastSeenAt = Date.now();
    // Pass parsed body directly to prevent stream re-reading issues
    await session.transport.handlePostMessage(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: "The MCP message could not be processed. Please retry.",
      });
    }
  }
};

/**
 * Discover MCP server capabilities & specs (GET /api/v1/mcp/info)
 */
export const getMcpServerInfo = (req, res) => {
  res.status(200).json({
    name: "PBUrls-AI-Gateway",
    version: "2.0.0",
    protocol: "mcp-2024-11-05",
    description: "Enterprise Model Context Protocol (MCP) AI Gateway & Assistant for PBUrls URL Shortener, Telemetry & Knowledge Engine.",
    endpoints: {
      sse: "/api/v1/mcp/sse",
      messages: "/api/v1/mcp/messages",
      info: "/api/v1/mcp/info",
    },
    tools: [
      { name: "search_knowledge_base", description: "Search the reviewed PBUrls help documentation (same source as the website assistant) and live public plan prices", category: "Knowledge (RAG)" },
      { name: "create_short_link", description: "Shorten a long destination URL with custom alias, expiry, and password", category: "URL Actions" },
      { name: "get_url_details", description: "Fetch URL metadata, target destination, and health status", category: "URL Actions" },
      { name: "get_link_analytics", description: "Detailed click telemetry: total/unique/bot clicks, geo, devices, referrers", category: "Analytics" },
      { name: "list_links", description: "List short links created by the user with search & pagination", category: "URL Actions" },
      { name: "generate_qr_code", description: "Generate dynamic QR code for short link with scan tracking", category: "QR Codes" },
      { name: "update_link_status", description: "Update target URL, custom alias, or expiration", category: "URL Actions" },
      { name: "deactivate_link", description: "Deactivate (soft-delete) a short link", category: "URL Actions" },
      { name: "check_link_health", description: "Check target destination uptime and alive status", category: "URL Actions" },
      { name: "get_top_performing_links", description: "Rank top links in account by click volume", category: "Analytics" },
      { name: "export_link_csv_data", description: "Stream raw individual click telemetry in CSV format", category: "Analytics" },
      { name: "audit_campaign_performance", description: "High-level workflow: Multi-metric traffic analysis, bot detection, and AI recommendations", category: "Workflows" },
      { name: "audit_link_hygiene", description: "High-level workflow: Scan workspace for failing URLs and upcoming expirations", category: "Workflows" },
    ],
    resources: [
      { uriTemplate: "pburls://knowledge/docs/{docId}", description: "Direct access to PBUrls architectural documentation and guides" },
      { uriTemplate: "pburls://links/{shortCode}", description: "Link metadata and live configuration" },
      { uriTemplate: "pburls://analytics/{shortCode}", description: "Aggregated 7-day click overview telemetry" },
    ],
    prompts: [
      { name: "campaign-performance-audit", description: "Audit campaign traffic, geographic breakdown, and bot ratio" },
      { name: "link-hygiene-report", description: "Scan account links for dead targets and expiring codes" },
    ],
  });
};
