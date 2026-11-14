import QRCode from 'qrcode';
import prisma from '../../config/prismaClient.js';
import { config } from '../../config/config.js';
import { getJwtSecret } from '../../utils/auth.utils.js';
import * as policies from '../../services/planLimitService.js';
import * as analyticsService from '../../services/analytics.service.js';
import { generateShortCode } from '../../utils/generateShortCode.js';
import { createToolExecutor } from './executor.js';
import { createCacheFence } from './cacheFence.js';
import { assistantServerSecret } from '../gateway/serverSecret.js';

export function runtimeToolExecutor(redis) {
  return createToolExecutor({db:prisma,policies,baseUrl:config.baseUrl,creationLimit:config.rateLimit.createUrl,confirmationSecret:assistantServerSecret(process.env,getJwtSecret()),generateCode:generateShortCode,
    cache:createCacheFence(redis),qr:destination=>QRCode.toDataURL(destination,{width:320,margin:2}),
    analytics:{overview:analyticsService.getUrlOverview,timeseries:analyticsService.getUrlTimeseries,geo:analyticsService.getUrlGeo,devices:analyticsService.getUrlDevices,referrers:analyticsService.getUrlReferrers}});
}
