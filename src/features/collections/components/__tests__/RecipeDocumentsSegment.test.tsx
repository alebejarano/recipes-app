import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { StyleSheet, Text, View } from 'react-native'
import { router } from 'expo-router'

import RecipeDocumentsSegment from '../RecipeDocumentsSegment'
import RecipeSegmentedTabs from '../RecipeSegmentedTabs'
import { useRecipeDocuments } from '@/features/recipes/hooks/useRecipeDocuments'
import { en } from '@/localization/translations/en'

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/features/home/utils/homeFormatters', () => ({ formatRelativeDay: () => 'Today' }))
jest.mock('@/features/recipes/hooks/useRecipeDocuments', () => ({
    useRecipeDocuments: jest.fn(),
    useDeleteRecipeDocument: () => ({ mutateAsync: jest.fn() }),
}))
jest.mock('@/localization', () => ({
    useTranslation: () => ({
        t: (key: string) => {
            const translations = jest.requireActual<typeof import('@/localization/translations/en')>('@/localization/translations/en').en
            const value = key.split('.').reduce<unknown>((current, part) =>
                current && typeof current === 'object' ? (current as Record<string, unknown>)[part] : undefined,
            translations)
            return typeof value === 'string' ? value : key
        },
    }),
}))

const text = en.collections.documentsSegment
const savedFile = { id: 'local-file', title: 'Family recipes.pdf', createdAt: '2026-12-01T00:00:00Z', fileSize: 123 }
const mockQuery = useRecipeDocuments as jest.Mock

beforeEach(() => {
    jest.clearAllMocks()
    mockQuery.mockReturnValue({
        data: [], isLoading: false, isError: false, isFetching: false,
        availabilityNotice: null, canRetryRetrieval: false, retryRetrieval: jest.fn().mockResolvedValue(undefined),
    })
})

it('explains an empty offline view instead of showing the genuine empty-library message', async () => {
    mockQuery.mockReturnValue({ ...mockQuery(), availabilityNotice: 'offline' })
    const view = await render(<RecipeDocumentsSegment bottomPadding={0} />)
    expect(view.getByText(text.availability.offline.title)).toBeTruthy()
    expect(view.getByText(text.availability.offline.body)).toBeTruthy()
    expect(view.queryByText(text.emptyTitle)).toBeNull()
    expect(view.queryByRole('button', { name: text.retryRetrieval })).toBeNull()
})

it('keeps downloaded files visible alongside the offline explanation', async () => {
    mockQuery.mockReturnValue({ ...mockQuery(), data: [savedFile], availabilityNotice: 'offline' })
    const view = await render(<RecipeDocumentsSegment bottomPadding={0} />)
    expect(view.getByText(savedFile.title)).toBeTruthy()
    expect(view.getByText(text.availability.offline.body)).toBeTruthy()
})

it('keeps existing files visible when a later cloud page fails', async () => {
    mockQuery.mockReturnValue({ ...mockQuery(), data: [savedFile], isError: true, availabilityNotice: 'unavailable', canRetryRetrieval: true })
    const view = await render(<RecipeDocumentsSegment bottomPadding={0} />)
    expect(view.getByText(savedFile.title)).toBeTruthy()
    expect(view.getByText(text.availability.unavailable.body)).toBeTruthy()
    expect(view.queryByText(text.loadFailedTitle)).toBeNull()
})

it('offers retrieval for missing downloads, prevents repeated taps, and clears after recovery', async () => {
    let finish!: () => void
    const retry = jest.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    mockQuery.mockReturnValue({ ...mockQuery(), data: [savedFile], availabilityNotice: 'not-downloaded', canRetryRetrieval: true, retryRetrieval: retry })
    const view = await render(<RecipeDocumentsSegment bottomPadding={0} />)
    expect(view.getByText(text.availability['not-downloaded'].title)).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: text.retryRetrieval }))
    await waitFor(() => expect(view.getByRole('button', { name: text.retrieving })).toBeDisabled())
    expect(retry).toHaveBeenCalledTimes(1)
    mockQuery.mockReturnValue({ ...mockQuery(), availabilityNotice: null })
    await act(async () => { finish() })
    expect(view.queryByText(text.availability['not-downloaded'].title)).toBeNull()
    expect(view.getByText(savedFile.title)).toBeTruthy()
})

it('shows a genuine empty state after successfully checking the library', async () => {
    const view = await render(<RecipeDocumentsSegment bottomPadding={0} />)
    expect(view.getByText(text.emptyTitle)).toBeTruthy()
    expect(view.queryByText(text.availability.offline.title)).toBeNull()
})

it.each([
    { mode: 'auth' as const, pathname: '/(auth)/recipes/create' },
    { mode: 'public' as const, pathname: '/(public)/recipes/create' },
])('keeps the empty-state import button inside a scrollable area with bottom clearance in $mode mode', async ({ mode, pathname }) => {
    const changeSegment = jest.fn()
    const view = await render(
        <RecipeDocumentsSegment
            bottomPadding={120}
            mode={mode}
            header={
                <View>
                    <Text>{en.collections.title}</Text>
                    <RecipeSegmentedTabs value="documents" onChange={changeSegment} />
                    {mode === 'public' ? <Text>{en.collections.detail.publicHint}</Text> : null}
                </View>
            }
        />
    )
    const scroll = view.getByTestId('imports-empty-scroll')
    expect(StyleSheet.flatten(scroll.props.style)).toMatchObject({ flex: 1, minHeight: 0 })
    expect(StyleSheet.flatten(scroll.props.contentContainerStyle)).toMatchObject({ flexGrow: 1, paddingBottom: 120 })
    expect(within(scroll).getByText(en.collections.title)).toBeTruthy()
    if (mode === 'public') {
        expect(within(scroll).getByText(en.collections.detail.publicHint)).toBeTruthy()
    }
    await fireEvent.press(within(scroll).getByText(en.collections.tabs.folders))
    expect(changeSegment).toHaveBeenCalledWith('folders')
    expect(within(scroll).getByText(text.helper)).toBeTruthy()
    expect(within(scroll).getByText(text.emptyBody)).toBeTruthy()
    await fireEvent.press(within(scroll).getByRole('button', { name: text.importA11y }))
    expect(router.push).toHaveBeenCalledWith(expect.objectContaining({ pathname, params: expect.objectContaining({ entry: 'pdf' }) }))
})

it('keeps availability notices and retry actions in the same scrollable empty view', async () => {
    mockQuery.mockReturnValue({ ...mockQuery(), availabilityNotice: 'unavailable', canRetryRetrieval: true })
    const view = await render(<RecipeDocumentsSegment bottomPadding={120} />)
    const scroll = view.getByTestId('imports-empty-scroll')
    expect(within(scroll).getByText(text.availability.unavailable.body)).toBeTruthy()
    expect(within(scroll).getByRole('button', { name: text.retryRetrieval })).toBeTruthy()
})

it('keeps populated imports in their existing list without an extra surrounding scroll view', async () => {
    mockQuery.mockReturnValue({ ...mockQuery(), data: [savedFile] })
    const view = await render(<RecipeDocumentsSegment bottomPadding={120} />)
    expect(view.queryByTestId('imports-empty-scroll')).toBeNull()
    expect(view.getByText(savedFile.title)).toBeTruthy()
})
