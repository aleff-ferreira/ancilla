package com.ancilla.companion.core.models

import android.content.Context
import android.content.SharedPreferences
import android.os.StatFs
import java.io.File

data class InstalledModel(
    val spec: ModelArtifactSpec,
    val directory: File,
    val diskBytes: Long,
)

data class ModelStorageSummary(
    val installedIds: Set<String>,
    val activeAsrId: String,
    val activeLlmId: String,
    val usedBytes: Long,
    val freeBytes: Long,
) {
    val hasVad: Boolean get() = ModelManifest.ID_SILERO_VAD in installedIds
    val hasAsr: Boolean get() = activeAsrId in installedIds || installedIds.any { ModelManifest.findById(it)?.category == ModelCategory.ASR }
    val hasTts: Boolean get() = ModelManifest.ID_SUPERTONIC_TTS in installedIds
    val hasLlm: Boolean get() = activeLlmId in installedIds || installedIds.any { ModelManifest.findById(it)?.category == ModelCategory.LLM }
    val isVoicePipelineReady: Boolean get() = hasVad && hasAsr && hasTts && hasLlm
    val isSpeechPackReady: Boolean get() = hasVad && hasAsr
}

class ModelStorage private constructor(
    private val internalRoot: File,
    private val externalRoot: File?,
    private val prefs: SharedPreferences?,
) {
    constructor(context: Context) : this(
        internalRoot = File(context.filesDir, "models"),
        externalRoot = context.getExternalFilesDir("models"),
        prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
    )

    companion object {
        private const val PREFS_NAME = "ancilla_models"
        private const val KEY_ACTIVE_LLM = "active_llm_id"
        private const val KEY_ACTIVE_ASR = "active_asr_id"
        const val COMPLETE_MARKER = ".complete"

        fun forTesting(internalRoot: File, externalRoot: File? = null): ModelStorage =
            ModelStorage(internalRoot = internalRoot, externalRoot = externalRoot, prefs = null)
    }

    @Volatile
    private var memoryActiveLlmId: String = ModelManifest.ID_QWEN3_0_6B

    @Volatile
    private var memoryActiveAsrId: String = ModelManifest.ID_ZIPFORMER_EN_2023_06

    fun downloadRoot(): File {
        val chosen = externalRoot?.takeIf { it.exists() || it.mkdirs() } ?: internalRoot
        if (!chosen.exists()) chosen.mkdirs()
        return chosen
    }

    fun candidateRoots(): List<File> =
        listOfNotNull(internalRoot, externalRoot).distinctBy { it.absolutePath }

    fun resolveInstalled(spec: ModelArtifactSpec): InstalledModel? {
        for (root in candidateRoots()) {
            val dir = File(root, spec.installDirName)
            if (!dir.isDirectory) continue
            val marker = File(dir, COMPLETE_MARKER)
            if (!marker.isFile) continue
            val allPresent = spec.expectedFiles.all { rel ->
                val f = File(dir, rel)
                f.isFile && f.length() > 0L
            }
            if (allPresent) {
                val size = dirBytes(dir)
                return InstalledModel(spec = spec, directory = dir, diskBytes = size)
            }
        }
        return null
    }

    fun isInstalled(spec: ModelArtifactSpec): Boolean = resolveInstalled(spec) != null

    fun isSpeechPackReady(): Boolean = isInstalled(ModelManifest.SILERO_VAD) && resolveActiveAsr() != null

    fun resolveVadModelFile(): File? {
        val installed = resolveInstalled(ModelManifest.SILERO_VAD) ?: return null
        return File(installed.directory, "silero_vad.onnx")
    }

    fun resolveActiveAsr(): InstalledModel? {
        val preferred = getActiveAsrId()
        val preferredSpec = ModelManifest.findById(preferred)
        if (preferredSpec != null && preferredSpec.category == ModelCategory.ASR) {
            resolveInstalled(preferredSpec)?.let { return it }
        }
        return ModelManifest.ALL
            .filter { it.category == ModelCategory.ASR }
            .firstNotNullOfOrNull { resolveInstalled(it) }
    }

    fun resolveSupertonicDir(): File? = resolveInstalled(ModelManifest.SUPERTONIC_TTS)?.directory

    fun resolveActiveLlm(): InstalledModel? {
        val preferred = getActiveLlmId()
        val preferredSpec = ModelManifest.findById(preferred)
        if (preferredSpec != null && preferredSpec.category == ModelCategory.LLM) {
            resolveInstalled(preferredSpec)?.let { return it }
        }
        return ModelManifest.ALL
            .filter { it.category == ModelCategory.LLM }
            .firstNotNullOfOrNull { resolveInstalled(it) }
    }

    fun resolveActiveLlmFile(): File? {
        val installed = resolveActiveLlm() ?: return null
        val filename = installed.spec.expectedFiles.firstOrNull() ?: return null
        return File(installed.directory, filename).takeIf { it.isFile }
    }

    fun getActiveLlmId(): String =
        prefs?.getString(KEY_ACTIVE_LLM, ModelManifest.ID_QWEN3_0_6B) ?: memoryActiveLlmId

    fun setActiveLlmId(id: String) {
        memoryActiveLlmId = id
        prefs?.edit()?.putString(KEY_ACTIVE_LLM, id)?.apply()
    }

    fun getActiveAsrId(): String =
        prefs?.getString(KEY_ACTIVE_ASR, ModelManifest.ID_ZIPFORMER_EN_2023_06) ?: memoryActiveAsrId

    fun setActiveAsrId(id: String) {
        memoryActiveAsrId = id
        prefs?.edit()?.putString(KEY_ACTIVE_ASR, id)?.apply()
    }

    fun deleteModel(spec: ModelArtifactSpec): Boolean {
        var deleted = false
        for (root in candidateRoots()) {
            val dir = File(root, spec.installDirName)
            if (dir.exists()) {
                if (dir.deleteRecursively()) deleted = true
            }
            val tmp = File(root, ".tmp_${spec.installDirName}")
            if (tmp.exists()) tmp.deleteRecursively()
        }
        return deleted
    }

    fun usedModelBytes(): Long {
        var total = 0L
        for (root in candidateRoots()) {
            total += dirBytes(root)
        }
        return total
    }

    fun freeBytes(): Long {
        val root = downloadRoot()
        val statBytes = try {
            StatFs(root.absolutePath).availableBytes
        } catch (_: Throwable) {
            0L
        }
        return if (statBytes > 0L) statBytes else root.usableSpace
    }

    fun hasSufficientStorage(spec: ModelArtifactSpec, availableBytes: Long = freeBytes()): Boolean {
        val reserveBytes = 32L * 1024L * 1024L
        return availableBytes >= spec.totalBytes + reserveBytes
    }

    fun summary(): ModelStorageSummary {
        val installed = ModelManifest.ALL.filter { isInstalled(it) }.map { it.id }.toSet()
        return ModelStorageSummary(
            installedIds = installed,
            activeAsrId = getActiveAsrId(),
            activeLlmId = getActiveLlmId(),
            usedBytes = usedModelBytes(),
            freeBytes = freeBytes(),
        )
    }

    private fun dirBytes(dir: File): Long {
        if (!dir.exists()) return 0L
        if (dir.isFile) return dir.length()
        var sum = 0L
        val stack = ArrayDeque<File>()
        stack.addLast(dir)
        while (stack.isNotEmpty()) {
            val cur = stack.removeLast()
            val children = cur.listFiles() ?: continue
            for (c in children) {
                if (c.isDirectory) stack.addLast(c) else sum += c.length()
            }
        }
        return sum
    }
}
