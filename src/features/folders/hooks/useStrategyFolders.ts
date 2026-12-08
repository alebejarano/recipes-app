import { useIsOnline } from '@/lib/useIsOnline'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { Folder } from '@/features/folders/api/foldersCloudRepo'
import {
  createFolderForStrategy,
  deleteFolderForStrategy,
  listFoldersForStrategy,
  resolveFolderStorageTarget,
  updateFolderForStrategy,
} from '@/features/folders/services/foldersService'
import { useEntitlements } from '@/features/subscription/hooks/useEntitlements'
import { useAuth } from '@/features/auth/context/AuthContext'
import { useStorageStrategy } from '@/features/storage/context/StorageStrategyContext'
import { useStorageDataMode } from '@/features/storage/hooks/useStorageDataMode'
import type { StorageScreenMode } from '@/features/storage/hooks/useStorageDataMode'
import { useLocalFoldersList, useCreateLocalFolder, useUpdateLocalFolder, useDeleteLocalFolder } from '@/features/folders/hooks/useLocalFolders'

function getErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const value = (error as { message?: unknown }).message
    if (typeof value === 'string') return value
  }
  return ''
}

function isConnectivityError(error: unknown) {
  const message = getErrorMessage(error).toLowerCase()
  return (
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('socket') ||
    message.includes('abort') ||
    message.includes('unknownhost') ||
    message.includes('unable to resolve host') ||
    message.includes('no address associated with hostname')
  )
}

export function useStrategyFoldersList(
  mode: StorageScreenMode = 'auth',
  params?: { limit?: number; search?: string }
) {
  const online = useIsOnline()
  const { user } = useAuth()
  const { canUseCloudSync } = useEntitlements()
  const { cloudSyncEnabled } = useStorageStrategy()
  const { isStorageModeReady, shouldUseLocalData } = useStorageDataMode(mode)
  const target = resolveFolderStorageTarget({ mode, canUseCloudSync })
  const cloudQuery = useQuery<Folder[]>({
    queryKey: ['folders', target, 'list', user?.id ?? 'guest', params?.limit ?? 200, params?.search ?? ''],
    queryFn: () => listFoldersForStrategy({ mode, canUseCloudSync }, params),
    enabled: isStorageModeReady && !shouldUseLocalData,
  })
  const localQuery = useLocalFoldersList()
  const shouldFallbackToLocal = cloudSyncEnabled && isConnectivityError(cloudQuery.error)
  const shouldReadLocal = shouldUseLocalData || !online || shouldFallbackToLocal

  // Keep the on-device folder cache visible while a cloud list is loading or
  // failing. This matches recipes and notes, and prevents a remount offline
  // from temporarily replacing folders with an empty cloud response.
  if (!shouldUseLocalData && cloudSyncEnabled && !cloudQuery.data && (localQuery.data?.length ?? 0) > 0) {
    return localQuery
  }
  return shouldReadLocal ? localQuery : cloudQuery
}

export function useStrategyCreateFolder(mode: StorageScreenMode = 'auth') {
  const online = useIsOnline()
  const qc = useQueryClient()
  const { canUseCloudSync } = useEntitlements()
  const target = resolveFolderStorageTarget({ mode, canUseCloudSync })
  const cloudMutation = useMutation({
    mutationFn: (input: { name: string; emoji?: string | null }) =>
      createFolderForStrategy({ mode, canUseCloudSync }, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folders', target, 'list'] })
      qc.invalidateQueries({ queryKey: ['recipes', 'list'] })
    },
  })
  const localMutation = useCreateLocalFolder()

  return (target === 'local' || !online)
    ? localMutation
    : {
        ...cloudMutation,
        mutateAsync: async (input: Parameters<typeof cloudMutation.mutateAsync>[0]) => {
          try {
            return await cloudMutation.mutateAsync(input)
          } catch (error) {
            if (!canUseCloudSync || !isConnectivityError(error)) throw error
            return localMutation.mutateAsync(input)
          }
        },
      }
}

export function useStrategyUpdateFolder(mode: StorageScreenMode = 'auth') {
  const online = useIsOnline()
  const qc = useQueryClient()
  const { canUseCloudSync } = useEntitlements()
  const target = resolveFolderStorageTarget({ mode, canUseCloudSync })
  const cloudMutation = useMutation({
    mutationFn: (input: { id: string; name: string; emoji?: string | null }) =>
      updateFolderForStrategy({ mode, canUseCloudSync }, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folders', target, 'list'] })
      qc.invalidateQueries({ queryKey: ['recipes', 'list'] })
      qc.invalidateQueries({ queryKey: ['recipes', 'detail'] })
    },
  })
  const localMutation = useUpdateLocalFolder()

  return (target === 'local' || !online)
    ? localMutation
    : {
        ...cloudMutation,
        mutateAsync: async (input: Parameters<typeof cloudMutation.mutateAsync>[0]) => {
          try {
            return await cloudMutation.mutateAsync(input)
          } catch (error) {
            if (!canUseCloudSync || !isConnectivityError(error)) throw error
            return localMutation.mutateAsync(input)
          }
        },
      }
}

export function useStrategyDeleteFolder(mode: StorageScreenMode = 'auth') {
  const online = useIsOnline()
  const qc = useQueryClient()
  const { canUseCloudSync } = useEntitlements()
  const target = resolveFolderStorageTarget({ mode, canUseCloudSync })
  const cloudMutation = useMutation({
    mutationFn: (folderId: string) =>
      deleteFolderForStrategy({ mode, canUseCloudSync }, folderId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folders', target, 'list'] })
      qc.invalidateQueries({ queryKey: ['recipes'] })
    },
  })
  const localMutation = useDeleteLocalFolder()

  return useMemo(
    () => ({
      mutateAsync: async (folderId: string) => {
        if (target === 'local' || !online) return localMutation.mutateAsync(folderId)
        try {
          return await cloudMutation.mutateAsync(folderId)
        } catch (error) {
          if (!canUseCloudSync || !isConnectivityError(error)) throw error
          return localMutation.mutateAsync(folderId)
        }
      },
      isPending: (target === 'local' || !online) ? localMutation.isPending : cloudMutation.isPending || localMutation.isPending,
      isError: (target === 'local' || !online) ? localMutation.isError : cloudMutation.isError && !isConnectivityError(cloudMutation.error),
    }),
    [canUseCloudSync, cloudMutation, localMutation, target, online]
  )
}
