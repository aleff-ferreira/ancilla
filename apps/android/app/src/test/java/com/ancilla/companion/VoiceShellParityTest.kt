package com.ancilla.companion

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.lerp
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.ConnectionSnapshot
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.core.voice.VoiceDiagnosticsSnapshot
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.VoiceLevelSmoother
import com.ancilla.companion.ui.call.ComposerActionMode
import com.ancilla.companion.ui.call.clampOutgoingTurnText
import com.ancilla.companion.ui.call.isShellCommandPrefix
import com.ancilla.companion.ui.call.resolveComposerActionMode
import com.ancilla.companion.ui.call.resolveComposerPlaceholder
import com.ancilla.companion.ui.call.resolveLinkedOrchestratorRun
import com.ancilla.companion.ui.call.resolvePromptChevronStyle
import com.ancilla.companion.ui.call.resolveVoiceComposerModelLabel
import com.ancilla.companion.ui.call.shouldAcceptSubmission
import com.ancilla.companion.ui.pairing.canSubmitJsonPairing
import com.ancilla.companion.ui.pairing.canSubmitManualPairing
import com.ancilla.companion.ui.pairing.normalizePairCodeInput
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaDarkColors
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import com.ancilla.companion.ui.threads.formatOrchestratorBadgeText
import com.ancilla.companion.ui.threads.resolveOrchestratorBadgeStyle
import com.ancilla.companion.ui.threads.resolveSessionStatusStyle
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceShellParityTest {

    @Test
    fun `isShellCommandPrefix detects non-empty bang prefix and ignores bare or mid-string bang`() {
        assertTrue(isShellCommandPrefix("!ls"))
        assertTrue(isShellCommandPrefix("! git status"))
        assertTrue(isShellCommandPrefix("!pwd\n"))

        assertFalse(isShellCommandPrefix(""))
        assertFalse(isShellCommandPrefix("!"))
        assertFalse(isShellCommandPrefix("!   "))
        assertFalse(isShellCommandPrefix("  !ls"))
        assertFalse(isShellCommandPrefix("hello !world"))
    }

    @Test
    fun `resolveComposerActionMode transitions cleanly between SEND, STOP, and BUSY`() {
        // Non-blank draft always prefers SEND even during SPEAKING or THINKING
        for (callState in VoiceProtocol.CallState.entries) {
            assertEquals(
                ComposerActionMode.SEND,
                resolveComposerActionMode(
                    draftText = "follow-up",
                    callState = callState,
                    streamingAssistantText = "streaming",
                ),
            )
        }

        // Blank draft while speaking or streaming assistant reply shows STOP
        assertEquals(
            ComposerActionMode.STOP,
            resolveComposerActionMode(
                draftText = "   ",
                callState = VoiceProtocol.CallState.SPEAKING,
                streamingAssistantText = "",
            ),
        )
        assertEquals(
            ComposerActionMode.STOP,
            resolveComposerActionMode(
                draftText = "",
                callState = VoiceProtocol.CallState.LISTENING,
                streamingAssistantText = "partial reply",
            ),
        )

        // Blank draft while thinking (and no streaming text) shows BUSY
        assertEquals(
            ComposerActionMode.BUSY,
            resolveComposerActionMode(
                draftText = "",
                callState = VoiceProtocol.CallState.THINKING,
                streamingAssistantText = "",
            ),
        )

        // Idle or listening with blank draft shows disabled SEND
        assertEquals(
            ComposerActionMode.SEND,
            resolveComposerActionMode(
                draftText = "",
                callState = VoiceProtocol.CallState.IDLE,
                streamingAssistantText = "",
            ),
        )
        assertEquals(
            ComposerActionMode.SEND,
            resolveComposerActionMode(
                draftText = "",
                callState = VoiceProtocol.CallState.LISTENING,
                streamingAssistantText = "",
            ),
        )
    }

    @Test
    fun `resolveComposerPlaceholder follows Android capability hierarchy`() {
        assertEquals(
            "Queue a follow-up for Ancilla...",
            resolveComposerPlaceholder(
                assistantName = "Ancilla",
                isComposerRunning = true,
                isOrchestratorLinked = true,
                connectionMode = ConnectionMode.OFFLINE,
            ),
        )
        assertEquals(
            "Message Nova in orchestrated thread...",
            resolveComposerPlaceholder(
                assistantName = "Nova",
                isComposerRunning = false,
                isOrchestratorLinked = true,
                connectionMode = ConnectionMode.LAN,
            ),
        )
        assertEquals(
            "Ask Ancilla offline...",
            resolveComposerPlaceholder(
                assistantName = "",
                isComposerRunning = false,
                isOrchestratorLinked = false,
                connectionMode = ConnectionMode.OFFLINE,
            ),
        )
        assertEquals(
            "Ask Ancilla or type a message...",
            resolveComposerPlaceholder(
                assistantName = "Ancilla",
                isComposerRunning = false,
                isOrchestratorLinked = false,
                connectionMode = ConnectionMode.REMOTE,
            ),
        )
    }

    @Test
    fun `resolveLinkedOrchestratorRun matches selectedSessionId or museSession only when live`() {
        val liveRun = OrchestratorRunSummary(
            runId = "run_live",
            sessionId = "sess_1",
            status = "running",
            wave = 2,
            maxWaves = 4,
        )
        val completedRun = OrchestratorRunSummary(
            runId = "run_done",
            sessionId = "sess_2",
            status = "completed",
            wave = 3,
            maxWaves = 3,
        )

        val viaMuseSession = PreviewFixtures.pairedVoiceEmptyState.copy(
            activeConversationId = "cv_1",
            conversations = listOf(ConversationMeta(id = "cv_1", title = "Work", museSession = "sess_1")),
            selectedSessionId = null,
            orchestratorRuns = listOf(completedRun, liveRun),
        )
        assertEquals("run_live", resolveLinkedOrchestratorRun(viaMuseSession)?.runId)

        val viaSelectedSession = viaMuseSession.copy(
            conversations = listOf(ConversationMeta(id = "cv_1", title = "Work", museSession = null)),
            selectedSessionId = "sess_1",
        )
        assertEquals("run_live", resolveLinkedOrchestratorRun(viaSelectedSession)?.runId)

        val completedOnly = viaSelectedSession.copy(selectedSessionId = "sess_2")
        assertNull(resolveLinkedOrchestratorRun(completedOnly))

        val unrelated = viaSelectedSession.copy(selectedSessionId = "sess_other")
        assertNull(resolveLinkedOrchestratorRun(unrelated))

        // Blank/empty session IDs must never match unlinked runs with default sessionId = ""
        val blankRun = OrchestratorRunSummary(
            runId = "run_blank",
            sessionId = "",
            status = "running",
            wave = 1,
            maxWaves = 2,
        )
        val blankSelectedState = viaSelectedSession.copy(
            selectedSessionId = "",
            conversations = listOf(ConversationMeta(id = "cv_1", title = "Work", museSession = "")),
            orchestratorRuns = listOf(blankRun, liveRun),
        )
        assertNull(resolveLinkedOrchestratorRun(blankSelectedState))

        val whitespaceSelectedNullMuse = blankSelectedState.copy(
            selectedSessionId = "   ",
            conversations = listOf(ConversationMeta(id = "cv_1", title = "Work", museSession = null)),
        )
        assertNull(resolveLinkedOrchestratorRun(whitespaceSelectedNullMuse))

        val blankSelectedFallsBackToMuseSession = blankSelectedState.copy(
            selectedSessionId = "  ",
            conversations = listOf(ConversationMeta(id = "cv_1", title = "Work", museSession = "sess_1")),
        )
        assertEquals("run_live", resolveLinkedOrchestratorRun(blankSelectedFallsBackToMuseSession)?.runId)
    }

    @Test
    fun `clampOutgoingTurnText and shouldAcceptSubmission enforce MAX_TEXT_CHARS surrogate safety and 400ms dedupe`() {
        assertNull(clampOutgoingTurnText(""))
        assertNull(clampOutgoingTurnText("   \n\t  "))
        assertEquals("hello", clampOutgoingTurnText("  hello  "))

        val oversized = "a".repeat(VoiceProtocol.MAX_TEXT_CHARS + 250)
        val clamped = clampOutgoingTurnText(oversized)
        assertNotNull(clamped)
        assertEquals(VoiceProtocol.MAX_TEXT_CHARS, clamped!!.length)

        // Surrogate pair straddling MAX_TEXT_CHARS must not leave an unpaired high surrogate
        val straddlingEmoji = "a".repeat(VoiceProtocol.MAX_TEXT_CHARS - 1) + "\uD83D\uDE80"
        val surrogateSafe = clampOutgoingTurnText(straddlingEmoji)
        assertNotNull(surrogateSafe)
        assertEquals(VoiceProtocol.MAX_TEXT_CHARS - 1, surrogateSafe!!.length)
        assertFalse(Character.isHighSurrogate(surrogateSafe.last()))

        val intactEmoji = "a".repeat(VoiceProtocol.MAX_TEXT_CHARS - 2) + "\uD83D\uDE80" + "z"
        val keptEmoji = clampOutgoingTurnText(intactEmoji)
        assertEquals("a".repeat(VoiceProtocol.MAX_TEXT_CHARS - 2) + "\uD83D\uDE80", keptEmoji)

        assertFalse(shouldAcceptSubmission("   ", null, 0L, 1_000L))
        assertFalse(shouldAcceptSubmission("ping", "ping", 1_000L, 1_399L))
        assertTrue(shouldAcceptSubmission("ping", "ping", 1_000L, 1_400L))
        assertTrue(shouldAcceptSubmission("pong", "ping", 1_000L, 1_050L))
    }

    @Test
    fun `resolveVoiceComposerModelLabel picks connected desktop model or offline local LLM with clean ellipsis`() {
        val connected = CompanionUiState(
            connection = ConnectionSnapshot(mode = ConnectionMode.LAN),
            activeDesktopModel = "gemini-2.5-pro-experimental-long",
            voiceDiagnostics = VoiceDiagnosticsSnapshot(activeLlmLabel = "Qwen3 0.6B"),
        )
        val connectedLabel = resolveVoiceComposerModelLabel(connected)
        assertEquals("gemini-2.5-pro-ex…", connectedLabel)
        assertTrue(connectedLabel.length <= 18)

        val offline = connected.copy(
            connection = ConnectionSnapshot(mode = ConnectionMode.OFFLINE),
        )
        assertEquals("Qwen3 0.6B", resolveVoiceComposerModelLabel(offline))

        val longOffline = offline.copy(
            voiceDiagnostics = VoiceDiagnosticsSnapshot(activeLlmLabel = "Qwen3 0.6B (LiteRT-LM)"),
        )
        val offlineLabel = resolveVoiceComposerModelLabel(longOffline)
        assertEquals("Qwen3 0.6B (LiteR…", offlineLabel)
        assertTrue(offlineLabel.length <= 18)
    }

    @Test
    fun `resolveConnectionBadgePalette uses semantic ok cyber warn tokens and passes WCAG AA in Dark and Light`() {
        for ((schemeName, colors) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            val lan = resolveConnectionBadgePalette(ConnectionMode.LAN, colors)
            assertEquals("LAN", lan.label)
            assertEquals(colors.ok, lan.dotColor)
            assertEquals(colors.okText, lan.textColor)

            val remote = resolveConnectionBadgePalette(ConnectionMode.REMOTE, colors)
            assertEquals("Remote", remote.label)
            assertEquals(colors.cyber, remote.dotColor)
            assertEquals(colors.cyberText, remote.textColor)

            val connecting = resolveConnectionBadgePalette(ConnectionMode.CONNECTING, colors)
            assertEquals("Connecting", connecting.label)
            assertEquals(colors.warn, connecting.dotColor)
            assertEquals(colors.warnText, connecting.textColor)

            val offline = resolveConnectionBadgePalette(ConnectionMode.OFFLINE, colors)
            assertEquals("Offline", offline.label)
            assertEquals(colors.fgSubtle, offline.dotColor)
            assertEquals(colors.fgMuted, offline.textColor)

            for (mode in ConnectionMode.entries) {
                val style = resolveConnectionBadgePalette(mode, colors)
                val ratio = contrastRatio(style.textColor, style.bgColor)
                assertTrue(
                    "$schemeName badge ${style.label} contrast $ratio must be >= 4.5",
                    ratio >= 4.5,
                )
            }
        }
    }

    @Test
    fun `threads session status and orchestrator badge helpers preserve contracts and WCAG AA contrast`() {
        val liveRun = PreviewFixtures.threadsPopulatedState.orchestratorRuns.first()
        val completedRun = liveRun.copy(
            status = "completed",
            convergence = OrchestratorConvergenceSummary(score = 92.0, status = "converged"),
        )
        val failedRun = liveRun.copy(
            status = "failed",
            convergence = null,
        )

        assertEquals("Orchestrator · LIVE W2/4 · 86%", formatOrchestratorBadgeText(liveRun))
        assertEquals("Orchestrator · Completed · 92%", formatOrchestratorBadgeText(completedRun))
        assertEquals("Orchestrator · Failed", formatOrchestratorBadgeText(failedRun))
        assertTrue(formatOrchestratorBadgeText(liveRun).startsWith("Orchestrator · "))

        for ((schemeName, colors) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            val runningStatus = resolveSessionStatusStyle("running", colors)
            assertTrue(runningStatus.isRunning)
            assertEquals("Running", runningStatus.label)
            assertEquals(colors.cyberText, runningStatus.textColor)
            assertTrue(
                "$schemeName running status on bgRaised contrast must be >= 4.5",
                contrastRatio(runningStatus.textColor, colors.bgRaised) >= 4.5,
            )

            val idleStatus = resolveSessionStatusStyle("idle", colors)
            assertFalse(idleStatus.isRunning)
            assertEquals("Idle", idleStatus.label)
            assertTrue(
                "$schemeName idle status on bgRaised contrast must be >= 4.5",
                contrastRatio(idleStatus.textColor, colors.bgRaised) >= 4.5,
            )

            for (run in listOf(liveRun, completedRun, failedRun)) {
                val badge = resolveOrchestratorBadgeStyle(run, colors)
                val ratio = contrastRatio(badge.contentColor, badge.containerColor)
                assertTrue(
                    "$schemeName badge '${badge.text}' contrast $ratio must be >= 4.5",
                    ratio >= 4.5,
                )
            }
        }
    }

    @Test
    fun `pairing validation and normalization helpers enforce busy and non-blank constraints`() {
        assertTrue(canSubmitManualPairing(busy = false, serverUrl = "https://192.168.1.42:37701", pairCode = "ABCD-EFGH"))
        assertFalse(canSubmitManualPairing(busy = true, serverUrl = "https://192.168.1.42:37701", pairCode = "ABCD-EFGH"))
        assertFalse(canSubmitManualPairing(busy = false, serverUrl = "   ", pairCode = "ABCD-EFGH"))
        assertFalse(canSubmitManualPairing(busy = false, serverUrl = "https://192.168.1.42:37701", pairCode = ""))

        assertTrue(canSubmitJsonPairing(busy = false, qrJson = """{"v":1}"""))
        assertFalse(canSubmitJsonPairing(busy = true, qrJson = """{"v":1}"""))
        assertFalse(canSubmitJsonPairing(busy = false, qrJson = " \n "))

        assertEquals("ABCD-1234", normalizePairCodeInput("abcd-1234"))
    }

    @Test
    fun `migrated pill and prompt well text pairs pass WCAG AA contrast in Dark and Light`() {
        fun assertSchemePairs(name: String, colors: AncillaExtendedColors) {
            val pairs = listOf(
                "brandText/brandSoft" to (colors.brandText to colors.brandSoft.compositeOver(colors.bgRaised)),
                "cyberText/cyberSoft" to (colors.cyberText to colors.cyberSoft.compositeOver(colors.bgRaised)),
                "ionText/ionSoft" to (colors.ionText to colors.ionSoft.compositeOver(colors.bgRaised)),
                "okText/okSoft" to (colors.okText to colors.okSoft.compositeOver(colors.bgRaised)),
                "warnText/warnSoft" to (colors.warnText to colors.warnSoft.compositeOver(colors.bgRaised)),
                "dangerText/dangerSoft" to (colors.dangerText to colors.dangerSoft.compositeOver(colors.bgRaised)),
                "brandFg/brand" to (colors.brandFg to colors.brand),
                "fgInverse/bgInverse" to (colors.fgInverse to colors.bgInverse),
                "fg/bgSunken" to (colors.fg to colors.bgSunken),
                "fgMuted/bgSidebar" to (colors.fgMuted to colors.bgSidebar),
            )
            for ((label, pair) in pairs) {
                val ratio = contrastRatio(pair.first, pair.second)
                assertTrue("$name $label contrast $ratio must be >= 4.5", ratio >= 4.5)
            }
        }
        assertSchemePairs("Dark", AncillaDarkExtendedColors)
        assertSchemePairs("Light", AncillaLightExtendedColors)
    }

    @Test
    fun `prompt well chevron states and End Call button pass WCAG AA contrast in Dark and Light`() {
        val themes = listOf(
            Triple("Dark", AncillaDarkExtendedColors, AncillaDarkColors.onError),
            Triple("Light", AncillaLightExtendedColors, AncillaLightColors.onError),
        )
        val chevronStates = listOf(
            "shell_prefix" to (true to false),
            "orchestrator_linked" to (false to true),
            "default" to (false to false),
        )

        for ((themeName, colors, onErrorColor) in themes) {
            val wellTopSurface = if (colors.isDark) {
                lerp(colors.bgRaised, colors.bgSunken, 0.78f)
            } else {
                lerp(colors.bgRaised, colors.bgSunken, 0.04f)
            }
            val wellBottomSurface = if (colors.isDark) {
                lerp(colors.bgRaised, colors.bgSunken, 0.62f)
            } else {
                lerp(colors.bgRaised, colors.bgSunken, 0.04f)
            }
            val surfaces = listOf(
                "bgSunken" to colors.bgSunken,
                "bgRaised" to colors.bgRaised,
                "wellTop" to wellTopSurface,
                "wellBottom" to wellBottomSurface,
            )

            for ((stateName, flags) in chevronStates) {
                val style = resolvePromptChevronStyle(
                    isShellPrefix = flags.first,
                    isOrchestratorLinked = flags.second,
                    colors = colors,
                )
                assertTrue(
                    "$themeName chevron $stateName alpha ${style.backgroundColor.alpha} must remain translucent",
                    style.backgroundColor.alpha < 0.25f,
                )
                for ((surfaceName, surface) in surfaces) {
                    val compositedBg = style.backgroundColor.compositeOver(surface)
                    val ratio = contrastRatio(style.contentColor, compositedBg)
                    assertTrue(
                        "$themeName chevron $stateName on $surfaceName contrast $ratio must be >= 4.5",
                        ratio >= 4.5,
                    )
                }
            }

            val endCallRatio = contrastRatio(onErrorColor, colors.danger)
            assertTrue(
                "$themeName End Call onError on danger contrast $endCallRatio must be >= 4.5",
                endCallRatio >= 4.5,
            )
        }
    }

    @Test
    fun `smoothBandsStep rises cleanly on active energy and drops to exact zero on sustained silence`() {
        val prev = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT) { 0f }
        val target = floatArrayOf(0.8f, 0.4f, 0.9f, 0.2f, 0.5f, 0.1f, 0.6f, 0.3f)
        val attacked = VoiceLevelSmoother.smoothBandsStep(prev, target)
        for (i in target.indices) {
            assertTrue("Attack must advance toward target at band $i", attacked[i] > 0f && attacked[i] <= target[i])
        }
        var decayed = attacked
        repeat(40) {
            decayed = VoiceLevelSmoother.smoothBandsStep(decayed, FloatArray(8))
        }
        assertTrue("Sustained silence must decay smoothly to exact 0f", decayed.all { it == 0f })
    }

    private fun relativeLuminance(color: Color): Double {
        fun linearize(channel: Float): Double {
            val c = channel.toDouble()
            return if (c <= 0.04045) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * linearize(color.red) +
            0.7152 * linearize(color.green) +
            0.0722 * linearize(color.blue)
    }

    private fun contrastRatio(foreground: Color, background: Color): Double {
        val l1 = relativeLuminance(foreground)
        val l2 = relativeLuminance(background)
        val lighter = max(l1, l2)
        val darker = min(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }
}
