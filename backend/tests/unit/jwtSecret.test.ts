import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'

function runProductionValidation(secret: string) {
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e',
    "import { resolveJwtSecret } from './src/utils/jwtSecret.ts'; resolveJwtSecret()",
  ], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', JWT_SECRET: secret },
  })
}

test('正式環境拒絕 .env.example 的預設 JWT_SECRET', () => {
  const result = runProductionValidation('change-me-to-a-long-random-secret')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /JWT_SECRET.*default placeholder/)
})

test('正式環境拒絕既有本機映像 Compose 的預設 JWT_SECRET', () => {
  const result = runProductionValidation(' change-me-to-a-very-long-random-secret-32-plus ')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /JWT_SECRET.*default placeholder/)
})

test('正式環境接受有效的隨機 JWT_SECRET', () => {
  const result = runProductionValidation(randomBytes(32).toString('hex'))
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
})
