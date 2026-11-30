import pool from "../config/db.js";
import { withCreationQuota } from '../services/linkCreationQuota.js';

/**
 * Create a new URL entry in the database
 * @param {string} longUrl - The original long URL
 * @param {string} shortCode - The short code (generated or custom)
 * @param {boolean} customAlias - Whether this is a custom alias
 * @param {string|null} expiresAt - Optional expiration timestamp
 * @returns {Promise<Object>} - The created URL record
 */
export const createUrl = async (longUrl, shortCode, customAlias = false, expiresAt = null, userId = null, passwordHash = null, customDomainId = null) => {
  const query = `
    INSERT INTO "Url" (long_url, short_code, custom_alias, expires_at, is_active, user_id, password_hash, custom_domain_id)
    VALUES ($1, $2, $3, $4, true, $5, $6, $7)
    RETURNING *
  `;

  const domainId = customDomainId ? BigInt(customDomainId) : null;
  const result = await withCreationQuota(userId, client => client.query(query, [longUrl, shortCode, customAlias, expiresAt, userId, passwordHash, domainId]));
  return result.rows[0];
};

/**
 * Find a URL by its short code
 * @param {string} shortCode - The short code to look up
 * @returns {Promise<Object|null>} - The URL record or null if not found
 */
export const findByShortCode = async (shortCode) => {
  const result = await pool.query(
    `
      SELECT *
      FROM "Url"
      WHERE short_code = $1
    `,
    [shortCode]
  );

  return result.rows[0];
};

export const findByShortCodeForUser = async (shortCode, userId, role) => {
  const result = await pool.query(
    `
      SELECT u.* -- includes the stored clicks_count (C14)
      FROM "Url" u
      WHERE u.short_code = $1 AND ($2 = 'ADMIN' OR u.user_id = $3)
    `,
    [shortCode, role, userId]
  );

  return result.rows[0];
};

export const findById = async (id) => {
  const result = await pool.query(
    `
      SELECT u.* -- includes the stored clicks_count (C14)
      FROM "Url" u
      WHERE u.id = $1
    `,
    [id]
  );

  return result.rows[0];
};

/**
 * Check if a short code already exists (for custom alias validation)
 * @param {string} shortCode - The short code to check
 * @returns {Promise<boolean>} - True if the short code exists
 */
export const shortCodeExists = async (shortCode) => {
  const result = await pool.query(
    `
      SELECT id
      FROM "Url"
      WHERE short_code = $1
      LIMIT 1
    `,
    [shortCode]
  );

  return result.rows.length > 0;
};

/**
 * Update a URL
 * @param {string} shortCode - The short code to update
 * @param {string} longUrl - New long URL
 * @param {string} updatedShortCode - New short code
 * @param {boolean} customAlias - Whether it's custom
 * @param {string|null} expiresAt - Expiration date
 * @returns {Promise<Object|null>} - Updated URL record
 */
export const updateUrl = async (shortCode, longUrl, updatedShortCode, customAlias, expiresAt, userId = null, role = "USER", passwordHash = null, customDomainId = null) => {
  const domainId = customDomainId ? BigInt(customDomainId) : null;
  const result = await pool.query(
    `
      UPDATE "Url"
      SET long_url = $2,
          short_code = $3,
          custom_alias = $4,
          expires_at = $5,
          password_hash = $8,
          custom_domain_id = $9
      WHERE short_code = $1 AND is_active = true AND ($6 = 'ADMIN' OR user_id = $7)
      RETURNING *
    `,
    [shortCode, longUrl, updatedShortCode, customAlias, expiresAt, role, userId, passwordHash, domainId]
  );

  return result.rows[0] || null;
};

/**
 * Deactivate a URL (soft delete)
 * @param {string} shortCode - The short code to deactivate
 * @returns {Promise<boolean>} - True if deactivated
 */
export const deactivateUrl = async (shortCode, userId = null, role = "USER") => {
  const result = await pool.query(
    `
      UPDATE "Url"
      SET is_active = false
      WHERE short_code = $1 AND is_active = true AND ($2 = 'ADMIN' OR user_id = $3)
      RETURNING id
    `,
    [shortCode, role, userId]
  );

  return result.rows.length > 0;
};

// One page of a user's saved (not deactivated) links, plus the dashboard's summary numbers, with search, status
// filter and sort done here instead of in the browser (performance report: Stage 5, finding F19). Same rules as the
// dashboard's old client-side code (frontend/src/services/linkModel.js visibleLinks/linkStatus):
// - saved = is_active not false; Expired = expires_at in the past; Active = the rest
// - search: case-insensitive substring of short code, long URL or short URL (default base or the link's custom domain)
// - sort: newest | oldest | clicks (ties newest first)
// Click counts are the stored "Url".clicks_count, kept by the worker (C14); nothing is counted per request.
const SORTS = {
  newest: "created_at DESC, id DESC",
  oldest: "created_at ASC, id ASC",
  clicks: "clicks_count DESC, created_at DESC, id DESC",
};
export const listUrlsPageForUser = async (userId, { page = 1, pageSize = 10, search = "", status = "All", sort = "newest", baseUrl = "" } = {}) => {
  const like = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : "";
  const result = await pool.query(
    `
      WITH mine AS MATERIALIZED (
        SELECT u.*, cd.domain AS custom_domain_host,
          (u.expires_at IS NOT NULL AND u.expires_at <= now()) AS expired
        FROM "Url" u LEFT JOIN "CustomDomain" cd ON cd.id = u.custom_domain_id
        WHERE u.user_id = $1 AND u.is_active IS NOT FALSE
      ), filtered AS (
        SELECT * FROM mine
        WHERE ($2::text = 'All' OR ($2::text = 'Expired') = expired)
          AND ($3::text = '' OR short_code ILIKE $3 OR long_url ILIKE $3
               OR ($4::text || '/r/' || short_code) ILIKE $3
               OR ('https://' || custom_domain_host || '/r/' || short_code) ILIKE $3)
      )
      SELECT
        (SELECT json_build_object('saved', COUNT(*), 'active', COUNT(*) FILTER (WHERE NOT expired),
                                  'expired', COUNT(*) FILTER (WHERE expired), 'clicks', COALESCE(SUM(clicks_count), 0))
         FROM mine) AS stats,
        (SELECT COUNT(*) FROM filtered)::integer AS total,
        (SELECT COALESCE(json_agg(p), '[]'::json) FROM (
           SELECT * FROM filtered ORDER BY ${SORTS[sort] || SORTS.newest}
           LIMIT $5 OFFSET $6) p) AS rows
    `,
    [userId, status, like, baseUrl, pageSize, (page - 1) * pageSize]
  );
  return result.rows[0];
};

export const listUrlsForUser = async (userId = null, role = "USER") => {
  const result = await pool.query(
    `
      SELECT u.* -- includes the stored clicks_count (C14)
      FROM "Url" u
      WHERE u.user_id = $1
      ORDER BY u.created_at DESC
    `,
    [userId]
  );

  return result.rows;
};
