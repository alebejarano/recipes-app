import { ensureLocalSqliteMigrationReady } from '@/lib/localSqliteMigration'
import { getAllAsync, getFirstAsync, runSqlAsync, runSqlBatchAsync } from '@/lib/sqlite'

import type { Recipe } from '@/features/recipes/api/recipesRepo'
import type { RecipeFormSubmitValues } from '@/features/recipes/components/RecipeForm'
import { deleteRecipePdfAttachmentsForRecipe } from '@/features/recipes/storage/recipePdfStorage'
import {
  type ImportPlan,
  isManagedLocalImportImageUri,
  removeImportByUri,
} from '@/features/recipes/storage/importsStorage'
import {
  copyLocalRecipeCover,
  isManagedLocalRecipeCoverUri,
  removeLocalRecipeCover,
} from '@/features/recipes/storage/recipeCoverStorage'
import { FREE_PLAN_MAX_RECIPES } from '@/features/subscription/constants/limits'
import { getActiveLocalDataOwner, getLocalDataOwnerFilter } from '@/features/storage/localDataScope'
import {
  normalizeMealTimes,
  resolveMealTimes,
  type RecipeMealTime,
} from '@/features/recipes/types/mealTimes'

export type LocalRecipeIngredient = {
  id: string
  kind: 'ingredient' | 'section'
  name: string
  quantity: string | null
  unit: string | null
  notes: string | null
  position: number
}

type LocalRecipeFolder = {
  id: string
  name: string
  emoji: string
}

type LocalFolderLookupRow = {
  id: string
  name: string
  emoji: string | null
}

type LocalRecipeRow = {
  id: string
  title: string
  subtitle: string | null
  description: string | null
  emoji: string | null
  image_url: string | null
  steps_text: string | null
  ingredients_json: string
  folders_json: string
  meal_times_json: string
  prep_time_minutes: number | null
  cook_time_minutes: number | null
  servings: number | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  owner_user_id: string | null
  cloud_id: string | null
  dirty: number
  version: number | null
  last_synced_at: string | null
}

type LocalRecipeFoldersRow = {
  id: string
  folders_json: string
  meal_times_json?: string | null
  version: number | null
}

export type LocalRecipeSyncRow = {
  id: string
  version: number
  ownerUserId: string | null
  cloudId?: string | null
  title: string
  subtitle: string | null
  description: string | null
  emoji: string | null
  imageUrl: string | null
  stepsText: string | null
  ingredientsJson: string
  foldersJson: string
  mealTimesJson: string
  prepTimeMinutes: number | null
  cookTimeMinutes: number | null
  servings: number | null
  deletedAt: string | null
}

export type LocalRecipe = {
  id: string
  cloudId?: string | null
  title: string
  subtitle: string | null
  description: string | null
  emoji: string | null
  imageUrl: string | null
  steps: string[]
  ingredients: LocalRecipeIngredient[]
  folders: LocalRecipeFolder[]
  mealTimes: RecipeMealTime[]
  mealTimesInferred?: boolean
  prepTimeMinutes: number | null
  cookTimeMinutes: number | null
  servings: number | null
  createdAt: string
  updatedAt: string
}

type LocalRecipeListParams = {
  limit?: number
  search?: string
}

