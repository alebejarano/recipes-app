import { fetchWithTimeout } from '@/lib/network'
import { supabase } from '@/lib/supabase'

const RECIPE_EXTRACTION_TIMEOUT_MS = 15_000

export type RecipeExtractionSource = {
  type: 'url' | 'image' | 'pdf'
  url: string | null
  resolved_url?: string | null
  author?: string | null
  publication?: string | null
}

export type UrlRecipeExtractionRequest = {
  sourceType: 'url'
  sourceUrl: string
  idempotencyKey: string
  retry?: boolean
}

export type RecipeExtraction = {
  id: string
  idempotencyKey?: string
  source?: RecipeExtractionSource
  status: 'queued' | 'processing' | 'completed' | 'failed'
  recipe: Record<string, unknown> | null
  missingFields: string[]
  failure: {
    code: string
    message: string | null
  } | null
}

type RecipeExtractionResponse = Omit<RecipeExtraction, 'missingFields'> & {
  missing_fields?: unknown
  idempotency_key?: unknown
}

export class RecipeExtractionRequestError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message)
    this.name = 'RecipeExtractionRequestError'
  }
}

function parseRecipeExtraction(payload: unknown): RecipeExtraction {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid recipe extraction response.')
  }

  const extraction = payload as RecipeExtractionResponse
  return {
    ...extraction,
    idempotencyKey: typeof extraction.idempotency_key === 'string' ? extraction.idempotency_key : undefined,
    missingFields: Array.isArray(extraction.missing_fields)
      ? extraction.missing_fields.filter((field): field is string => typeof field === 'string')
      : [],
  }
}

function getApiUrl() {
  return process.env.EXPO_PUBLIC_LARAVEL_API_URL?.trim().replace(/\/$/, '') ?? ''
}

function extractErrorMessage(payload: unknown, fallback: string) {
  if (!payload || typeof payload !== 'object') return fallback

  const message = (payload as { message?: unknown; error?: unknown }).message
    ?? (payload as { error?: unknown }).error

  return typeof message === 'string' && message.trim() ? message : fallback
}

async function getAccessToken() {
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error

  if (data.session?.access_token) return data.session.access_token

  const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession()
  if (refreshError) throw refreshError
  if (!refreshedData.session?.access_token) {
    throw new Error('Your session expired. Please sign in again.')
  }

  return refreshedData.session.access_token
}

async function readJson(response: Response) {
  try {
    return await response.json() as unknown
  } catch {
    return null
  }
}

export function isRecipeExtractionConfigured() {
  return Boolean(getApiUrl())
}

export async function getRecipeExtractionUsage() {
  const apiUrl = getApiUrl()
  if (!apiUrl) throw new Error('Recipe extraction is not configured.')
  const accessToken = await getAccessToken()
  const response = await fetchWithTimeout(`${apiUrl}/api/recipe-extractions/usage`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    timeoutMs: RECIPE_EXTRACTION_TIMEOUT_MS,
    timeoutMessage: 'Recipe extraction usage request timed out',
    logOperation: 'get_recipe_extraction_usage',
  })
  const payload = await readJson(response)
  if (!response.ok) throw new RecipeExtractionRequestError(extractErrorMessage(payload, 'Unable to load recipe extraction usage.'), response.status)
  const usage = payload as { used?: unknown; limit?: unknown }
  return { used: typeof usage.used === 'number' ? usage.used : 0, limit: typeof usage.limit === 'number' ? usage.limit : 10 }
}

export async function createRecipeExtraction(input: string | UrlRecipeExtractionRequest) {
  const apiUrl = getApiUrl()
  if (!apiUrl) return null

  const accessToken = await getAccessToken()
  const response = await fetchWithTimeout(`${apiUrl}/api/recipe-extractions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': typeof input === 'string' ? input : input.idempotencyKey,
    },
    body: JSON.stringify(typeof input === 'string'
      ? { recipe_document_import_id: input }
      : { source_type: 'url', source_url: input.sourceUrl, ...(input.retry ? { retry: true } : {}) }),
    timeoutMs: RECIPE_EXTRACTION_TIMEOUT_MS,
    timeoutMessage: 'Recipe extraction request timed out',
    logOperation: 'create_recipe_extraction',
    logEntity: 'import',
  })

  const payload = await readJson(response)
  if (!response.ok) {
    throw new RecipeExtractionRequestError(
      extractErrorMessage(payload, 'Unable to start recipe extraction.'),
      response.status,
      payload && typeof payload === 'object' && typeof (payload as { code?: unknown }).code === 'string'
        ? (payload as { code: string }).code : undefined
    )
  }

  return parseRecipeExtraction(payload)
}

export async function getRecipeExtraction(recipeExtractionId: string) {
  const apiUrl = getApiUrl()
  if (!apiUrl) throw new Error('Recipe extraction is not configured.')

  const accessToken = await getAccessToken()
  const response = await fetchWithTimeout(`${apiUrl}/api/recipe-extractions/${recipeExtractionId}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    timeoutMs: RECIPE_EXTRACTION_TIMEOUT_MS,
    timeoutMessage: 'Recipe extraction request timed out',
    logOperation: 'get_recipe_extraction',
    logEntity: 'import',
  })

  const payload = await readJson(response)
  if (!response.ok) {
    throw new RecipeExtractionRequestError(
      extractErrorMessage(payload, 'Unable to get recipe extraction.'),
      response.status
    )
  }

  return parseRecipeExtraction(payload)
}
