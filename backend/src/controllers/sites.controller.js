import { config } from '../config/config.js';
import { AppError } from '../utils/AppError.js';
import { createSite, deleteSite, listSites, ownedSite, setInstallMethod, siteResponse, verifySite } from '../services/trackingSite.service.js';
import { wordpressPlugin } from '../tracking/wordpressPlugin.js';

const base = () => config.baseUrl.replace(/\/$/, '');
const send = (res, status, site) => res.status(status).json({ success: true, data: siteResponse(site, base()) });

export const connectSite = async (req, res, next) => {
  try { send(res, 201, await createSite(req.user.id, req.body?.domain, req.body?.installMethod)); } catch (error) { next(error); }
};
export const getSites = async (req, res, next) => {
  try { res.json({ success: true, data: (await listSites(req.user.id)).map(site => siteResponse(site, base())) }); } catch (error) { next(error); }
};
export const checkSite = async (req, res, next) => {
  try { send(res, 200, await verifySite(req.user.id, req.params.id)); } catch (error) { next(error); }
};
export const changeInstallMethod = async (req, res, next) => {
  try { send(res, 200, await setInstallMethod(req.user.id, req.params.id, req.body?.installMethod)); } catch (error) { next(error); }
};
export const removeSite = async (req, res, next) => {
  try { await deleteSite(req.user.id, req.params.id); res.json({ success: true }); } catch (error) { next(error); }
};
export const downloadWordpressPlugin = async (req, res, next) => {
  try {
    const site = await ownedSite(req.user.id, req.params.id);
    if (!site.verified) throw new AppError('Verify the website before installing the plugin', 409);
    res.type('application/x-httpd-php').set('Content-Disposition', 'attachment; filename="pburls-analytics.php"').set('Cache-Control', 'no-store')
      .send(wordpressPlugin({ scriptUrl: `${base()}/api/tracking/script.js`, siteKey: site.site_key }));
  } catch (error) { next(error); }
};
