import { onlineManager } from '@tanstack/react-query';
import { resetSyncBackoff, setSyncActive } from '@/features/sync/syncRunner';
import type { DatabaseSync } from 'node:sqlite';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren } from 'react';

import { getAllAsync } from '@/lib/sqlite';
import { supabase } from '@/lib/supabase';
import { setActiveLocalDataOwner } from '@/features/storage/localDataScope';
import * as recipes from '@/features/recipes/storage/localRecipesStorage';
import * as notes from '@/features/notes/storage/localNotesStorage';
import * as recipeApi from '@/features/recipes/api/recipesRepo';
import * as noteApi from '@/features/notes/api/notesRepo';
import { deleteRecipePdfAttachmentsForRecipe } from '@/features/recipes/storage/recipePdfStorage';
import { triggerRecipeSync } from '@/features/recipes/sync/recipeSync';
import { triggerNoteSync } from '@/features/notes/sync/noteSync';
import { useCreateRecipe } from '@/features/recipes/hooks/useCreateRecipe';
import { useStrategyRecipe, useStrategyRecipesList, useStrategyUpdateRecipe, useStrategyDeleteRecipe } from '@/features/recipes/hooks/useStrategyRecipes';
import { upgradeToPremium } from '@/features/subscription/services/upgradeToPremium';
import type { RecipeFormSubmitValues } from '@/features/recipes/components/RecipeForm';

