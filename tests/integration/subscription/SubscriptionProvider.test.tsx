import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import { StrictMode, useContext, type PropsWithChildren } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import Purchases, { type CustomerInfo } from 'react-native-purchases';

import { StorageStrategyProvider, useStorageStrategy } from '@/features/storage/context/StorageStrategyContext';
import { REVENUECAT_ENTITLEMENT_ID } from '@/features/subscription/constants/revenueCat';
import { SubscriptionContext, SubscriptionProvider } from '@/features/subscription/context/SubscriptionContext';
import {
    createSubscriptionSnapshot,
    persistSubscriptionSnapshot,
    SUBSCRIPTION_OFFLINE_GRACE_MS,
} from '@/features/subscription/storage/subscriptionStorage';

let mockUser: { id: string; email: string } | null = { id: 'account-a', email: 'cook@example.com' };
let mockHasSession = true;
jest.mock('@/features/auth/context/AuthContext', () => ({
    useAuth: () => ({ user: mockUser, session: mockHasSession && mockUser ? { user: mockUser } : null, isLoading: false }),
}));

const sdk = Purchases as unknown as Record<string, jest.Mock>;
const planKey = (id = 'account-a') => `subscription:plan:user:${id}`;
const snapshotKey = (id = 'account-a') => `subscription:entitlement:user:${id}`;
const listeners = new Set<(state: AppStateStatus) => void>();
let sdkConfigured: boolean;
let sdkUserId: string;

function info(premium: boolean, requestedAt = Date.now(), expiresAt: number | null = requestedAt + 7 * 86_400_000): CustomerInfo {
    const active = premium ? {
        [REVENUECAT_ENTITLEMENT_ID]: {
            isActive: true,
            expirationDate: expiresAt === null ? null : new Date(expiresAt).toISOString(),
            productIdentifier: 'pro_monthly',
            verification: 'NOT_REQUESTED',
        },
    } : {};
    return {
        requestDate: new Date(requestedAt).toISOString(),
        // Aliases are legitimate: this need not equal the account's user ID.
        originalAppUserId: '$RCAnonymousID:original-alias',
        entitlements: { active, all: active, verification: 'NOT_REQUESTED' },
    } as unknown as CustomerInfo;
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

async function cache(customerInfo: CustomerInfo, userId = 'account-a') {
    await persistSubscriptionSnapshot(createSubscriptionSnapshot(userId, customerInfo)!);
}

const wrapper = ({ children }: PropsWithChildren) => (
    <SubscriptionProvider><StorageStrategyProvider>{children}</StorageStrategyProvider></SubscriptionProvider>
);

async function renderSubscription() {
    const rendered = await renderHook(() => ({
        ...useContext(SubscriptionContext), strategy: useStorageStrategy(),
    }), { wrapper });
    await waitFor(() => expect(rendered.result.current.isLoaded).toBe(true));
    return rendered;
}

beforeEach(async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-02T12:00:00Z') });
    jest.clearAllMocks();
    await AsyncStorage.clear();
    mockUser = { id: 'account-a', email: 'cook@example.com' };
    mockHasSession = true;
    process.env.EXPO_PUBLIC_REVENUECAT_API_KEY = 'test-key';
    sdkConfigured = false;
    sdkUserId = '$RCAnonymousID:test';
    sdk.isConfigured.mockImplementation(async () => sdkConfigured);
    sdk.getAppUserID.mockImplementation(async () => sdkUserId);
    sdk.isAnonymous.mockImplementation(async () => sdkUserId.startsWith('$RCAnonymousID:'));
    sdk.configure.mockImplementation(({ appUserID }) => {
        sdkConfigured = true;
        sdkUserId = appUserID ?? '$RCAnonymousID:test';
    });
    sdk.logIn.mockImplementation(async (id: string) => {
        sdkUserId = id;
        return { customerInfo: info(false), created: false };
    });
    sdk.logOut.mockImplementation(async () => {
        sdkUserId = '$RCAnonymousID:logged-out';
        return info(false);
    });
    sdk.setLogLevel.mockResolvedValue(undefined);
    sdk.setEmail.mockResolvedValue(undefined);
    sdk.setDisplayName.mockResolvedValue(undefined);
    sdk.setAttributes.mockResolvedValue(undefined);
    sdk.getCustomerInfo.mockImplementation(async () => info(true));
    sdk.getOfferings.mockResolvedValue({ current: null, all: {} });
    listeners.clear();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, callback) => {
        listeners.add(callback);
        return { remove: () => { listeners.delete(callback); } };
    });
});

afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
    jest.useRealTimers();
    delete process.env.EXPO_PUBLIC_REVENUECAT_API_KEY;
});

it('retains a successful Premium response when offerings fail', async () => {
    sdk.getOfferings.mockRejectedValue(new Error('Network request failed'));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.plan).toBe('premium'));
    await waitFor(() => expect(sdk.getOfferings).toHaveBeenCalled());

    expect(result.current.verificationStatus).toBe('verified');
    expect(result.current.activeEntitlement).not.toBeNull();
    expect(result.current.strategy.cloudSyncEnabled).toBe(true);
    await waitFor(async () => expect(await AsyncStorage.getItem(planKey())).toBe('premium'));
});

it('makes Premium available while offerings and subscriber attributes are still pending', async () => {
    sdk.getOfferings.mockReturnValue(new Promise(() => {}));
    sdk.setAttributes.mockReturnValue(new Promise(() => {}));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.plan).toBe('premium'));
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.offerings).toBeNull();
});

it('restores cached Premium on cold start and does not persist Free after verification fails', async () => {
    const saved = info(true, Date.now() - 3_600_000);
    await cache(saved);
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    sdk.getOfferings.mockRejectedValue(new Error('Network request failed'));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));

    expect(result.current.plan).toBe('premium');
    expect(result.current.customerInfo).toEqual(saved);
    expect(result.current.strategy.isPremium).toBe(true);
    expect(result.current.strategy.cloudSyncEnabled).toBe(true);
    expect(await AsyncStorage.getItem(planKey())).toBe('premium');
    expect((AsyncStorage.setItem as jest.Mock).mock.calls.filter(([key]) => key === planKey()).every(([, value]) => value === 'premium')).toBe(true);
});

it('keeps cached Premium local content available while the auth session is offline too', async () => {
    mockHasSession = false;
    await cache(info(true, Date.now() - 3_600_000));
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    const { result } = await renderSubscription();

    expect(result.current.plan).toBe('premium');
    expect(result.current.strategy.isLoaded).toBe(true);
    expect(result.current.strategy.isPremium).toBe(true);
    expect(result.current.strategy.localFirst).toBe(true);
    expect(result.current.strategy.cloudSyncEnabled).toBe(false);
});

it('preserves Premium even if native SDK configuration fails', async () => {
    await cache(info(true, Date.now() - 3_600_000));
    const configure = sdk.configure.getMockImplementation()!;
    sdk.configure.mockImplementation(() => { throw new Error('SDK unavailable'); });
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('premium');
    expect(await AsyncStorage.getItem(planKey())).toBe('premium');

    sdk.configure.mockImplementation(configure);
    await act(async () => { listeners.forEach((listener) => listener('active')); });
    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(sdk.addCustomerInfoUpdateListener).toHaveBeenCalled();
});

it('does not renew the grace period when the SDK returns the same cached response', async () => {
    const requestedAt = Date.now() - SUBSCRIPTION_OFFLINE_GRACE_MS + 60_000;
    const cached = info(true, requestedAt);
    await cache(cached);
    sdk.getCustomerInfo.mockResolvedValue(cached);
    const { result } = await renderSubscription();
    await waitFor(() => expect(sdk.getCustomerInfo).toHaveBeenCalled());
    expect(result.current.plan).toBe('premium');

    await act(async () => { await jest.advanceTimersByTimeAsync(60_001); });

    expect(result.current.plan).toBe('free');
    expect(result.current.activeEntitlement).toBeNull();
    expect(result.current.verificationStatus).toBe('unavailable');
    expect(await AsyncStorage.getItem(planKey())).toBe('free');
    expect(JSON.parse((await AsyncStorage.getItem(snapshotKey()))!).customerInfo.requestDate).toBe(cached.requestDate);
});

it('applies a fresh confirmed inactive entitlement and persists that result', async () => {
    await cache(info(true, Date.now() - 3_600_000));
    const inactive = info(false);
    sdk.getCustomerInfo.mockResolvedValue(inactive);
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(result.current.plan).toBe('free');
    await waitFor(async () => expect(await AsyncStorage.getItem(planKey())).toBe('free'));
    expect(JSON.parse((await AsyncStorage.getItem(snapshotKey()))!).customerInfo).toEqual(inactive);
});

