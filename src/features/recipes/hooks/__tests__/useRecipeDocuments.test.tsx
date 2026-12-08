import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react-native'
import React from 'react'
import AsyncStorage from '@react-native-async-storage/async-storage'

import { useRecipeDocument, useRecipeDocuments, useRecipeDocumentUsageSummary, useUpdateRecipeDocumentTitle } from '../useRecipeDocuments'
import { useManagedImports } from '../useManagedImports'
import { listCloudRecipeDocumentsPage, listCloudManagedImportsPage } from '@/features/recipes/api/recipeDocumentsCloudRepo'
import { listManagedImports } from '@/features/recipes/storage/importsStorage'
import { listFreeImportLibraryMetadata } from '@/features/recipes/api/freeArchiveRepo'
import { getRecipeDocumentUsageSummary, listPendingLocalRecipeDocuments, listRecipeDocuments } from '@/features/recipes/storage/recipeDocumentStorage'
import { useAuth } from '@/features/auth/context/AuthContext'
import { useStorageStrategy } from '@/features/storage/context/StorageStrategyContext'
import { triggerRecipeSync } from '@/features/recipes/sync/recipeSync'

const mockGetRecipeDocument = jest.fn()
const mockGetRecipeDocumentByCloudId = jest.fn()
const mockUpdateRecipeDocumentTitle = jest.fn()
const mockUpdateCloudRecipeDocumentTitle = jest.fn()

jest.mock('@/features/recipes/api/recipeDocumentsCloudRepo', () => ({
  CLOUD_RECIPE_DOCUMENTS_PAGE_SIZE: 50,
  deleteCloudRecipeDocument: jest.fn(),
  getCloudRecipeDocument: jest.fn(),
  getCloudRecipeDocumentUsageSummary: jest.fn(),
  listCloudRecipeDocumentsPage: jest.fn(),
  listCloudManagedImportsPage: jest.fn(),
  updateCloudRecipeDocumentTitle: (...args: unknown[]) => mockUpdateCloudRecipeDocumentTitle(...args),
}))
jest.mock('@/features/recipes/api/freeArchiveRepo', () => ({
  listFreeImportLibraryMetadata: jest.fn(),
}))
jest.mock('@/features/recipes/storage/recipeDocumentStorage', () => ({
  addRecipeDocument: jest.fn(),
  deleteRecipeDocument: jest.fn(),
  getRecipeDocument: (...args: unknown[]) => mockGetRecipeDocument(...args),
  getRecipeDocumentByCloudId: (...args: unknown[]) => mockGetRecipeDocumentByCloudId(...args),
  getRecipeDocumentUsageSummary: jest.fn(),
  listPendingLocalRecipeDocuments: jest.fn(),
  listRecipeDocuments: jest.fn(),
  updateRecipeDocumentTitle: (...args: unknown[]) => mockUpdateRecipeDocumentTitle(...args),
}))
jest.mock('@/features/recipes/sync/recipeSync', () => ({ triggerRecipeSync: jest.fn() }))
jest.mock('@/features/recipes/storage/importsStorage', () => ({ listManagedImports: jest.fn() }))
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({ useStorageStrategy: jest.fn() }))
jest.mock('@/features/storage/hooks/useStorageDataMode', () => ({
  useStorageDataMode: () => ({ shouldUseLocalData: false, isStorageModeReady: true }),
}))

beforeEach(async () => {
  await AsyncStorage.clear()
  onlineManager.setOnline(true)
  jest.mocked(listRecipeDocuments).mockReset().mockResolvedValue([])
  jest.mocked(listPendingLocalRecipeDocuments).mockReset().mockResolvedValue([])
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockResolvedValue({ items: [], nextCursor: null })
  jest.mocked(listCloudManagedImportsPage).mockReset().mockResolvedValue({ items: [], nextCursor: null })
  jest.mocked(listManagedImports).mockReset().mockResolvedValue([])
  jest.mocked(listFreeImportLibraryMetadata).mockReset().mockResolvedValue([])
  jest.mocked(triggerRecipeSync).mockReset().mockResolvedValue(undefined)
  jest.mocked(useAuth).mockReturnValue({ user: { id: 'user-id' } } as never)
  jest.mocked(useStorageStrategy).mockReturnValue({ isAuthenticated: true, isLoaded: true, isPremium: true } as never)
})
afterEach(() => onlineManager.setOnline(true))

