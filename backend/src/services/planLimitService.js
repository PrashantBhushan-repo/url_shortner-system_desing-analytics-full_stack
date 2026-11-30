import prisma from "../config/prismaClient.js";
import { getRedisClient, isRedisReady } from "../config/redisClient.js";
import { PlanLimitError } from "../utils/AppError.js";
import { isDomainReady } from './customDomain.service.js';
import { requestScope } from '../utils/requestScope.js';

const REDIS_PREFIX = "plan:";
const CACHE_TTL = 300; // 5 minutes in seconds

/**
 * Fetch active subscription with joined Plan & PlanLimit.
 * Entitlements are read from PostgreSQL so a failed Redis invalidation cannot
 * preserve access after a refund, expiry, or administrative plan change.
 */
export const getActiveSubscription = async (userId, options = {}) => {
  // Within one HTTP request, the first read is reused (C16, src/utils/requestScope.js). Reads inside a database
  // transaction (a different db client) are never shared. Nothing is reused across requests, so the rule above holds.
  const memo = (options.db ?? prisma) === prisma ? requestScope.getStore()?.subscriptions : null;
  if (memo?.has(userId)) return memo.get(userId);
  const pending = loadActiveSubscription(userId, options);
  if (memo) { memo.set(userId, pending); pending.catch(() => memo.delete(userId)); }
  return pending;
};

const loadActiveSubscription = async (userId, { db = prisma, cache = true } = {}) => {
  const cacheKey = `${REDIS_PREFIX}${userId}`;
  const redis = getRedisClient();

  // Administrators have managed access; retired demo identities receive no bypass.
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, role: true }
  });

  if (user?.role === "ADMIN") {
    const businessPlan = await db.plan.findFirst({
      where: { key: "business", is_active: true },
      include: { limit: true }
    });
    if (businessPlan) {
      const simulatedSub = {
        id: "bypass-sub-id",
        billing_cycle: "YEARLY",
        status: "ACTIVE",
        started_at: new Date(),
        current_period_end: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        plan: {
          key: businessPlan.key,
          name: businessPlan.name,
          description: businessPlan.description,
          currency: businessPlan.currency,
          priceMonthly: businessPlan.price_monthly,
          limit: businessPlan.limit
        }
      };

      if (cache && db === prisma && isRedisReady()) {
        try {
          await redis.set(cacheKey, JSON.stringify(simulatedSub), "EX", CACHE_TTL);
        } catch (err) {
          console.error("Redis error caching simulated subscription:", err.message);
        }
      }
      return simulatedSub;
    }
  }

  // Fetch from database
  const subscription = await db.subscription.findFirst({
    where: {
      user_id: userId,
      status: "ACTIVE",
      OR: [{ current_period_end: null }, { current_period_end: { gt: new Date() } }],
    },
    include: {
      plan: {
        include: {
          limit: true,
        },
      },
    },
    orderBy: {
      started_at: "desc",
    },
  });

  if (subscription && cache && db === prisma && isRedisReady()) {
    try {
      await redis.set(cacheKey, JSON.stringify(subscription), "EX", CACHE_TTL);
    } catch (err) {
      console.error("Redis error setting subscription:", err.message);
    }
  }

  if (subscription) return subscription;
  // Expired paid access falls back to Free. Existing links and payments are preserved.
  const free = await db.plan.findUnique({ where: { key: "free" }, include: { limit: true } });
  return free ? { id: "free-fallback", user_id: userId, plan_id: free.id, plan: free, billing_cycle: "MONTHLY", status: "ACTIVE", current_period_end: null, cancel_at_period_end: false } : null;
};

/**
 * Invalidates the Redis cache for a user's subscription
 */
export const invalidateSubscriptionCache = async (userId) => {
  if (isRedisReady()) {
    const redis = getRedisClient();
    try {
      await redis.del(`${REDIS_PREFIX}${userId}`);
    } catch (err) {
      console.error("Redis error invalidating subscription:", err.message);
    }
  }
};

/**
 * Boolean check against a PlanLimit field
 */
