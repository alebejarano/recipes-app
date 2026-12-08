// src/features/recipes/hooks/useCreateRecipe.ts
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Platform } from 'react-native'

import { useAnalyticsCapture } from '@/features/analytics/events'
import { useAuth } from '@/features/auth/context/AuthContext'
import { useStorageStrategy } from '@/features/storage/context/StorageStrategyContext'
import { useStorageDataMode, type StorageScreenMode } from '@/features/storage/hooks/useStorageDataMode'
import { getErrorCategory, logOperationalEvent } from '@/lib/productionLogger'
import type { RecipeFormSubmitValues } from '../components/RecipeForm'
import { createRecipe, ensureCloudRecipeImageUrl } from '../api/recipesRepo'
import { createLocalRecipe, markLocalRecipeSynced } from '../storage/localRecipesStorage'
import { triggerRecipeSync } from '../sync/recipeSync'

export function useCreateRecipe(mode: StorageScreenMode = 'auth') {
  const qc = useQueryClient()
  const captureAnalyticsEvent = useAnalyticsCapture()
  const { user } = useAuth()
  const { cloudSyncEnabled, isPremium } = useStorageStrategy()
  const { shouldUseLocalData } = useStorageDataMode(mode)

  return useMutation({
    networkMode: 'always',
    mutationFn: async (input: RecipeFormSubmitValues) => {
      // The durable row is also the outbox entry. Persist its entity ID and
      // complete payload before any request, including image upload.
      const local = await createLocalRecipe(input, { plan: isPremium ? 'premium' : 'free', ownerUserId: user?.id ?? null })
      // Native saves finish with SQLite. The worker owns all cloud requests.
      if (Platform.OS !== 'web' || shouldUseLocalData || !cloudSyncEnabled || !user) return local
      try {
        const recipe = await createRecipe({
          ...input, imageUrl: await ensureCloudRecipeImageUrl(local.imageUrl),
          clientId: local.id, clientVersion: 1, ownerUserId: user.id,
        })
        await markLocalRecipeSynced({
          localId: local.id, ownerUserId: user.id, cloudId: recipe.id,
          uploadedVersion: Math.min(1, recipe.creationVersion),
        })
        return recipe
      } catch (error) {
        // The recipe is already saved. Keep every failed cloud attempt queued
        // with that same ID rather than create a second "fallback" record.
        logOperationalEvent('sync_retry_failed', {
          operation: 'create_recipe', entity: 'recipe', category: getErrorCategory(error), queued: true,
        })
        return local
      }
    },
    onSuccess: (recipe) => {
      captureAnalyticsEvent('recipe_created', {
        source: 'manual',
        storage_mode: 'clientId' in recipe ? 'cloud' : 'local',
      })

      qc.invalidateQueries({ queryKey: ['recipes', 'list'] })
      qc.invalidateQueries({ queryKey: ['recipes', 'local'] })
      qc.invalidateQueries({ queryKey: ['recipes', 'documents', 'usage'] })
      void triggerRecipeSync().then(() => {
        void qc.invalidateQueries({ queryKey: ['recipes', 'list'] })
        void qc.invalidateQueries({ queryKey: ['recipes', 'local'] })
      })
    },
  })
}
