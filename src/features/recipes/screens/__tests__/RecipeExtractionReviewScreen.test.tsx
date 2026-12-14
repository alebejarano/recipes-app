import React from 'react'
import { render, fireEvent, waitFor } from '@testing-library/react-native'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { router } from 'expo-router'
import { createRecipeExtraction, getRecipeExtraction, type RecipeExtraction } from '@/features/recipes/api/recipeExtractionsRepo'
import CreateRecipeScreen from '../CreateRecipeScreen'
import RecipeExtractionReviewScreen from '../RecipeExtractionReviewScreen'

jest.mock('expo-router', () => ({ router: { back: jest.fn(), replace: jest.fn() } }))
jest.mock('@/localization', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/features/recipes/api/recipeExtractionsRepo', () => ({ getRecipeExtraction: jest.fn(), createRecipeExtraction: jest.fn() }))
jest.mock('../CreateRecipeScreen', () => ({ __esModule: true, default: jest.fn(() => null) }))
jest.mock('@/features/recipes/components/RecipeForm', () => ({ createEmptyRecipeFormValues: () => ({ title: '', subtitle: '', description: '', emoji: '', imageUrl: '', prepTimeMinutes: '', cookTimeMinutes: '', servings: '', ingredients: [], steps: [''], folders: [], mealTimes: [] }) }))

const source = { type: 'url' as const, url: 'https://example.com/soup', author: 'Ana', publication: 'My Kitchen' }
const identity = '62f7732f-d8eb-49a0-b07f-68e9bb349722'
const base: RecipeExtraction = { id: 'extraction-1', idempotencyKey: identity, source, status: 'failed', recipe: null, missingFields: [], failure: { code: 'url_fetch_failed', message: 'Fetch failed' } }
const clients: QueryClient[] = []
async function mount(extraction: RecipeExtraction) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    jest.mocked(getRecipeExtraction).mockResolvedValue(extraction)
    return render(<QueryClientProvider client={client}><RecipeExtractionReviewScreen extractionId={base.id} /></QueryClientProvider>)
}

beforeEach(() => { jest.clearAllMocks() })
afterEach(() => { clients.splice(0).forEach((client) => client.clear()) })

it('passes attribution and recipe notes to the existing editable save form', async () => {
    await mount({ ...base, status: 'completed', failure: null, recipe: { title: 'Soup', description: 'Simple soup', notes: 'Serve hot', ingredients: ['tomatoes'], instructions: ['Simmer.'] } })
    await waitFor(() => expect(CreateRecipeScreen).toHaveBeenCalled())
    expect(jest.mocked(CreateRecipeScreen).mock.calls.at(-1)?.[0]).toMatchObject({
        entry: 'scratch', initialRecipeValues: { title: 'Soup', description: expect.stringContaining('https://example.com/soup') },
    })
    const description = jest.mocked(CreateRecipeScreen).mock.calls.at(-1)?.[0].initialRecipeValues?.description
    expect(description).toContain('Serve hot')
    expect(description).toContain('Ana')
    expect(description).toContain('My Kitchen')
})

it('offers a file fallback for a paid preview', async () => {
    const screen = await mount({ ...base, failure: { code: 'source_requires_full_access', message: 'Preview' } })
    expect(await screen.findByText('recipes.extraction.failurePaywall')).toBeTruthy()
    expect(screen.queryByText('recipes.extraction.retryLink')).toBeNull()
    await fireEvent.press(screen.getByText('recipes.extraction.scanFileInstead'))
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/(auth)/recipes/create', params: { entry: 'pdf' } })
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it.each(['url_fetch_failed', 'provider_error', 'incomplete_recipe_source'])('explicitly retries %s with the original submission key', async (code) => {
    jest.mocked(createRecipeExtraction).mockResolvedValue({ ...base, status: 'queued', failure: null })
    const screen = await mount({ ...base, failure: { code, message: 'Import failed' } })
    await fireEvent.press(await screen.findByText('recipes.extraction.retryLink'))
    await waitFor(() => expect(createRecipeExtraction).toHaveBeenCalledWith({ sourceType: 'url', sourceUrl: source.url, idempotencyKey: identity, retry: true }))
    expect(await screen.findByText('recipes.extraction.reviewLoadingTitle')).toBeTruthy()
})
