import { supabase } from '@/lib/supabase'
import { fetchWithTimeout, FILE_READ_TIMEOUT_MS } from '@/lib/network'
import {
  IMPORT_ALLOWED_IMAGE_MIME_TYPES,
  RECIPE_IMAGE_MASTER_MAX_FILE_BYTES,
  RECIPE_IMAGE_MASTER_TOO_LARGE_MESSAGE,
} from '@/features/subscription/constants/limits'
import {
  normalizeMealTimes,
  resolveMealTimes,
  type RecipeMealTime,
} from '@/features/recipes/types/mealTimes'
import type { RecipeFormSubmitValues } from '../components/RecipeForm'

async function requireAuth() {
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error
  if (!data.session?.user) throw new Error('Not authenticated')
  return data.session.user
}

export type Recipe = {
  id: string
  userId: string
  clientId: string | null

  title: string
  subtitle: string | null
  description: string | null
  emoji: string | null
  imageUrl: string | null

  ingredients: RecipeIngredient[]
  steps: string[]
  folders: RecipeFolder[]
  mealTimes: RecipeMealTime[]
  mealTimesInferred?: boolean

  prepTimeMinutes: number | null
  cookTimeMinutes: number | null
  servings: number | null

  createdAt: string
  updatedAt: string
}

export type RecipeIngredient = {
  id: string
  kind: 'ingredient' | 'section'
  name: string
  quantity: string | null
  unit: string | null
  notes: string | null
  position: number
}

export type RecipeFolder = {
  id: string
  name: string
  emoji: string
}

type RecipeRow = {
  id: string
  user_id: string
  client_id: string | null
  title: string
  subtitle: string | null
  description: string | null
  emoji: string | null
  image_url: string | null
  steps_text: string | null
  prep_time_minutes: number | null
  cook_time_minutes: number | null
  servings: number | null
  created_at: string
  updated_at: string
  recipe_ingredients?: RecipeIngredientRow[] | null
  recipe_folders?: RecipeFolderJoinRow[] | null
  meal_times?: string[] | null
}

type RecipeIngredientRow = {
  id: string
  kind?: 'ingredient' | 'section' | null
  name: string
  quantity: string | null
  unit: string | null
  notes: string | null
  position: number
}

type RecipeFolderJoinRow = {
  folder: RecipeFolderRow | RecipeFolderRow[] | null
}

type RecipeFolderRow = {
  id: string
  name: string
  emoji: string | null
}

function mapIngredients(rows: RecipeIngredientRow[] | null | undefined): RecipeIngredient[] {
  if (!rows || rows.length === 0) return []
  return rows
    .map((row): RecipeIngredient => ({
      id: row.id,
      kind: row.kind === 'section' ? 'section' : 'ingredient',
      name: row.name,
      quantity: row.quantity ?? null,
      unit: row.unit ?? null,
      notes: row.notes ?? null,
      position: row.position ?? 0,
    }))
    .sort((a, b) => a.position - b.position)
}

function mapFolders(rows: RecipeFolderJoinRow[] | null | undefined): RecipeFolder[] {
  if (!rows || rows.length === 0) return []
  return rows
    .map((row) => {
      const folder = row.folder
      if (Array.isArray(folder)) return folder[0] ?? null
      return folder
    })
    .filter((folder): folder is RecipeFolderRow => Boolean(folder))
    .map((folder) => ({
      id: folder.id,
      name: folder.name,
      emoji: folder.emoji ?? '📁',
    }))
}

function parseStepsText(value: string | null): string[] {
  if (!value) return []
  const trimmed = value.trim()
  if (!trimmed) return []
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length ? lines : [trimmed]
}

function serializeSteps(steps: string[] | null | undefined): string | null {
  if (!steps) return null
  const normalized = steps.map((step) => step.trim()).filter(Boolean)
  return normalized.length ? normalized.join('\n') : null
}

function resolveRecipeMealTimes(input: {
  mealTimes?: readonly string[] | null
  title?: string | null
  subtitle?: string | null
  folders?: { name: string }[] | null
}): RecipeMealTime[] {
  return resolveMealTimes(input.mealTimes, {
    title: input.title,
    subtitle: input.subtitle,
    folders: input.folders,
  })
}

