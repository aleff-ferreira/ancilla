package com.ancilla.companion.core.voice

import android.content.Context
import android.os.Build
import android.util.Log
import com.ancilla.companion.core.models.ModelStorage
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.ThinkingConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File

class LiteRtLocalInferenceEngine(
    private val context: Context,
    private val modelStorage: ModelStorage,
    private val fallback: ContinuityLocalInferenceEngine,
) : LocalInferenceEngine {

    private val engineLock = Any()
    private val inferenceMutex = Mutex()

    @Volatile
    private var loadedModelPath: String? = null

    @Volatile
    private var loadedModelName: String = "Continuity Recall"

    @Volatile
    private var loadedBackendLabel: String = "CPU"

    @Volatile
    private var engine: Engine? = null

    @Volatile
    private var activeConversation: Conversation? = null

    @Volatile
    private var cancelledFlag = false

    @Volatile
    var isGenerating: Boolean = false
        private set

    @Volatile
    var lastGenerationCancelled: Boolean = false
        private set

    @Volatile
    var lastUsedLocalModel: Boolean = false
        private set

    @Volatile
    private var lastFallbackActive: Boolean = false

    override val engineLabel: String
        get() {
            val modelFile = modelStorage.resolveActiveLlmFile()
            if (modelFile == null || lastFallbackActive) {
                return fallback.engineLabel
            }
            val name = if (loadedModelPath == modelFile.absolutePath) {
                loadedModelName
            } else {
                modelFile.nameWithoutExtension
            }
            return "LiteRT-LM ($name / $loadedBackendLabel)"
        }

    override val isModelLoaded: Boolean
        get() = engine != null || modelStorage.resolveActiveLlmFile() != null

    val backendLabel: String
        get() = loadedBackendLabel

    fun reloadIfModelChanged() {
        val currentFile = modelStorage.resolveActiveLlmFile()
        synchronized(engineLock) {
            if (currentFile?.absolutePath != loadedModelPath) {
                closeEngineLocked()
                lastFallbackActive = false
            }
        }
    }

    override suspend fun generateReply(
        systemPrompt: String,
        history: List<InferenceMessage>,
        userTurnWithContext: String,
        onToken: suspend (String) -> Unit,
    ): InferenceResult = withContext(Dispatchers.IO) {
        cancelledFlag = false
        lastGenerationCancelled = false
        lastUsedLocalModel = false
        val modelFile = modelStorage.resolveActiveLlmFile()
        if (modelFile == null || !modelFile.isFile) {
            Log.w(TAG, "No LiteRT-LM model file available; falling back to ${fallback.engineLabel}")
            lastFallbackActive = true
            lastUsedLocalModel = false
            return@withContext fallback.generateReply(systemPrompt, history, userTurnWithContext, onToken)
        }

        inferenceMutex.withLock {
            isGenerating = true
            try {
                val startMs = System.currentTimeMillis()
                val activeEngine = try {
                    ensureEngine(modelFile)
                } catch (t: Throwable) {
                    Log.w(
                        TAG,
                        "LiteRT-LM init failed for ${modelFile.name}; falling back to ${fallback.engineLabel}",
                        t,
                    )
                    lastFallbackActive = true
                    lastUsedLocalModel = false
                    return@withLock fallback.generateReply(systemPrompt, history, userTurnWithContext, onToken)
                }

                if (cancelledFlag) {
                    lastGenerationCancelled = true
                    throw CancellationException("Inference cancelled")
                }

                val initialMessages = history
                    .filter { it.content.isNotBlank() }
                    .takeLast(12)
                    .map { msg ->
                        if (msg.role.equals("user", ignoreCase = true)) {
                            Message.user(msg.content)
                        } else {
                            Message.model(msg.content)
                        }
                    }

                val config = ConversationConfig(
                    systemInstruction = Contents.of(systemPrompt),
                    initialMessages = initialMessages,
                    samplerConfig = SamplerConfig(topK = 20, topP = 0.85, temperature = 0.2),
                    maxOutputToken = 256,
                    thinkingConfig = ThinkingConfig(enableThinking = false, thinkingTokenBudget = 0),
                )

                val conversation = activeEngine.createConversation(config)
                activeConversation = conversation
                val rawBuilder = StringBuilder()
                var firstTokenMs = -1L
                var insideThink = false
                var pendingTag = ""

                try {
                    conversation.sendMessageAsync(userTurnWithContext).collect { chunk ->
                        currentCoroutineContext().ensureActive()
                        if (cancelledFlag) throw CancellationException("Inference cancelled")
                        val delta = extractDeltaText(chunk)
                        if (delta.isEmpty()) return@collect

                        val combined = pendingTag + delta
                        val (visible, nextPending, nextThink) = stripInlineThinking(combined, insideThink)
                        pendingTag = nextPending
                        insideThink = nextThink
                        if (visible.isNotEmpty()) {
                            if (firstTokenMs < 0L) {
                                firstTokenMs = System.currentTimeMillis() - startMs
                            }
                            rawBuilder.append(visible)
                            onToken(visible)
                        }
                    }
                    if (pendingTag.isNotEmpty() && !insideThink && !pendingTag.startsWith("<think", ignoreCase = true)) {
                        rawBuilder.append(pendingTag)
                        onToken(pendingTag)
                    }
                } catch (c: CancellationException) {
                    lastGenerationCancelled = true
                    lastUsedLocalModel = true
                    try {
                        conversation.cancelProcess()
                    } catch (_: Throwable) {
                    }
                    throw c
                } finally {
                    if (activeConversation === conversation) {
                        activeConversation = null
                    }
                    try {
                        conversation.close()
                    } catch (_: Throwable) {
                    }
                }

                val finalText = SpeechChunker.stripThinkTags(rawBuilder.toString()).trim()
                if (finalText.isBlank() && !cancelledFlag) {
                    Log.w(
                        TAG,
                        "LiteRT-LM produced blank output for ${modelFile.name}; falling back to ${fallback.engineLabel}",
                    )
                    lastFallbackActive = true
                    lastUsedLocalModel = false
                    return@withLock fallback.generateReply(systemPrompt, history, userTurnWithContext, onToken)
                }
                lastFallbackActive = false
                lastUsedLocalModel = true
                if (cancelledFlag) {
                    lastGenerationCancelled = true
                }
                val totalMs = System.currentTimeMillis() - startMs
                InferenceResult(
                    text = finalText,
                    firstTokenMs = if (firstTokenMs >= 0L) firstTokenMs else totalMs,
                    totalMs = totalMs,
                    cancelled = cancelledFlag,
                    usedLocalModel = true,
                )
            } finally {
                isGenerating = false
            }
        }
    }

    override fun cancel() {
        val wasActive = isGenerating || activeConversation != null
        cancelledFlag = true
        if (wasActive) {
            lastGenerationCancelled = true
        }
        fallback.cancel()
        try {
            activeConversation?.cancelProcess()
        } catch (_: Throwable) {
        }
    }

    fun close() {
        cancel()
        synchronized(engineLock) {
            closeEngineLocked()
        }
    }

    private fun ensureEngine(modelFile: File): Engine {
        synchronized(engineLock) {
            val existing = engine
            if (existing != null && loadedModelPath == modelFile.absolutePath && existing.isInitialized()) {
                return existing
            }
            closeEngineLocked()

            val cacheDir = File(context.cacheDir, "litertlm").apply { mkdirs() }.absolutePath
            val isEmulator = isProbablyEmulator()
            val backends = if (isEmulator) {
                listOf("CPU" to Backend.CPU(threadCount = 4))
            } else {
                listOf("GPU" to Backend.GPU(), "CPU" to Backend.CPU(threadCount = 4))
            }

            var lastError: Throwable? = null
            for ((label, backend) in backends) {
                try {
                    val cfg = EngineConfig(
                        modelPath = modelFile.absolutePath,
                        backend = backend,
                        maxNumTokens = 2048,
                        cacheDir = cacheDir,
                    )
                    val created = Engine(cfg)
                    created.initialize()
                    engine = created
                    loadedModelPath = modelFile.absolutePath
                    loadedModelName = modelFile.nameWithoutExtension
                    loadedBackendLabel = label
                    return created
                } catch (t: Throwable) {
                    lastError = t
                }
            }
            throw IllegalStateException("Failed to initialize LiteRT-LM for ${modelFile.name}", lastError)
        }
    }

    private fun closeEngineLocked() {
        try {
            activeConversation?.cancelProcess()
            activeConversation?.close()
        } catch (_: Throwable) {
        }
        activeConversation = null
        try {
            engine?.close()
        } catch (_: Throwable) {
        }
        engine = null
        loadedModelPath = null
    }

    private fun extractDeltaText(message: Message): String {
        val textParts = message.contents.contents
            .filterIsInstance<Content.Text>()
            .joinToString("") { it.text }
        if (textParts.isNotEmpty()) return textParts
        return message.toString()
    }

    private fun stripInlineThinking(
        input: String,
        initiallyInThink: Boolean,
    ): Triple<String, String, Boolean> {
        var s = input
        var inThink = initiallyInThink
        val visible = StringBuilder()

        while (s.isNotEmpty()) {
            if (inThink) {
                val close = s.indexOf("</think>", ignoreCase = true)
                if (close >= 0) {
                    s = s.substring(close + 8)
                    inThink = false
                } else {
                    val keep = trailingTagPrefix(s, "</think>")
                    return Triple(visible.toString(), if (keep > 0) s.takeLast(keep) else "", true)
                }
            } else {
                val open = s.indexOf("<think>", ignoreCase = true)
                if (open >= 0) {
                    visible.append(s, 0, open)
                    s = s.substring(open + 7)
                    inThink = true
                } else {
                    val keep = trailingTagPrefix(s, "<think>")
                    visible.append(s, 0, s.length - keep)
                    return Triple(visible.toString(), if (keep > 0) s.takeLast(keep) else "", false)
                }
            }
        }
        return Triple(visible.toString(), "", inThink)
    }

    private fun trailingTagPrefix(text: String, tag: String): Int {
        val lower = text.lowercase()
        for (len in (tag.length - 1) downTo 1) {
            if (lower.endsWith(tag.substring(0, len))) return len
        }
        return 0
    }

    private fun isProbablyEmulator(): Boolean {
        val fp = Build.FINGERPRINT.lowercase()
        val model = Build.MODEL.lowercase()
        val hw = Build.HARDWARE.lowercase()
        val abis = Build.SUPPORTED_ABIS.joinToString(",").lowercase()
        return fp.contains("generic") ||
            fp.contains("emulator") ||
            model.contains("emulator") ||
            model.contains("sdk_gphone") ||
            hw.contains("ranchu") ||
            hw.contains("goldfish") ||
            abis.contains("x86_64")
    }

    companion object {
        private const val TAG = "LiteRtInference"
    }
}
