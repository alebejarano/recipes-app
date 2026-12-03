import React, {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AppState, Platform } from 'react-native'
import Purchases, {
  CustomerInfo,
  LOG_LEVEL,
  PACKAGE_TYPE,
  type PurchasesOffering,
  type PurchasesOfferings,
  type PurchasesPackage,
} from 'react-native-purchases'
import RevenueCatUI, { PAYWALL_RESULT } from 'react-native-purchases-ui'

import { useAuth } from '@/features/auth/context/AuthContext'
import { useCachedSubscription, type SubscriptionVerificationStatus } from '@/features/subscription/hooks/useCachedSubscription'
import { FREE_PLAN_MAX_RECIPES } from '@/features/subscription/constants/limits'
import {
  REVENUECAT_ENTITLEMENT_ID,
  REVENUECAT_MONTHLY_PACKAGE_ID,
  REVENUECAT_YEARLY_PACKAGE_ID,
} from '@/features/subscription/constants/revenueCat'

export type Plan = 'free' | 'premium'
export type BillingCycle = 'month' | 'year'
export type UpgradeStatus = 'idle' | 'running' | 'failed'

type SubscriptionContextValue = {
  plan: Plan
  billingCycle: BillingCycle
  upgradeStatus: UpgradeStatus
  isLoaded: boolean
  verificationStatus: SubscriptionVerificationStatus
  recipesCount: number
  maxFreeRecipes: number
  customerInfo: CustomerInfo | null
  offerings: PurchasesOfferings | null
  currentOffering: PurchasesOffering | null
  activeEntitlement: CustomerInfo['entitlements']['active'][string] | null
  isRevenueCatAvailable: boolean
  getPackageForBillingCycle: (billingCycle: BillingCycle) => PurchasesPackage | null
  refreshCustomerInfo: () => Promise<CustomerInfo | null>
  refreshOfferings: () => Promise<PurchasesOfferings | null>
  purchasePackageForBillingCycle: (billingCycle: BillingCycle) => Promise<CustomerInfo>
  restorePurchases: () => Promise<CustomerInfo>
  presentPaywall: (options?: { offering?: PurchasesOffering | null }) => Promise<PAYWALL_RESULT>
  presentCustomerCenter: () => Promise<void>
  setPlan: (nextPlan: Plan, options?: { billingCycle?: BillingCycle; localOverride?: boolean }) => Promise<void>
  setUpgradeStatus: (nextStatus: UpgradeStatus) => Promise<void>
}

const IS_REVENUECAT_NATIVE_PLATFORM = Platform.OS === 'ios' || Platform.OS === 'android'
let identityQueue = Promise.resolve()

function getRevenueCatApiKey() {
  const platformKey = Platform.select({
    ios: process.env.EXPO_PUBLIC_REVENUECAT_APPLE_API_KEY,
    android: process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_API_KEY,
    default: undefined,
  })

  return platformKey ?? process.env.EXPO_PUBLIC_REVENUECAT_API_KEY
}

function getBillingCycleFromPackage(pkg: PurchasesPackage | null | undefined): BillingCycle | null {
  if (!pkg) return null
  const identifier = pkg.identifier.toLowerCase()

  if (
    identifier === REVENUECAT_YEARLY_PACKAGE_ID ||
    identifier.includes('year') ||
    pkg.packageType === PACKAGE_TYPE.ANNUAL
  ) {
    return 'year'
  }

  if (
    identifier === REVENUECAT_MONTHLY_PACKAGE_ID ||
    identifier.includes('month') ||
    pkg.packageType === PACKAGE_TYPE.MONTHLY
  ) {
    return 'month'
  }

  return null
}

function findPackageForBillingCycle(
  offering: PurchasesOffering | null,
  billingCycle: BillingCycle
): PurchasesPackage | null {
  if (!offering) return null

  const exactIdentifier =
    billingCycle === 'year' ? REVENUECAT_YEARLY_PACKAGE_ID : REVENUECAT_MONTHLY_PACKAGE_ID

  const exactMatch =
    offering.availablePackages.find((pkg) => pkg.identifier === exactIdentifier) ?? null

  if (exactMatch) return exactMatch

  return (
    offering.availablePackages.find((pkg) => getBillingCycleFromPackage(pkg) === billingCycle) ??
    null
  )
}

