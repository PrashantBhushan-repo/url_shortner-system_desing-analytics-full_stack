import {
  createUrl,
  findByShortCode,
  findByShortCodeForUser,
  shortCodeExists,
  updateUrl,
  deactivateUrl,
  listUrlsForUser,
  listUrlsPageForUser,
  findById,
} from "../repositories/url.repository.js";

import { insertWithUniqueCode, isShortCodeConflict } from "../utils/generateShortCode.js";
import { AppError } from "../utils/AppError.js";
import { getCachedUrl, setCachedUrl, invalidateCache } from "./cache.service.js";
import { redirectMemoryCache, recordMemoryLookup } from "./redirectMemoryCache.js";
import { config } from "../config/config.js";
import bcrypt from "bcrypt";
import { validateUrlGating } from "./planLimitService.js";
import QRCode from "qrcode";
import prisma from '../config/prismaClient.js';
import { isDomainReady } from './customDomain.service.js';


const formatUrlResponse = (url, domains = new Map()) => ({
  id: url.id.toString(),
  longUrl: url.long_url,
  shortCode: url.short_code,
  shortUrl: `${domains.get(String(url.custom_domain_id)) || config.baseUrl}/r/${url.short_code}`,
  customAlias: url.custom_alias,
  isActive: url.is_active,
  isAlive: url.is_alive ?? true,
  lastCheckedAt: url.last_checked_at,
  healthCheckFailures: url.health_check_failures ?? 0,
  expiresAt: url.expires_at,
  createdAt: url.created_at,
  clicksCount: url.clicks_count !== undefined ? Number(url.clicks_count) : 0,
  passwordProtected: Boolean(url.password_hash),
  customDomainId: url.custom_domain_id ? url.custom_domain_id.toString() : null,
});

async function formatUrls(urls) {
  const ids = [...new Set(urls.filter(url => url.custom_domain_id).map(url => String(url.custom_domain_id)))];
  const domains = ids.length ? await prisma.customDomain.findMany({ where: { id: { in: ids.map(BigInt) } } }) : [];
  const hosts = new Map(domains.filter(isDomainReady).map(domain => [String(domain.id), `https://${domain.domain}`]));
  return urls.map(url => formatUrlResponse(url, hosts));
}

export const shortenUrl = async (longUrl, customAlias = null, expiresAt = null, user = null, password = null, customDomainId = null) => {
  let validatedExpiresAt = expiresAt;

  if (user && user.id) {
    const gated = await validateUrlGating(user.id, { customAlias, expiresAt, password, customDomainId });
    validatedExpiresAt = gated.expiresAt;
  }

  const passwordHash = password ? await bcrypt.hash(password, 10) : null;

  if (customAlias) {
    const exists = await shortCodeExists(customAlias);
    if (exists) {
      throw new AppError("Custom alias already taken", 409);
    }

    try {
      const url = await createUrl(longUrl, customAlias, true, validatedExpiresAt, user?.id ?? null, passwordHash, customDomainId);
      return (await formatUrls([url]))[0];
    } catch (error) { if (isShortCodeConflict(error)) throw new AppError("Custom alias already taken", 409); throw error; }
  }

  const url = await insertWithUniqueCode(shortCode => createUrl(longUrl, shortCode, false, validatedExpiresAt, user?.id ?? null, passwordHash, customDomainId));
  return (await formatUrls([url]))[0];
};

const assertRedirectable = (data) => {
  if (!data.isActive || (data.expiresAt && new Date(data.expiresAt) <= new Date())) throw new AppError("This short URL has expired or is inactive", 410);
};

// The fields a redirect needs; the same object is stored in Redis and in the in-memory cache.
const redirectFields = (data) => ({
  id: data.id, longUrl: data.longUrl, passwordHash: data.passwordHash ?? null, customDomainId: data.customDomainId,
  trackingEnabled: data.trackingEnabled, trackingDisabled: data.trackingDisabled === true,
  isActive: data.isActive, expiresAt: data.expiresAt,
});

// REDIRECT_REDIS_CACHE=false: redirects skip the Redis link cache and read PostgreSQL every time. Only for measuring
// what each cache layer is worth (report Stage 9). The memory cache stays empty then too, because it stores only
// values Redis confirmed. The click queue and every other Redis use are unaffected.
const redisLinkCacheOn = () => process.env.REDIRECT_REDIS_CACHE !== "false";

