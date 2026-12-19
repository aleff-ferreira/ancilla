package com.ancilla.companion.e2e

import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorHarborSummary
import com.ancilla.companion.core.model.OrchestratorRunNormalizer
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.SseEnvelope
import com.ancilla.companion.ui.runs.RunMonitorFormatters
import com.ancilla.companion.ui.runs.RunTone
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Tier 1, Tier 2 & Tier 3 Opaque-Box Parity Suite for Run Monitor & Orchestrator (F7, F8):
 * - OrchestratorRunNormalizer.fromSseJson (1..8 executors, blackboard verdicts, blueprint fallback, truncation caps)
 * - CompanionSseReducer.reduce across all 11+ SSE event types and unknown/malformed envelopes
 * - OrchestratorConvergenceSummary.scorePercent() bounds & legacy fractional scaling
 * - RunMonitorFormatters (verdictTone, isNonCloudLocality, harborStatusLabel, harborTone, orderDispatchesByRoster, computeRunProgress)
 * - Pairwise combinations across live status, txnMode, Harbor, and budget exceedance
 */
class RunMonitorAndOrchestratorParityE2ETest {

    // ========================================================================
    // F7: Telemetry, Convergence, TxnMode, Harbor, Budget
    // ========================================================================

    @Test
    fun `T1 F7 OrchestratorConvergenceSummary normalizes 0-100 and legacy 0-1 scales accurately`() {
        assertEquals(0, OrchestratorConvergenceSummary(score = 0.0).scorePercent())
        assertEquals(1, OrchestratorConvergenceSummary(score = 1.0).scorePercent())
        assertEquals(42, OrchestratorConvergenceSummary(score = 42.4).scorePercent())
        assertEquals(86, OrchestratorConvergenceSummary(score = 86.0).scorePercent())
        assertEquals(100, OrchestratorConvergenceSummary(score = 100.0).scorePercent())
        // Legacy fractional (0, 1)
        assertEquals(50, OrchestratorConvergenceSummary(score = 0.5).scorePercent())
        assertEquals(89, OrchestratorConvergenceSummary(score = 0.89).scorePercent())
    }

    @Test
    fun `T2 F7 OrchestratorConvergenceSummary clamps out-of-range and non-finite scores`() {
        assertEquals(0, OrchestratorConvergenceSummary(score = Double.NaN).scorePercent())
        assertEquals(0, OrchestratorConvergenceSummary(score = Double.POSITIVE_INFINITY).scorePercent())
        assertEquals(0, OrchestratorConvergenceSummary(score = Double.NEGATIVE_INFINITY).scorePercent())
        assertEquals(0, OrchestratorConvergenceSummary(score = -15.0).scorePercent())
        assertEquals(100, OrchestratorConvergenceSummary(score = 250.0).scorePercent())
        assertEquals(1, OrchestratorConvergenceSummary(score = 0.006).scorePercent())
        assertEquals(99, OrchestratorConvergenceSummary(score = 0.994).scorePercent())
    }

