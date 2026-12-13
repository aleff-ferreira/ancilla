package com.ancilla.companion.core.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure state machine that filters Android `NetworkCallback` churn (such as frequent RSSI or link
 * bandwidth updates) and emits only on genuine default-network or transport-family transitions.
 */
internal class NetworkTransitionTracker(
    private val debounceMs: Long = 2_500L,
) {
    private val lock = Any()
    private var initialized = false
    private var activeNetworkHandle: Long? = null
    private var activeTransportMask: Int = 0
    private var lastEmitMs: Long = 0L

    fun reset() {
        synchronized(lock) {
            initialized = false
            activeNetworkHandle = null
            activeTransportMask = 0
            lastEmitMs = 0L
        }
    }

    /** Records that the current default network was lost so the next available network triggers a transition. */
    fun onLost(networkHandle: Long) {
        synchronized(lock) {
            if (activeNetworkHandle == networkHandle) {
                activeNetworkHandle = null
                activeTransportMask = 0
                initialized = true
            }
        }
    }

    /**
     * Evaluates a network availability or capability snapshot.
     * Returns `true` only when connectivity transitioned to a new network handle or transport mask
     * after the initial registration baseline and outside the debounce window.
     */
    fun onSnapshot(networkHandle: Long, transportMask: Int, nowMs: Long): Boolean {
        synchronized(lock) {
            if (!initialized) {
                initialized = true
                activeNetworkHandle = networkHandle
                activeTransportMask = transportMask
                return false
            }
            val sameNetwork = activeNetworkHandle == networkHandle
            val sameTransport = activeTransportMask == transportMask
            if (sameNetwork && sameTransport) {
                return false
            }
            activeNetworkHandle = networkHandle
            activeTransportMask = transportMask
            if (transportMask == 0) {
                return false
            }
            if (lastEmitMs != 0L && (nowMs - lastEmitMs) < debounceMs) {
                return false
            }
            lastEmitMs = nowMs
            return true
        }
    }

    companion object {
        const val BIT_WIFI = 1 shl 0
        const val BIT_VPN = 1 shl 1
        const val BIT_CELLULAR = 1 shl 2
        const val BIT_ETHERNET = 1 shl 3
        const val BIT_INTERNET = 1 shl 4
        const val BIT_VALIDATED = 1 shl 5

        fun maskFromCapabilities(caps: NetworkCapabilities?): Int {
            if (caps == null) return 0
            var mask = 0
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) mask = mask or BIT_WIFI
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) mask = mask or BIT_VPN
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) mask = mask or BIT_CELLULAR
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) mask = mask or BIT_ETHERNET
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) mask = mask or BIT_INTERNET
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) mask = mask or BIT_VALIDATED
            return mask
        }
    }
}

/**
 * Observes OS default-network availability and transport transitions (Wi-Fi / Hotspot / VPN / Cellular)
 * so the companion can automatically re-probe LAN and Tailscale/Remote endpoints only when connectivity
 * genuinely shifts, avoiding reconnect storms from routine RSSI or link-speed updates.
 */
class NetworkConnectivityObserver(context: Context) {

    private val connectivityManager =
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val _networkChanged = MutableSharedFlow<Long>(extraBufferCapacity = 4)
    val networkChanged: SharedFlow<Long> = _networkChanged.asSharedFlow()

    private val registered = AtomicBoolean(false)
    private val tracker = NetworkTransitionTracker()

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val caps = runCatching { connectivityManager?.getNetworkCapabilities(network) }.getOrNull()
            val mask = NetworkTransitionTracker.maskFromCapabilities(caps)
            val effectiveMask = if (mask != 0) mask else NetworkTransitionTracker.BIT_INTERNET
            val now = System.currentTimeMillis()
            if (tracker.onSnapshot(network.networkHandle, effectiveMask, now)) {
                _networkChanged.tryEmit(now)
            }
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val mask = NetworkTransitionTracker.maskFromCapabilities(networkCapabilities)
            val now = System.currentTimeMillis()
            if (tracker.onSnapshot(network.networkHandle, mask, now)) {
                _networkChanged.tryEmit(now)
            }
        }

        override fun onLost(network: Network) {
            tracker.onLost(network.networkHandle)
        }
    }

    fun start() {
        val manager = connectivityManager ?: return
        if (!registered.compareAndSet(false, true)) return
        tracker.reset()
        try {
            manager.registerDefaultNetworkCallback(callback)
        } catch (_: Throwable) {
            registered.set(false)
        }
    }

    fun stop() {
        val manager = connectivityManager ?: return
        if (!registered.compareAndSet(true, false)) return
        tracker.reset()
        try {
            manager.unregisterNetworkCallback(callback)
        } catch (_: Throwable) {
        }
    }
}
