import bcrypt from "bcrypt";
import {
  findUserByEmail,
  findUserById,
  incrementTokenVersion,
  revokeRefreshTokensByUserId,
  updateUserProfile,
  revokeRefreshTokenByIdAndUser,
  revokeOtherRefreshTokens,
  findActiveRefreshTokenByHash,
} from "../repositories/user.repository.js";
import { getRedisClient } from "../config/redisClient.js";
import { forgetRedirects } from "./redirectMemoryCache.js";
import { sendEmail } from "../utils/mailer.js";
import prisma from "../config/prismaClient.js";
import { AppError } from '../utils/AppError.js';
import { SALT_ROUNDS, generateOtp, hashOtp, toAuthError, hashToken } from "../utils/auth.utils.js";

const OTP_MAX_ATTEMPTS = 5;
const safeProfile = ({ passwordHash, twoFactorSecret, twoFactorBackupCodes, ...profile }) => profile;
const requirePassword = user => {
  if (!user.passwordHash) throw toAuthError('This account uses social sign-in. Use Forgot password to set an account password first.', 400);
};

export const changePasswordUser = async ({ currentPassword, newPassword }, user) => {
  const existingUser = await findUserById(user.id);
  if (!existingUser) throw toAuthError("User not found", 404);

  requirePassword(existingUser);
  const passwordValid = await bcrypt.compare(currentPassword, existingUser.passwordHash);
  if (!passwordValid) throw new AppError('Current password is incorrect', 401, null, 'CURRENT_PASSWORD_INVALID');

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await prisma.$transaction(async tx => {
    await tx.user.update({ where: { id: existingUser.id }, data: { passwordHash, tokenVersion: { increment: 1 } } });
    await tx.refreshToken.updateMany({ where: { userId: existingUser.id, revoked: false }, data: { revoked: true } });
  });

  // Send password change notification email
  if (existingUser.securityEmailAlerts) {
    try {
      await sendEmail({
        to: existingUser.email,
        subject: "🔒 Security Alert: Password Changed",
        html: `
          <div style="font-family: Arial, sans-serif; padding: 24px; color: #0f172a; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
            <div style="text-align: center; margin-bottom: 24px;">
              <span style="font-size: 40px;">🔑</span>
              <h2 style="color: #0f172a; margin-top: 12px; font-weight: 800;">Password Changed</h2>
            </div>
            <p>Hello <strong>${existingUser.name}</strong>,</p>
            <p>The password for your PBUrls account was recently changed.</p>
            <p style="background-color: #ffffff; padding: 12px; border-radius: 8px; border: 1px solid #e2e8f0; font-family: monospace; font-size: 14px;">Timestamp: ${new Date().toLocaleString()}</p>
            <p style="color: #b91c1c; font-weight: bold; margin-top: 20px;">If you did not authorize this change, please contact support or perform a password reset immediately to secure your account.</p>
          </div>
        `,
      });
    } catch (err) {
      console.warn("Failed to send password change email:", err.message);
    }
  }

  return true;
};

export const getProfileUser = async (user) => {
  const existingUser = await findUserById(user.id);
  if (!existingUser) throw toAuthError("User not found", 404);

  return safeProfile(existingUser);
};

export const updateProfileUser = async (payload, user) => {
  const existingUser = await findUserById(user.id);
  if (!existingUser) throw toAuthError("User not found", 404);

  const updateData = {};

  if (payload.name !== undefined) {
    updateData.name = payload.name;
  }

  if (payload.profileImage !== undefined) {
    updateData.profileImage = payload.profileImage || null;
  }

  if (payload.securityEmailAlerts !== undefined) {
    updateData.securityEmailAlerts = payload.securityEmailAlerts;
  }

  const updatedUser = await updateUserProfile(user.id, updateData);
  return safeProfile(updatedUser);
};

