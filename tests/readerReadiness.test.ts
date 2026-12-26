import { afterEach, expect, it, vi } from 'vitest'
import { isChapterExcerpt, waitForReaderContent, withDeadline } from '../src/readerReadiness'

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

it('waits for native text when the reader shell appears first', async () => {
    vi.useFakeTimers()
    const node = { querySelector: () => ({}), textContent: '' }
    vi.stubGlobal('document', { querySelector: () => node })
    const result = waitForReaderContent(() => true, true)
    node.textContent = 'chapter'
    await vi.advanceTimersByTimeAsync(100)
    expect(await result).toBe(node)
})

it('ignores late content after leaving the chapter', async () => {
    expect(await waitForReaderContent(() => false)).toBeNull()
})

it('limits a stalled request and clears the timer', async () => {
    vi.useFakeTimers()
    const result = expect(withDeadline(new Promise(() => {}), 500)).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(500)
    await result
    expect(vi.getTimerCount()).toBe(0)
})

it('does not treat the short server-rendered preview as a full chapter', () => {
    expect(isChapterExcerpt('x'.repeat(155), '2284')).toBe(true)
    expect(isChapterExcerpt('x'.repeat(2200), 2284)).toBe(false)
    expect(isChapterExcerpt('short', undefined)).toBe(false)
})