it('does not mistake an older inactive SDK cache for a confirmed downgrade', async () => {
    const saved = info(true, Date.now() - 3_600_000);
    await cache(saved);
    sdk.getCustomerInfo.mockResolvedValue(info(false, Date.now() - 7_200_000));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('premium');
    expect(result.current.customerInfo).toEqual(saved);
    expect(await AsyncStorage.getItem(planKey())).toBe('premium');
});

it('migrates the old Premium flag once and does not renew it after expiry or relaunch', async () => {
    await AsyncStorage.setItem(planKey(), 'premium');
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    const first = await renderSubscription();
    expect(first.result.current.plan).toBe('premium');
    const migrated = await AsyncStorage.getItem(snapshotKey());

    await act(async () => { await jest.advanceTimersByTimeAsync(SUBSCRIPTION_OFFLINE_GRACE_MS + 1); });
    expect(first.result.current.plan).toBe('free');
    await first.unmount();
    const second = await renderSubscription();

    expect(second.result.current.plan).toBe('free');
    expect(await AsyncStorage.getItem(snapshotKey())).toBe(migrated);
});

it('does not let a previous account response or listener grant Premium to the next account', async () => {
    await cache(info(true, Date.now() - 3_600_000));
    const previous = deferred<CustomerInfo>();
    sdk.getCustomerInfo.mockImplementation(() => sdkUserId === 'account-a' ? previous.promise : Promise.resolve(info(false)));
    const { result, rerender } = await renderSubscription();
    await waitFor(() => expect(sdk.getCustomerInfo).toHaveBeenCalled());
    const oldListener = sdk.addCustomerInfoUpdateListener.mock.calls[0][0];

    mockUser = { id: 'account-b', email: 'other@example.com' };
    await rerender(undefined);
    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    await act(async () => {
        previous.resolve(info(true));
        oldListener(info(true));
    });

    expect(result.current.plan).toBe('free');
    expect(result.current.strategy.isPremium).toBe(false);
    expect(await AsyncStorage.getItem(planKey('account-b'))).toBe('free');
    expect(sdk.logOut).not.toHaveBeenCalled();
});

it('uses the next account own cache if native identity switching fails', async () => {
    const savedB = info(true, Date.now() - 3_600_000);
    await cache(savedB, 'account-b');
    sdk.getCustomerInfo.mockImplementation(async () => info(false));
    const { result, rerender } = await renderSubscription();
    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    sdk.logIn.mockRejectedValue(new Error('Network request failed'));

    mockUser = { id: 'account-b', email: 'other@example.com' };
    await rerender(undefined);

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('premium');
    expect(result.current.customerInfo).toEqual(savedB);
    expect(await AsyncStorage.getItem(planKey('account-a'))).toBe('free');
    expect(await AsyncStorage.getItem(planKey('account-b'))).toBe('premium');
});

it('retries verification on foreground without dropping the cached account or waiting for offerings', async () => {
    await cache(info(true, Date.now() - 3_600_000));
    sdk.getCustomerInfo.mockRejectedValueOnce(new Error('Network request failed')).mockImplementation(async () => info(true));
    sdk.getOfferings.mockReturnValue(new Promise(() => {}));
    const { result } = await renderSubscription();
    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));

    await act(async () => { listeners.forEach((listener) => listener('active')); });

    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(result.current.plan).toBe('premium');
    expect(sdk.configure).toHaveBeenCalledTimes(1);
    expect(sdk.logIn).not.toHaveBeenCalled();
});

it('persists entitlement returned by a successful purchase and preserves it when restore fails', async () => {
    sdk.getCustomerInfo.mockImplementation(async () => info(false));
    sdk.getOfferings.mockResolvedValue({ current: { availablePackages: [{ identifier: 'monthly', packageType: 'MONTHLY', product: { identifier: 'pro_monthly' } }] }, all: {} });
    const { result } = await renderSubscription();
    await waitFor(() => expect(result.current.getPackageForBillingCycle('month')).not.toBeNull());
    sdk.purchasePackage.mockResolvedValue({ customerInfo: info(true) });

    await act(async () => { await result.current.purchasePackageForBillingCycle('month'); });

    expect(result.current.plan).toBe('premium');
    await waitFor(async () => expect(await AsyncStorage.getItem(planKey())).toBe('premium'));
    sdk.restorePurchases.mockRejectedValue(new Error('Network request failed'));
    await act(async () => { await expect(result.current.restorePurchases()).rejects.toThrow('Network request failed'); });
    expect(result.current.plan).toBe('premium');
    expect(await AsyncStorage.getItem(planKey())).toBe('premium');
    expect(result.current.verificationStatus).toBe('unavailable');
});

