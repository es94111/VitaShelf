import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import request from 'supertest'
import { app, closePrisma, prisma, resetAuthTables, TEST_ORIGIN } from './helper.js'

before(resetAuthTables)
after(closePrisma)

test('產品 CSV 將含有歸位字元的備註保留在同一欄位', async () => {
  const email = 'export@example.com'
  const password = 'StrongExportPass!99'
  const registration = await request(app)
    .post('/api/auth/register')
    .set('Origin', TEST_ORIGIN)
    .send({
      email,
      password,
      displayName: '匯出測試',
    })
  assert.equal(registration.status, 201)
  const login = await request(app)
    .post('/api/auth/login')
    .set('Origin', TEST_ORIGIN)
    .send({ email, password })
  assert.equal(login.status, 200)
  const cookies = login.headers['set-cookie']
  assert.ok(Array.isArray(cookies) && cookies.length > 0)

  await prisma.product.create({
    data: {
      userId: registration.body.user.id,
      name: '測試商品',
      brand: '測試品牌',
      category: 'SKINCARE',
      notes: '第一行\r第二行',
    },
  })

  const response = await request(app)
    .get('/api/export/products')
    .set('Cookie', cookies[0].split(';', 1)[0])
  assert.equal(response.status, 200)
  assert.match(response.headers['content-type'], /^text\/csv\b/)
  assert.equal(
    response.text,
    '\uFEFFname,brand,category,subCategory,spec,barcode,notes,imageUrl\r\n' +
    '測試商品,測試品牌,skincare,,,,"第一行\r第二行",',
  )
})
