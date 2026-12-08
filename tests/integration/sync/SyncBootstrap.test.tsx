import { createElement, type PropsWithChildren } from 'react'
import { AppState, type AppStateStatus } from 'react-native'
import { act, render } from '@testing-library/react-native'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'

import RecipeSyncBootstrap from '@/features/recipes/sync/RecipeSyncBootstrap'
import { triggerRecipeSync } from '@/features/recipes/sync/recipeSync'
import { triggerNoteSync } from '@/features/notes/sync/noteSync'
import { triggerFolderSync } from '@/features/folders/sync/folderSync'
import { triggerShoppingListSync } from '@/features/shopping-list/sync/shoppingListSync'

let mockEnabled = true
let mockUserId = 'user-1'
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({ useStorageStrategy: () => ({ cloudSyncEnabled: mockEnabled, isAuthenticated: mockEnabled }) }))
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: mockUserId } }) }))
jest.mock('@/features/recipes/sync/recipeSync', () => ({ triggerRecipeSync: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/features/notes/sync/noteSync', () => ({ triggerNoteSync: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/features/folders/sync/folderSync', () => ({ triggerFolderSync: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/features/shopping-list/sync/shoppingListSync', () => ({ triggerShoppingListSync: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/features/shopping-list/store/useShoppingListStore', () => ({ useShoppingListStore: { getState: () => ({ refreshFromStorage: jest.fn() }) } }))

const workers = [triggerRecipeSync, triggerNoteSync, triggerFolderSync, triggerShoppingListSync] as jest.Mock[]
let listener: (state: AppStateStatus) => void
let client: QueryClient
const originalState = AppState.currentState

beforeEach(() => {
    jest.useFakeTimers()
    mockEnabled = true
    mockUserId = 'user-1'
    AppState.currentState = 'active'
    onlineManager.setOnline(false)
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, callback) => {
        listener = callback
        return { remove: jest.fn() }
    })
    client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
})
afterEach(() => {
    client.clear()
    AppState.currentState = originalState
    onlineManager.setOnline(true)
    jest.clearAllMocks()
    jest.restoreAllMocks()
    jest.useRealTimers()
})

const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children)

it('skips startup and polling offline, syncs immediately on reconnect, and pauses in background', async () => {
    const view = await render(createElement(RecipeSyncBootstrap), { wrapper })
    await act(async () => { jest.advanceTimersByTime(90_000) })
    for (const worker of workers) expect(worker).not.toHaveBeenCalled()
    await act(async () => { onlineManager.setOnline(true) })
    for (const worker of workers) expect(worker).toHaveBeenCalledTimes(1)
    await act(async () => { listener('background'); jest.advanceTimersByTime(90_000) })
    for (const worker of workers) expect(worker).toHaveBeenCalledTimes(1)
    await act(async () => { listener('active') })
    for (const worker of workers) expect(worker).toHaveBeenCalledTimes(2)
    await view.unmount()
    await act(async () => { onlineManager.setOnline(false); onlineManager.setOnline(true); jest.advanceTimersByTime(90_000) })
    for (const worker of workers) expect(worker).toHaveBeenCalledTimes(2)
})

it('does not start sync for accounts without cloud sync enabled', async () => {
    mockEnabled = false
    onlineManager.setOnline(true)
    const view = await render(createElement(RecipeSyncBootstrap), { wrapper })
    await act(async () => { jest.advanceTimersByTime(90_000) })
    for (const worker of workers) expect(worker).not.toHaveBeenCalled()
    await view.unmount()
})