export const getOriginalUrl = async (shortCode) => {
  // 1. This process's memory (C19): no network at all for popular links.
  const lookupStarted = redirectMemoryCache.lookupStarted();
  if (redirectMemoryCache.enabled) {
    const hot = redirectMemoryCache.get(shortCode);
    recordMemoryLookup(Boolean(hot));
    if (hot) {
      assertRedirectable(hot);
      return { ...hot, isCacheHit: true };
    }
  }

  // 2. Redis.
  const redisOn = redisLinkCacheOn();
  const cachedUrl = redisOn ? await getCachedUrl(shortCode) : null;
  if (cachedUrl?.longUrl && cachedUrl.isActive !== undefined && cachedUrl.expiresAt !== undefined && cachedUrl.customDomainId !== undefined && cachedUrl.trackingEnabled !== undefined) {
    assertRedirectable(cachedUrl);
    redirectMemoryCache.remember(shortCode, redirectFields(cachedUrl), lookupStarted);
    return { ...cachedUrl, isCacheHit: true };
  }

  // 3. PostgreSQL.

  const url = await findByShortCode(shortCode);

  if (!url) {
    throw new AppError("URL not found", 404);
  }

  if (url.is_active === false) {
    throw new AppError("This short URL is no longer active", 410);
  }

  if (url.expires_at && new Date(url.expires_at) <= new Date()) {
    throw new AppError("This short URL has expired", 410);
  }

  const urlData = {
    id: url.id.toString(),
    longUrl: url.long_url,
    passwordHash: url.password_hash,
    customDomainId: url.custom_domain_id ? String(url.custom_domain_id) : null,
    trackingEnabled: url.engagement_enabled === true,
    trackingDisabled: url.tracking_disabled === true,
    isActive: url.is_active !== false,
    expiresAt: url.expires_at ?? null,
    isCacheHit: false,
  };

  const stored = redisOn && await setCachedUrl(shortCode, urlData, undefined, cachedUrl?.cacheGeneration || '0');
  // Kept in memory only when Redis accepted the value: a refused fill means the link changed meanwhile.
  if (stored) redirectMemoryCache.remember(shortCode, redirectFields(urlData), lookupStarted);

  return urlData;
};

export const getUrlStats = async (shortCode, user = null) => {
  const url = await findByShortCodeForUser(shortCode, user?.id ?? null, user?.role ?? "USER");

  if (!url) {
    throw new AppError("URL not found", 404);
  }

  return (await formatUrls([url]))[0];
};

export const getUrlHealthStatus = async (id) => {
  const url = await findById(id);

  if (!url) {
    throw new AppError("URL not found", 404);
  }

  return {
    shortCode: url.short_code,
    isAlive: url.is_alive ?? true,
    lastCheckedAt: url.last_checked_at,
    healthCheckFailures: url.health_check_failures ?? 0,
  };
};

