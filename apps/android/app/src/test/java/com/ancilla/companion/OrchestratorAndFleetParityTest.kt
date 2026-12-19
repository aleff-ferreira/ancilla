package com.ancilla.companion

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.model.CompanionActiveDefaultProvider
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.FleetHardwareSummaryView
import com.ancilla.companion.core.model.FleetMachineView
import com.ancilla.companion.core.model.FleetModelServerView
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorHarborSummary
import com.ancilla.companion.core.model.OrchestratorLeadSummary
import com.ancilla.companion.core.model.OrchestratorRunNormalizer
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.SseEnvelope
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.EventStreamClient
import com.ancilla.companion.core.network.NetworkTransitionTracker
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.ui.runs.RunMonitorFormatters
import com.ancilla.companion.ui.runs.RunTone
import com.ancilla.companion.ui.settings.SettingsBadgeTone
import com.ancilla.companion.ui.settings.SettingsStatusFormatters
import com.ancilla.companion.ui.theme.AncillaDarkColors
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import java.net.Proxy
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
import java.nio.file.Files

class OrchestratorAndFleetParityTest {

    @Test
    fun normalizesDesktopOrchestratorSseRunAndJoinsRealDaemonVerdicts() {
        val rawSse = """
            {
              "type": "orchestrator-run",
              "sessionId": "sess-alpha",
              "run": {
                "runId": "run-calmv-1",
                "sessionTitle": "Ancilla Companion Parity",
                "status": "running",
                "phase": "verifying",
                "prompt": "Verify Harbor E_strict tests and harden companion sync",
                "wave": 2,
                "maxWaves": 4,
                "txnMode": "git-worktree",
                "createdAt": "2026-12-12T19:00:00Z",
                "blueprint": {
                  "topologyName": "Adversarial Cross-Verification",
                  "orchestrator": { "displayLabel": "Gemini 2.5 Pro", "providerId": "gemini", "locality": "cloud" },
                  "executors": [
                    {
                      "agentKey": "exec-write",
                      "callsign": "Forge",
                      "displayLabel": "Gemini 2.5 Pro",
                      "providerId": "gemini",
                      "locality": "cloud",
                      "executionMode": "workspace-write"
                    },
                    {
                      "agentKey": "exec-vis",
                      "callsign": "Sentinel",
                      "displayLabel": "MedGemma 27B",
                      "providerId": "api",
                      "locality": "tailnet",
                      "executionMode": "visual",
                      "profile": { "hasVision": true }
                    }
                  ]
                },
                "waves": [
                  {
                    "wave": 2,
                    "kind": "verify",
                    "goal": "Independent verification",
                    "dispatches": [
                      {
                        "dispatchId": "disp-2a",
                        "callsign": "Sentinel",
                        "displayLabel": "MedGemma 27B",
                        "mode": "visual",
                        "status": "completed",
                        "activity": "Checked Android layout and Harbor output",
                        "toolCalls": 4
                      }
                    ]
                  }
                ],
                "blackboard": [
                  { "dispatchId": "disp-2a", "verdict": "verified" }
                ],
                "synergiesTriggered": ["Adversarial Cross-Verification", "Hybrid Cloud-Local"],
                "convergence": {
                  "score": 89,
                  "status": "converging",
                  "recommendation": "ready-to-synthesize",
                  "verificationCoverage": 0.95,
                  "agreementScore": 0.9,
                  "diversityScore": 0.8,
                  "missionCoverage": 0.92,
                  "unresolvedContradictions": 0,
                  "openUncertainties": 1
                },
                "resilience": {
                  "stateEpoch": 3,
                  "activeRegime": "coordinated-team",
                  "validUnderLatestState": true,
                  "recoveryDecisions": [{ "id": "r1" }, { "id": "r2" }]
                },
                "harborSummary": {
                  "stage": "E_strict",
                  "status": "passed",
                  "passedTests": 18,
                  "executedTests": 18,
                  "baselineTests": 18,
                  "hostEscapeDetected": false,
                  "durationMs": 3200
                },
                "budgetLedger": {
                  "totalTokens": 9800,
                  "estimatedCostUsd": 0.012,
                  "exceeded": false
                },
                "synthesis": "All checks passed cleanly."
              }
            }
        """.trimIndent()

        val env = CompanionJson.decodeFromString(SseEnvelope.serializer(), rawSse)
        val existingApproval = PendingApprovalItem(id = "appr-keep", title = "Keep me")
        val reduced = CompanionSseReducer.reduce(listOf(existingApproval), env)

        assertFalse(reduced.shouldSync)
        assertFalse(reduced.shouldRefreshProviders)
        assertEquals(1, reduced.pendingApprovals.size)
        val run = reduced.orchestratorRunUpdate
        assertNotNull(run)
        assertEquals("run-calmv-1", run!!.runId)
        assertEquals("sess-alpha", run.sessionId)
        assertEquals("Ancilla Companion Parity", run.sessionTitle)
        assertTrue(run.isLive)
        assertTrue(run.isIsolatedTxn)
        assertEquals("Worktree Txn", run.txnBadgeLabel())
        assertEquals("Adversarial Cross-Verification", run.topologyName)
        assertEquals("Gemini 2.5 Pro", run.lead.displayLabel)
        assertEquals(2, run.executors.size)
        assertTrue(run.executors[1].hasVision)
        assertEquals("tailnet", run.executors[1].locality)
        assertTrue(RunMonitorFormatters.isNonCloudLocality(run.executors[1].locality))
        assertEquals("visual", run.executors[1].mode)
        assertEquals("verified", run.waves.first().dispatches.first().verdict)
        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.verdictTone("verified"))
        assertEquals(89, run.convergence?.scorePercent())
        assertEquals(2, run.resilience?.recoveryCount)
        assertEquals(3, run.resilience?.stateEpoch)
        assertEquals(18, run.harborSummary?.passedTests)
        assertEquals(9800L, run.budgetLedger?.totalTokens)
        assertEquals("All checks passed cleanly.", run.synthesisPreview)
    }

    @Test
    fun runMonitorAndSettingsFormattersMatchRealDaemonAndServerEnums() {
        // Real daemon 0..100 convergence scores must NEVER be multiplied by 100 again
        assertEquals(86, OrchestratorConvergenceSummary(score = 86.0).scorePercent())
        assertEquals(0, OrchestratorConvergenceSummary(score = 0.0).scorePercent())
        assertEquals(1, OrchestratorConvergenceSummary(score = 1.0).scorePercent())
        assertEquals(100, OrchestratorConvergenceSummary(score = 100.0).scorePercent())
        assertEquals(100, OrchestratorConvergenceSummary(score = 140.0).scorePercent())
        assertEquals(0, OrchestratorConvergenceSummary(score = Double.NaN).scorePercent())
        // Legacy fractional values still scale cleanly
        assertEquals(86, OrchestratorConvergenceSummary(score = 0.86).scorePercent())

        // Real WorkspaceTxnMode values
        assertEquals("Worktree Txn", OrchestratorRunSummary(runId = "r1", txnMode = "git-worktree").txnBadgeLabel())
        assertTrue(OrchestratorRunSummary(runId = "r1", txnMode = "git-worktree").isIsolatedTxn)
        assertEquals("Shadow Txn", OrchestratorRunSummary(runId = "r2", txnMode = "nongit-shadow").txnBadgeLabel())
        assertTrue(OrchestratorRunSummary(runId = "r2", txnMode = "nongit-shadow").isIsolatedTxn)
        assertEquals("In-Place", OrchestratorRunSummary(runId = "r3", txnMode = "degraded-in-place").txnBadgeLabel())
        assertFalse(OrchestratorRunSummary(runId = "r3", txnMode = "degraded-in-place").isIsolatedTxn)

        // Real VerificationVerdict values
        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.verdictTone("verified"))
        assertEquals(RunTone.WARNING, RunMonitorFormatters.verdictTone("issues-found"))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.verdictTone("contradicted"))

        // Real ModelLocality values
        assertTrue(RunMonitorFormatters.isNonCloudLocality("local"))
        assertTrue(RunMonitorFormatters.isNonCloudLocality("tailnet"))
        assertFalse(RunMonitorFormatters.isNonCloudLocality("cloud"))

        // Real HarborStatus values
        assertEquals(
            "Tampered",
            RunMonitorFormatters.harborStatusLabel(
                OrchestratorRunSummary(runId = "r4", harborSummary = OrchestratorHarborSummary(status = "tampered")),
            ),
        )
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("tampered", hostEscapeDetected = false))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("error", hostEscapeDetected = false))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("passed", hostEscapeDetected = true))
        assertEquals(
            "Armed",
            RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r5", txnMode = "git-worktree")),
        )

        // Real provider authState badge labels (M4 zero-friction parity)
        assertEquals(
            "Signed in",
            SettingsStatusFormatters.providerBadgeLabel(CompanionProviderSummary(id = "gemini", installed = true, authState = "authenticated")),
        )
        assertEquals(
            "Signed in (Google AI Ultra)",
            SettingsStatusFormatters.providerBadgeLabel(
                CompanionProviderSummary(id = "gemini", installed = true, authState = "authenticated", planTier = "Google AI Ultra"),
            ),
        )
        assertEquals(
            "Ready",
            SettingsStatusFormatters.providerBadgeLabel(CompanionProviderSummary(id = "api", installed = true, authState = "ready")),
        )
        assertEquals(
            "Sign in required",
            SettingsStatusFormatters.providerBadgeLabel(CompanionProviderSummary(id = "api", installed = true, authState = "missing-key")),
        )
        assertEquals(
            "Sign in required",
            SettingsStatusFormatters.providerBadgeLabel(CompanionProviderSummary(id = "gemini", installed = true, authState = "unauthenticated")),
        )
        assertEquals(
            "Ready to connect",
            SettingsStatusFormatters.providerBadgeLabel(
                CompanionProviderSummary(id = "gemini", installed = false, autoProvision = true, authState = "unauthenticated"),
            ),
        )
        assertEquals(
            "Not installed",
            SettingsStatusFormatters.providerBadgeLabel(
                CompanionProviderSummary(id = "opencode", installed = false, autoProvision = false, authState = "unauthenticated"),
            ),
        )
    }

    @Test
    fun networkTransitionTrackerSuppressesRssiChurnAndEmitsOnlyOnRealTransitions() {
        val tracker = NetworkTransitionTracker(debounceMs = 2_500L)
        val cellMask = NetworkTransitionTracker.BIT_CELLULAR or NetworkTransitionTracker.BIT_INTERNET or NetworkTransitionTracker.BIT_VALIDATED
        val wifiMask = NetworkTransitionTracker.BIT_WIFI or NetworkTransitionTracker.BIT_INTERNET or NetworkTransitionTracker.BIT_VALIDATED
        val vpnWifiMask = wifiMask or NetworkTransitionTracker.BIT_VPN

        // Initial registration callback sets baseline without triggering reconnect storm
        assertFalse(tracker.onSnapshot(networkHandle = 100L, transportMask = cellMask, nowMs = 1_000L))
        // Repeated onCapabilitiesChanged with same handle & transport (RSSI/bandwidth updates) never emit
        assertFalse(tracker.onSnapshot(networkHandle = 100L, transportMask = cellMask, nowMs = 5_000L))
        assertFalse(tracker.onSnapshot(networkHandle = 100L, transportMask = cellMask, nowMs = 15_000L))
        assertFalse(tracker.onSnapshot(networkHandle = 100L, transportMask = cellMask, nowMs = 60_000L))

        // Genuine handover from Cellular to Wi-Fi emits
        assertTrue(tracker.onSnapshot(networkHandle = 200L, transportMask = wifiMask, nowMs = 65_000L))
        // Rapid follow-up transport change inside debounce window is suppressed
        assertFalse(tracker.onSnapshot(networkHandle = 200L, transportMask = vpnWifiMask, nowMs = 66_000L))
        // Subsequent transport change after debounce window emits
        assertTrue(tracker.onSnapshot(networkHandle = 200L, transportMask = wifiMask, nowMs = 70_000L))

        // Losing network and re-acquiring same network handle triggers reconnect
        tracker.onLost(networkHandle = 200L)
        assertTrue(tracker.onSnapshot(networkHandle = 200L, transportMask = wifiMask, nowMs = 75_000L))
    }

    @Test
    fun normalizerRejectsPayloadWithoutRunIdAndReducerHandlesHotspotProvidersAndRevocation() {
        val emptyObj = CompanionJson.parseToJsonElement("""{"status":"running"}""").jsonObject
        assertNull(OrchestratorRunNormalizer.fromSseJson(emptyObj))

        val hotspotEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"companion-hotspot-ready"}""",
        )
        val hotspotRes = CompanionSseReducer.reduce(emptyList(), hotspotEnv)
        assertTrue(hotspotRes.hotspotReady)
        assertTrue(hotspotRes.shouldSync)

        val provEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"providers-changed"}""",
        )
        val provRes = CompanionSseReducer.reduce(emptyList(), provEnv)
        assertTrue(provRes.shouldRefreshProviders)
        assertFalse(provRes.shouldSync)

        val loginEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"login-completed"}""",
        )
        assertTrue(CompanionSseReducer.reduce(emptyList(), loginEnv).shouldRefreshProviders)

        val revokedEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"companion-device-revoked","deviceId":"dev-revoked-9"}""",
        )
        val revokedRes = CompanionSseReducer.reduce(emptyList(), revokedEnv)
        assertEquals("dev-revoked-9", revokedRes.revokedDeviceId)
        assertFalse(revokedRes.shouldSync)
    }

    @Test
    fun eventStreamClientStopsAndNotifiesOnHttp401Revocation() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"revoked"}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val client = EventStreamClient()
            val rejectionDeferred = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) { client.authRejected.first() }
            }
            val directClient = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).build()
            client.start(
                scope = this,
                baseUrl = "http://127.0.0.1:${server.port}",
                baseClient = directClient,
                deviceToken = "anc_dev_revoked",
            )
            val statusCode = rejectionDeferred.await()
            assertEquals(401, statusCode)
            delay(200L)
            assertEquals(1, server.requestCount)
            client.stop()
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun continuityStorePersistsOrchestratorRunsAndAutoReconnectPreference() {
        val tmpDir = Files.createTempDirectory("ancilla-orch-store").toFile()
        val db = ContinuityDatabase(File(tmpDir, "continuity.db").absolutePath)
        try {
            val store = ContinuityStore(db)
            assertTrue(store.isAutoReconnectEnabled())
            store.setAutoReconnectEnabled(false)
            assertFalse(store.isAutoReconnectEnabled())
            store.setAutoReconnectEnabled(true)
            assertTrue(store.isAutoReconnectEnabled())

            val completedRun = OrchestratorRunSummary(
                runId = "run-done",
                sessionId = "sess-1",
                status = "completed",
                phase = "done",
                prompt = "Completed run",
                wave = 2,
                maxWaves = 2,
                lead = OrchestratorLeadSummary("Gemini 2.5 Pro", "gemini", "cloud"),
                executors = listOf(OrchestratorExecutorSummary("e1", "Forge", "Gemini", "gemini", "cloud", "workspace-write")),
                convergence = OrchestratorConvergenceSummary(score = 94.0, status = "converged"),
                harborSummary = OrchestratorHarborSummary(status = "passed", passedTests = 12, executedTests = 12),
                budgetLedger = OrchestratorBudgetSummary(totalTokens = 4100L, estimatedCostUsd = 0.005),
                createdAt = "2026-12-12T18:00:00Z",
            )
            val liveRun = OrchestratorRunSummary(
                runId = "run-live",
                sessionId = "sess-2",
                status = "running",
                phase = "executing",
                prompt = "Active live run",
                wave = 1,
                maxWaves = 3,
                createdAt = "2026-12-12T17:00:00Z",
            )

            store.replaceOrchestratorRuns(listOf(completedRun))
            store.upsertOrchestratorRun(liveRun)

            val listed = store.listOrchestratorRuns()
            assertEquals(2, listed.size)
            assertEquals("run-live", listed[0].runId)
            assertTrue(listed[0].isLive)
            assertEquals("run-done", listed[1].runId)
            assertEquals(94, listed[1].convergence?.scorePercent())
            assertEquals(12, listed[1].harborSummary?.passedTests)

            store.clearAll()
            assertTrue(store.listOrchestratorRuns().isEmpty())
            assertTrue(store.isAutoReconnectEnabled())
        } finally {
            db.close()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun connectionManagerFetchesParityMetadataRunsProvidersAndRealFleetSnapshot() = runTest {
        val server = MockWebServer()
        var capturedFleetPath: String? = null
        var capturedRunsAuth: String? = null
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.startsWith("/api/companion/connectivity") -> MockResponse().setResponseCode(200).setBody(
                        """{"version":"0.48.3","lanUrls":["http://127.0.0.1:${server.port}"],"tunnelStatus":"active","tunnelMode":"tailscale","hotspotReadyAt":1765000000000}""",
                    )
                    path.startsWith("/api/companion/orchestrator/runs") -> {
                        capturedRunsAuth = request.getHeader("Authorization")
                        MockResponse().setResponseCode(200).setBody(
                            """{"runs":[{"runId":"run-api-1","sessionId":"s1","sessionTitle":"Backend Audit","status":"running","phase":"verifying","prompt":"Audit parity","wave":2,"maxWaves":3,"topologyName":"Coordinated Team","strategy":"adaptive","txnMode":"git-worktree","lead":{"displayLabel":"Gemini 2.5 Pro","providerId":"gemini","locality":"cloud"},"executors":[],"waves":[],"synergiesTriggered":["Hybrid Cloud-Local"],"convergence":{"score":86,"status":"converging","recommendation":"ready-to-synthesize","verificationCoverage":1.0,"agreementScore":1.0,"diversityScore":0.8,"missionCoverage":0.9,"unresolvedContradictions":0,"openUncertainties":0},"createdAt":"2026-12-12T19:00:00Z"}]}""",
                        )
                    }
                    path.startsWith("/api/companion/providers") -> MockResponse().setResponseCode(200).setBody(
                        """{"version":"0.48.3","activeDefault":{"providerId":"gemini","modelId":"gemini-2.5-pro"},"providers":[{"id":"gemini","displayName":"Gemini CLI","vendorName":"Google","installed":true,"autoProvision":true,"supportsInAppLogin":true,"authState":"authenticated","accountEmail":"dev@example.com","planTier":"Google AI Pro","accountCount":1}]}""",
                    )
                    path.startsWith("/api/companion/fleet") -> {
                        capturedFleetPath = path
                        MockResponse().setResponseCode(200).setBody(
                            """{"ok":true,"tailscaleConnected":true,"tailnet":"demo.ts.net","selfMachineId":"m1","updatedAt":1765000000000,"localHardware":{"hostname":"rtx-box","platform":"linux","arch":"x64","cpuCount":16,"totalMemoryMiB":65536,"freeMemoryMiB":42000,"gpus":[{"index":0,"name":"RTX 4090","memoryUsedMiB":8192,"memoryTotalMiB":24576,"utilizationPct":35,"temperatureC":54}]},"machines":[{"id":"m1","hostname":"rtx-box","tailscaleIp":"100.64.0.5","os":"linux","online":true,"isSelf":true,"hardware":{"hostname":"rtx-box","platform":"linux","arch":"x64","cpuCount":16,"totalMemoryMiB":65536,"freeMemoryMiB":42000,"gpus":[{"index":0,"name":"RTX 4090","memoryUsedMiB":8192,"memoryTotalMiB":24576,"utilizationPct":35,"temperatureC":54}]},"modelServers":[{"id":"llama","kind":"ancilla-local","label":"llama-server","baseUrl":"http://100.64.0.5:8080","reachable":true,"models":["medgemma-27b"],"activeModel":"medgemma-27b","modelDetails":{"medgemma-27b":{"hasVision":true,"parallelSlots":4,"supportsTools":true}}}]}]}""",
                        )
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val credStore = CredentialStore(InMemorySecretStorage()).apply {
                save(
                    PairedCredentials(
                        deviceId = "dev-parity-1",
                        deviceToken = "anc_dev_testtoken",
                        serverId = "srv-parity",
                        lanUrls = listOf("http://127.0.0.1:${server.port}"),
                    ),
                )
            }
            val mgr = ConnectionManager(credStore, CompanionApiClient())
            val ep = mgr.resolveAndConnect()
            assertNotNull(ep)
            assertEquals(ConnectionMode.LAN, mgr.snapshot.value.mode)
            assertEquals("0.48.3", mgr.snapshot.value.serverVersion)
            assertEquals("tailscale", mgr.snapshot.value.tunnelMode)
            assertEquals(1765000000000L, mgr.snapshot.value.hotspotReadyAt)

            val runsResp = mgr.fetchOrchestratorRuns(limit = 10)
            assertEquals("Bearer anc_dev_testtoken", capturedRunsAuth)
            assertEquals(1, runsResp.runs.size)
            assertEquals("run-api-1", runsResp.runs.first().runId)
            assertEquals(86, runsResp.runs.first().convergence?.scorePercent())
            assertEquals("Worktree Txn", runsResp.runs.first().txnBadgeLabel())

            val provResp = mgr.fetchProviders()
            assertEquals("gemini", provResp.activeDefault?.providerId)
            assertEquals("dev@example.com", provResp.providers.first().accountEmail)
            assertTrue(provResp.providers.first().autoProvision)

            val fleetResp: CompanionFleetSnapshot = mgr.fetchFleet(refresh = true)
            assertEquals("/api/companion/fleet?refresh=1", capturedFleetPath)
            assertTrue(fleetResp.ok)
            assertTrue(fleetResp.tailscaleConnected)
            assertEquals("m1", fleetResp.selfMachineId)
            assertEquals(1765000000000L, fleetResp.effectiveUpdatedAt())
            assertEquals("RTX 4090", fleetResp.localHardware?.gpus?.first()?.name)
            assertEquals("RTX 4090", fleetResp.machines.first().hardware?.gpus?.first()?.name)
            assertTrue(fleetResp.machines.first().modelServers.first().modelDetails["medgemma-27b"]?.hasVision == true)
            assertEquals(4, fleetResp.machines.first().modelServers.first().modelDetails["medgemma-27b"]?.parallelSlots)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun voiceProtocolSerializesActiveSessionContextAndHandlesMalformedFramesSafely() {
        val helloJson = VoiceProtocol.serializeClientMessage(
            VoiceProtocol.ClientMessage.Hello(
                thread = "conv-1",
                activeSessionId = "sess-active-9",
                appControls = true,
                deviceId = "dev-1",
            ),
        )
        assertTrue(helloJson.contains("\"activeSessionId\":\"sess-active-9\""))
        assertTrue(helloJson.contains("\"appControls\":true"))

        val ctxJson = VoiceProtocol.serializeClientMessage(
            VoiceProtocol.ClientMessage.Context(sessionId = "sess-2", project = "ancilla"),
        )
        assertTrue(ctxJson.contains("\"type\":\"context\""))
        assertTrue(ctxJson.contains("\"sessionId\":\"sess-2\""))

        val ready = VoiceProtocol.parseServerMessage(
            """{"type":"ready","session":"s1","sampleRate":24000,"engine":"kokoro","voice":"af","model":"gemini-2.5-pro"}""",
        ) as VoiceProtocol.ServerMessage.Ready
        assertEquals("gemini-2.5-pro", ready.model)

        val modelMsg = VoiceProtocol.parseServerMessage("""{"type":"model","label":"qwen3-32b"}""")
        assertEquals(VoiceProtocol.ServerMessage.Model("qwen3-32b"), modelMsg)

        val metricsMsg = VoiceProtocol.parseServerMessage(
            """{"type":"metrics","metrics":{"turn":3,"modelRequestMs":120.5,"promptEvalMs":45.0,"firstAnswerPlaybackMs":310.0}}""",
        ) as VoiceProtocol.ServerMessage.Metrics
        assertEquals(3, metricsMsg.metrics.turn)
        assertEquals(120.5, metricsMsg.metrics.modelRequestMs ?: 0.0, 1e-6)
        assertEquals(310.0, metricsMsg.metrics.firstAnswerPlaybackMs ?: 0.0, 1e-6)

        // Malformed nested objects must return null safely instead of throwing on the WS thread
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"metrics","metrics":{"turn":"not-an-int"}}"""))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"approval","request":{"bad":true}}"""))
    }

    @Test
    fun ordersWaveDispatchesByConfiguredExecutorRosterUpToEightAgents() {
        val roster = listOf(
            OrchestratorExecutorSummary(agentKey = "exec_1", callsign = "GPT-SOL", displayLabel = "GPT-6.2-Sol", mode = "workspace-write"),
            OrchestratorExecutorSummary(agentKey = "exec_2", callsign = "MEDGEMMA", displayLabel = "medgemma-2-26B", mode = "workspace-write"),
            OrchestratorExecutorSummary(agentKey = "exec_3", callsign = "MEDGEMMA-2", displayLabel = "medgemma", mode = "workspace-write"),
            OrchestratorExecutorSummary(agentKey = "exec_4", callsign = "SONNET", displayLabel = "Sonnet 5.5", mode = "workspace-write"),
            OrchestratorExecutorSummary(agentKey = "exec_5", callsign = "ASTRA", displayLabel = "gpt-6.2-astra-healthcare", mode = "workspace-write"),
            OrchestratorExecutorSummary(agentKey = "exec_6", callsign = "WONDER", displayLabel = "muse-wonder-1.0", mode = "read-only"),
        )
        val scrambled = listOf(
            OrchestratorDispatchSummary(dispatchId = "d-extra", callsign = "UNKNOWN", status = "queued"),
            OrchestratorDispatchSummary(dispatchId = "d-6", callsign = "WONDER", status = "queued"),
            OrchestratorDispatchSummary(dispatchId = "d-5", callsign = "ASTRA", status = "running"),
            OrchestratorDispatchSummary(dispatchId = "d-3", callsign = "MEDGEMMA-2", status = "queued"),
            OrchestratorDispatchSummary(dispatchId = "d-1", callsign = "GPT-SOL", status = "completed"),
            OrchestratorDispatchSummary(dispatchId = "d-4", callsign = "SONNET", status = "completed"),
            OrchestratorDispatchSummary(dispatchId = "d-2", callsign = "MEDGEMMA", status = "queued"),
        )

        val ordered = RunMonitorFormatters.orderDispatchesByRoster(scrambled, roster)
        assertEquals(
            listOf("GPT-SOL", "MEDGEMMA", "MEDGEMMA-2", "SONNET", "ASTRA", "WONDER", "UNKNOWN"),
            ordered.map { it.callsign },
        )

        // Dispatch row header must preserve both callsign and model displayLabel (matching ExecutorChip & Desktop)
        assertEquals("MEDGEMMA-2 · medgemma", RunMonitorFormatters.formatDispatchTitle("MEDGEMMA-2", "medgemma"))
        assertEquals("Sonnet 5.5", RunMonitorFormatters.formatDispatchTitle("Sonnet 5.5", "Sonnet 5.5"))
        assertEquals("ASTRA", RunMonitorFormatters.formatDispatchTitle("ASTRA", ""))

        // Participation badge truthfully distinguishes armed (0 waves), partial active+standby, and full participation
        val armedRun = OrchestratorRunSummary(runId = "r-arm", executors = roster, waves = emptyList())
        assertEquals("6/6 armed", RunMonitorFormatters.participationBadgeText(armedRun))

        val partialRun = OrchestratorRunSummary(
            runId = "r-part",
            executors = roster,
            waves = listOf(
                com.ancilla.companion.core.model.OrchestratorWaveSummary(
                    wave = 1,
                    dispatches = listOf(
                        OrchestratorDispatchSummary(dispatchId = "d-1", callsign = "gpt-sol", status = "completed"),
                        OrchestratorDispatchSummary(dispatchId = "d-5", callsign = "ASTRA", status = "running"),
                    ),
                ),
            ),
        )
        assertEquals("2/6 active · 4 standby", RunMonitorFormatters.participationBadgeText(partialRun))

        val fullRun = OrchestratorRunSummary(
            runId = "r-full",
            executors = roster,
            waves = listOf(
                com.ancilla.companion.core.model.OrchestratorWaveSummary(wave = 1, dispatches = scrambled),
            ),
        )
        assertEquals("6/6 agents", RunMonitorFormatters.participationBadgeText(fullRun))

        // Empty-dispatch planning/synthesis wave must stay armed (not 0/6 active · 6 standby)
        val emptyWaveRun = OrchestratorRunSummary(
            runId = "r-empty-wave",
            executors = roster,
            waves = listOf(
                com.ancilla.companion.core.model.OrchestratorWaveSummary(wave = 1, dispatches = emptyList()),
            ),
        )
        assertEquals("6/6 armed", RunMonitorFormatters.participationBadgeText(emptyWaveRun))

        // Executor state labels truthfully reflect armed, standby/unscheduled, and live/terminal dispatch states
        assertEquals("armed", RunMonitorFormatters.executorStateLabel(null, hasDispatches = false, isRunLive = true))
        assertEquals("standby", RunMonitorFormatters.executorStateLabel(null, hasDispatches = true, isRunLive = true))
        assertEquals("unscheduled", RunMonitorFormatters.executorStateLabel(null, hasDispatches = true, isRunLive = false))
        assertEquals("firing", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "running"), hasDispatches = true, isRunLive = true))
        assertEquals("queued", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "queued"), hasDispatches = true, isRunLive = true))
        assertEquals("done", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "completed"), hasDispatches = true, isRunLive = false))
        assertEquals("failed", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "failed"), hasDispatches = true, isRunLive = false))
        assertEquals("timed out", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "timed_out"), hasDispatches = true, isRunLive = false))
        assertEquals("stopped", RunMonitorFormatters.executorStateLabel(OrchestratorDispatchSummary(status = "cancelled"), hasDispatches = true, isRunLive = false))
    }

    @Test
    fun zeroFrictionProvidersAndTailnetFleetFormattersMatchDesktopSpec() {
        val gemini = CompanionProviderSummary(
            id = "gemini",
            displayName = "Gemini CLI",
            vendorName = "Google",
            subscriptionSummary = "Google AI Pro / Ultra",
            installed = true,
            autoProvision = true,
            supportsInAppLogin = true,
            authState = "authenticated",
            accountEmail = "user@example.com",
            planTier = "  Google AI Ultra  ",
            accountCount = 2,
        )
        val claudeAuto = CompanionProviderSummary(
            id = "claude",
            displayName = "Claude Code",
            vendorName = "Anthropic",
            subscriptionSummary = "Claude Pro / Max",
            installed = false,
            autoProvision = true,
            supportsInAppLogin = true,
            authState = "unauthenticated",
        )
        val codexUnauth = CompanionProviderSummary(
            id = "codex",
            displayName = "Codex CLI",
            vendorName = "OpenAI",
            subscriptionSummary = "ChatGPT Plus / Pro",
            installed = true,
            autoProvision = true,
            authState = "unauthenticated",
            authSummary = "Token expired",
        )
        val openCodeManual = CompanionProviderSummary(
            id = "opencode",
            displayName = "OpenCode",
            vendorName = "OpenCode",
            installed = false,
            autoProvision = false,
            authState = "unauthenticated",
        )
        val directApi = CompanionProviderSummary(
            id = "API",
            displayName = "Direct API & Local Models",
            vendorName = "OpenAI-compatible",
            installed = true,
            authState = "ready",
            authSummary = "2 local endpoints ready",
            accountCount = 2,
        )

        assertEquals("Signed in (Google AI Ultra)", SettingsStatusFormatters.providerBadgeLabel(gemini))
        assertEquals(SettingsBadgeTone.OK, SettingsStatusFormatters.providerBadgeTone(gemini))
        assertEquals("Ready to connect", SettingsStatusFormatters.providerBadgeLabel(claudeAuto))
        assertEquals(SettingsBadgeTone.NEUTRAL, SettingsStatusFormatters.providerBadgeTone(claudeAuto))
        assertEquals("Sign in required", SettingsStatusFormatters.providerBadgeLabel(codexUnauth))
        assertEquals(SettingsBadgeTone.WARN, SettingsStatusFormatters.providerBadgeTone(codexUnauth))
        assertEquals("Not installed", SettingsStatusFormatters.providerBadgeLabel(openCodeManual))
        assertEquals(SettingsBadgeTone.NEUTRAL, SettingsStatusFormatters.providerBadgeTone(openCodeManual))
        assertEquals("Ready", SettingsStatusFormatters.providerBadgeLabel(directApi))
        assertEquals(SettingsBadgeTone.OK, SettingsStatusFormatters.providerBadgeTone(directApi))

        val acpCustom = CompanionProviderSummary(
            id = "acp-custom",
            displayName = "Custom ACP Agent",
            installed = true,
            authState = "ready",
        )
        val acpGoose = CompanionProviderSummary(
            id = "acp:goose",
            displayName = "Goose ACP",
            installed = false,
            autoProvision = false,
            authState = "unauthenticated",
        )

        // Partition separates AI Subscriptions vs Direct API & Local Models vs Custom ACP Agents
        val partitioned = SettingsStatusFormatters.partitionProviders(
            listOf(gemini, claudeAuto, directApi, openCodeManual, acpCustom, acpGoose),
        )
        assertEquals(listOf("gemini", "claude", "opencode"), partitioned.subscriptions.map { it.id })
        assertEquals(listOf("API"), partitioned.directApi.map { it.id })
        assertEquals(listOf("acp-custom", "acp:goose"), partitioned.customAcp.map { it.id })
        assertFalse(partitioned.subscriptions.any { it.id == "acp-custom" || it.id.startsWith("acp:") })

        // Zero-friction descriptions
        assertEquals(
            "Google AI Pro / Ultra. Signed in as user@example.com.",
            SettingsStatusFormatters.resolveProviderDescription(gemini),
        )
        assertEquals(
            "Claude Pro / Max. Sign in with Anthropic on Desktop — Ancilla sets up everything automatically.",
            SettingsStatusFormatters.resolveProviderDescription(claudeAuto),
        )
        assertEquals(
            "ChatGPT Plus / Pro. Token expired.",
            SettingsStatusFormatters.resolveProviderDescription(codexUnauth),
        )
        val blankVendorProvider = CompanionProviderSummary(
            id = "",
            displayName = "",
            vendorName = "",
            installed = false,
            autoProvision = true,
        )
        assertEquals(
            "Sign in with Desktop provider on Desktop — Ancilla sets up everything automatically.",
            SettingsStatusFormatters.resolveProviderDescription(blankVendorProvider),
        )

        // Active default summary
        assertEquals(
            "Default: Gemini CLI · gemini-2.5-pro",
            SettingsStatusFormatters.resolveActiveDefaultSummary(
                CompanionActiveDefaultProvider(providerId = "gemini", modelId = "gemini-2.5-pro"),
                listOf(gemini, directApi),
            ),
        )
        assertNull(SettingsStatusFormatters.resolveActiveDefaultSummary(null, listOf(gemini)))

        // Tailnet fleet helpers
        val meshMachine = FleetMachineView(
            id = "m-mesh",
            hostname = "mac-studio",
            tailscaleIp = "100.64.0.22",
            os = "darwin",
            online = true,
            isSelf = false,
            modelServers = listOf(
                FleetModelServerView(
                    id = "mesh",
                    kind = "ancilla-mesh",
                    label = "Ancilla Mesh",
                    reachable = true,
                    models = listOf("qwen3-32b"),
                ),
            ),
        )
        assertTrue(SettingsStatusFormatters.isAutoConnectedMesh(meshMachine))

        val selfOpenMachine = FleetMachineView(
            id = "m-self",
            hostname = "workstation",
            online = true,
            isSelf = true,
            modelServers = listOf(
                FleetModelServerView(
                    id = "llama",
                    kind = "llama-cpp",
                    reachable = true,
                    requiresAuth = false,
                    models = listOf("medgemma-27b"),
                ),
            ),
        )
        assertTrue(SettingsStatusFormatters.isAutoConnectedMesh(selfOpenMachine))

        val authOnlyMachine = FleetMachineView(
            id = "m-auth",
            hostname = "locked-node",
            online = true,
            isSelf = false,
            modelServers = listOf(
                FleetModelServerView(
                    id = "vllm",
                    kind = "openai",
                    reachable = true,
                    requiresAuth = true,
                    models = listOf("llama-3"),
                ),
            ),
        )
        assertFalse(SettingsStatusFormatters.isAutoConnectedMesh(authOnlyMachine))
        assertNotNull(SettingsStatusFormatters.classifyMachineServers(authOnlyMachine).authOnlyServer)

        val fleetSnap = CompanionFleetSnapshot(
            ok = true,
            tailscaleConnected = true,
            accountLogin = "calderon@ancilla.ai",
            tailnet = "ancilla.ts.net",
            machines = listOf(meshMachine, selfOpenMachine.copy(online = false)),
        )
        assertEquals("ancilla.ts.net · 1/2 online", SettingsStatusFormatters.fleetSubtitle(fleetSnap, online = true))
        assertEquals(
            "Tailscale · 0/0 online",
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(tailscaleConnected = true, tailnet = "   "),
                online = true,
            ),
        )
        assertEquals(
            "Tailscale · 0/1 online",
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(
                    tailscaleConnected = true,
                    tailnet = "",
                    machines = listOf(FleetMachineView(id = "m1", online = false)),
                ),
                online = true,
            ),
        )
        assertEquals(
            "ancilla.ts.net · 0/0 online",
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(tailscaleConnected = true, tailnet = "  ancilla.ts.net  "),
                online = true,
            ),
        )
        val narrative = SettingsStatusFormatters.fleetNarrative(fleetSnap)
        assertTrue(narrative.contains("calderon@ancilla.ai"))
        assertTrue(narrative.contains("ancilla.ts.net"))
        assertTrue(narrative.contains("no API key required"))
        assertEquals(
            "RAM 80/128 GiB free",
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 131_072, freeMemoryMiB = 81_920),
            ),
        )
        assertEquals(
            "RAM 64/64 GiB free",
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 65_536, freeMemoryMiB = 90_000),
            ),
        )
        assertEquals(
            "RAM 0/64 GiB free",
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 65_536, freeMemoryMiB = -200),
            ),
        )
        assertEquals(
            "RAM 256/512 MiB free",
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 512, freeMemoryMiB = 256),
            ),
        )
        assertEquals(
            "RAM 512/512 MiB free",
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 512, freeMemoryMiB = 1024),
            ),
        )
        assertNull(
            SettingsStatusFormatters.formatMemorySummary(
                FleetHardwareSummaryView(totalMemoryMiB = 0, freeMemoryMiB = 128),
            ),
        )
    }

    @Test
    fun m4SettingsStatusPillsAndButtonsMeetWcagAaContrastInDarkAndLightThemes() {
        fun linearChannel(c: Float): Double =
            if (c <= 0.03928f) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)

        fun luminance(color: Color): Double =
            0.2126 * linearChannel(color.red) +
                0.7152 * linearChannel(color.green) +
                0.0722 * linearChannel(color.blue)

        fun contrastRatio(fg: Color, bg: Color): Double {
            val l1 = luminance(fg)
            val l2 = luminance(bg)
            return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
        }

        fun checkScheme(name: String, colors: AncillaExtendedColors, onError: Color) {
            val surfaces = listOf("bgRaised" to colors.bgRaised, "bgSunken" to colors.bgSunken, "bg" to colors.bg)
            for ((surfName, surf) in surfaces) {
                val pillPairs = listOf(
                    "okText/okSoft" to (colors.okText to colors.okSoft.compositeOver(surf)),
                    "warnText/warnSoft" to (colors.warnText to colors.warnSoft.compositeOver(surf)),
                    "brandText/brandSoft" to (colors.brandText to colors.brandSoft.compositeOver(surf)),
                    "cyberText/cyberSoft" to (colors.cyberText to colors.cyberSoft.compositeOver(surf)),
                    "ionText/ionSoft" to (colors.ionText to colors.ionSoft.compositeOver(surf)),
                    "dangerText/dangerSoft" to (colors.dangerText to colors.dangerSoft.compositeOver(surf)),
                    "fgMuted/surf" to (colors.fgMuted to surf),
                    "fgSubtle/surf" to (colors.fgSubtle to surf),
                    "fg/surf" to (colors.fg to surf),
                )
                for ((label, pair) in pillPairs) {
                    val ratio = contrastRatio(pair.first, pair.second)
                    assertTrue("$name $label on $surfName contrast $ratio must be >= 4.5", ratio >= 4.5)
                }

                // WCAG 1.4.11 non-text icon & status-dot contrast (>= 3.0:1 required; semantic *Text >= 4.5:1)
                val nonTextTokens = listOf(
                    "okText" to colors.okText,
                    "warnText" to colors.warnText,
                    "brandText" to colors.brandText,
                    "cyberText" to colors.cyberText,
                    "ionText" to colors.ionText,
                    "fgSubtle" to colors.fgSubtle,
                )
                for ((tokName, tokColor) in nonTextTokens) {
                    val ratio = contrastRatio(tokColor, surf)
                    assertTrue("$name icon/dot $tokName on $surfName contrast $ratio must be >= 4.5", ratio >= 4.5)
                }
                for ((indName, indColor) in listOf("brand" to colors.brand, "cyber" to colors.cyber)) {
                    val ratio = contrastRatio(indColor, surf)
                    assertTrue("$name indicator $indName on $surfName contrast $ratio must be >= 3.0", ratio >= 3.0)
                }
            }
            assertTrue(
                "$name brandFg on brand must be >= 4.5",
                contrastRatio(colors.brandFg, colors.brand) >= 4.5,
            )
            assertTrue(
                "$name onError on danger must be >= 4.5",
                contrastRatio(onError, colors.danger) >= 4.5,
            )
        }

        checkScheme("Dark", AncillaDarkExtendedColors, AncillaDarkColors.onError)
        checkScheme("Light", AncillaLightExtendedColors, AncillaLightColors.onError)
    }

    @Test
    fun orchestratorRunNormalizerParsesM3LineageClaimPoolSynthesisCoherenceAndHarborTampering() {
        val rawJson = """
            {
              "runId": "run-m3-parity",
              "sessionId": "sess-9",
              "status": "running",
              "phase": "synthesizing",
              "wave": 2,
              "maxWaves": 4,
              "outputTokens": 4820,
              "claimPool": {
                "effectiveIndependentFamilies": 2,
                "faultLines": [
                  {
                    "faultLineId": "fl-1",
                    "topic": "lock-order",
                    "opposingArtifactIds": ["art-1", "art-2"],
                    "severity": "high",
                    "status": "open"
                  }
                ]
              },
              "hypotheses": [
                {
                  "id": "hyp-1",
                  "statement": "Race condition in queue flush",
                  "status": "supported",
                  "supportingArtifacts": ["art-1"],
                  "challengingArtifacts": []
                },
                {
                  "id": "hyp-2",
                  "statement": "Single-thread scheduler prevents overlap",
                  "status": "falsified",
                  "supportingArtifacts": [],
                  "challengingArtifacts": ["art-2"]
                }
              ],
              "synthesisCoherence": {
                "passed": false,
                "fragmentationRiskScore": 0.64,
                "unsharedEvidenceRecall": 0.28,
                "unresolvedFaultLinesCount": 1,
                "detectedIssues": ["Claim lock-order unresolved between EX-1 and EX-2"],
                "repaired": false
              },
              "harborSummary": {
                "status": "failed",
                "passedTests": 12,
                "executedTests": 14,
                "hostEscapeDetected": false,
                "tamperedPaths": ["apps/android/build.gradle.kts"]
              },
              "resilience": {
                "stateEpoch": 7,
                "recoveryCount": 2,
                "recoveryDecisions": [
                  {
                    "epoch": 7,
                    "action": "hedge",
                    "blastRadius": 1,
                    "rationale": "Slow verifier turnaround",
                    "timestamp": "2026-12-18T12:00:00Z"
                  }
                ]
              },
              "waves": [
                {
                  "wave": 1,
                  "kind": "execute",
                  "dispatches": [
                    {
                      "dispatchId": "d-1",
                      "callsign": "EX-1",
                      "status": "completed",
                      "artifactId": "art-1",
                      "outputTokens": 1200
                    }
                  ]
                },
                {
                  "wave": 2,
                  "kind": "verify",
                  "dispatches": [
                    {
                      "dispatchId": "d-2",
                      "callsign": "EX-2",
                      "status": "failed",
                      "artifactId": "art-2",
                      "dependsOnArtifacts": ["art-1"],
                      "verifyArtifactId": "art-1",
                      "abortedStale": true
                    }
                  ]
                }
              ]
            }
        """.trimIndent()
        val parsed = CompanionJson.parseToJsonElement(rawJson)
        val run = OrchestratorRunNormalizer.fromSseJson(parsed as kotlinx.serialization.json.JsonObject)
        assertNotNull(run)
        assertEquals(4820L, run!!.outputTokens)
        assertEquals(1, run.claimPool?.faultLines?.size)
        assertEquals("lock-order", run.claimPool!!.faultLines.first().topic)
        assertEquals(2, run.hypotheses.size)
        assertEquals("falsified", run.hypotheses[1].status)
        assertEquals(false, run.synthesisCoherence?.passed)
        assertEquals(0.64, run.synthesisCoherence?.fragmentationRiskScore ?: 0.0, 0.001)
        assertEquals(listOf("apps/android/build.gradle.kts"), run.harborSummary?.tamperedPaths)
        assertEquals(7, run.resilience?.stateEpoch)
        assertEquals(1, run.resilience?.recoveryDecisions?.size)
        assertEquals("hedge", run.resilience!!.recoveryDecisions.first().action)

        val d1 = run.waves[0].dispatches[0]
        val d2 = run.waves[1].dispatches[0]
        assertEquals("art-1", d1.artifactId)
        assertEquals(1200L, d1.outputTokens)
        assertEquals("art-2", d2.artifactId)
        assertEquals(listOf("art-1"), d2.dependsOnArtifacts)
        assertEquals("art-1", d2.verifyArtifactId)
        assertTrue(d2.abortedStale)
    }

    @Test
    fun orchestratorRunNormalizerBackwardCompatibleWhenM3OptionalFieldsAbsent() {
        val legacyJson = """
            {
              "runId": "run-legacy",
              "status": "completed",
              "phase": "done",
              "wave": 1,
              "maxWaves": 1,
              "waves": [
                {
                  "wave": 1,
                  "kind": "execute",
                  "dispatches": [
                    { "dispatchId": "leg-1", "callsign": "EX-1", "status": "completed" }
                  ]
                }
              ]
            }
        """.trimIndent()
        val run = OrchestratorRunNormalizer.fromSseJson(
            CompanionJson.parseToJsonElement(legacyJson) as kotlinx.serialization.json.JsonObject,
        )
        assertNotNull(run)
        assertNull(run!!.claimPool)
        assertTrue(run.hypotheses.isEmpty())
        assertNull(run.synthesisCoherence)
        assertEquals(0L, run.outputTokens)
        val d = run.waves.first().dispatches.first()
        assertNull(d.artifactId)
        assertTrue(d.dependsOnArtifacts.isEmpty())
        assertNull(d.verifyArtifactId)
        assertFalse(d.abortedStale)
    }
}
