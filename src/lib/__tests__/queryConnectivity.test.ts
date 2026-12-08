import NetInfo, { type NetInfoState } from '@react-native-community/netinfo'
import { onlineManager, QueryClient } from '@tanstack/react-query'
import { installQueryConnectivity } from '../queryConnectivity'

jest.mock('@react-native-community/netinfo', () => ({ __esModule: true, default: { addEventListener: jest.fn() } }))

afterEach(() => {
    onlineManager.setEventListener(() => () => undefined)
    onlineManager.setOnline(true)
    jest.clearAllMocks()
})

it('pauses cloud work until native connectivity is known, while local queries remain runnable', async () => {
    let notify!: (state: NetInfoState) => void
    const unsubscribe = jest.fn()
    ;(NetInfo.addEventListener as jest.Mock).mockImplementation((listener) => { notify = listener; return unsubscribe })
    installQueryConnectivity()
    expect(onlineManager.isOnline()).toBe(false)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    client.mount()
    const cloud = jest.fn().mockResolvedValue('server')
    const request = client.fetchQuery({ queryKey: ['cloud'], queryFn: cloud })
    expect(cloud).not.toHaveBeenCalled()
    await expect(client.fetchQuery({ queryKey: ['sqlite'], queryFn: async () => 'saved', networkMode: 'always' })).resolves.toBe('saved')
    notify({ isConnected: true, isInternetReachable: false } as NetInfoState)
    expect(onlineManager.isOnline()).toBe(false)
    notify({ isConnected: true, isInternetReachable: true } as NetInfoState)
    await expect(request).resolves.toBe('server')
    notify({ isConnected: false, isInternetReachable: null } as NetInfoState)
    expect(onlineManager.isOnline()).toBe(false)
    onlineManager.setEventListener(() => () => undefined)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    client.unmount()
    client.clear()
})
