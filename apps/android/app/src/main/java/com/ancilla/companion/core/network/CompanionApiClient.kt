package com.ancilla.companion.core.network

import com.ancilla.companion.core.model.ApprovalsDecideRequest
import com.ancilla.companion.core.model.AssistantTaskApproveRequest
import com.ancilla.companion.core.model.CompanionApprovalDecideRequest
import com.ancilla.companion.core.model.CompanionConnectivity
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionOrchestratorRunsResponse
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConnectorWriteAnswerRequest
import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.model.ConversationTurnResponse
import com.ancilla.companion.core.model.LocalRuntimeActionResponse
import com.ancilla.companion.core.model.LocalRuntimeLoadRequest
import com.ancilla.companion.core.model.LocalRuntimeStatusView
import com.ancilla.companion.core.model.LocalRuntimeUnloadRequest
import com.ancilla.companion.core.model.PairCompleteRequest
import com.ancilla.companion.core.model.PairCompleteResponse
import com.ancilla.companion.core.model.SyncTurnsRequest
import com.ancilla.companion.core.model.SyncTurnsResponse
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class CompanionApiException(val statusCode: Int, message: String) : IOException(message)

class CompanionApiClient {

    suspend fun pairComplete(
        baseUrl: String,
        client: OkHttpClient,
        requestBody: PairCompleteRequest,
    ): PairCompleteResponse = postJson(
        baseUrl = baseUrl,
        path = "/api/companion/pair/complete",
        client = client,
        token = null,
        bodyJson = CompanionJson.encodeToString(PairCompleteRequest.serializer(), requestBody),
        decode = { CompanionJson.decodeFromString(PairCompleteResponse.serializer(), it) },
    )

    suspend fun probeConnectivity(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
    ): CompanionConnectivity = getJson(
        baseUrl = baseUrl,
        path = "/api/companion/connectivity",
        client = client,
        token = token,
        decode = { CompanionJson.decodeFromString(CompanionConnectivity.serializer(), it) },
    )

    suspend fun fetchOrchestratorRuns(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        limit: Int = 20,
    ): CompanionOrchestratorRunsResponse = getJson(
        baseUrl = baseUrl,
        path = "/api/companion/orchestrator/runs?limit=${limit.coerceIn(1, 50)}",
        client = client,
        token = token,
        decode = { CompanionJson.decodeFromString(CompanionOrchestratorRunsResponse.serializer(), it) },
    )

    suspend fun fetchProviders(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
    ): CompanionProvidersResponse = getJson(
        baseUrl = baseUrl,
        path = "/api/companion/providers",
        client = client,
        token = token,
        decode = { CompanionJson.decodeFromString(CompanionProvidersResponse.serializer(), it) },
    )

    suspend fun fetchFleet(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        refresh: Boolean = false,
    ): CompanionFleetSnapshot = getJson(
        baseUrl = baseUrl,
        path = if (refresh) "/api/companion/fleet?refresh=1" else "/api/companion/fleet",
        client = client,
        token = token,
        decode = { CompanionJson.decodeFromString(CompanionFleetSnapshot.serializer(), it) },
    )

    suspend fun pullSync(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        sinceSeq: Long,
        sessionCursor: Long,
        deviceId: String,
    ): CompanionSyncResponse = getJson(
        baseUrl = baseUrl,
        path = "/api/companion/sync?sinceSeq=$sinceSeq&sessionCursor=$sessionCursor&deviceId=${encodeComponent(deviceId)}",
        client = client,
        token = token,
        decode = { CompanionJson.decodeFromString(CompanionSyncResponse.serializer(), it) },
    )

    suspend fun pushTurns(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        body: SyncTurnsRequest,
    ): SyncTurnsResponse = postJson(
        baseUrl = baseUrl,
        path = "/api/companion/sync/turns",
        client = client,
        token = token,
        bodyJson = CompanionJson.encodeToString(SyncTurnsRequest.serializer(), body),
        decode = { CompanionJson.decodeFromString(SyncTurnsResponse.serializer(), it) },
    )

    suspend fun submitConversationTurn(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        conversationId: String,
        body: ConversationTurnRequest,
    ): ConversationTurnResponse = postJson(
        baseUrl = baseUrl,
        path = "/api/companion/conversations/${encodeComponent(conversationId)}/turns",
        client = client,
        token = token,
        bodyJson = CompanionJson.encodeToString(ConversationTurnRequest.serializer(), body),
        decode = { CompanionJson.decodeFromString(ConversationTurnResponse.serializer(), it) },
    )

    suspend fun decideCompanionApproval(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        approvalId: String,
        allow: Boolean,
    ) {
        postJson(
            baseUrl = baseUrl,
            path = "/api/companion/approvals/${encodeComponent(approvalId)}/decide",
            client = client,
            token = token,
            bodyJson = CompanionJson.encodeToString(
                CompanionApprovalDecideRequest.serializer(),
                CompanionApprovalDecideRequest(allow = allow),
            ),
            decode = { Unit },
        )
    }

    suspend fun decideApproval(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        body: ApprovalsDecideRequest,
    ) {
        postJson(
            baseUrl = baseUrl,
            path = "/api/approvals/decide",
            client = client,
            token = token,
            bodyJson = CompanionJson.encodeToString(ApprovalsDecideRequest.serializer(), body),
            decode = { Unit },
        )
    }