const localImport = { id: 'local-import', cloudId: 'server-import', title: 'Saved PDF', fileUri: 'file:///saved.pdf', fileName: 'saved.pdf', fileSize: 123, createdAt: '2026-12-01T00:00:00Z' }
const activeSlot = { id: 'server-import', isActive: true, bytes: 123, fileName: 'saved.pdf', title: 'Saved PDF', createdAt: localImport.createdAt }

async function importHook<T>(hook: () => T, client?: QueryClient) {
  const queryClient = client ?? new QueryClient({ defaultOptions: { queries: { staleTime: 600_000, gcTime: 0, retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = await renderHook(hook, { wrapper })
  return { ...view, queryClient, close: async () => { await view.unmount(); queryClient.clear() } }
}

it('explains an empty offline library without implying that the cloud library is empty', async () => {
  onlineManager.setOnline(false)
  jest.mocked(listCloudRecipeDocumentsPage).mockReset()
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
  expect(view.result.current.data).toEqual([])
  expect(view.result.current.availabilityNotice).toBe('offline')
  expect(view.result.current.canRetryRetrieval).toBe(false)
  expect(listCloudRecipeDocumentsPage).not.toHaveBeenCalled()
  await view.close()
})

it.each([{ savedFiles: [] }, { savedFiles: [localImport] }])('reports a cloud retrieval failure while keeping local files usable (%j)', async ({ savedFiles }) => {
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockRejectedValue(new Error('Network failed'))
  jest.mocked(listRecipeDocuments).mockResolvedValue(savedFiles)
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.availabilityNotice).toBe('unavailable'))
  expect(view.result.current.data).toEqual(savedFiles)
  expect(view.result.current.canRetryRetrieval).toBe(true)
  await view.close()
})

it('retries a fresh failed cloud page automatically when reception returns', async () => {
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockRejectedValueOnce(new Error('Network failed'))
    .mockResolvedValue({ items: [], nextCursor: null })
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.availabilityNotice).toBe('unavailable'))
  await act(async () => { onlineManager.setOnline(false) })
  await waitFor(() => expect(view.result.current.availabilityNotice).toBe('offline'))
  await act(async () => { onlineManager.setOnline(true) })
  await waitFor(() => expect(view.result.current.availabilityNotice).toBeNull())
  expect(listCloudRecipeDocumentsPage).toHaveBeenCalledTimes(2)
  await view.close()
})

it('shows missing downloads and clears the notice after a successful manual retrieval', async () => {
  let downloaded = false
  const cloudDocument = { ...localImport, id: 'server-import', cloudId: undefined, fileUri: 'storage/file.pdf' }
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockResolvedValue({ items: [cloudDocument], nextCursor: null })
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  jest.mocked(listRecipeDocuments).mockImplementation(async () => downloaded ? [localImport] : [])
  jest.mocked(triggerRecipeSync).mockImplementation(async () => { downloaded = true })
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.availabilityNotice).toBe('not-downloaded'))
  await act(async () => { await view.result.current.retryRetrieval() })
  await waitFor(() => expect(view.result.current.availabilityNotice).toBeNull())
  expect(triggerRecipeSync).toHaveBeenCalledWith({ force: true })
  await view.close()
})

it('retains loaded files and reports a failed next page without appending duplicate local files', async () => {
  const cursor = { id: 'server-import', createdAt: localImport.createdAt }
  const cloudDocument = { ...localImport, id: 'server-import', cloudId: undefined }
  jest.mocked(listCloudRecipeDocumentsPage).mockReset()
    .mockResolvedValueOnce({ items: [cloudDocument], nextCursor: cursor })
    .mockRejectedValue(new Error('Failed to fetch next page'))
  jest.mocked(listRecipeDocuments).mockResolvedValue([localImport])
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.hasNextPage).toBe(true))
  await act(async () => { await view.result.current.fetchNextPage() })
  await waitFor(() => expect(view.result.current.availabilityNotice).toBe('unavailable'))
  expect(view.result.current.data).toEqual([cloudDocument])
  await view.close()
})

