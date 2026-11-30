import express from "express";
import {
  handleSseConnection,
  handlePostMessage,
  getMcpServerInfo,
} from "../mcp/transports/sse.transport.js";
import { createLimiter } from "../middlewares/rateLimit.middleware.js";

const router = express.Router();

// A9 (docs/assistant/IMPROVEMENT_PLAN.md): the MCP endpoints had no rate limits. Connecting authenticates an API key
// (a database lookup) and opens a long-lived stream; messages run tools against the database. Redis-backed when
// available (shared across instances), per client IP like the other API limiters.
const mcpConnectLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: Number(process.env.MCP_CONNECTS_PER_MINUTE || 10),
  prefix: "mcp_connect",
  message: "Too many MCP connection attempts. Please wait a minute and try again.",
});
const mcpMessageLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: Number(process.env.MCP_MESSAGES_PER_MINUTE || 120),
  prefix: "mcp_messages",
  message: "Too many MCP requests. Please slow down and retry in a minute.",
});

/**
 * @route   GET /api/v1/mcp/info
 * @desc    Get MCP Server manifest and tool capabilities
 * @access  Public
 */
router.get("/info", getMcpServerInfo);

/**
 * @route   GET /api/v1/mcp/sse
 * @desc    Establish Server-Sent Events (SSE) stream for MCP clients
 * @access  Protected (API Key required)
 */
router.get("/sse", mcpConnectLimiter, handleSseConnection);

/**
 * @route   POST /api/v1/mcp/messages
 * @desc    Post JSON-RPC messages to an established MCP session
 * @access  Protected (Session-based)
 */
router.post("/messages", mcpMessageLimiter, handlePostMessage);

export default router;