function getActiveEntitlement(customerInfo: CustomerInfo | null) {
  return customerInfo?.entitlements.active[REVENUECAT_ENTITLEMENT_ID] ?? null
}

function inferBillingCycle(
  customerInfo: CustomerInfo | null,
  offering: PurchasesOffering | null
): BillingCycle {
  const activeEntitlement = getActiveEntitlement(customerInfo)
  if (!activeEntitlement) return 'month'

  const matchingPackage =
    offering?.availablePackages.find(
      (pkg) => pkg.product.identifier === activeEntitlement.productIdentifier
    ) ?? null

  const billingCycleFromPackage = getBillingCycleFromPackage(matchingPackage)
  if (billingCycleFromPackage) return billingCycleFromPackage

  const productIdentifier = activeEntitlement.productIdentifier.toLowerCase()
  if (productIdentifier.includes('year') || productIdentifier.includes('annual')) return 'year'

  return 'month'
}

function createUnavailableError() {
  return new Error(
    'RevenueCat subscriptions are only available on iOS and Android native builds for this app.'
  )
}

function createUnconfiguredError() {
  return new Error(
    'RevenueCat is not configured in this build. Add the platform RevenueCat public SDK key and rebuild the app.'
  )
}

function ensureRevenueCatIdentity(userId: string | null, isCurrent: () => boolean) {
  // Serialize native identity changes so a slow previous login cannot finish
  // after the next account has logged in. Offerings and reads stay independent.
  const pending = identityQueue.then(async () => {
    if (!isCurrent()) return null
    const apiKey = getRevenueCatApiKey()
    if (!apiKey) throw createUnconfiguredError()
    const configured = await Purchases.isConfigured()
    if (!isCurrent()) return null
    if (!configured) {
      await Purchases.setLogLevel(LOG_LEVEL.WARN)
      if (!isCurrent()) return null
      Purchases.configure({ apiKey, appUserID: userId ?? undefined })
      return { customerInfo: null }
    }
    if (userId) {
      const currentId = await Purchases.getAppUserID()
      if (!isCurrent()) return null
      if (currentId !== userId) return Purchases.logIn(userId)
    } else if (!(await Purchases.isAnonymous())) {
      if (!isCurrent()) return null
      return { customerInfo: await Purchases.logOut() }
    }
    return { customerInfo: null }
  })
  identityQueue = pending.then(() => {}, () => {})
  return pending
}

function isAlreadyOwnedPurchaseError(error: unknown) {
  if (!error || typeof error !== 'object') return false

  const candidate = error as {
    code?: unknown
    readableErrorCode?: unknown
    readable_error_code?: unknown
    message?: unknown
    underlyingErrorMessage?: unknown
  }
  const text = [
    candidate.code,
    candidate.readableErrorCode,
    candidate.readable_error_code,
    candidate.message,
    candidate.underlyingErrorMessage,
  ]
    .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
    .join(' ')
    .toLowerCase()

  return (
    candidate.code === 6 ||
    text.includes('productalreadypurchased') ||
    text.includes('product already purchased') ||
    text.includes('item_already_owned') ||
    text.includes('item already owned')
  )
}

async function setRevenueCatSubscriberAttributes(user: NonNullable<ReturnType<typeof useAuth>['user']>) {
  const displayName = user.user_metadata?.display_name

  await Promise.allSettled([
    Purchases.setEmail(user.email ?? null),
    Purchases.setDisplayName(typeof displayName === 'string' ? displayName : null),
    Purchases.setAttributes({
      supabase_user_id: user.id,
    }),
  ])
}

