import AsyncStorage from '@react-native-async-storage/async-storage'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useAuth } from '@/features/auth/context/AuthContext'
import { listFreeImportLibraryMetadata, type ArchiveImport } from '@/features/recipes/api/freeArchiveRepo'
import { useIsOnline } from '@/lib/useIsOnline'

// Persist the account's verified active slots, not a guessed entitlement.
// Losing reception must not turn a previously allowed import into an archive.
export function useFreeImportAccess(enabled: boolean) {
    const { user } = useAuth()
    const online = useIsOnline()
    const queryClient = useQueryClient()
    const userId = user?.id ?? null
    const localKey = ['recipes', 'library', 'free-active-imports', userId, 'saved']
    const storageKey = `imports:free-access:${userId}`
    const saved = useQuery<ArchiveImport[] | null>({
        queryKey: localKey,
        networkMode: 'always',
        enabled: enabled && Boolean(userId),
        queryFn: async () => {
            try {
                const raw = await AsyncStorage.getItem(storageKey)
                if (!raw) return null
                const snapshot = JSON.parse(raw)
                if (snapshot.userId !== userId || !Array.isArray(snapshot.imports)) return null
                if (!snapshot.imports.every((item: ArchiveImport) => item && typeof item.id === 'string' &&
                    typeof item.isActive === 'boolean' && Number.isFinite(item.bytes) && item.bytes >= 0)) return null
                return snapshot.imports
            } catch {
                return null
            }
        },
    })
    const verified = useQuery({
        queryKey: ['recipes', 'library', 'free-active-imports', userId, 'verified'],
        enabled: enabled && Boolean(userId) && online,
        retry: false,
        queryFn: async ({ signal }) => {
            const imports = await listFreeImportLibraryMetadata()
            if (signal.aborted) throw new Error('Import access verification was cancelled')
            // Hydration may be in flight when the server responds. Cancel its
            // stale result before publishing a newer verified snapshot.
            await queryClient.cancelQueries({ queryKey: localKey, exact: true })
            queryClient.setQueryData(localKey, imports)
            await AsyncStorage.setItem(storageKey, JSON.stringify({ userId, imports })).catch(() => {})
            return imports
        },
    })
    const data = verified.data ?? saved.data ?? undefined
    return {
        data,
        isLoading: enabled && Boolean(userId) && data === undefined && (saved.isLoading || verified.isLoading),
    }
}
