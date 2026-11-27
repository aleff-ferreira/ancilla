package com.ancilla.companion

import com.ancilla.companion.core.models.ModelArchiveKind
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelCategory
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelDownloader
import com.ancilla.companion.core.models.ModelFileSpec
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.security.MessageDigest

class ModelStorageAndDownloaderTest {

    @Test
    fun manifestHasUniqueIdsAndValidSha256s() {
        val ids = ModelManifest.ALL.map { it.id }
        assertEquals(ids.size, ids.toSet().size)
        val shaRegex = Regex("^[0-9a-f]{64}$")
        for (spec in ModelManifest.ALL) {
            assertTrue("Missing files for ${spec.id}", spec.files.isNotEmpty())
            assertTrue("Missing expectedFiles for ${spec.id}", spec.expectedFiles.isNotEmpty())
            for (f in spec.files) {
                assertTrue("Invalid SHA-256 on ${f.relativePath}", shaRegex.matches(f.sha256))
                assertTrue(f.bytes > 0L)
            }
        }
        assertTrue(ModelManifest.RECOMMENDED_PACK.any { it.id == ModelManifest.ID_SILERO_VAD })
        assertTrue(ModelManifest.RECOMMENDED_PACK.any { it.id == ModelManifest.ID_ZIPFORMER_EN_2023_06 })
        assertTrue(ModelManifest.RECOMMENDED_PACK.any { it.id == ModelManifest.ID_SUPERTONIC_TTS })
        assertTrue(ModelManifest.RECOMMENDED_PACK.any { it.id == ModelManifest.ID_QWEN3_0_6B })
    }

