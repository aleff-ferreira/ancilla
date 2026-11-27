package com.ancilla.companion.core.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import androidx.annotation.RequiresApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class NsdDiscovery(private val context: Context) {

    private val nsdManager: NsdManager? =
        context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private val wifiManager: WifiManager? =
        context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager

    private val _discoveredUrls = MutableStateFlow<List<String>>(emptyList())
    val discoveredUrls: StateFlow<List<String>> = _discoveredUrls.asStateFlow()

    private val services = ConcurrentHashMap<String, String>()
    private val executor = Executors.newSingleThreadExecutor()
    private val activeCallbacks = ConcurrentHashMap<String, Any>()
    private var multicastLock: WifiManager.MulticastLock? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    fun start() {
        val manager = nsdManager ?: return
        if (discoveryListener != null) return

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                multicastLock = wifiManager?.createMulticastLock("ancilla_nsd_lock")?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
            } catch (_: Throwable) {
            }
        }

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}

            override fun onServiceFound(service: NsdServiceInfo) {
                if (!service.serviceType.contains("_ancilla")) return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    registerModernCallback(manager, service)
                } else {
                    resolveLegacy(manager, service)
                }
            }

            override fun onServiceLost(service: NsdServiceInfo) {
                services.remove(service.serviceName)
                publish()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val cb = activeCallbacks.remove(service.serviceName) as? NsdManager.ServiceInfoCallback
                    if (cb != null) {
                        try {
                            manager.unregisterServiceInfoCallback(cb)
                        } catch (_: Throwable) {
                        }
                    }
                }
            }

            override fun onDiscoveryStopped(serviceType: String) {}

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                stop()
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }

        discoveryListener = listener
        try {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: Throwable) {
            discoveryListener = null
        }
    }

    fun stop() {
        val manager = nsdManager
        val listener = discoveryListener
        discoveryListener = null
        if (manager != null && listener != null) {
            try {
                manager.stopServiceDiscovery(listener)
            } catch (_: Throwable) {
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && manager != null) {
            for (cb in activeCallbacks.values) {
                val callback = cb as? NsdManager.ServiceInfoCallback ?: continue
                try {
                    manager.unregisterServiceInfoCallback(callback)
                } catch (_: Throwable) {
                }
            }
        }
        activeCallbacks.clear()
        try {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        } catch (_: Throwable) {
        }
        multicastLock = null
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun registerModernCallback(manager: NsdManager, service: NsdServiceInfo) {
        if (activeCallbacks.containsKey(service.serviceName)) return
        val callback = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                activeCallbacks.remove(service.serviceName)
            }

            override fun onServiceUpdated(serviceInfo: NsdServiceInfo) {
                val url = buildServiceUrl(
                    serviceInfo.hostAddresses,
                    serviceInfo.port,
                    serviceInfo.attributes,
                )
                if (url != null) {
                    services[serviceInfo.serviceName] = url
                    publish()
                }
            }

            override fun onServiceLost() {
                services.remove(service.serviceName)
                publish()
            }

            override fun onServiceInfoCallbackUnregistered() {
                activeCallbacks.remove(service.serviceName)
            }
        }
        activeCallbacks[service.serviceName] = callback
        try {
            manager.registerServiceInfoCallback(service, executor, callback)
        } catch (_: Throwable) {
            activeCallbacks.remove(service.serviceName)
        }
    }

    @Suppress("DEPRECATION")
    private fun resolveLegacy(manager: NsdManager, service: NsdServiceInfo) {
        try {
            manager.resolveService(
                service,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}

                    override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                        val host = serviceInfo.host
                        val url = buildServiceUrl(
                            if (host != null) listOf(host) else emptyList(),
                            serviceInfo.port,
                            serviceInfo.attributes,
                        )
                        if (url != null) {
                            services[serviceInfo.serviceName] = url
                            publish()
                        }
                    }
                },
            )
        } catch (_: Throwable) {
        }
    }

    private fun buildServiceUrl(
        addresses: List<InetAddress>,
        port: Int,
        attributes: Map<String, ByteArray?>,
    ): String? {
        if (port <= 0) return null
        val preferred = addresses.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }
            ?: addresses.firstOrNull { !it.isLoopbackAddress }
            ?: addresses.firstOrNull()
            ?: return null
        val rawHost = preferred.hostAddress?.substringBefore('%') ?: return null
        val host = if (':' in rawHost) "[$rawHost]" else rawHost
        val proto = attributes["proto"]?.toString(Charsets.UTF_8)?.lowercase() ?: "https"
        val scheme = if (proto == "http") "http" else "https"
        return "$scheme://$host:$port"
    }

    private fun publish() {
        _discoveredUrls.value = services.values.distinct().sorted()
    }

    companion object {
        const val SERVICE_TYPE = "_ancilla._tcp."
    }
}
