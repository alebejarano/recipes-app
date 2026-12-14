import AsyncStorage from '@react-native-async-storage/async-storage'

import type { RecipeExtractionSource, UrlRecipeExtractionRequest } from '../api/recipeExtractionsRepo'

export function normalizeRecipeLink(value: string): string | null {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 2048) return null
    try {
        const url = new URL(trimmed)
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.port) return null
        url.hash = ''
        const normalized = url.toString()
        return normalized.length <= 2048 ? normalized : null
    } catch {
        return null
    }
}

function createSubmissionKey(): string {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
    // This identifies a request; it is not an authentication credential.
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
        const random = Math.floor(Math.random() * 16)
        return (character === 'x' ? random : (random & 3) | 8).toString(16)
    })
}

export async function getRecipeLinkSubmission(userId: string, sourceUrl: string): Promise<UrlRecipeExtractionRequest> {
    const storageKey = `recipes:link-submission:${userId}`
    const stored = await AsyncStorage.getItem(storageKey)
    if (stored) {
        try {
            const previous = JSON.parse(stored) as UrlRecipeExtractionRequest
            if (previous.sourceUrl === sourceUrl && previous.sourceType === 'url'
                && typeof previous.idempotencyKey === 'string'
                && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous.idempotencyKey)) {
                return { sourceType: 'url', sourceUrl, idempotencyKey: previous.idempotencyKey }
            }
        } catch { /* Replace an invalid saved submission. */ }
    }
    const submission: UrlRecipeExtractionRequest = { sourceType: 'url', sourceUrl, idempotencyKey: createSubmissionKey() }
    await AsyncStorage.setItem(storageKey, JSON.stringify(submission))
    return submission
}

export function recipeSourceDescription(description: string, notes: string, source: RecipeExtractionSource | undefined,
    labels: { source: string; author: string; publication: string }): string {
    const sections = [...new Set([description.trim(), notes.trim()].filter(Boolean))]
    const sourceUrl = source?.type === 'url' && source.url ? normalizeRecipeLink(source.url) : null
    if (!sourceUrl) return sections.join('\n\n')
    const attribution = [`${labels.source}: ${sourceUrl}`]
    if (typeof source?.author === 'string' && source.author.trim()) attribution.push(`${labels.author}: ${source.author.trim()}`)
    if (typeof source?.publication === 'string' && source.publication.trim()) attribution.push(`${labels.publication}: ${source.publication.trim()}`)
    sections.push(attribution.join('\n'))
    return sections.join('\n\n')
}
