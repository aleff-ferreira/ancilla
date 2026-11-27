package com.ancilla.companion.core.voice

data class InferenceMessage(
    val role: String,
    val content: String,
)

data class InferenceResult(
    val text: String,
    val firstTokenMs: Long,
    val totalMs: Long,
    val cancelled: Boolean = false,
    val usedLocalModel: Boolean = false,
)

interface LocalInferenceEngine {
    val engineLabel: String
    val isModelLoaded: Boolean

    suspend fun generateReply(
        systemPrompt: String,
        history: List<InferenceMessage>,
        userTurnWithContext: String,
        onToken: suspend (String) -> Unit = {},
    ): InferenceResult

    fun cancel()
}
