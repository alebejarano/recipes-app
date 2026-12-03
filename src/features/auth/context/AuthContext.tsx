// features/auth/context/AuthContext.tsx

import { getPersistedSessionUser, supabase } from '@/lib/supabase'
import type { AuthResponse, Session, User } from '@supabase/supabase-js'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { useQueryClient } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { router } from 'expo-router'
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Alert } from 'react-native'
import { getActiveLocalDataOwner, setActiveLocalDataOwner } from '@/features/storage/localDataScope'
import { useShoppingListStore } from '@/features/shopping-list/store/useShoppingListStore'
import {
  migrateGuestShoppingListToAccount,
  migrateLegacyShoppingListToAccount,
} from '@/features/shopping-list/storage/shoppingListStorage'
import { tagLocalDataAsMigratable } from '@/features/storage/localAccountLinking'
import { getErrorCategory, logOperationalEvent } from '@/lib/productionLogger'
import { isValidEmail, normalizeEmail } from '@/features/auth/utils/email'
import {
  getAuthLinkSessionFromUrl,
  getAuthLinkParamsFromUrl,
} from '@/features/auth/utils/passwordRecovery'
import { useTranslation } from '@/localization'

type AuthContextValue = {
  session: Session | null
  user: User | null
  isLoading: boolean

  login: (email: string, password: string) => Promise<void>
  register: (email: string, password: string) => Promise<RegisterResult>
  resendEmailConfirmation: (email: string) => Promise<void>
  verifySignupCode: (email: string, code: string) => Promise<void>
  resendEmailChangeConfirmation: (email: string) => Promise<void>
  verifyEmailChangeCode: (email: string, code: string) => Promise<{ completed: boolean }>
  updateProfileName: (name: string) => Promise<void>
  updatePushPreferences: (preferences: PushPreferences) => Promise<void>
  updateEmailAddress: (email: string) => Promise<{ pendingEmail: string | null }>
  sendPasswordResetEmail: (email: string) => Promise<void>
  verifyPasswordResetCode: (email: string, code: string) => Promise<void>
  updatePassword: (password: string) => Promise<void>
  requestPasswordReauthentication: () => Promise<void>
  updatePasswordWithCurrentPassword: (currentPassword: string, nextPassword: string, nonce?: string) => Promise<void>
  deleteAccount: () => Promise<void>
  logout: () => Promise<void>
}

type RegisterResult = AuthResponse['data'] & {
  existingAccount: boolean
}

export type PushPreferences = {
  recipeReminders: boolean
  activityAlerts: boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)
const PENDING_GUEST_DATA_CLAIM_KEY = 'pending_guest_data_claim_user_id_v1'
// This is intentionally only identity/profile data, never a Supabase token.
// It lets local-only content stay in its account-scoped storage when an
// expired session cannot be refreshed because the device is offline.
const LAST_LOCAL_ACCOUNT_USER_KEY = 'auth:last_local_account_user_v1'

function isCachedUser(value: unknown): value is User {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.trim()
  )
}

