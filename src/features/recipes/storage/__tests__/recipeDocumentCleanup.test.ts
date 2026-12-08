import { listRecipeDocuments } from '../recipeDocumentStorage'
import { getAllAsync, runSqlAsync } from '@/lib/sqlite'
import { setActiveLocalDataOwner } from '@/features/storage/localDataScope'

jest.mock('@/lib/fileSystem', () => ({
    Directory: class { uri = 'file:///documents/recipe-documents' },
    Paths: { document: 'file:///documents' },
    File: class {
        uri: string
        constructor(uri: string) { this.uri = uri }
        get exists() {
            if (this.uri.includes('protected')) throw new Error('File access temporarily unavailable')
            return true
        }
    },
}))
jest.mock('@/lib/sqlite', () => ({ getAllAsync: jest.fn(), runSqlAsync: jest.fn(), runSqlBatchAsync: jest.fn().mockResolvedValue(undefined) }))

it('keeps synced import metadata when a native file check fails temporarily', async () => {
    setActiveLocalDataOwner('user-id')
    const stored = {
        id: 'local-import', cloud_id: 'server-import', owner_user_id: 'user-id', dirty: 0,
        title: 'Saved PDF', file_name: 'saved.pdf', file_uri: 'file:///protected.pdf',
        file_size: 123, created_at: '2026-12-01T00:00:00Z',
    }
    jest.mocked(getAllAsync).mockImplementation(async (sql) => {
        if (sql.startsWith('PRAGMA')) return ['owner_user_id', 'cloud_id', 'dirty', 'last_synced_at', 'last_sync_error', 'sync_attempt_count'].map((name) => ({ name })) as never
        return [stored] as never
    })
    try {
        await expect(listRecipeDocuments()).resolves.toEqual([{
            id: 'local-import', cloudId: 'server-import', title: 'Saved PDF', fileName: 'saved.pdf',
            fileUri: 'file:///protected.pdf', fileSize: 123, createdAt: stored.created_at,
        }])
        expect(runSqlAsync).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM recipe_documents'), expect.anything())
        expect(runSqlAsync).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE imports'), expect.anything())
    } finally {
        setActiveLocalDataOwner(null)
    }
})
