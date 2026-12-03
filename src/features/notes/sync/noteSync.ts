import AsyncStorage from '@react-native-async-storage/async-storage'

import { createNote, deleteNoteById, listNotes, updateNote } from '@/features/notes/api/notesRepo'
import {
  listDirtyLocalNoteRowsForSync,
  markLocalNoteSynced,
  mergeCloudNotesIntoLocal,
  purgeLocalNoteRow,
  type LocalNoteSyncRow,
} from '@/features/notes/storage/localNotesStorage'
import { supabase } from '@/lib/supabase'
import { getErrorCategory, logOperationalEvent } from '@/lib/productionLogger'

let syncInFlight: Promise<void> | null = null
let syncRequested = false
const PLAN_KEY_PREFIX = 'subscription:plan:user:'

async function hasPremiumSyncAccess(userId: string) {
  return (await AsyncStorage.getItem(`${PLAN_KEY_PREFIX}${userId}`)) === 'premium'
}

function toUpdateInput(row: LocalNoteSyncRow) {
  return {
    title: row.title ?? '',
    content: row.content ?? '',
    pinnedAt: row.pinnedAt ?? null,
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

async function runNoteSync() {
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error

  const userId = data.session?.user?.id
  if (!userId) return
  if (!(await hasPremiumSyncAccess(userId))) return

  const dirtyRows = await listDirtyLocalNoteRowsForSync()
  let noteSyncSuccessCount = 0
  let noteSyncFailureCount = 0
  if (dirtyRows.length > 0) {
    logOperationalEvent('sync_retry_started', {
      operation: 'sync_notes',
      entity: 'note',
      pending_count: dirtyRows.length,
    })
  }

  for (const row of dirtyRows) {
    if (!(await hasPremiumSyncAccess(userId))) return
    if (row.ownerUserId !== userId) continue

    try {
      if (row.deletedAt) {
        if (row.cloudId) {
          try {
            await deleteNoteById(row.cloudId)
          } catch (deleteError) {
            if (!isDeleteAlreadyAppliedError(deleteError)) throw deleteError
          }
        }
        await purgeLocalNoteRow({
          localId: row.id,
          ownerUserId: userId,
          cloudId: row.cloudId,
          uploadedVersion: row.version,
        })
        noteSyncSuccessCount += 1
        continue
      }

      const input = toUpdateInput(row)
      if (row.cloudId) {
        await updateNote(row.cloudId, input)
        await markLocalNoteSynced({
          localId: row.id,
          ownerUserId: userId,
          cloudId: row.cloudId,
          uploadedVersion: row.version,
        })
        noteSyncSuccessCount += 1
      } else {
        const created = await createNote(input)
        await markLocalNoteSynced({
          localId: row.id,
          ownerUserId: userId,
          cloudId: created.id,
          uploadedVersion: row.version,
        })
        noteSyncSuccessCount += 1
      }
    } catch (rowError) {
      noteSyncFailureCount += 1
      if (isConnectivityError(rowError)) {
        logOperationalEvent('sync_retry_failed', {
          operation: 'sync_notes',
          entity: 'note',
          category: getErrorCategory(rowError),
          pending_count: dirtyRows.length,
          success_count: noteSyncSuccessCount,
          failure_count: noteSyncFailureCount,
        })
        return
      }
      continue
    }
  }
  if (dirtyRows.length > 0) {
    logOperationalEvent('sync_retry_succeeded', {
      operation: 'sync_notes',
      entity: 'note',
      pending_count: dirtyRows.length,
      success_count: noteSyncSuccessCount,
      failure_count: noteSyncFailureCount,
    })
  }

  try {
    const cloudNotes = await listNotes({ limit: 1000 })
    // A cancellation may land while this request is in flight. A restricted
    // Free response is not an authoritative deletion list for local notes.
    if (!(await hasPremiumSyncAccess(userId))) return
    await mergeCloudNotesIntoLocal({
      ownerUserId: userId,
      cloudNotes,
    })
  } catch (pullError) {
    if (isConnectivityError(pullError)) return
    throw pullError
  }
}

export function triggerNoteSync() {
  syncRequested = true
  if (syncInFlight) return syncInFlight

  syncInFlight = (async () => {
    try {
      do {
        syncRequested = false
        await runNoteSync().catch((error) => {
          logOperationalEvent('sync_retry_failed', {
            operation: 'sync_notes',
            entity: 'note',
            category: getErrorCategory(error),
          })
        })
      } while (syncRequested)
    } finally {
      syncInFlight = null
    }
  })()

  return syncInFlight
}