export const SubscriptionContext = createContext<SubscriptionContextValue>({
  plan: 'free',
  billingCycle: 'month',
  upgradeStatus: 'idle',
  isLoaded: false,
  verificationStatus: 'checking',
  recipesCount: 0,
  maxFreeRecipes: FREE_PLAN_MAX_RECIPES,
  customerInfo: null,
  offerings: null,
  currentOffering: null,
  activeEntitlement: null,
  isRevenueCatAvailable: IS_REVENUECAT_NATIVE_PLATFORM && Boolean(getRevenueCatApiKey()),
  getPackageForBillingCycle: () => null,
  refreshCustomerInfo: async () => null,
  refreshOfferings: async () => null,
  purchasePackageForBillingCycle: async () => {
    throw createUnavailableError()
  },
  restorePurchases: async () => {
    throw createUnavailableError()
  },
  presentPaywall: async () => PAYWALL_RESULT.NOT_PRESENTED,
  presentCustomerCenter: async () => {},
  setPlan: async () => {},
  setUpgradeStatus: async () => {},
})

type Props = {
  children: React.ReactNode
  maxFreeRecipes?: number
}

export function SubscriptionProvider({
  children,
  maxFreeRecipes = FREE_PLAN_MAX_RECIPES,
}: Props) {
  const { user, isLoading: isAuthLoading } = useAuth()
  const userId = user?.id ?? null
  const {
    customerInfo, plan, isLoaded: isCacheLoaded, verificationStatus,
    acceptCustomerInfo, markUnavailable, isCurrent, setPlan,
  } = useCachedSubscription(userId)
  const isLoaded = !isAuthLoading && isCacheLoaded
  const [offeringState, setOfferingState] = useState<{ userId: string | null; value: PurchasesOfferings } | null>(null)
  const offerings = offeringState?.userId === userId ? offeringState.value : null
  const currentOffering = offerings?.current ?? null
  const [upgradeState, setUpgradeState] = useState<{ isCurrent: () => boolean; status: UpgradeStatus }>({ isCurrent, status: 'idle' })
  const upgradeStatus = upgradeState.isCurrent === isCurrent ? upgradeState.status : 'idle'
  // Match this account transition, not just its ID: A -> B -> A must wait
  // until the native SDK has actually switched back to A.
  const [configuredScope, setConfiguredScope] = useState<{ isCurrent: () => boolean } | null>(null)
  const isRevenueCatConfigured = configuredScope?.isCurrent === isCurrent
  const refreshInFlightRef = useRef<{ isCurrent: () => boolean; promise: Promise<CustomerInfo | null> } | null>(null)

  const refreshOfferings = useCallback(async () => {
    if (!IS_REVENUECAT_NATIVE_PLATFORM) return null
    const identity = await ensureRevenueCatIdentity(userId, isCurrent)
    if (!identity || !isCurrent()) return null
    if (identity.customerInfo) await acceptCustomerInfo(identity.customerInfo)
    const nextOfferings = await Purchases.getOfferings()
    if (isCurrent()) setOfferingState({ userId, value: nextOfferings })
    return nextOfferings
  }, [acceptCustomerInfo, isCurrent, userId])

  const refreshCustomerInfo = useCallback((): Promise<CustomerInfo | null> => {
    if (!IS_REVENUECAT_NATIVE_PLATFORM) return Promise.resolve(null)
    if (refreshInFlightRef.current?.isCurrent === isCurrent) return refreshInFlightRef.current.promise
    const promise = (async () => {
      try {
        const identity = await ensureRevenueCatIdentity(userId, isCurrent)
        if (!identity || !isCurrent()) return null
        setConfiguredScope({ isCurrent })
        if (identity.customerInfo) await acceptCustomerInfo(identity.customerInfo)
        const nextCustomerInfo = await Purchases.getCustomerInfo()
        if (!isCurrent()) return null
        await acceptCustomerInfo(nextCustomerInfo)
        return nextCustomerInfo
      } catch (error) {
        await markUnavailable()
        throw error
      }
    })()
    refreshInFlightRef.current = { isCurrent, promise }
    const clear = () => {
      if (refreshInFlightRef.current?.promise === promise) refreshInFlightRef.current = null
    }
    void promise.then(clear, clear)
    return promise
  }, [acceptCustomerInfo, isCurrent, markUnavailable, userId])

  useEffect(() => {
    if (!IS_REVENUECAT_NATIVE_PLATFORM || isAuthLoading || !getRevenueCatApiKey()) return

    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void refreshCustomerInfo().catch(() => {})
        void refreshOfferings().catch(() => {})
      }
    })

    return () => subscription.remove()
  }, [isAuthLoading, refreshCustomerInfo, refreshOfferings])

  useEffect(() => {
    if (!isRevenueCatConfigured || isAuthLoading || !IS_REVENUECAT_NATIVE_PLATFORM) return
    // originalAppUserId can be an alias. Read the current SDK identity instead
    // of assigning listener payloads to an account, including after a retry.
    const listener = () => {
      if (isCurrent()) void refreshCustomerInfo().catch(() => {})
    }
    Purchases.addCustomerInfoUpdateListener(listener)
    return () => { Purchases.removeCustomerInfoUpdateListener(listener) }
  }, [isAuthLoading, isCurrent, isRevenueCatConfigured, refreshCustomerInfo])

  useEffect(() => {
    if (isAuthLoading) return
    if (!IS_REVENUECAT_NATIVE_PLATFORM || !getRevenueCatApiKey()) {
      void markUnavailable()
      return
    }
    let isMounted = true

    async function configureRevenueCat() {
      try {
        const identity = await ensureRevenueCatIdentity(userId, () => isMounted && isCurrent())
        if (!identity || !isMounted || !isCurrent()) return
        setConfiguredScope({ isCurrent })
        if (identity.customerInfo) await acceptCustomerInfo(identity.customerInfo)
        if (!isMounted || !isCurrent()) return
        // A missing price/offering must never discard CustomerInfo or delay
        // entitlement availability. Neither attributes nor offerings gate it.
        void refreshCustomerInfo().catch(() => {})
        void refreshOfferings().catch(() => {})
      } catch {
        if (isMounted) void markUnavailable()
      }
    }

    void configureRevenueCat()

    return () => {
      isMounted = false
    }
  }, [acceptCustomerInfo, isAuthLoading, isCurrent, markUnavailable, refreshCustomerInfo, refreshOfferings, userId])

  useEffect(() => {
    if (!IS_REVENUECAT_NATIVE_PLATFORM || !isRevenueCatConfigured || !user || isAuthLoading) return
    void setRevenueCatSubscriberAttributes(user)
  }, [isAuthLoading, isRevenueCatConfigured, user])

  const getPackageForBillingCycle = useCallback(
    (billingCycle: BillingCycle) => findPackageForBillingCycle(currentOffering, billingCycle),
    [currentOffering]
  )

  const setUpgradeStatus = useCallback(async (nextStatus: UpgradeStatus) => {
    if (isCurrent()) setUpgradeState({ isCurrent, status: nextStatus === 'running' || nextStatus === 'failed' ? nextStatus : 'idle' })
  }, [isCurrent])

  const purchasePackageForBillingCycle = useCallback(
    async (billingCycle: BillingCycle) => {
      if (!isCurrent()) throw new Error('Your account changed. Please try again.')
      if (!IS_REVENUECAT_NATIVE_PLATFORM) throw createUnavailableError()
      if (!isRevenueCatConfigured) throw createUnconfiguredError()

      const pkg = findPackageForBillingCycle(currentOffering, billingCycle)
      if (!pkg) {
        throw new Error(
          `RevenueCat offering is missing the "${billingCycle === 'year' ? REVENUECAT_YEARLY_PACKAGE_ID : REVENUECAT_MONTHLY_PACKAGE_ID}" package.`
        )
      }

      void setUpgradeStatus('running')

      try {
        const result = await Purchases.purchasePackage(pkg)
        await acceptCustomerInfo(result.customerInfo)
        if (!isCurrent()) throw new Error('Your account changed. Please try again.')
        return result.customerInfo
      } catch (error) {
        if (isAlreadyOwnedPurchaseError(error)) {
          try {
            const nextCustomerInfo = await Purchases.restorePurchases()
            await acceptCustomerInfo(nextCustomerInfo)
            if (!isCurrent()) throw new Error('Your account changed. Please try again.')
            return nextCustomerInfo
          } catch (restoreError) {
            void setUpgradeStatus('failed')
            throw restoreError
          }
        }
        void setUpgradeStatus('failed')
        throw error
      }
    },
    [acceptCustomerInfo, currentOffering, isCurrent, isRevenueCatConfigured, setUpgradeStatus]
  )

  const restorePurchases = useCallback(async () => {
    if (!isCurrent()) throw new Error('Your account changed. Please try again.')
    if (!IS_REVENUECAT_NATIVE_PLATFORM) throw createUnavailableError()
    if (!isRevenueCatConfigured) throw createUnconfiguredError()

    void setUpgradeStatus('running')

    try {
      const nextCustomerInfo = await Purchases.restorePurchases()
      await acceptCustomerInfo(nextCustomerInfo)
      if (!isCurrent()) throw new Error('Your account changed. Please try again.')
      void setUpgradeStatus('idle')
      return nextCustomerInfo
    } catch (error) {
      await markUnavailable()
      void setUpgradeStatus('failed')
      throw error
    }
  }, [acceptCustomerInfo, isCurrent, isRevenueCatConfigured, markUnavailable, setUpgradeStatus])

  const presentPaywall = useCallback(
    async (options?: { offering?: PurchasesOffering | null }) => {
      if (!isCurrent()) throw new Error('Your account changed. Please try again.')
      if (!IS_REVENUECAT_NATIVE_PLATFORM) throw createUnavailableError()
      if (!isRevenueCatConfigured) throw createUnconfiguredError()

      void setUpgradeStatus('running')

      try {
        const result = await RevenueCatUI.presentPaywallIfNeeded({
          requiredEntitlementIdentifier: REVENUECAT_ENTITLEMENT_ID,
          offering: options?.offering ?? currentOffering ?? undefined,
          displayCloseButton: true,
        })
        if (!isCurrent()) throw new Error('Your account changed. Please try again.')

        void refreshOfferings().catch(() => {})
        await refreshCustomerInfo().catch(() => null)
        void setUpgradeStatus('idle')
        return result
      } catch (error) {
        void setUpgradeStatus('failed')
        throw error
      }
    },
    [currentOffering, isCurrent, isRevenueCatConfigured, refreshCustomerInfo, refreshOfferings, setUpgradeStatus]
  )

  const presentCustomerCenter = useCallback(async () => {
    if (!isCurrent()) throw new Error('Your account changed. Please try again.')
    if (!IS_REVENUECAT_NATIVE_PLATFORM) throw createUnavailableError()
    if (!isRevenueCatConfigured) throw createUnconfiguredError()

    await RevenueCatUI.presentCustomerCenter()
  }, [isCurrent, isRevenueCatConfigured])

  const activeEntitlement = getActiveEntitlement(customerInfo)
  const billingCycle = inferBillingCycle(customerInfo, currentOffering)

  const value = useMemo(
    () => ({
      plan,
      billingCycle,
      upgradeStatus,
      isLoaded,
      verificationStatus,
      recipesCount: 0,
      maxFreeRecipes,
      customerInfo,
      offerings,
      currentOffering,
      activeEntitlement,
      isRevenueCatAvailable: IS_REVENUECAT_NATIVE_PLATFORM && Boolean(getRevenueCatApiKey()),
      getPackageForBillingCycle,
      refreshCustomerInfo,
      refreshOfferings,
      purchasePackageForBillingCycle,
      restorePurchases,
      presentPaywall,
      presentCustomerCenter,
      setPlan,
      setUpgradeStatus,
    }),
    [
      activeEntitlement,
      billingCycle,
      currentOffering,
      customerInfo,
      getPackageForBillingCycle,
      isLoaded,
      verificationStatus,
      maxFreeRecipes,
      offerings,
      plan,
      presentCustomerCenter,
      presentPaywall,
      purchasePackageForBillingCycle,
      refreshCustomerInfo,
      refreshOfferings,
      restorePurchases,
      setPlan,
      setUpgradeStatus,
      upgradeStatus,
    ]
  )

  return <SubscriptionContext.Provider value={value}>{children}</SubscriptionContext.Provider>
}
