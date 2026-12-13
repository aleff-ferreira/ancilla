package com.ancilla.companion.core.network

import com.ancilla.companion.core.data.CompanionSyncTransport
import com.ancilla.companion.core.model.ApprovalsDecideRequest
import com.ancilla.companion.core.model.CompanionConnectivity
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionOrchestratorRunsResponse
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.model.ConversationTurnResponse
import com.ancilla.companion.core.model.SyncTurnsRequest
import com.ancilla.companion.core.model.SyncTurnsResponse
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.security.PinningTlsFactory
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import java.io.IOException

enum class ConnectionMode {
    OFFLINE,
    CONNECTING,
    LAN,
    REMOTE,
}

data class ActiveEndpoint(
    val mode: ConnectionMode,
    val baseUrl: String,
    val client: OkHttpClient,
    val isLan: Boolean,
)

data class ConnectionSnapshot(
    val mode: ConnectionMode = ConnectionMode.OFFLINE,
    val activeUrl: String? = null,
    val lastError: String? = null,
    val lastCheckedAt: Long = 0L,
    val serverRole: String? = null,
    val serverVersion: String? = null,
    val tunnelMode: String? = null,
    val hotspotReadyAt: Long? = null,
)

class ConnectionManager(
    private val credentialStore: CredentialStore,
    private val apiClient: CompanionApiClient = CompanionApiClient(),
    private val probeTimeoutMs: Long = 3_000L,
    private val remoteClientProvider: () -> OkHttpClient = { PinningTlsFactory.createRemoteClient() },
) : CompanionSyncTransport {

    private val mutex = Mutex()
    private val _snapshot = MutableStateFlow(ConnectionSnapshot())
    val snapshot: StateFlow<ConnectionSnapshot> = _snapshot.asStateFlow()

    @Volatile
    private var activeEndpoint: ActiveEndpoint? = null

    fun currentEndpoint(): ActiveEndpoint? = activeEndpoint

    fun markOffline(reason: String? = null) {
        activeEndpoint = null
        _snapshot.value = ConnectionSnapshot(
            mode = ConnectionMode.OFFLINE,
            activeUrl = null,
            lastError = reason,
            lastCheckedAt = System.currentTimeMillis(),
        )
    }

    suspend fun resolveAndConnect(discoveredLanUrls: List<String> = emptyList()): ActiveEndpoint? = mutex.withLock {
        val creds = credentialStore.load()
        if (creds == null) {
            markOffline("Not paired")
            return@withLock null
        }

        _snapshot.value = _snapshot.value.copy(mode = ConnectionMode.CONNECTING, lastError = null)

        val lanCandidates = (discoveredLanUrls + creds.lanUrls)
            .map { it.trim().trimEnd('/') }
            .filter { it.isNotEmpty() }
            .distinct()

        val lanHosts = lanCandidates.mapNotNull { PinningTlsFactory.extractHost(it) }.toSet()
        val lanClient = PinningTlsFactory.createLanClient(
            pinSha256Hex = creds.certPinSha256,
            lanHosts = lanHosts,
            connectTimeoutMs = probeTimeoutMs,
            readTimeoutMs = 30_000L,
        )

        var lastFailure: String? = null

        // 1. Probe LAN endpoints first
        for (url in lanCandidates) {
            val probed = tryProbe(url, lanClient, creds.deviceToken)
            if (probed.isSuccess) {
                val info = probed.getOrNull()
                if (info != null) {
                    credentialStore.updateEndpoints(
                        lanUrls = (listOf(url) + info.lanUrls + creds.lanUrls).distinct(),
                        remoteUrl = info.remoteUrl?.trim()?.ifBlank { null } ?: creds.remoteUrl,
                        certPinSha256 = info.certPinSha256?.trim()?.ifBlank { null } ?: creds.certPinSha256,
                    )
                }
                val endpoint = ActiveEndpoint(
                    mode = ConnectionMode.LAN,
                    baseUrl = url,
                    client = lanClient,
                    isLan = true,
                )
                activeEndpoint = endpoint
                _snapshot.value = ConnectionSnapshot(
                    mode = ConnectionMode.LAN,
                    activeUrl = url,
                    lastError = null,
                    lastCheckedAt = System.currentTimeMillis(),
                    serverRole = info?.serverRole,
                    serverVersion = info?.version,
                    tunnelMode = info?.tunnelMode,
                    hotspotReadyAt = info?.hotspotReadyAt,
                )
                return@withLock endpoint
            } else {
                lastFailure = probed.exceptionOrNull()?.message
            }
        }

        // 2. Fallback to Remote HTTPS URL with standard system trust
        val remoteUrl = creds.remoteUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        if (remoteUrl != null) {
            val remoteClient = remoteClientProvider()
            val probed = tryProbe(remoteUrl, remoteClient, creds.deviceToken)
            if (probed.isSuccess) {
                val info = probed.getOrNull()
                if (info != null) {
                    val isCloud = info.serverRole.equals("cloud", ignoreCase = true)
                    credentialStore.updateEndpoints(
                        lanUrls = if (isCloud) info.lanUrls else (info.lanUrls + creds.lanUrls).distinct(),
                        remoteUrl = info.remoteUrl?.trim()?.ifBlank { null } ?: remoteUrl,
                        certPinSha256 = info.certPinSha256?.trim()?.ifBlank { null } ?: creds.certPinSha256,
                        replaceLanUrls = isCloud,
                    )
                }
                val endpoint = ActiveEndpoint(
                    mode = ConnectionMode.REMOTE,
                    baseUrl = remoteUrl,
                    client = remoteClient,
                    isLan = false,
                )
                activeEndpoint = endpoint
                _snapshot.value = ConnectionSnapshot(
                    mode = ConnectionMode.REMOTE,
                    activeUrl = remoteUrl,
                    lastError = null,
                    lastCheckedAt = System.currentTimeMillis(),
                    serverRole = info?.serverRole,
                    serverVersion = info?.version,
                    tunnelMode = info?.tunnelMode,
                    hotspotReadyAt = info?.hotspotReadyAt,
                )
                return@withLock endpoint
            } else {
                lastFailure = probed.exceptionOrNull()?.message ?: lastFailure
            }
        }

        // 3. Offline fallback
        activeEndpoint = null
        _snapshot.value = ConnectionSnapshot(
            mode = ConnectionMode.OFFLINE,
            activeUrl = null,
            lastError = lastFailure ?: "No reachable endpoint",
            lastCheckedAt = System.currentTimeMillis(),
        )
        null
    }

    private suspend fun tryProbe(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
    ): Result<CompanionConnectivity> {
        return try {
            Result.success(apiClient.probeConnectivity(baseUrl, client, token))
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    private suspend fun requireActive(): Pair<ActiveEndpoint, PairedCredentials> {
        val creds = credentialStore.load() ?: throw IOException("Device is not paired")
        val endpoint = activeEndpoint ?: resolveAndConnect()
            ?: throw IOException(_snapshot.value.lastError ?: "Offline")
        return endpoint to creds
    }

    private suspend fun <T> withActiveEndpoint(block: suspend (ActiveEndpoint, PairedCredentials) -> T): T {
        val (ep, creds) = requireActive()
        return try {
            block(ep, creds)
        } catch (apiErr: CompanionApiException) {
            throw apiErr
        } catch (io: IOException) {
            mutex.withLock {
                if (activeEndpoint === ep) {
                    markOffline(io.message ?: "Connection lost")
                }
            }
            throw io
        }
    }

    override suspend fun pushTurns(request: SyncTurnsRequest): SyncTurnsResponse =
        withActiveEndpoint { ep, creds ->
            apiClient.pushTurns(ep.baseUrl, ep.client, creds.deviceToken, request)
        }

    override suspend fun pullSync(
        sinceSeq: Long,
        sessionCursor: Long,
        deviceId: String,
    ): CompanionSyncResponse =
        withActiveEndpoint { ep, creds ->
            apiClient.pullSync(ep.baseUrl, ep.client, creds.deviceToken, sinceSeq, sessionCursor, deviceId)
        }

    suspend fun submitConversationTurn(
        conversationId: String,
        request: ConversationTurnRequest,
    ): ConversationTurnResponse =
        withActiveEndpoint { ep, creds ->
            apiClient.submitConversationTurn(ep.baseUrl, ep.client, creds.deviceToken, conversationId, request)
        }

    suspend fun decideCompanionApproval(approvalId: String, allow: Boolean) {
        withActiveEndpoint { ep, creds ->
            apiClient.decideCompanionApproval(ep.baseUrl, ep.client, creds.deviceToken, approvalId, allow)
        }
    }

    suspend fun decideApproval(request: ApprovalsDecideRequest) {
        withActiveEndpoint { ep, creds ->
            apiClient.decideApproval(ep.baseUrl, ep.client, creds.deviceToken, request)
        }
    }

    suspend fun decideAssistantTask(
        taskId: String,
        allow: Boolean,
        note: String? = null,
        approvalHash: String? = null,
    ) {
        withActiveEndpoint { ep, creds ->
            apiClient.decideAssistantTask(ep.baseUrl, ep.client, creds.deviceToken, taskId, allow, note, approvalHash)
        }
    }

    suspend fun decideConnectorQuestion(cardId: String, allow: Boolean) {
        withActiveEndpoint { ep, creds ->
            apiClient.decideConnectorQuestion(ep.baseUrl, ep.client, creds.deviceToken, cardId, allow)
        }
    }

    suspend fun decideConnectorProposal(cardId: String, allow: Boolean) {
        withActiveEndpoint { ep, creds ->
            apiClient.decideConnectorProposal(ep.baseUrl, ep.client, creds.deviceToken, cardId, allow)
        }
    }

    suspend fun fetchOrchestratorRuns(limit: Int = 20): CompanionOrchestratorRunsResponse =
        withActiveEndpoint { ep, creds ->
            apiClient.fetchOrchestratorRuns(ep.baseUrl, ep.client, creds.deviceToken, limit)
        }

    suspend fun fetchProviders(): CompanionProvidersResponse =
        withActiveEndpoint { ep, creds ->
            apiClient.fetchProviders(ep.baseUrl, ep.client, creds.deviceToken)
        }

    suspend fun fetchFleet(refresh: Boolean = false): CompanionFleetSnapshot =
        withActiveEndpoint { ep, creds ->
            apiClient.fetchFleet(ep.baseUrl, ep.client, creds.deviceToken, refresh)
        }

    fun clientForPairingUrl(baseUrl: String, certPinSha256: String?): OkHttpClient {
        val host = PinningTlsFactory.extractHost(baseUrl)
        val isHttps = baseUrl.startsWith("https://", ignoreCase = true)
        return if (isHttps && !certPinSha256.isNullOrBlank() && host != null) {
            PinningTlsFactory.createLanClient(
                pinSha256Hex = certPinSha256,
                lanHosts = setOf(host),
                connectTimeoutMs = 8_000L,
                readTimeoutMs = 15_000L,
            )
        } else {
            remoteClientProvider()
        }
    }

    companion object {
        fun toWebSocketUrl(baseUrl: String, path: String = "/api/voice/ws"): String {
            val clean = baseUrl.trim().trimEnd('/')
            val wsBase = when {
                clean.startsWith("https://", ignoreCase = true) -> "wss://${clean.substring(8)}"
                clean.startsWith("http://", ignoreCase = true) -> "ws://${clean.substring(7)}"
                else -> clean
            }
            return "$wsBase$path"
        }
    }
}
