import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import { after, beforeEach, test, type TestContext } from 'node:test'
import request from 'supertest'
import { getResponseValidator } from '../contract/helper.js'
import { app, closePrisma, prisma, resetAuthTables, TEST_ORIGIN } from './helper.js'

const googleEmail = 'google-test@example.com'
const googleId = 'google-test-subject'
const googleClientId = 'integration-test-client-id'

const previousClientId = process.env.GOOGLE_CLIENT_ID
process.env.GOOGLE_CLIENT_ID = googleClientId

beforeEach(resetAuthTables)
after(async () => {
  if (previousClientId === undefined) {
    delete process.env.GOOGLE_CLIENT_ID
  } else {
    process.env.GOOGLE_CLIENT_ID = previousClientId
  }
  await closePrisma()
})

function stubGoogleTokenInfo(t: TestContext, overrides: Record<string, unknown> = {}) {
  t.mock.method(https, 'get', (url: string, _options: unknown, respond: (response: Readable) => void) => {
    const endpoint = new URL(url)
    assert.equal(endpoint.origin + endpoint.pathname, 'https://oauth2.googleapis.com/tokeninfo')
    assert.equal(endpoint.searchParams.get('id_token'), 'test-google-token')

    respond(Readable.from([JSON.stringify({
      aud: googleClientId,
      sub: googleId,
      email: googleEmail,
      email_verified: 'true',
      name: 'Google 測試帳號',
      ...overrides,
    })]))
    return new EventEmitter()
  })
}

function loginWithGoogle() {
  return request(app)
    .post('/api/auth/google')
    .set('Origin', TEST_ORIGIN)
    .send({ idToken: 'test-google-token' })
}

test('Google 登入拒絕停用帳號，未連結帳號，並寫入失敗稽核', async (t) => {
  stubGoogleTokenInfo(t)
  const disabledUser = await prisma.user.create({
    data: { email: googleEmail, displayName: '停用帳號', password: '', isActive: false },
  })

  const response = await loginWithGoogle()

  assert.equal(response.status, 403)
  assert.deepEqual(response.body, { message: '帳號已被停用' })
  assert.equal(response.headers['set-cookie'], undefined)
  assert.ok(getResponseValidator('/auth/google', 'post', 403)(response.body))
  const user = await prisma.user.findUniqueOrThrow({ where: { id: disabledUser.id } })
  assert.equal(user.googleId, null)
  assert.equal(user.authProvider, 'LOCAL')
  assert.deepEqual(
    await prisma.loginLog.findMany({
      where: { userId: disabledUser.id },
      select: { email: true, method: true, success: true, reason: true },
    }),
    [{ email: googleEmail, method: 'google', success: false, reason: 'account_disabled' }],
  )
})

test('Google 首次登入沿用建帳、登入憑證及管理員設定', async (t) => {
  stubGoogleTokenInfo(t)

  const response = await loginWithGoogle()

  assert.equal(response.status, 200)
  assert.ok(getResponseValidator('/auth/google', 'post', 200)(response.body))
  assert.match(String(response.headers['set-cookie']), /^token=/)
  assert.equal(response.body.user.role, 'ADMIN')
  const user = await prisma.user.findUniqueOrThrow({ where: { email: googleEmail } })
  assert.equal(user.id, response.body.user.id)
  assert.equal(user.googleId, googleId)
})

test('既有正常 Google 帳號沿用原帳號登入', async (t) => {
  stubGoogleTokenInfo(t)
  const existingUser = await prisma.user.create({
    data: { email: googleEmail, googleId, displayName: '既有帳號', password: '', authProvider: 'GOOGLE' },
  })

  const response = await loginWithGoogle()

  assert.equal(response.status, 200)
  assert.match(String(response.headers['set-cookie']), /^token=/)
  assert.equal(response.body.user.id, existingUser.id)
  assert.equal(await prisma.user.count(), 1)
})

for (const [name, claims] of Object.entries({
  未驗證電郵: { email_verified: 'false' },
  缺少電郵: { email: undefined },
  缺少驗證標記: { email_verified: undefined },
})) {
  test(`Google 登入拒絕${name}，並保留既有帳號的登入方式`, async (t) => {
    stubGoogleTokenInfo(t, claims)
    const existingUser = await prisma.user.create({
      data: { email: googleEmail, displayName: '既有帳號', password: '' },
    })

    const response = await loginWithGoogle()

    assert.equal(response.status, 401)
    assert.deepEqual(response.body, { message: 'Google 驗證失敗' })
    assert.equal(response.headers['set-cookie'], undefined)
    assert.ok(getResponseValidator('/auth/google', 'post', 401)(response.body))
    const user = await prisma.user.findUniqueOrThrow({ where: { id: existingUser.id } })
    assert.equal(user.googleId, null)
    assert.equal(user.authProvider, 'LOCAL')
    assert.equal(await prisma.user.count(), 1)
  })
}

test('Google 登入在呼叫 provider 前拒絕空白或格式不符的 ID Token', async (t) => {
  const provider = t.mock.method(https, 'get', () => {
    assert.fail('格式不符的 ID Token 不應送往 Google')
  })
  const validate = getResponseValidator('/auth/google', 'post', 400)

  for (const body of [undefined, { idToken: 42 }, { idToken: '   ' }]) {
    const req = request(app).post('/api/auth/google').set('Origin', TEST_ORIGIN)
    if (body !== undefined) req.send(body)

    const response = await req

    assert.equal(response.status, 400)
    assert.deepEqual(response.body, { message: '缺少 Google ID Token' })
    assert.ok(validate(response.body))
  }
  assert.equal(provider.mock.callCount(), 0)
})
