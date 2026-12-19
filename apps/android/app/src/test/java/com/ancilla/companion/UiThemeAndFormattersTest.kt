package com.ancilla.companion

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.ui.VoiceLevelSmoother
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.AncillaOrbToneMode
import com.ancilla.companion.ui.components.AvatarMood
import com.ancilla.companion.ui.components.HEX_DIE_PATH_DATA
import com.ancilla.companion.ui.components.HEX_RIPPLE_PATH_DATA
import com.ancilla.companion.ui.components.INNER_GATE_LATTICE_DATA
import com.ancilla.companion.ui.components.RollingDigitsPolicy
import com.ancilla.companion.ui.components.SOMA_COLLAR_PATH_DATA
import com.ancilla.companion.ui.components.SOMA_CORE_PATH_DATA
import com.ancilla.companion.ui.components.SYNAPSE_ARMS
import com.ancilla.companion.ui.components.VoiceOrbState
import com.ancilla.companion.ui.components.buildOrbitGradientStops
import com.ancilla.companion.ui.components.computeSynapticAnimationState
import com.ancilla.companion.ui.components.resolveAvatarMood
import com.ancilla.companion.ui.components.resolveDiePalette
import com.ancilla.companion.ui.components.resolveOrbPanelPalette
import com.ancilla.companion.ui.components.resolveSafeLineHeightSp
import com.ancilla.companion.ui.components.resolveVoiceOrbState
import com.ancilla.companion.ui.components.staticSynapticAnimationState
import com.ancilla.companion.ui.theme.AncillaDarkColors
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.LocalAncillaColors
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors
import com.ancilla.companion.ui.theme.orbColorsForHue
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class UiThemeAndFormattersTest {

    @Test
    fun `orbColorsForHue maps default desktop hue 232 to signature cyan-indigo`() {
        val defaultColors = orbColorsForHue(232, glow = 60)
        assertEquals(AncillaPalette.LuminousCyan, defaultColors.orbCore)
        assertEquals(AncillaPalette.ElectricIndigo, defaultColors.orbHalo)
        assertEquals(0.6f, defaultColors.glowIntensity, 0.001f)
    }

    @Test
    fun `orbColorsForHue handles negative and wrapped hues cleanly`() {
        val wrapped = orbColorsForHue(hue = -40, glow = 150)
        val positive = orbColorsForHue(hue = 320, glow = 100)
        assertEquals(positive.orbCore, wrapped.orbCore)
        assertEquals(1.0f, wrapped.glowIntensity, 0.001f)
    }

    @Test
    fun `VoiceLevelSmoother clamps RMS and enforces speaking floor`() {
        assertEquals(0f, VoiceLevelSmoother.normalizeRms(0f, speaking = false), 0.001f)
        assertEquals(0.18f, VoiceLevelSmoother.normalizeRms(0f, speaking = true), 0.001f)
        assertEquals(1.0f, VoiceLevelSmoother.normalizeRms(5f, speaking = true), 0.001f)

        val attack = VoiceLevelSmoother.smoothStep(0f, 1f)
        val decay = VoiceLevelSmoother.smoothStep(1f, 0f)
        assertTrue("Attack should rise faster than decay drops", attack > (1f - decay))
    }

    @Test
    fun `VoiceLevelSmoother guards NaN and Infinity without poisoning state`() {
        val nonFinite = listOf(Float.NaN, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY)
        for (bad in nonFinite) {
            assertEquals(0f, VoiceLevelSmoother.normalizeRms(bad, speaking = false), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.normalizeRms(bad, speaking = true), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.smoothStep(bad, 0f), 0.0001f)
            assertEquals(0f, VoiceLevelSmoother.smoothStep(bad, bad), 0.0001f)

            val fromHalf = VoiceLevelSmoother.smoothStep(0.5f, bad)
            assertTrue("smoothStep(0.5f, $bad) must be finite", fromHalf.isFinite())
            assertEquals(0.40f, fromHalf, 0.001f)

            val toHalf = VoiceLevelSmoother.smoothStep(bad, 0.5f)
            assertTrue("smoothStep($bad, 0.5f) must be finite", toHalf.isFinite())
            assertEquals(0.29f, toHalf, 0.001f)
        }
    }

    @Test
    fun `pcm16LeRms handles empty and peak signals accurately`() {
        assertEquals(0f, VoiceLevelSmoother.pcm16LeRms(ByteArray(0)), 0.001f)
        // Little-endian 16384 (~0.5 amplitude)
        val pcm = byteArrayOf(0x00, 0x40, 0x00, 0x40)
        assertEquals(0.5f, VoiceLevelSmoother.pcm16LeRms(pcm), 0.01f)
    }

    @Test
    fun `AncillaFormatters formats bytes, relative times, and thread titles cleanly`() {
        assertEquals("0 B", AncillaFormatters.formatBytes(0L))
        assertEquals("512 KB", AncillaFormatters.formatBytes(512L * 1024L))
        assertEquals("73.0 MB", AncillaFormatters.formatBytes(73L * 1024L * 1024L))
        assertEquals("2.50 GB", AncillaFormatters.formatBytes((2.5 * 1024 * 1024 * 1024).toLong()))

        val now = 1_764_200_000_000L
        assertEquals("Just now", AncillaFormatters.formatRelativeTime(now - 20_000L, now))
        assertEquals("5m ago", AncillaFormatters.formatRelativeTime(now - 5 * 60_000L, now))
        assertEquals("3h ago", AncillaFormatters.formatRelativeTime(now - 3 * 3_600_000L, now))
        assertEquals("Yesterday", AncillaFormatters.formatRelativeTime(now - 26 * 3_600_000L, now))

        assertEquals("Main Conversation", AncillaFormatters.humanConversationTitle("default", ""))
        assertEquals("Thread 135f8c51", AncillaFormatters.humanConversationTitle("cv_135f8c51f7c6", ""))
        assertEquals("Coffee Notes", AncillaFormatters.humanConversationTitle("cv_135f8c51", "Coffee Notes"))
    }

    @Test
    fun `dark and light extended color tokens pass WCAG AA text contrast on all surfaces and soft fills`() {
        assertSame(LocalAncillaColors, LocalAncillaExtendedColors)

        fun verifyScheme(name: String, colors: AncillaExtendedColors) {
            val surfaces = listOf(
                "bg" to colors.bg,
                "bgRaised" to colors.bgRaised,
                "bgSunken" to colors.bgSunken,
                "bgSidebar" to colors.bgSidebar,
            )
            val textTokens = listOf(
                "fg" to colors.fg,
                "fgMuted" to colors.fgMuted,
                "fgSubtle" to colors.fgSubtle,
                "brandText" to colors.brandText,
                "cyberText" to colors.cyberText,
                "ionText" to colors.ionText,
                "warnText" to colors.warnText,
                "dangerText" to colors.dangerText,
                "okText" to colors.okText,
                "accentText" to colors.accentText,
                "amberWarning" to colors.amberWarning,
            )
            for ((sName, bg) in surfaces) {
                for ((tName, fg) in textTokens) {
                    val ratio = contrastRatio(fg, bg)
                    assertTrue(
                        "$name $tName on $sName contrast $ratio must be >= 4.5",
                        ratio >= 4.5,
                    )
                }
            }

            assertTrue(
                "$name brandFg on brand must be >= 4.5",
                contrastRatio(colors.brandFg, colors.brand) >= 4.5,
            )
            assertTrue(
                "$name fgInverse on bgInverse must be >= 4.5",
                contrastRatio(colors.fgInverse, colors.bgInverse) >= 4.5,
            )
            assertTrue(
                "$name onAmberContainer on amberContainer must be >= 4.5",
                contrastRatio(colors.onAmberContainer, colors.amberContainer) >= 4.5,
            )

            val softPairs = listOf(
                "brandText/brandSoft" to (colors.brandText to compositeOver(colors.brandSoft, colors.bgRaised)),
                "cyberText/cyberSoft" to (colors.cyberText to compositeOver(colors.cyberSoft, colors.bgRaised)),
                "ionText/ionSoft" to (colors.ionText to compositeOver(colors.ionSoft, colors.bgRaised)),
                "warnText/warnSoft" to (colors.warnText to compositeOver(colors.warnSoft, colors.bgRaised)),
                "dangerText/dangerSoft" to (colors.dangerText to compositeOver(colors.dangerSoft, colors.bgRaised)),
                "okText/okSoft" to (colors.okText to compositeOver(colors.okSoft, colors.bgRaised)),
            )
            for ((pairName, pair) in softPairs) {
                val ratio = contrastRatio(pair.first, pair.second)
                assertTrue(
                    "$name $pairName over bgRaised contrast $ratio must be >= 4.5",
                    ratio >= 4.5,
                )
            }
        }

        verifyScheme("Dark", AncillaDarkExtendedColors)
        verifyScheme("Light", AncillaLightExtendedColors)
    }

    @Test
    fun `material3 dark and light color schemes pass WCAG AA contrast on primary containers and surfaces`() {
        val schemes = listOf(
            "Dark" to AncillaDarkColors,
            "Light" to AncillaLightColors,
        )
        for ((name, scheme) in schemes) {
            val pairs = listOf(
                "onPrimary/primary" to (scheme.onPrimary to scheme.primary),
                "onSecondary/secondary" to (scheme.onSecondary to scheme.secondary),
                "onTertiary/tertiary" to (scheme.onTertiary to scheme.tertiary),
                "onError/error" to (scheme.onError to scheme.error),
                "onPrimaryContainer/primaryContainer" to (scheme.onPrimaryContainer to scheme.primaryContainer),
                "onSecondaryContainer/secondaryContainer" to (scheme.onSecondaryContainer to scheme.secondaryContainer),
                "onTertiaryContainer/tertiaryContainer" to (scheme.onTertiaryContainer to scheme.tertiaryContainer),
                "onErrorContainer/errorContainer" to (scheme.onErrorContainer to scheme.errorContainer),
                "onSurface/surface" to (scheme.onSurface to scheme.surface),
                "onBackground/background" to (scheme.onBackground to scheme.background),
                "onSurfaceVariant/surfaceContainerHighest" to (scheme.onSurfaceVariant to scheme.surfaceContainerHighest),
                "inverseOnSurface/inverseSurface" to (scheme.inverseOnSurface to scheme.inverseSurface),
            )
            for ((label, pair) in pairs) {
                val ratio = contrastRatio(pair.first, pair.second)
                assertTrue("$name M3 $label contrast $ratio must be >= 4.5", ratio >= 4.5)
            }
        }
        // Light mode interactive accent readability on white surface
        assertTrue(contrastRatio(AncillaLightColors.primary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.secondary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.tertiary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.error, AncillaLightColors.surface) >= 4.5)
    }

    @Test
    fun `orbit gradient stops and motion constants match theme css specification`() {
        for ((name, scheme) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            val stops = buildOrbitGradientStops(scheme)
            assertEquals("$name orbit must have 15 stops", 15, stops.size)
            assertEquals(0f, stops.first().first, 0.0001f)
            assertEquals(1f, stops.last().first, 0.0001f)
            assertEquals(scheme.orbitBase, stops.first().second)
            assertEquals(scheme.orbitBase, stops.last().second)

            val crest1 = stops.first { it.first == 88f / 360f }
            val crest2 = stops.first { it.first == 268f / 360f }
            assertEquals(scheme.orbitCrest, crest1.second)
            assertEquals(scheme.orbitCrest, crest2.second)

            for (i in 1 until stops.size) {
                assertTrue(
                    "$name stop $i must be strictly monotonic",
                    stops[i].first > stops[i - 1].first,
                )
            }
        }

        assertEquals(4200, AncillaMotion.DurOrbitComposerMs)
        assertEquals(3800, AncillaMotion.DurOrbitOrchestratorMs)
        assertEquals(3900, AncillaMotion.DurOrbitRunCardMs)
        assertEquals(320, AncillaMotion.DurDigitsMs)
        assertEquals(700L, AncillaMotion.DurDigitsCooldownMs)
        assertEquals(180, AncillaMotion.DurSwapMs)
        assertEquals(13f, AncillaRadii.promptWell.value, 0.01f)
        assertEquals(20f, AncillaRadii.composerOuter.value, 0.01f)
    }

    @Test
    fun `rolling digits policy respects numeric direction and 700ms cooldown`() {
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("10", "9"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("9", "10"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("12", "12"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("abc", "def"),
        )

        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 0L, reducedMotion = false))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 699L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 700L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 1500L, reducedMotion = false))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 1500L, reducedMotion = true))
    }

    @Test
    fun `voice orb state and synaptic die geometry match sourced tsx specification`() {
        assertEquals(
            VoiceOrbState.IDLE,
            resolveVoiceOrbState(VoiceProtocol.CallState.IDLE, isCallActive = false, isMuted = false),
        )
        assertEquals(
            VoiceOrbState.LISTENING,
            resolveVoiceOrbState(VoiceProtocol.CallState.LISTENING, isCallActive = true, isMuted = false),
        )
        assertEquals(
            VoiceOrbState.THINKING,
            resolveVoiceOrbState(VoiceProtocol.CallState.THINKING, isCallActive = true, isMuted = false),
        )
        assertEquals(
            VoiceOrbState.SPEAKING,
            resolveVoiceOrbState(VoiceProtocol.CallState.SPEAKING, isCallActive = true, isMuted = false),
        )
        assertEquals(
            VoiceOrbState.ERROR,
            resolveVoiceOrbState(VoiceProtocol.CallState.LISTENING, isCallActive = true, isMuted = true),
        )
        assertEquals(
            VoiceOrbState.ERROR,
            resolveVoiceOrbState(VoiceProtocol.CallState.IDLE, isCallActive = false, isMuted = false, hasError = true),
        )

        assertEquals(6, SYNAPSE_ARMS.size)
        assertEquals(listOf(2, 5), SYNAPSE_ARMS.filter { it.inward }.map { it.id })
        assertEquals(listOf(0, 1, 3, 4), SYNAPSE_ARMS.filter { !it.inward }.map { it.id })
        assertEquals(6, SYNAPSE_ARMS.map { it.endX to it.endY }.toSet().size)
        assertTrue(HEX_DIE_PATH_DATA.startsWith("M 16 3.2"))
        assertTrue(HEX_RIPPLE_PATH_DATA.startsWith("M 16 5.2"))
        assertTrue(INNER_GATE_LATTICE_DATA.startsWith("M 16 7.8"))
        assertTrue(SOMA_COLLAR_PATH_DATA.startsWith("M 16 11.2"))
        assertTrue(SOMA_CORE_PATH_DATA.startsWith("M 16 12.6"))
    }

    @Test
    fun `light bargeInCoral and tertiary pass WCAG AA contrast on sunken and container surfaces`() {
        val bargeInOnSunken = contrastRatio(
            AncillaLightExtendedColors.bargeInCoral,
            AncillaLightExtendedColors.bgSunken,
        )
        val bargeInOnHigh = contrastRatio(
            AncillaLightExtendedColors.bargeInCoral,
            AncillaLightColors.surfaceContainerHigh,
        )
        assertTrue("Light bargeInCoral on bgSunken ($bargeInOnSunken) must be >= 4.5", bargeInOnSunken >= 4.5)
        assertTrue(
            "Light bargeInCoral on surfaceContainerHigh ($bargeInOnHigh) must be >= 4.5",
            bargeInOnHigh >= 4.5,
        )

        val tertiaryOnContainer = contrastRatio(
            AncillaLightColors.tertiary,
            AncillaLightColors.surfaceContainer,
        )
        val onTertiaryContrast = contrastRatio(
            AncillaLightColors.onTertiary,
            AncillaLightColors.tertiary,
        )
        assertTrue(
            "Light tertiary on surfaceContainer ($tertiaryOnContainer) must be >= 4.5",
            tertiaryOnContainer >= 4.5,
        )
        assertTrue(
            "Light onTertiary on tertiary ($onTertiaryContrast) must be >= 4.5",
            onTertiaryContrast >= 4.5,
        )
        assertEquals(Color(0xFF606AC5), AncillaLightExtendedColors.ion)
    }

    @Test
    fun `resolveSafeLineHeightSp avoids NaN for Unspecified, Bold-only, and em styles`() {
        val styles = listOf(
            TextStyle.Default,
            TextStyle(fontWeight = FontWeight.Bold),
            TextStyle(lineHeight = 1.4.em),
            TextStyle(fontSize = 16.sp, lineHeight = 1.4.em),
            TextStyle(fontSize = 1.2.em, lineHeight = 1.4.em),
        )
        for (style in styles) {
            val resolved = resolveSafeLineHeightSp(style)
            assertTrue("Resolved lineHeight must be .sp for $style", resolved.isSp)
            assertTrue("Resolved lineHeight value must be finite for $style", resolved.value.isFinite())
            assertTrue("Resolved lineHeight value must be > 0 for $style", resolved.value > 0f)
        }
        assertEquals(22.4f, resolveSafeLineHeightSp(TextStyle(fontSize = 16.sp, lineHeight = 1.4.em)).value, 0.01f)
        assertEquals(18.2f, resolveSafeLineHeightSp(TextStyle.Default).value, 0.01f)
    }

    @Test
    fun `rolling digits policy parses unit-suffixed and comma-formatted numbers`() {
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("42ms", "10ms"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Up,
            RollingDigitsPolicy.resolveDirection("10ms", "42ms"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("1,234", "999"),
        )
        assertEquals(
            RollingDigitsPolicy.RollDirection.Down,
            RollingDigitsPolicy.resolveDirection("-5%", "-10%"),
        )
    }

    @Test
    fun `resolveDiePalette respects custom orbColorsForHue in SYNAPTIC mode`() {
        val customHue = orbColorsForHue(hue = 120, glow = 60, isDark = true)
        val palette = resolveDiePalette(
            extended = customHue,
            toneMode = AncillaOrbToneMode.SYNAPTIC,
            avatarHue = 232,
        )
        assertEquals(customHue.orbPulse, palette.brand)
        assertEquals(customHue.orbCore, palette.cyber)
        assertEquals(customHue.orbHalo, palette.ion)

        val defaultPalette = resolveDiePalette(
            extended = AncillaDarkExtendedColors,
            toneMode = AncillaOrbToneMode.SYNAPTIC,
            avatarHue = 232,
        )
        assertEquals(AncillaDarkExtendedColors.brand, defaultPalette.brand)
        assertEquals(AncillaDarkExtendedColors.cyber, defaultPalette.cyber)
        assertEquals(AncillaDarkExtendedColors.ion, defaultPalette.ion)
    }

    @Test
    fun `resolveOrbPanelPalette titleColor passes WCAG AA against bgSunken and bgRaised for all states in Dark and Light`() {
        data class OrbCase(
            val label: String,
            val orbState: VoiceOrbState,
            val hasError: Boolean,
            val isMuted: Boolean,
            val isCallActive: Boolean,
            val isBargeIn: Boolean = false,
            val expectedTitle: String,
        )

        val cases = listOf(
            OrbCase(
                label = "IDLE (inactive)",
                orbState = VoiceOrbState.IDLE,
                hasError = false,
                isMuted = false,
                isCallActive = false,
                expectedTitle = "Voice Ready",
            ),
            OrbCase(
                label = "IDLE (call active)",
                orbState = VoiceOrbState.IDLE,
                hasError = false,
                isMuted = false,
                isCallActive = true,
                expectedTitle = "Call Active",
            ),
            OrbCase(
                label = "LISTENING",
                orbState = VoiceOrbState.LISTENING,
                hasError = false,
                isMuted = false,
                isCallActive = true,
                expectedTitle = "Listening",
            ),
            OrbCase(
                label = "THINKING",
                orbState = VoiceOrbState.THINKING,
                hasError = false,
                isMuted = false,
                isCallActive = true,
                expectedTitle = "Thinking",
            ),
            OrbCase(
                label = "SPEAKING",
                orbState = VoiceOrbState.SPEAKING,
                hasError = false,
                isMuted = false,
                isCallActive = true,
                expectedTitle = "Speaking",
            ),
            OrbCase(
                label = "ERROR (hasError)",
                orbState = VoiceOrbState.ERROR,
                hasError = true,
                isMuted = false,
                isCallActive = false,
                expectedTitle = "Voice Error",
            ),
            OrbCase(
                label = "ERROR (isMuted + callActive)",
                orbState = VoiceOrbState.ERROR,
                hasError = false,
                isMuted = true,
                isCallActive = true,
                expectedTitle = "Muted",
            ),
            OrbCase(
                label = "ERROR (state only)",
                orbState = VoiceOrbState.ERROR,
                hasError = false,
                isMuted = false,
                isCallActive = false,
                expectedTitle = "Voice Error",
            ),
            OrbCase(
                label = "BARGE_IN",
                orbState = VoiceOrbState.LISTENING,
                hasError = false,
                isMuted = false,
                isCallActive = true,
                isBargeIn = true,
                expectedTitle = "Interrupted",
            ),
        )

        for ((schemeName, colors) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            for (c in cases) {
                val palette = resolveOrbPanelPalette(
                    orbState = c.orbState,
                    hasError = c.hasError,
                    isMuted = c.isMuted,
                    isCallActive = c.isCallActive,
                    extended = colors,
                    isBargeIn = c.isBargeIn,
                )
                assertEquals("$schemeName ${c.label} title", c.expectedTitle, palette.title)

                val contrastSunken = contrastRatio(palette.titleColor, colors.bgSunken)
                val contrastRaised = contrastRatio(palette.titleColor, colors.bgRaised)
                assertTrue(
                    "$schemeName ${c.label} titleColor on bgSunken contrast $contrastSunken must be >= 4.5",
                    contrastSunken >= 4.5,
                )
                assertTrue(
                    "$schemeName ${c.label} titleColor on bgRaised contrast $contrastRaised must be >= 4.5",
                    contrastRaised >= 4.5,
                )
            }

            // Ensure non-text accent tokens remain vibrant for orb core / borders
            assertEquals(
                colors.danger,
                resolveOrbPanelPalette(VoiceOrbState.ERROR, hasError = true, isMuted = false, isCallActive = false, extended = colors).accentColor,
            )
            assertEquals(
                colors.danger,
                resolveOrbPanelPalette(VoiceOrbState.ERROR, hasError = false, isMuted = true, isCallActive = true, extended = colors).accentColor,
            )
            assertEquals(
                colors.cyber,
                resolveOrbPanelPalette(VoiceOrbState.THINKING, hasError = false, isMuted = false, isCallActive = true, extended = colors).accentColor,
            )
            assertEquals(
                colors.cyber,
                resolveOrbPanelPalette(VoiceOrbState.SPEAKING, hasError = false, isMuted = false, isCallActive = true, extended = colors).accentColor,
            )
            assertEquals(
                colors.brand,
                resolveOrbPanelPalette(VoiceOrbState.LISTENING, hasError = false, isMuted = false, isCallActive = true, extended = colors).accentColor,
            )
        }
    }

    @Test
    fun resolveAvatarMoodAndUnifiedSynapticClockReflectStateAndReducedMotionGating() {
        assertEquals(AvatarMood.idle, resolveAvatarMood(VoiceOrbState.IDLE, isCallActive = false))
        assertEquals(AvatarMood.working, resolveAvatarMood(VoiceOrbState.THINKING, isCallActive = true))
        assertEquals(AvatarMood.attention, resolveAvatarMood(VoiceOrbState.LISTENING, isCallActive = true))
        assertEquals(AvatarMood.attention, resolveAvatarMood(VoiceOrbState.SPEAKING, isCallActive = true, isBargeIn = true))
        assertEquals(AvatarMood.delight, resolveAvatarMood(VoiceOrbState.SPEAKING, isCallActive = true))
        assertEquals(AvatarMood.concern, resolveAvatarMood(VoiceOrbState.ERROR, isCallActive = false))
        assertEquals(AvatarMood.asleep, resolveAvatarMood(VoiceOrbState.IDLE, isCallActive = false, isMuted = true))

        val liveA = computeSynapticAnimationState(clockSec = 0.75f, speedMultiplier = 1f)
        val liveB = computeSynapticAnimationState(clockSec = 1.65f, speedMultiplier = 1f)
        assertTrue(liveA.isLive)
        assertTrue(liveA.showDynamicLayers)
        assertEquals(SYNAPSE_ARMS.size, liveA.armImpulses.size)
        assertFalse(liveA.traceClock == liveB.traceClock)

        val reducedStatic = staticSynapticAnimationState(previewSnapshot = false)
        assertFalse(reducedStatic.isLive)
        assertFalse(reducedStatic.showDynamicLayers)
        assertTrue(reducedStatic.armImpulses.all { it == 0f })

        val previewStatic = staticSynapticAnimationState(previewSnapshot = true)
        assertTrue(previewStatic.isLive)
        assertTrue(previewStatic.showDynamicLayers)

        val scratch = staticSynapticAnimationState(previewSnapshot = false)
        com.ancilla.companion.ui.components.computeSynapticAnimationStateInto(clockSec = 0.75f, speedMultiplier = 1f, out = scratch)
        assertEquals(liveA.traceClock, scratch.traceClock, 0.0001f)
        assertEquals(liveA.corePhase, scratch.corePhase, 0.0001f)
    }

    @Test
    fun darkAndLightExtendedColorsExposeOpticalRimAoAndGlassTokensWithTimingBounds() {
        assertTrue(AncillaDarkExtendedColors.rimTop.alpha > 0f)
        assertTrue(AncillaDarkExtendedColors.rimBorder.alpha > 0f)
        assertTrue(AncillaDarkExtendedColors.aoContact.alpha > 0f)
        assertTrue(AncillaDarkExtendedColors.glassBg.alpha > 0f)
        assertTrue(AncillaDarkExtendedColors.warnGlow.alpha > 0f)

        assertTrue(AncillaLightExtendedColors.rimTop.alpha > 0f)
        assertTrue(AncillaLightExtendedColors.rimBorder.alpha > 0f)
        assertTrue(AncillaLightExtendedColors.aoContact.alpha > 0f)
        assertTrue(AncillaLightExtendedColors.glassBg.alpha > 0f)
        assertTrue(AncillaLightExtendedColors.warnGlow.alpha > 0f)

        assertTrue(AncillaMotion.DurDisclosureMs in 150..400)
        assertTrue(AncillaMotion.DurPlanStepMs > AncillaMotion.DurDisclosureMs)
    }

    private fun compositeOver(foreground: Color, background: Color): Color {
        val a = foreground.alpha
        val invA = 1f - a
        return Color(
            red = foreground.red * a + background.red * invA,
            green = foreground.green * a + background.green * invA,
            blue = foreground.blue * a + background.blue * invA,
            alpha = 1f,
        )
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
