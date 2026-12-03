import { supabase } from '@/lib/supabase'
import { cancelRecipeCreation, createRecipe, type CreateRecipeInput } from '../recipesRepo'

jest.mock('@/lib/supabase', () => ({ supabase: { auth: { getSession: jest.fn() }, rpc: jest.fn(), from: jest.fn() } }))

const input: CreateRecipeInput = {
    clientId: 'persisted-local-id', clientVersion: 2, ownerUserId: 'account-a',
    title: 'Pasta', subtitle: null, description: null, emoji: null, imageUrl: null,
    steps: ['Boil water'], ingredients: [{ kind: 'ingredient', name: 'Pasta', quantity: '100', unit: 'g', notes: '' }],
    folders: ['Dinner'], mealTimes: ['dinner'], prepTimeMinutes: 5, cookTimeMinutes: 10, servings: 2,
}
const saved = {
    id: 'cloud-id', user_id: 'account-a', client_id: input.clientId, title: 'Pasta',
    subtitle: null, description: null, emoji: null, image_url: null, steps_text: 'Boil water', meal_times: ['dinner'],
    prep_time_minutes: 5, cook_time_minutes: 10, servings: 2, created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z',
    recipe_ingredients: [{ id: 'ingredient', kind: 'ingredient', name: 'Pasta', quantity: '100', unit: 'g', notes: null, position: 1 }],
    recipe_folders: [{ folder: { id: 'folder', name: 'Dinner', emoji: '📁' } }],
}

beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { user: { id: 'account-a' } } }, error: null } as never)
    jest.mocked(supabase.rpc).mockResolvedValue({ data: { recipe: saved, committed_version: 1 }, error: null } as never)
})

it('sends one atomic creation request with the persistent ID and complete aggregate', async () => {
    const result = await createRecipe(input)

    expect(supabase.rpc).toHaveBeenCalledWith('create_recipe_idempotent', {
        p_user_id: 'account-a', p_client_id: input.clientId, p_client_version: 2,
        p_recipe: expect.objectContaining({ title: input.title, ingredients: input.ingredients, folders: input.folders, steps_text: 'Boil water' }),
    })
    expect(result).toMatchObject({ id: 'cloud-id', creationVersion: 1, ingredients: [{ name: 'Pasta' }], folders: [{ name: 'Dinner' }] })
    expect(supabase.from).not.toHaveBeenCalled()
})

it('reuses the same key on retry and reports the committed version rather than the attempted version', async () => {
    const first = await createRecipe(input)
    const retried = await createRecipe(input)
    expect(first.id).toBe(retried.id)
    expect(retried.creationVersion).toBe(1)
    expect(jest.mocked(supabase.rpc).mock.calls.every(([, args]) => args?.p_client_id === input.clientId)).toBe(true)
})

it('does not fall back to non-atomic inserts when the server RPC is unavailable', async () => {
    jest.mocked(supabase.rpc).mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Function unavailable' } } as never)
    await expect(createRecipe(input)).rejects.toMatchObject({ code: 'PGRST202' })
    expect(supabase.from).not.toHaveBeenCalled()
})

it('rejects a missing operation identity or changed account before sending a request', async () => {
    await expect(createRecipe({ ...input, clientId: '' })).rejects.toThrow('creation identity')
    await expect(createRecipe({ ...input, ownerUserId: 'account-b' })).rejects.toThrow('account changed')
    expect(supabase.rpc).not.toHaveBeenCalled()
})

it('rejects a malformed or cross-account creation response', async () => {
    jest.mocked(supabase.rpc).mockResolvedValue({ data: { recipe: { ...saved, user_id: 'account-b' }, committed_version: 1 }, error: null } as never)
    await expect(createRecipe(input)).rejects.toThrow('Invalid recipe creation response')
    jest.mocked(supabase.rpc).mockResolvedValue({ data: { recipe: saved, committed_version: null }, error: null } as never)
    await expect(createRecipe(input)).rejects.toThrow('Invalid recipe creation response')
})

it('cancels the stable identity even when no cloud ID was received', async () => {
    await cancelRecipeCreation(input.clientId, 'account-a')
    expect(supabase.rpc).toHaveBeenCalledWith('cancel_recipe_creation', {
        p_user_id: 'account-a', p_client_id: input.clientId, p_recipe_id: null,
    })
})
