import React from 'react'
import { fireEvent, render, waitFor } from '@testing-library/react-native'
import { router } from 'expo-router'

import RecipeDocumentForm from '@/features/recipes/components/RecipeDocumentForm'
import { createRecipeExtraction } from '@/features/recipes/api/recipeExtractionsRepo'
import { en } from '@/localization/translations/en'
import CreateRecipeScreen from '../CreateRecipeScreen'
import PublicCreateRecipeScreen from '../PublicCreateRecipeScreen'

let mockPremium = true
let mockLoaded = true
let mockParams: { folder?: string } = {}

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }))
jest.mock('expo-router', () => ({
    router: { push: jest.fn(), back: jest.fn(), replace: jest.fn() },
    useLocalSearchParams: () => mockParams,
    useSegments: () => ['(auth)'],
}))
jest.mock('react-native-safe-area-context', () => ({
    SafeAreaView: jest.requireActual('react-native').View,
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
jest.mock('@/localization', () => ({
    useTranslation: () => ({
        locale: 'en',
        t: (key: string) => {
            const translations = jest.requireActual<typeof import('@/localization/translations/en')>('@/localization/translations/en').en
            const value = key.split('.').reduce<unknown>((current, part) =>
                current && typeof current === 'object' ? (current as Record<string, unknown>)[part] : undefined,
            translations)
            return typeof value === 'string' ? value : key
        },
    }),
}))
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'account-a' } }) }))
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({
    useStorageStrategy: () => ({ isPremium: mockPremium, isLoaded: mockLoaded }),
}))
jest.mock('@/features/storage/hooks/useStorageDataMode', () => ({ useStorageDataMode: () => ({ shouldUseLocalData: false }) }))
jest.mock('@/features/folders/hooks/useStrategyFolders', () => ({
    useStrategyFoldersList: () => ({ data: [] }), useStrategyCreateFolder: () => ({ mutateAsync: jest.fn() }),
}))
jest.mock('@/features/folders/hooks/useLocalFolders', () => ({
    useLocalFoldersList: () => ({ data: [] }), useCreateLocalFolder: () => ({ mutateAsync: jest.fn() }),
}))
jest.mock('@/features/recipes/hooks/useStrategyRecipes', () => ({ useStrategyCreateRecipe: () => ({ isPending: false }) }))
jest.mock('@/features/recipes/hooks/useLocalRecipes', () => ({ useCreateLocalRecipe: () => ({ isPending: false }) }))
jest.mock('@/features/recipes/hooks/useRecipeDocuments', () => ({ useAddRecipeDocument: () => ({ isPending: false }) }))
jest.mock('@/features/recipes/storage/recipeDocumentStorage', () => ({ findDuplicateRecipeDocumentByFile: jest.fn() }))
jest.mock('@/features/recipes/utils/optimizeImageAsset', () => ({ optimizeImageUri: jest.fn() }))
jest.mock('@/features/subscription/components/PlanLimitReachedModal', () => () => null)
jest.mock('@/features/recipes/components/RecipeDocumentForm', () => ({ __esModule: true, default: jest.fn(() => null) }))
jest.mock('@/features/recipes/components/RecipeForm', () => ({
    __esModule: true, default: () => null,
    createEmptyRecipeFormValues: () => ({ title: '', folders: [], ingredients: [], steps: [''] }),
}))
jest.mock('@/features/recipes/api/recipeExtractionsRepo', () => ({
    createRecipeExtraction: jest.fn(), isRecipeExtractionConfigured: () => true, RecipeExtractionRequestError: class extends Error {},
}))

beforeEach(() => {
    jest.clearAllMocks()
    mockPremium = true
    mockLoaded = true
    mockParams = {}
})

