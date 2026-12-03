import { act, renderHook, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useContext, type PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AuthApiError, AuthRetryableFetchError, type AuthChangeEvent, type Session } from '@supabase/supabase-js';

import { AuthProvider, useAuth } from '@/features/auth/context/AuthContext';
import { StorageStrategyProvider, useStorageStrategy } from '@/features/storage/context/StorageStrategyContext';
import { useStorageDataMode } from '@/features/storage/hooks/useStorageDataMode';
import { getLocalDataScopeKey, setActiveLocalDataOwner } from '@/features/storage/localDataScope';
import { SubscriptionContext } from '@/features/subscription/context/SubscriptionContext';
import { getPersistedSessionUser, supabase } from '@/lib/supabase';

jest.mock('@/lib/supabase', () => ({
    getPersistedSessionUser: jest.fn(),
    supabase: {
        auth: {
            getSession: jest.fn(),
            signInWithPassword: jest.fn(),
            signOut: jest.fn(),
            signUp: jest.fn(),
            onAuthStateChange: jest.fn(),
        },
    },
}));

jest.mock('expo-linking', () => ({
    getInitialURL: jest.fn().mockResolvedValue(null),
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
}));

jest.mock('expo-router', () => ({
    router: { replace: jest.fn() },
}));

jest.mock('@/localization', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('@/features/shopping-list/store/useShoppingListStore', () => ({
    useShoppingListStore: { getState: () => ({ resetForAccountChange: jest.fn() }) },
}));
jest.mock('@/features/shopping-list/storage/shoppingListStorage', () => ({
    migrateGuestShoppingListToAccount: jest.fn().mockResolvedValue(undefined),
    migrateLegacyShoppingListToAccount: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/features/storage/localAccountLinking', () => ({ tagLocalDataAsMigratable: jest.fn() }));

const mockGetSession = supabase.auth.getSession as jest.Mock;
const mockGetPersistedSessionUser = getPersistedSessionUser as jest.Mock;
const mockSignInWithPassword = supabase.auth.signInWithPassword as jest.Mock;
const mockSignOut = supabase.auth.signOut as jest.Mock;
const mockSignUp = supabase.auth.signUp as jest.Mock;
const mockOnAuthStateChange = supabase.auth.onAuthStateChange as jest.Mock;
const mockUnsubscribe = jest.fn();
const identityKey = 'auth:last_local_account_user_v1';
const restoredSession = {
    user: { id: 'user-1', email: 'cook@example.com' },
} as Session;

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
    return { promise, resolve };
}

async function emitAuth(event: AuthChangeEvent, session: Session | null = null) {
    await act(async () => mockOnAuthStateChange.mock.calls[0][0](event, session));
}

let queryClient: QueryClient;

const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
        <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
);

function StorageWrapper({ children }: PropsWithChildren) {
    const defaults = useContext(SubscriptionContext);
    return (
        <QueryClientProvider client={queryClient}>
            <AuthProvider>
                <SubscriptionContext.Provider value={{ ...defaults, plan: 'premium', isLoaded: true, verificationStatus: 'cached' }}>
                    <StorageStrategyProvider>{children}</StorageStrategyProvider>
                </SubscriptionContext.Provider>
            </AuthProvider>
        </QueryClientProvider>
    );
}

async function renderAuth() {
    const rendered = await renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(rendered.result.current.isLoading).toBe(false));
    return rendered;
}

describe('AuthProvider', () => {
    beforeEach(async () => {
        await AsyncStorage.clear();
        setActiveLocalDataOwner(null);
        queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        });
        mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
        mockGetPersistedSessionUser.mockResolvedValue(null);
        mockSignInWithPassword.mockResolvedValue({ data: { session: restoredSession }, error: null });
        mockSignOut.mockResolvedValue({ error: null });
        mockSignUp.mockResolvedValue({ data: { session: null, user: null }, error: null });
        mockOnAuthStateChange.mockReturnValue({
            data: { subscription: { unsubscribe: mockUnsubscribe } },
        });
    });

    afterEach(() => {
        queryClient.clear();
        jest.clearAllMocks();
    });

    it('signs a user in with their credentials', async () => {
        const { result, unmount } = await renderAuth();

        await act(async () => {
            await result.current.login('cook@example.com', 'Secure123');
        });

        expect(mockSignInWithPassword).toHaveBeenCalledWith({
            email: 'cook@example.com',
            password: 'Secure123',
        });
        expect(result.current.user?.id).toBe('user-1');
        expect(getLocalDataScopeKey()).toBe('user-1');
        unmount();
    });

    it('validates an email before attempting sign-up', async () => {
        const { result, unmount } = await renderAuth();

        await expect(result.current.register('not-an-email', 'Secure123')).rejects.toThrow(
            'Please enter a valid email address.'
        );

        expect(mockSignUp).not.toHaveBeenCalled();
        unmount();
    });

    it('identifies Supabase’s obfuscated existing-account sign-up response', async () => {
        mockSignUp.mockResolvedValue({
            data: { session: null, user: { id: 'existing-user', identities: [] } },
            error: null,
        });
        const { result, unmount } = await renderAuth();

        let registration;
        await act(async () => {
            registration = await result.current.register('cook@example.com', 'Secure123');
        });

        expect(registration).toEqual(expect.objectContaining({ existingAccount: true }));
        unmount();
    });

    it('signs the user out', async () => {
        const { result, unmount } = await renderAuth();

        await act(async () => {
            await result.current.logout();
        });

        expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
        unmount();
    });

    it('restores the persisted session on startup', async () => {
        mockGetSession.mockResolvedValue({ data: { session: restoredSession }, error: null });

        const { result, unmount } = await renderAuth();

        expect(result.current.session).toBe(restoredSession);
        expect(result.current.user?.id).toBe('user-1');
        unmount();
    });

    it('opens the cached account and its local library while session and billing recovery are pending', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        mockGetSession.mockReturnValue(new Promise(() => {}));

        const { result, unmount } = await renderHook(() => ({
            auth: useAuth(),
            storage: useStorageStrategy(),
            mode: useStorageDataMode(),
        }), { wrapper: StorageWrapper });

        await waitFor(() => expect(result.current.auth.isLoading).toBe(false));
        expect(mockGetSession).toHaveBeenCalled();
        expect(result.current.auth.session).toBeNull();
        expect(result.current.auth.user?.id).toBe('user-1');
        expect(getLocalDataScopeKey()).toBe('user-1');
        expect(result.current.storage.isAuthenticated).toBe(true);
        expect(result.current.storage.cloudSyncEnabled).toBe(false);
        expect(result.current.mode.shouldUseLocalData).toBe(true);
        expect(result.current.mode.isStorageModeReady).toBe(true);
        unmount();
    });

    it('opens an older account from its persisted session without waiting for token refresh', async () => {
        mockGetPersistedSessionUser.mockResolvedValue(restoredSession.user);
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();

        expect(result.current.user?.id).toBe('user-1');
        expect(result.current.session).toBeNull();
        expect(getLocalDataScopeKey()).toBe('user-1');
        await act(async () => recovery.resolve({
            data: { session: null },
            error: new AuthRetryableFetchError('fetch failed', 0),
        }));
        await emitAuth('INITIAL_SESSION');
        expect(result.current.user?.id).toBe('user-1');
        unmount();
    });

    it('opens a genuine guest session without waiting for SDK session recovery', async () => {
        mockGetSession.mockReturnValue(new Promise(() => {}));
        const { result, unmount } = await renderAuth();

        expect(mockGetPersistedSessionUser).toHaveBeenCalled();
        expect(mockGetSession).toHaveBeenCalled();
        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        unmount();
    });

    it('ignores a persisted session identity read that finishes after SIGNED_OUT', async () => {
        const persistedUser = deferred<Session['user'] | null>();
        mockGetPersistedSessionUser.mockReturnValue(persistedUser.promise);
        const { result, unmount } = await renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(mockGetPersistedSessionUser).toHaveBeenCalled());

        await emitAuth('SIGNED_OUT');
        await act(async () => persistedUser.resolve(restoredSession.user));

        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        unmount();
    });

    it.each(['before', 'after'])('retains the offline account when INITIAL_SESSION(null) arrives %s recovery fails', async (order) => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();
        const error = new AuthRetryableFetchError('fetch failed', 0);

        if (order === 'before') await emitAuth('INITIAL_SESSION');
        await act(async () => recovery.resolve({ data: { session: null }, error }));
        if (order === 'after') await emitAuth('INITIAL_SESSION');

        expect(result.current.user?.id).toBe('user-1');
        expect(result.current.session).toBeNull();
        expect(getLocalDataScopeKey()).toBe('user-1');
        expect(JSON.parse((await AsyncStorage.getItem(identityKey))!)).toEqual(restoredSession.user);
        unmount();
    });

    it('retains the cached account when session recovery rejects with a network error', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        mockGetSession.mockRejectedValue(new Error('Network request failed'));
        const { result, unmount } = await renderAuth();
        await emitAuth('INITIAL_SESSION');
        expect(result.current.user?.id).toBe('user-1');
        expect(getLocalDataScopeKey()).toBe('user-1');
        unmount();
    });

    it('upgrades the cached identity to a live session after recovery succeeds', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();
        expect(result.current.session).toBeNull();

        await act(async () => recovery.resolve({ data: { session: restoredSession }, error: null }));

        expect(result.current.session).toBe(restoredSession);
        expect(getLocalDataScopeKey()).toBe('user-1');
        unmount();
    });

    it('returns to guest when recovery confirms there is no persisted session', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();

        await act(async () => recovery.resolve({ data: { session: null }, error: null }));

        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        expect(await AsyncStorage.getItem(identityKey)).toBeNull();
        unmount();
    });

    it('does not use a cached identity after the server rejects the refresh credentials', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();

        await act(async () => recovery.resolve({
            data: { session: null },
            error: new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found'),
        }));

        expect(result.current.user).toBeNull();
        expect(await AsyncStorage.getItem(identityKey)).toBeNull();
        unmount();
    });

    it.each([null, 'invalid json', JSON.stringify({ id: '' })])('handles an absent or corrupt cached identity (%s)', async (cached) => {
        if (cached !== null) await AsyncStorage.setItem(identityKey, cached);
        mockGetSession.mockRejectedValue(new Error('Network request failed'));
        const { result, unmount } = await renderAuth();
        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        unmount();
    });

    it('does not let late startup recovery replace a newer login', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const nextSession = { user: { id: 'user-2', email: 'other@example.com' } } as Session;
        mockSignInWithPassword.mockResolvedValue({ data: { session: nextSession }, error: null });
        const { result, unmount } = await renderAuth();

        await act(async () => { await result.current.login('other@example.com', 'Secure123'); });
        await act(async () => recovery.resolve({ data: { session: restoredSession }, error: null }));
        await emitAuth('INITIAL_SESSION', restoredSession);

        expect(result.current.user?.id).toBe('user-2');
        expect(getLocalDataScopeKey()).toBe('user-2');
        expect(JSON.parse((await AsyncStorage.getItem(identityKey))!).id).toBe('user-2');
        unmount();
    });

    it('does not restore the account after a successful logout during startup recovery', async () => {
        await AsyncStorage.setItem(identityKey, JSON.stringify(restoredSession.user));
        const recovery = deferred<Awaited<ReturnType<typeof supabase.auth.getSession>>>();
        mockGetSession.mockReturnValue(recovery.promise);
        const { result, unmount } = await renderAuth();

        await act(async () => { await result.current.logout(); });
        await act(async () => recovery.resolve({ data: { session: restoredSession }, error: null }));
        await emitAuth('INITIAL_SESSION', restoredSession);

        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        expect(await AsyncStorage.getItem(identityKey)).toBeNull();
        unmount();
    });

    it('ignores a cached identity read that finishes after SIGNED_OUT', async () => {
        const cacheRead = deferred<string | null>();
        (AsyncStorage.getItem as jest.Mock).mockImplementationOnce(() => cacheRead.promise);
        const { result, unmount } = await renderHook(() => useAuth(), { wrapper });

        await emitAuth('SIGNED_OUT');
        await act(async () => cacheRead.resolve(JSON.stringify(restoredSession.user)));

        expect(result.current.isLoading).toBe(false);
        expect(result.current.user).toBeNull();
        expect(getLocalDataScopeKey()).toBe('guest');
        unmount();
    });

    it('clears older pending identity writes before a successful logout completes', async () => {
        const cacheWrite = deferred<void>();
        const save = (AsyncStorage.setItem as jest.Mock).getMockImplementation()!;
        (AsyncStorage.setItem as jest.Mock).mockImplementationOnce(async (key, value) => {
            await cacheWrite.promise;
            await save(key, value);
        });
        mockGetSession.mockResolvedValue({ data: { session: restoredSession }, error: null });
        const { result, unmount } = await renderAuth();

        await act(async () => {
            const logout = result.current.logout();
            cacheWrite.resolve();
            await logout;
        });

        expect(result.current.user).toBeNull();
        expect(await AsyncStorage.getItem(identityKey)).toBeNull();
        unmount();
    });
});
