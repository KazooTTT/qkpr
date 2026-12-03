import { describe, expect, it } from 'vitest'

import { GateError, PromptGate, resolveInteractivity } from '../src/core/gate'

describe('resolveInteractivity', () => {
  it('is interactive when both streams are TTYs and no override is set', () => {
    expect(resolveInteractivity({ stdin: true, stdout: true, env: {} })).toBe(true)
  })

  it('is not interactive when stdin is not a TTY', () => {
    expect(resolveInteractivity({ stdin: false, stdout: true, env: {} })).toBe(false)
  })

  it('is not interactive when stdout is not a TTY', () => {
    expect(resolveInteractivity({ stdin: true, stdout: false, env: {} })).toBe(false)
  })

  it('honours QKPR_NON_INTERACTIVE even on a real TTY', () => {
    expect(resolveInteractivity({ stdin: true, stdout: true, env: { QKPR_NON_INTERACTIVE: '1' } })).toBe(false)
  })

  it('honours CI even on a real TTY', () => {
    expect(resolveInteractivity({ stdin: true, stdout: true, env: { CI: 'true' } })).toBe(false)
  })

  it('honours QKPR_FORCE_INTERACTIVE to opt back in', () => {
    expect(resolveInteractivity({ stdin: false, stdout: false, env: { QKPR_FORCE_INTERACTIVE: '1' } })).toBe(true)
  })
})

describe('promptGate (non-interactive)', () => {
  const gate = new PromptGate({ interactive: false, yes: false })

  it('throws CONFIRMATION_REQUIRED instead of hanging when no default is given', async () => {
    await expect(gate.confirm('Push now?')).rejects.toThrow(GateError)
    await expect(gate.confirm('Push now?')).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
  })

  it('uses the supplied default and records a warning', async () => {
    await expect(gate.confirm('Push now?', false)).resolves.toBe(false)
    await expect(gate.confirm('Open browser?', true)).resolves.toBe(true)

    expect(gate.warnings).toEqual([
      expect.stringContaining('auto-answered'),
      expect.stringContaining('auto-answered'),
    ])
  })

  it('refuses a branch selection instead of falling back to a menu', async () => {
    await expect(
      gate.select('Pick target', [{ label: 'main', value: 'main' }]),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
  })

  it('returns the supplied selection default', async () => {
    await expect(
      gate.select('Pick target', [{ label: 'main', value: 'main' }], 'main'),
    ).resolves.toBe('main')
  })

  it('returns the input default, or an empty string when absent', async () => {
    await expect(gate.input('Workitem?', '12345')).resolves.toBe('12345')
    await expect(gate.input('Workitem?')).resolves.toBe('')
  })
})

describe('promptGate (--yes)', () => {
  const gate = new PromptGate({ interactive: false, yes: true })

  it('answers false for an unspecified write confirmation', async () => {
    await expect(gate.confirm('Discard changes?')).resolves.toBe(false)
  })

  it('picks the first option for an unspecified selection', async () => {
    await expect(
      gate.select('Pick target', [{ label: 'main', value: 'main' }, { label: 'dev', value: 'dev' }]),
    ).resolves.toBe('main')
  })

  it('never silently enables a write action', () => {
    // 关键不变量：--yes 不能让写操作变成 true
    const g = new PromptGate({ interactive: false, yes: true })
    return expect(g.confirm('Delete remote branches?')).resolves.toBe(false)
  })
})
