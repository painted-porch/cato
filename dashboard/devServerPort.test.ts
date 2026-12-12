import { describe, expect, it } from 'vitest'
import { DEFAULT_PORT, frontendPort } from './devServerPort'

describe('frontendPort', () => {
  it('returns the port config.json names', () => {
    expect(frontendPort({ frontend: { port: 6001 } })).toBe(6001)
  })

  it('falls back to the default when no frontend section exists', () => {
    expect(frontendPort({ backend: { port: 4301 } })).toBe(DEFAULT_PORT)
  })

  it('falls back to the default when the port is not a whole number', () => {
    expect(frontendPort({ frontend: { port: '5847' } })).toBe(DEFAULT_PORT)
  })

  it('falls back to the default when the port is out of range', () => {
    expect(frontendPort({ frontend: { port: 70000 } })).toBe(DEFAULT_PORT)
  })

  it('falls back to the default when config.json holds no object', () => {
    expect(frontendPort(null)).toBe(DEFAULT_PORT)
  })
})
