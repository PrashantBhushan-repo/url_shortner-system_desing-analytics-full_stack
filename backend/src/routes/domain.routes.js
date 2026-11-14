import express from "express";
import { createDomain, verifyDomain, listDomains, deleteDomain } from "../controllers/domain.controller.js";
import { authMiddleware, requireOwnership } from "../middlewares/auth.middleware.js";
import { requireFeature } from "../middlewares/planLimit.middleware.js";
import prisma from "../config/prismaClient.js";
import { createLimiter } from '../middlewares/rateLimit.middleware.js';
import { parseUrlId } from '../utils/urlAccess.js';

const router = express.Router();

// Custom domain endpoints require authentication and plan level custom domain access
router.use(authMiddleware);
router.use(requireFeature("custom_domain_allowed"));
router.param('id', (req, res, next, value) => { try { parseUrlId(value); next(); } catch (error) { next(error); } });
const verifyLimiter = createLimiter({ prefix: 'domain-verification', windowMs: 60000, max: 10 });

router.post("/", verifyLimiter, createDomain);
router.post("/:id/verify", verifyLimiter, requireOwnership("CustomDomain", async (req) => {
  const domain = await prisma.customDomain.findUnique({ where: { id: BigInt(req.params.id) } });
  return domain?.user_id;
}), verifyDomain);
router.get("/", listDomains);
router.delete('/:id', deleteDomain);

export default router;

