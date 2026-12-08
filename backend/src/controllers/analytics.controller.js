import { assertUrlAccess } from "../utils/urlAccess.js";
import prisma from "../config/prismaClient.js";
import { AppError } from "../utils/AppError.js";
import {
  getUrlOverview,
  getUrlTimeseries,
  getUrlGeo,
  getUrlDevices,
  getUrlReferrers,
  getUserTopLinks,
  exportClicksToCsv,
  getPlatformGlobalStats,
} from "../services/analytics.service.js";
import { getAnalyticsRetentionCutoff } from "../services/planLimitService.js";
import { traceAnalytics } from "../telemetry/businessSpans.js";
import { getLocationReport, locationQuery } from '../services/locationAnalytics.service.js';
import pool from '../config/db.js';
import { destinationOrigin, engagementReport } from '../services/engagement.service.js';
import { invalidateCache } from '../services/cache.service.js';
import { cachedAnalytics } from '../services/analyticsCache.js';
import { config } from '../config/config.js';
import { basicSummary, linkTrackingState, siteResponse } from '../services/trackingSite.service.js';

// Helper to verify that the URL belongs to the authenticated user (or user is ADMIN). Also returns the stored click
// count, which versions the analytics cache (services/analyticsCache.js).
const checkOwnership = (urlId, user) => assertUrlAccess(urlId, user, id => prisma.url.findUnique({ where: { id }, select: { id: true, user_id: true, clicks_count: true } }));

const sendData = (res, json) => res.status(200).type("application/json").send(json === undefined ? '{"success":true}' : `{"success":true,"data":${json}}`);

// Per-link analytics answers, cached for a short time (C21). Access is checked on every request, before the cache.
const cachedLinkAnalytics = (operation, load) => async (req, res, next) => {
  try {
    const { urlId } = req.params;
    const { range } = req.query; // '24h', '7d', '30d'
    const { json, hit } = await traceAnalytics({ operation, urlId }, async () => {
      const url = await checkOwnership(urlId, req.user);
      const cutoff = await getAnalyticsRetentionCutoff(req.user.id);
      return cachedAnalytics({ operation, urlId: String(url.id), clicks: url.clicks_count, range, cutoff }, () => load(urlId, range, cutoff));
    });
    res.setHeader("X-Analytics-Cache", hit ? "hit" : "miss");
    sendData(res, json);
  } catch (error) {
    next(error);
  }
};

export const fetchEngagement = async (req, res, next) => {
  try {
    await checkOwnership(req.params.urlId, req.user);
    const cutoff = await getAnalyticsRetentionCutoff(req.user.id);
    const base = config.baseUrl.replace(/\/$/, '');
    const [state, basic, data] = await Promise.all([linkTrackingState(req.params.urlId), basicSummary(req.params.urlId, req.query.range, cutoff), engagementReport(req.params.urlId, req.query.range, cutoff)]);
    const mode = state.link.tracking_disabled ? 'off' : state.link.engagement_enabled ? 'advanced' : 'basic';
    res.json({ success: true, data: { ...data, enabled: state.link.engagement_enabled, mode, scriptUrl: `${base}/api/tracking/script.js`, basic,
      tracking: { status: state.status, reason: state.reason, domain: state.domain, site: state.site ? siteResponse(state.site, base) : null } } });
  } catch (error) { next(error); }
};
export const configureEngagement = async (req, res, next) => {
  try {
    await checkOwnership(req.params.urlId, req.user);
    // mode: basic (default analytics only), advanced (adds destination measurement), off (no tracking at all).
    const mode = req.body.mode ?? (typeof req.body.enabled === 'boolean' ? (req.body.enabled ? 'advanced' : 'basic') : undefined);
    if (!['basic', 'advanced', 'off'].includes(mode)) throw new AppError('Choose basic, advanced or off tracking', 400);
    const row = (await pool.query('SELECT long_url,short_code FROM "Url" WHERE id=$1', [req.params.urlId])).rows[0];
    if (mode === 'advanced') destinationOrigin(row.long_url);
    await pool.query('UPDATE "Url" SET engagement_enabled=$1, tracking_disabled=$2 WHERE id=$3', [mode === 'advanced', mode === 'off', req.params.urlId]);
    await invalidateCache(row.short_code);
    res.json({ success: true, data: { mode, enabled: mode === 'advanced' } });
  } catch (error) { next(error); }
};

export const fetchLocations = async (req, res, next) => {
  try {
    const detail = req.path.endsWith('/detail');
    const options = locationQuery(req.query, detail);
    await checkOwnership(req.params.urlId, req.user);
    const cutoff = await getAnalyticsRetentionCutoff(req.user.id);
    const data = await getLocationReport(req.params.urlId, req.query.range, cutoff, options, detail);
    res.json({ success: true, data });
  } catch (error) { next(error); }
};

export const fetchOverview = cachedLinkAnalytics("overview", getUrlOverview);
export const fetchTimeseries = cachedLinkAnalytics("timeseries", getUrlTimeseries);
export const fetchGeo = cachedLinkAnalytics("geo", getUrlGeo);
export const fetchDevices = cachedLinkAnalytics("devices", getUrlDevices);
export const fetchReferrers = cachedLinkAnalytics("referrers", getUrlReferrers);

export const fetchAccountTopLinks = async (req, res, next) => {
  try {
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 5;
    const data = await traceAnalytics({ operation: "top_links" }, async () => getUserTopLinks(req.user.id, limit));
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const exportClicks = async (req, res, next) => {
  try {
    const { urlId } = req.params;
    const { range } = req.query;
    const csvData = await traceAnalytics({ operation: "export", urlId }, async () => {
      await checkOwnership(urlId, req.user);
      const cutoff = await getAnalyticsRetentionCutoff(req.user.id);
      return exportClicksToCsv(urlId, range, cutoff);
    });
    
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename=clicks-export-${urlId}.csv`);
    res.status(200).send(csvData);
  } catch (error) {
    next(error);
  }
};

export const fetchPlatformStats = async (req, res, next) => {
  try {
    // Only admins allowed (double checked)
    if (req.user.role !== "ADMIN") {
      throw new AppError("Admin resource. Access denied.", 403);
    }

    const data = await traceAnalytics({ operation: "platform_stats" }, async () => getPlatformGlobalStats());
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
