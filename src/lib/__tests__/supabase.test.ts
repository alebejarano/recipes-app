import { createClient } from '@supabase/supabase-js';
import { fetch as expoFetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { getPersistedSessionUser } from '../supabase';

jest.mock('@supabase/supabase-js', () => ({
    createClient: jest.fn(() => ({
        auth: { startAutoRefresh: jest.fn(), stopAutoRefresh: jest.fn() },
    })),
    processLock: jest.fn(),
}));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-secure-store', () => ({
    getItemAsync: jest.fn(),
    setItemAsync: jest.fn(),
    deleteItemAsync: jest.fn(),
}));
jest.mock('@/lib/productionLogger', () => ({
    ...jest.requireActual('@/lib/productionLogger'),
    logOperationalEvent: jest.fn(),
}));

const config = (createClient as jest.Mock).mock.calls[0][2];
const request = config.global.fetch as typeof fetch;
const serverUrl = process.env.EXPO_PUBLIC_SUPABASE_URL!.replace(/\/$/, '');
const mockFetch = expoFetch as jest.Mock;
const mockGetItem = SecureStore.getItemAsync as jest.Mock;
const savedUser = { id: 'existing-account', email: 'cook@example.com' };
const savedSession = {
    access_token: 'expired-access-token',
    refresh_token: 'saved-refresh-token',
    expires_at: 1,
    user: savedUser,
};

beforeEach(() => {
    jest.clearAllMocks();
    mockGetItem.mockResolvedValue(null);
});

afterEach(() => jest.restoreAllMocks());

describe('persisted account identity', () => {
    it('reads the expired native session without refreshing or returning credentials', async () => {
        mockGetItem.mockResolvedValue(JSON.stringify(savedSession));

        await expect(getPersistedSessionUser()).resolves.toEqual(savedUser);

        expect(mockGetItem).toHaveBeenCalledWith(config.auth.storageKey);
        expect(mockFetch).not.toHaveBeenCalled();
        expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
        expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    });

    it.each([
        null,
        'invalid json',
        'null',
        JSON.stringify({ user: savedUser }),
        JSON.stringify({ ...savedSession, access_token: '' }),
        JSON.stringify({ ...savedSession, refresh_token: null }),
        JSON.stringify({ ...savedSession, expires_at: 'expired' }),
        JSON.stringify({ ...savedSession, user: { id: ' ' } }),
    ])('ignores a missing or invalid session record (%s)', async (raw) => {
        mockGetItem.mockResolvedValue(raw);
        await expect(getPersistedSessionUser()).resolves.toBeNull();
    });

    it('handles unavailable native storage', async () => {
        mockGetItem.mockRejectedValue(new Error('Keychain unavailable'));
        await expect(getPersistedSessionUser()).resolves.toBeNull();
    });

    it('reads the same session key from browser storage', async () => {
        jest.replaceProperty(Platform, 'OS', 'web');
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        const getItem = jest.fn(() => JSON.stringify(savedSession));
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem } });
        try {
            await expect(getPersistedSessionUser()).resolves.toEqual(savedUser);
            expect(getItem).toHaveBeenCalledWith(config.auth.storageKey);
            expect(mockGetItem).not.toHaveBeenCalled();
        } finally {
            if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
            else Reflect.deleteProperty(globalThis, 'localStorage');
        }
    });

    it('handles a browser that blocks access to local storage', async () => {
        jest.replaceProperty(Platform, 'OS', 'web');
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            get: () => { throw new Error('Storage access denied'); },
        });
        try {
            await expect(getPersistedSessionUser()).resolves.toBeNull();
        } finally {
            if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
            else Reflect.deleteProperty(globalThis, 'localStorage');
        }
    });
});

describe('Supabase request deadlines', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockFetch.mockImplementation((_url, options: RequestInit) => new Promise((_resolve, reject) => {
            options.signal!.addEventListener('abort', () => reject(new Error('Request was aborted')), { once: true });
        }));
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    it.each([
        ['/auth/v1/token?grant_type=refresh_token', 'POST', 8_000],
        ['/auth/v1/user', 'GET', 8_000],
        ['/auth/v1/verify', 'POST', 8_000],
        ['/storage/v1/object/recipe-images/photo.jpg', 'POST', 60_000],
        ['/rest/v1/recipes', 'GET', 15_000],
        ['/rest/v1/recipes?next=/auth/v1/token', 'POST', 60_000],
    ])('aborts a stalled %s %s request after %i ms', async (path, method, timeout) => {
        const pending = request(`${serverUrl}${path}`, { method });
        const rejection = expect(pending).rejects.toThrow('Supabase request timed out');
        const signal = mockFetch.mock.calls[0][1].signal as AbortSignal;

        await jest.advanceTimersByTimeAsync(timeout - 1);
        expect(signal.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(1);

        await rejection;
        expect(signal.aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('uses the method on a Request object when no init override is supplied', async () => {
        const pending = request(new Request(`${serverUrl}/rest/v1/recipes`, { method: 'POST', body: '{}' }));
        const rejection = expect(pending).rejects.toThrow('Supabase request timed out');
        const signal = mockFetch.mock.calls[0][1].signal as AbortSignal;

        await jest.advanceTimersByTimeAsync(15_000);
        expect(signal.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(45_000);
        await rejection;
    });

    it('respects caller cancellation before the auth deadline', async () => {
        const controller = new AbortController();
        const pending = request(`${serverUrl}/auth/v1/token`, { method: 'POST', signal: controller.signal });
        const rejection = expect(pending).rejects.toThrow('Request was aborted');

        controller.abort();

        await rejection;
        expect(jest.getTimerCount()).toBe(0);
    });
});
