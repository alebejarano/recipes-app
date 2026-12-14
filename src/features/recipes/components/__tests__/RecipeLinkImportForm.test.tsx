import React from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { router } from 'expo-router'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createRecipeExtraction } from '@/features/recipes/api/recipeExtractionsRepo'
import RecipeLinkImportForm from '../RecipeLinkImportForm'

let mockPremium = true
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/localization', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'account-a' } }) }))
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({ useStorageStrategy: () => ({ isPremium: mockPremium }) }))
jest.mock('@/features/recipes/api/recipeExtractionsRepo', () => ({ createRecipeExtraction: jest.fn(), isRecipeExtractionConfigured: () => true, RecipeExtractionRequestError: class extends Error {} }))

beforeEach(async () => { jest.clearAllMocks(); jest.mocked(createRecipeExtraction).mockReset(); mockPremium = true; await AsyncStorage.clear() })

it('validates links before making a request', async () => {
    const screen = await render(<RecipeLinkImportForm onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'invalid')
    await fireEvent.press(screen.getByText('recipes.documentDetail.extractRecipe'))
    expect(await screen.findByText('recipes.extraction.invalidLink')).toBeTruthy()
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('gates link extraction for free users', async () => {
    mockPremium = false
    const upgrade = jest.fn()
    const screen = await render(<RecipeLinkImportForm onRequirePremium={upgrade} />)
    await fireEvent.press(screen.getByText('recipes.documentDetail.unlockRecipeExtraction'))
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect(createRecipeExtraction).not.toHaveBeenCalled()
})

it('prevents duplicate submissions and opens the existing review route', async () => {
    let complete!: (value: never) => void
    jest.mocked(createRecipeExtraction).mockReturnValue(new Promise((resolve) => { complete = resolve }))
    const screen = await render(<RecipeLinkImportForm onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://cooking.example.com/p/soup')
    await fireEvent.press(screen.getByText('recipes.documentDetail.extractRecipe'))
    await fireEvent.press(screen.getByText('recipes.documentDetail.extractRecipe'))
    await waitFor(() => expect(createRecipeExtraction).toHaveBeenCalledTimes(1))
    await act(async () => { complete({ id: 'extraction-1' } as never) })
    expect(router.push).toHaveBeenCalledWith({ pathname: '/(auth)/recipes/extractions/[id]', params: { id: 'extraction-1' } })
})

it('reuses the persisted key after a network failure and remount', async () => {
    jest.mocked(createRecipeExtraction).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ id: 'extraction-1' } as never)
    const first = await render(<RecipeLinkImportForm onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(first.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(first.getByText('recipes.documentDetail.extractRecipe'))
    expect(await first.findByText('recipes.extraction.linkRequestFailed')).toBeTruthy()
    await first.unmount()
    const retry = await render(<RecipeLinkImportForm onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(retry.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(retry.getByText('recipes.documentDetail.extractRecipe'))
    await waitFor(() => expect(router.push).toHaveBeenCalled())
    expect(jest.mocked(createRecipeExtraction).mock.calls[1][0]).toEqual(jest.mocked(createRecipeExtraction).mock.calls[0][0])
})

it('does not navigate after the import form has been closed', async () => {
    let complete!: (value: never) => void
    jest.mocked(createRecipeExtraction).mockReturnValue(new Promise((resolve) => { complete = resolve }))
    const screen = await render(<RecipeLinkImportForm onRequirePremium={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('recipes.extraction.linkLabel'), 'https://example.com/soup')
    await fireEvent.press(screen.getByText('recipes.documentDetail.extractRecipe'))
    await waitFor(() => expect(createRecipeExtraction).toHaveBeenCalled())
    await screen.unmount()
    await act(async () => { complete({ id: 'extraction-1' } as never) })
    expect(router.push).not.toHaveBeenCalled()
})
