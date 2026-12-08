import { onlineManager } from '@tanstack/react-query'
import { createSyncRunner } from '@/features/sync/syncRunner'
import AsyncStorage from '@react-native-async-storage/async-storage'
import type { CreateRecipeInput } from '@/features/recipes/api/recipesRepo'
import {
  createRecipe,
  cancelRecipeCreation,
  deleteRecipeById,
  ensureCloudRecipeImageUrl,
  listRecipes,
  updateRecipe,
} from '@/features/recipes/api/recipesRepo'
import { uploadPremiumImport } from '@/features/recipes/api/importsRepo'
import {
  CLOUD_RECIPE_DOCUMENTS_PAGE_SIZE,
  getActiveImportDownloadUrl,
  listCloudRecipeDocumentsPage,
  listDeletedCloudRecipeDocumentIds,
} from '@/features/recipes/api/recipeDocumentsCloudRepo'
import {
  listDirtyLocalRecipeRowsForSync,
  listLocalRecipeRowsForImageRepair,
  mergeCloudRecipesIntoLocal,
  markLocalRecipeSynced,
  purgeLocalRecipeRow,
  type LocalRecipeSyncRow,
} from '@/features/recipes/storage/localRecipesStorage'
import {
  getRecipeDocumentByCloudId,
  getRecipeDocument,
  deleteRecipeDocument,
  listRecipeDocuments,
  listDirtyLocalRecipeDocumentRowsForSync,
  markLocalRecipeDocumentSynced,
  recordLocalRecipeDocumentSyncFailure,
  restoreCloudRecipeDocument,
  updateRecipeDocumentTitle,
} from '@/features/recipes/storage/recipeDocumentStorage'
import { runRecipeDocumentOperation } from '@/features/recipes/services/recipeDocumentOperations'
import { normalizeMealTimes } from '@/features/recipes/types/mealTimes'
import { supabase } from '@/lib/supabase'
import { getErrorCategory, logOperationalEvent } from '@/lib/productionLogger'

let syncRequested = false
const PLAN_KEY_PREFIX = 'subscription:plan:user:'

async function hasPremiumSyncAccess(userId: string) {
  return (await AsyncStorage.getItem(`${PLAN_KEY_PREFIX}${userId}`)) === 'premium'
}

function parseStringList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item) => {
        if (typeof item === 'string') return item.trim()
        if (item && typeof item === 'object' && 'name' in item) {
          const value = (item as { name?: unknown }).name
          return typeof value === 'string' ? value.trim() : ''
        }
        return ''
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function parseIngredients(raw: string) {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map((item) => {
      if (typeof item === 'string') return { kind: 'ingredient' as const, quantity: '', unit: '', name: item.trim(), notes: '' }
      const value = item as { kind?: unknown; quantity?: unknown; unit?: unknown; name?: unknown; notes?: unknown }
      return {
        kind: value.kind === 'section' ? ('section' as const) : ('ingredient' as const),
        quantity: typeof value.quantity === 'string' ? value.quantity.trim() : '',
        unit: typeof value.unit === 'string' ? value.unit.trim() : '',
        name: typeof value.name === 'string' ? value.name.trim() : '',
        notes: typeof value.notes === 'string' ? value.notes.trim() : '',
      }
    }).filter((item) => item.name)
  } catch {
    return []
  }
}

function inferImportMimeType(fileName: string) {
  const lower = fileName.trim().toLowerCase()
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return 'application/octet-stream'
}

async function toCreateOrUpdateInput(row: LocalRecipeSyncRow): Promise<CreateRecipeInput> {
  return {
    clientId: row.id,
    clientVersion: row.version,
    ownerUserId: row.ownerUserId ?? '',
    title: row.title,
    subtitle: row.subtitle,
    description: row.description,
    emoji: row.emoji,
    imageUrl: await ensureCloudRecipeImageUrl(row.imageUrl),
    ingredients: parseIngredients(row.ingredientsJson),
    steps: row.stepsText
      ? row.stepsText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [],
    folders: parseStringList(row.foldersJson),
    mealTimes: normalizeMealTimes(parseStringList(row.mealTimesJson)),
    prepTimeMinutes: row.prepTimeMinutes,
    cookTimeMinutes: row.cookTimeMinutes,
    servings: row.servings,
  }
}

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

