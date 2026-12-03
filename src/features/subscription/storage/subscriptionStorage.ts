import AsyncStorage from '@react-native-async-storage/async-storage'
import type { CustomerInfo } from 'react-native-purchases'

import { REVENUECAT_ENTITLEMENT_ID } from '@/features/subscription/constants/revenueCat'

export const SUBSCRIPTION_OFFLINE_GRACE_MS = 72 * 60 * 60_000
export const SUBSCRIPTION_RESPONSE_FRESHNESS_MS = 5 * 60_000
const SNAPSHOT_KEY_PREFIX = 'subscription:entitlement:user:'
const PLAN_KEY_PREFIX = 'subscription:plan:user:'

export type SubscriptionSnapshot = {
    version: 1
    userId: string | null
} & ({
    source: 'revenuecat'
    customerInfo: CustomerInfo
} | {
    source: 'legacy'
    observedAt: number
})

let writes = Promise.resolve()

function enqueueWrite(operation: () => Promise<void>) {
    const pending = writes.then(operation)
    writes = pending.catch(() => {})
    return pending
}

export function getSnapshotDate(snapshot: SubscriptionSnapshot) {
    return snapshot.source === 'legacy' ? snapshot.observedAt : Date.parse(snapshot.customerInfo.requestDate)
}

export function hasPremiumEntitlement(snapshot: SubscriptionSnapshot) {
    return snapshot.source === 'legacy' || Boolean(snapshot.customerInfo.entitlements.active[REVENUECAT_ENTITLEMENT_ID]?.isActive)
}

export function getSnapshotDeadline(snapshot: SubscriptionSnapshot) {
    // Anchor the offline window to the server's requestDate, never the time a
    // cached SDK response is read. RevenueCat's active status already includes
    // store billing grace, so a past period expiry alone is not a revocation.
    return getSnapshotDate(snapshot) + SUBSCRIPTION_OFFLINE_GRACE_MS
}

export function getSnapshotPlan(snapshot: SubscriptionSnapshot | null, now = Date.now()): 'free' | 'premium' {
    return snapshot && hasPremiumEntitlement(snapshot) && now < getSnapshotDeadline(snapshot) ? 'premium' : 'free'
}

export function createSubscriptionSnapshot(userId: string | null, value: unknown): SubscriptionSnapshot | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const info = value as CustomerInfo
    if (typeof info.requestDate !== 'string' || !Number.isFinite(Date.parse(info.requestDate))) return null
    if (!info.entitlements || !info.entitlements.active || typeof info.entitlements.active !== 'object') return null
    if (Array.isArray(info.entitlements.active)) return null
    if (info.entitlements.verification === 'FAILED') return null
    const entitlement = info.entitlements.active[REVENUECAT_ENTITLEMENT_ID]
    if (entitlement && (
        entitlement.isActive !== true ||
        typeof entitlement.productIdentifier !== 'string' ||
        entitlement.verification === 'FAILED' ||
        (entitlement.expirationDate !== null && !Number.isFinite(Date.parse(entitlement.expirationDate)))
    )) return null
    return { version: 1, userId, source: 'revenuecat', customerInfo: info }
}

export function persistSubscriptionSnapshot(snapshot: SubscriptionSnapshot) {
    const userId = snapshot.userId
    if (!userId) return Promise.resolve()
    return enqueueWrite(async () => {
        await AsyncStorage.setItem(`${SNAPSHOT_KEY_PREFIX}${userId}`, JSON.stringify(snapshot))
        await AsyncStorage.setItem(`${PLAN_KEY_PREFIX}${userId}`, getSnapshotPlan(snapshot))
    })
}

export function persistSubscriptionPlan(userId: string, plan: 'free' | 'premium') {
    return enqueueWrite(() => AsyncStorage.setItem(`${PLAN_KEY_PREFIX}${userId}`, plan))
}

export async function readSubscriptionSnapshot(userId: string): Promise<SubscriptionSnapshot | null> {
    try {
        // A provider can remount while an accepted response is still being
        // persisted. Read after those writes so older disk data cannot win.
        await writes
        const raw = await AsyncStorage.getItem(`${SNAPSHOT_KEY_PREFIX}${userId}`)
        if (raw) {
            const cached = JSON.parse(raw) as SubscriptionSnapshot
            if (cached?.version !== 1 || cached.userId !== userId) return null
            if (cached.source === 'revenuecat') return createSubscriptionSnapshot(userId, cached.customerInfo)
            if (cached.source === 'legacy' && Number.isFinite(cached.observedAt)) return cached
            return null
        }
        if (await AsyncStorage.getItem(`${PLAN_KEY_PREFIX}${userId}`) !== 'premium') return null
        // Old releases stored only a plan string, without an expiry or server
        // date. Persist a one-time migration window; do not renew it on launch.
        const legacy: SubscriptionSnapshot = { version: 1, userId, source: 'legacy', observedAt: Date.now() }
        await persistSubscriptionSnapshot(legacy)
        return legacy
    } catch {
        return null
    }
}
