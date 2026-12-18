package com.ancilla.companion.core.network

import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.SseEnvelope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit

data class SseEventFrame(
    val id: String?,
    val event: String,
    val data: String,
    val envelope: SseEnvelope?,
)

class EventStreamClient {

    private val _events = MutableSharedFlow<SseEventFrame>(extraBufferCapacity = 64)
    val events: SharedFlow<SseEventFrame> = _events.asSharedFlow()

    private val _authRejected = MutableSharedFlow<Int>(extraBufferCapacity = 4)
    val authRejected: SharedFlow<Int> = _authRejected.asSharedFlow()

    private var job: Job? = null
    private var lastEventId: String? = null

    fun start(
        scope: CoroutineScope,
        baseUrl: String,
        baseClient: OkHttpClient,
        deviceToken: String,
    ) {
        stop()
        val sseClient = baseClient.newBuilder()
            .readTimeout(0L, TimeUnit.MILLISECONDS)
            .build()

        job = scope.launch(Dispatchers.IO) {
            var backoffMs = 1_500L
            while (isActive) {
                try {
                    val reqBuilder = Request.Builder()
                        .url("${baseUrl.trimEnd('/')}/api/events")
                        .header("Authorization", "Bearer $deviceToken")
                        .header("Accept", "text/event-stream")
                    lastEventId?.let { reqBuilder.header("Last-Event-ID", it) }

                    var stopRetrying = false
                    sseClient.newCall(reqBuilder.build()).execute().use { resp ->
                        if (resp.code == 401 || resp.code == 403) {
                            _authRejected.tryEmit(resp.code)
                            stopRetrying = true
                            return@use
                        }
                        if (!resp.isSuccessful) {
                            throw IllegalStateException("SSE HTTP ${resp.code}")
                        }
                        backoffMs = 1_500L
                        val body = resp.body
                        val reader = BufferedReader(InputStreamReader(body.byteStream(), Charsets.UTF_8))
                        var eventName = "message"
                        var eventId: String? = null
                        val dataLines = ArrayList<String>()

                        while (isActive) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) {
                                if (dataLines.isNotEmpty()) {
                                    val payload = dataLines.joinToString("\n")
                                    if (eventId != null) lastEventId = eventId
                                    val envelope = if (eventName == "ancilla" || eventName == "local-runtime-changed") {
                                        try {
                                            CompanionJson.decodeFromString(SseEnvelope.serializer(), payload)
                                        } catch (_: Throwable) {
                                            null
                                        }
                                    } else {
                                        null
                                    }
                                    _events.tryEmit(
                                        SseEventFrame(
                                            id = eventId,
                                            event = eventName,
                                            data = payload,
                                            envelope = envelope,
                                        ),
                                    )
                                }
                                eventName = "message"
                                eventId = null
                                dataLines.clear()
                            } else if (line.startsWith(":")) {
                                continue
                            } else if (line.startsWith("event:")) {
                                eventName = line.substring(6).trim()
                            } else if (line.startsWith("id:")) {
                                eventId = line.substring(3).trim()
                            } else if (line.startsWith("data:")) {
                                dataLines += line.substring(5).trimStart()
                            }
                        }
                    }
                    if (stopRetrying) break
                } catch (_: Throwable) {
                }
                if (isActive) {
                    delay(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(20_000L)
                }
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
    }
}