it('honors a verified active entitlement while the store is granting billing grace', async () => {
    sdk.getCustomerInfo.mockResolvedValue(info(true, Date.now(), Date.now() - 7 * 86_400_000));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(result.current.plan).toBe('premium');
});

it('does not use another account snapshot to grant access', async () => {
    const otherAccount = createSubscriptionSnapshot('account-b', info(true))!;
    await AsyncStorage.setItem(snapshotKey(), JSON.stringify(otherAccount));
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('free');
    expect(result.current.customerInfo).toBeNull();
});

it('rejects a failed entitlement verification without replacing valid cached Premium', async () => {
    const saved = info(true, Date.now() - 3_600_000);
    await cache(saved);
    const unverified = info(false);
    sdk.getCustomerInfo.mockResolvedValue({ ...unverified, entitlements: { ...unverified.entitlements, verification: 'FAILED' } });
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('premium');
    expect(result.current.customerInfo).toEqual(saved);
});

it('serializes a delayed native login before switching to the next account', async () => {
    sdkConfigured = true;
    const firstLogin = deferred<{ customerInfo: CustomerInfo; created: boolean }>();
    sdk.logIn.mockImplementation(async (id: string) => {
        if (id === 'account-a') {
            const result = await firstLogin.promise;
            sdkUserId = id;
            return result;
        }
        sdkUserId = id;
        return { customerInfo: info(false), created: false };
    });
    sdk.getCustomerInfo.mockImplementation(async () => info(false));
    const { result, rerender } = await renderSubscription();
    await waitFor(() => expect(sdk.logIn).toHaveBeenCalledWith('account-a'));

    mockUser = { id: 'account-b', email: 'other@example.com' };
    await rerender(undefined);
    expect(sdk.logIn).not.toHaveBeenCalledWith('account-b');
    await act(async () => firstLogin.resolve({ customerInfo: info(true), created: false }));

    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(sdkUserId).toBe('account-b');
    expect(result.current.plan).toBe('free');
    expect(await AsyncStorage.getItem(planKey('account-b'))).toBe('free');
});

it('hydrates cached Premium correctly when Strict Mode repeats startup effects', async () => {
    await cache(info(true, Date.now() - 3_600_000));
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    const strictWrapper = ({ children }: PropsWithChildren) => <StrictMode>{wrapper({ children })}</StrictMode>;
    const { result } = await renderHook(() => useContext(SubscriptionContext), { wrapper: strictWrapper });

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.isLoaded).toBe(true);
    expect(result.current.plan).toBe('premium');
    expect(await AsyncStorage.getItem(planKey())).toBe('premium');
});

it('does not treat a corrupt entitlement record as a new legacy migration', async () => {
    await AsyncStorage.setItem(snapshotKey(), '{invalid json');
    await AsyncStorage.setItem(planKey(), 'premium');
    sdk.getCustomerInfo.mockRejectedValue(new Error('Network request failed'));
    const { result } = await renderSubscription();

    await waitFor(() => expect(result.current.verificationStatus).toBe('unavailable'));
    expect(result.current.plan).toBe('free');
    expect(await AsyncStorage.getItem(snapshotKey())).toBe('{invalid json');
});

it('waits for the native SDK to switch back before enabling billing after A -> B -> A', async () => {
    const { result, rerender } = await renderSubscription();
    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    const secondLogin = deferred<{ customerInfo: CustomerInfo; created: boolean }>();
    sdk.logIn.mockImplementation(async (id: string) => {
        if (id === 'account-b') {
            const response = await secondLogin.promise;
            sdkUserId = id;
            return response;
        }
        sdkUserId = id;
        return { customerInfo: info(true), created: false };
    });
    mockUser = { id: 'account-b', email: 'other@example.com' };
    await rerender(undefined);
    await waitFor(() => expect(sdk.logIn).toHaveBeenCalledWith('account-b'));

    mockUser = { id: 'account-a', email: 'cook@example.com' };
    await rerender(undefined);
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    await act(async () => {
        await expect(result.current.restorePurchases()).rejects.toThrow('RevenueCat is not configured');
    });
    expect(sdk.restorePurchases).not.toHaveBeenCalled();
    await act(async () => secondLogin.resolve({ customerInfo: info(false), created: false }));

    await waitFor(() => expect(sdk.logIn).toHaveBeenCalledWith('account-a'));
    await waitFor(() => expect(result.current.verificationStatus).toBe('verified'));
    expect(sdkUserId).toBe('account-a');
    expect(result.current.plan).toBe('premium');
});
