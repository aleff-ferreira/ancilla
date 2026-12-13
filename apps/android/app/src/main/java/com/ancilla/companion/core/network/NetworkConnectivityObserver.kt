package com.ancilla.companion.core.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Observes OS default-network availability and transport transitions (Wi-Fi / Hotspot / VPN / Cellular)
 * so the companion can automatically re-probe LAN and Tailscale/Remote endpoints when connectivity returns.
 */
class NetworkConnectivityObserver(context: Context) {

    private val connectivityManager =
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val _networkChanged = MutableSharedFlow<Long>(extraBufferCapacity = 4)
    val networkChanged: SharedFlow<Long> = _networkChanged.asSharedFlow()

    private val registered = AtomicBoolean(false)
    private val lastEmitMs = AtomicLong(0L)

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            emitDebounced()
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) ||
                networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            ) {
                emitDebounced()
            }
        }
    }

    fun start() {
        val manager = connectivityManager ?: return
        if (!registered.compareAndSet(false, true)) return
        try {
            manager.registerDefaultNetworkCallback(callback)
        } catch (_: Throwable) {
            registered.set(false)
        }
    }

    fun stop() {
        val manager = connectivityManager ?: return
        if (!registered.compareAndSet(true, false)) return
        try {
            manager.unregisterNetworkCallback(callback)
        } catch (_: Throwable) {
        }
    }

    private fun emitDebounced() {
        val now = System.currentTimeMillis()
        val prev = lastEmitMs.get()
        if (now - prev >= 2_500L && lastEmitMs.compareAndSet(prev, now)) {
            _networkChanged.tryEmit(now)
        }
    }
}