export const hasFeature = async (userId, featureKey, options = {}) => {
  const sub = await getActiveSubscription(userId, options);
  if (!sub || !sub.plan || !sub.plan.limit) {
    return false;
  }
  return Boolean(sub.plan.limit[featureKey]);
};

/**
 * Verify URL count limit for the user
 */
export const checkUrlLimit = async (userId, { db = prisma, cache = true } = {}) => {
  const sub = await getActiveSubscription(userId, { db, cache });
  if (!sub || !sub.plan || !sub.plan.limit) {
    throw new PlanLimitError("max_urls", "No active subscription found.");
  }

  const maxUrls = sub.plan.limit.max_urls;
  if (maxUrls === null) {
    return; // Unlimited
  }

  const activeCount = await db.url.count({
    where: {
      user_id: userId,
      is_active: true,
    },
  });

  if (activeCount >= maxUrls) {
    throw new PlanLimitError("max_urls", `You have reached the maximum URL count limit of ${maxUrls} URLs on your "${sub.plan.name}" plan. Please upgrade to create more short URLs.`);
  }
};

/**
 * Get date cutoff for retention clamping
 */
export const getAnalyticsRetentionCutoff = async (userId) => {
  const sub = await getActiveSubscription(userId);
  if (!sub || !sub.plan || !sub.plan.limit) {
    return new Date(); // Safeguard: restrict entirely
  }

  const retentionDays = sub.plan.limit.analytics_retention_days;
  if (retentionDays === null) {
    return null; // Unlimited
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  return cutoff;
};

/**
 * Get API dynamic rate limit per minute
 */
export const getApiRateLimit = async (userId) => {
  const sub = await getActiveSubscription(userId);
  if (!sub || !sub.plan || !sub.plan.limit) {
    return 10; // Low default for safety
  }
  return sub.plan.limit.api_rate_limit_per_min || 10;
};

/**
 * Validate URL parameters against the plan's limits
 */
export const validateUrlGating = async (userId, { customAlias, expiresAt, password, customDomainId }, { db = prisma } = {}) => {
  // 1. Custom Alias
  if (customAlias) {
    const allowed = await hasFeature(userId, "custom_alias_allowed", { db });
    if (!allowed) {
      throw new PlanLimitError("custom_alias_allowed", "Custom aliases are not allowed on your current plan. Please upgrade.");
    }
  }

  // 2. Custom Expiry
  const expiryAllowed = await hasFeature(userId, "custom_expiry_allowed", { db });
  if (!expiryAllowed) {
    if (!expiresAt) {
      // Default to 7 days
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7);
    } else {
      const dateVal = new Date(expiresAt);
      const now = new Date();
      const diffMs = dateVal.getTime() - now.getTime();
      const diffDays = diffMs / (1000 * 60 * 60 * 24);

      // Check if it is close to 7 days or 30 days (with a 60 minute margin of error)
      const is7d = Math.abs(diffDays - 7) < (60 / 1440); // 60 minutes in days
      const is30d = Math.abs(diffDays - 30) < (60 / 1440);

      if (!is7d && !is30d) {
        throw new PlanLimitError("custom_expiry_allowed", "Custom expiration dates are not allowed on your current plan. Please choose 7 days or 30 days.");
      }
    }
  }

  // 3. Password Protected Links
  if (password && typeof password === "string" && password.trim().length > 0) {
    const allowed = await hasFeature(userId, "password_protected_links", { db });
    if (!allowed) {
      throw new PlanLimitError("password_protected_links", "Password-protected links are not allowed on your current plan. Please upgrade.");
    }
  }

  // 4. Custom Domain
  if (customDomainId) {
    const allowed = await hasFeature(userId, "custom_domain_allowed", { db });
    if (!allowed) {
      throw new PlanLimitError("custom_domain_allowed", "Custom domains are not allowed on your current plan. Please upgrade.");
    }

    const domain = await db.customDomain.findUnique({
      where: { id: BigInt(customDomainId) }
    });
    if (!domain || domain.user_id !== userId || !isDomainReady(domain)) {
      throw new PlanLimitError("custom_domain_allowed", "Choose an owned custom domain with verified DNS and active HTTPS.");
    }
  }

  return { expiresAt };
};
