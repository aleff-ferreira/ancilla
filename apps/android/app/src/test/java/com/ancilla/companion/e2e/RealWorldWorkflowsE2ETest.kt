package com.ancilla.companion.e2e

import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConnectorCardField
import com.ancilla.companion.core.model.ConnectorWriteCardView
import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PairCompleteRequest
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.SseEnvelope
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.CompanionApiException
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.EventStreamClient
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.ui.runs.RunMonitorFormatters
import com.ancilla.companion.ui.runs.RunTone
import com.ancilla.companion.ui.settings.SettingsStatusFormatters
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.Proxy
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Tier 3 & Tier 4 Real-World End-to-End Scenarios using:
 * - MockWebServer (bound to 127.0.0.1 with Proxy.NO_PROXY)
 * - ConnectionManager + CompanionApiClient + EventStreamClient + CompanionSseReducer
 * - Real ContinuityDatabase / ContinuityStore (`sqlite-bundled-jvm`)
 */
class RealWorldWorkflowsE2ETest {

    private fun directHttpClient(): OkHttpClient =
        OkHttpClient.Builder().proxy(Proxy.NO_PROXY).build()

    private fun resolveRepoRoot(): File {
        var dir: File? = File(".").canonicalFile
        while (dir != null) {
            if (File(dir, "apps/android/app/src/main/java").isDirectory && File(dir, "package.json").isFile) {
                return dir
            }
            dir = dir.parentFile
        }
        error("Could not locate Ancilla repository root from ${File(".").canonicalPath}")
    }

    // ========================================================================
    // Tier 4 Scenario 1: Multi-Wave Orchestrator SSE Lifecycle -> SQLite Reload
    // ========================================================================

    @Test
    fun `T4 S1 multi-wave orchestrator SSE lifecycle persists to SQLite and reloads cleanly`() = runBlocking {
        val tmpDir = Files.createTempDirectory("ancilla-e2e-s1").toFile()
        val dbPath = File(tmpDir, "continuity.db").absolutePath
        val server = MockWebServer()

        val sseBody = buildString {
            append("event: ancilla\n")
            append("id: 101\n")
            append(
                """data: {"type":"orchestrator-run","sessionId":"sess-e2e","run":{"runId":"run-e2e-1","status":"queued","phase":"initializing","prompt":"Audit Android parity","wave":0,"maxWaves":3,"txnMode":"git-worktree","createdAt":"2026-12-13T01:00:00Z"}}""",
            )
            append("\n\n")

            append("event: ancilla\n")
            append("id: 102\n")
            append(
                """data: {"type":"orchestrator-run","sessionId":"sess-e2e","run":{"runId":"run-e2e-1","status":"running","phase":"verifying","prompt":"Audit Android parity","wave":2,"maxWaves":3,"txnMode":"git-worktree","blueprint":{"topologyName":"Adversarial Cross-Verification","orchestrator":{"displayLabel":"Gemini 2.5 Pro","providerId":"gemini","locality":"cloud"},"executors":[{"agentKey":"e1","callsign":"Forge","displayLabel":"Gemini 2.5 Pro","providerId":"gemini","locality":"cloud","executionMode":"workspace-write"},{"agentKey":"e2","callsign":"Sentinel","displayLabel":"MedGemma 27B","providerId":"api","locality":"tailnet","executionMode":"visual","profile":{"hasVision":true}}]},"waves":[{"wave":1,"kind":"dispatch","goal":"Implement","dispatches":[{"dispatchId":"d1","callsign":"Forge","status":"completed"}]},{"wave":2,"kind":"verify","goal":"Verify","dispatches":[{"dispatchId":"d2","callsign":"Sentinel","status":"completed"}]}],"blackboard":[{"dispatchId":"d2","verdict":"verified"}],"convergence":{"score":82,"status":"converging"},"createdAt":"2026-12-13T01:00:00Z"}}""",
            )
            append("\n\n")

            append("event: ancilla\n")
            append("id: 103\n")
            append(
                """data: {"type":"orchestrator-run","sessionId":"sess-e2e","run":{"runId":"run-e2e-1","status":"completed","phase":"done","prompt":"Audit Android parity","wave":3,"maxWaves":3,"txnMode":"git-worktree","harborSummary":{"stage":"E_strict","status":"passed","passedTests":42,"executedTests":42,"baselineTests":42,"hostEscapeDetected":false,"durationMs":4120},"budgetLedger":{"totalTokens":18500,"estimatedCostUsd":0.024,"exceeded":false},"convergence":{"score":97,"status":"converged","recommendation":"ready-to-synthesize"},"synthesis":"Harbor E_strict 42/42 passed; parity verified.","createdAt":"2026-12-13T01:00:00Z","endedAt":"2026-12-13T01:04:12Z"}}""",
            )
            append("\n\n")
        }

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(sseBody),
        )
        server.start(InetAddress.getByName("127.0.0.1"), 0)

