import { onlineManager } from '@tanstack/react-query'
import { createSyncRunner, resetSyncBackoff, setSyncActive, subscribeSyncCompletion } from '../syncRunner'

beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    onlineManager.setOnline(true)
    setSyncActive(true)
    resetSyncBackoff()
})
afterEach(() => {
    setSyncActive(false)
    resetSyncBackoff()
    onlineManager.setOnline(true)
    jest.restoreAllMocks()
    jest.useRealTimers()
})

it('skips direct triggers offline and while the app is inactive', async () => {
    const run = jest.fn().mockResolvedValue(undefined)
    const trigger = createSyncRunner(run, jest.fn(), 'recipes')
    onlineManager.setOnline(false)
    await trigger()
    onlineManager.setOnline(true)
    setSyncActive(false)
    await trigger()
    expect(run).not.toHaveBeenCalled()
})

it('backs off repeated failures and caps retries at five minutes', async () => {
    const run = jest.fn().mockRejectedValue(new Error('Network failed'))
    const onError = jest.fn()
    const trigger = createSyncRunner(run, onError, 'recipes')
    await trigger()
    expect(run).toHaveBeenCalledTimes(1)
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
        const previous = run.mock.calls.length
        await trigger() // Polling and additional saves cannot bypass backoff.
        await jest.advanceTimersByTimeAsync(delay - 1)
        expect(run).toHaveBeenCalledTimes(previous)
        await jest.advanceTimersByTimeAsync(1)
        expect(run).toHaveBeenCalledTimes(previous + 1)
    }
    expect(onError).toHaveBeenCalledTimes(run.mock.calls.length)
})

it('resets backoff on reconnect and publishes successful automatic retries', async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error('Lost reception')).mockResolvedValue(undefined)
    const trigger = createSyncRunner(run, jest.fn(), 'recipes')
    const listener = jest.fn()
    const unsubscribe = subscribeSyncCompletion(listener)
    await trigger()
    setSyncActive(false)
    onlineManager.setOnline(false)
    await jest.advanceTimersByTimeAsync(60_000)
    expect(run).toHaveBeenCalledTimes(1)
    onlineManager.setOnline(true)
    setSyncActive(true)
    resetSyncBackoff()
    await trigger()
    expect(run).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalledWith('recipes')
    run.mockRejectedValueOnce(new Error('Another interruption'))
    await trigger()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
})

it('retains a save requested during an upload and serializes the follow-up pass', async () => {
    let finish!: () => void
    const run = jest.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
        .mockResolvedValue(undefined)
    const trigger = createSyncRunner(run, jest.fn(), 'recipes')
    const first = trigger()
    expect(trigger()).toBe(first)
    expect(run).toHaveBeenCalledTimes(1)
    finish()
    await first
    expect(run).toHaveBeenCalledTimes(2)
})

it('lets an explicit user retry bypass backoff without bypassing connectivity', async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(undefined)
    const trigger = createSyncRunner(run, jest.fn(), 'recipes')
    await trigger()
    await trigger()
    expect(run).toHaveBeenCalledTimes(1)
    onlineManager.setOnline(false)
    await trigger({ force: true })
    expect(run).toHaveBeenCalledTimes(1)
    onlineManager.setOnline(true)
    await trigger({ force: true })
    expect(run).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
})

it('does not lose reconnect while an old request is still in flight', async () => {
    let fail!: (error: Error) => void
    const run = jest.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject }))
        .mockResolvedValue(undefined)
    const trigger = createSyncRunner(run, jest.fn(), 'recipes')
    const pending = trigger()
    setSyncActive(false)
    onlineManager.setOnline(false)
    onlineManager.setOnline(true)
    setSyncActive(true)
    resetSyncBackoff()
    void trigger()
    fail(new Error('Old disconnected request'))
    await pending
    await jest.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
})
