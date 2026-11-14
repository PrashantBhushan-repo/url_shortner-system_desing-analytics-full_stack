import prisma from "../config/prismaClient.js";
import crypto from "crypto";
import { AppError } from "../utils/AppError.js";
import { config } from '../config/config.js';
import { domainName, domainResponse, verifyDnsOwnership, DOMAIN_PROOF } from '../services/customDomain.service.js';
const canonical = new URL(config.baseUrl).hostname;

/**
 * Register a custom domain
 */
export const createDomain = async (req, res, next) => {
  try {
    const domain = domainName(req.body.domain, canonical);
    if (await prisma.customDomain.count({ where: { user_id: req.user.id } }) >= 10) throw new AppError('An account can register up to 10 custom domains', 409);

    const verificationToken = `pburls-verification=${crypto.randomBytes(16).toString("hex")}`;

    const newDomain = await prisma.customDomain.create({
      data: {
        user_id: req.user.id,
        domain,
        verification_token: verificationToken,
        verified: false,
      },
    });

    res.status(201).json({
      success: true,
      data: domainResponse(newDomain, canonical),
    });
  } catch (err) {
    if (err.code === "P2002") {
      next(new AppError("Domain already registered.", 409));
    } else {
      next(err);
    }
  }
};

/**
 * Verify custom domain DNS TXT record
 */
export const verifyDomain = async (req, res, next) => {
  try {
    const { id } = req.params;

    const domain = await prisma.customDomain.findFirst({
      where: {
        id: BigInt(id),
        user_id: req.user.id,
      },
    });

    if (!domain) {
      throw new AppError("Domain registration not found", 404);
    }

    await verifyDnsOwnership(domain.domain, domain.verification_token);

    const verifiedDomain = await prisma.customDomain.update({
      where: { id: BigInt(id) },
      data: { verified: true, verification_method: DOMAIN_PROOF, tls_error: null },
    });

    res.status(200).json({
      success: true,
      message: 'Ownership verified. Configure routing DNS; HTTPS will be provisioned automatically on production.',
      data: domainResponse(verifiedDomain, canonical),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * List custom domains
 */
export const listDomains = async (req, res, next) => {
  try {
    const domains = await prisma.customDomain.findMany({
      where: {
        user_id: req.user.id,
      },
      orderBy: {
        created_at: "desc",
      },
    });

    res.status(200).json({
      success: true,
      gateway: { hostname: canonical, production: config.nodeEnv === 'production' },
      data: domains.map(domain => domainResponse(domain, canonical)),
    });
  } catch (err) {
    next(err);
  }
};

export const deleteDomain = async (req, res, next) => {
  try {
    const domain = await prisma.customDomain.findFirst({ where: { id: BigInt(req.params.id), user_id: req.user.id } });
    if (!domain) throw new AppError('Domain registration not found', 404);
    if (await prisma.url.count({ where: { custom_domain_id: domain.id } })) throw new AppError('Switch this domain’s links to the default domain before removing it.', 409);
    await prisma.customDomain.delete({ where: { id: domain.id } });
    res.json({ success: true, message: 'Custom domain removed' });
  } catch (error) { next(error); }
};
