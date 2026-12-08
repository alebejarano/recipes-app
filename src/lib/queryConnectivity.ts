import NetInfo from '@react-native-community/netinfo'
import { onlineManager } from '@tanstack/react-query'
import { Platform } from 'react-native'

// Install before the QueryClient mounts. Until native status arrives, cloud
// queries pause; SQLite queries and mutations explicitly use networkMode: always.
export function installQueryConnectivity() {
  if (Platform.OS === 'web') return
  onlineManager.setOnline(false)
  onlineManager.setEventListener((setOnline) => NetInfo.addEventListener((state) => {
    setOnline(state.isConnected === true && state.isInternetReachable !== false)
  }))
}
