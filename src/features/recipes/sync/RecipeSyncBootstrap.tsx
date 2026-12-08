import { useEffect } from 'react'
import { AppState } from 'react-native'
import { onlineManager, useQueryClient } from '@tanstack/react-query'

import { triggerFolderSync } from '@/features/folders/sync/folderSync'
import { triggerNoteSync } from '@/features/notes/sync/noteSync'
import { useStorageStrategy } from '@/features/storage/context/StorageStrategyContext'
import { triggerRecipeSync } from '@/features/recipes/sync/recipeSync'
import { triggerShoppingListSync } from '@/features/shopping-list/sync/shoppingListSync'
import { useShoppingListStore } from '@/features/shopping-list/store/useShoppingListStore'
import { resetSyncBackoff, setSyncActive, subscribeSyncCompletion } from '@/features/sync/syncRunner'
import { useAuth } from '@/features/auth/context/AuthContext'

const SYNC_POLL_INTERVAL_MS = 30_000

export default function RecipeSyncBootstrap() {
  const { cloudSyncEnabled, isAuthenticated } = useStorageStrategy()
  const { user } = useAuth()
  const queryClient = useQueryClient()

  useEffect(() => {
    let appIsActive = AppState.currentState === 'active'
    const canSync = () => cloudSyncEnabled && isAuthenticated &&
      onlineManager.isOnline() && appIsActive
    const unsubscribeCompletion = subscribeSyncCompletion((scope) => {
      // Automatic backoff retries also publish pulls to SQLite readers.
      if (scope === 'shopping-list') {
        void useShoppingListStore.getState().refreshFromStorage()
      } else {
        void queryClient.invalidateQueries({ queryKey: [scope, 'local'] })
      }
      if (scope === 'recipes') {
        void queryClient.invalidateQueries({ queryKey: ['recipes', 'documents'] })
        void queryClient.invalidateQueries({ queryKey: ['recipes', 'imports', 'managed'] })
      }
    })
    const sync = () => {
      if (!canSync()) return
      void Promise.all([triggerRecipeSync(), triggerNoteSync(), triggerFolderSync(), triggerShoppingListSync()])
    }
    const resume = () => {
      setSyncActive(canSync())
      if (canSync()) { resetSyncBackoff(); sync() }
    }
    resume()

    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      appIsActive = nextState === 'active'
      resume()
    })
    const unsubscribe = onlineManager.subscribe(resume)

    const intervalId = setInterval(() => {
      sync()
    }, SYNC_POLL_INTERVAL_MS)

    return () => {
      appStateSubscription.remove()
      unsubscribe()
      unsubscribeCompletion()
      setSyncActive(false)
      clearInterval(intervalId)
    }
  }, [cloudSyncEnabled, isAuthenticated, queryClient, user?.id])

  return null
}