    @Test
    fun downloaderSupportsHttpRangeResumeAndSha256Verification() = runBlocking {
        val tmpRoot = Files.createTempDirectory("ancilla-model-dl").toFile()
        val internalRoot = File(tmpRoot, "internal")
        val externalRoot = File(tmpRoot, "external")
        val storage = ModelStorage.forTesting(internalRoot, externalRoot)
        val payload = "ancilla-test-weights-0123456789abcdef".repeat(32).toByteArray()
        val sha = sha256Hex(payload)

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val rangeHeader = request.getHeader("Range")
                if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                    val start = rangeHeader.removePrefix("bytes=").substringBefore("-").toInt()
                    val tail = payload.copyOfRange(start, payload.size)
                    return MockResponse()
                        .setResponseCode(206)
                        .setHeader("Content-Range", "bytes $start-${payload.size - 1}/${payload.size}")
                        .setBody(Buffer().write(tail))
                }
                return MockResponse().setResponseCode(200).setBody(Buffer().write(payload))
            }
        }
        server.start()

        val dlScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val spec = ModelArtifactSpec(
                id = "test-model",
                label = "Test Model",
                description = "test",
                category = ModelCategory.LLM,
                archiveKind = ModelArchiveKind.FILE,
                installDirName = "test-model",
                required = true,
                recommendedDefault = true,
                minRamMb = 128,
                license = "Apache-2.0",
                licenseUrl = "https://example.org",
                totalBytes = payload.size.toLong(),
                files = listOf(
                    ModelFileSpec(
                        relativePath = "model.litertlm",
                        url = server.url("/model.litertlm").toString(),
                        bytes = payload.size.toLong(),
                        sha256 = sha,
                    ),
                ),
                expectedFiles = listOf("model.litertlm"),
            )

            // Seed half-downloaded .part file in staging directory to verify Range resume.
            val stagingDir = File(storage.downloadRoot(), ".tmp_${spec.installDirName}").apply { mkdirs() }
            File(stagingDir, "model.litertlm.part").writeBytes(payload.copyOfRange(0, payload.size / 2))

            val downloader = ModelDownloader(storage, dlScope)
            downloader.startDownload(spec)

            var finalState: ModelDownloadState? = null
            repeat(50) {
                val st = downloader.states.value[spec.id]
                if (st is ModelDownloadState.Installed || st is ModelDownloadState.Failed) {
                    finalState = st
                    return@repeat
                }
                delay(40L)
            }
            assertTrue("Expected Installed, got $finalState", finalState is ModelDownloadState.Installed)
            assertTrue(storage.isInstalled(spec))
            assertNotNull(storage.resolveInstalled(spec))
            assertTrue(server.takeRequest().getHeader("Range")!!.startsWith("bytes="))

            assertTrue(storage.deleteModel(spec))
            assertFalse(storage.isInstalled(spec))
        } finally {
            dlScope.cancel()
            server.shutdown()
            tmpRoot.deleteRecursively()
        }
    }

    @Test
    fun extractTarBz2RejectsPathTraversalAndExtractsInnerPrefix() {
        val tmpRoot = Files.createTempDirectory("ancilla-tar-test").toFile()
        try {
            val safeArchive = File(tmpRoot, "safe.tar.bz2")
            TarArchiveOutputStream(BZip2CompressorOutputStream(FileOutputStream(safeArchive))).use { tar ->
                val data = "voice-data".toByteArray()
                val entry = TarArchiveEntry("pkg-root/voice.bin").apply { size = data.size.toLong() }
                tar.putArchiveEntry(entry)
                tar.write(data)
                tar.closeArchiveEntry()
            }
            val dest = File(tmpRoot, "out").apply { mkdirs() }
            ModelDownloader.extractTarBz2Safely(safeArchive, dest, stripRootPrefix = "pkg-root")
            assertEquals("voice-data", File(dest, "voice.bin").readText())

            val evilArchive = File(tmpRoot, "evil.tar.bz2")
            TarArchiveOutputStream(BZip2CompressorOutputStream(FileOutputStream(evilArchive))).use { tar ->
                val data = "bad".toByteArray()
                val entry = TarArchiveEntry("../escape.txt").apply { size = data.size.toLong() }
                tar.putArchiveEntry(entry)
                tar.write(data)
                tar.closeArchiveEntry()
            }
            val evilDest = File(tmpRoot, "evil-out").apply { mkdirs() }
            var threw = false
            try {
                ModelDownloader.extractTarBz2Safely(evilArchive, evilDest)
            } catch (_: SecurityException) {
                threw = true
            }
            assertTrue("Path traversal must be rejected", threw)
        } finally {
            tmpRoot.deleteRecursively()
        }
    }

    @Test
    fun refreshStatesAndDeleteModelAreSerializedWithoutGhostInstalledState() = runBlocking {
        val tmpRoot = Files.createTempDirectory("ancilla-model-race").toFile()
        val internalRoot = File(tmpRoot, "internal")
        val externalRoot = File(tmpRoot, "external")
        val storage = ModelStorage.forTesting(internalRoot, externalRoot)
        val spec = ModelManifest.SILERO_VAD
        val dlScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        try {
            val downloader = ModelDownloader(storage, dlScope)
            repeat(25) {
                val targetDir = File(storage.downloadRoot(), spec.installDirName).apply { mkdirs() }
                for (f in spec.expectedFiles) {
                    File(targetDir, f).writeBytes(ByteArray(32) { 1 })
                }
                File(targetDir, ModelStorage.COMPLETE_MARKER).writeText("ok\n")
                downloader.refreshStates()
                assertEquals(ModelDownloadState.Installed, downloader.states.value[spec.id])

                val t1 = dlScope.launch { downloader.refreshStates() }
                val t2 = dlScope.launch { downloader.deleteModel(spec) }
                t1.join()
                t2.join()

                if (!storage.isInstalled(spec)) {
                    assertFalse(
                        "Deleted model must not remain Marked Installed after concurrent refreshStates",
                        downloader.states.value[spec.id] is ModelDownloadState.Installed,
                    )
                }
            }
        } finally {
            dlScope.cancel()
            tmpRoot.deleteRecursively()
        }
    }

    @Test
    fun extractTarBz2AbortsPromptlyWhenCancellationCheckTrips() {
        val tmpRoot = Files.createTempDirectory("ancilla-tar-cancel").toFile()
        try {
            val archive = File(tmpRoot, "multi.tar.bz2")
            TarArchiveOutputStream(BZip2CompressorOutputStream(FileOutputStream(archive))).use { tar ->
                for (idx in 1..3) {
                    val data = "entry-$idx-payload".toByteArray()
                    val entry = TarArchiveEntry("pkg/file-$idx.bin").apply { size = data.size.toLong() }
                    tar.putArchiveEntry(entry)
                    tar.write(data)
                    tar.closeArchiveEntry()
                }
            }
            val dest = File(tmpRoot, "out").apply { mkdirs() }
            var checks = 0
            var cancelled = false
            try {
                ModelDownloader.extractTarBz2Safely(
                    archiveFile = archive,
                    destDir = dest,
                    stripRootPrefix = "pkg",
                    checkActive = {
                        checks += 1
                        if (checks >= 2) throw CancellationException("User cancelled")
                    },
                )
            } catch (_: CancellationException) {
                cancelled = true
            }
            assertTrue("Expected CancellationException during extraction", cancelled)
            assertFalse("Later entries must not be extracted after cancellation", File(dest, "file-3.bin").exists())
        } finally {
            tmpRoot.deleteRecursively()
        }
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
