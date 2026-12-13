package com.ancilla.companion.e2e

import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.ConnectorCardField
import com.ancilla.companion.core.model.ConnectorCardFlag
import com.ancilla.companion.core.model.ConnectorWriteCardView
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.PendingTaskApprovalView
import com.ancilla.companion.core.model.SessionApprovalView
import com.ancilla.companion.core.model.toPendingApprovalItem
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.settings.SettingsStatusFormatters
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Tier 1, Tier 2 & Tier 3 Opaque-Box Parity Suite covering:
 * - F1: Compose @Preview inventory across all 7 UI files & gradle wrapper/tooling presence
 * - F5 & F6: VoiceCallScreen & screen E2E string/accessibility contracts
 * - F9: Connected Subscriptions (`CompanionProvidersResponse`, `SettingsStatusFormatters`) & Tailnet Fleet (`CompanionFleetSnapshot`)
 * - F10: `PreviewFixtures` structural invariants across all 10 public fixtures & R3 `attribution:check` contract
 */
class ProvidersFleetAndContractsE2ETest {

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

    private fun readKotlinSourcesUnder(dir: File): String {
        assertTrue("Expected directory ${dir.path}", dir.isDirectory)
        val ktFiles = dir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" }
            .sortedBy { it.path }
            .toList()
        assertTrue("Expected at least one .kt file under ${dir.path}", ktFiles.isNotEmpty())
        return ktFiles.joinToString("\n") { it.readText() }
    }

    private fun assertValidSignedInBadge(badge: String, expectedPlanTier: String? = null) {
        if (expectedPlanTier != null) {
            assertEquals("Signed in ($expectedPlanTier)", badge)
            return
        }
        if (badge == "Signed in") return
        assertTrue(
            "Signed in badge must be 'Signed in' or 'Signed in (<non-blank planTier>)', got '$badge'",
            badge.startsWith("Signed in (") && badge.endsWith(")"),
        )
        val inner = badge.removePrefix("Signed in (").removeSuffix(")").trim()
        assertTrue("Signed in badge must have non-blank planTier, got '$badge'", inner.isNotBlank())
        assertFalse("Signed in badge must not render literal 'null', got '$badge'", inner.equals("null", ignoreCase = true))
    }

    // ========================================================================
    // F9: Connected Subscriptions & Tailnet Fleet DTOs + Formatters
    // ========================================================================

    @Test
    fun `T1 F9 CompanionProvidersResponse deserializes autoProvision, supportsInAppLogin, planTier, and activeDefault`() {
        val raw = """
            {
              "version": "0.48.3",
              "activeDefault": {
                "providerId": "gemini",
                "accountLabel": "user@example.com",
                "modelId": "gemini-2.5-pro"
              },
              "providers": [
                {
                  "id": "gemini",
                  "displayName": "Gemini CLI",
                  "vendorName": "Google",
                  "subscriptionSummary": "Google AI Pro / Ultra",
                  "installed": true,
                  "autoProvision": true,
                  "supportsInAppLogin": true,
                  "authState": "authenticated",
                  "accountEmail": "user@example.com",
                  "planTier": "Google AI Ultra",
                  "accountCount": 2
                },
                {
                  "id": "claude",
                  "displayName": "Claude Code",
                  "vendorName": "Anthropic",
                  "installed": false,
                  "autoProvision": true,
                  "supportsInAppLogin": true,
                  "authState": "unauthenticated",
                  "accountCount": 0
                }
              ]
            }
        """.trimIndent()
        val parsed = CompanionJson.decodeFromString(CompanionProvidersResponse.serializer(), raw)
        assertEquals("0.48.3", parsed.version)
        assertEquals("gemini", parsed.activeDefault?.providerId)
        assertEquals("gemini-2.5-pro", parsed.activeDefault?.modelId)
        assertEquals(2, parsed.providers.size)

        val gem = parsed.providers[0]
        assertTrue(gem.installed)
        assertTrue(gem.autoProvision)
        assertTrue(gem.supportsInAppLogin)
        assertEquals("Google AI Ultra", gem.planTier)
        assertEquals("user@example.com", gem.accountEmail)
        assertEquals(2, gem.accountCount)

        val claude = parsed.providers[1]
        assertFalse(claude.installed)
        assertTrue(claude.autoProvision)
        assertNull(claude.planTier)
        assertNull(claude.accountEmail)
    }