function isDeleteAlreadyAppliedError(error: unknown) {
  const message = getErrorMessage(error).toLowerCase()
  return message.includes('not found') || message.includes('no rows')
}

export type PendingImportSyncResult = {
  pendingCount: number
  syncedCount: number
  failedCount: number
}

/**
 * Uploads the actual bytes for locally queued imports. The strict mode is
 * used during a Premium upgrade so it cannot be reported as backed up until
 * every import has a cloud record and storage object.
 */
export async function syncPendingRecipeDocuments(
  userId: string,
  options: { throwOnFailure?: boolean } = {}
): Promise<PendingImportSyncResult> {
  const dirtyDocuments = (await listDirtyLocalRecipeDocumentRowsForSync()).filter(
    (document) => document.ownerUserId === userId
  )
  let syncedCount = 0
  let failedCount = 0

  if (dirtyDocuments.length > 0) {
    logOperationalEvent('sync_retry_started', {
      operation: 'sync_imports',
      entity: 'import',
      pending_count: dirtyDocuments.length,
    })
  }

  for (const queued of dirtyDocuments) {
    if (!onlineManager.isOnline()) throw new Error('Network unavailable')
    let connectivityFailure = false
    await runRecipeDocumentOperation(userId, async () => {
      // Re-read after obtaining the operation lock: a queued upload may have
      // been deleted or completed while another operation was in flight.
      const document = await getRecipeDocument(queued.id)
      if (!document || document.cloudId) return
      try {
        const result = await uploadPremiumImport({
          uri: document.fileUri,
          fileName: document.fileName,
          mimeType: inferImportMimeType(document.fileName),
          title: document.title,
        })
        if (!result.document?.id) throw new Error('Import upload completed without a cloud document id.')
        await markLocalRecipeDocumentSynced({ localId: document.id, ownerUserId: userId, cloudId: result.document.id })
        syncedCount += 1
      } catch (error) {
        const duplicate = error as Error & { code?: string; duplicate?: { id: string | null } | null }
        if (duplicate.code === 'duplicate_import' && duplicate.duplicate?.id) {
          await markLocalRecipeDocumentSynced({ localId: document.id, ownerUserId: userId, cloudId: duplicate.duplicate.id })
          syncedCount += 1
          return
        }
        failedCount += 1
        await recordLocalRecipeDocumentSyncFailure({
          localId: document.id,
          message: getErrorMessage(error) || 'Import upload failed. Keep this file on this device and retry.',
        })
        connectivityFailure = isConnectivityError(error)
      }
    })
    if (connectivityFailure) break
  }

  const result = { pendingCount: dirtyDocuments.length, syncedCount, failedCount }
  if (failedCount > 0) {
    logOperationalEvent('sync_retry_failed', {
      operation: 'sync_imports',
      entity: 'import',
      pending_count: result.pendingCount,
      success_count: result.syncedCount,
      failure_count: result.failedCount,
    })
    if (options.throwOnFailure) {
      throw new Error(
        `${failedCount} import${failedCount === 1 ? '' : 's'} could not be backed up. Keep the file on this device and try again.`
      )
    }
  } else if (dirtyDocuments.length > 0) {
    logOperationalEvent('sync_retry_succeeded', {
      operation: 'sync_imports',
      entity: 'import',
      pending_count: result.pendingCount,
      success_count: result.syncedCount,
      failure_count: 0,
    })
  }

  return result
}

/**
 * Cache the bytes, not just cloud metadata. Signed URLs expire and cannot be
 * renewed in airplane mode, so Premium imports must be downloaded as part of
 * the normal account sync on every device.
 */