it('switches an already mounted, fresh cloud list to SQLite as soon as reception drops', async () => {
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockResolvedValue({ items: [], nextCursor: null })
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  jest.mocked(listRecipeDocuments).mockResolvedValue([localImport])
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
  expect(view.result.current.data).toEqual([])
  await act(async () => { onlineManager.setOnline(false) })
  await waitFor(() => expect(view.result.current.data).toEqual([localImport]))
  expect(listCloudRecipeDocumentsPage).toHaveBeenCalledTimes(1)
  await view.close()
})

it('switches Home imports to SQLite when a fresh cloud list becomes unreachable', async () => {
  jest.mocked(listCloudManagedImportsPage).mockReset().mockResolvedValue({ items: [], nextCursor: null })
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  const localManaged = { ...localImport, kind: 'document', documentId: localImport.id, bytes: 123 }
  jest.mocked(listManagedImports).mockResolvedValue([localManaged] as never)
  const view = await importHook(() => useManagedImports())
  await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
  await act(async () => { onlineManager.setOnline(false) })
  await waitFor(() => expect(view.result.current.data).toEqual([localManaged]))
  expect(listCloudManagedImportsPage).toHaveBeenCalledTimes(1)
  await view.close()
})

it('uses the local file when a previously opened cloud detail is reopened offline', async () => {
  mockGetRecipeDocument.mockResolvedValue(localImport)
  const view = await importHook(() => useRecipeDocument('server-import'))
  await waitFor(() => expect(view.result.current.data?.fileUri).toBe('file:///saved.pdf'))
  // A stale signed URL from the cloud cache must not mask a newly cached file.
  view.queryClient.setQueryData(['recipes', 'documents', 'cloud', 'user-id', 'server-import', 'all'], { ...localImport, fileUri: 'https://expired.invalid/file.pdf' })
  await act(async () => { onlineManager.setOnline(false) })
  await waitFor(() => expect(view.result.current.data?.fileUri).toBe('file:///saved.pdf'))
  await view.close()
})

it('restores a Free account’s verified import access after restart in airplane mode', async () => {
  jest.mocked(useStorageStrategy).mockReturnValue({ isAuthenticated: true, isLoaded: true, isPremium: false } as never)
  jest.mocked(listRecipeDocuments).mockResolvedValue([localImport, { ...localImport, id: 'archived-local', cloudId: 'archived' }])
  jest.mocked(listFreeImportLibraryMetadata).mockReset().mockResolvedValue([activeSlot])
  jest.mocked(listCloudRecipeDocumentsPage).mockResolvedValue({ items: [], nextCursor: null })
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  const first = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(first.queryClient.getQueryData(['recipes', 'library', 'free-active-imports', 'user-id', 'verified'])).toEqual([activeSlot]))
  await first.close()
  onlineManager.setOnline(false)
  jest.mocked(listFreeImportLibraryMetadata).mockClear()
  const restarted = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(restarted.result.current.data).toEqual([localImport]))
  expect(listFreeImportLibraryMetadata).not.toHaveBeenCalled()
  await restarted.close()
})

it('does not restore active import permissions belonging to a different account', async () => {
  onlineManager.setOnline(false)
  jest.mocked(useStorageStrategy).mockReturnValue({ isAuthenticated: true, isLoaded: true, isPremium: false } as never)
  await AsyncStorage.setItem('imports:free-access:user-id', JSON.stringify({ userId: 'other-account', imports: [activeSlot] }))
  jest.mocked(listRecipeDocuments).mockResolvedValue([localImport])
  const view = await importHook(() => useRecipeDocuments())
  await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
  expect(view.result.current.data).toEqual([])
  await view.close()
})