    @Test
    fun `T2 F9 CompanionProvidersResponse tolerates null activeDefault and missing optional fields`() {
        val raw = """
            {
              "version": "",
              "activeDefault": null,
              "providers": [
                { "id": "api", "displayName": "Direct API" }
              ]
            }
        """.trimIndent()
        val parsed = CompanionJson.decodeFromString(CompanionProvidersResponse.serializer(), raw)
        assertNull(parsed.activeDefault)
        assertEquals(1, parsed.providers.size)
        val p = parsed.providers.first()
        assertEquals("unknown", p.authState)
        assertFalse(p.installed)
        assertFalse(p.autoProvision)
        assertFalse(p.supportsInAppLogin)
        assertEquals(0, p.accountCount)
    }

    @Test
    fun `T1 F9 SettingsStatusFormatters providerBadgeLabel and fleetSubtitle enforce M4 zero-friction parity states`() {
        val authWithTier = CompanionProviderSummary(
            id = "gemini",
            installed = true,
            authState = "authenticated",
            planTier = "Google AI Ultra",
        )
        val authBadge = SettingsStatusFormatters.providerBadgeLabel(authWithTier)
        assertValidSignedInBadge(authBadge, expectedPlanTier = "Google AI Ultra")

        val authNoTier = CompanionProviderSummary(
            id = "gemini",
            installed = true,
            authState = "authenticated",
            planTier = null,
        )
        assertEquals("Signed in", SettingsStatusFormatters.providerBadgeLabel(authNoTier))

        val authBlankTier = CompanionProviderSummary(
            id = "gemini",
            installed = true,
            authState = "authenticated",
            planTier = "   ",
        )
        assertEquals("Signed in", SettingsStatusFormatters.providerBadgeLabel(authBlankTier))

        val readyBadge = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "api", installed = true, authState = "ready"),
        )
        assertEquals("Ready", readyBadge)

        val missingKeyBadge = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "api", installed = true, authState = "missing-key"),
        )
        assertEquals("Sign in required", missingKeyBadge)

        val signInBadge = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "gemini", installed = true, authState = "unauthenticated"),
        )
        assertEquals("Sign in required", signInBadge)

        val autoInstallBadge = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "gemini", installed = false, autoProvision = true, authState = "unauthenticated"),
        )
        assertEquals("Ready to connect", autoInstallBadge)

        assertEquals(
            "Not installed",
            SettingsStatusFormatters.providerBadgeLabel(
                CompanionProviderSummary(id = "custom", installed = false, autoProvision = false, authState = "unauthenticated"),
            ),
        )
    }

    @Test
    fun `T2 F9 SettingsStatusFormatters handles unknown authState and all fleet connection edge states`() {
        val unknownInstalled = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "x", installed = true, authState = "custom-unknown"),
        )
        assertEquals("Ready to connect", unknownInstalled)
        val autoUnknown = SettingsStatusFormatters.providerBadgeLabel(
            CompanionProviderSummary(id = "x", installed = false, autoProvision = true, authState = "custom-unknown"),
        )
        assertEquals("Ready to connect", autoUnknown)
        assertEquals(
            "Not installed",
            SettingsStatusFormatters.providerBadgeLabel(
                CompanionProviderSummary(id = "x", installed = false, autoProvision = false, authState = "custom-unknown"),
            ),
        )

        assertTrue(SettingsStatusFormatters.fleetSubtitle(null, online = true).isNotBlank())
        assertTrue(SettingsStatusFormatters.fleetSubtitle(null, online = false).contains("Offline", ignoreCase = true))
        assertTrue(
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(tailscaleConnected = true, tailnet = "ancilla.ts.net"),
                online = true,
            ).contains("ancilla.ts.net"),
        )
        assertTrue(
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(tailscaleConnected = false, tailscaleInstalled = true),
                online = true,
            ).contains("not signed in", ignoreCase = true),
        )
        assertTrue(
            SettingsStatusFormatters.fleetSubtitle(
                CompanionFleetSnapshot(tailscaleConnected = false, error = "daemon stopped"),
                online = true,
            ).isNotBlank(),
        )
    }

    @Test
    fun `T1 T2 F9 CompanionFleetSnapshot parses multi-machine, offline, ancilla-mesh, GPU power, and updatedAt fallback`() {
        val raw = """
            {
              "ok": true,
              "tailscaleInstalled": true,
              "tailscaleConnected": false,
              "tailnet": null,
              "selfMachineId": "self-1",
              "updatedAt": 0,
              "checkedAt": 1765000012345,
              "machines": [
                {
                  "id": "self-1",
                  "hostname": "dev-linux",
                  "os": "linux",
                  "online": true,
                  "isSelf": true,
                  "hardware": {
                    "hostname": "dev-linux",
                    "platform": "linux",
                    "arch": "x64",
                    "cpuCount": 16,
                    "totalMemoryMiB": 65536,
                    "freeMemoryMiB": 32000,
                    "gpus": [
                      {
                        "index": 0,
                        "name": "RTX 4090",
                        "memoryUsedMiB": 4096,
                        "memoryTotalMiB": 24576,
                        "utilizationPct": 15,
                        "temperatureC": 49,
                        "powerDrawW": 112.5
                      }
                    ]
                  },
                  "modelServers": [
                    {
                      "id": "mesh-1",
                      "kind": "ancilla-mesh",
                      "label": "Ancilla Mesh Router",
                      "baseUrl": "http://127.0.0.1:4100",
                      "reachable": true,
                      "models": ["qwen3-32b", "medgemma-27b-it"],
                      "activeModel": "medgemma-27b-it",
                      "requiresAuth": false,
                      "modelDetails": {
                        "medgemma-27b-it": {
                          "displayName": "MedGemma 27B",
                          "contextLength": 32768,
                          "hasVision": true,
                          "parallelSlots": 4,
                          "supportsTools": true,
                          "modelFamily": "gemma3",
                          "ready": true
                        }
                      }
                    }
                  ]
                },
                {
                  "id": "peer-offline",
                  "hostname": "mac-studio",
                  "os": "darwin",
                  "online": false,
                  "isSelf": false,
                  "lastSeen": "2026-12-11T22:00:00Z",
                  "modelServers": []
                }
              ]
            }
        """.trimIndent()
        val snap = CompanionJson.decodeFromString(CompanionFleetSnapshot.serializer(), raw)
        assertFalse(snap.tailscaleConnected)
        assertEquals(1765000012345L, snap.effectiveUpdatedAt())
        assertEquals(2, snap.machines.size)

        val selfNode = snap.machines[0]
        assertTrue(selfNode.isSelf)
        assertTrue(selfNode.online)
        assertEquals(112.5, selfNode.hardware?.gpus?.first()?.powerDrawW ?: 0.0, 0.01)
        val mesh = selfNode.modelServers.first()
        assertEquals("ancilla-mesh", mesh.kind)
        assertEquals(32768, mesh.modelDetails["medgemma-27b-it"]?.contextLength)
        assertTrue(mesh.modelDetails["medgemma-27b-it"]?.hasVision == true)
        assertTrue(mesh.modelDetails["medgemma-27b-it"]?.supportsTools == true)
        assertEquals(4, mesh.modelDetails["medgemma-27b-it"]?.parallelSlots)

        val offlineNode = snap.machines[1]
        assertFalse(offlineNode.online)
        assertFalse(offlineNode.isSelf)
        assertTrue(offlineNode.modelServers.isEmpty())
    }

    // ========================================================================
    // F10 & F5/F6: PreviewFixtures Invariants & Approval Mapping
    // ========================================================================

    @Test
    fun `T1 F10 PreviewFixtures covers all 4 CompanionTabs and exposes 10 valid non-degenerate public fixtures`() {
        val tabStates = listOf(
            PreviewFixtures.pairedVoiceEmptyState,
            PreviewFixtures.listeningWithTranscriptState,
            PreviewFixtures.approvalAndUnprovisionedState,
            PreviewFixtures.threadsPopulatedState,
            PreviewFixtures.runsActiveState,
            PreviewFixtures.settingsReadyState,
            PreviewFixtures.settingsDownloadingState,
        )
        val coveredTabs = tabStates.map { it.activeTab }.toSet()
        assertEquals(CompanionTab.entries.toSet(), coveredTabs)

        for (st in tabStates) {
            assertTrue(st.isHydrated)
            assertTrue(st.isPaired)
            assertTrue(st.modelSummary.freeBytes >= 0L)
            assertTrue(st.modelSummary.usedBytes >= 0L)
        }

        // Unprovisioned offline fixture satisfies OfflineVoiceE2ETest trigger condition
        val unprov = PreviewFixtures.approvalAndUnprovisionedState
        assertEquals(ConnectionMode.OFFLINE, unprov.connection.mode)
        assertFalse(unprov.modelSummary.isVoicePipelineReady)
        assertEquals(1, unprov.pendingApprovals.size)
        assertEquals("Allow Once", unprov.pendingApprovals.first().allowLabel)
        assertEquals("Deny Tool", unprov.pendingApprovals.first().denyLabel)

        // Orchestrator, Providers, and Fleet standalone fixtures
        assertTrue(PreviewFixtures.sampleOrchestratorRuns.isNotEmpty())
        assertTrue(PreviewFixtures.sampleOrchestratorRuns.first().waves.size >= 2)
        assertTrue(PreviewFixtures.sampleProviders.providers.size >= 2)
        assertNotNull(PreviewFixtures.sampleProviders.activeDefault)
        assertTrue(PreviewFixtures.sampleFleet.machines.isNotEmpty())
        assertTrue(PreviewFixtures.settingsDownloadingState.modelStates.isNotEmpty())
    }

    @Test
    fun `T2 F10 PreviewFixtures boundary states and attribution script rules satisfy invariants`() {
        // 1. Unprovisioned offline fixture boundary
        val unprov = PreviewFixtures.approvalAndUnprovisionedState
        assertEquals(ConnectionMode.OFFLINE, unprov.connection.mode)
        assertTrue(unprov.modelSummary.installedIds.isEmpty())
        assertFalse(unprov.modelSummary.isVoicePipelineReady)
        assertEquals(0L, unprov.modelSummary.usedBytes)
        assertTrue(unprov.modelSummary.freeBytes > 0L)
        assertEquals(1, unprov.pendingApprovals.size)
        assertTrue(unprov.pendingApprovals.first().allowLabel.isNotBlank())
        assertTrue(unprov.pendingApprovals.first().denyLabel.isNotBlank())

        // 2. Partial download fraction strictly in (0, 1) + verifying + installed states
        val dl = PreviewFixtures.settingsDownloadingState
        assertEquals(ConnectionMode.OFFLINE, dl.connection.mode)
        val downloadingStates = dl.modelStates.values.filterIsInstance<ModelDownloadState.Downloading>()
        assertTrue("Expected at least one ModelDownloadState.Downloading", downloadingStates.isNotEmpty())
        for (item in downloadingStates) {
            assertTrue("totalBytes must be > 0", item.totalBytes > 0L)
            assertTrue("bytesDownloaded must be in (0, totalBytes)", item.bytesDownloaded in 1L until item.totalBytes)
            val fraction = item.bytesDownloaded.toFloat() / item.totalBytes.toFloat()
            assertTrue("Download fraction=$fraction must be strictly in (0, 1)", fraction > 0f && fraction < 1f)
            assertTrue("fileIndex=${item.fileIndex} must be within 1..${item.fileCount}", item.fileIndex in 1..item.fileCount)
        }
        assertTrue(dl.modelStates.values.any { it is ModelDownloadState.Verifying })
        assertTrue(dl.modelStates.values.any { it is ModelDownloadState.Installed })

        // 3. Runs active fixture boundary (non-empty waves, executors, convergence, harbor, budget)
        val runsActive = PreviewFixtures.runsActiveState
        assertTrue(runsActive.orchestratorRuns.isNotEmpty())
        val run = runsActive.orchestratorRuns.first()
        assertTrue(run.isLive)
        assertTrue(run.waves.isNotEmpty())
        assertTrue(run.executors.isNotEmpty())
        assertNotNull(run.convergence)
        assertTrue(run.convergence!!.scorePercent() in 1..100)
        assertNotNull(run.harborSummary)
        assertNotNull(run.budgetLedger)

        // 4. Listening transcript fixture boundary (active call + partial transcript + interrupted utterance)
        val listening = PreviewFixtures.listeningWithTranscriptState
        assertTrue(listening.offlineCallActive)
        assertTrue(listening.partialTranscript.isNotBlank())
        assertTrue(listening.utterances.any { it.interrupted == 1 })

        // 5. R3 attribution.mjs rule integrity markers
        val repoRoot = resolveRepoRoot()
        val attributionSrc = File(repoRoot, "scripts/lib/attribution.mjs").readText()
        val shaRegex = Regex("""BASELINE\s*=\s*"[0-9a-f]{40}"""")
        val historyRegex = Regex("""HISTORY_START\s*=\s*"[0-9a-f]{40}"""")
        assertTrue("attribution.mjs must pin 40-char BASELINE SHA", shaRegex.containsMatchIn(attributionSrc))
        assertTrue("attribution.mjs must pin 40-char HISTORY_START SHA", historyRegex.containsMatchIn(attributionSrc))
        for (marker in listOf("messageProblems", "identityProblems", "rangeProblems", "SCISSORS", "GIT_FIRST_LINE")) {
            assertTrue("attribution.mjs missing rule marker '$marker'", attributionSrc.contains(marker))
        }
    }

    @Test
    fun `T2 F5 F6 PendingApprovalItem mapping handles ConnectorWriteCardView, SessionApprovalView, and deduplication`() {
        val card = ConnectorWriteCardView(
            id = "cw-1",
            taskId = "task-9",
            connector = "gmail",
            connectorName = "Gmail",
            tool = "send_email",
            what = "Send summary email",
            target = "team@example.com",
            fields = listOf(
                ConnectorCardField("body", "x".repeat(300)),
                ConnectorCardField("estimated_cost", "$0.00"),
                ConnectorCardField("expiration_policy", "24h"),
            ),
            flags = listOf(ConnectorCardFlag("external", "External recipient")),
            hash = "abc123",
            at = 1000L,
            proposal = false,
        )
        val mappedCard = card.toPendingApprovalItem()
        assertEquals("connector_question:cw-1", mappedCard.id)
        assertEquals("Gmail: send_email (team@example.com)", mappedCard.title)
        assertTrue(mappedCard.detail.contains("estimated_cost=$0.00"))
        assertTrue(mappedCard.detail.contains("Warning: External recipient"))
        assertEquals("Approve", mappedCard.allowLabel)
        assertEquals("Deny", mappedCard.denyLabel)

        val sessView = SessionApprovalView(
            sessionId = "sess-1",
            approvalId = "appr-9",
            params = buildJsonObject {
                put(
                    "subject",
                    buildJsonObject {
                        put("kind", "command")
                        put("command", "git status")
                    },
                )
                put(
                    "availableChoices",
                    JsonArray(
                        listOf(
                            buildJsonObject {
                                put("choiceId", "allow_once")
                                put("label", "Allow Once")
                                put("decision", "approved")
                                put("scope", "once")
                            },
                            buildJsonObject {
                                put("choiceId", "deny_always")
                                put("label", "Deny Tool")
                                put("decision", "denied")
                                put("scope", "once")
                            },
                        ),
                    ),
                )
            },
        )
        val mappedSess = sessView.toPendingApprovalItem()
        assertEquals("muse:sess-1:appr-9", mappedSess.id)
        assertEquals("Allow command in thread", mappedSess.title)
        assertEquals("git status", mappedSess.detail)
        assertEquals("allow_once", mappedSess.allowChoiceId)
        assertEquals("Allow Once", mappedSess.allowLabel)
        assertEquals("deny_always", mappedSess.denyChoiceId)
        assertEquals("Deny Tool", mappedSess.denyLabel)

        val sync = CompanionSyncResponse(
            pendingApprovals = listOf(PendingApprovalItem(id = "task:t-dup", title = "Already Mapped")),
            pendingTaskApprovals = listOf(
                PendingTaskApprovalView(taskId = "t-dup", title = "Ignored Duplicate"),
                PendingTaskApprovalView(taskId = "t-new", title = "New Task", reason = "Confirm build"),
            ),
            sessionApprovals = listOf(sessView),
            pendingConnectorApprovals = listOf(card),
            pendingConnectorProposals = listOf(card.copy(id = "cw-2", proposal = true)),
        )
        val all = sync.allPendingApprovals()
        assertEquals(5, all.size)
        assertEquals("Already Mapped", all.first { it.id == "task:t-dup" }.title)
        assertTrue(all.any { it.id == "connector_proposal:cw-2" })
    }

    // ========================================================================
    // F1, F5, F6, F10: Static Source / E2E String Contract / R3 Checks
    // ========================================================================

    @Test
    fun `T1 F5 F6 VoiceCallScreen and screen files preserve all E2E string and semantics contracts`() {
        val repoRoot = resolveRepoRoot()
        val mainJava = File(repoRoot, "apps/android/app/src/main/java/com/ancilla/companion")

        val voiceSrc = readKotlinSourcesUnder(File(mainJava, "ui/call"))
        val requiredVoiceContracts = listOf(
            "Offline voice models not fully provisioned.",
            "Model Manager",
            "Hands-Free",
            "Push to Talk",
            "allowLabel",
            "denyLabel",
        )
        for (token in requiredVoiceContracts) {
            assertTrue("ui/call/*.kt missing E2E contract '$token'", voiceSrc.contains(token))
        }

        val orbSrc = File(mainJava, "ui/components/AncillaOrb.kt").readText()
        assertTrue(orbSrc.contains("Ancilla Halo Emblem"))
        assertTrue(orbSrc.contains("Ancilla Voice Orb:"))

        val threadsSrc = readKotlinSourcesUnder(File(mainJava, "ui/threads"))
        assertTrue(threadsSrc.contains("Orchestrator · "))

        val runsSrc = readKotlinSourcesUnder(File(mainJava, "ui/runs"))
        assertTrue(runsSrc.contains("Refresh orchestrator runs"))

        val settingsSrc = readKotlinSourcesUnder(File(mainJava, "ui/settings"))
        assertTrue(settingsSrc.contains("Refresh desktop providers"))
        assertTrue(settingsSrc.contains("Refresh Tailnet fleet"))
    }

    @Test
    fun `T1 T3 F1 F10 all 7 UI screens and orb declare Compose Previews and Gradle wrapper exists`() {
        val repoRoot = resolveRepoRoot()
        val mainJava = File(repoRoot, "apps/android/app/src/main/java/com/ancilla/companion")

        val singlePreviewFiles = listOf(
            "MainActivity.kt",
            "ui/components/AncillaOrb.kt",
        )
        for (rel in singlePreviewFiles) {
            val file = File(mainJava, rel)
            assertTrue("Missing UI source file $rel", file.isFile)
            assertTrue("Expected @Preview in $rel", file.readText().contains("@Preview"))
        }

        val screenPreviewDirs = listOf(
            "ui/call",
            "ui/threads",
            "ui/runs",
            "ui/pairing",
            "ui/settings",
        )
        for (relDir in screenPreviewDirs) {
            val combined = readKotlinSourcesUnder(File(mainJava, relDir))
            assertTrue("Expected @Preview in $relDir/*.kt", combined.contains("@Preview"))
        }

        // F1: Gradle wrapper for android preview tooling
        assertTrue(File(repoRoot, "apps/android/gradlew").isFile)
        assertTrue(File(repoRoot, "apps/android/gradle/wrapper/gradle-wrapper.properties").isFile)

        // R3: attribution check & build script presence
        val pkgJson = File(repoRoot, "package.json").readText()
        assertTrue(pkgJson.contains("\"attribution:check\""))
        assertTrue(File(repoRoot, "scripts/lib/attribution.mjs").isFile)
        assertTrue(File(repoRoot, "scripts/build-android.sh").isFile)
    }

    @Test
    fun `T2 F1 compose preview matrix covers compact width, font scale, light and dark modes, and valid Gradle wrapper`() {
        val repoRoot = resolveRepoRoot()
        val mainJava = File(repoRoot, "apps/android/app/src/main/java/com/ancilla/companion")
        val allUiSources = readKotlinSourcesUnder(File(mainJava, "ui")) + "\n" +
            File(mainJava, "MainActivity.kt").readText()

        // Compact width <= 360dp coverage
        val widthMatches = Regex("""widthDp\s*=\s*(\d+)""").findAll(allUiSources)
            .mapNotNull { it.groupValues[1].toIntOrNull() }
            .toList()
        assertTrue("Expected @Preview widthDp declarations", widthMatches.isNotEmpty())
        assertTrue(
            "Expected compact widthDp <= 360 preview coverage, found $widthMatches",
            widthMatches.any { it <= 360 },
        )

        // Accessibility font-scale preview coverage
        assertTrue(
            "Expected @PreviewFontScale coverage in UI previews",
            allUiSources.contains("@PreviewFontScale"),
        )

        // Both Dark and Light preview coverage
        assertTrue(
            "Expected dark mode preview coverage (UI_MODE_NIGHT_YES)",
            allUiSources.contains("UI_MODE_NIGHT_YES"),
        )
        assertTrue(
            "Expected light mode preview coverage (UI_MODE_NIGHT_NO)",
            allUiSources.contains("UI_MODE_NIGHT_NO"),
        )

        // Gradle wrapper executability & checksum/URL validation
        val gradlew = File(repoRoot, "apps/android/gradlew")
        assertTrue("gradlew must exist", gradlew.isFile)
        assertTrue("gradlew must be executable", gradlew.canExecute())
        assertTrue("gradlew must be non-empty", gradlew.length() > 0L)

        val wrapperProps = File(repoRoot, "apps/android/gradle/wrapper/gradle-wrapper.properties").readText()
        val distUrlMatch = Regex("""(?m)^distributionUrl=(.+)$""").find(wrapperProps)
        assertNotNull("distributionUrl missing in gradle-wrapper.properties", distUrlMatch)
        assertTrue(distUrlMatch!!.groupValues[1].trim().endsWith(".zip"))

        val shaMatch = Regex("""(?m)^distributionSha256Sum=([0-9a-fA-F]{64})$""").find(wrapperProps)
        assertNotNull("Valid 64-hex distributionSha256Sum missing in gradle-wrapper.properties", shaMatch)
        assertTrue(wrapperProps.contains("validateDistributionUrl=true"))
    }

    @Test
    fun `T3 F9 F10 pairwise cross-check of provider autoProvision, supportsInAppLogin, authState, and activeDefault`() {
        val resp = CompanionProvidersResponse(
            version = "0.48.3",
            activeDefault = PreviewFixtures.sampleProviders.activeDefault,
            providers = listOf(
                CompanionProviderSummary(
                    id = "gemini",
                    displayName = "Gemini CLI",
                    installed = true,
                    autoProvision = true,
                    supportsInAppLogin = true,
                    authState = "authenticated",
                    planTier = "Google AI Ultra",
                ),
                CompanionProviderSummary(
                    id = "claude",
                    displayName = "Claude Code",
                    installed = false,
                    autoProvision = true,
                    supportsInAppLogin = true,
                    authState = "unauthenticated",
                ),
                CompanionProviderSummary(
                    id = "codex",
                    displayName = "Codex CLI",
                    installed = true,
                    autoProvision = false,
                    supportsInAppLogin = false,
                    authState = "missing-key",
                ),
            ),
        )
        val active = resp.providers.first { it.id == resp.activeDefault?.providerId }
        assertEquals("authenticated", active.authState)
        assertValidSignedInBadge(
            SettingsStatusFormatters.providerBadgeLabel(active),
            expectedPlanTier = "Google AI Ultra",
        )

        val autoProv = resp.providers.first { !it.installed && it.autoProvision }
        assertEquals("Ready to connect", SettingsStatusFormatters.providerBadgeLabel(autoProv))

        val missingKey = resp.providers.first { it.authState == "missing-key" }
        assertEquals("Sign in required", SettingsStatusFormatters.providerBadgeLabel(missingKey))
    }
}