async function cacheCloudRecipeDocuments(userId: string) {
  let cursor: { createdAt: string; id: string } | null = null
  let downloadFailure: unknown

  do {
    if (!onlineManager.isOnline()) return
    const page = await listCloudRecipeDocumentsPage({
      cursor,
      limit: CLOUD_RECIPE_DOCUMENTS_PAGE_SIZE,
    })

    for (const document of page.items) {
      if (!onlineManager.isOnline()) return
      if (!(await hasPremiumSyncAccess(userId))) return
      await runRecipeDocumentOperation(userId, async () => {
        const existingDocument = await getRecipeDocumentByCloudId(document.id)
        if (existingDocument) {
          const remoteTitle = document.title?.trim()
          if (remoteTitle && remoteTitle !== existingDocument.title?.trim()) {
            await updateRecipeDocumentTitle({ id: existingDocument.id, title: remoteTitle })
          }
          return
        }
        try {
          await restoreCloudRecipeDocument({
            cloudId: document.id,
            title: document.title,
            fileName: document.fileName,
            bytes: document.fileSize,
            createdAt: document.createdAt,
            // Resolve access inside the lock. A stale list page must not
            // restore an import deleted while it was waiting in the queue.
            signedUrl: await getActiveImportDownloadUrl(document.id),
            plan: 'premium',
            ownerUserId: userId,
          })
        } catch (error) {
          if (isConnectivityError(error)) throw error
          downloadFailure = error
          logOperationalEvent('sync_retry_failed', { operation: 'cache_import', entity: 'import', category: getErrorCategory(error) })
        }
      })
    }

    cursor = page.nextCursor
  } while (cursor)

  if (!onlineManager.isOnline()) return
  const mirrors = (await listRecipeDocuments()).filter((document) => document.cloudId)
  const deletedIds = new Set(await listDeletedCloudRecipeDocumentIds(
    [...new Set(mirrors.map((document) => document.cloudId!))]
  ))
  for (const document of mirrors) {
    if (document.cloudId && deletedIds.has(document.cloudId)) {
      await runRecipeDocumentOperation(userId, () => deleteRecipeDocument(document.id))
    }
  }
  if (downloadFailure) throw downloadFailure
}

async function runRecipeSync() {
  if (!onlineManager.isOnline()) return
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error

  const userId = data.session?.user?.id
  if (!userId) return
  if (!(await hasPremiumSyncAccess(userId))) return

  // Finish outbound imports first so their local-to-cloud identity is linked
  // before the incoming file cache can see the newly uploaded cloud record.
  const importSync = await syncPendingRecipeDocuments(userId)
  // A bad recipe edit must not prevent the independent file cache from
  // downloading imports that the user will need in airplane mode.
  const results = await Promise.allSettled([
    syncRecipeData(userId),
    cacheCloudRecipeDocuments(userId),
  ])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
  if (importSync.failedCount > 0) throw new Error('Pending imports could not be synchronized')
}

