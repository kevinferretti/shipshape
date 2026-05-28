import { afterEach, describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'

describe('Health endpoint', () => {
  const app = createApp()
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('returns ok status', async () => {
    const response = await request(app).get('/health')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ status: 'ok' })
    expect(response.headers['content-type']).toMatch(/json/)
  })

  it('returns build metadata when configured', async () => {
    vi.stubEnv('SHIP_BUILD_SHA', 'abc123')
    vi.stubEnv('SHIP_BUILD_TIME', '2026-05-28T00:00:00Z')

    const response = await request(app).get('/health')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      status: 'ok',
      build: {
        commit: 'abc123',
        built_at: '2026-05-28T00:00:00Z',
      },
    })
  })
})
