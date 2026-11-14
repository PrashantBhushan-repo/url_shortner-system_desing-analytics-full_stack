import express from 'express';
import { authMiddleware } from '../middlewares/auth.middleware.js';
import { createLimiter } from '../middlewares/rateLimit.middleware.js';
import { changeInstallMethod, checkSite, connectSite, downloadWordpressPlugin, getSites, removeSite } from '../controllers/sites.controller.js';

const router = express.Router();
const limiter = createLimiter({ prefix: 'site-connection', windowMs: 60000, max: 20 });
router.use(authMiddleware);
router.get('/', getSites);
router.post('/', limiter, connectSite);
router.post('/:id/verify', limiter, checkSite);
router.patch('/:id', limiter, changeInstallMethod);
router.get('/:id/wordpress-plugin', downloadWordpressPlugin);
router.delete('/:id', removeSite);
export default router;
