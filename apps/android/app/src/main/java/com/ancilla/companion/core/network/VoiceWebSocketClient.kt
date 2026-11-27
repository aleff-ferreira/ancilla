package com.ancilla.companion.core.network

import com.ancilla.companion.core.model.VoiceProtocol
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

sealed class VoiceWsEvent {
    data object Connected : VoiceWsEvent()
    data class Control(val message: VoiceProtocol.ServerMessage) : VoiceWsEvent()
    data class Audio(val frame: VoiceProtocol.AudioOutFrame) : VoiceWsEvent()
    data class Closed(val code: Int, val reason: String) : VoiceWsEvent()
    data class Failure(val message: String) : VoiceWsEvent()
}

class VoiceWebSocketClient {
    private val _events = Channel<VoiceWsEvent>(capacity = Channel.BUFFERED)
    val events: Flow<VoiceWsEvent> = _events.receiveAsFlow()

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    @Volatile
    private var socket: WebSocket? = null

    fun connect(
        baseUrl: String,
        client: OkHttpClient,
        deviceToken: String,
        hello: VoiceProtocol.ClientMessage.Hello,
    ) {
        disconnect()
        val wsUrl = ConnectionManager.toWebSocketUrl(baseUrl, "/api/voice/ws")
        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer $deviceToken")
            .build()

        socket = client.newWebSocket(
            req,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    _connected.value = true
                    webSocket.send(VoiceProtocol.serializeClientMessage(hello))
                    _events.trySend(VoiceWsEvent.Connected)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val parsed = VoiceProtocol.parseServerMessage(text) ?: return
                    _events.trySend(VoiceWsEvent.Control(parsed))
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    val frame = VoiceProtocol.decodeAudioOut(bytes.toByteArray()) ?: return
                    _events.trySend(VoiceWsEvent.Audio(frame))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    _connected.value = false
                    webSocket.close(code, reason)
                    _events.trySend(VoiceWsEvent.Closed(code, reason))
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    _connected.value = false
                    _events.trySend(VoiceWsEvent.Closed(code, reason))
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    _connected.value = false
                    _events.trySend(VoiceWsEvent.Failure(t.message ?: "WebSocket failure"))
                }
            },
        )
    }

    fun sendControl(message: VoiceProtocol.ClientMessage): Boolean {
        val ws = socket ?: return false
        return ws.send(VoiceProtocol.serializeClientMessage(message))
    }

    fun sendAudioIn(pcm16Mono16k: ShortArray): Boolean {
        val ws = socket ?: return false
        val frame = VoiceProtocol.encodeAudioIn(pcm16Mono16k)
        return ws.send(frame.toByteString(0, frame.size))
    }

    fun disconnect() {
        val ws = socket
        socket = null
        _connected.value = false
        if (ws != null) {
            try {
                ws.send(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.End))
                ws.close(1000, "client disconnect")
            } catch (_: Throwable) {
                ws.cancel()
            }
        }
    }
}