export const requestEmailChange = async ({ currentPassword, newEmail }, user) => {
  const existingUser = await findUserById(user.id);
  if (!existingUser) throw toAuthError("User not found", 404);

  requirePassword(existingUser);
  const passwordValid = await bcrypt.compare(currentPassword, existingUser.passwordHash);
  if (!passwordValid) throw new AppError('Current password is incorrect', 401, null, 'CURRENT_PASSWORD_INVALID');

  const normalizedEmail = newEmail.toLowerCase();
  if (normalizedEmail === user.email.toLowerCase()) {
    throw toAuthError("New email must be different from the current email", 400);
  }

  const emailInUse = await findUserByEmail(normalizedEmail);
  if (emailInUse) throw toAuthError("Email already registered", 409);

  const otp = generateOtp();
  const client = getRedisClient();
  const key = `email_change:${user.id}`;
  const attemptsKey = `otp_attempts:email_change:${user.id}`;

  await client.set(key, JSON.stringify({ otpHash: hashOtp(otp), newEmail: normalizedEmail }), "EX", 60 * 10);
  await client.del(attemptsKey);

  try {
    await sendEmail({
      to: normalizedEmail,
      subject: "Confirm your email change",
      text: `Your email change confirmation code is ${otp}. It expires in 10 minutes.`,
    });
  } catch (err) {
    await client.del(key, attemptsKey);
    throw toAuthError('Unable to send the verification email. Please try again later.', 503);
  }

  return { message: "Confirmation code sent to your new email address" };
};

export const confirmEmailChange = async ({ otp, newEmail }, user) => {
  const client = getRedisClient();
  const key = `email_change:${user.id}`;
  const attemptsKey = `otp_attempts:email_change:${user.id}`;
  const attempts = Number(await client.get(attemptsKey)) || 0;

  if (attempts >= OTP_MAX_ATTEMPTS) {
    throw toAuthError("Too many invalid attempts. Request a new code.", 429);
  }

  const storedValue = await client.get(key);
  if (!storedValue) {
    throw toAuthError("Verification code not found or expired", 400);
  }

  const parsed = JSON.parse(storedValue);
  const normalizedEmail = newEmail.toLowerCase();

  if (parsed.newEmail !== normalizedEmail || parsed.otpHash !== hashOtp(otp)) {
    await client.incr(attemptsKey);
    await client.expire(attemptsKey, 60 * 15);
    throw toAuthError("Invalid verification code", 400);
  }

  const existingUser = await findUserById(user.id);
  const oldEmail = existingUser.email;

  try {
    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: user.id }, data: { email: parsed.newEmail, emailVerified: true, tokenVersion: { increment: 1 } } });
      await tx.refreshToken.updateMany({ where: { userId: user.id, revoked: false }, data: { revoked: true } });
    });
  } catch (error) {
    if (error.code === 'P2002') throw toAuthError('Email already registered', 409);
    throw error;
  }
  await client.del(key);
  await client.del(attemptsKey);

  // Send notifications to BOTH old and new email addresses
  if (existingUser.securityEmailAlerts) {
    try {
      const emailHtml = `
        <div style="font-family: Arial, sans-serif; padding: 24px; color: #0f172a; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
          <div style="text-align: center; margin-bottom: 24px;">
            <span style="font-size: 40px;">✉️</span>
            <h2 style="color: #0f172a; margin-top: 12px; font-weight: 800;">Email Changed</h2>
          </div>
          <p>Hello <strong>${existingUser.name}</strong>,</p>
          <p>The email address associated with your PBUrls account has been successfully changed from <strong>${oldEmail}</strong> to <strong>${parsed.newEmail}</strong>.</p>
          <p style="background-color: #ffffff; padding: 12px; border-radius: 8px; border: 1px solid #e2e8f0; font-family: monospace; font-size: 14px;">Timestamp: ${new Date().toLocaleString()}</p>
          <p style="color: #b91c1c; font-weight: bold; margin-top: 20px;">If you did not authorize this change, please contact our support center immediately.</p>
        </div>
      `;
      await Promise.all([
        sendEmail({ to: oldEmail, subject: "🔒 Security Alert: Account Email Changed", html: emailHtml }),
        sendEmail({ to: parsed.newEmail, subject: "🔒 Security Alert: Account Email Changed", html: emailHtml }),
      ]);
    } catch (err) {
      console.warn("Failed to send email change notification:", err.message);
    }
  }

  return true;
};

