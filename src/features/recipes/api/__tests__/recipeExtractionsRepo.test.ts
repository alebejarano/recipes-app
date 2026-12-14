import { fetchWithTimeout } from '@/lib/network'
import { supabase } from '@/lib/supabase'
import { createRecipeExtraction, getRecipeExtraction } from '../recipeExtractionsRepo'

jest.mock('@/lib/network', () => ({ fetchWithTimeout: jest.fn() }))
jest.mock('@/lib/supabase', () => ({ supabase: { auth: { getSession: jest.fn(), refreshSession: jest.fn() } } }))
const key = '62f7732f-d8eb-49a0-b07f-68e9bb349722'
const payload = { id: 'extraction-1', idempotency_key: key, status: 'queued', recipe: null, missing_fields: [], failure: null,
    source: { type: 'url', url: 'https://example.com/soup', author: 'Ana' } }

beforeEach(() => {
    jest.clearAllMocks()
    process.env.EXPO_PUBLIC_LARAVEL_API_URL = 'https://api.example.com'
    jest.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'token' } }, error: null } as never)
    jest.mocked(fetchWithTimeout).mockResolvedValue({ ok: true, json: async () => payload } as Response)
})

it('keeps the existing document request compatible', async () => {
    await createRecipeExtraction(key)
    expect(fetchWithTimeout).toHaveBeenCalledWith('https://api.example.com/api/recipe-extractions', expect.objectContaining({
        headers: expect.objectContaining({ 'Idempotency-Key': key }), body: JSON.stringify({ recipe_document_import_id: key }),
    }))
})

it('reuses URL keys on transport retries and only requests explicit retries when specified', async () => {
    const input = { sourceType: 'url' as const, sourceUrl: 'https://example.com/soup', idempotencyKey: key }
    await createRecipeExtraction(input)
    await createRecipeExtraction(input)
    await createRecipeExtraction({ ...input, retry: true })
    expect(jest.mocked(fetchWithTimeout).mock.calls.every(([, options]) => (options?.headers as Record<string, string>)['Idempotency-Key'] === key)).toBe(true)
    expect(JSON.parse(jest.mocked(fetchWithTimeout).mock.calls[0][1]?.body as string)).toEqual({ source_type: 'url', source_url: input.sourceUrl })
    expect(JSON.parse(jest.mocked(fetchWithTimeout).mock.calls[2][1]?.body as string).retry).toBe(true)
})

it('returns attribution and retry identity while polling the same API', async () => {
    expect(await getRecipeExtraction('extraction-1')).toMatchObject({ idempotencyKey: key, source: payload.source, missingFields: [] })
})
