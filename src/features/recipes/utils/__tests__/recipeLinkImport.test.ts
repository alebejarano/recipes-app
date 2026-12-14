import AsyncStorage from '@react-native-async-storage/async-storage'
import { getRecipeLinkSubmission, normalizeRecipeLink, recipeSourceDescription } from '../recipeLinkImport'

beforeEach(async () => { await AsyncStorage.clear() })

it.each(['not a link', 'file:///etc/passwd', 'ftp://example.com/a', 'https://user:pass@example.com/a', 'https://example.com:8080/a'])('rejects invalid recipe links: %s', (value) => {
    expect(normalizeRecipeLink(value)).toBeNull()
})

it('accepts custom domains and normalizes whitespace and fragments', () => {
    expect(normalizeRecipeLink(' https://cooking.example.org/p/soup#ingredients ')).toBe('https://cooking.example.org/p/soup')
})

it('keeps the same submission identity across retries and remounts', async () => {
    const first = await getRecipeLinkSubmission('account-a', 'https://example.com/soup')
    const retry = await getRecipeLinkSubmission('account-a', 'https://example.com/soup')
    expect(retry).toEqual(first)
    expect(first.idempotencyKey).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i)
    expect((await getRecipeLinkSubmission('account-b', first.sourceUrl)).idempotencyKey).not.toBe(first.idempotencyKey)
    expect((await getRecipeLinkSubmission('account-a', 'https://example.com/bread')).idempotencyKey).not.toBe(first.idempotencyKey)
})

it('preserves description, notes and attribution in the existing save payload', () => {
    expect(recipeSourceDescription('Simple soup', 'Serve hot', { type: 'url', url: 'https://example.com/soup', author: 'Ana', publication: 'My Kitchen' },
        { source: 'Source', author: 'Author', publication: 'Publication' })).toBe('Simple soup\n\nServe hot\n\nSource: https://example.com/soup\nAuthor: Ana\nPublication: My Kitchen')
    expect(recipeSourceDescription('Soup', 'Soup', { type: 'pdf', url: null }, { source: 'Source', author: 'Author', publication: 'Publication' })).toBe('Soup')
})