export const updateShortUrl = async (shortCode, updates, user = null) => {
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    throw new AppError("Invalid update payload", 400);
  }

  const normalizedUpdates = Object.fromEntries(
    Object.entries(updates).filter(([, value]) => value !== undefined)
  );

  if (Object.keys(normalizedUpdates).length === 0) {
    throw new AppError("At least one field is required", 400);
  }

  const existingUrl = await findByShortCodeForUser(shortCode, user?.id ?? null, user?.role ?? "USER");

  if (!existingUrl) {
    throw new AppError("URL not found", 404);
  }

  if (existingUrl.is_active === false) {
    throw new AppError("This short URL is no longer active", 410);
  }

  let nextLongUrl = existingUrl.long_url;
  let nextShortCode = existingUrl.short_code;
  let nextCustomAlias = existingUrl.custom_alias;
  let nextExpiresAt = existingUrl.expires_at;
  let nextPasswordHash = existingUrl.password_hash;
  let nextCustomDomainId = existingUrl.custom_domain_id ? existingUrl.custom_domain_id.toString() : null;

  if (Object.prototype.hasOwnProperty.call(normalizedUpdates, "longUrl")) {
    nextLongUrl = normalizedUpdates.longUrl;
  }

  if (Object.prototype.hasOwnProperty.call(normalizedUpdates, "customAlias")) {
    const alias = normalizedUpdates.customAlias?.trim();

    if (!alias) {
      throw new AppError("Custom alias must be at least 3 characters", 400);
    }

    if (alias !== existingUrl.short_code) {
      const exists = await shortCodeExists(alias);
      if (exists) {
        throw new AppError("Custom alias already taken", 409);
      }
    }

    nextShortCode = alias;
    nextCustomAlias = true;
  }

  if (Object.prototype.hasOwnProperty.call(normalizedUpdates, "expiresAt")) {
    nextExpiresAt = normalizedUpdates.expiresAt ?? null;
  }

  let passwordToValidate = undefined;
  if (Object.prototype.hasOwnProperty.call(normalizedUpdates, "password")) {
    const password = normalizedUpdates.password;
    if (password && typeof password === "string" && password.trim().length > 0) {
      nextPasswordHash = await bcrypt.hash(password, 10);
      passwordToValidate = password;
    } else {
      nextPasswordHash = null;
    }
  }

  let customDomainIdToValidate = undefined;
  if (Object.prototype.hasOwnProperty.call(normalizedUpdates, "customDomainId")) {
    nextCustomDomainId = normalizedUpdates.customDomainId ?? null;
    customDomainIdToValidate = nextCustomDomainId;
  }

  if (user && user.id) {
    const gated = await validateUrlGating(user.id, {
      customAlias: Object.hasOwn(normalizedUpdates, "customAlias") && nextShortCode !== existingUrl.short_code ? nextShortCode : null,
      expiresAt: Object.hasOwn(normalizedUpdates, "expiresAt") ? nextExpiresAt : undefined,
      password: passwordToValidate,
      customDomainId: customDomainIdToValidate,
    });
    if (Object.hasOwn(normalizedUpdates, "expiresAt")) nextExpiresAt = gated.expiresAt;
  }

  let updatedUrl;
  try { updatedUrl = await updateUrl(
    shortCode,
    nextLongUrl,
    nextShortCode,
    nextCustomAlias,
    nextExpiresAt,
    user?.id ?? null,
    user?.role ?? "USER",
    nextPasswordHash,
    nextCustomDomainId
  ); } catch (error) { if (isShortCodeConflict(error)) throw new AppError("Custom alias already taken", 409); throw error; }

  if (!updatedUrl) {
    throw new AppError("URL not found or is no longer active", 404);
  }

  await invalidateCache(shortCode);

  return (await formatUrls([updatedUrl]))[0];
};

export const deactivateShortUrl = async (shortCode, user = null) => {
  const deactivated = await deactivateUrl(shortCode, user?.id ?? null, user?.role ?? "USER");

  if (!deactivated) {
    throw new AppError("URL not found or already inactive", 404);
  }

  await invalidateCache(shortCode);

  return { success: true, message: "URL deactivated successfully" };
};

export const listUserUrls = async (user = null) => {
  const urls = await listUrlsForUser(user?.id ?? null, user?.role ?? "USER");
  return formatUrls(urls);
};

// One page of the user's saved links + dashboard summary (F19). Inputs are clamped; an out-of-range page returns
// the last page. Each link has the same shape as listUserUrls.
export const listUserUrlsPage = async (userId, { page = 1, pageSize = 10, search = "", status = "All", sort = "newest" } = {}) => {
  const size = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 10));
  const options = {
    pageSize: size,
    search: String(search || "").trim().slice(0, 200).toLowerCase(),
    status: ["All", "Active", "Expired"].includes(status) ? status : "All",
    sort: ["newest", "oldest", "clicks"].includes(sort) ? sort : "newest",
    baseUrl: config.baseUrl,
  };
  let current = Math.max(1, Number.parseInt(page, 10) || 1);
  let result = await listUrlsPageForUser(userId, { ...options, page: current });
  const totalPages = Math.max(1, Math.ceil(result.total / size));
  if (current > totalPages) { current = totalPages; result = await listUrlsPageForUser(userId, { ...options, page: current }); }
  const stats = result.stats || {};
  return {
    urls: await formatUrls(result.rows || []),
    page: current, pageSize: size, total: result.total, totalPages,
    stats: { saved: Number(stats.saved || 0), active: Number(stats.active || 0), expired: Number(stats.expired || 0), clicks: Number(stats.clicks || 0) },
  };
};

export const getUrlById = async (id, user = null) => {
  const url = await findById(id);
  if (!url) {
    throw new AppError("URL not found", 404);
  }
  if (url.user_id !== user?.id && user?.role !== "ADMIN") {
    throw new AppError("Unauthorized access to this URL", 403);
  }
  return (await formatUrls([url]))[0];
};

export const generateUrlQrCode = async (shortCode, user = null) => {
  const url = await findByShortCodeForUser(shortCode, user?.id ?? null, user?.role ?? "USER");
  if (!url) {
    throw new AppError("URL not found", 404);
  }
  const shortUrl = (await formatUrls([url]))[0].shortUrl;
  return await QRCode.toDataURL(`${shortUrl}?src=qr`);
};