    @Test
    fun `T1 F7 RunMonitorFormatters classifies all verdict, locality, and harbor tones`() {
        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.verdictTone("verified"))
        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.verdictTone("APPROVED"))
        assertEquals(RunTone.WARNING, RunMonitorFormatters.verdictTone("issues-found"))
        assertEquals(RunTone.WARNING, RunMonitorFormatters.verdictTone("partial"))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.verdictTone("contradicted"))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.verdictTone("blocked"))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.verdictTone("failed"))
        assertEquals(RunTone.WARNING, RunMonitorFormatters.verdictTone("unknown-verdict"))

        assertTrue(RunMonitorFormatters.isNonCloudLocality("local"))
        assertTrue(RunMonitorFormatters.isNonCloudLocality("Tailnet"))
        assertTrue(RunMonitorFormatters.isNonCloudLocality("tailscale"))
        assertFalse(RunMonitorFormatters.isNonCloudLocality("cloud"))
        assertFalse(RunMonitorFormatters.isNonCloudLocality(""))

        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.harborTone("passed", hostEscapeDetected = false))
        assertEquals(RunTone.WARNING, RunMonitorFormatters.harborTone("running", hostEscapeDetected = false))
        assertEquals(RunTone.NEUTRAL, RunMonitorFormatters.harborTone("skipped", hostEscapeDetected = false))
        assertEquals(RunTone.NEUTRAL, RunMonitorFormatters.harborTone(null, hostEscapeDetected = false))
    }

    @Test
    fun `T2 F7 Harbor hostEscapeDetected and tampered or error states force NEGATIVE tone and explicit labels`() {
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("passed", hostEscapeDetected = true))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("skipped", hostEscapeDetected = true))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("tampered", hostEscapeDetected = false))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("failed", hostEscapeDetected = false))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone("error", hostEscapeDetected = false))

        assertEquals(
            "Escape",
            RunMonitorFormatters.harborStatusLabel(
                OrchestratorRunSummary(
                    runId = "r1",
                    harborSummary = OrchestratorHarborSummary(status = "passed", hostEscapeDetected = true),
                ),
            ),
        )
        assertEquals(
            "Passed",
            RunMonitorFormatters.harborStatusLabel(
                OrchestratorRunSummary(
                    runId = "r2",
                    harborSummary = OrchestratorHarborSummary(status = "passed", hostEscapeDetected = false),
                ),
            ),
        )
        assertEquals("Failed", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r3", harborSummary = OrchestratorHarborSummary(status = "failed"))))
        assertEquals("Tampered", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r4", harborSummary = OrchestratorHarborSummary(status = "tampered"))))
        assertEquals("Error", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r5", harborSummary = OrchestratorHarborSummary(status = "error"))))
        assertEquals("Running", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r6", harborSummary = OrchestratorHarborSummary(status = "running"))))
        assertEquals("Skipped", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r7", harborSummary = OrchestratorHarborSummary(status = "skipped"))))
        assertEquals("Armed", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r8", txnMode = "nongit-shadow")))
        assertEquals("—", RunMonitorFormatters.harborStatusLabel(OrchestratorRunSummary(runId = "r9", txnMode = "degraded-in-place")))
    }

    @Test
    fun `T1 F7 OrchestratorRunSummary isLive, isIsolatedTxn, and txnBadgeLabel handle all modes`() {
        assertTrue(OrchestratorRunSummary(runId = "r1", status = "running").isLive)
        assertTrue(OrchestratorRunSummary(runId = "r2", status = "QUEUED").isLive)
        assertFalse(OrchestratorRunSummary(runId = "r3", status = "completed").isLive)
        assertFalse(OrchestratorRunSummary(runId = "r4", status = "failed").isLive)
        assertFalse(OrchestratorRunSummary(runId = "r5", status = "cancelled").isLive)

        assertTrue(OrchestratorRunSummary(runId = "r1", txnMode = "worktree").isIsolatedTxn)
        assertEquals("Worktree Txn", OrchestratorRunSummary(runId = "r1", txnMode = "worktree").txnBadgeLabel())
        assertTrue(OrchestratorRunSummary(runId = "r2", txnMode = "git-worktree").isIsolatedTxn)
        assertEquals("Worktree Txn", OrchestratorRunSummary(runId = "r2", txnMode = "git-worktree").txnBadgeLabel())
        assertTrue(OrchestratorRunSummary(runId = "r3", txnMode = "nongit-shadow").isIsolatedTxn)
        assertEquals("Shadow Txn", OrchestratorRunSummary(runId = "r3", txnMode = "nongit-shadow").txnBadgeLabel())
        assertFalse(OrchestratorRunSummary(runId = "r4", txnMode = "degraded-in-place").isIsolatedTxn)
        assertEquals("In-Place", OrchestratorRunSummary(runId = "r4", txnMode = "degraded-in-place").txnBadgeLabel())
        assertFalse(OrchestratorRunSummary(runId = "r5", txnMode = null).isIsolatedTxn)
        assertNull(OrchestratorRunSummary(runId = "r5", txnMode = null).txnBadgeLabel())
    }

    // ========================================================================
    // F8: Multi-Wave Emergence, Normalizer, Roster Ordering & SSE Reducer
    // ========================================================================

    @Test
    fun `T1 F8 OrchestratorRunNormalizer parses 8-executor roster, config fallback, and blackboard verdicts`() {
        val executorsJson = (1..8).joinToString(",") { idx ->
            """{"agentKey":"exec-$idx","callsign":"AGENT-$idx","modelId":"model-$idx","providerId":"api","locality":"${if (idx % 2 == 0) "tailnet" else "cloud"}","executionMode":"workspace-write","profile":{"hasVision":${idx == 2}}}"""
        }
        val raw = """
            {
              "runId": "run-8-exec",
              "status": "running",
              "phase": "verifying",
              "wave": 3,
              "maxWaves": 4,
              "config": {
                "strategy": "adversarial",
                "orchestrator": { "modelId": "opus-lead", "providerId": "anthropic" }
              },
              "blueprint": {
                "topologyName": "8-Way Mesh",
                "executors": [$executorsJson]
              },
              "waves": [
                {
                  "wave": 3,
                  "kind": "verify",
                  "goal": "Cross-check all 8 dispatches",
                  "dispatches": [
                    {"dispatchId":"d-1","callsign":"AGENT-1","status":"completed"},
                    {"dispatchId":"d-2","callsign":"AGENT-2","status":"completed","verdict":"issues-found"}
                  ]
                }
              ],
              "blackboard": [
                {"dispatchId":"d-1","verdict":"verified"},
                {"dispatchId":"d-2","verdict":"contradicted"}
              ],
              "synergiesTriggered": ["S1","S2","S3"]
            }
        """.trimIndent()
        val obj = CompanionJson.parseToJsonElement(raw).jsonObject
        val run = OrchestratorRunNormalizer.fromSseJson(obj, fallbackSessionId = "sess-fallback")
        assertNotNull(run)
        assertEquals("run-8-exec", run!!.runId)
        assertEquals("sess-fallback", run.sessionId)
        assertEquals("opus-lead", run.lead.displayLabel)
        assertEquals("anthropic", run.lead.providerId)
        assertEquals("8-Way Mesh", run.topologyName)
        assertEquals("adversarial", run.strategy)
        assertEquals(8, run.executors.size)
        assertTrue(run.executors[1].hasVision)
        assertEquals("tailnet", run.executors[1].locality)
        assertEquals("verified", run.waves.first().dispatches[0].verdict)
        // Explicit dispatch verdict takes precedence over blackboard entry
        assertEquals("issues-found", run.waves.first().dispatches[1].verdict)
    }

    @Test
    fun `T2 F8 OrchestratorRunNormalizer enforces prompt 400, synthesis 600, failure 300, and synergies 12 caps`() {
        val longPrompt = "P".repeat(650)
        val longSynth = "S".repeat(900)
        val longFailure = "F".repeat(500)
        val longActivity = "A".repeat(300)
        val longError = "E".repeat(350)
        val longGoal = "G".repeat(320)
        val synergies = JsonArray((1..18).map { JsonPrimitive("Syn-$it") })

        val obj = buildJsonObject {
            put("runId", "run-caps")
            put("prompt", longPrompt)
            put("synthesis", longSynth)
            put("failure", longFailure)
            put("synergiesTriggered", synergies)
            put(
                "waves",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("wave", 1)
                            put("goal", longGoal)
                            put(
                                "dispatches",
                                JsonArray(
                                    listOf(
                                        buildJsonObject {
                                            put("dispatchId", "d1")
                                            put("callsign", "C1")
                                            put("activity", longActivity)
                                            put("error", longError)
                                        },
                                    ),
                                ),
                            )
                        },
                    ),
                ),
            )
        }
        val run = OrchestratorRunNormalizer.fromSseJson(obj)!!
        assertEquals(400, run.prompt.length)
        assertEquals(600, run.synthesisPreview?.length)
        assertEquals(300, run.failure?.length)
        assertEquals(12, run.synergiesTriggered.size)
        assertEquals(200, run.waves.first().goal.length)
        assertEquals(180, run.waves.first().dispatches.first().activity?.length)
        assertEquals(200, run.waves.first().dispatches.first().error?.length)
    }

    @Test
    fun `T2 F8 OrchestratorRunNormalizer rejects missing or blank runId`() {
        assertNull(OrchestratorRunNormalizer.fromSseJson(buildJsonObject { put("status", "running") }))
        assertNull(OrchestratorRunNormalizer.fromSseJson(buildJsonObject { put("runId", "   ") }))
        assertNull(OrchestratorRunNormalizer.fromSseJson(buildJsonObject { put("runId", 123) }))
    }

    @Test
    fun `T1 F8 CompanionSseReducer handles all documented SSE event types`() {
        val base = listOf(
            PendingApprovalItem(id = "hub-1", source = "authorization_hub", title = "Hub Old"),
            PendingApprovalItem(id = "conn-1", source = "connector_question", title = "Keep Connector"),
        )

        // 1. approval (upsert by id)
        val apEnv = SseEnvelope(
            type = "approval",
            approval = PendingApprovalItem(id = "hub-1", source = "authorization_hub", title = "Hub Updated"),
        )
        val apRes = CompanionSseReducer.reduce(base, apEnv)
        assertFalse(apRes.shouldSync)
        assertEquals(2, apRes.pendingApprovals.size)
        assertEquals("Hub Updated", apRes.pendingApprovals.first { it.id == "hub-1" }.title)

        // 2. companion-approval with pending list replaces authorization_hub items while keeping connector items
        val compPendingEnv = SseEnvelope(
            type = "companion-approval",
            pending = listOf(PendingApprovalItem(id = "hub-2", source = "other", title = "New Hub")),
        )
        val compPendingRes = CompanionSseReducer.reduce(base, compPendingEnv)
        assertEquals(2, compPendingRes.pendingApprovals.size)
        assertTrue(compPendingRes.pendingApprovals.any { it.id == "conn-1" })
        assertEquals("authorization_hub", compPendingRes.pendingApprovals.first { it.id == "hub-2" }.source)

        // 3. companion-approval with current replaces matching id
        val compCurrentEnv = SseEnvelope(
            type = "companion-approval",
            current = PendingApprovalItem(id = "hub-1", source = "raw", title = "Current Hub"),
        )
        val compCurrentRes = CompanionSseReducer.reduce(base, compCurrentEnv)
        assertEquals("authorization_hub", compCurrentRes.pendingApprovals.first { it.id == "hub-1" }.source)

        // 4. orchestrator-run
        val orchEnv = SseEnvelope(
            type = "orchestrator-run",
            sessionId = "s-sse",
            run = buildJsonObject { put("runId", "r-sse") },
        )
        val orchRes = CompanionSseReducer.reduce(base, orchEnv)
        assertEquals("r-sse", orchRes.orchestratorRunUpdate?.runId)
        assertEquals("s-sse", orchRes.orchestratorRunUpdate?.sessionId)

        // 5. companion-hotspot-ready
        val hotspotRes = CompanionSseReducer.reduce(base, SseEnvelope(type = "companion-hotspot-ready"))
        assertTrue(hotspotRes.hotspotReady)
        assertTrue(hotspotRes.shouldSync)

        // 6. companion-device-revoked
        val revokedRes = CompanionSseReducer.reduce(base, SseEnvelope(type = "companion-device-revoked", deviceId = "dev-x"))
        assertEquals("dev-x", revokedRes.revokedDeviceId)
        assertFalse(revokedRes.shouldSync)

        // 7 & 8. providers-changed & login-completed
        assertTrue(CompanionSseReducer.reduce(base, SseEnvelope(type = "providers-changed")).shouldRefreshProviders)
        assertTrue(CompanionSseReducer.reduce(base, SseEnvelope(type = "login-completed")).shouldRefreshProviders)

        // 9, 10, 11, 12. sync-triggering events
        for (syncType in listOf("companion-turn", "session-status", "sessions-changed", "assistant")) {
            val res = CompanionSseReducer.reduce(base, SseEnvelope(type = syncType))
            assertTrue("Expected shouldSync=true for $syncType", res.shouldSync)
            assertEquals(base, res.pendingApprovals)
        }
    }

    @Test
    fun `T2 F8 CompanionSseReducer ignores unknown SSE types and null payloads without mutating state`() {
        val existing = listOf(PendingApprovalItem(id = "p1", title = "Keep"))
        val unknown = CompanionSseReducer.reduce(existing, SseEnvelope(type = "heartbeat-ping"))
        assertEquals(existing, unknown.pendingApprovals)
        assertFalse(unknown.shouldSync)
        assertFalse(unknown.shouldRefreshProviders)
        assertNull(unknown.orchestratorRunUpdate)
        assertFalse(unknown.hotspotReady)
        assertNull(unknown.revokedDeviceId)

        val emptyApproval = CompanionSseReducer.reduce(existing, SseEnvelope(type = "approval", approval = null))
        assertEquals(existing, emptyApproval.pendingApprovals)

        val emptyComp = CompanionSseReducer.reduce(existing, SseEnvelope(type = "companion-approval", pending = null, current = null))
        assertEquals(existing, emptyComp.pendingApprovals)

        val badOrch = CompanionSseReducer.reduce(existing, SseEnvelope(type = "orchestrator-run", run = buildJsonObject { put("status", "running") }))
        assertNull(badOrch.orchestratorRunUpdate)
    }

    @Test
    fun `T2 F8 orderDispatchesByRoster preserves stability on 8-agent rosters, duplicates, and unknown callsigns`() {
        val roster = (1..8).map { idx ->
            OrchestratorExecutorSummary(agentKey = "k$idx", callsign = "EX-$idx", displayLabel = "Model $idx")
        }
        val dispatches = listOf(
            OrchestratorDispatchSummary(dispatchId = "d-unk-1", callsign = "ROGUE-A"),
            OrchestratorDispatchSummary(dispatchId = "d-8", callsign = "ex-8"),
            OrchestratorDispatchSummary(dispatchId = "d-2a", callsign = "EX-2", activity = "first"),
            OrchestratorDispatchSummary(dispatchId = "d-unk-2", callsign = "ROGUE-B"),
            OrchestratorDispatchSummary(dispatchId = "d-1", callsign = "EX-1"),
            OrchestratorDispatchSummary(dispatchId = "d-2b", callsign = "EX-2", activity = "second"),
        )
        val ordered = RunMonitorFormatters.orderDispatchesByRoster(dispatches, roster)
        assertEquals(
            listOf("d-1", "d-2a", "d-2b", "d-8", "d-unk-1", "d-unk-2"),
            ordered.map { it.dispatchId },
        )
        // Edge cases: empty roster or single dispatch
        assertEquals(dispatches, RunMonitorFormatters.orderDispatchesByRoster(dispatches, emptyList()))
        assertEquals(emptyList<OrchestratorDispatchSummary>(), RunMonitorFormatters.orderDispatchesByRoster(emptyList(), roster))
    }

    @Test
    fun `T2 F8 computeRunProgress handles 0-wave, phase transitions, completed, and partial or cancelled bounds`() {
        // 0-wave edge case (maxWaves = 0 coerced to 1)
        val initZero = OrchestratorRunSummary(runId = "r0", status = "queued", phase = "initializing", wave = 0, maxWaves = 0)
        assertEquals(0.14f, RunMonitorFormatters.computeRunProgress(initZero), 0.001f)

        val executing = OrchestratorRunSummary(runId = "r1", status = "running", phase = "executing", wave = 1, maxWaves = 4)
        assertEquals(0.35f, RunMonitorFormatters.computeRunProgress(executing), 0.001f)

        val verifying = OrchestratorRunSummary(runId = "r2", status = "running", phase = "verifying", wave = 3, maxWaves = 4)
        assertEquals(0.75f, RunMonitorFormatters.computeRunProgress(verifying), 0.001f)

        val synthesizing = OrchestratorRunSummary(runId = "r3", status = "running", phase = "synthesizing", wave = 4, maxWaves = 4)
        assertEquals(0.92f, RunMonitorFormatters.computeRunProgress(synthesizing), 0.001f)

        val completed = OrchestratorRunSummary(runId = "r4", status = "completed", phase = "executing", wave = 2, maxWaves = 4)
        assertEquals(1.0f, RunMonitorFormatters.computeRunProgress(completed), 0.001f)

        val phaseDone = OrchestratorRunSummary(runId = "r5", status = "partial", phase = "done", wave = 2, maxWaves = 4)
        assertEquals(1.0f, RunMonitorFormatters.computeRunProgress(phaseDone), 0.001f)

        val cancelledEarly = OrchestratorRunSummary(runId = "r6", status = "cancelled", phase = "initializing", wave = 0, maxWaves = 4)
        assertEquals(0.15f, RunMonitorFormatters.computeRunProgress(cancelledEarly), 0.001f)
    }

    // ========================================================================
    // Tier 3: Cross-Feature Pairwise Matrix (Status x TxnMode x Harbor x Budget)
    // ========================================================================

    @Test
    fun `T3 F7 F8 pairwise matrix across run status, txnMode, Harbor, and budget exceedance`() {
        val runs = listOf(
            OrchestratorRunSummary(
                runId = "pw-1",
                status = "running",
                phase = "verifying",
                wave = 2,
                maxWaves = 4,
                txnMode = "git-worktree",
                harborSummary = OrchestratorHarborSummary(status = "running"),
                budgetLedger = OrchestratorBudgetSummary(totalTokens = 5_000L, maxTotalTokens = 10_000L, exceeded = false),
            ),
            OrchestratorRunSummary(
                runId = "pw-2",
                status = "completed",
                phase = "done",
                wave = 3,
                maxWaves = 3,
                txnMode = "nongit-shadow",
                harborSummary = OrchestratorHarborSummary(status = "passed", passedTests = 24, executedTests = 24, hostEscapeDetected = false),
                budgetLedger = OrchestratorBudgetSummary(totalTokens = 12_000L, maxTotalTokens = 10_000L, exceeded = true),
            ),
            OrchestratorRunSummary(
                runId = "pw-3",
                status = "failed",
                phase = "verifying",
                wave = 2,
                maxWaves = 3,
                txnMode = "degraded-in-place",
                harborSummary = OrchestratorHarborSummary(status = "passed", hostEscapeDetected = true),
                budgetLedger = OrchestratorBudgetSummary(totalTokens = 3_000L, exceeded = false),
                failure = "Host escape detected during Harbor E_strict",
            ),
        )

        // Pair 1: Live + git-worktree + running Harbor + within budget
        assertTrue(runs[0].isLive)
        assertTrue(runs[0].isIsolatedTxn)
        assertEquals("Worktree Txn", runs[0].txnBadgeLabel())
        assertEquals(RunTone.WARNING, RunMonitorFormatters.harborTone(runs[0].harborSummary?.status, false))
        assertFalse(runs[0].budgetLedger!!.exceeded)

        // Pair 2: Completed + nongit-shadow + passed Harbor + budget exceeded
        assertFalse(runs[1].isLive)
        assertTrue(runs[1].isIsolatedTxn)
        assertEquals("Shadow Txn", runs[1].txnBadgeLabel())
        assertEquals(1.0f, RunMonitorFormatters.computeRunProgress(runs[1]), 0.001f)
        assertEquals(RunTone.POSITIVE, RunMonitorFormatters.harborTone(runs[1].harborSummary?.status, false))
        assertTrue(runs[1].budgetLedger!!.exceeded)

        // Pair 3: Failed + degraded-in-place + hostEscapeDetected override
        assertFalse(runs[2].isLive)
        assertFalse(runs[2].isIsolatedTxn)
        assertEquals("In-Place", runs[2].txnBadgeLabel())
        assertEquals("Escape", RunMonitorFormatters.harborStatusLabel(runs[2]))
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone(runs[2].harborSummary?.status, runs[2].harborSummary!!.hostEscapeDetected))

        // Tampered paths surface negative harbor tone even before host escape flag is set
        val tampered = OrchestratorHarborSummary(
            status = "passed",
            hostEscapeDetected = false,
            tamperedPaths = listOf("packages/core/src/index.ts"),
        )
        assertEquals(RunTone.NEGATIVE, RunMonitorFormatters.harborTone(tampered.status, tampered.hostEscapeDetected || tampered.tamperedPaths.isNotEmpty()))
    }
}
