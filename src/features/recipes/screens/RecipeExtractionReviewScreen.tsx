import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Feather } from '@expo/vector-icons'
import { router } from 'expo-router'
import React, { useRef, useState } from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import Button from '@/components/Button'
import { createRecipeExtraction, getRecipeExtraction, type RecipeExtractionSource } from '@/features/recipes/api/recipeExtractionsRepo'
import { recipeSourceDescription } from '@/features/recipes/utils/recipeLinkImport'
import {
  createEmptyRecipeFormValues,
  type RecipeFormIngredient,
  type RecipeFormValues,
} from '@/features/recipes/components/RecipeForm'
import CreateRecipeScreen from '@/features/recipes/screens/CreateRecipeScreen'
import { useTranslation } from '@/localization'
import { createThemedStyles } from '@/styles/createStyles'

type RecipeExtractionReviewScreenProps = {
  extractionId: string
}

function failureMessage(t: (scope: string) => string, code?: string) {
  switch (code) {
    case 'recipe_not_found':
      return t('recipes.extraction.failureRecipeNotFound')
    case 'premium_required':
      return t('recipes.extraction.failurePremiumRequired')
    case 'monthly_credit_limit_reached':
      return t('recipes.extraction.failureMonthlyCreditLimit')
    case 'pdf_page_limit_exceeded':
      return t('recipes.extraction.failurePdfPageLimit')
    case 'pdf_page_count_unavailable':
      return t('recipes.extraction.failurePdfPageCountUnavailable')
    case 'provider_error':
      return t('recipes.extraction.failureProvider')
    case 'source_requires_full_access':
      return t('recipes.extraction.failurePaywall')
    case 'incomplete_recipe_source':
      return t('recipes.extraction.failureIncompleteLink')
    case 'unsafe_source_url':
      return t('recipes.extraction.invalidLink')
    case 'url_content_too_large':
      return t('recipes.extraction.failureLargeLink')
    case 'url_access_blocked':
    case 'url_fetch_failed':
    case 'url_redirect_limit':
    case 'unsupported_url_content':
      return t('recipes.extraction.failureLink')
    default:
      return t('recipes.extraction.reviewFailedBody')
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(text).filter(Boolean)
  if (typeof value === 'string') return value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
  return []
}

function ingredients(value: unknown): RecipeFormIngredient[] {
  if (!Array.isArray(value)) return createEmptyRecipeFormValues().ingredients

  const items = value.map((ingredient): RecipeFormIngredient => {
    if (typeof ingredient === 'string') {
      return { kind: 'ingredient', quantity: '', unit: '', name: ingredient.trim(), notes: '' }
    }
    const item = ingredient && typeof ingredient === 'object' ? ingredient as Record<string, unknown> : {}
    return {
      kind: item.kind === 'section' ? 'section' : 'ingredient',
      quantity: text(item.quantity),
      unit: text(item.unit),
      name: text(item.name) || text(item.ingredient),
      notes: text(item.notes),
    }
  }).filter((ingredient) => ingredient.name)

  return items.length ? items : createEmptyRecipeFormValues().ingredients
}

function buildInitialValues(recipe: Record<string, unknown>, source: RecipeExtractionSource | undefined,
  labels: { source: string; author: string; publication: string }): RecipeFormValues {
  return {
    ...createEmptyRecipeFormValues(),
    title: text(recipe.title),
    subtitle: text(recipe.subtitle),
    description: recipeSourceDescription(text(recipe.description), text(recipe.notes), source, labels),
    prepTimeMinutes: text(recipe.prep_time_minutes) || text(recipe.prepTimeMinutes),
    cookTimeMinutes: text(recipe.cook_time_minutes) || text(recipe.cookTimeMinutes),
    servings: text(recipe.servings),
    ingredients: ingredients(recipe.ingredients),
    steps: stringArray(recipe.instructions ?? recipe.steps).length
      ? stringArray(recipe.instructions ?? recipe.steps)
      : createEmptyRecipeFormValues().steps,
  }
}

export default function RecipeExtractionReviewScreen({ extractionId }: RecipeExtractionReviewScreenProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [isRetrying, setIsRetrying] = useState(false)
  const [retryError, setRetryError] = useState(false)
  const retryInFlight = useRef(false)
  const extractionQuery = useQuery({
    queryKey: ['recipe-extraction', extractionId],
    queryFn: () => getRecipeExtraction(extractionId),
    enabled: Boolean(extractionId),
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'queued' || status === 'processing' ? 2_000 : false
    },
  })

  const extraction = extractionQuery.data
  const initialValues = extraction?.recipe ? buildInitialValues(extraction.recipe, extraction.source, {
    source: t('recipes.extraction.sourceLabel'), author: t('recipes.extraction.authorLabel'), publication: t('recipes.extraction.publicationLabel'),
  }) : null
  const retry = async () => {
    if (retryInFlight.current || !extraction?.source?.url || !extraction.idempotencyKey) return
    retryInFlight.current = true
    setIsRetrying(true)
    setRetryError(false)
    try {
      const retried = await createRecipeExtraction({ sourceType: 'url', sourceUrl: extraction.source.url,
        idempotencyKey: extraction.idempotencyKey, retry: true })
      if (!retried) throw new Error('Recipe extraction unavailable')
      queryClient.setQueryData(['recipe-extraction', extractionId], retried)
    } catch { setRetryError(true) }
    finally { retryInFlight.current = false; setIsRetrying(false) }
  }

  if (extractionQuery.isLoading || extraction?.status === 'queued' || extraction?.status === 'processing') {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={styles.icon.color} />
          <Text style={styles.title}>{t('recipes.extraction.reviewLoadingTitle')}</Text>
          <Text style={styles.body}>{t('recipes.extraction.reviewLoadingBody')}</Text>
        </View>
      </SafeAreaView>
    )
  }

  if (extractionQuery.isError || !extraction || extraction.status === 'failed' || !initialValues) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
        <View style={styles.centered}>
          <Feather name="alert-circle" size={44} style={styles.icon} />
          <Text style={styles.title}>{t('recipes.extraction.reviewFailedTitle')}</Text>
          <Text style={styles.body}>{failureMessage(t, extraction?.failure?.code)}</Text>
          {retryError ? <Text selectable style={styles.body}>{t('recipes.extraction.linkRequestFailed')}</Text> : null}
          {extraction?.source?.type === 'url' ? <>
            {extraction.idempotencyKey && ['url_fetch_failed', 'provider_error', 'incomplete_recipe_source'].includes(extraction.failure?.code ?? '') ?
              <Button variant="primary" loading={isRetrying} onPress={() => void retry()}>{t('recipes.extraction.retryLink')}</Button> : null}
            <Button variant="secondary" disabled={isRetrying} onPress={() => router.replace({ pathname: '/(auth)/recipes/create', params: { entry: 'pdf' } })}>
              {t('recipes.extraction.scanFileInstead')}
            </Button>
          </> : null}
          <Button variant="secondary" size="md" onPress={() => router.back()}>
            {t('recipes.documentDetail.goBack')}
          </Button>
        </View>
      </SafeAreaView>
    )
  }

  const completedExtraction = extraction
  const missingFields = completedExtraction.missingFields
    .map((field) => t(`recipes.extraction.fields.${field}` as never))
    .filter(Boolean)
  const notice = missingFields.length
    ? t('recipes.extraction.partialNotice', { fields: missingFields.join(', ') })
    : t('recipes.extraction.reviewNotice')

  return (
    <CreateRecipeScreen
      entry="scratch"
      initialRecipeValues={initialValues}
      titleOverride={t('recipes.extraction.reviewTitle')}
      subtitleOverride={t('recipes.extraction.reviewSubtitle')}
      notice={notice}
    />
  )
}

const styles = createThemedStyles((theme) => ({
  safeArea: { flex: 1, backgroundColor: theme.colors.background },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing.md, padding: theme.spacing.xl },
  icon: { color: theme.colors.primary },
  title: { ...theme.textVariants.title, color: theme.colors.foreground, textAlign: 'center' },
  body: { ...theme.textVariants.body, color: theme.colors.mutedForeground, textAlign: 'center' },
}))
