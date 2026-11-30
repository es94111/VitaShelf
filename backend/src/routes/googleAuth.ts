/**
 * Google SSO — optional. Enable by setting GOOGLE_CLIENT_ID env var.
 * Frontend sends the Google ID token; backend verifies it and issues a JWT.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import https from 'node:https'
import jwt from 'jsonwebtoken'
import prisma from '../utils/prisma.js'
import { getClientIp, lookupCountry } from '../utils/ipCountry.js'
import { authRateLimit } from '../middleware/rateLimit.js'
import { authCookieSetHeader } from '../utils/jwt.js'
import { writeUnverifiedLoginFailure, writeLoginLog, type LoginLogReason } from '../utils/loginLog.js'

const router = Router()

interface GoogleTokenPayload {
  sub: string
  email: string
  name: string
  picture?: string
}

/** Verify Google ID token via Google's tokeninfo endpoint */
async function verifyGoogleToken(idToken: string, clientId: string): Promise<GoogleTokenPayload | 'email_unverified' | null> {
  return new Promise((resolve) => {
    const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
    https
      .get(url, { timeout: 5000 }, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => { data += chunk.toString() })
        res.on('end', () => {
          try {
            const json = JSON.parse(data)
            if (json.error || typeof json.sub !== 'string' || !json.sub || json.aud !== clientId) {
              resolve(null)
              return
            }
            const hasVerifiedEmail = json.email_verified === true || json.email_verified === 'true'
            if (!hasVerifiedEmail || typeof json.email !== 'string' || !json.email.trim()) {
              resolve('email_unverified')
              return
            }
            resolve({
              sub: json.sub,
              email: json.email,
              name: json.name || json.email?.split('@')[0] || 'User',
              picture: json.picture,
            })
          } catch {
            resolve(null)
          }
        })
      })
      .on('error', () => resolve(null))
  })
}

async function logGoogleLogin(
  req: Request,
  identity: { id?: string; email: string } | null,
  reason: LoginLogReason | null = null,
): Promise<void> {
  const ip = getClientIp(req)
  const country = await lookupCountry(ip)
  await writeLoginLog({
    userId: identity?.id,
    email: identity?.email ?? '',
    ip,
    country,
    method: 'google',
    success: reason === null,
    reason,
  })
}

// ─── POST /api/auth/google — Google SSO login/register ──────────────────────

router.post('/google', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID
    if (!clientId) {
      await writeUnverifiedLoginFailure(req, 'google', 'google_not_enabled')
      res.status(501).json({ message: 'Google 登入未啟用' })
      return
    }

    const idToken = req.body?.idToken
    if (typeof idToken !== 'string' || !idToken.trim()) {
      await logGoogleLogin(req, null, 'validation_error')
      res.status(400).json({ message: '缺少 Google ID Token' })
      return
    }

    const payload = await verifyGoogleToken(idToken, clientId)
    if (!payload) {
      await logGoogleLogin(req, null, 'google_token_invalid')
      res.status(401).json({ message: 'Google 驗證失敗' })
      return
    }

    if (payload === 'email_unverified') {
      await logGoogleLogin(req, null, 'google_email_unverified')
      res.status(403).json({ message: 'Google 帳號未驗證 email。請先在 Google 帳戶完成電子郵件驗證，再重新登入。' })
      return
    }

    // Check registration policy for new users
    const existingUser = await prisma.user.findFirst({
      where: { OR: [{ googleId: payload.sub }, { email: payload.email }] },
    })

    if (existingUser && !existingUser.isActive) {
      await logGoogleLogin(req, existingUser, 'account_disabled')
      res.status(403).json({ message: '帳號已被停用' })
      return
    }

    if (!existingUser) {
      const settings = await prisma.adminSettings.findUnique({ where: { id: 'singleton' } })
      const userCount = await prisma.user.count()
      if (userCount > 0 && settings && !settings.registrationOpen) {
        await logGoogleLogin(req, { email: payload.email }, 'registration_closed')
        res.status(403).json({ message: settings.registrationNotice || '目前不開放註冊' })
        return
      }
    }

    // Upsert user
    const userCount = await prisma.user.count()
    const role = userCount === 0 ? 'ADMIN' : undefined

    let user = existingUser
    if (user) {
      // Update googleId if linking an existing email account
      if (!user.googleId) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { googleId: payload.sub, authProvider: 'GOOGLE' },
        })
      }
    } else {
      user = await prisma.user.create({
        data: {
          email: payload.email,
          password: '', // No password for Google users
          displayName: payload.name,
          googleId: payload.sub,
          authProvider: 'GOOGLE',
          role: role ?? 'USER',
        },
      })
    }

    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.role },
      process.env.JWT_SECRET!,
      { expiresIn: '7d' },
    )

    // 以 Set-Cookie 下發 JWT（與一般登入一致；前端走 cookie-only 模式）
    res.setHeader('Set-Cookie', authCookieSetHeader(token))

    void logGoogleLogin(req, user)

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        theme: user.theme,
      },
    })
  } catch (err) {
    next(err)
  }
})

// ─── GET /api/auth/google/enabled — check if Google SSO is available ────────

router.get('/google/enabled', (_req, res) => {
  res.json({
    enabled: !!process.env.GOOGLE_CLIENT_ID,
    clientId: process.env.GOOGLE_CLIENT_ID || null,
  })
})

export default router