async function syncRecipeData(userId: string) {
  const dirtyRows = await listDirtyLocalRecipeRowsForSync()
  let recipeSyncSuccessCount = 0
  let recipeSyncFailureCount = 0
  if (dirtyRows.length > 0) {
    logOperationalEvent('sync_retry_started', {
      operation: 'sync_recipes',
      entity: 'recipe',
      pending_count: dirtyRows.length,
    })
  }

  for (const row of dirtyRows) {
    if (!onlineManager.isOnline()) return
    if (!(await hasPremiumSyncAccess(userId))) return
    if (row.ownerUserId !== userId) continue

    try {
      if (row.deletedAt) {
        if (row.cloudId) {
          try {
            await deleteRecipeById(row.cloudId)
          } catch (deleteError) {
            if (!isDeleteAlreadyAppliedError(deleteError)) throw deleteError
          }
        } else {
          // A previous create may have committed even though its response
          // never arrived. Cancel the durable identity before purging locally.
          await cancelRecipeCreation(row.id, userId)
        }
        await purgeLocalRecipeRow({
          localId: row.id,
          ownerUserId: userId,
          cloudId: row.cloudId ?? null,
          uploadedVersion: row.version,
        })
        recipeSyncSuccessCount += 1
        continue
      }

      const input = await toCreateOrUpdateInput(row)
      if (row.cloudId) {
        await updateRecipe(row.cloudId, input)
        await markLocalRecipeSynced({
          localId: row.id,
          ownerUserId: userId,
          cloudId: row.cloudId,
          uploadedVersion: row.version,
        })
        recipeSyncSuccessCount += 1
      } else {
        const created = await createRecipe(input)
        await markLocalRecipeSynced({
          localId: row.id,
          ownerUserId: userId,
          cloudId: created.id,
          uploadedVersion: Math.min(row.version, created.creationVersion),
        })
        if (created.creationVersion < row.version) syncRequested = true
        recipeSyncSuccessCount += 1
      }
    } catch (rowError) {
      recipeSyncFailureCount += 1
      if (isConnectivityError(rowError)) {
        logOperationalEvent('sync_retry_failed', {
          operation: 'sync_recipes',
          entity: 'recipe',
          category: getErrorCategory(rowError),
          pending_count: dirtyRows.length,
          success_count: recipeSyncSuccessCount,
          failure_count: recipeSyncFailureCount,
        })
        throw rowError
      }
      // Keep dirty row for retry later; continue syncing other rows.
      continue
    }
  }
  if (dirtyRows.length > 0) {
    logOperationalEvent('sync_retry_succeeded', {
      operation: 'sync_recipes',
      entity: 'recipe',
      pending_count: dirtyRows.length,
      success_count: recipeSyncSuccessCount,
      failure_count: recipeSyncFailureCount,
    })
  }

  if (recipeSyncFailureCount > 0) throw new Error('Pending recipes could not be synchronized')

  if (!onlineManager.isOnline()) return
  const cloudRecipes = await listRecipes({ limit: 1000 })
  if (!(await hasPremiumSyncAccess(userId))) return
  const cloudById = new Map(cloudRecipes.map((recipe) => [recipe.id, recipe]))
  const repairCandidates = await listLocalRecipeRowsForImageRepair(userId)

  for (const row of repairCandidates) {
    if (!row.cloudId || !row.imageUrl) continue

    const normalizedImageUrl = row.imageUrl.trim()
    if (!normalizedImageUrl || /^https?:\/\//i.test(normalizedImageUrl)) continue

    const cloudRecipe = cloudById.get(row.cloudId)
    const cloudImageUrl = cloudRecipe?.imageUrl?.trim() ?? ''
    if (cloudImageUrl && /^https?:\/\//i.test(cloudImageUrl)) continue

    try {
      const repairedImageUrl = await ensureCloudRecipeImageUrl(normalizedImageUrl)
      if (!repairedImageUrl) continue

      await updateRecipe(row.cloudId, {
        title: row.title,
        subtitle: row.subtitle,
        description: row.description,
        emoji: row.emoji,
        imageUrl: repairedImageUrl,
        ingredients: parseIngredients(row.ingredientsJson),
        steps: row.stepsText
          ? row.stepsText
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
          : [],
        folders: parseStringList(row.foldersJson),
        mealTimes: normalizeMealTimes(parseStringList(row.mealTimesJson)),
        prepTimeMinutes: row.prepTimeMinutes,
        cookTimeMinutes: row.cookTimeMinutes,
        servings: row.servings,
      })
    } catch (repairError) {
      if (isConnectivityError(repairError)) throw repairError
      continue
    }
  }

  if (!onlineManager.isOnline()) return
  const refreshedCloudRecipes = await listRecipes({ limit: 1000 })
  // Do not interpret a post-downgrade restricted response as cloud
  // deletions. Local recipes are the source of truth for Free access.
  if (!(await hasPremiumSyncAccess(userId))) return
  await mergeCloudRecipesIntoLocal({
    ownerUserId: userId,
    cloudRecipes: refreshedCloudRecipes,
  })
}

export const triggerRecipeSync = createSyncRunner(
  async () => {
    do {
      syncRequested = false
      await runRecipeSync()
    } while (syncRequested && onlineManager.isOnline())
  },
  (error) => logOperationalEvent('sync_retry_failed', {
    operation: 'sync_recipes', entity: 'recipe', category: getErrorCategory(error),
  }),
  'recipes'
)