it('keeps Free usage consistent with saved active slots when the server is unreachable', async () => {
  onlineManager.setOnline(false)
  jest.mocked(useStorageStrategy).mockReturnValue({ isAuthenticated: true, isLoaded: true, isPremium: false } as never)
  await AsyncStorage.setItem('imports:free-access:user-id', JSON.stringify({ userId: 'user-id', imports: [activeSlot] }))
  jest.mocked(getRecipeDocumentUsageSummary).mockResolvedValue({ totalCount: 2, totalBytes: 246 })
  const view = await importHook(() => useRecipeDocumentUsageSummary({ mode: 'auth' }))
  await waitFor(() => expect(view.result.current.data).toEqual({ totalCount: 1, totalBytes: 123 }))
  await view.close()
})

it('loads the import library offline and refetches cloud data immediately on reconnect even while fresh', async () => {
  onlineManager.setOnline(false)
  jest.mocked(listRecipeDocuments).mockResolvedValue([{ id: 'cached-import' }] as never)
  jest.mocked(listPendingLocalRecipeDocuments).mockResolvedValue([])
  jest.mocked(listCloudRecipeDocumentsPage).mockReset().mockResolvedValue({ items: [{ id: 'server-import' }], nextCursor: null } as never)
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 600_000, gcTime: 0, retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = await renderHook(() => useRecipeDocuments(), { wrapper })
  await waitFor(() => expect(view.result.current.data).toEqual([{ id: 'cached-import' }]))
  expect(listCloudRecipeDocumentsPage).not.toHaveBeenCalled()
  await act(async () => { onlineManager.setOnline(true) })
  await waitFor(() => expect(view.result.current.data).toEqual([{ id: 'server-import' }]))
  expect(listCloudRecipeDocumentsPage).toHaveBeenCalledTimes(1)
  await view.unmount()
  queryClient.clear()
})

describe('useUpdateRecipeDocumentTitle', () => {
  beforeEach(() => {
    mockGetRecipeDocument.mockReset().mockResolvedValue({ id: 'local-id', cloudId: 'cloud-id' })
    mockGetRecipeDocumentByCloudId.mockReset()
    mockUpdateRecipeDocumentTitle.mockReset().mockResolvedValue(undefined)
    mockUpdateCloudRecipeDocumentTitle.mockReset().mockResolvedValue(undefined)
  })

  it('updates the cloud record and then its local mirror for a synced import', async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { gcTime: 0 },
        queries: { retry: false },
      },
    })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = await renderHook(() => useUpdateRecipeDocumentTitle(), { wrapper })
    const detailKey = ['recipes', 'documents', 'cloud', 'user-id', 'cloud-id', 'all']
    queryClient.setQueryData(detailKey, { id: 'local-id', title: 'Old import name' })

    await act(async () => {
      await result.current.mutateAsync({ id: 'cloud-id', title: 'New import name' })
    })

    expect(mockUpdateCloudRecipeDocumentTitle).toHaveBeenCalledWith({
      id: 'cloud-id',
      title: 'New import name',
    })
    expect(mockUpdateRecipeDocumentTitle).toHaveBeenCalledWith({
      id: 'local-id',
      title: 'New import name',
    })
    expect(queryClient.getQueryData(detailKey)).toEqual({
      id: 'local-id',
      title: 'New import name',
    })
    unmount()
    queryClient.clear()
  })

  it('renames an unsynced local import while offline without pausing its mutation', async () => {
    onlineManager.setOnline(false)
    mockGetRecipeDocument.mockResolvedValue({ id: 'local-id', cloudId: null })
    const queryClient = new QueryClient({ defaultOptions: { mutations: { gcTime: 0 }, queries: { gcTime: 0 } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const view = await renderHook(() => useUpdateRecipeDocumentTitle(), { wrapper })
    await act(async () => { await view.result.current.mutateAsync({ id: 'local-id', title: 'Offline rename' }) })
    expect(mockUpdateRecipeDocumentTitle).toHaveBeenCalledWith({ id: 'local-id', title: 'Offline rename' })
    expect(mockUpdateCloudRecipeDocumentTitle).not.toHaveBeenCalled()
    await view.unmount()
    queryClient.clear()
  })
})
