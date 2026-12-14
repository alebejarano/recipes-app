import React from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { router } from 'expo-router'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createRecipeExtraction, RecipeExtractionRequestError } from '@/features/recipes/api/recipeExtractionsRepo'
import RecipeLinkImportForm from '../RecipeLinkImportForm'

let mockPremium = true
let mockLoaded = true
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/localization', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'account-a' } }) }))
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({ useStorageStrategy: () => ({ isPremium: mockPremium, isLoaded: mockLoaded }) }))
jest.mock('@/features/recipes/api/recipeExtractionsRepo', () => ({ createRecipeExtraction: jest.fn(), isRecipeExtractionConfigured: () => true, RecipeExtractionRequestError: class extends Error { status: number; code?: string; constructor(message: string, status: number, code?: string) { super(message); this.status = status; this.code = code } } }))

beforeEach(async () => { jest.clearAllMocks(); jest.mocked(createRecipeExtraction).mockReset(); mockPremium = true; mockLoaded = true; await AsyncStorage.clear() })

it('validates links before making a request', async () => {
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'invalid')
    await fireEvent.press(screen.getByText('recipes.extraction.scanRecipe'))
    expect(await screen.findByText('recipes.extraction.invalidLink')).toBeTruthy()
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('gates link extraction for free users', async () => {
    mockPremium = false
    const upgrade = jest.fn()
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={upgrade} />)
    expect(screen.getByLabelText('recipes.extraction.linkLabel')).toHaveProp('editable', false)
    expect(screen.getByText('recipes.extraction.linkPremiumHelp')).toBeTruthy()
    await fireEvent.press(screen.getByText('recipes.extraction.unlockUrlScan'))
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('waits for entitlement hydration before allowing scans or upgrades', async () => {
    mockLoaded = false
    const upgrade = jest.fn()
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={upgrade} />)
    expect(screen.getByLabelText('recipes.extraction.linkLabel')).toHaveProp('editable', false)
    await fireEvent.press(screen.getByText('recipes.extraction.checkingPlan'))
    expect(upgrade).not.toHaveBeenCalled()
    expect(createRecipeExtraction).not.toHaveBeenCalled()

    mockLoaded = true
    await screen.rerender(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={upgrade} />)
    expect(screen.getByLabelText('recipes.extraction.linkLabel')).toHaveProp('editable', true)
    expect(screen.getByText('recipes.extraction.linkCreditNote')).toBeTruthy()
})

it('offers the existing file import without submitting the URL', async () => {
    const importFile = jest.fn()
    const screen = await render(<RecipeLinkImportForm onImportFile={importFile} onRequirePremium={jest.fn()} />)
    await fireEvent.press(screen.getByText('recipes.extraction.scanFileInstead'))
    expect(importFile).toHaveBeenCalledTimes(1)
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('opens the upgrade flow when the backend denies premium access', async () => {
    jest.mocked(createRecipeExtraction).mockRejectedValue(new RecipeExtractionRequestError('Premium required', 403))
    const upgrade = jest.fn()
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={upgrade} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(screen.getByText('recipes.extraction.scanRecipe'))
    await waitFor(() => expect(upgrade).toHaveBeenCalledTimes(1))
    expect(router.push).not.toHaveBeenCalled()
})

it('retains the link and explains a monthly scan limit', async () => {
    jest.mocked(createRecipeExtraction).mockRejectedValue(new RecipeExtractionRequestError('Limit reached', 429, 'monthly_credit_limit_reached'))
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(screen.getByText('recipes.extraction.scanRecipe'))
    expect(await screen.findByText('recipes.extraction.failureMonthlyCreditLimit')).toBeTruthy()
    expect(screen.getByLabelText('recipes.extraction.linkLabel')).toHaveProp('value', 'https://example.com/soup')
    expect(router.push).not.toHaveBeenCalled()
})

it('prevents duplicate submissions and opens the existing review route', async () => {
    let complete!: (value: never) => void
    jest.mocked(createRecipeExtraction).mockReturnValue(new Promise((resolve) => { complete = resolve }))
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://cooking.example.com/p/soup')
    await fireEvent.press(screen.getByText('recipes.extraction.scanRecipe'))
    await fireEvent.press(screen.getByText('recipes.extraction.startingScan'))
    await waitFor(() => expect(createRecipeExtraction).toHaveBeenCalledTimes(1))
    await act(async () => { complete({ id: 'extraction-1' } as never) })
    expect(router.push).toHaveBeenCalledWith({ pathname: '/(auth)/recipes/extractions/[id]', params: { id: 'extraction-1' } })
})

it('reuses the persisted key after a network failure and remount', async () => {
    jest.mocked(createRecipeExtraction).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ id: 'extraction-1' } as never)
    const first = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(first.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(first.getByText('recipes.extraction.scanRecipe'))
    expect(await first.findByText('recipes.extraction.linkRequestFailed')).toBeTruthy()
    await first.unmount()
    const retry = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(retry.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(retry.getByText('recipes.extraction.scanRecipe'))
    await waitFor(() => expect(router.push).toHaveBeenCalled())
    expect(jest.mocked(createRecipeExtraction).mock.calls[1][0]).toEqual(jest.mocked(createRecipeExtraction).mock.calls[0][0])
})

it('does not navigate after the import form has been closed', async () => {
    let complete!: (value: never) => void
    jest.mocked(createRecipeExtraction).mockReturnValue(new Promise((resolve) => { complete = resolve }))
    const screen = await render(<RecipeLinkImportForm onImportFile={jest.fn()} onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(screen.getByText('recipes.extraction.scanRecipe'))
    await waitFor(() => expect(createRecipeExtraction).toHaveBeenCalled())
    await screen.unmount()
    await act(async () => { complete({ id: 'extraction-1' } as never) })
    expect(router.push).not.toHaveBeenCalled()
})
