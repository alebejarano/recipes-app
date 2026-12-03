import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AppState } from 'react-native'
import type { CustomerInfo } from 'react-native-purchases'

import {
    createSubscriptionSnapshot,
    getSnapshotDate,
    getSnapshotDeadline,
    getSnapshotPlan,
    hasPremiumEntitlement,
    persistSubscriptionPlan,
    persistSubscriptionSnapshot,
    readSubscriptionSnapshot,
    SUBSCRIPTION_RESPONSE_FRESHNESS_MS,
    type SubscriptionSnapshot,
} from '@/features/subscription/storage/subscriptionStorage'

export type SubscriptionVerificationStatus = 'checking' | 'verified' | 'cached' | 'unavailable'

export function useCachedSubscription(userId: string | null) {
    const scope = useMemo(() => ({ userId }), [userId])
    const currentRef = useRef<{
        scope: typeof scope
        disposed: boolean
        snapshot: SubscriptionSnapshot | null
        hydration: Promise<SubscriptionSnapshot | null>
    } | null>(null)
    const [state, setState] = useState({
        scope,
        ready: false,
        snapshot: null as SubscriptionSnapshot | null,
        verificationStatus: 'checking' as SubscriptionVerificationStatus,
    })
    const [now, setNow] = useState(Date.now)
    const isCurrent = useCallback(() => currentRef.current?.scope === scope && !currentRef.current.disposed, [scope])

    useLayoutEffect(() => {
        const entry = {
            scope,
            disposed: false,
            snapshot: null as SubscriptionSnapshot | null,
            hydration: userId ? readSubscriptionSnapshot(userId) : Promise.resolve(null),
        }
        currentRef.current = entry
        void entry.hydration.then((snapshot) => {
            if (currentRef.current !== entry || entry.disposed) return
            entry.snapshot = snapshot
            setNow(Date.now())
            setState({
                scope, ready: true, snapshot,
                verificationStatus: snapshot
                    ? hasPremiumEntitlement(snapshot) && getSnapshotPlan(snapshot) === 'free' ? 'unavailable' : 'cached'
                    : 'checking',
            })
            if (snapshot && userId) void persistSubscriptionPlan(userId, getSnapshotPlan(snapshot)).catch(() => {})
        })
        return () => { entry.disposed = true }
    }, [scope, userId])

    const acceptCustomerInfo = useCallback(async (info: CustomerInfo) => {
        const entry = currentRef.current
        if (!entry || entry.scope !== scope) return
        await entry.hydration
        if (currentRef.current !== entry || entry.disposed) return
        const snapshot = createSubscriptionSnapshot(userId, info)
        if (!snapshot) throw new Error('Subscription verification unavailable')
        const previous = entry.snapshot
        const age = Date.now() - getSnapshotDate(snapshot)
        const premium = hasPremiumEntitlement(snapshot)
        // An older SDK cache (or the same response with locally expired active
        // entries) cannot revoke a newer known entitlement. Only a fresh
        // inactive response confirms a downgrade.
        if (previous && (
            (previous.source === 'revenuecat' && getSnapshotDate(snapshot) < getSnapshotDate(previous)) ||
            (hasPremiumEntitlement(previous) && !premium && (
                age > SUBSCRIPTION_RESPONSE_FRESHNESS_MS ||
                (previous.source === 'revenuecat' && getSnapshotDate(snapshot) <= getSnapshotDate(previous))
            ))
        )) {
            setState((current) => current.scope === scope ? { ...current, verificationStatus: 'unavailable' } : current)
            return
        }

        entry.snapshot = snapshot
        setNow(Date.now())
        setState({
            scope, ready: true, snapshot,
            verificationStatus: premium && getSnapshotPlan(snapshot) === 'free' ? 'unavailable'
                : age > SUBSCRIPTION_RESPONSE_FRESHNESS_MS ? 'cached' : 'verified',
        })
        await persistSubscriptionSnapshot(snapshot).catch(() => {})
    }, [scope, userId])

    const markUnavailable = useCallback(async () => {
        const entry = currentRef.current
        if (!entry || entry.scope !== scope) return
        await entry.hydration
        if (currentRef.current !== entry || entry.disposed) return
        setState((current) => current.scope === scope ? { ...current, verificationStatus: 'unavailable' } : current)
    }, [scope])

    const snapshot = state.scope === scope ? state.snapshot : null
    const plan = getSnapshotPlan(snapshot, now)
    useEffect(() => {
        function checkExpiry() {
            if (!isCurrent()) return
            setNow(Date.now())
            const latest = currentRef.current?.snapshot
            if (latest && userId && hasPremiumEntitlement(latest) && getSnapshotPlan(latest) === 'free') {
                void markUnavailable()
                void persistSubscriptionPlan(userId, 'free').catch(() => {})
            }
        }
        const deadline = snapshot && hasPremiumEntitlement(snapshot) ? getSnapshotDeadline(snapshot) : null
        const timer = deadline && deadline > Date.now() ? setTimeout(checkExpiry, deadline - Date.now()) : null
        const subscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') checkExpiry()
        })
        return () => {
            if (timer !== null) clearTimeout(timer)
            subscription.remove()
        }
    }, [isCurrent, markUnavailable, now, scope, snapshot, userId])

    const setPlan = useCallback(async (nextPlan: 'free' | 'premium') => {
        const entry = currentRef.current
        if (!entry || entry.scope !== scope) return
        await entry.hydration
        if (currentRef.current !== entry || entry.disposed || !userId || nextPlan !== getSnapshotPlan(entry.snapshot)) return
        // Upgrade migration can update the sync flag, but cannot create or
        // extend an entitlement without a CustomerInfo response.
        await persistSubscriptionPlan(userId, nextPlan)
    }, [scope, userId])

    return {
        plan,
        customerInfo: snapshot?.source === 'revenuecat' && (!hasPremiumEntitlement(snapshot) || plan === 'premium')
            ? snapshot.customerInfo : null,
        isLoaded: state.scope === scope && state.ready,
        verificationStatus: state.scope === scope ? state.verificationStatus : 'checking' as SubscriptionVerificationStatus,
        acceptCustomerInfo,
        markUnavailable,
        isCurrent,
        setPlan,
    }
}