    suspend fun decideAssistantTask(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        taskId: String,
        allow: Boolean,
        note: String? = null,
        approvalHash: String? = null,
    ) {
        val actionPath = if (allow) "approve" else "cancel"
        postJson(
            baseUrl = baseUrl,
            path = "/api/assistant/tasks/${encodeComponent(taskId)}/$actionPath",
            client = client,
            token = token,
            bodyJson = CompanionJson.encodeToString(
                AssistantTaskApproveRequest.serializer(),
                AssistantTaskApproveRequest(action = actionPath, note = note, approvalHash = approvalHash),
            ),
            decode = { Unit },
        )
    }

    suspend fun decideConnectorQuestion(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        cardId: String,
        allow: Boolean,
    ) {
        postJson(
            baseUrl = baseUrl,
            path = "/api/assistant/connectors/question/${encodeComponent(cardId)}",
            client = client,
            token = token,
            bodyJson = CompanionJson.encodeToString(
                ConnectorWriteAnswerRequest.serializer(),
                ConnectorWriteAnswerRequest(answer = if (allow) "do" else "dont"),
            ),
            decode = { Unit },
        )
    }

    suspend fun decideConnectorProposal(
        baseUrl: String,
        client: OkHttpClient,
        token: String,
        cardId: String,
        allow: Boolean,
    ) {
        postJson(
            baseUrl = baseUrl,
            path = "/api/assistant/connectors/proposals/${encodeComponent(cardId)}",
            client = client,
            token = token,
            bodyJson = CompanionJson.encodeToString(
                ConnectorWriteAnswerRequest.serializer(),
                ConnectorWriteAnswerRequest(answer = if (allow) "do" else "dont"),
            ),
            decode = { Unit },
        )
    }

    suspend fun getLocalRuntimeStatus(
        baseUrl: String,
        client: OkHttpClient,
        deviceToken: String,
        refresh: Boolean = false,
    ): LocalRuntimeStatusView {
        val path = if (refresh) {
            "/api/companion/local-runtime/status?refresh=1"
        } else {
            "/api/companion/local-runtime/status"
        }
        return getJson(
            baseUrl = baseUrl,
            path = path,
            client = client,
            token = deviceToken,
            decode = { CompanionJson.decodeFromString(LocalRuntimeStatusView.serializer(), it) },
        )
    }

    suspend fun loadLocalModel(
        baseUrl: String,
        client: OkHttpClient,
        deviceToken: String,
        model: String,
        gpuIds: List<Int>? = null,
        contextLength: Int? = null,
        parallelSlots: Int? = null,
        kvCacheType: String? = null,
        keepExisting: Boolean? = null,
    ): LocalRuntimeActionResponse {
        val longReadClient = client.newBuilder()
            .readTimeout(240, TimeUnit.SECONDS)
            .build()
        return postJson(
            baseUrl = baseUrl,
            path = "/api/companion/local-runtime/load",
            client = longReadClient,
            token = deviceToken,
            bodyJson = CompanionJson.encodeToString(
                LocalRuntimeLoadRequest.serializer(),
                LocalRuntimeLoadRequest(
                    model = model,
                    gpuIds = gpuIds,
                    contextLength = contextLength,
                    parallelSlots = parallelSlots,
                    kvCacheType = kvCacheType,
                    keepExisting = keepExisting,
                ),
            ),
            decode = { CompanionJson.decodeFromString(LocalRuntimeActionResponse.serializer(), it) },
        )
    }

    suspend fun unloadLocalModel(
        baseUrl: String,
        client: OkHttpClient,
        deviceToken: String,
        model: String? = null,
        instanceKey: String? = null,
        all: Boolean? = null,
    ): LocalRuntimeActionResponse = postJson(
        baseUrl = baseUrl,
        path = "/api/companion/local-runtime/unload",
        client = client,
        token = deviceToken,
        bodyJson = CompanionJson.encodeToString(
            LocalRuntimeUnloadRequest.serializer(),
            LocalRuntimeUnloadRequest(
                model = model,
                instanceKey = instanceKey,
                all = all,
            ),
        ),
        decode = { CompanionJson.decodeFromString(LocalRuntimeActionResponse.serializer(), it) },
    )

    private fun encodeComponent(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    private suspend fun <T> getJson(
        baseUrl: String,
        path: String,
        client: OkHttpClient,
        token: String?,
        decode: (String) -> T,
    ): T = withContext(Dispatchers.IO) {
        val url = "${baseUrl.trimEnd('/')}$path"
        val builder = Request.Builder().url(url).get()
        if (!token.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $token")
        }
        client.newCall(builder.build()).execute().use { resp ->
            val text = resp.body.string()
            if (!resp.isSuccessful) {
                throw CompanionApiException(resp.code, "HTTP ${resp.code} on $path: $text")
            }
            decode(text)
        }
    }

    private suspend fun <T> postJson(
        baseUrl: String,
        path: String,
        client: OkHttpClient,
        token: String?,
        bodyJson: String,
        decode: (String) -> T,
    ): T = withContext(Dispatchers.IO) {
        val url = "${baseUrl.trimEnd('/')}$path"
        val builder = Request.Builder()
            .url(url)
            .post(bodyJson.toRequestBody(JSON_MEDIA_TYPE))
        if (!token.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $token")
        }
        client.newCall(builder.build()).execute().use { resp ->
            val text = resp.body.string()
            if (!resp.isSuccessful) {
                throw CompanionApiException(resp.code, "HTTP ${resp.code} on $path: $text")
            }
            decode(text)
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