async function getCachedLocalAccountUser(): Promise<User | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_LOCAL_ACCOUNT_USER_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return isCachedUser(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function cacheLocalAccountUser(user: User) {
  try {
    await AsyncStorage.setItem(LAST_LOCAL_ACCOUNT_USER_KEY, JSON.stringify(user))
  } catch {
    // Failing to cache an offline identity must not affect a successful login.
  }
}

async function clearCachedLocalAccountUser() {
  try {
    await AsyncStorage.removeItem(LAST_LOCAL_ACCOUNT_USER_KEY)
  } catch {
    // A later successful sign-out will still remove the Supabase session.
  }
}

function isOfflineError(error: unknown) {
  const category = getErrorCategory(error)
  return isAuthRetryableFetchError(error) || category === 'network' || category === 'timeout'
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [offlineUser, setOfflineUser] = useState<User | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const pendingEmailRef = useRef<string | null>(null)
  const handledAuthUrlsRef = useRef(new Set<string>())
  const queryOwnerRef = useRef<string | null | undefined>(undefined)
  const authRevisionRef = useRef(0)
  const identityWriteRef = useRef(Promise.resolve())
  const { t } = useTranslation()
  const queryClient = useQueryClient()

  const applyAuthState = useCallback((nextSession: Session | null, localUser: User | null = null) => {
    authRevisionRef.current += 1
    const nextUser = nextSession?.user ?? localUser
    if (getActiveLocalDataOwner() !== (nextUser?.id ?? null)) {
      setActiveLocalDataOwner(nextUser?.id)
      useShoppingListStore.getState().resetForAccountChange()
    }
    setSession(nextSession)
    setOfflineUser(nextSession ? null : localUser)
    setIsLoading(false)

    // Keep writes in transition order: an older sign-in must never finish
    // caching its identity after a newer sign-out has removed it.
    if (nextSession?.user) {
      identityWriteRef.current = identityWriteRef.current.then(() => cacheLocalAccountUser(nextSession.user))
    } else if (!nextUser) {
      identityWriteRef.current = identityWriteRef.current.then(() => clearCachedLocalAccountUser())
    }
  }, [])

  const refreshClaimedLocalData = useCallback(() => {
    useShoppingListStore.getState().resetForAccountChange()
    void queryClient.invalidateQueries({ queryKey: ['recipes', 'local'] })
    void queryClient.invalidateQueries({ queryKey: ['notes', 'local'] })
    void queryClient.invalidateQueries({ queryKey: ['folders', 'local'] })
    void queryClient.invalidateQueries({ queryKey: ['recipes', 'documents'] })
    void queryClient.invalidateQueries({ queryKey: ['recipes', 'imports', 'managed'] })
  }, [queryClient])

  const claimPendingGuestData = useCallback(async (userId: string) => {
    const pendingUserId = await AsyncStorage.getItem(PENDING_GUEST_DATA_CLAIM_KEY)
    if (pendingUserId !== userId) return false

    await tagLocalDataAsMigratable(userId)
    await migrateGuestShoppingListToAccount(userId)
    await AsyncStorage.removeItem(PENDING_GUEST_DATA_CLAIM_KEY)
    refreshClaimedLocalData()
    return true
  }, [refreshClaimedLocalData])

  useEffect(() => {
    let isMounted = true
    const initialRevision = authRevisionRef.current

    async function restoreAccount() {
      // Reading local identity must precede getSession(): the latter can wait
      // for an expired token to refresh. This identity grants only access to
      // account-scoped local data; it is never a substitute for credentials.
      const cachedUser = (await getCachedLocalAccountUser()) ?? (await getPersistedSessionUser())
      if (!isMounted || authRevisionRef.current !== initialRevision) return
      if (cachedUser) applyAuthState(null, cachedUser)
      else setIsLoading(false)

      const recoveryRevision = authRevisionRef.current
      try {
        const { data, error } = await supabase.auth.getSession()
        if (!isMounted || authRevisionRef.current !== recoveryRevision) return
        const nextSession = data.session ?? null
        applyAuthState(nextSession, !nextSession && error && isOfflineError(error) ? cachedUser : null)
      } catch (error) {
        if (!isMounted || authRevisionRef.current !== recoveryRevision) return
        applyAuthState(null, isOfflineError(error) ? cachedUser : null)
      }
    }

    // Listen for auth changes (sign-in, sign-out, token refresh)
    const { data: sub } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!isMounted) return
      // INITIAL_SESSION(null) also occurs when refresh fails offline. The
      // explicit recovery owns that result and its errors; a delayed initial
      // snapshot must never discard offline identity or overwrite a login.
      if (event === 'INITIAL_SESSION') return
      if (newSession?.user) {
        applyAuthState(newSession)
      } else if (event === 'SIGNED_OUT') {
        applyAuthState(null)
      }
    })

    void restoreAccount()

    return () => {
      isMounted = false
      sub.subscription.unsubscribe()
    }
  }, [applyAuthState])

  useEffect(() => {
    const pendingEmail = normalizeEmail(session?.user?.new_email ?? '')
    if (pendingEmail) {
      pendingEmailRef.current = pendingEmail
      return
    }

    const updatedEmail = normalizeEmail(session?.user?.email ?? '')
    if (pendingEmailRef.current && updatedEmail === pendingEmailRef.current) {
      pendingEmailRef.current = null
      Alert.alert(t('profile.editProfile.emailUpdatedTitle'), t('profile.editProfile.emailUpdatedMessage'))
    }
  }, [session?.user?.email, session?.user?.new_email, t])

  const handleIncomingAuthUrl = useCallback(async (url: string | null) => {
    if (!url) return
    if (handledAuthUrlsRef.current.has(url)) return
    handledAuthUrlsRef.current.add(url)

    const authLinkParams = getAuthLinkParamsFromUrl(url)
    const pendingEmailBeforeConfirmation = normalizeEmail(session?.user?.new_email ?? '')
    const isPasswordRecovery =
      authLinkParams.type === 'recovery' || authLinkParams.path === 'update-password'
    const hasAuthLinkError = Boolean(
      authLinkParams.error || authLinkParams.errorCode || authLinkParams.errorDescription
    )

    const showAuthLinkError = () => {
      Alert.alert(
        t('auth.errors.authLinkExpiredTitle'),
        isPasswordRecovery
          ? t('auth.updatePassword.invalidLink')
          : t('auth.errors.confirmationLinkInvalid')
      )
    }

    const syncConfirmedEmailChange = async () => {
      let pendingEmail = pendingEmailBeforeConfirmation
      let latestSession = session

      if (!pendingEmail) {
        const { data } = await supabase.auth.getSession()
        latestSession = data.session
        pendingEmail = normalizeEmail(data.session?.user?.new_email ?? '')
      }

      if (!pendingEmail) return false

      const { data, error } = await supabase.auth.getUser()
      if (error || !data.user) return false

      setSession((current) =>
        current ? { ...current, user: data.user } : latestSession ? { ...latestSession, user: data.user } : current
      )
      if (normalizeEmail(data.user.email ?? '') === pendingEmail) {
        pendingEmailRef.current = null
        Alert.alert(t('profile.editProfile.emailUpdatedTitle'), t('profile.editProfile.emailUpdatedMessage'))
        return true
      }

      return false
    }

    const handleFailedEmailChangeConfirmation = async () => {
      if (!isPasswordRecovery && await syncConfirmedEmailChange()) {
        router.replace('/(auth)/(tabs)')
        return
      }

      showAuthLinkError()
    }

    if (hasAuthLinkError) {
      await handleFailedEmailChangeConfirmation()
      return
    }

    if (authLinkParams.code) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(authLinkParams.code)
      if (error) {
        await handleFailedEmailChangeConfirmation()
        return
      }
      if (data?.session) applyAuthState(data.session)

      await syncConfirmedEmailChange()
      router.replace(isPasswordRecovery ? '/(public)/update-password' : '/(auth)/(tabs)')
      return
    }

    const authSession = getAuthLinkSessionFromUrl(url)
    if (!authSession) return

    const { data, error } = await supabase.auth.setSession({
      access_token: authSession.accessToken,
      refresh_token: authSession.refreshToken,
    })

    if (error) {
      await handleFailedEmailChangeConfirmation()
      return
    }
    if (data?.session) applyAuthState(data.session)

    await syncConfirmedEmailChange()
    router.replace(isPasswordRecovery ? '/(public)/update-password' : '/(auth)/(tabs)')
  }, [applyAuthState, session, t])

  useEffect(() => {
    void Linking.getInitialURL()
      .then((url) => handleIncomingAuthUrl(url))
      .catch(() => {
        // Ignore malformed boot URLs and continue app startup.
      })

    const subscription = Linking.addEventListener('url', ({ url }) => {
      void handleIncomingAuthUrl(url).catch(() => {
        // Ignore malformed auth links and leave the active session unchanged.
      })
    })

    return () => {
      subscription.remove()
    }
  }, [handleIncomingAuthUrl])

  useEffect(() => {
    const userId = session?.user?.id ?? offlineUser?.id

    // React Query is process-wide. Clear it before allowing a different
    // account (or a signed-out guest) to render, otherwise cached cloud
    // results from the previous account can briefly appear on this device.
    if (queryOwnerRef.current !== userId) {
      queryOwnerRef.current = userId ?? null
      queryClient.clear()
    }
    if (!userId) return

    // Guest data is adopted only when this exact account was created from the
    // guest session. A normal sign-in cannot consume another person's data on
    // a shared device.
    Promise.all([
      migrateLegacyShoppingListToAccount(userId),
      claimPendingGuestData(userId),
    ]).then(() => {
      refreshClaimedLocalData()
    }).catch((error) => {
      logOperationalEvent('sync_retry_failed', {
        operation: 'claim_guest_data_after_account_creation',
        entity: 'supabase',
        category: getErrorCategory(error),
      })
    })
  }, [claimPendingGuestData, offlineUser?.id, queryClient, refreshClaimedLocalData, session?.user?.id])

  const login = useCallback(async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw error
    if (!data.session) throw new Error('Unable to start a signed-in session.')

    // The auth subscription also receives SIGNED_IN, but it can run after the
    // login screen navigates to the protected route. Set the returned session
    // first so the route guard never briefly treats a valid sign-in as Guest.
    applyAuthState(data.session)
  }, [applyAuthState])

  /**
   * Returns Supabase's auth response data so the UI can decide what to do next:
   * - If email confirmations are enabled, data.session may be null -> show "Check your email"
   * - If data.session exists, user is signed in -> redirect to app
   */
  const register = useCallback(async (email: string, password: string) => {
    const normalized = normalizeEmail(email)
    if (!normalized) throw new Error('Email is required')
    if (!isValidEmail(normalized)) throw new Error('Please enter a valid email address.')

    const startedAsGuest = !getActiveLocalDataOwner()
    const { data, error } = await supabase.auth.signUp({
      email: normalized,
      password,
    })
    if (error) throw error

    if (data.session) applyAuthState(data.session)

    // With email confirmation enabled, Supabase intentionally returns a
    // sessionless user with no identities when the email is already
    // registered. Treat it as an existing account instead of sending the
    // person into the new-account confirmation flow.
    const existingAccount = !data.session && data.user?.identities?.length === 0
    if (existingAccount) return { ...data, existingAccount }

    if (startedAsGuest && data.user?.id) {
      try {
        await AsyncStorage.setItem(PENDING_GUEST_DATA_CLAIM_KEY, data.user.id)
      } catch (markerError) {
        // The account already exists at this point; storage trouble must not
        // turn a successful registration into an apparent failure.
        logOperationalEvent('sync_retry_failed', {
          operation: 'mark_guest_data_for_account_claim',
          entity: 'supabase',
          category: getErrorCategory(markerError),
        })
        return { ...data, existingAccount: false }
      }
      if (data.session) {
        try {
          await claimPendingGuestData(data.user.id)
        } catch (claimError) {
          // The marker remains for a later authenticated retry. Account
          // creation itself must not be reported as failed after Supabase has
          // already created the account.
          logOperationalEvent('sync_retry_failed', {
            operation: 'claim_guest_data_after_account_creation',
            entity: 'supabase',
            category: getErrorCategory(claimError),
          })
        }
      }
    }
    return { ...data, existingAccount }
  }, [applyAuthState, claimPendingGuestData])

  const resendEmailConfirmation = useCallback(async (email: string) => {
    const normalized = normalizeEmail(email)
    if (!normalized) throw new Error('Email is required')
    if (!isValidEmail(normalized)) throw new Error('Please enter a valid email address.')

    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: normalized,
    })
    if (error) throw error
  }, [])

  const verifySignupCode = useCallback(async (email: string, code: string) => {
    const normalizedEmail = normalizeEmail(email)
    const normalizedCode = code.trim()
    if (!normalizedEmail) throw new Error('Email is required')
    if (!normalizedCode) throw new Error('Verification code is required')

    const { data, error } = await supabase.auth.verifyOtp({
      email: normalizedEmail,
      token: normalizedCode,
      type: 'signup',
    })
    if (error) throw error
    if (!data.session) throw new Error('Unable to verify the confirmation code.')

    applyAuthState(data.session)
  }, [applyAuthState])

  const resendEmailChangeConfirmation = useCallback(async (email: string) => {
    const normalized = normalizeEmail(email)
    if (!normalized) throw new Error('Email is required')
    if (!isValidEmail(normalized)) throw new Error('Please enter a valid email address.')

    const { error } = await supabase.auth.resend({
      type: 'email_change',
      email: normalized,
    })
    if (error) throw error
  }, [])

  const verifyEmailChangeCode = useCallback(async (email: string, code: string) => {
    const normalizedEmail = normalizeEmail(email)
    const normalizedCode = code.trim()
    const pendingEmail = normalizeEmail(session?.user?.new_email ?? '')
    if (!normalizedEmail) throw new Error('Email is required')
    if (!normalizedCode) throw new Error('Verification code is required')
    if (!pendingEmail) throw new Error('There is no email change to confirm.')

    const { data, error } = await supabase.auth.verifyOtp({
      email: normalizedEmail,
      token: normalizedCode,
      type: 'email_change',
    })
    if (error) throw error

    const { data: userData, error: userError } = await supabase.auth.getUser()
    if (userError || !userData.user) throw userError ?? new Error('Unable to refresh your profile.')

    setSession((current) =>
      current ? { ...current, user: userData.user } : data.session ? { ...data.session, user: userData.user } : current
    )

    return {
      completed: normalizeEmail(userData.user.email ?? '') === pendingEmail,
    }
  }, [session?.user?.new_email])

  const updateProfileName = async (name: string) => {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Name is required')

    const { data, error } = await supabase.auth.updateUser({
      data: { display_name: trimmed },
    })
    if (error) throw error

    if (data.user) {
      setSession((prev) => (prev ? { ...prev, user: data.user } : prev))
    }
  }

  const updatePushPreferences = useCallback(async (preferences: PushPreferences) => {
    const { data, error } = await supabase.auth.updateUser({
      data: {
        push_notifications: preferences,
      },
    })
    if (error) throw error

    if (data.user) {
      setSession((prev) => (prev ? { ...prev, user: data.user } : prev))
    }
  }, [])

  const updateEmailAddress = useCallback(async (email: string) => {
    const normalized = normalizeEmail(email)
    if (!normalized) throw new Error('Email is required')
    if (!isValidEmail(normalized)) throw new Error('Please enter a valid email address.')

    const { data, error } = await supabase.auth.updateUser({ email: normalized })

    if (error) throw error

    const updatedUser = data.user
    const pendingEmail = normalizeEmail(updatedUser?.new_email ?? '')
    const isRequestedEmailPending = pendingEmail === normalized

    if (updatedUser) {
      setSession((prev) => (prev ? { ...prev, user: updatedUser } : prev))
    }

    return {
      pendingEmail: isRequestedEmailPending ? normalized : null,
    }
  }, [])

  const sendPasswordResetEmail = useCallback(async (email: string) => {
    const normalized = normalizeEmail(email)
    if (!normalized) throw new Error('Email is required')
    if (!isValidEmail(normalized)) throw new Error('Please enter a valid email address.')

    const { error } = await supabase.auth.resetPasswordForEmail(normalized)

    if (error) throw error
  }, [])

  const verifyPasswordResetCode = useCallback(async (email: string, code: string) => {
    const normalizedEmail = normalizeEmail(email)
    const normalizedCode = code.trim()
    if (!normalizedEmail) throw new Error('Email is required')
    if (!normalizedCode) throw new Error('Verification code is required')

    const { data, error } = await supabase.auth.verifyOtp({
      email: normalizedEmail,
      token: normalizedCode,
      type: 'recovery',
    })
    if (error) throw error
    if (!data.session) throw new Error('Unable to verify the reset code.')

    applyAuthState(data.session)
  }, [applyAuthState])

  const updatePassword = useCallback(async (password: string) => {
    const trimmed = password.trim()
    if (!trimmed) throw new Error('Password is required')

    const { error } = await supabase.auth.updateUser({
      password: trimmed,
    })

    if (error) throw error

    setSession(null)
    setOfflineUser(null)
    await clearCachedLocalAccountUser()
    await supabase.auth.signOut({ scope: 'local' })
  }, [])

  const requestPasswordReauthentication = useCallback(async () => {
    const { error } = await supabase.auth.reauthenticate()
    if (error) throw error
  }, [])

  const updatePasswordWithCurrentPassword = useCallback(
    async (currentPassword: string, nextPassword: string, nonce?: string) => {
      const email = normalizeEmail(session?.user?.email ?? '')
      const current = currentPassword.trim()
      const next = nextPassword.trim()

      if (!email) throw new Error('No email address found for this account.')
      if (!current) throw new Error('Current password is required.')
      if (!next) throw new Error('New password is required.')

      const { data, error: updateError } = await supabase.auth.updateUser({
        password: next,
        current_password: current,
        ...(nonce ? { nonce: nonce.trim() } : {}),
      })
      if (updateError) throw updateError

      if (data.user) {
        setSession((prev) => (prev ? { ...prev, user: data.user } : prev))
      }
    },
    [session?.user?.email]
  )

  const logout = useCallback(async () => {
    const { error } = await supabase.auth.signOut({ scope: 'local' })
    if (error) throw error
    // Do not rely on an auth event arriving before the caller navigates.
    // Invalidate pending startup work and drain older identity writes too.
    applyAuthState(null)
    await identityWriteRef.current
  }, [applyAuthState])

  const deleteAccount = useCallback(async () => {
    // Refresh first so invoke() sends a fresh access token.
    const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession()
    if (refreshError) throw refreshError

    const accessToken =
      refreshedData.session?.access_token ??
      (await supabase.auth.getSession()).data.session?.access_token ??
      null
    if (!accessToken) {
      throw new Error('Your session has expired. Please log in again.')
    }

    const { data, error } = await supabase.functions.invoke('delete-account', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    })
    if (error) {
      const context = (error as { context?: { status?: number; text?: () => Promise<string> } }).context
      let details = ''
      if (context?.text) {
        try {
          const raw = await context.text()
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as { error?: string; message?: string }
              details = parsed.error ?? parsed.message ?? raw
            } catch {
              details = raw
            }
          }
        } catch {
          // Ignore response parsing errors and fall back to generic message.
        }
      }
      const statusLabel = typeof context?.status === 'number' ? ` (${context.status})` : ''
      const message = details || error.message
      throw new Error(`Delete account failed${statusLabel}: ${message}`)
    }
    if (!data || (typeof data === 'object' && data !== null && 'success' in data && !(data as any).success)) {
      throw new Error('Delete account request failed.')
    }

    applyAuthState(null)
    await identityWriteRef.current
    await supabase.auth.signOut({ scope: 'local' })
  }, [applyAuthState])

  const user = session?.user ?? offlineUser

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      user,
      isLoading,
      login,
      register,
      resendEmailConfirmation,
      verifySignupCode,
      resendEmailChangeConfirmation,
      verifyEmailChangeCode,
      updateProfileName,
      updatePushPreferences,
      updateEmailAddress,
      sendPasswordResetEmail,
      verifyPasswordResetCode,
      updatePassword,
      requestPasswordReauthentication,
      updatePasswordWithCurrentPassword,
      deleteAccount,
      logout,
    }),
    [
      session,
      user,
      isLoading,
      login,
      logout,
      register,
      resendEmailConfirmation,
      verifySignupCode,
      resendEmailChangeConfirmation,
      verifyEmailChangeCode,
      updatePushPreferences,
      updateEmailAddress,
      sendPasswordResetEmail,
      verifyPasswordResetCode,
      updatePassword,
      requestPasswordReauthentication,
      updatePasswordWithCurrentPassword,
      deleteAccount,
    ]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