// Run the production storage SQL against real SQLite; mocking its conditional
// updates would miss exactly the races these tests are intended to prevent.
let mockDatabase: DatabaseSync;
jest.mock('@/lib/sqlite', () => ({
    getAllAsync: jest.fn(async (sql: string, params = []) => mockDatabase.prepare(sql).all(...params)),
    getFirstAsync: jest.fn(async (sql: string, params = []) => mockDatabase.prepare(sql).get(...params) ?? null),
    runSqlAsync: jest.fn(async (sql: string, params = []) => {
        const result = mockDatabase.prepare(sql).run(...params);
        return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) };
    }),
    runSqlBatchAsync: jest.fn(async (statements: { sql: string; params?: (string | number | null)[] }[]) => {
        mockDatabase.exec('BEGIN');
        try {
            for (const statement of statements) mockDatabase.prepare(statement.sql).run(...(statement.params ?? []));
            mockDatabase.exec('COMMIT');
        } catch (error) {
            mockDatabase.exec('ROLLBACK');
            throw error;
        }
    }),
}));
jest.mock('@/lib/localSqliteMigration', () => ({ ensureLocalSqliteMigrationReady: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/features/auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));
jest.mock('@/features/storage/context/StorageStrategyContext', () => ({ useStorageStrategy: () => ({ isPremium: true, cloudSyncEnabled: true }) }));
jest.mock('@/features/storage/hooks/useStorageDataMode', () => ({ useStorageDataMode: () => ({ shouldUseLocalData: false, isStorageModeReady: true }) }));
jest.mock('@/lib/supabase', () => ({
    supabase: { auth: { getSession: jest.fn(), refreshSession: jest.fn() }, functions: { invoke: jest.fn() } },
}));
jest.mock('@/features/recipes/api/recipesRepo', () => ({
    createRecipe: jest.fn(), cancelRecipeCreation: jest.fn(), updateRecipe: jest.fn(), deleteRecipeById: jest.fn(), listRecipes: jest.fn(),
    ensureCloudRecipeImageUrl: jest.fn(async (url: string | null) => url),
}));
jest.mock('@/features/notes/api/notesRepo', () => ({
    createNote: jest.fn(), updateNote: jest.fn(), deleteNoteById: jest.fn(), listNotes: jest.fn(),
}));
jest.mock('@/features/recipes/storage/recipePdfStorage', () => ({ deleteRecipePdfAttachmentsForRecipe: jest.fn() }));
jest.mock('@/features/recipes/storage/recipeCoverStorage', () => ({
    copyLocalRecipeCover: jest.fn(), isManagedLocalRecipeCoverUri: jest.fn(() => false), removeLocalRecipeCover: jest.fn(),
}));
jest.mock('@/features/recipes/storage/importsStorage', () => ({
    isManagedLocalImportImageUri: jest.fn(() => false), removeImportByUri: jest.fn(),
}));
jest.mock('@/features/recipes/api/importsRepo', () => ({ uploadPremiumImport: jest.fn() }));
jest.mock('@/features/recipes/api/recipeDocumentsCloudRepo', () => ({
    listCloudRecipeDocumentsPage: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    listDeletedCloudRecipeDocumentIds: jest.fn().mockResolvedValue([]),
}));
jest.mock('@/features/recipes/storage/recipeDocumentStorage', () => ({
    listDirtyLocalRecipeDocumentRowsForSync: jest.fn().mockResolvedValue([]),
    listRecipeDocuments: jest.fn().mockResolvedValue([]),
}));
jest.mock('@/features/storage/localAccountLinking', () => ({ tagLocalDataAsMigratable: jest.fn() }));
jest.mock('@/features/folders/sync/folderSync', () => ({ triggerFolderSync: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/productionLogger', () => ({ getErrorCategory: jest.fn(() => 'network'), logOperationalEvent: jest.fn() }));

const values: RecipeFormSubmitValues = {
    title: 'Edited locally', subtitle: null, description: null, emoji: null, imageUrl: null,
    ingredients: [], steps: [], folders: [], mealTimes: ['dinner'],
    prepTimeMinutes: null, cookTimeMinutes: null, servings: null,
};
const updatedAt = '2026-12-01T10:00:00.000Z';

function cloudRecipe(id = 'cloud-1'): recipeApi.RecipeCreationResult {
    return {
        ...values, id, userId: 'user-1', clientId: null, title: 'Older cloud value',
        ingredients: [], folders: [], steps: [], mealTimes: ['dinner'], createdAt: updatedAt, updatedAt, creationVersion: 1,
    };
}
function cloudNote(id = 'cloud-1'): noteApi.Note {
    return { id, userId: 'user-1', title: 'Older cloud value', content: 'Old content', pinnedAt: null, createdAt: updatedAt, updatedAt };
}

const subjects = [
    {
        name: 'recipes', table: 'local_recipes',
        ack: recipes.markLocalRecipeSynced, purge: recipes.purgeLocalRecipeRow,
        edit: (id: string) => recipes.updateLocalRecipe(id, values), remove: recipes.deleteLocalRecipe,
        dirty: recipes.listDirtyLocalRecipeRowsForSync, trigger: triggerRecipeSync,
        merge: (items: unknown[]) => recipes.mergeCloudRecipesIntoLocal({ ownerUserId: 'user-1', cloudRecipes: items as recipeApi.Recipe[] }),
        cloud: cloudRecipe, create: recipeApi.createRecipe as jest.Mock,
        update: recipeApi.updateRecipe as jest.Mock, delete: recipeApi.deleteRecipeById as jest.Mock,
    },
    {
        name: 'notes', table: 'local_notes',
        ack: notes.markLocalNoteSynced, purge: notes.purgeLocalNoteRow,
        edit: (id: string) => notes.updateLocalNote(id, { title: values.title, content: 'New content' }), remove: notes.deleteLocalNote,
        dirty: notes.listDirtyLocalNoteRowsForSync, trigger: triggerNoteSync,
        merge: (items: unknown[]) => notes.mergeCloudNotesIntoLocal({ ownerUserId: 'user-1', cloudNotes: items as noteApi.Note[] }),
        cloud: cloudNote, create: noteApi.createNote as jest.Mock,
        update: noteApi.updateNote as jest.Mock, delete: noteApi.deleteNoteById as jest.Mock,
    },
];

type Subject = typeof subjects[number];
type Row = { title: string; version: number | null; dirty: number; cloud_id: string | null; deleted_at: string | null; updated_at: string; last_synced_at: string | null };
function row(subject: Subject): Row | undefined {
    return mockDatabase.prepare(`SELECT * FROM ${subject.table} WHERE id = 'local-1'`).get() as Row | undefined;
}
function seed(subject: Subject, cloudId: string | null = 'cloud-1', dirty = 1) {
    mockDatabase.prepare(`INSERT INTO ${subject.table}
        (id, title, created_at, updated_at, owner_user_id, cloud_id, dirty, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('local-1', 'Original', updatedAt, updatedAt, 'user-1', cloudId, dirty, 1);
}
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

beforeEach(async () => {
    onlineManager.setOnline(true); setSyncActive(true); resetSyncBackoff();
    jest.clearAllMocks();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    mockDatabase = new DatabaseSync(':memory:');
    mockDatabase.exec(`
        CREATE TABLE local_recipes (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT, description TEXT, emoji TEXT, image_url TEXT,
            steps_text TEXT, ingredients_json TEXT NOT NULL DEFAULT '[]', folders_json TEXT NOT NULL DEFAULT '[]',
            meal_times_json TEXT NOT NULL DEFAULT '["dinner"]', prep_time_minutes INTEGER, cook_time_minutes INTEGER,
            servings INTEGER, created_at TEXT, updated_at TEXT, deleted_at TEXT, owner_user_id TEXT,
            cloud_id TEXT, dirty INTEGER, version INTEGER, last_synced_at TEXT
        );
        CREATE TABLE local_notes (
            id TEXT PRIMARY KEY, title TEXT, content TEXT, pinned_at TEXT, created_at TEXT, updated_at TEXT,
            deleted_at TEXT, owner_user_id TEXT, cloud_id TEXT, dirty INTEGER, version INTEGER, last_synced_at TEXT
        );
        CREATE TABLE local_folders (
            id TEXT PRIMARY KEY, name TEXT, emoji TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT,
            owner_user_id TEXT, cloud_id TEXT, dirty INTEGER, version INTEGER, last_synced_at TEXT
        );
    `);
    setActiveLocalDataOwner('user-1');
    await AsyncStorage.clear();
    await AsyncStorage.setItem('subscription:plan:user:user-1', 'premium');
    (supabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session: { user: { id: 'user-1' } } }, error: null });
    (supabase.auth.refreshSession as jest.Mock).mockResolvedValue({ data: { session: { access_token: 'access' } }, error: null });
    (recipeApi.listRecipes as jest.Mock).mockResolvedValue([]);
    (recipeApi.cancelRecipeCreation as jest.Mock).mockResolvedValue(undefined);
    (noteApi.listNotes as jest.Mock).mockResolvedValue([]);
    for (const subject of subjects) {
        subject.create.mockResolvedValue(subject.cloud());
        subject.update.mockResolvedValue(subject.cloud());
        subject.delete.mockResolvedValue(undefined);
    }
});

afterEach(() => { setSyncActive(false); resetSyncBackoff(); onlineManager.setOnline(true); mockDatabase.close(); });

describe.each(subjects)('$name sync concurrency', (subject) => {
    it.each([1, null])('acknowledges the exact version (%s) without changing the local edit timestamp', async (version) => {
        seed(subject);
        mockDatabase.prepare(`UPDATE ${subject.table} SET version = ? WHERE id = 'local-1'`).run(version);
        expect((await subject.dirty())[0].version).toBe(1);
        await subject.ack({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'cloud-1', uploadedVersion: 1 });
        expect(row(subject)).toMatchObject({ version, dirty: 0, deleted_at: null, updated_at: updatedAt });
        expect(row(subject)!.last_synced_at).not.toBeNull();
    });

    it.each(['edit', 'delete'] as const)('retains a newer %s and links a newly uploaded cloud record', async (change) => {
        seed(subject, null);
        if (change === 'edit') await subject.edit('local-1');
        else await subject.remove('local-1');
        const changed = row(subject)!;
        await subject.ack({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'created-cloud', uploadedVersion: 1 });

        expect(row(subject)).toMatchObject({ ...changed, cloud_id: 'created-cloud', version: 2, dirty: 1 });
        expect((await subject.dirty())[0]).toMatchObject({ version: 2, cloudId: 'created-cloud' });
    });

    it('does not acknowledge another owner or replace an established cloud mapping', async () => {
        seed(subject);
        await subject.ack({ localId: 'local-1', ownerUserId: 'other-user', cloudId: 'cloud-1', uploadedVersion: 1 });
        await subject.ack({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'other-cloud', uploadedVersion: 1 });
        expect(row(subject)).toMatchObject({ dirty: 1, cloud_id: 'cloud-1', last_synced_at: null });
    });

    it('never clears a tombstone even when its version matches the acknowledgement', async () => {
        seed(subject);
        mockDatabase.prepare(`UPDATE ${subject.table} SET deleted_at = ? WHERE id = 'local-1'`).run(updatedAt);
        await subject.ack({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'cloud-1', uploadedVersion: 1 });

        expect(row(subject)).toMatchObject({ version: 1, dirty: 1, deleted_at: updatedAt, last_synced_at: null });
    });

    it('increments versions atomically when local saves overlap', async () => {
        seed(subject);
        await Promise.all([subject.edit('local-1'), subject.edit('local-1')]);
        expect(row(subject)).toMatchObject({ version: 3, dirty: 1 });
    });

    it('does not purge a newer tombstone or a row whose cloud mapping changed', async () => {
        seed(subject);
        await subject.remove('local-1');
        await subject.remove('local-1');
        await subject.purge({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'cloud-1', uploadedVersion: 2 });
        expect(row(subject)).toMatchObject({ version: 3, dirty: 1 });
        await subject.purge({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'other-cloud', uploadedVersion: 3 });
        expect(row(subject)).toBeDefined();
        await subject.purge({ localId: 'local-1', ownerUserId: 'user-1', cloudId: 'cloud-1', uploadedVersion: 3 });
        expect(row(subject)).toBeUndefined();
    });

    it.each(['edit', 'delete'] as const)('protects a %s made after a cloud merge reads the row', async (change) => {
        seed(subject, 'cloud-1', 0);
        const query = getAllAsync as jest.Mock;
        const read = query.getMockImplementation()!;
        query.mockImplementationOnce(async (...args) => {
            const rows = await read(...args);
            if (change === 'edit') await subject.edit('local-1');
            else await subject.remove('local-1');
            return rows;
        });
        await subject.merge([subject.cloud()]);

        expect(row(subject)).toMatchObject({ version: 2, dirty: 1 });
        if (change === 'edit') expect(row(subject)!.title).toBe('Edited locally');
        else expect(row(subject)!.deleted_at).not.toBeNull();
    });

    it('does not remove a newly edited row or its attachments during cloud deletion reconciliation', async () => {
        seed(subject, 'cloud-1', 0);
        const query = getAllAsync as jest.Mock;
        const read = query.getMockImplementation()!;
        query.mockImplementationOnce(async (...args) => {
            const rows = await read(...args);
            await subject.edit('local-1');
            return rows;
        });
        await subject.merge([subject.cloud('another-cloud')]);

        expect(row(subject)).toMatchObject({ title: 'Edited locally', version: 2, dirty: 1 });
        expect(deleteRecipePdfAttachmentsForRecipe).not.toHaveBeenCalled();
    });

    it.each(['create', 'update'] as const)('resends an edit made during a %s as an update to the returned cloud ID', async (operation) => {
        seed(subject, operation === 'create' ? null : 'cloud-1');
        const created = deferred<recipeApi.Recipe | noteApi.Note>();
        const updated = deferred<void>();
        subject.update.mockReturnValue(updated.promise);
        const upload = operation === 'create' ? subject.create : subject.update;
        upload.mockReturnValueOnce(created.promise);
        const syncing = subject.trigger();
        await waitFor(() => expect(upload).toHaveBeenCalled());
        await subject.edit('local-1');
        const resync = subject.trigger();
        expect(resync).toBe(syncing);
        created.resolve(subject.cloud());
        await waitFor(() => expect(subject.update).toHaveBeenCalledTimes(operation === 'create' ? 1 : 2));

        expect(row(subject)).toMatchObject({ title: 'Edited locally', version: 2, dirty: 1, cloud_id: 'cloud-1' });
        expect(subject.update).toHaveBeenCalledWith('cloud-1', expect.objectContaining({ title: 'Edited locally' }));
        updated.resolve();
        await syncing;

        expect(subject.create).toHaveBeenCalledTimes(operation === 'create' ? 1 : 0);
        expect(row(subject)).toMatchObject({ version: 2, dirty: 0 });
    });

    it.each(['create', 'update'] as const)('keeps a deletion made during a %s until that cloud record is deleted', async (operation) => {
        seed(subject, operation === 'create' ? null : 'cloud-1');
        const created = deferred<recipeApi.Recipe | noteApi.Note>();
        const deleted = deferred<void>();
        const upload = operation === 'create' ? subject.create : subject.update;
        upload.mockReturnValueOnce(created.promise);
        subject.delete.mockReturnValue(deleted.promise);
        const syncing = subject.trigger();
        await waitFor(() => expect(upload).toHaveBeenCalled());
        await subject.remove('local-1');
        subject.trigger();
        created.resolve(subject.cloud());
        await waitFor(() => expect(subject.delete).toHaveBeenCalledWith('cloud-1'));

        expect(row(subject)).toMatchObject({ version: 2, dirty: 1, cloud_id: 'cloud-1' });
        expect(row(subject)!.deleted_at).not.toBeNull();
        deleted.resolve();
        await syncing;
        expect(row(subject)).toBeUndefined();
    });
});

it.each(['edit', 'delete'] as const)('uses the uploaded snapshot versions for Premium migration acknowledgements after a local %s', async (change) => {
    for (const subject of subjects) seed(subject, null);
    const response = deferred<{ data: unknown; error: null }>();
    (supabase.functions.invoke as jest.Mock).mockReturnValue(response.promise);
    for (const subject of subjects) {
        subject.update.mockRejectedValue(new Error('Network request failed'));
        subject.delete.mockRejectedValue(new Error('Network request failed'));
    }
    const migrating = upgradeToPremium({ userId: 'user-1', billingCycle: 'month', setPlan: jest.fn(), setUpgradeStatus: jest.fn() });
    await waitFor(() => expect(supabase.functions.invoke).toHaveBeenCalled());
    for (const subject of subjects) {
        if (change === 'edit') await subject.edit('local-1');
        else await subject.remove('local-1');
    }
    response.resolve({ data: { canonical: {
        recipes: [{ id: 'cloud-1', clientId: 'local-1' }],
        notes: [{ id: 'cloud-1', clientId: 'local-1' }],
        folders: [],
    } }, error: null });
    await migrating;

    for (const subject of subjects) {
        expect(row(subject)).toMatchObject({ version: 2, dirty: 1, cloud_id: 'cloud-1' });
        if (change === 'edit') expect(row(subject)!.title).toBe('Edited locally');
        else expect(row(subject)!.deleted_at).not.toBeNull();
    }
});

describe('durable recipe creation', () => {
    it('saves in airplane mode without waiting for any cloud operation', async () => {
        onlineManager.setOnline(false);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
        const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
        const rendered = await renderHook(() => useCreateRecipe(), { wrapper });
        await act(async () => {
            const saved = await rendered.result.current.mutateAsync(values);
            expect(await recipes.getLocalRecipe(saved.id)).toMatchObject({ title: values.title });
        });
        expect(recipeApi.createRecipe).not.toHaveBeenCalled();
        expect(supabase.auth.getSession).not.toHaveBeenCalled();
        expect(rendered.result.current.isPaused).toBe(false);
        await rendered.unmount();
        client.clear();
    });

    it('finishes a connected save while its background upload is still pending', async () => {
        const response = deferred<recipeApi.RecipeCreationResult>();
        (recipeApi.createRecipe as jest.Mock).mockReturnValue(response.promise);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
        const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
        const rendered = await renderHook(() => useCreateRecipe(), { wrapper });
        await act(async () => { await rendered.result.current.mutateAsync(values); });
        await waitFor(() => expect(recipeApi.createRecipe).toHaveBeenCalledTimes(1));
        try {
            // Mutation notifications are batched independently of the worker.
            // Its successful UI state must arrive while the upload is pending.
            await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
            expect((await recipes.listDirtyLocalRecipeRowsForSync())).toHaveLength(1);
        } finally {
            await act(async () => { response.resolve(cloudRecipe()); await triggerRecipeSync(); });
            await rendered.unmount();
            client.clear();
        }
    });

    it('reads, edits, and deletes a cloud-linked recipe entirely through SQLite offline', async () => {
        seed(subjects[0], 'cloud-1', 0);
        onlineManager.setOnline(false);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
        const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
        const rendered = await renderHook(() => ({
            list: useStrategyRecipesList(),
            detail: useStrategyRecipe('cloud-1'),
            update: useStrategyUpdateRecipe('cloud-1'),
            remove: useStrategyDeleteRecipe(),
        }), { wrapper });
        await waitFor(() => expect(rendered.result.current.list.data).toHaveLength(1));
        expect(rendered.result.current.detail.data).toMatchObject({ title: 'Original' });
        await act(async () => { await rendered.result.current.update.mutateAsync(values); });
        await waitFor(() => expect(rendered.result.current.detail.data).toMatchObject({ title: values.title }));
        expect(row(subjects[0])).toMatchObject({ version: 2, dirty: 1 });
        await act(async () => { await rendered.result.current.remove.mutateAsync('cloud-1'); });
        await waitFor(() => expect(rendered.result.current.list.data).toEqual([]));
        expect(row(subjects[0])!.deleted_at).not.toBeNull();
        expect(supabase.auth.getSession).not.toHaveBeenCalled();
        expect(recipeApi.updateRecipe).not.toHaveBeenCalled();
        expect(recipeApi.deleteRecipeById).not.toHaveBeenCalled();
        await rendered.unmount();
        client.clear();
    });

    async function interruptedCreation() {
        let online = false;
        const committed = new Map<string, recipeApi.RecipeCreationResult>();
        const create = recipeApi.createRecipe as jest.Mock;
        create.mockImplementation(async (input: recipeApi.CreateRecipeInput) => {
            // The complete outbox entry must already exist before the first
            // request. Simulate a commit whose response gets lost in transit.
            const persisted = mockDatabase.prepare('SELECT * FROM local_recipes WHERE id = ?').get(input.clientId);
            expect(persisted).toMatchObject({ owner_user_id: 'user-1', dirty: 1 });
            if (!committed.has(input.clientId)) committed.set(input.clientId, { ...cloudRecipe(), clientId: input.clientId, creationVersion: input.clientVersion });
            if (!online) throw new Error('Network request failed after commit');
            return committed.get(input.clientId);
        });
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false, gcTime: 0 } } });
        const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
        const rendered = await renderHook(() => useCreateRecipe(), { wrapper });
        let saved!: Awaited<ReturnType<typeof recipes.createLocalRecipe>>;
        await act(async () => { saved = await rendered.result.current.mutateAsync(values); });
        await triggerRecipeSync();
        await rendered.unmount();
        client.clear();
        expect(committed.size).toBe(1);
        expect(mockDatabase.prepare('SELECT count(*) AS count FROM local_recipes').get()!.count).toBe(1);
        expect(mockDatabase.prepare('SELECT cloud_id FROM local_recipes WHERE id = ?').get(saved.id)!.cloud_id).toBeNull();
        return { committed, id: saved.id, reconnect: () => { online = true; resetSyncBackoff(); } };
    }

    it('reuses the persisted ID after a lost response and UI restart without a second fallback row', async () => {
        const state = await interruptedCreation();
        state.reconnect();
        await triggerRecipeSync();

        expect(state.committed.size).toBe(1);
        expect(mockDatabase.prepare('SELECT * FROM local_recipes WHERE id = ?').get(state.id)).toMatchObject({ dirty: 0, cloud_id: 'cloud-1' });
        expect(mockDatabase.prepare('SELECT count(*) AS count FROM local_recipes').get()!.count).toBe(1);
        expect((recipeApi.createRecipe as jest.Mock).mock.calls.every(([input]) => input.clientId === state.id)).toBe(true);
    });

    it('uploads a newer edit separately when a creation retry returns an older committed version', async () => {
        const state = await interruptedCreation();
        await recipes.updateLocalRecipe(state.id, { ...values, title: 'Newer edit after interruption' });
        state.reconnect();
        await triggerRecipeSync();

        expect(state.committed.size).toBe(1);
        expect(recipeApi.updateRecipe).toHaveBeenCalledWith('cloud-1', expect.objectContaining({ title: 'Newer edit after interruption' }));
        expect(mockDatabase.prepare('SELECT * FROM local_recipes WHERE id = ?').get(state.id)).toMatchObject({ version: 2, dirty: 0, cloud_id: 'cloud-1' });
    });

    it('cancels an unacknowledged creation before discarding its local deletion marker', async () => {
        const state = await interruptedCreation();
        await recipes.deleteLocalRecipe(state.id);
        (recipeApi.cancelRecipeCreation as jest.Mock).mockImplementation(async (id: string) => {
            expect(mockDatabase.prepare('SELECT deleted_at FROM local_recipes WHERE id = ?').get(id)!.deleted_at).not.toBeNull();
            state.committed.delete(id);
        });
        state.reconnect();
        await triggerRecipeSync();

        expect(recipeApi.cancelRecipeCreation).toHaveBeenCalledWith(state.id, 'user-1');
        expect(state.committed.size).toBe(0);
        expect(mockDatabase.prepare('SELECT * FROM local_recipes WHERE id = ?').get(state.id)).toBeUndefined();
    });
});
