package com.ancilla.companion.core.models

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

sealed class ModelDownloadState {
    data object Idle : ModelDownloadState()
    data class Downloading(
        val bytesDownloaded: Long,
        val totalBytes: Long,
        val fileIndex: Int,
        val fileCount: Int,
    ) : ModelDownloadState() {
        val progress: Float
            get() = if (totalBytes > 0L) (bytesDownloaded.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
    }

    data object Verifying : ModelDownloadState()
    data object Extracting : ModelDownloadState()
    data object Installed : ModelDownloadState()
    data object Cancelled : ModelDownloadState()
    data class Failed(val error: String) : ModelDownloadState()
}

class ModelDownloader(
    private val storage: ModelStorage,
    private val scope: CoroutineScope,
    private val client: OkHttpClient = defaultClient(),
    private val onInventoryChanged: () -> Unit = {},
) {
    private val _states = MutableStateFlow<Map<String, ModelDownloadState>>(emptyMap())
    val states: StateFlow<Map<String, ModelDownloadState>> = _states.asStateFlow()

    private val stateLock = Any()
    private val activeJobs = ConcurrentHashMap<String, Job>()

    init {
        scope.launch(Dispatchers.IO) {
            refreshStates()
        }
    }

    fun refreshStates() {
        synchronized(stateLock) {
            val installedIds = ModelManifest.ALL.filter { storage.isInstalled(it) }.map { it.id }.toSet()
            _states.update { currentMap ->
                val next = LinkedHashMap<String, ModelDownloadState>(currentMap)
                for (spec in ModelManifest.ALL) {
                    val current = currentMap[spec.id]
                    val isActive = activeJobs[spec.id]?.isActive == true
                    next[spec.id] = when {
                        isActive && (
                            current is ModelDownloadState.Downloading ||
                                current is ModelDownloadState.Verifying ||
                                current is ModelDownloadState.Extracting
                            ) -> current
                        spec.id in installedIds -> ModelDownloadState.Installed
                        current is ModelDownloadState.Failed || current is ModelDownloadState.Cancelled -> current
                        else -> ModelDownloadState.Idle
                    }
                }
                next
            }
        }
    }

    fun downloadRecommendedPack() {
        for (spec in ModelManifest.RECOMMENDED_PACK) {
            val shouldStart = synchronized(stateLock) {
                !storage.isInstalled(spec) && activeJobs[spec.id]?.isActive != true
            }
            if (shouldStart) {
                startDownload(spec)
            }
        }
    }

    fun startDownload(spec: ModelArtifactSpec) {
        synchronized(stateLock) {
            if (activeJobs[spec.id]?.isActive == true) return
            lateinit var launchedJob: Job
            launchedJob = scope.launch(Dispatchers.IO) {
                try {
                    executeDownload(spec, launchedJob)
                    var committed = false
                    synchronized(stateLock) {
                        if (activeJobs[spec.id] === launchedJob) {
                            _states.update { it + (spec.id to ModelDownloadState.Installed) }
                            committed = true
                        }
                    }
                    if (committed) {
                        onInventoryChanged()
                    }
                } catch (_: CancellationException) {
                    synchronized(stateLock) {
                        if (activeJobs[spec.id] === launchedJob) {
                            _states.update { it + (spec.id to ModelDownloadState.Cancelled) }
                        }
                    }
                } catch (t: Throwable) {
                    synchronized(stateLock) {
                        if (activeJobs[spec.id] === launchedJob) {
                            _states.update { it + (spec.id to ModelDownloadState.Failed(t.message ?: "Download failed")) }
                        }
                    }
                } finally {
                    synchronized(stateLock) {
                        if (activeJobs[spec.id] === launchedJob) {
                            activeJobs.remove(spec.id)
                        }
                    }
                }
            }
            activeJobs[spec.id] = launchedJob
            _states.update {
                it + (spec.id to ModelDownloadState.Downloading(
                    bytesDownloaded = 0L,
                    totalBytes = spec.totalBytes.coerceAtLeast(1L),
                    fileIndex = 1,
                    fileCount = spec.files.size.coerceAtLeast(1),
                ))
            }
        }
    }

    fun cancelDownload(modelId: String) {
        synchronized(stateLock) {
            activeJobs.remove(modelId)?.cancel()
            _states.update { it + (modelId to ModelDownloadState.Cancelled) }
        }
    }

    fun deleteModel(spec: ModelArtifactSpec) {
        synchronized(stateLock) {
            activeJobs.remove(spec.id)?.cancel()
            storage.deleteModel(spec)
            _states.update { it + (spec.id to ModelDownloadState.Idle) }
        }
        onInventoryChanged()
    }

    private fun isJobStillActive(modelId: String, job: Job): Boolean =
        synchronized(stateLock) { activeJobs[modelId] === job }

    private fun updateStateIfActive(modelId: String, job: Job, nextState: ModelDownloadState) {
        synchronized(stateLock) {
            if (activeJobs[modelId] === job) {
                _states.update { it + (modelId to nextState) }
            }
        }
    }

    private suspend fun executeDownload(spec: ModelArtifactSpec, myJob: Job) {
        if (!storage.hasSufficientStorage(spec)) {
            val freeMb = storage.freeBytes() / (1024L * 1024L)
            val needMb = (spec.totalBytes + 32L * 1024L * 1024L) / (1024L * 1024L)
            throw IllegalStateException("Insufficient storage: need ${needMb}MB, only ${freeMb}MB free.")
        }
        val root = storage.downloadRoot()
        val stagingDir = File(root, ".tmp_${spec.installDirName}")
        val targetDir = File(root, spec.installDirName)
        if (!stagingDir.exists()) stagingDir.mkdirs()

        var cumulativeDone = 0L
        val totalBytes = spec.totalBytes.coerceAtLeast(1L)

        spec.files.forEachIndexed { index, fileSpec ->
            currentCoroutineContext().ensureActive()
            if (!isJobStillActive(spec.id, myJob)) throw CancellationException("Download cancelled")
            val finalStagedFile = File(stagingDir, fileSpec.relativePath)
            val partFile = File(stagingDir, "${fileSpec.relativePath}.part")
            finalStagedFile.parentFile?.mkdirs()

            if (!finalStagedFile.isFile || sha256OfFile(finalStagedFile) != fileSpec.sha256.lowercase()) {
                if (finalStagedFile.exists()) finalStagedFile.delete()
                downloadFileWithResume(
                    specId = spec.id,
                    myJob = myJob,
                    fileSpec = fileSpec,
                    partFile = partFile,
                    baseOffset = cumulativeDone,
                    totalModelBytes = totalBytes,
                    fileIndex = index + 1,
                    fileCount = spec.files.size,
                )
                updateStateIfActive(spec.id, myJob, ModelDownloadState.Verifying)
                val actualSha = sha256OfFile(partFile)
                if (!actualSha.equals(fileSpec.sha256, ignoreCase = true)) {
                    partFile.delete()
                    throw IllegalStateException(
                        "SHA-256 mismatch for ${fileSpec.relativePath}: got $actualSha, expected ${fileSpec.sha256}",
                    )
                }
                if (finalStagedFile.exists()) finalStagedFile.delete()
                if (!partFile.renameTo(finalStagedFile)) {
                    partFile.copyTo(finalStagedFile, overwrite = true)
                    partFile.delete()
                }
            }
            cumulativeDone += fileSpec.bytes
        }

        val ctx = currentCoroutineContext()
        if (spec.archiveKind == ModelArchiveKind.TAR_BZ2) {
            updateStateIfActive(spec.id, myJob, ModelDownloadState.Extracting)
            val archiveFile = File(stagingDir, spec.files.first().relativePath)
            val extractDir = File(root, ".extract_${spec.installDirName}")
            if (extractDir.exists()) extractDir.deleteRecursively()
            extractDir.mkdirs()
            try {
                extractTarBz2Safely(
                    archiveFile = archiveFile,
                    destDir = extractDir,
                    stripRootPrefix = spec.innerRootDir,
                    checkActive = {
                        ctx.ensureActive()
                        if (!isJobStillActive(spec.id, myJob)) {
                            throw CancellationException("Extraction cancelled")
                        }
                    },
                )
                synchronized(stateLock) {
                    ctx.ensureActive()
                    if (activeJobs[spec.id] !== myJob) throw CancellationException("Download cancelled")
                    if (targetDir.exists()) targetDir.deleteRecursively()
                    if (!extractDir.renameTo(targetDir)) {
                        extractDir.copyRecursively(targetDir, overwrite = true)
                        extractDir.deleteRecursively()
                    }
                    val missing = spec.expectedFiles.filterNot { File(targetDir, it).let { f -> f.isFile && f.length() > 0L } }
                    if (missing.isNotEmpty()) {
                        throw IllegalStateException("Missing extracted model files: ${missing.joinToString(", ")}")
                    }
                    File(targetDir, ModelStorage.COMPLETE_MARKER).writeText("ok\n")
                }
            } finally {
                if (extractDir.exists()) extractDir.deleteRecursively()
                stagingDir.deleteRecursively()
            }
        } else {
            synchronized(stateLock) {
                ctx.ensureActive()
                if (activeJobs[spec.id] !== myJob) throw CancellationException("Download cancelled")
                if (targetDir.exists()) targetDir.deleteRecursively()
                if (!stagingDir.renameTo(targetDir)) {
                    stagingDir.copyRecursively(targetDir, overwrite = true)
                    stagingDir.deleteRecursively()
                }
                val missing = spec.expectedFiles.filterNot { File(targetDir, it).let { f -> f.isFile && f.length() > 0L } }
                if (missing.isNotEmpty()) {
                    throw IllegalStateException("Missing extracted model files: ${missing.joinToString(", ")}")
                }
                File(targetDir, ModelStorage.COMPLETE_MARKER).writeText("ok\n")
            }
        }
    }

    private suspend fun downloadFileWithResume(
        specId: String,
        myJob: Job,
        fileSpec: ModelFileSpec,
        partFile: File,
        baseOffset: Long,
        totalModelBytes: Long,
        fileIndex: Int,
        fileCount: Int,
    ) {
        val existingBytes = if (partFile.isFile) partFile.length() else 0L
        if (existingBytes > fileSpec.bytes) {
            partFile.delete()
        }
        val resumeOffset = if (partFile.isFile) partFile.length() else 0L
        if (resumeOffset == fileSpec.bytes && fileSpec.bytes > 0L) {
            return
        }

        val reqBuilder = Request.Builder().url(fileSpec.url)
        if (resumeOffset > 0L) {
            reqBuilder.header("Range", "bytes=$resumeOffset-")
        }

        client.newCall(reqBuilder.build()).execute().use { resp ->
            if (!resp.isSuccessful && resp.code != 206) {
                if (resp.code == 416 && partFile.exists()) {
                    partFile.delete()
                }
                throw IllegalStateException("HTTP ${resp.code} downloading ${fileSpec.relativePath}")
            }
            val body = resp.body
            val append = resp.code == 206 && resumeOffset > 0L
            var currentFileBytes = if (append) resumeOffset else 0L

            updateStateIfActive(
                specId,
                myJob,
                ModelDownloadState.Downloading(
                    bytesDownloaded = baseOffset + currentFileBytes,
                    totalBytes = totalModelBytes,
                    fileIndex = fileIndex,
                    fileCount = fileCount,
                ),
            )

            FileOutputStream(partFile, append).use { out ->
                body.byteStream().use { input ->
                    val buf = ByteArray(64 * 1024)
                    var lastEmit = 0L
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        if (!isJobStillActive(specId, myJob)) throw CancellationException("Download cancelled")
                        val n = input.read(buf)
                        if (n < 0) break
                        if (n == 0) continue
                        out.write(buf, 0, n)
                        currentFileBytes += n
                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 120L || currentFileBytes >= fileSpec.bytes) {
                            lastEmit = now
                            updateStateIfActive(
                                specId,
                                myJob,
                                ModelDownloadState.Downloading(
                                    bytesDownloaded = baseOffset + currentFileBytes,
                                    totalBytes = totalModelBytes,
                                    fileIndex = fileIndex,
                                    fileCount = fileCount,
                                ),
                            )
                        }
                    }
                    out.flush()
                }
            }
        }
    }

    companion object {
        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.MINUTES)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

        fun sha256OfFile(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(file).use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) digest.update(buf, 0, n)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        fun extractTarBz2Safely(
            archiveFile: File,
            destDir: File,
            stripRootPrefix: String? = null,
            checkActive: () -> Unit = {},
        ) {
            val canonicalDest = destDir.canonicalFile
            val prefixSlash = stripRootPrefix?.trimEnd('/')?.plus("/")
            BufferedInputStream(FileInputStream(archiveFile)).use { rawIn ->
                BZip2CompressorInputStream(rawIn).use { bzIn ->
                    TarArchiveInputStream(bzIn).use { tarIn ->
                        val buf = ByteArray(32 * 1024)
                        while (true) {
                            checkActive()
                            val entry = tarIn.nextEntry ?: break
                            val rawName = entry.name.replace('\\', '/')
                            if (rawName.contains("..") || rawName.startsWith("/")) {
                                throw SecurityException("Unsafe archive entry path: $rawName")
                            }
                            if (entry.isSymbolicLink || entry.isLink) {
                                throw SecurityException("Unsafe symlink/hardlink in archive: $rawName")
                            }
                            var rel = rawName.removePrefix("./")
                            if (prefixSlash != null && rel.startsWith(prefixSlash)) {
                                rel = rel.removePrefix(prefixSlash)
                            }
                            if (rel.isBlank() || rel == stripRootPrefix) continue
                            val outFile = File(canonicalDest, rel).canonicalFile
                            val basePath = canonicalDest.path.trimEnd(File.separatorChar) + File.separator
                            if (outFile.path != canonicalDest.path && !outFile.path.startsWith(basePath)) {
                                throw SecurityException("Archive entry escapes target dir: $rawName")
                            }
                            if (entry.isDirectory) {
                                outFile.mkdirs()
                            } else {
                                outFile.parentFile?.mkdirs()
                                FileOutputStream(outFile).use { out ->
                                    while (true) {
                                        checkActive()
                                        val n = tarIn.read(buf)
                                        if (n < 0) break
                                        if (n > 0) out.write(buf, 0, n)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
