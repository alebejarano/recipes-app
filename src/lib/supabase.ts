import { createClient, processLock } from '@supabase/supabase-js'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import * as SecureStore from 'expo-secure-store'
import { AppState, Platform } from 'react-native'
import 'react-native-url-polyfill/auto'
import { AUTH_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, fetchWithTimeout, UPLOAD_REQUEST_TIMEOUT_MS } from '@/lib/network'
import { getErrorCategory, logOperationalEvent } from '@/lib/productionLogger'

function requireEnvVar(value: string | undefined, errorMessage: string): string {
  if (!value) {
    throw new Error(errorMessage)
  }
  return value
}

const supabaseUrl = requireEnvVar(
  process.env.EXPO_PUBLIC_SUPABASE_URL,
  'Missing Supabase URL. Set EXPO_PUBLIC_SUPABASE_URL.'
)
const supabasePublishableKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY
const supabaseClientKey = requireEnvVar(
  supabasePublishableKey,
  'Missing Supabase client key. Set EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY.'
)
// Match the SDK's default so existing installed sessions keep the same key.
const authStorageKey = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`

const ExpoSecureStoreAdapter = {
  getItem: (key: string) => SecureStore.getItemAsync(key) as Promise<string | null>,
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  removeItem: (key: string) => SecureStore.deleteItemAsync(key),
}

export async function getPersistedSessionUser(): Promise<User | null> {
  try {
    // getSession() may refresh an expired token. Reading its persisted record
    // directly lets older installs recover local identity without a network
    // request. Credentials never leave this function or authorize cloud access.
    const raw = Platform.OS === 'web'
      ? globalThis.localStorage?.getItem(authStorageKey)
      : await ExpoSecureStoreAdapter.getItem(authStorageKey)
    if (!raw) return null
    const stored: unknown = JSON.parse(raw)
    if (!stored || typeof stored !== 'object') return null
    if (!('access_token' in stored) || typeof stored.access_token !== 'string' || !stored.access_token) return null
    if (!('refresh_token' in stored) || typeof stored.refresh_token !== 'string' || !stored.refresh_token) return null
    if (!('expires_at' in stored) || typeof stored.expires_at !== 'number' || !Number.isFinite(stored.expires_at)) return null
    const user = 'user' in stored ? stored.user : null
    if (!user || typeof user !== 'object' || !('id' in user) || typeof user.id !== 'string' || !user.id.trim()) return null
    return user as User
  } catch {
    // Unavailable storage or an invalid record is not a usable local account.
    return null
  }
}

// Force a non-zero lock wait time even if auth-js asks for 0ms
const lockWithTimeout = async <T,>(
  name: string,
  _acquireTimeout: number,
  fn: () => Promise<T>
): Promise<T> => {
  return processLock(name, 20_000, fn)
}

declare global {
  var __recipesapp_supabase_appstate_bound: boolean | undefined
  var __recipesapp_supabase_client: SupabaseClient | undefined
}

function createSupabaseClient() {
  const authBaseUrl = new URL('auth/v1/', `${supabaseUrl.replace(/\/$/, '')}/`)
  return createClient(supabaseUrl, supabaseClientKey, {
    global: {
      fetch: (input, init) => {
        const request = typeof input === 'string' || input instanceof URL ? null : input
        const requestUrl = new URL(request ? request.url : input as string | URL)
        const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
        const isAuthRequest = requestUrl.origin === authBaseUrl.origin && requestUrl.pathname.startsWith(authBaseUrl.pathname)
        const timeoutMs = isAuthRequest
          ? AUTH_REQUEST_TIMEOUT_MS
          : method !== 'GET' && method !== 'HEAD'
            ? UPLOAD_REQUEST_TIMEOUT_MS
            : DEFAULT_REQUEST_TIMEOUT_MS

        return fetchWithTimeout(input, {
          ...init,
          timeoutMs,
          timeoutMessage: 'Supabase request timed out',
          logFailures: false,
        }).catch((error) => {
          logOperationalEvent(getErrorCategory(error) === 'timeout' ? 'request_timeout' : 'request_failed', {
            operation: 'supabase_request',
            entity: 'supabase',
            category: getErrorCategory(error),
            timeout_ms: timeoutMs,
          })
          throw error
        })
      },
    },
    auth: {
      storageKey: authStorageKey,
      ...(Platform.OS !== 'web' ? { storage: ExpoSecureStoreAdapter } : {}),
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
      lock: lockWithTimeout,
    },
  })
}

export const supabase = globalThis.__recipesapp_supabase_client ?? createSupabaseClient()

if (!globalThis.__recipesapp_supabase_client) {
  globalThis.__recipesapp_supabase_client = supabase
}

if (Platform.OS !== 'web' && !globalThis.__recipesapp_supabase_appstate_bound) {
  globalThis.__recipesapp_supabase_appstate_bound = true

  AppState.addEventListener('change', (state) => {
    if (state === 'active') supabase.auth.startAutoRefresh()
    else supabase.auth.stopAutoRefresh()
  })
}