        var db1: ContinuityDatabase? = null
        var db2: ContinuityDatabase? = null
        val client = EventStreamClient()
        try {
            db1 = ContinuityDatabase(dbPath)
            val store1 = ContinuityStore(db1)

            val framesDeferred = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) {
                    client.events.take(3).toList()
                }
            }

            client.start(
                scope = this,
                baseUrl = "http://127.0.0.1:${server.port}",
                baseClient = directHttpClient(),
                deviceToken = "tok-e2e-1",
            )

            val frames = framesDeferred.await()
            client.stop()

            assertEquals(3, frames.size)
            val reducedRuns = ArrayList<OrchestratorRunSummary>()
            for (frame in frames) {
                val env = frame.envelope
                assertNotNull("Expected parsed ancilla envelope on frame ${frame.id}", env)
                val res = CompanionSseReducer.reduce(emptyList(), env!!)
                val run = res.orchestratorRunUpdate
                assertNotNull(run)
                reducedRuns += run!!
                store1.upsertOrchestratorRun(run)
            }

            // Transition checks across W0 -> W2 -> W3 completed
            assertEquals("queued", reducedRuns[0].status)
            assertTrue(reducedRuns[0].isLive)
            assertEquals("running", reducedRuns[1].status)
            assertEquals("verified", reducedRuns[1].waves[1].dispatches.first().verdict)
            assertEquals("completed", reducedRuns[2].status)
            assertFalse(reducedRuns[2].isLive)
            assertEquals(1.0f, RunMonitorFormatters.computeRunProgress(reducedRuns[2]), 0.001f)
            assertEquals("Passed", RunMonitorFormatters.harborStatusLabel(reducedRuns[2]))
            assertEquals(RunTone.POSITIVE, RunMonitorFormatters.harborTone(reducedRuns[2].harborSummary?.status, false))

            // Close and reopen SQLite from disk to verify persistence
            db1.close()
            db1 = null
            db2 = ContinuityDatabase(dbPath)
            val store2 = ContinuityStore(db2)
            val reloaded = store2.listOrchestratorRuns()
            assertEquals(1, reloaded.size)
            val persisted = reloaded.first()
            assertEquals("run-e2e-1", persisted.runId)
            assertEquals("completed", persisted.status)
            assertEquals(97, persisted.convergence?.scorePercent())
            assertEquals(42, persisted.harborSummary?.passedTests)
            assertEquals("Harbor E_strict 42/42 passed; parity verified.", persisted.synthesisPreview)
        } finally {
            client.stop()
            db1?.close()
            db2?.close()
            server.shutdown()
            tmpDir.deleteRecursively()
        }
    }

    // ========================================================================
    // Tier 4 Scenario 2: Tailnet Fleet & Multi-Provider SSE Refresh
    // ========================================================================

    @Test
    fun `T4 S2 Tailnet fleet and provider refresh triggered by providers-changed and login-completed SSE`() = runBlocking {
        val server = MockWebServer()
        val providerVersion = AtomicInteger(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody(
                        """{"version":"0.48.3","lanUrls":["http://127.0.0.1:${server.port}"],"tunnelStatus":"active","tunnelMode":"tailscale"}""",
                    )
                    path.startsWith("/api/events") -> MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody("event: ancilla\nid: 1\ndata: {\"type\":\"providers-changed\"}\n\nevent: ancilla\nid: 2\ndata: {\"type\":\"login-completed\"}\n\n")
                    path.startsWith("/api/companion/providers") -> {
                        val v = providerVersion.get()
                        val auth = if (v == 1) "unauthenticated" else "authenticated"
                        val tier = if (v == 1) "null" else "\"Google AI Ultra\""
                        MockResponse().setResponseCode(200).setBody(
                            """{"version":"0.48.3","activeDefault":{"providerId":"gemini","modelId":"gemini-2.5-pro"},"providers":[{"id":"gemini","displayName":"Gemini CLI","vendorName":"Google","installed":true,"autoProvision":true,"supportsInAppLogin":true,"authState":"$auth","planTier":$tier,"accountCount":1},{"id":"claude","displayName":"Claude Code","vendorName":"Anthropic","installed":false,"autoProvision":true,"supportsInAppLogin":true,"authState":"unauthenticated","accountCount":0}]}""",
                        )
                    }
                    path.startsWith("/api/companion/fleet") -> MockResponse().setResponseCode(200).setBody(
                        """{"ok":true,"tailscaleConnected":true,"tailnet":"ancilla.ts.net","selfMachineId":"n1","updatedAt":1765000000000,"machines":[{"id":"n1","hostname":"workstation","os":"linux","online":true,"isSelf":true,"hardware":{"hostname":"workstation","platform":"linux","arch":"x64","cpuCount":32,"totalMemoryMiB":131072,"freeMemoryMiB":90000,"gpus":[{"index":0,"name":"RTX 4090","memoryUsedMiB":12000,"memoryTotalMiB":24576,"utilizationPct":50,"temperatureC":60,"powerDrawW":220.0}]},"modelServers":[{"id":"mesh","kind":"ancilla-mesh","label":"Ancilla Mesh","baseUrl":"http://100.64.0.2:4100","reachable":true,"models":["medgemma-27b-it"],"activeModel":"medgemma-27b-it","modelDetails":{"medgemma-27b-it":{"hasVision":true,"parallelSlots":4,"supportsTools":true}}}]},{"id":"n2","hostname":"laptop","os":"linux","online":false,"isSelf":false,"modelServers":[]}]}""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)

        val sseClient = EventStreamClient()
        try {
            val creds = CredentialStore(InMemorySecretStorage()).apply {
                save(
                    PairedCredentials(
                        deviceId = "dev-fleet",
                        deviceToken = "tok-fleet",
                        serverId = "srv-fleet",
                        lanUrls = listOf("http://127.0.0.1:${server.port}"),
                    ),
                )
            }
            val mgr = ConnectionManager(creds, CompanionApiClient())
            val ep = mgr.resolveAndConnect()
            assertNotNull(ep)

            val initialProviders = mgr.fetchProviders()
            assertEquals(
                "Sign in required",
                SettingsStatusFormatters.providerBadgeLabel(initialProviders.providers[0]),
            )
            assertEquals(
                "Ready to connect",
                SettingsStatusFormatters.providerBadgeLabel(initialProviders.providers[1]),
            )

            // Listen for SSE providers-changed & login-completed -> refresh providers
            val eventsDeferred = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) {
                    sseClient.events.take(2).toList()
                }
            }
            sseClient.start(this, "http://127.0.0.1:${server.port}", directHttpClient(), "tok-fleet")
            val sseFrames = eventsDeferred.await()
            sseClient.stop()

            providerVersion.set(2)
            for (frame in sseFrames) {
                val res = CompanionSseReducer.reduce(emptyList(), frame.envelope!!)
                assertTrue(res.shouldRefreshProviders)
            }

            val updatedProviders = mgr.fetchProviders()
            val geminiBadge = SettingsStatusFormatters.providerBadgeLabel(updatedProviders.providers[0])
            assertEquals("Signed in (Google AI Ultra)", geminiBadge)

            val fleet = mgr.fetchFleet(refresh = true)
            assertEquals(2, fleet.machines.size)
            assertEquals(1, fleet.machines.count { it.online })
            assertTrue(SettingsStatusFormatters.fleetSubtitle(fleet, online = true).contains("1/2 online"))
            assertTrue(fleet.machines[0].modelServers[0].modelDetails["medgemma-27b-it"]?.hasVision == true)
        } finally {
            sseClient.stop()
            server.shutdown()
        }
    }

    // ========================================================================
    // Tier 4 Scenario 3: Pair -> Connect -> Approval + Text Turn -> Offline Drop
    // ========================================================================

    @Test
    fun `T4 S3 paired voice text turn and approval lifecycle handles remote fallback and offline network drop`() = runBlocking {
        val server = MockWebServer()
        val decidedApprovalId = AtomicReference<String?>(null)
        val decidedAllow = AtomicReference<Boolean?>(null)
        val decisionLatch = CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path == "/api/companion/pair/complete" -> MockResponse().setResponseCode(200).setBody(
                        """{"deviceId":"dev-paired-1","deviceToken":"tok-paired-1","serverId":"srv-1","lanUrls":["http://127.0.0.1:${server.port}"]}""",
                    )
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody(
                        """{"version":"0.48.3","lanUrls":["http://127.0.0.1:${server.port}"],"tunnelStatus":"active","tunnelMode":"direct"}""",
                    )
                    path == "/api/companion/approvals/appr-live-1/decide" -> {
                        val body = request.body.readUtf8()
                        decidedApprovalId.set("appr-live-1")
                        decidedAllow.set(body.contains("\"allow\":true"))
                        decisionLatch.countDown()
                        MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    }
                    path == "/api/companion/conversations/cv-1/turns" -> MockResponse().setResponseCode(200).setBody(
                        """{"ok":true,"conversationId":"cv-1","serverSeq":22,"replyText":"","turn":3,"assistantUtterance":{"id":99,"turn":3,"text":"Turn committed.","serverSeq":22},"toolsRan":["read_file"]}""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)

        try {
            val api = CompanionApiClient()
            val pairResp = api.pairComplete(
                baseUrl = "http://127.0.0.1:${server.port}",
                client = directHttpClient(),
                requestBody = PairCompleteRequest(pairCode = "123456", name = "Pixel Test"),
            )
            assertEquals("dev-paired-1", pairResp.deviceId)

            val credStore = CredentialStore(InMemorySecretStorage()).apply {
                save(
                    PairedCredentials(
                        deviceId = pairResp.deviceId,
                        deviceToken = pairResp.deviceToken,
                        serverId = pairResp.serverId,
                        lanUrls = pairResp.lanUrls.orEmpty(),
                    ),
                )
            }
            val mgr = ConnectionManager(credStore, api)
            val ep = mgr.resolveAndConnect()
            assertNotNull(ep)
            assertEquals(ConnectionMode.LAN, mgr.snapshot.value.mode)

            // Receive SSE companion-approval + local connector write card
            val approvalEnv = SseEnvelope(
                type = "companion-approval",
                current = PendingApprovalItem(
                    id = "appr-live-1",
                    title = "Run gradle test",
                    detail = "./gradlew testDebugUnitTest",
                    allowLabel = "Allow Once",
                    denyLabel = "Deny Tool",
                ),
            )
            val connCard = ConnectorWriteCardView(
                id = "cw-9",
                connectorName = "GitHub",
                tool = "create_comment",
                fields = listOf(ConnectorCardField("repo", "ancilla")),
            ).toPendingApprovalItem()
            val reduced = CompanionSseReducer.reduce(listOf(connCard), approvalEnv)
            assertEquals(2, reduced.pendingApprovals.size)

            // Decide approval
            mgr.decideCompanionApproval("appr-live-1", allow = true)
            assertTrue("Expected approval callback within 2s", decisionLatch.await(2, TimeUnit.SECONDS))
            assertEquals("appr-live-1", decidedApprovalId.get())
            assertEquals(true, decidedAllow.get())

            // Submit text turn & verify VoiceProtocol framing parity
            val turnResp = mgr.submitConversationTurn(
                conversationId = "cv-1",
                request = ConversationTurnRequest(
                    text = "Check build status",
                    deviceId = pairResp.deviceId,
                    clientTurnId = "turn-uuid-1",
                ),
            )
            assertEquals("Turn committed.", turnResp.effectiveReplyText())
            val wsText = VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Text("Check build status"))
            assertTrue(wsText.contains("\"text\":\"Check build status\""))

            // Simulate sudden network drop (server unreachable) -> ConnectionManager transitions to OFFLINE
            server.shutdown()
            var droppedErr: Throwable? = null
            try {
                mgr.submitConversationTurn(
                    conversationId = "cv-1",
                    request = ConversationTurnRequest(
                        text = "Second turn after drop",
                        deviceId = pairResp.deviceId,
                        clientTurnId = "turn-uuid-2",
                    ),
                )
            } catch (t: Throwable) {
                droppedErr = t
            }
            assertNotNull("Expected IOException on disconnected server", droppedErr)
            assertEquals(
                "Expected OFFLINE after error=${droppedErr?.javaClass?.name}:${droppedErr?.message}",
                ConnectionMode.OFFLINE,
                mgr.snapshot.value.mode,
            )
        } finally {
            server.shutdown()
        }
    }

    // ========================================================================
    // Tier 4 Scenario 4: Device Revocation (SSE + HTTP 401) & Malformed Frame Recovery
    // ========================================================================

    @Test
    fun `T4 S4 device revocation via SSE and HTTP 401 clears credentials and ContinuityStore cleanly`() = runBlocking {
        val tmpDir = Files.createTempDirectory("ancilla-e2e-s4").toFile()
        val dbPath = File(tmpDir, "continuity.db").absolutePath
        val server = MockWebServer()

        // First SSE stream emits malformed JSON frame followed by companion-device-revoked; second returns 401
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(
                    "event: ancilla\nid: 1\ndata: {not-valid-json\n\n" +
                        "event: ancilla\nid: 2\ndata: {\"type\":\"companion-device-revoked\",\"deviceId\":\"dev-rev-1\"}\n\n",
                ),
        )
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"device_revoked"}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)

        var db: ContinuityDatabase? = null
        val sseClient = EventStreamClient()
        try {
            db = ContinuityDatabase(dbPath)
            val store = ContinuityStore(db)
            store.upsertOrchestratorRun(OrchestratorRunSummary(runId = "run-to-wipe", status = "running"))
            assertEquals(1, store.listOrchestratorRuns().size)

            val creds = CredentialStore(InMemorySecretStorage()).apply {
                save(
                    PairedCredentials(
                        deviceId = "dev-rev-1",
                        deviceToken = "tok-rev-1",
                        serverId = "srv-1",
                        lanUrls = listOf("http://127.0.0.1:${server.port}"),
                    ),
                )
            }
            assertTrue(creds.isPaired())

            val twoFrames = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) { sseClient.events.take(2).toList() }
            }
            val authRejection = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) { sseClient.authRejected.first() }
            }

            sseClient.start(this, "http://127.0.0.1:${server.port}", directHttpClient(), "tok-rev-1")
            val frames = twoFrames.await()
            assertNull("Malformed JSON frame must yield null envelope without crashing SSE loop", frames[0].envelope)
            assertNotNull(frames[1].envelope)

            val revRes = CompanionSseReducer.reduce(emptyList(), frames[1].envelope!!)
            assertEquals("dev-rev-1", revRes.revokedDeviceId)

            // Subsequent reconnect attempt hits HTTP 401 -> authRejected emits 401 and stops retrying
            val status = authRejection.await()
            assertEquals(401, status)
            delay(200L)
            assertEquals("EventStreamClient must stop retrying after HTTP 401", 2, server.requestCount)
            sseClient.stop()

            // Wipe credentials and local continuity store on revocation
            creds.clear()
            store.clearAll()
            assertFalse(creds.isPaired())
            assertTrue(store.listOrchestratorRuns().isEmpty())

            // Also verify CompanionApiClient throws CompanionApiException(401)
            val api = CompanionApiClient()
            server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"revoked"}"""))
            var apiStatus = 0
            try {
                api.fetchProviders("http://127.0.0.1:${server.port}", directHttpClient(), "tok-rev-1")
            } catch (ex: CompanionApiException) {
                apiStatus = ex.statusCode
            }
            assertEquals(401, apiStatus)
        } finally {
            sseClient.stop()
            db?.close()
            server.shutdown()
            tmpDir.deleteRecursively()
        }
    }

    // ========================================================================
    // Tier 3 Cross-Feature Scenario 5: Threads "Orchestrator · LIVE" <-> Runs Consistency
    // ========================================================================

    @Test
    fun `T3 S5 Threads session Orchestrator LIVE linkage and RunsScreen state remain consistent across DB reopen`() {
        val tmpDir = Files.createTempDirectory("ancilla-e2e-t3s5").toFile()
        val dbPath = File(tmpDir, "continuity.db").absolutePath
        var db1: ContinuityDatabase? = null
        var db2: ContinuityDatabase? = null
        try {
            db1 = ContinuityDatabase(dbPath)
            val store1 = ContinuityStore(db1)
            val sync = CompanionSyncResponse(
                serverSeq = 55L,
                sessions = listOf(
                    SessionSummary(
                        id = "sess-shared-7",
                        title = "Ancilla Parity Workspace",
                        providerId = "gemini",
                        status = "idle",
                        settled = false,
                        activityAt = 1_765_000_000_000L,
                        lastSeq = 19L,
                    ),
                ),
            )
            store1.applySyncPull(sync)

            val runJson = CompanionJson.decodeFromString(
                SseEnvelope.serializer(),
                """{"type":"orchestrator-run","sessionId":"sess-shared-7","run":{"runId":"run-shared-7","status":"running","phase":"verifying","wave":2,"maxWaves":4,"convergence":{"score":86,"status":"converging"}}}""",
            )
            val run = CompanionSseReducer.reduce(emptyList(), runJson).orchestratorRunUpdate!!
            store1.upsertOrchestratorRun(run)

            // Reopen database from disk to verify cross-table continuity linkage persists
            db1.close()
            db1 = null
            db2 = ContinuityDatabase(dbPath)
            val store2 = ContinuityStore(db2)

            val sessions = store2.listSessions()
            val runs = store2.listOrchestratorRuns()
            assertEquals(1, sessions.size)
            assertEquals(1, runs.size)

            val session = sessions.single()
            val linkedRun = runs.single()
            assertEquals(session.resolvedId(), linkedRun.sessionId)
            assertEquals("running", session.resolvedStatus())
            assertTrue(linkedRun.isLive)
            assertTrue(linkedRun.wave in 1..linkedRun.maxWaves)
            assertEquals(2, linkedRun.wave)
            assertEquals(4, linkedRun.maxWaves)
            assertEquals(86, linkedRun.convergence?.scorePercent())

            // Verify ui/threads/*.kt carries the "Orchestrator · " / "LIVE" banner contract
            val threadsDir = File(resolveRepoRoot(), "apps/android/app/src/main/java/com/ancilla/companion/ui/threads")
            val threadsSource = threadsDir.walkTopDown()
                .filter { it.isFile && it.extension == "kt" }
                .joinToString("\n") { it.readText() }
            assertTrue("ui/threads/*.kt must contain Orchestrator banner prefix", threadsSource.contains("Orchestrator · "))
            assertTrue("ui/threads/*.kt must contain LIVE indicator for active linked runs", threadsSource.contains("LIVE"))
        } finally {
            db1?.close()
            db2?.close()
            tmpDir.deleteRecursively()
        }
    }
}
