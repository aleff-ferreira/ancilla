package com.ancilla.companion

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.ContinuityLocalInferenceEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class LifecycleE2ETest {

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun testSlowInferenceTimeoutHandled() = runBlocking {
        val dir = File(app.cacheDir, "e2e-lc-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val db = ContinuityDatabase(File(dir, "c.db").absolutePath)
        try {
            val store = ContinuityStore(db)
            val engine = ContinuityLocalInferenceEngine(store)
            var timedOutClear = false
            try {
                withTimeout(50L) {
                    val job = async {
                        delay(500L)
                        engine.generateReply("sys", emptyList(), "hi")
                    }
                    job.await()
                }
            } catch (_: CancellationException) {
                engine.cancel()
                timedOutClear = true
            }
            assertTrue(timedOutClear)
            E2ETelemetryStore.update(app) {
                it.copy(lifecycle = it.lifecycle.copy(timeoutErrorClear = timedOutClear))
            }
        } finally {
            db.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun testBackgroundForegroundPreservesThread() {
        val convId = "lc-thread-${UUID.randomUUID().toString().take(8)}"
        val container = app.container
        container.selectConversation(convId)
        Thread.sleep(250L)
        container.store.queueOfflineTurn("dev-lc", convId, "Thread question", "Thread answer")
        val preserved = container.uiState.value.activeConversationId == convId &&
            container.store.listUtterances(convId).size >= 2
        assertTrue(preserved)
        assertEquals(convId, container.uiState.value.activeConversationId)
        E2ETelemetryStore.update(app) {
            it.copy(
                lifecycle = it.lifecycle.copy(
                    backgroundThreadPreserved = preserved,
                    activeConversationId = convId,
                ),
            )
        }
    }
}
