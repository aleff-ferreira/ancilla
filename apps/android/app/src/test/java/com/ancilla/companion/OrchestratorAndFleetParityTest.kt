package com.ancilla.companion

import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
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
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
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
    fun normalizesDesktopOrchestratorSseRunAndJoinsBlackboardVerdicts() {
        val rawSse = """
            {
              "type": "orchestrator-run",
              "sessionId": "sess-alpha",
              "run": {
                "runId": "run-calmv-1",
                "status": "running",
                "phase": "verifying",
                "prompt": "Verify Harbor E_strict tests and harden companion sync",
                "wave": 2,
                "maxWaves": 4,
                "txnMode": "worktree",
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
                      "mode": "workspace-write"
                    },
                    {
                      "agentKey": "exec-vis",
                      "callsign": "Sentinel",
                      "displayLabel": "MedGemma 27B",
                      "providerId": "api",
                      "locality": "tailscale",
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
                  { "dispatchId": "disp-2a", "verdict": "APPROVED" }
                ],
                "synergiesTriggered": ["Adversarial Cross-Verification", "Hybrid Cloud-Local"],
                "convergence": {
                  "score": 0.89,
                  "status": "converging",
                  "recommendation": "verify-before-commit",
                  "verificationCoverage": 0.95,
                  "agreementScore": 0.9,
                  "diversityScore": 0.8,
                  "missionCoverage": 0.92,
                  "unresolvedContradictions": 0,
                  "openUncertainties": 1
                },
                "resilience": {
                  "stateEpoch": 3,
                  "activeRegime": "repair-wave",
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
        assertEquals(1, reduced.pendingApprovals.size)
        val run = reduced.orchestratorRunUpdate
        assertNotNull(run)
        assertEquals("run-calmv-1", run!!.runId)
        assertEquals("sess-alpha", run.sessionId)
        assertTrue(run.isLive)
        assertEquals("Adversarial Cross-Verification", run.topologyName)
        assertEquals("Gemini 2.5 Pro", run.lead.displayLabel)
        assertEquals(2, run.executors.size)
        assertTrue(run.executors[1].hasVision)
        assertEquals("visual", run.executors[1].mode)
        assertEquals("APPROVED", run.waves.first().dispatches.first().verdict)
        assertEquals(2, run.resilience?.recoveryCount)
        assertEquals(3, run.resilience?.stateEpoch)
        assertEquals(18, run.harborSummary?.passedTests)
        assertEquals(9800L, run.budgetLedger?.totalTokens)
        assertEquals("All checks passed cleanly.", run.synthesisPreview)
    }

    @Test
    fun normalizerRejectsPayloadWithoutRunIdAndReducerHandlesHotspotAndRevocation() {
        val emptyObj = CompanionJson.parseToJsonElement("""{"status":"running"}""").jsonObject
        assertNull(OrchestratorRunNormalizer.fromSseJson(emptyObj))

        val hotspotEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"companion-hotspot-ready"}""",
        )
        val hotspotRes = CompanionSseReducer.reduce(emptyList(), hotspotEnv)
        assertTrue(hotspotRes.hotspotReady)
        assertTrue(hotspotRes.shouldSync)

        val revokedEnv = CompanionJson.decodeFromString(
            SseEnvelope.serializer(),
            """{"type":"companion-device-revoked","deviceId":"dev-revoked-9"}""",
        )
        val revokedRes = CompanionSseReducer.reduce(emptyList(), revokedEnv)
        assertEquals("dev-revoked-9", revokedRes.revokedDeviceId)
        assertFalse(revokedRes.shouldSync)
    }

    @Test
    fun continuityStorePersistsSortsAndClearsOrchestratorRuns() {
        val tmpDir = Files.createTempDirectory("ancilla-orch-store").toFile()
        val db = ContinuityDatabase(File(tmpDir, "continuity.db").absolutePath)
        try {
            val store = ContinuityStore(db)
            val completedRun = OrchestratorRunSummary(
                runId = "run-done",
                sessionId = "sess-1",
                status = "completed",
                phase = "completed",
                prompt = "Completed run",
                wave = 2,
                maxWaves = 2,
                lead = OrchestratorLeadSummary("Gemini 2.5 Pro", "gemini", "cloud"),
                executors = listOf(OrchestratorExecutorSummary("e1", "Forge", "Gemini", "gemini", "cloud", "workspace-write")),
                convergence = OrchestratorConvergenceSummary(score = 0.94, status = "converged"),
                harborSummary = OrchestratorHarborSummary(status = "passed", passedTests = 12, executedTests = 12),
                budgetLedger = OrchestratorBudgetSummary(totalTokens = 4100L, estimatedCostUsd = 0.005),
                createdAt = "2026-12-12T18:00:00Z",
            )
            val liveRun = OrchestratorRunSummary(
                runId = "run-live",
                sessionId = "sess-2",
                status = "running",
                phase = "dispatching",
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
            assertEquals(0.94, listed[1].convergence?.score ?: 0.0, 1e-6)
            assertEquals(12, listed[1].harborSummary?.passedTests)

            store.clearAll()
            assertTrue(store.listOrchestratorRuns().isEmpty())
        } finally {
            db.close()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun connectionManagerFetchesParityMetadataRunsProvidersAndFleet() = runTest {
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
                            """{"runs":[{"runId":"run-api-1","sessionId":"s1","status":"running","phase":"verifying","prompt":"Audit parity","wave":2,"maxWaves":3,"topologyName":"Coordinated Team","strategy":"adaptive","lead":{"displayLabel":"Gemini 2.5 Pro","providerId":"gemini","locality":"cloud"},"executors":[],"waves":[],"synergiesTriggered":["Hybrid Cloud-Local"],"createdAt":"2026-12-12T19:00:00Z"}]}""",
                        )
                    }
                    path.startsWith("/api/companion/providers") -> MockResponse().setResponseCode(200).setBody(
                        """{"version":"0.48.3","activeDefault":{"providerId":"gemini","modelId":"gemini-2.5-pro"},"providers":[{"id":"gemini","displayName":"Gemini CLI","vendorName":"Google","installed":true,"autoProvision":true,"supportsInAppLogin":true,"authState":"authenticated","accountEmail":"dev@example.com","planTier":"Google AI Pro","accountCount":1}]}""",
                    )
                    path.startsWith("/api/companion/fleet") -> {
                        capturedFleetPath = path
                        MockResponse().setResponseCode(200).setBody(
                            """{"tailscaleInstalled":true,"tailscaleConnected":true,"tailnet":"demo.ts.net","checkedAt":1765000000000,"machines":[{"id":"m1","hostname":"rtx-box","tailscaleIp":"100.64.0.5","os":"linux","online":true,"isSelf":true,"hardware":{"hostname":"rtx-box","platform":"linux","arch":"x64","cpuCount":16,"totalMemoryMiB":65536,"freeMemoryMiB":42000,"gpus":[{"index":0,"name":"RTX 4090","memoryUsedMiB":8192,"memoryTotalMiB":24576,"utilizationPct":35,"temperatureC":54}]},"modelServers":[{"id":"llama","kind":"llama-cpp","label":"llama-server","baseUrl":"http://100.64.0.5:8080","reachable":true,"models":["medgemma-27b"],"activeModel":"medgemma-27b","modelDetails":{"medgemma-27b":{"hasVision":true,"parallelSlots":4,"supportsTools":true}}}]}]}""",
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

            val provResp = mgr.fetchProviders()
            assertEquals("gemini", provResp.activeDefault?.providerId)
            assertEquals("dev@example.com", provResp.providers.first().accountEmail)
            assertTrue(provResp.providers.first().autoProvision)

            val fleetResp = mgr.fetchFleet(refresh = true)
            assertEquals("/api/companion/fleet?refresh=1", capturedFleetPath)
            assertTrue(fleetResp.tailscaleConnected)
            assertEquals("RTX 4090", fleetResp.machines.first().hardware?.gpus?.first()?.name)
            assertTrue(fleetResp.machines.first().modelServers.first().modelDetails["medgemma-27b"]?.hasVision == true)
            assertEquals(4, fleetResp.machines.first().modelServers.first().modelDetails["medgemma-27b"]?.parallelSlots)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun voiceProtocolSerializesActiveSessionContextAndParsesNewServerFrames() {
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
    }
}