it('opens URL scanning from the premium source picker and offers the existing file fallback', async () => {
    const screen = await render(<CreateRecipeScreen />)
    expect(screen.getAllByText(/^(Create from scratch|Import from file|Scan from URL)$/).map((label) => label.props.children)).toEqual([
        en.recipes.create.chooseScratch, en.recipes.create.chooseFile, en.recipes.extraction.scanUrl,
    ])

    await fireEvent.press(screen.getByText(en.recipes.extraction.scanUrl))
    expect(screen.getByLabelText(en.recipes.extraction.linkLabel)).toHaveProp('editable', true)
    expect(screen.getByText(en.recipes.extraction.linkIntro)).toBeTruthy()

    await fireEvent.press(screen.getByText(en.recipes.extraction.scanFileInstead))
    expect(screen.getByText(en.recipes.create.importSubtitle)).toBeTruthy()
    expect(jest.mocked(RecipeDocumentForm).mock.calls.at(-1)?.[0]).toMatchObject({ autoPickPdf: true })
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('returns a free account to the source picker when leaving Pro without upgrading', async () => {
    mockPremium = false
    mockParams = { folder: 'Family recipes' }
    const screen = await render(<CreateRecipeScreen />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()

    await fireEvent.press(screen.getByText(en.recipes.extraction.unlockUrlScan))
    expect(router.push).toHaveBeenCalledWith({
        pathname: '/(auth)/premium',
        params: { returnTo: '/(auth)/recipes/create?entry=url&folder=Family%20recipes' },
    })

    // Pricing's Back button replaces the route with its entry=url returnTo.
    await screen.rerender(<CreateRecipeScreen key="returned-from-pricing" entry="url" />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()
    expect(screen.getByText(en.recipes.create.chooseTitle)).toBeTruthy()
    expect(screen.getByText(en.recipes.extraction.unlockUrlScan)).toBeTruthy()
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('waits for the plan before navigating from the source picker', async () => {
    mockLoaded = false
    const screen = await render(<CreateRecipeScreen />)
    await fireEvent.press(screen.getByText(en.recipes.extraction.checkingPlan))
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
})

it('keeps URL deep links gated when a free account bypasses the picker', async () => {
    mockPremium = false
    const screen = await render(<CreateRecipeScreen entry="url" />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()
    expect(screen.getByText(en.recipes.create.chooseTitle)).toBeTruthy()
    await fireEvent.press(screen.getByText(en.recipes.extraction.unlockUrlScan))
    expect(router.push).toHaveBeenCalledWith({
        pathname: '/(auth)/premium', params: { returnTo: '/(auth)/recipes/create?entry=url' },
    })
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('opens the requested URL form only after the plan is loaded and premium is active', async () => {
    mockLoaded = false
    const screen = await render(<CreateRecipeScreen entry="url" />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()

    mockLoaded = true
    mockPremium = false
    await screen.rerender(<CreateRecipeScreen entry="url" />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()

    mockPremium = true
    await screen.rerender(<CreateRecipeScreen entry="url" />)
    expect(screen.getByLabelText(en.recipes.extraction.linkLabel)).toHaveProp('editable', true)
    expect(router.push).not.toHaveBeenCalled()
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('hides an open URL form if the account loses premium access', async () => {
    const screen = await render(<CreateRecipeScreen />)
    await fireEvent.press(screen.getByText(en.recipes.extraction.scanUrl))
    expect(screen.getByLabelText(en.recipes.extraction.linkLabel)).toBeTruthy()

    mockPremium = false
    await screen.rerender(<CreateRecipeScreen />)
    expect(screen.queryByLabelText(en.recipes.extraction.linkLabel)).toBeNull()
    expect(screen.getByText(en.recipes.create.chooseTitle)).toBeTruthy()
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('shows guests the URL scan upgrade option below file import', async () => {
    mockPremium = false
    const screen = await render(<PublicCreateRecipeScreen />)
    expect(screen.getByText(en.recipes.create.chooseFile)).toBeTruthy()
    await fireEvent.press(screen.getByText(en.recipes.extraction.unlockUrlScan))
    expect(router.push).toHaveBeenCalledWith({
        pathname: '/(public)/premium', params: { returnTo: '/(public)/recipes/create' },
    })
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('starts the existing review flow from the premium URL form', async () => {
    jest.mocked(createRecipeExtraction).mockResolvedValue({ id: 'draft-1' } as never)
    const screen = await render(<CreateRecipeScreen />)
    await fireEvent.press(screen.getByText(en.recipes.extraction.scanUrl))
    await fireEvent.changeText(screen.getByLabelText(en.recipes.extraction.linkLabel), 'https://example.com/soup')
    await fireEvent.press(screen.getByText(en.recipes.extraction.scanRecipe))
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
        pathname: '/(auth)/recipes/extractions/[id]', params: { id: 'draft-1' },
    }))
})