function makeId() {
  const randomUuid = globalThis.crypto?.randomUUID?.()
  if (randomUuid) return randomUuid
  return `local_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function parseStepsText(value: string | null | undefined): string[] {
  if (!value) return []
  const trimmed = value.trim()
  if (!trimmed) return []
  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function serializeSteps(steps: string[] | null | undefined): string | null {
  if (!steps) return null
  const normalized = steps.map((step) => step.trim()).filter(Boolean)
  return normalized.length ? normalized.join('\n') : null
}

function parseJsonArray<T>(value: string | null | undefined): T[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function normalizeFolderName(value: string) {
  return value.trim().toLowerCase()
}

function isRemoteUri(uri: string) {
  return /^https?:\/\//i.test(uri)
}

function inferNameFromUri(uri: string) {
  const raw = uri.split('/').pop() ?? ''
  const cleaned = raw.split('?')[0]?.trim() ?? ''
  return cleaned || 'recipe.jpg'
}

async function resolveLocalRecipeImageUrl(params: {
  imageUrl: string | null | undefined
}): Promise<string | null> {
  const { imageUrl } = params
  const nextImageUrl = imageUrl?.trim() ?? ''
  if (!nextImageUrl) return null
  if (isRemoteUri(nextImageUrl)) return nextImageUrl
  if (isManagedLocalRecipeCoverUri(nextImageUrl)) return nextImageUrl
  // Covers saved by older releases were stored in the imports directory. Keep
  // those URIs valid, but never create another import registry entry for a cover.
  if (isManagedLocalImportImageUri(nextImageUrl)) return nextImageUrl

  return copyLocalRecipeCover({
    uri: nextImageUrl,
    name: inferNameFromUri(nextImageUrl),
  })
}

function toRecipeView(row: LocalRecipeRow): LocalRecipe {
  return {
    id: row.id,
    cloudId: row.cloud_id ?? null,
    title: row.title,
    subtitle: row.subtitle ?? null,
    description: row.description ?? null,
    emoji: row.emoji ?? null,
    imageUrl: row.image_url ?? null,
    steps: parseStepsText(row.steps_text),
    ingredients: parseJsonArray<Omit<LocalRecipeIngredient, 'kind'> & { kind?: LocalRecipeIngredient['kind'] }>(row.ingredients_json)
      .map((ingredient) => ({ ...ingredient, kind: ingredient.kind === 'section' ? 'section' : 'ingredient' })),
    folders: parseJsonArray<LocalRecipeFolder>(row.folders_json),
    mealTimes: normalizeMealTimes(parseJsonArray<string>(row.meal_times_json)),
    mealTimesInferred: false,
    prepTimeMinutes: row.prep_time_minutes ?? null,
    cookTimeMinutes: row.cook_time_minutes ?? null,
    servings: row.servings ?? null,
    createdAt: row.created_at ?? new Date().toISOString(),
    updatedAt: row.updated_at ?? new Date().toISOString(),
  }
}

function resolveLocalRecipeMealTimes(input: {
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

async function backfillLocalRecipeMealTimesIfNeeded(rows: LocalRecipeRow[]) {
  const inferredIds = new Set<string>()
  const statements = rows.flatMap((row) => {
    const existingMealTimes = normalizeMealTimes(parseJsonArray<string>(row.meal_times_json))
    if (existingMealTimes.length > 0) return []

    const folders = parseJsonArray<LocalRecipeFolder>(row.folders_json)
    const inferredMealTimes = resolveLocalRecipeMealTimes({
      mealTimes: existingMealTimes,
      title: row.title,
      subtitle: row.subtitle,
      folders,
    })
    if (inferredMealTimes.length === 0) return []

    row.meal_times_json = JSON.stringify(inferredMealTimes)
    inferredIds.add(row.id)
    return [
      {
        sql: 'UPDATE local_recipes SET meal_times_json = ? WHERE id = ?;',
        params: [row.meal_times_json, row.id] as (string | number | null)[],
      },
    ]
  })

  if (statements.length > 0) {
    await runSqlBatchAsync(statements)
  }

  return inferredIds
}

function buildIngredients(values: RecipeFormSubmitValues): LocalRecipeIngredient[] {
  const list = values.ingredients ?? []
  return list
    .map((ingredient, index) => ({
      id: makeId(),
      kind: ingredient.kind ?? 'ingredient',
      name: ingredient.name.trim(),
      quantity: ingredient.quantity.trim() || null,
      unit: ingredient.unit.trim() || null,
      notes: ingredient.notes.trim() || null,
      position: index + 1,
    }))
    .filter((item) => item.name.length > 0)
}

async function buildFolders(values: RecipeFormSubmitValues): Promise<LocalRecipeFolder[]> {
  const list = values.folders ?? []
  const normalizedFolderNames = list
    .map((name) => name.trim())
    .filter(Boolean)

  if (normalizedFolderNames.length === 0) return []

  const ownerFilter = getLocalDataOwnerFilter()
  const localFolders = await getAllAsync<LocalFolderLookupRow>(
    `SELECT id, name, emoji FROM local_folders WHERE ${ownerFilter.sql};`,
    ownerFilter.params
  )

  const folderByName = new Map<string, LocalFolderLookupRow>()
  for (const folder of localFolders) {
    const key = folder.name.trim().toLowerCase()
    if (!key || folderByName.has(key)) continue
    folderByName.set(key, folder)
  }

  return normalizedFolderNames.map((name) => {
    const existing = folderByName.get(name.toLowerCase())
    return {
      id: existing?.id ?? name.toLowerCase(),
      name,
      emoji: existing?.emoji?.trim() || '📁',
    }
  })
}

async function listRecipeRows(params?: LocalRecipeListParams): Promise<LocalRecipeRow[]> {
  await ensureLocalSqliteMigrationReady()
  const limit = params?.limit ?? 200
  const search = params?.search?.trim()
  const ownerFilter = getLocalDataOwnerFilter()
  if (search) {
    return getAllAsync<LocalRecipeRow>(
      `SELECT * FROM local_recipes
       WHERE deleted_at IS NULL
         AND ${ownerFilter.sql}
         AND (
              title LIKE ? COLLATE NOCASE
          OR subtitle LIKE ? COLLATE NOCASE
          OR description LIKE ? COLLATE NOCASE
         )
       ORDER BY updated_at DESC
       LIMIT ?;`,
      [...ownerFilter.params, `%${search}%`, `%${search}%`, `%${search}%`, limit]
    )
  }
  return getAllAsync<LocalRecipeRow>(
    `SELECT * FROM local_recipes WHERE deleted_at IS NULL AND ${ownerFilter.sql} ORDER BY created_at DESC LIMIT ?;`,
    [...ownerFilter.params, limit]
  )
}

async function getRecipeRow(id: string, includeDeleted = false): Promise<LocalRecipeRow | null> {
  await ensureLocalSqliteMigrationReady()
  const deletedFilter = includeDeleted ? '' : ' AND deleted_at IS NULL'
  const ownerFilter = getLocalDataOwnerFilter()
  return getFirstAsync<LocalRecipeRow>(
    `SELECT * FROM local_recipes WHERE id = ?${deletedFilter} AND ${ownerFilter.sql} LIMIT 1;`,
    [id, ...ownerFilter.params]
  )
}

async function getRecipeRowByIdOrCloudId(id: string, includeDeleted = false): Promise<LocalRecipeRow | null> {
  const row = await getRecipeRow(id, includeDeleted)
  if (row) return row

  const deletedFilter = includeDeleted ? '' : ' AND deleted_at IS NULL'
  const ownerFilter = getLocalDataOwnerFilter()
  return getFirstAsync<LocalRecipeRow>(
    `SELECT * FROM local_recipes WHERE cloud_id = ?${deletedFilter} AND ${ownerFilter.sql} LIMIT 1;`,
    [id, ...ownerFilter.params]
  )
}

export async function listLocalRecipes(params?: LocalRecipeListParams): Promise<LocalRecipe[]> {
  const rows = await listRecipeRows(params)
  const inferredIds = await backfillLocalRecipeMealTimesIfNeeded(rows)
  return rows.map((row) => ({
    ...toRecipeView(row),
    mealTimesInferred: inferredIds.has(row.id),
  }))
}

export async function getLocalRecipe(id: string): Promise<LocalRecipe | null> {
  const row = await getRecipeRow(id)
  let inferredIds = new Set<string>()
  if (row) {
    inferredIds = await backfillLocalRecipeMealTimesIfNeeded([row])
  }
  return row
    ? {
        ...toRecipeView(row),
        mealTimesInferred: inferredIds.has(row.id),
      }
    : null
}

export async function getLocalRecipeByIdOrCloudId(id: string): Promise<LocalRecipe | null> {
  const row = await getRecipeRowByIdOrCloudId(id)
  let inferredIds = new Set<string>()
  if (row) {
    inferredIds = await backfillLocalRecipeMealTimesIfNeeded([row])
  }
  return row
    ? {
        ...toRecipeView(row),
        mealTimesInferred: inferredIds.has(row.id),
      }
    : null
}

export async function createLocalRecipe(
  values: RecipeFormSubmitValues,
  options?: { plan?: ImportPlan; ownerUserId?: string | null }
): Promise<LocalRecipe> {
  const ownerUserId = getActiveLocalDataOwner()
  if (options?.ownerUserId !== undefined && options.ownerUserId !== ownerUserId) {
    throw new Error('Your account changed. Please try again.')
  }
  await ensureLocalSqliteMigrationReady()
  const plan = options?.plan ?? 'free'

  if (plan === 'free') {
    const countRow = await getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM local_recipes WHERE deleted_at IS NULL AND ${getLocalDataOwnerFilter().sql};`,
      getLocalDataOwnerFilter().params
    )
    if (Number(countRow?.count ?? 0) >= FREE_PLAN_MAX_RECIPES) {
      throw new Error(
        `Local plan limit reached. You can save up to ${FREE_PLAN_MAX_RECIPES} recipes on this device.`
      )
    }
  }

  const now = new Date().toISOString()
  const resolvedImageUrl = await resolveLocalRecipeImageUrl({
    imageUrl: values.imageUrl ?? null,
  })
  const row: LocalRecipeRow = {
    id: makeId(),
    title: values.title,
    subtitle: values.subtitle ?? null,
    description: values.description ?? null,
    emoji: values.emoji ?? null,
    image_url: resolvedImageUrl,
    steps_text: serializeSteps(values.steps),
    ingredients_json: JSON.stringify(buildIngredients(values)),
    folders_json: JSON.stringify(await buildFolders(values)),
    meal_times_json: JSON.stringify(
      resolveLocalRecipeMealTimes({
        mealTimes: values.mealTimes,
        title: values.title,
        subtitle: values.subtitle,
        folders: (values.folders ?? []).map((name) => ({ name })),
      })
    ),
    prep_time_minutes: values.prepTimeMinutes ?? null,
    cook_time_minutes: values.cookTimeMinutes ?? null,
    servings: values.servings ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    owner_user_id: ownerUserId,
    cloud_id: null,
    dirty: 1,
    version: 1,
    last_synced_at: null,
  }

  if (getActiveLocalDataOwner() !== ownerUserId) throw new Error('Your account changed. Please try again.')
  await runSqlAsync(
    `INSERT INTO local_recipes
      (
        id, title, subtitle, description, emoji, image_url, steps_text,
        ingredients_json, folders_json, meal_times_json, prep_time_minutes,
        cook_time_minutes, servings, created_at, updated_at, deleted_at,
        owner_user_id, cloud_id, dirty, version, last_synced_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    [
      row.id,
      row.title,
      row.subtitle,
      row.description,
      row.emoji,
      row.image_url,
      row.steps_text,
      row.ingredients_json,
      row.folders_json,
      row.meal_times_json,
      row.prep_time_minutes,
      row.cook_time_minutes,
      row.servings,
      row.created_at,
      row.updated_at,
      row.deleted_at,
      row.owner_user_id,
      row.cloud_id,
      row.dirty,
      row.version,
      row.last_synced_at,
    ]
  )

  return toRecipeView(row)
}

export async function updateLocalRecipe(
  id: string,
  values: RecipeFormSubmitValues,
  _options?: { plan?: ImportPlan }
): Promise<LocalRecipe> {
  await ensureLocalSqliteMigrationReady()
  const existing = await getRecipeRowByIdOrCloudId(id)
  if (!existing) throw new Error('Recipe not found')
  const localId = existing.id

  const updatedAt = new Date().toISOString()
  const resolvedImageUrl = await resolveLocalRecipeImageUrl({
    imageUrl: values.imageUrl ?? null,
  })

  if (existing.image_url && existing.image_url !== resolvedImageUrl) {
    if (isManagedLocalRecipeCoverUri(existing.image_url)) {
      await removeLocalRecipeCover(existing.image_url)
    } else if (isManagedLocalImportImageUri(existing.image_url)) {
      await removeImportByUri(existing.image_url)
    }
  }

  await runSqlAsync(
    `UPDATE local_recipes
      SET
        title = ?,
        subtitle = ?,
        description = ?,
        emoji = ?,
        image_url = ?,
        steps_text = ?,
        ingredients_json = ?,
        folders_json = ?,
        meal_times_json = ?,
        prep_time_minutes = ?,
        cook_time_minutes = ?,
        servings = ?,
        updated_at = ?,
        dirty = ?,
        version = COALESCE(version, 1) + 1
      WHERE id = ?;`,
    [
      values.title,
      values.subtitle ?? null,
      values.description ?? null,
      values.emoji ?? null,
      resolvedImageUrl,
      serializeSteps(values.steps),
      JSON.stringify(buildIngredients(values)),
      JSON.stringify(await buildFolders(values)),
      JSON.stringify(
        resolveLocalRecipeMealTimes({
          mealTimes: values.mealTimes,
          title: values.title,
          subtitle: values.subtitle,
          folders: (values.folders ?? []).map((name) => ({ name })),
        })
      ),
      values.prepTimeMinutes ?? null,
      values.cookTimeMinutes ?? null,
      values.servings ?? null,
      updatedAt,
      1,
      localId,
    ]
  )

  const next = await getRecipeRow(localId)
  if (!next) throw new Error('Recipe not found')

  return toRecipeView(next)
}

export async function deleteLocalRecipe(id: string): Promise<void> {
  await ensureLocalSqliteMigrationReady()
  const existing = await getRecipeRowByIdOrCloudId(id, true)
  if (!existing) return
  const localId = existing.id

  if (existing?.image_url) {
    if (isManagedLocalRecipeCoverUri(existing.image_url)) {
      await removeLocalRecipeCover(existing.image_url)
    } else if (isManagedLocalImportImageUri(existing.image_url)) {
      await removeImportByUri(existing.image_url)
    }
  }

  const shouldSoftDeleteForSync = Boolean(existing.cloud_id || existing.owner_user_id)
  if (shouldSoftDeleteForSync) {
    const now = new Date().toISOString()
    await runSqlAsync(
      `UPDATE local_recipes
        SET deleted_at = ?, updated_at = ?, dirty = ?, version = COALESCE(version, 1) + 1
        WHERE id = ?;`,
      [now, now, 1, localId]
    )
  } else {
    await runSqlAsync('DELETE FROM local_recipes WHERE id = ?;', [localId])
  }

  await deleteRecipePdfAttachmentsForRecipe(localId)
}

function toSyncRow(row: LocalRecipeRow): LocalRecipeSyncRow {
  return {
    id: row.id,
    version: row.version ?? 1,
    ownerUserId: row.owner_user_id ?? null,
    cloudId: row.cloud_id ?? null,
    title: row.title,
    subtitle: row.subtitle ?? null,
    description: row.description ?? null,
    emoji: row.emoji ?? null,
    imageUrl: row.image_url ?? null,
    stepsText: row.steps_text ?? null,
    ingredientsJson: row.ingredients_json,
    foldersJson: row.folders_json,
    mealTimesJson: row.meal_times_json,
    prepTimeMinutes: row.prep_time_minutes ?? null,
    cookTimeMinutes: row.cook_time_minutes ?? null,
    servings: row.servings ?? null,
    deletedAt: row.deleted_at ?? null,
  }
}

export async function listDirtyLocalRecipeRowsForSync(limit = 100): Promise<LocalRecipeSyncRow[]> {
  await ensureLocalSqliteMigrationReady()
  const rows = await getAllAsync<LocalRecipeRow>(
    `SELECT * FROM local_recipes
      WHERE dirty = 1
      ORDER BY updated_at ASC
      LIMIT ?;`,
    [limit]
  )
  return rows.map(toSyncRow)
}

export async function listLocalRecipeRowsForImageRepair(ownerUserId: string): Promise<LocalRecipeSyncRow[]> {
  await ensureLocalSqliteMigrationReady()
  const rows = await getAllAsync<LocalRecipeRow>(
    `SELECT * FROM local_recipes
      WHERE deleted_at IS NULL
        AND cloud_id IS NOT NULL
        AND image_url IS NOT NULL
        AND image_url != ''
        AND owner_user_id = ?
      ORDER BY updated_at ASC;`,
    [ownerUserId]
  )
  return rows.map(toSyncRow)
}

export async function markLocalRecipeSynced(params: {
  localId: string
  ownerUserId: string
  cloudId: string
  uploadedVersion: number
}) {
  await ensureLocalSqliteMigrationReady()
  const now = new Date().toISOString()
  // Keep the new cloud mapping even if the row advanced, so the next pass
  // updates/deletes that record. Only the uploaded active version is clean;
  // acknowledgements never reset tombstones or local edit timestamps.
  await runSqlAsync(
    `UPDATE local_recipes
      SET cloud_id = ?,
          dirty = CASE WHEN COALESCE(version, 1) = ? AND deleted_at IS NULL THEN 0 ELSE dirty END,
          last_synced_at = CASE WHEN COALESCE(version, 1) = ? AND deleted_at IS NULL THEN ? ELSE last_synced_at END
      WHERE id = ? AND owner_user_id = ? AND (cloud_id IS NULL OR cloud_id = ?);`,
    [params.cloudId, params.uploadedVersion, params.uploadedVersion, now, params.localId, params.ownerUserId, params.cloudId]
  )
}

function serializeCloudIngredients(recipe: Recipe): string {
  return JSON.stringify(
    (recipe.ingredients ?? []).map((ingredient, index) => ({
      id: ingredient.id || `${recipe.id}_ingredient_${index + 1}`,
      name: ingredient.name ?? '',
      quantity: ingredient.quantity ?? null,
      unit: ingredient.unit ?? null,
      notes: ingredient.notes ?? null,
      position: ingredient.position ?? index + 1,
    }))
  )
}

function serializeCloudFolders(recipe: Recipe): string {
  return JSON.stringify(
    (recipe.folders ?? []).map((folder) => ({
      id: folder.id,
      name: folder.name,
      emoji: folder.emoji ?? '📁',
    }))
  )
}

export async function mergeCloudRecipesIntoLocal(params: {
  ownerUserId: string
  cloudRecipes: Recipe[]
}) {
  await ensureLocalSqliteMigrationReady()

  const ownerUserId = params.ownerUserId.trim()
  if (!ownerUserId) return

  const cloudRecipes = params.cloudRecipes
  const now = new Date().toISOString()
  const cloudIds = new Set(cloudRecipes.map((recipe) => recipe.id))
  const existingRows = await getAllAsync<LocalRecipeRow>(
    'SELECT * FROM local_recipes WHERE owner_user_id = ?;',
    [ownerUserId]
  )

  const byCloudId = new Map<string, LocalRecipeRow>()
  const byLocalId = new Map<string, LocalRecipeRow>()
  for (const row of existingRows) {
    byLocalId.set(row.id, row)
    if (row.cloud_id) {
      byCloudId.set(row.cloud_id, row)
    }
  }

  for (const cloudRecipe of cloudRecipes) {
    const existing =
      byCloudId.get(cloudRecipe.id) ??
      (cloudRecipe.clientId ? byLocalId.get(cloudRecipe.clientId) : undefined)
    if (existing) {
      if (existing.dirty === 1) continue

      await runSqlAsync(
        `UPDATE local_recipes
          SET
            title = ?,
            subtitle = ?,
            description = ?,
            emoji = ?,
            image_url = ?,
            steps_text = ?,
            ingredients_json = ?,
            folders_json = ?,
            meal_times_json = ?,
            prep_time_minutes = ?,
            cook_time_minutes = ?,
            servings = ?,
            created_at = ?,
            updated_at = ?,
            deleted_at = ?,
            owner_user_id = ?,
            cloud_id = ?,
            dirty = ?,
            last_synced_at = ?
          WHERE id = ? AND owner_user_id = ? AND COALESCE(version, 1) = ?
            AND COALESCE(dirty, 0) = 0 AND deleted_at IS NULL;`,
        [
          cloudRecipe.title,
          cloudRecipe.subtitle ?? null,
          cloudRecipe.description ?? null,
          cloudRecipe.emoji ?? null,
          cloudRecipe.imageUrl ?? null,
          serializeSteps(cloudRecipe.steps),
          serializeCloudIngredients(cloudRecipe),
          serializeCloudFolders(cloudRecipe),
          JSON.stringify(normalizeMealTimes(cloudRecipe.mealTimes)),
          cloudRecipe.prepTimeMinutes ?? null,
          cloudRecipe.cookTimeMinutes ?? null,
          cloudRecipe.servings ?? null,
          cloudRecipe.createdAt ?? now,
          cloudRecipe.updatedAt ?? cloudRecipe.createdAt ?? now,
          null,
          ownerUserId,
          cloudRecipe.id,
          0,
          now,
          existing.id,
          ownerUserId,
          existing.version ?? 1,
        ]
      )
      byCloudId.set(cloudRecipe.id, existing)
      continue
    }

    const localId = `cloud_${cloudRecipe.id}`
    await runSqlAsync(
      `INSERT INTO local_recipes
        (
          id, title, subtitle, description, emoji, image_url, steps_text,
          ingredients_json, folders_json, meal_times_json, prep_time_minutes,
          cook_time_minutes, servings, created_at, updated_at, deleted_at,
          owner_user_id, cloud_id, dirty, version, last_synced_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          subtitle = excluded.subtitle,
          description = excluded.description,
          emoji = excluded.emoji,
          image_url = excluded.image_url,
          steps_text = excluded.steps_text,
          ingredients_json = excluded.ingredients_json,
          folders_json = excluded.folders_json,
          meal_times_json = excluded.meal_times_json,
          prep_time_minutes = excluded.prep_time_minutes,
          cook_time_minutes = excluded.cook_time_minutes,
          servings = excluded.servings,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          deleted_at = excluded.deleted_at,
          owner_user_id = excluded.owner_user_id,
          cloud_id = excluded.cloud_id,
          dirty = excluded.dirty,
          last_synced_at = excluded.last_synced_at
        WHERE COALESCE(local_recipes.dirty, 0) = 0
          AND local_recipes.deleted_at IS NULL
          AND local_recipes.owner_user_id = excluded.owner_user_id;`,
      [
        localId,
        cloudRecipe.title,
        cloudRecipe.subtitle ?? null,
        cloudRecipe.description ?? null,
        cloudRecipe.emoji ?? null,
        cloudRecipe.imageUrl ?? null,
        serializeSteps(cloudRecipe.steps),
        serializeCloudIngredients(cloudRecipe),
        serializeCloudFolders(cloudRecipe),
        JSON.stringify(normalizeMealTimes(cloudRecipe.mealTimes)),
        cloudRecipe.prepTimeMinutes ?? null,
        cloudRecipe.cookTimeMinutes ?? null,
        cloudRecipe.servings ?? null,
        cloudRecipe.createdAt ?? now,
        cloudRecipe.updatedAt ?? cloudRecipe.createdAt ?? now,
        null,
        ownerUserId,
        cloudRecipe.id,
        0,
        1,
        now,
      ]
    )
  }

  // A downgrade can take effect while an in-flight Premium sync is reading
  // the cloud. In that case the restricted response can be empty, but it is
  // not evidence that this device's cached recipes were deleted. Retain the
  // cache; Free access applies its own 100-recipe local subset at read time.
  const canReconcileMissingCloudRecipes = cloudRecipes.length > 0
  for (const existing of existingRows) {
    if (!canReconcileMissingCloudRecipes) break
    if (!existing.cloud_id) continue
    if (existing.dirty === 1) continue
    if (!cloudIds.has(existing.cloud_id)) {
      const result = await runSqlAsync(
        `DELETE FROM local_recipes WHERE id = ? AND owner_user_id = ?
          AND COALESCE(version, 1) = ? AND COALESCE(dirty, 0) = 0 AND deleted_at IS NULL;`,
        [existing.id, ownerUserId, existing.version ?? 1]
      )
      if (result.changes > 0) await deleteRecipePdfAttachmentsForRecipe(existing.id)
    }
  }
}

export async function purgeLocalRecipeRow(params: {
  localId: string
  ownerUserId: string
  cloudId: string | null
  uploadedVersion: number
}) {
  await ensureLocalSqliteMigrationReady()
  await runSqlAsync(
    `DELETE FROM local_recipes WHERE id = ? AND owner_user_id = ? AND cloud_id IS ?
      AND COALESCE(version, 1) = ? AND deleted_at IS NOT NULL;`,
    [params.localId, params.ownerUserId, params.cloudId, params.uploadedVersion]
  )
}

export async function removeFolderFromLocalRecipesByName(folderName: string): Promise<number> {
  await ensureLocalSqliteMigrationReady()

  const normalizedFolderName = normalizeFolderName(folderName)
  if (!normalizedFolderName) return 0
  const ownerFilter = getLocalDataOwnerFilter()

  const rows = await getAllAsync<LocalRecipeFoldersRow>(
    `SELECT id, folders_json, version
      FROM local_recipes
      WHERE deleted_at IS NULL AND ${ownerFilter.sql};`,
    ownerFilter.params
  )

  const now = new Date().toISOString()
  const statements: { sql: string; params?: (string | number | null)[] }[] = []

  for (const row of rows) {
    const folders = parseJsonArray<LocalRecipeFolder>(row.folders_json)
    const nextFolders = folders.filter(
      (folder) => folder.name.trim().toLowerCase() !== normalizedFolderName
    )
    if (nextFolders.length === folders.length) continue

    statements.push({
      sql: `UPDATE local_recipes
            SET folders_json = ?, updated_at = ?, dirty = ?, version = COALESCE(version, 1) + 1
            WHERE id = ?;`,
      params: [JSON.stringify(nextFolders), now, 1, row.id],
    })
  }

  if (statements.length === 0) return 0
  await runSqlBatchAsync(statements)
  return statements.length
}

export async function renameFolderInLocalRecipesByName(input: {
  fromName: string
  toName: string
  emoji?: string | null
}): Promise<number> {
  await ensureLocalSqliteMigrationReady()

  const fromName = input.fromName.trim()
  const toName = input.toName.trim()
  const normalizedFromName = normalizeFolderName(fromName)
  const normalizedToName = normalizeFolderName(toName)
  if (!normalizedFromName || !normalizedToName || normalizedFromName === normalizedToName) {
    return 0
  }
  const ownerFilter = getLocalDataOwnerFilter()

  const rows = await getAllAsync<LocalRecipeFoldersRow>(
    `SELECT id, folders_json, version
      FROM local_recipes
      WHERE deleted_at IS NULL AND ${ownerFilter.sql};`,
    ownerFilter.params
  )

  const now = new Date().toISOString()
  const statements: { sql: string; params?: (string | number | null)[] }[] = []

  for (const row of rows) {
    const folders = parseJsonArray<LocalRecipeFolder>(row.folders_json)
    let changed = false
    const seen = new Set<string>()
    const nextFolders: LocalRecipeFolder[] = []

    for (const folder of folders) {
      const normalizedName = normalizeFolderName(folder.name)
      const nextFolder =
        normalizedName === normalizedFromName
          ? {
              ...folder,
              name: toName,
              emoji: input.emoji?.trim() || folder.emoji || '📁',
            }
          : folder

      if (normalizedName === normalizedFromName) {
        changed = true
      }

      const dedupeKey = normalizeFolderName(nextFolder.name)
      if (!dedupeKey || seen.has(dedupeKey)) {
        if (normalizedName === normalizedFromName) {
          changed = true
        }
        continue
      }

      seen.add(dedupeKey)
      nextFolders.push(nextFolder)
    }

    if (!changed) continue

    statements.push({
      sql: `UPDATE local_recipes
            SET folders_json = ?, updated_at = ?, dirty = ?, version = COALESCE(version, 1) + 1
            WHERE id = ?;`,
      params: [JSON.stringify(nextFolders), now, 1, row.id],
    })
  }

  if (statements.length === 0) return 0
  await runSqlBatchAsync(statements)
  return statements.length
}
