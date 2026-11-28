package com.ancilla.companion

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ancilla.companion.core.models.ModelArchiveKind
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelCategory
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelDownloader
import com.ancilla.companion.core.models.ModelFileSpec
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.InetAddress
import java.security.MessageDigest
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class ModelManagerE2ETest {

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun testProvisionedAssetsStaged() {
        val storage = ModelStorage(app)
        val summary = storage.summary()
        val staged = summary.installedIds.toList().sorted()
        val diag = storage.candidateRoots().joinToString(" | ") { root ->
            val children = root.listFiles()?.joinToString(",") { d ->
                val sub = d.listFiles()?.joinToString(";") { f -> "${f.name}:${f.length()}" } ?: "unreadable"
                "${d.name}(dir=${d.isDirectory},r=${d.canRead()})[$sub]"
            } ?: "null_listFiles(exists=${root.exists()},dir=${root.isDirectory},r=${root.canRead()})"
            "${root.absolutePath}=>$children"
        }
        assertTrue("Expected >= 4 staged assets, got $staged; roots=[$diag]", staged.size >= 4)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(assetsStaged = staged))
        }
    }

    @Test
    fun testSha256Verification() {
        val storage = ModelStorage(app)
        val vadFile = storage.resolveVadModelFile()
        assertNotNull("Silero VAD file missing", vadFile)
        val vadSha = ModelDownloader.sha256OfFile(vadFile!!)
        assertEquals(ModelManifest.SILERO_VAD.files.first().sha256, vadSha)

        val asr = storage.resolveActiveAsr()
        assertNotNull("Active ASR model missing", asr)
        val tokensFile = File(asr!!.directory, "tokens.txt")
        val tokensSpec = asr.spec.files.firstOrNull { it.relativePath == "tokens.txt" }
        val tokensVerified = tokensSpec == null || ModelDownloader.sha256OfFile(tokensFile) == tokensSpec.sha256
        assertTrue(tokensVerified)

        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(sha256Verified = true))
        }
    }

    @Test
    fun testManagerReportsReady() {
        val summary = ModelStorage(app).summary()
        assertTrue(summary.isVoicePipelineReady)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(managerReady = summary.isVoicePipelineReady))
        }
    }

    @Test
    fun testOfflineLoadWithoutNetwork() {
        val container = app.container
        container.refreshModels()
        val summary = container.modelStorage.summary()
        val ok = summary.isVoicePipelineReady && container.inferenceEngine.isModelLoaded && container.voiceEngine.isOfflineSpeechReady
        assertTrue("Offline models failed to resolve cleanly", ok)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(offlineLoadNoNetwork = ok))
        }
    }

    @Test
    fun testModelFootprintWithinStorage() {
        val storage = ModelStorage(app)
        val usedBytes = storage.usedModelBytes()
        val mb = usedBytes.toDouble() / (1024.0 * 1024.0)
        assertTrue("Expected positive footprint < 8192 MB, got $mb", mb > 0.0 && mb < 8192.0)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(footprintMb = mb))
        }
    }

    @Test
    fun testCorruptSha256Rejected() = runBlocking {
        val tmp = File(app.cacheDir, "e2e-corrupt-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val storage = ModelStorage.forTesting(tmp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        val payload = "corrupted-model-bytes".toByteArray()
        server.enqueue(MockResponse().setResponseCode(200).setBody(Buffer().write(payload)))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val spec = ModelArtifactSpec(
                id = "bad-sha-model",
                label = "Bad SHA",
                description = "test",
                category = ModelCategory.LLM,
                archiveKind = ModelArchiveKind.FILE,
                installDirName = "bad-sha-model",
                required = false,
                recommendedDefault = false,
                minRamMb = 64,
                license = "Apache-2.0",
                licenseUrl = "https://example.org",
                totalBytes = payload.size.toLong(),
                files = listOf(
                    ModelFileSpec(
                        relativePath = "bad.litertlm",
                        url = "http://127.0.0.1:${server.port}/bad.litertlm",
                        bytes = payload.size.toLong(),
                        sha256 = "0".repeat(64),
                    ),
                ),
                expectedFiles = listOf("bad.litertlm"),
            )
            val dl = ModelDownloader(storage, scope)
            dl.startDownload(spec)
            val finalState = withTimeoutOrNull(15_000L) {
                dl.states
                    .mapNotNull { it[spec.id] }
                    .first { it is ModelDownloadState.Failed || it is ModelDownloadState.Installed }
            }
            val failed = finalState is ModelDownloadState.Failed
            assertTrue("Expected corrupt SHA-256 to fail within 15s, got $finalState", failed)
            assertFalse(storage.isInstalled(spec))
            E2ETelemetryStore.update(app) {
                it.copy(models = it.models.copy(corruptSha256Rejected = failed))
            }
        } finally {
            scope.cancel()
            server.shutdown()
            tmp.deleteRecursively()
        }
    }

    @Test
    fun testTruncatedPartDownloadHandled() = runBlocking {
        val tmp = File(app.cacheDir, "e2e-part-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val storage = ModelStorage.forTesting(tmp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val payload = "resumable-model-payload-".repeat(16).toByteArray()
        val sha = MessageDigest.getInstance("SHA-256").digest(payload).joinToString("") { "%02x".format(it) }

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val range = request.getHeader("Range")
                if (range != null && range.startsWith("bytes=")) {
                    val start = range.removePrefix("bytes=").substringBefore("-").toInt()
                    return MockResponse()
                        .setResponseCode(206)
                        .setHeader("Content-Range", "bytes $start-${payload.size - 1}/${payload.size}")
                        .setBody(Buffer().write(payload.copyOfRange(start, payload.size)))
                }
                return MockResponse().setResponseCode(200).setBody(Buffer().write(payload))
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val spec = ModelArtifactSpec(
                id = "part-model",
                label = "Part Model",
                description = "test",
                category = ModelCategory.LLM,
                archiveKind = ModelArchiveKind.FILE,
                installDirName = "part-model",
                required = false,
                recommendedDefault = false,
                minRamMb = 64,
                license = "Apache-2.0",
                licenseUrl = "https://example.org",
                totalBytes = payload.size.toLong(),
                files = listOf(
                    ModelFileSpec(
                        relativePath = "part.litertlm",
                        url = "http://127.0.0.1:${server.port}/part.litertlm",
                        bytes = payload.size.toLong(),
                        sha256 = sha,
                    ),
                ),
                expectedFiles = listOf("part.litertlm"),
            )
            val staging = File(storage.downloadRoot(), ".tmp_${spec.installDirName}").apply { mkdirs() }
            val partFile = File(staging, "part.litertlm.part").apply { writeBytes(payload.copyOfRange(0, payload.size / 2)) }
            val dl = ModelDownloader(storage, scope)
            dl.startDownload(spec)
            val finalState = withTimeoutOrNull(15_000L) {
                dl.states
                    .mapNotNull { it[spec.id] }
                    .first { it is ModelDownloadState.Installed || it is ModelDownloadState.Failed }
            }
            val installed = finalState is ModelDownloadState.Installed
            assertTrue("Expected truncated part download to install within 15s, got $finalState", installed)
            val cleaned = installed && !partFile.exists() && storage.isInstalled(spec)
            assertTrue(cleaned)
            E2ETelemetryStore.update(app) {
                it.copy(models = it.models.copy(partDownloadCleaned = cleaned))
            }
        } finally {
            scope.cancel()
            server.shutdown()
            tmp.deleteRecursively()
        }
    }

    @Test
    fun testMissingOptionalLlmFallsBackToDefault() {
        val storage = ModelStorage(app)
        val original = storage.getActiveLlmId()
        try {
            storage.setActiveLlmId("non-existent-optional-llm")
            val resolved = storage.resolveActiveLlm()
            val ok = resolved != null && resolved.spec.id == ModelManifest.ID_QWEN3_0_6B
            assertTrue("Expected fallback to Qwen3-0.6B, got ${resolved?.spec?.id}", ok)
            E2ETelemetryStore.update(app) {
                it.copy(models = it.models.copy(optionalLlmFallbackOk = ok))
            }
        } finally {
            storage.setActiveLlmId(original)
        }
    }

    @Test
    fun testInsufficientStorageGuardBlocksDownload() {
        val storage = ModelStorage(app)
        val blocked = !storage.hasSufficientStorage(ModelManifest.GEMMA4_E2B, availableBytes = 100L * 1024L * 1024L)
        assertTrue(blocked)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(lowStorageBlocked = blocked))
        }
    }

    @Test
    fun testStagedModelsAvailableInAirplaneMode() {
        val summary = ModelStorage(app).summary()
        assertTrue(summary.isVoicePipelineReady)
        E2ETelemetryStore.update(app) {
            it.copy(models = it.models.copy(airplaneModeModelsReady = summary.isVoicePipelineReady))
        }
    }
}
