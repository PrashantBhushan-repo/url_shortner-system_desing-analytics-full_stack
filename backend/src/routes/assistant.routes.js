import { Router } from "express";
import { handleAssistantChat, syncKnowledgeBaseController } from "../controllers/assistant.controller.js";
import { authMiddleware, authorize, optionalAuthMiddleware } from "../middlewares/auth.middleware.js";
import { createLimiter } from "../middlewares/rateLimit.middleware.js";

const router = Router();

// Legacy v1 adapter. The v2 gateway (/api/assistant/v2) has its own Redis
// admission control; this path needs an explicit limiter so it cannot be used
// to bypass assistant rate limits or drain the provider budget.
const legacyChatLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 20,
  prefix: "assistant_legacy_chat",
  message: "Too many assistant requests. Please wait a minute and try again.",
});

router.post("/chat", legacyChatLimiter, optionalAuthMiddleware, handleAssistantChat);
// Re-indexing the knowledge base is an operator action.
router.post("/sync", authMiddleware, authorize("ADMIN"), syncKnowledgeBaseController);

export default router;