async function backfillRecipeMealTimesIfNeeded(
  recipe: Recipe,
  hadExplicitMealTimes = false
) {
  const inferredMealTimes = resolveRecipeMealTimes(recipe)
  if (hadExplicitMealTimes || inferredMealTimes.length === 0) {
    return recipe
  }

  recipe.mealTimes = inferredMealTimes
  recipe.mealTimesInferred = true

  try {
    await supabase
      .from('recipes')
      .update({ meal_times: inferredMealTimes })
      .eq('id', recipe.id)
  } catch {
    // Keep the inferred meal times in memory even if persistence fails.
  }

  return recipe
}

function mapRecipe(row: RecipeRow): Recipe {
  const folders = mapFolders(row.recipe_folders)
  return {
    id: row.id,
    userId: row.user_id,
    clientId: row.client_id ?? null,
    title: row.title,
    subtitle: row.subtitle,
    description: row.description,
    emoji: row.emoji ?? null,
    imageUrl: row.image_url ?? null,
    ingredients: mapIngredients(row.recipe_ingredients),
    steps: parseStepsText(row.steps_text),
    folders,
    mealTimes: normalizeMealTimes(row.meal_times),
    mealTimesInferred: false,
    prepTimeMinutes: row.prep_time_minutes,
    cookTimeMinutes: row.cook_time_minutes,
    servings: row.servings,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export type CreateRecipeInput = RecipeFormSubmitValues & {
  clientId: string
  clientVersion: number
  ownerUserId: string
}
export type RecipeCreationResult = Recipe & { creationVersion: number }
export type UpdateRecipeInput = RecipeFormSubmitValues

type UploadRecipeImageInput = {
  uri: string
  fileName?: string | null
  mimeType?: string | null
}

const RECIPE_IMAGES_BUCKET = 'recipe-images'
const ALLOWED_IMAGE_MIME_TYPES = new Set<string>(IMPORT_ALLOWED_IMAGE_MIME_TYPES)

function isRemoteUrl(uri: string) {
  return /^https?:\/\//i.test(uri)
}

export async function uploadRecipeImage(input: UploadRecipeImageInput): Promise<string> {
  const user = await requireAuth()
  const fileName = input.fileName?.trim() || input.uri.split('/').pop() || 'recipe.jpg'
  const ext = fileName.includes('.') ? fileName.split('.').pop() : 'jpg'
  const path = `${user.id}/${Date.now()}.${ext}`

  const response = await fetchWithTimeout(input.uri, {
    timeoutMs: FILE_READ_TIMEOUT_MS,
    timeoutMessage: 'Image read timed out',
    logOperation: 'read_recipe_image',
    logEntity: 'file',
  })
  if (!response.ok) {
    throw new Error(`Unable to read selected image (${response.status}).`)
  }
  const arrayBuffer = await response.arrayBuffer()
  const bytes = new Uint8Array(arrayBuffer)
  const normalizedMimeType = (input.mimeType ?? 'image/jpeg').toLowerCase()
  if (!ALLOWED_IMAGE_MIME_TYPES.has(normalizedMimeType)) {
    throw new Error('Unsupported file type. Use JPG or PNG.')
  }
  if (bytes.byteLength > RECIPE_IMAGE_MASTER_MAX_FILE_BYTES) {
    throw new Error(RECIPE_IMAGE_MASTER_TOO_LARGE_MESSAGE)
  }

  const { error: uploadError } = await supabase.storage
    .from(RECIPE_IMAGES_BUCKET)
    .upload(path, bytes, {
      contentType: normalizedMimeType,
      upsert: false,
    })

  if (uploadError) {
    const message = uploadError.message.toLowerCase()
    if (message.includes('permission') || message.includes('row-level security')) {
      throw new Error('Image uploads are not enabled for this account yet. Please try again after storage setup is updated.')
    }
    throw uploadError
  }

  const { data } = supabase.storage.from(RECIPE_IMAGES_BUCKET).getPublicUrl(path)
  if (!data?.publicUrl) throw new Error('Unable to get image URL')

  return data.publicUrl
}

export async function ensureCloudRecipeImageUrl(imageUrl: string | null | undefined): Promise<string | null> {
  const normalized = imageUrl?.trim() ?? ''
  if (!normalized) return null
  if (isRemoteUrl(normalized)) return normalized
  return uploadRecipeImage({ uri: normalized })
}

export async function createRecipe(input: CreateRecipeInput): Promise<RecipeCreationResult> {
  const user = await requireAuth()
  if (user.id !== input.ownerUserId) throw new Error('Your account changed. Please try again.')
  if (!input.clientId?.trim() || !Number.isSafeInteger(input.clientVersion) || input.clientVersion < 1) {
    throw new Error('Missing recipe creation identity')
  }
  const { data, error } = await supabase.rpc('create_recipe_idempotent', {
    p_user_id: user.id,
    p_client_id: input.clientId,
    p_client_version: input.clientVersion,
    p_recipe: {
      title: input.title,
      subtitle: input.subtitle,
      description: input.description,
      emoji: input.emoji,
      image_url: input.imageUrl,
      meal_times: resolveRecipeMealTimes({
        mealTimes: input.mealTimes,
        title: input.title,
        subtitle: input.subtitle,
        folders: (input.folders ?? []).map((name) => ({ name })),
      }),
      steps_text: serializeSteps(input.steps),
      prep_time_minutes: input.prepTimeMinutes,
      cook_time_minutes: input.cookTimeMinutes,
      servings: input.servings,
      ingredients: input.ingredients ?? [],
      folders: input.folders ?? [],
    },
  })
  if (error) throw error
  const result = data as { recipe?: RecipeRow; committed_version?: number } | null
  if (!result?.recipe?.id || result.recipe.user_id !== user.id ||
      !Number.isSafeInteger(result.committed_version) || (result.committed_version ?? 0) < 1) {
    throw new Error('Invalid recipe creation response')
  }
  return { ...mapRecipe(result.recipe), creationVersion: result.committed_version! }
}

export async function getRecipeById(id: string): Promise<Recipe> {
  const trimmedId = id.trim()
  if (!trimmedId) throw new Error('Missing recipe id')

  const { data, error } = await supabase
    .from('recipes')
    .select(
      `
        id,
        user_id,
        client_id,
        title,
        subtitle,
        description,
        emoji,
        image_url,
        meal_times,
        steps_text,
        prep_time_minutes,
        cook_time_minutes,
        servings,
        created_at,
        updated_at,
        recipe_ingredients:recipe_ingredients (
          id,
          kind,
          name,
          quantity,
          unit,
          notes,
          position
        ),
        recipe_folders:recipe_folders (
          folder:folders (
            id,
            name,
            emoji
          )
        )
    `
    )
    .eq('id', trimmedId)
    .single()

  if (error) throw error
  if (!data) throw new Error('Recipe not found')

  const recipeRow = data as RecipeRow
  return backfillRecipeMealTimesIfNeeded(
    mapRecipe(recipeRow),
    normalizeMealTimes(recipeRow.meal_times).length > 0
  )
}

/**
 * Optional helper if you want a list screen soon.
 */
export async function listRecipes(params?: {
  limit?: number
  search?: string
}): Promise<Recipe[]> {
  const limit = params?.limit ?? 50
  const search = params?.search?.trim()

  let query = supabase
    .from('recipes')
    .select(
      `
      id,
      user_id,
      client_id,
      title,
      subtitle,
      description,
      emoji,
      image_url,
      meal_times,
      steps_text,
      prep_time_minutes,
      cook_time_minutes,
      servings,
      created_at,
      updated_at,
      recipe_ingredients:recipe_ingredients (
        id,
        kind,
        name,
        quantity,
        unit,
        notes,
        position
      ),
      recipe_folders:recipe_folders (
        folder:folders (
          id,
          name,
          emoji
        )
      )
    `
    )
    .order('updated_at', { ascending: false })
    .limit(limit)

  // Lightweight search on title (can be improved later with full-text search)
  if (search) {
    query = query.ilike('title', `%${search}%`)
  }

  const { data, error } = await query
  if (error) throw error

  return Promise.all(
    (data ?? []).map((row) => {
      const recipeRow = row as RecipeRow
      return backfillRecipeMealTimesIfNeeded(
        mapRecipe(recipeRow),
        normalizeMealTimes(recipeRow.meal_times).length > 0
      )
    })
  )
}

export type RecipeTagSuggestion = { label: string; count: number }

export async function listRecipeTags(): Promise<RecipeTagSuggestion[]> {
  return []
}

export async function updateRecipe(id: string, input: UpdateRecipeInput): Promise<Recipe> {
  await requireAuth()
  const { data, error } = await supabase
    .from('recipes')
    .update({
      title: input.title,
      subtitle: input.subtitle,
      description: input.description,
      emoji: input.emoji,
      image_url: input.imageUrl,
      meal_times: resolveRecipeMealTimes({
        mealTimes: input.mealTimes,
        title: input.title,
        subtitle: input.subtitle,
        folders: (input.folders ?? []).map((name) => ({ name })),
      }),
      steps_text: serializeSteps(input.steps),
      prep_time_minutes: input.prepTimeMinutes,
      cook_time_minutes: input.cookTimeMinutes,
      servings: input.servings,
    })
    .eq('id', id)
    .select(
      `
      id,
      user_id,
      title,
      subtitle,
      description,
      emoji,
      image_url,
      meal_times,
      steps_text,
      prep_time_minutes,
      cook_time_minutes,
      servings,
      created_at,
      updated_at
    `
    )
    .single()

  if (error) throw error
  if (!data) throw new Error('Update recipe failed')

  if (input.folders) {
    const { error: deleteError } = await supabase
      .from('recipe_folders')
      .delete()
      .eq('recipe_id', id)

    if (deleteError) throw deleteError

    if (input.folders.length > 0) {
      const user = await requireAuth()
      const folderIds = await getOrCreateFolderIds(input.folders, user.id)
      if (folderIds.length > 0) {
        const { error: folderError } = await supabase
          .from('recipe_folders')
          .insert(
            folderIds.map((folderId) => ({
              recipe_id: id,
              folder_id: folderId,
            }))
          )
        if (folderError) throw folderError
      }
    }
  }

  if (input.ingredients) {
    const { error: deleteError } = await supabase
      .from('recipe_ingredients')
      .delete()
      .eq('recipe_id', id)

    if (deleteError) throw deleteError

    if (input.ingredients.length > 0) {
      const { error: ingredientError } = await supabase
        .from('recipe_ingredients')
        .insert(
          input.ingredients.map((ingredient, index) => ({
            recipe_id: id,
            kind: ingredient.kind,
            name: ingredient.name,
            quantity: ingredient.quantity || null,
            unit: ingredient.unit || null,
            notes: ingredient.notes || null,
            position: index + 1,
          }))
        )

      if (ingredientError) throw ingredientError
    }
  }

  return getRecipeById((data as RecipeRow).id)
}

async function getOrCreateFolderIds(names: string[], userId: string): Promise<string[]> {
  const trimmed = Array.from(
    new Set(names.map((name) => name.trim()).filter(Boolean))
  )
  if (trimmed.length === 0) return []

  const { data: existing, error: listError } = await supabase
    .from('folders')
    .select('id,name,emoji')
    .eq('user_id', userId)

  if (listError) throw listError

  const map = new Map<string, string>()
  for (const folder of (existing ?? []) as RecipeFolderRow[]) {
    const key = folder.name.trim().toLowerCase()
    if (!key || map.has(key)) continue
    map.set(key, folder.id)
  }

  const missing = trimmed.filter((name) => !map.has(name.toLowerCase()))
  if (missing.length > 0) {
    const { data: inserted, error: insertError } = await supabase
      .from('folders')
      .insert(missing.map((name) => ({ user_id: userId, name, emoji: '📁' })))
      .select('id,name,emoji')

    if (insertError) throw insertError
    for (const folder of (inserted ?? []) as RecipeFolderRow[]) {
      map.set(folder.name.toLowerCase(), folder.id)
    }
  }

  return trimmed.map((name) => map.get(name.toLowerCase())).filter(Boolean) as string[]
}

export async function deleteRecipeById(id: string): Promise<void> {
  const user = await requireAuth()
  await cancelRecipeCreation(`cloud:${id}`, user.id, id)
}

export async function cancelRecipeCreation(clientId: string, ownerUserId: string, cloudId: string | null = null): Promise<void> {
  const user = await requireAuth()
  if (user.id !== ownerUserId) throw new Error('Your account changed. Please try again.')
  const { error } = await supabase.rpc('cancel_recipe_creation', {
    p_user_id: user.id, p_client_id: clientId, p_recipe_id: cloudId,
  })
  if (error) throw error
}