export const getSecuritySessions = async (user) => {
  const refreshTokens = await prisma.refreshToken.findMany({
    where: { userId: user.id, revoked: false, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      device: true,
      ip: true,
      browser: true,
      os: true,
      location: true,
      createdAt: true,
      expiresAt: true,
      revoked: true,
      tokenHash: true,
    },
  });

  const loginEvents = await prisma.loginEvent.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      id: true,
      success: true,
      ip: true,
      device: true,
      location: true,
      reason: true,
      riskLevel: true,
      createdAt: true,
    },
  });

  return { refreshTokens, loginEvents };
};

export const revokeSession = async (id, user) => {
  const success = await revokeRefreshTokenByIdAndUser(id, user.id);
  if (!success) {
    throw toAuthError("Session not found or already revoked", 404);
  }
  return true;
};

export const revokeOtherSessions = async (currentRefreshToken, user) => {
  const currentTokenHash = hashToken(currentRefreshToken);
  const current = await findActiveRefreshTokenByHash(currentTokenHash);
  if (!current || current.userId !== user.id) throw toAuthError('Active session token required', 400);
  await revokeOtherRefreshTokens(user.id, currentTokenHash);
  return true;
};

export const deleteUserAccount = async ({ currentPassword }, user) => {
  const existingUser = await findUserById(user.id);
  if (!existingUser) throw toAuthError("User not found", 404);

  requirePassword(existingUser);
  const passwordValid = await bcrypt.compare(currentPassword, existingUser.passwordHash);
  if (!passwordValid) throw new AppError('Current password is incorrect', 401, null, 'CURRENT_PASSWORD_INVALID');

  const deletedCodes = await prisma.$transaction(async (tx) => {
    if (await tx.payment.count({ where: { user_id: user.id } }) || await tx.adminAuditLog.count({ where: { admin_id: user.id } })) {
      throw toAuthError('This account has billing or administrative audit records. Contact support to close it without losing those records.', 409);
    }
    if (await tx.team.count({ where: { owner_id: user.id, members: { some: { user_id: { not: user.id }, status: 'ACCEPTED' } } } })) {
      throw toAuthError('Transfer ownership of shared teams before deleting your account.', 409);
    }
    const links = await tx.url.findMany({ where: { user_id: user.id }, select: { short_code: true } });
    // 1. Delete refresh tokens
    await tx.refreshToken.deleteMany({ where: { userId: user.id } });

    // 2. Clear userId references in LoginEvent
    await tx.loginEvent.updateMany({
      where: { userId: user.id },
      data: { userId: null }
    });

    // Explicitly remove dependencies with restrictive foreign keys.
    await tx.click.deleteMany({ where: { url: { user_id: user.id } } });
    await tx.urlStatsHourly.deleteMany({ where: { url: { user_id: user.id } } });
    await tx.urlStatsDaily.deleteMany({ where: { url: { user_id: user.id } } });
    await tx.engagementView.deleteMany({ where: { url: { user_id: user.id } } });
    await tx.url.deleteMany({ where: { user_id: user.id } });
    await tx.subscription.deleteMany({ where: { user_id: user.id } });
    await tx.apiKey.deleteMany({ where: { user_id: user.id } });
    await tx.webhook.deleteMany({ where: { user_id: user.id } });
    await tx.customDomain.deleteMany({ where: { user_id: user.id } });
    await tx.teamMember.deleteMany({ where: { user_id: user.id } });
    await tx.team.deleteMany({ where: { owner_id: user.id } });
    await tx.couponRedemption.deleteMany({ where: { user_id: user.id } });

    // 4. Delete the User record
    await tx.user.delete({ where: { id: user.id } });
    return links.map(link => link.short_code);
  });
  const keys = deletedCodes.map(code => `short:${code}`);
  keys.push(`status:${user.id}`, `email_change:${user.id}`, `2fa_setup:${user.id}`);
  try { await getRedisClient().del(...keys); } catch {
    // Deleting the account must not report a false failure after DB commit.
    console.warn('Account removed; cached link cleanup needs attention.');
  }
  // Every backend process drops its in-memory copies of the deleted links (C19).
  await forgetRedirects(deletedCodes);

  return true;
};

export const revokeAllSessionsUser = async (user) => {
  await incrementTokenVersion(user.id);
  await revokeRefreshTokensByUserId(user.id);
  return true;
};
