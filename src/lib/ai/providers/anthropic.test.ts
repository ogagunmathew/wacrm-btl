import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ANTHROPIC_MAX_TOKENS,
  CONTINUE_PROMPT,
  generateAnthropic,
  normalizeForAnthropic,
  supportsEffort,
} from './anthropic'

afterEach(() => vi.unstubAllGlobals())

function stubFetch(content: unknown[]) {
  const fetch = vi.fn(async () =>
    new Response(JSON.stringify({ content, usage: { input_tokens: 10, output_tokens: 5 } }), {
      status: 200,
    }),
  )
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const args = (model: string, messages = [{ role: 'user' as const, content: 'Hi' }]) => ({
  apiKey: 'k',
  model,
  systemPrompt: 'Be brief.',
  messages,
  timeoutMs: 5000,
})

describe('normalizeForAnthropic', () => {
  it('ends on a user turn when the agent spoke last (no prefill)', () => {
    const out = normalizeForAnthropic([
      { role: 'user', content: 'Is it in stock?' },
      { role: 'assistant', content: 'Let me check.' },
    ])
    expect(out.at(-1)).toEqual({ role: 'user', content: CONTINUE_PROMPT })
    expect(out).toHaveLength(3)
  })

  it('leaves a transcript that already ends on the customer alone', () => {
    const msgs = [
      { role: 'assistant' as const, content: 'Welcome!' },
      { role: 'user' as const, content: 'Hi' },
    ]
    expect(normalizeForAnthropic(msgs)).toEqual([{ role: 'user', content: 'Hi' }])
  })
})

describe('supportsEffort', () => {
  it('is true only for Claude 5-generation ids', () => {
    expect(supportsEffort('claude-haiku-5-5')).toBe(true)
    expect(supportsEffort('claude-sonnet-5-5')).toBe(true)
    expect(supportsEffort('claude-opus-5-5')).toBe(true)
    expect(supportsEffort('claude-fable-5-2')).toBe(true)
    expect(supportsEffort('claude-haiku-4-5-20251001')).toBe(false)
    expect(supportsEffort('claude-sonnet-4-6')).toBe(false)
    expect(supportsEffort('my-custom-model')).toBe(false)
  })
})

describe('generateAnthropic', () => {
  it('sends no sampling params, room for thinking, and low effort on Claude 5 models', async () => {
    const fetch = stubFetch([
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'text', text: 'Hello!' },
    ])
    const result = await generateAnthropic(args('claude-haiku-5-5'))

    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: ANTHROPIC_MAX_TOKENS,
      output_config: { effort: 'low' },
    })
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('thinking')
    // Reads the answer by block type, past the leading thinking block.
    expect(result.text).toBe('Hello!')
  })

  it('omits effort for older models that reject it', async () => {
    const fetch = stubFetch([{ type: 'text', text: 'ok' }])
    await generateAnthropic(args('claude-haiku-4-5-20251001'))
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body).not.toHaveProperty('output_config')
  })
})
