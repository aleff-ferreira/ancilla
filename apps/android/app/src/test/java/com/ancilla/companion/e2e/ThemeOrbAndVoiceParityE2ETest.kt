package com.ancilla.companion.e2e

import androidx.compose.ui.graphics.Color
import com.ancilla.companion.core.model.AvatarConfig
import com.ancilla.companion.core.model.AvatarForm
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.core.voice.VoiceEngineEvent
import com.ancilla.companion.ui.VoiceLevelSmoother
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.AncillaOrbitDefaults
import com.ancilla.companion.ui.components.RollingDigitsPolicy
import com.ancilla.companion.ui.components.buildOrbitGradientStops
import com.ancilla.companion.ui.theme.AncillaDarkColors
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightPalette
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaShapes
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTypography
import com.ancilla.companion.ui.theme.hslColor
import com.ancilla.companion.ui.theme.orbColorsForHue
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/**
 * Tier 1 & Tier 2 Opaque-Box Parity Suite covering:
 * - F2: AMAZONIA WORKS Theme & Design Tokens + WCAG AA contrast math
 * - F3: Motion & reduced-motion / timing token invariants
 * - F4: Synaptic Silicon Neural Orb hue/glow derivation & voice reactive smoothing
 * - F5: VoiceProtocol client/server framing, MAX_TEXT_CHARS, audio frames & malformed inputs
 * - F6: AncillaFormatters & SessionSummary resolution helpers
 */
class ThemeOrbAndVoiceParityE2ETest {

    private fun linearizeChannel(c: Float): Double {
        val d = c.toDouble().coerceIn(0.0, 1.0)
        return if (d <= 0.04045) d / 12.92 else ((d + 0.055) / 1.055).pow(2.4)
    }

    private fun relativeLuminance(color: Color): Double =
        0.2126 * linearizeChannel(color.red) +
            0.7152 * linearizeChannel(color.green) +
            0.0722 * linearizeChannel(color.blue)

    private fun compositeOver(fg: Color, bg: Color): Color {
        val a = fg.alpha.coerceIn(0f, 1f)
        val invA = 1f - a
        return Color(
            red = (fg.red * a + bg.red * invA).coerceIn(0f, 1f),
            green = (fg.green * a + bg.green * invA).coerceIn(0f, 1f),
            blue = (fg.blue * a + bg.blue * invA).coerceIn(0f, 1f),
            alpha = 1f,
        )
    }

    private fun contrastRatio(fg: Color, bg: Color): Double {
        val l1 = relativeLuminance(fg)
        val l2 = relativeLuminance(bg)
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    // ========================================================================
    // F2: Theme Palette, WCAG Contrast, Typography, Shapes
    // ========================================================================

    @Test
    fun `T1 F2 dark surface hierarchy progresses monotonically in luminance`() {
        val lumPure = relativeLuminance(AncillaPalette.PureBlack)
        val lumVoid = relativeLuminance(AncillaPalette.ObsidianVoid)
        val lumSlate = relativeLuminance(AncillaPalette.DeepSlate)
        val lumLow = relativeLuminance(AncillaPalette.SurfaceLow)
        val lumMid = relativeLuminance(AncillaPalette.SurfaceMid)
        val lumHigh = relativeLuminance(AncillaPalette.SurfaceHigh)
        val lumHighest = relativeLuminance(AncillaPalette.SurfaceHighest)

        assertTrue("lumPure=$lumPure < lumVoid=$lumVoid", lumPure < lumVoid)
        assertTrue("lumVoid=$lumVoid < lumSlate=$lumSlate", lumVoid < lumSlate)
        assertTrue("lumSlate=$lumSlate <= lumLow=$lumLow", lumSlate <= lumLow)
        assertTrue("lumLow=$lumLow < lumMid=$lumMid", lumLow < lumMid)
        assertTrue("lumMid=$lumMid < lumHigh=$lumHigh", lumMid < lumHigh)
        assertTrue("lumHigh=$lumHigh < lumHighest=$lumHighest", lumHigh < lumHighest)
    }

    @Test
    fun `T1 F2 semantic accent and ink pairs satisfy WCAG AA 4_5 contrast against dark surfaces`() {
        val darkSurfaces = listOf(
            AncillaPalette.ObsidianVoid,
            AncillaPalette.DeepSlate,
            AncillaPalette.SurfaceLow,
            AncillaPalette.SurfaceMid,
            AncillaPalette.SurfaceHigh,
        )
        for (bg in darkSurfaces) {
            assertTrue("InkPrimary on $bg", contrastRatio(AncillaPalette.InkPrimary, bg) >= 4.5)
            assertTrue("InkMuted on $bg", contrastRatio(AncillaPalette.InkMuted, bg) >= 4.5)
            assertTrue("LuminousCyan on $bg", contrastRatio(AncillaPalette.LuminousCyan, bg) >= 4.5)
            assertTrue("ElectricIndigo on $bg", contrastRatio(AncillaPalette.ElectricIndigo, bg) >= 4.5)
            assertTrue("BioEmerald on $bg", contrastRatio(AncillaPalette.BioEmerald, bg) >= 4.5)
            assertTrue("CoralRed on $bg", contrastRatio(AncillaPalette.CoralRed, bg) >= 4.5)
            assertTrue("AmberWarning on $bg", contrastRatio(AncillaPalette.AmberWarning, bg) >= 4.5)
        }
    }

    @Test
    fun `T1 F2 paired on-container and on-accent tokens satisfy WCAG AA 4_5 contrast`() {
        val pairs = listOf(
            AncillaPalette.OnCyan to AncillaPalette.LuminousCyan,
            AncillaPalette.CyanTint to AncillaPalette.CyanDeep,
            AncillaPalette.OnIndigo to AncillaPalette.ElectricIndigo,
            AncillaPalette.IndigoTint to AncillaPalette.IndigoDeep,
            AncillaPalette.OnEmerald to AncillaPalette.BioEmerald,
            AncillaPalette.EmeraldTint to AncillaPalette.EmeraldDeep,
            AncillaPalette.OnCoral to AncillaPalette.CoralRed,
            AncillaPalette.CoralTint to AncillaPalette.CoralDeep,
            AncillaPalette.OnAmberContainer to AncillaPalette.AmberContainer,
        )
        for ((fg, bg) in pairs) {
            assertTrue(
                "Contrast ratio for $fg on $bg must be >= 4.5",
                contrastRatio(fg, bg) >= 4.5,
            )
        }
    }

    @Test
    fun `T1 F2 typography scale maintains readable hierarchy and tabular numbers on telemetry styles`() {
        assertTrue(AncillaTypography.displaySmall.fontSize > AncillaTypography.headlineMedium.fontSize)
        assertTrue(AncillaTypography.headlineMedium.fontSize > AncillaTypography.headlineSmall.fontSize)
        assertTrue(AncillaTypography.headlineSmall.fontSize > AncillaTypography.titleLarge.fontSize)
        assertTrue(AncillaTypography.titleLarge.fontSize > AncillaTypography.titleMedium.fontSize)
        assertTrue(AncillaTypography.titleMedium.fontSize > AncillaTypography.titleSmall.fontSize)
        assertTrue(AncillaTypography.bodyLarge.fontSize > AncillaTypography.bodyMedium.fontSize)
        assertTrue(AncillaTypography.bodyMedium.fontSize > AncillaTypography.bodySmall.fontSize)

        assertEquals("tnum", AncillaTypography.bodySmall.fontFeatureSettings)
        assertEquals("tnum", AncillaTypography.labelLarge.fontFeatureSettings)
        assertEquals("tnum", AncillaTypography.labelMedium.fontFeatureSettings)
        assertEquals("tnum", AncillaTypography.labelSmall.fontFeatureSettings)
        assertEquals("tnum", AncillaTextStyles.numericMono.fontFeatureSettings)
        assertEquals("tnum", AncillaTextStyles.metricHero.fontFeatureSettings)
        assertTrue(AncillaTextStyles.metricHero.fontSize > AncillaTextStyles.numericMono.fontSize)
    }

    @Test
    fun `T1 F2 shapes and extended color defaults are properly initialized`() {
        assertNotNull(AncillaShapes.extraSmall)
        assertNotNull(AncillaShapes.small)
        assertNotNull(AncillaShapes.medium)
        assertNotNull(AncillaShapes.large)
        assertNotNull(AncillaShapes.extraLarge)

        val defaults = AncillaExtendedColors()
        assertEquals(AncillaPalette.LuminousCyan, defaults.orbCore)
        assertEquals(AncillaPalette.ElectricIndigo, defaults.orbHalo)
        assertEquals(AncillaPalette.BioEmerald, defaults.orbPulse)
        assertEquals(AncillaPalette.AmberWarning, defaults.amberWarning)
        assertEquals(AncillaPalette.CoralRed, defaults.bargeInCoral)
        assertEquals(0.6f, defaults.glowIntensity, 0.0001f)
    }

    @Test
    fun `T2 F2 light palette, InkSubtle, soft fills, and M3 ColorScheme pairs satisfy WCAG AA contrast`() {
        // Light surface hierarchy luminance bounds (Raised >= Canvas > Sidebar >= Sunken >= SurfaceHigh > SurfaceHighest)
        val lumRaised = relativeLuminance(AncillaLightPalette.Raised)
        val lumCanvas = relativeLuminance(AncillaLightPalette.Canvas)
        val lumSidebar = relativeLuminance(AncillaLightPalette.Sidebar)
        val lumSunken = relativeLuminance(AncillaLightPalette.Sunken)
        val lumHigh = relativeLuminance(AncillaLightPalette.SurfaceHigh)
        val lumHighest = relativeLuminance(AncillaLightPalette.SurfaceHighest)
        assertTrue(lumRaised > lumCanvas)
        assertTrue(lumCanvas > lumSidebar)
        assertTrue(lumSidebar >= lumSunken)
        assertTrue(lumSunken > lumHigh)
        assertTrue(lumHigh > lumHighest)

        // AncillaPalette.InkSubtle must satisfy >= 4.5:1 on all dark surfaces
        val darkSurfaces = listOf(
            AncillaPalette.ObsidianVoid,
            AncillaPalette.DeepSlate,
            AncillaPalette.SurfaceLow,
            AncillaPalette.SurfaceMid,
            AncillaPalette.SurfaceHigh,
        )
        for (bg in darkSurfaces) {
            assertTrue(
                "InkSubtle on $bg contrast=${contrastRatio(AncillaPalette.InkSubtle, bg)}",
                contrastRatio(AncillaPalette.InkSubtle, bg) >= 4.5,
            )
        }

        // Light extended text tokens >= 4.5:1 across all light surfaces
        val lightSurfaces = listOf(
            "bg" to AncillaLightExtendedColors.bg,
            "bgRaised" to AncillaLightExtendedColors.bgRaised,
            "bgSunken" to AncillaLightExtendedColors.bgSunken,
            "bgSidebar" to AncillaLightExtendedColors.bgSidebar,
        )
        val lightTextTokens = listOf(
            "fg" to AncillaLightExtendedColors.fg,
            "fgMuted" to AncillaLightExtendedColors.fgMuted,
            "fgSubtle" to AncillaLightExtendedColors.fgSubtle,
            "brandText" to AncillaLightExtendedColors.brandText,
            "cyberText" to AncillaLightExtendedColors.cyberText,
            "ionText" to AncillaLightExtendedColors.ionText,
            "warnText" to AncillaLightExtendedColors.warnText,
            "dangerText" to AncillaLightExtendedColors.dangerText,
            "okText" to AncillaLightExtendedColors.okText,
            "accentText" to AncillaLightExtendedColors.accentText,
        )
        for ((sName, bg) in lightSurfaces) {
            for ((tName, fg) in lightTextTokens) {
                val ratio = contrastRatio(fg, bg)
                assertTrue("Light $tName on $sName contrast=$ratio must be >= 4.5", ratio >= 4.5)
            }
        }

        // Alpha-composited soft pill fills over bgRaised >= 4.5:1 in both Dark and Light
        for ((mode, ext) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            val softPairs = listOf(
                "brand" to (ext.brandText to compositeOver(ext.brandSoft, ext.bgRaised)),
                "cyber" to (ext.cyberText to compositeOver(ext.cyberSoft, ext.bgRaised)),
                "ion" to (ext.ionText to compositeOver(ext.ionSoft, ext.bgRaised)),
                "warn" to (ext.warnText to compositeOver(ext.warnSoft, ext.bgRaised)),
                "danger" to (ext.dangerText to compositeOver(ext.dangerSoft, ext.bgRaised)),
                "ok" to (ext.okText to compositeOver(ext.okSoft, ext.bgRaised)),
            )
            for ((label, pair) in softPairs) {
                val ratio = contrastRatio(pair.first, pair.second)
                assertTrue("$mode $label soft pill contrast=$ratio must be >= 4.5", ratio >= 4.5)
            }
        }

        // Material 3 Dark and Light ColorScheme contrast pairs >= 4.5:1
        for ((mode, scheme) in listOf("Dark" to AncillaDarkColors, "Light" to AncillaLightColors)) {
            val m3Pairs = listOf(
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
            for ((label, pair) in m3Pairs) {
                val ratio = contrastRatio(pair.first, pair.second)
                assertTrue("$mode M3 $label contrast=$ratio must be >= 4.5", ratio >= 4.5)
            }
        }
        assertTrue(contrastRatio(AncillaLightColors.primary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.secondary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.tertiary, AncillaLightColors.surface) >= 4.5)
        assertTrue(contrastRatio(AncillaLightColors.error, AncillaLightColors.surface) >= 4.5)
    }

    @Test
    fun `T2 F2 orbColorsForHue light mode handles deadband, wrapped hues, glow clamping, and non-text contrast`() {
        // Signature deadband (226..238) maps to Light extended cyber/ion/brand with >= 3.0:1 non-text contrast
        for (h in 226..238) {
            val sig = orbColorsForHue(hue = h, glow = 60, isDark = false)
            assertFalse(sig.isDark)
            assertEquals(AncillaLightExtendedColors.cyber, sig.orbCore)
            assertEquals(AncillaLightExtendedColors.ion, sig.orbHalo)
            assertEquals(AncillaLightExtendedColors.brand, sig.orbPulse)
            for (c in listOf(sig.orbCore, sig.orbHalo, sig.orbPulse)) {
                assertTrue(contrastRatio(c, AncillaLightPalette.Canvas) >= 3.0)
                assertTrue(contrastRatio(c, AncillaLightPalette.Raised) >= 3.0)
                assertTrue(contrastRatio(c, AncillaLightPalette.Sunken) >= 3.0)
            }
        }

        // Full 0..360 sweep produces finite opaque colors and exact wraparound equivalence
        for (hue in 0..360 step 15) {
            val colors = orbColorsForHue(hue = hue, glow = 60, isDark = false)
            for (c in listOf(colors.orbCore, colors.orbHalo, colors.orbPulse)) {
                assertTrue(c.red.isFinite() && c.red in 0f..1f)
                assertTrue(c.green.isFinite() && c.green in 0f..1f)
                assertTrue(c.blue.isFinite() && c.blue in 0f..1f)
                assertEquals(1f, c.alpha, 0.0001f)
            }
        }
        assertEquals(orbColorsForHue(320, 60, isDark = false), orbColorsForHue(-40, 60, isDark = false))
        assertEquals(orbColorsForHue(0, 60, isDark = false), orbColorsForHue(-360, 60, isDark = false))
        assertEquals(orbColorsForHue(0, 60, isDark = false), orbColorsForHue(360, 60, isDark = false))
        assertEquals(orbColorsForHue(45, 60, isDark = false), orbColorsForHue(405, 60, isDark = false))

        // Boundary cool/violet hues in light mode preserve >= 3.0:1 non-text contrast on Canvas & Raised
        for (hue in listOf(-40, 240, 270, 300, 320)) {
            val c = orbColorsForHue(hue = hue, glow = 60, isDark = false)
            for (swatch in listOf(c.orbCore, c.orbHalo, c.orbPulse)) {
                assertTrue(
                    "Light orb hue=$hue contrast on Canvas=${contrastRatio(swatch, AncillaLightPalette.Canvas)} < 3.0",
                    contrastRatio(swatch, AncillaLightPalette.Canvas) >= 3.0,
                )
                assertTrue(
                    "Light orb hue=$hue contrast on Raised=${contrastRatio(swatch, AncillaLightPalette.Raised)} < 3.0",
                    contrastRatio(swatch, AncillaLightPalette.Raised) >= 3.0,
                )
            }
        }

        // Glow clamping [20, 100] -> [0.2f, 1.0f] in light mode
        assertEquals(0.2f, orbColorsForHue(232, glow = -100, isDark = false).glowIntensity, 0.0001f)
        assertEquals(0.2f, orbColorsForHue(232, glow = 0, isDark = false).glowIntensity, 0.0001f)
        assertEquals(0.2f, orbColorsForHue(232, glow = 20, isDark = false).glowIntensity, 0.0001f)
        assertEquals(0.75f, orbColorsForHue(232, glow = 75, isDark = false).glowIntensity, 0.0001f)
        assertEquals(1.0f, orbColorsForHue(232, glow = 100, isDark = false).glowIntensity, 0.0001f)
        assertEquals(1.0f, orbColorsForHue(232, glow = 999, isDark = false).glowIntensity, 0.0001f)
    }

    // ========================================================================
    // F3: Motion Tokens, Orbit Gradient Stops, RollingDigits & Bounds
    // ========================================================================

    @Test
    fun `T1 F3 motion springs and tween specs expose valid damping stiffness and easing`() {
        assertTrue(AncillaMotion.SpatialSnappy.dampingRatio in 0.5f..1.0f)
        assertTrue(AncillaMotion.SpatialGentle.dampingRatio in 0.5f..1.0f)
        assertTrue(AncillaMotion.BargeInSnap.stiffness > AncillaMotion.SpatialSnappy.stiffness)
        assertTrue(AncillaMotion.SpatialSnappy.stiffness > AncillaMotion.SpatialGentle.stiffness)
        assertEquals(AncillaMotion.SpatialGentle.dampingRatio, AncillaMotion.SpatialGentleSize.dampingRatio, 0.0001f)
        assertEquals(160, AncillaMotion.EffectsFast.durationMillis)
        assertEquals(0f, AncillaMotion.StandardEasing.transform(0f), 0.0001f)
        assertEquals(1f, AncillaMotion.StandardEasing.transform(1f), 0.0001f)
        assertTrue(AncillaMotion.StandardEasing.transform(0.5f) in 0.0f..1.0f)
    }

    @Test
    fun `T2 F3 AncillaOrbitDefaults and buildOrbitGradientStops maintain 15-stop monotonicity and twin crests`() {
        assertEquals(1.75f, AncillaOrbitDefaults.DefaultStrokeWidth.value, 0.001f)
        assertEquals(35f, AncillaOrbitDefaults.PreviewFreezeDegrees, 0.001f)
        assertEquals(0f, AncillaOrbitDefaults.ReducedMotionDegrees, 0.001f)

        for ((mode, scheme) in listOf("Dark" to AncillaDarkExtendedColors, "Light" to AncillaLightExtendedColors)) {
            val stops = buildOrbitGradientStops(scheme)
            assertEquals("$mode orbit must expose 15 stops", 15, stops.size)
            assertEquals(0f, stops.first().first, 0.0001f)
            assertEquals(1f, stops.last().first, 0.0001f)
            assertEquals(scheme.orbitBase, stops.first().second)
            assertEquals(scheme.orbitBase, stops.last().second)

            val crest1 = stops.first { it.first == 88f / 360f }
            val crest2 = stops.first { it.first == 268f / 360f }
            assertEquals(scheme.orbitCrest, crest1.second)
            assertEquals(scheme.orbitCrest, crest2.second)

            val midTrough = stops.first { it.first == 160f / 360f }
            assertEquals(scheme.orbitBase, midTrough.second)

            for (i in stops.indices) {
                val (pos, color) = stops[i]
                assertTrue("$mode stop $i position=$pos out of [0,1]", pos in 0f..1f)
                assertTrue(color.red.isFinite() && color.red in 0f..1f)
                assertTrue(color.green.isFinite() && color.green in 0f..1f)
                assertTrue(color.blue.isFinite() && color.blue in 0f..1f)
                assertTrue(color.alpha.isFinite() && color.alpha in 0f..1f)
                if (i > 0) {
                    assertTrue("$mode stop $i not strictly monotonic", pos > stops[i - 1].first)
                }
            }
        }
    }

    @Test
    fun `T2 F3 RollingDigitsPolicy enforces 700ms cooldown, reduced-motion suppression, and direction boundaries`() {
        assertEquals(700L, AncillaMotion.DurDigitsCooldownMs)

        // Cooldown boundary: < 700ms suppressed, >= 700ms allowed when reducedMotion = false
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = -1L, reducedMotion = false))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 0L, reducedMotion = false))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 699L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 700L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 701L, reducedMotion = false))
        assertTrue(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = Long.MAX_VALUE, reducedMotion = false))

        // Reduced-motion always suppresses animation regardless of elapsed time
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 0L, reducedMotion = true))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 700L, reducedMotion = true))
        assertFalse(RollingDigitsPolicy.shouldAnimate(elapsedSinceLastMs = 60_000L, reducedMotion = true))

        // Direction boundaries
        assertEquals(RollingDigitsPolicy.RollDirection.Down, RollingDigitsPolicy.resolveDirection("10", "9"))
        assertEquals(RollingDigitsPolicy.RollDirection.Down, RollingDigitsPolicy.resolveDirection(" 1 ", " 0 "))
        assertEquals(RollingDigitsPolicy.RollDirection.Down, RollingDigitsPolicy.resolveDirection("0", "-1"))
        assertEquals(RollingDigitsPolicy.RollDirection.Up, RollingDigitsPolicy.resolveDirection("9", "10"))
        assertEquals(RollingDigitsPolicy.RollDirection.Up, RollingDigitsPolicy.resolveDirection("12", "12"))
        assertEquals(RollingDigitsPolicy.RollDirection.Up, RollingDigitsPolicy.resolveDirection("", "5"))
        assertEquals(RollingDigitsPolicy.RollDirection.Up, RollingDigitsPolicy.resolveDirection("abc", "def"))
    }

    @Test
    fun `T2 F3 AncillaMotion durations, radii, and cubic Bezier easings preserve bounds and monotonicity`() {
        assertTrue(AncillaMotion.DurMicroMs < AncillaMotion.DurSwapMs)
        assertTrue(AncillaMotion.DurSwapMs < AncillaMotion.DurFillMs)
        assertTrue(AncillaMotion.DurFillMs < AncillaMotion.DurCollapseMs)
        assertTrue(AncillaMotion.DurCollapseMs < AncillaMotion.DurDigitsMs)
        assertTrue(AncillaMotion.DurDigitsMs < AncillaMotion.DurSheenMs)
        assertTrue(AncillaMotion.DurSheenMs < AncillaMotion.DurBreatheMs)
        assertTrue(AncillaMotion.DurBreatheMs < AncillaMotion.DurOrbitOrchestratorMs)
        assertTrue(AncillaMotion.DurOrbitOrchestratorMs < AncillaMotion.DurOrbitRunCardMs)
        assertTrue(AncillaMotion.DurOrbitRunCardMs < AncillaMotion.DurOrbitComposerMs)

        assertTrue(AncillaRadii.chip < AncillaRadii.phaseCapsule)
        assertTrue(AncillaRadii.phaseCapsule < AncillaRadii.promptWell)
        assertTrue(AncillaRadii.promptWell < AncillaRadii.runCard)
        assertTrue(AncillaRadii.runCard < AncillaRadii.composerOuter)

        val easings = listOf(
            "StandardEasing" to AncillaMotion.StandardEasing,
            "EaseOut" to AncillaMotion.EaseOut,
            "EaseInOut" to AncillaMotion.EaseInOut,
            "EaseDrawer" to AncillaMotion.EaseDrawer,
            "EaseDigits" to AncillaMotion.EaseDigits,
        )
        for ((name, easing) in easings) {
            assertEquals("$name(0f)", 0f, easing.transform(0f), 0.0001f)
            assertEquals("$name(1f)", 1f, easing.transform(1f), 0.0001f)
            val s25 = easing.transform(0.25f)
            val s50 = easing.transform(0.50f)
            val s75 = easing.transform(0.75f)
            assertTrue("$name monotonic 0.25=$s25 < 0.50=$s50 < 0.75=$s75", s25 in 0f..1f && s50 in s25..1f && s75 in s50..1f)
        }
    }

    // ========================================================================
    // F4: Neural Orb Hue / Glow Derivation & VoiceLevelSmoother
    // ========================================================================

    @Test
    fun `T1 F4 orbColorsForHue covers 0 to 360 degree sweep with finite saturated colors`() {
        for (hue in 0..360 step 15) {
            val colors = orbColorsForHue(hue = hue, glow = 60)
            for (c in listOf(colors.orbCore, colors.orbHalo, colors.orbPulse)) {
                assertTrue("Red finite at hue=$hue", c.red.isFinite() && c.red in 0f..1f)
                assertTrue("Green finite at hue=$hue", c.green.isFinite() && c.green in 0f..1f)
                assertTrue("Blue finite at hue=$hue", c.blue.isFinite() && c.blue in 0f..1f)
                assertEquals(1f, c.alpha, 0.0001f)
                assertTrue(
                    "Orb colors must remain legible on ObsidianVoid at hue=$hue (contrast=${contrastRatio(c, AncillaPalette.ObsidianVoid)})",
                    contrastRatio(c, AncillaPalette.ObsidianVoid) >= 3.0,
                )
            }
        }
    }

    @Test
    fun `T2 F4 orbColorsForHue handles signature deadband, negative wraparound, and glow clamping`() {
        // Deadband around 232 (+/- 6) maps to signature Ancilla colors
        for (h in 226..238) {
            val sig = orbColorsForHue(hue = h, glow = 60)
            assertEquals(AncillaPalette.LuminousCyan, sig.orbCore)
            assertEquals(AncillaPalette.ElectricIndigo, sig.orbHalo)
            assertEquals(AncillaPalette.BioEmerald, sig.orbPulse)
        }
        // Outside deadband diverges from signature defaults
        assertNotEquals(AncillaPalette.LuminousCyan, orbColorsForHue(120, 60).orbCore)

        // Wraparound equivalence
        assertEquals(orbColorsForHue(320, 60), orbColorsForHue(-40, 60))
        assertEquals(orbColorsForHue(0, 60), orbColorsForHue(-360, 60))
        assertEquals(orbColorsForHue(0, 60), orbColorsForHue(360, 60))
        assertEquals(orbColorsForHue(45, 60), orbColorsForHue(405, 60))

        // Glow clamped strictly to [20, 100] -> [0.2f, 1.0f]
        assertEquals(0.2f, orbColorsForHue(232, glow = -100).glowIntensity, 0.0001f)
        assertEquals(0.2f, orbColorsForHue(232, glow = 0).glowIntensity, 0.0001f)
        assertEquals(0.2f, orbColorsForHue(232, glow = 20).glowIntensity, 0.0001f)
        assertEquals(0.75f, orbColorsForHue(232, glow = 75).glowIntensity, 0.0001f)
        assertEquals(1.0f, orbColorsForHue(232, glow = 100).glowIntensity, 0.0001f)
        assertEquals(1.0f, orbColorsForHue(232, glow = 999).glowIntensity, 0.0001f)
    }

    @Test
    fun `T2 F4 hslColor handles out-of-range hue, saturation, and lightness cleanly`() {
        val red = hslColor(0f, 1f, 0.5f)
        assertEquals(1f, red.red, 0.001f)
        assertEquals(0f, red.green, 0.001f)
        assertEquals(0f, red.blue, 0.001f)

        val wrappedRed = hslColor(-360f, 2.5f, 0.5f)
        assertEquals(red, wrappedRed)

        val white = hslColor(180f, 0.5f, 5f)
        assertEquals(1f, white.red, 0.001f)
        assertEquals(1f, white.green, 0.001f)
        assertEquals(1f, white.blue, 0.001f)

        val black = hslColor(180f, 0.5f, -5f)
        assertEquals(0f, black.red, 0.001f)
        assertEquals(0f, black.green, 0.001f)
        assertEquals(0f, black.blue, 0.001f)
    }

    @Test
    fun `T1 F4 VoiceLevelSmoother computes shortArrayRms and pcm16LeRms consistently`() {
        val samples = shortArrayOf(16384, -16384, 16384, -16384)
        val bytes = VoiceProtocol.encodeAudioIn(samples).drop(1).toByteArray()
        val shortRms = VoiceLevelSmoother.shortArrayRms(samples)
        val byteRms = VoiceLevelSmoother.pcm16LeRms(bytes)
        assertEquals(0.5f, shortRms, 0.01f)
        assertEquals(shortRms, byteRms, 0.0001f)
    }

    @Test
    fun `T2 F4 VoiceLevelSmoother handles empty, odd-byte, extreme, and non-finite inputs safely`() {
        assertEquals(0f, VoiceLevelSmoother.shortArrayRms(ShortArray(0)), 0.0001f)
        assertEquals(0f, VoiceLevelSmoother.pcm16LeRms(ByteArray(0)), 0.0001f)
        assertEquals(0f, VoiceLevelSmoother.pcm16LeRms(byteArrayOf(0x42)), 0.0001f)

        // Short.MIN_VALUE = -32768 -> exact magnitude 1.0
        val maxNeg = shortArrayOf(Short.MIN_VALUE, Short.MIN_VALUE)
        assertEquals(1.0f, VoiceLevelSmoother.shortArrayRms(maxNeg), 0.001f)

        // Attack/decay clamping on extremes
        assertEquals(0f, VoiceLevelSmoother.normalizeRms(-5f, speaking = false), 0.0001f)
        assertEquals(0.18f, VoiceLevelSmoother.normalizeRms(-5f, speaking = true), 0.0001f)
        assertEquals(1f, VoiceLevelSmoother.smoothStep(10f, 10f), 0.0001f)
        assertEquals(0f, VoiceLevelSmoother.smoothStep(-10f, -10f), 0.0001f)
        assertEquals(0f, VoiceLevelSmoother.normalizeRms(Float.NaN, speaking = true), 0.0001f)
        assertEquals(0f, VoiceLevelSmoother.normalizeRms(Float.POSITIVE_INFINITY, speaking = false), 0.0001f)
    }

    @Test
    fun `T1 F4 AvatarConfig serializes with default halo form hue 232 and glow 60`() {
        val cfg = AvatarConfig()
        assertEquals(AvatarForm.halo, cfg.form)
        assertEquals(232, cfg.hue)
        assertEquals(60, cfg.glow)
        val encoded = CompanionJson.encodeToString(AvatarConfig.serializer(), cfg)
        val decoded = CompanionJson.decodeFromString(AvatarConfig.serializer(), encoded)
        assertEquals(cfg, decoded)
    }

    // ========================================================================
    // F5: VoiceProtocol Messaging, Binary Audio Framing & Boundaries
    // ========================================================================

    @Test
    fun `T1 F5 VoiceProtocol serializes all client message variants accurately`() {
        val hello = VoiceProtocol.serializeClientMessage(
            VoiceProtocol.ClientMessage.Hello(
                mode = VoiceProtocol.CallMode.PUSH_TO_TALK,
                lang = "en",
                activeSessionId = "sess-1",
                handoff = VoiceProtocol.HandoffMode.TRANSFER,
                pause = true,
                appControls = true,
                deviceId = "dev-9",
            ),
        )
        assertTrue(hello.contains("\"type\":\"hello\""))
        assertTrue(hello.contains("\"mode\":\"push-to-talk\""))
        assertTrue(hello.contains("\"handoff\":\"transfer\""))
        assertTrue(hello.contains("\"pause\":true"))
        assertTrue(hello.contains("\"appControls\":true"))

        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Mode(VoiceProtocol.CallMode.HANDS_FREE)).contains("\"hands-free\""))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Text("hello")).contains("\"text\":\"hello\""))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Mute(true)).contains("\"on\":true"))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Ptt(true)).contains("\"down\":true"))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Decide("appr-1", false)).contains("\"allow\":false"))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.ResumeMic).contains("\"resume_mic\""))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.End).contains("\"end\""))
        assertTrue(VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Ping(1234L)).contains("\"t\":1234"))
    }

    @Test
    fun `T1 F5 VoiceProtocol parses server state, transcript, approval, and error messages`() {
        val states = mapOf(
            "listening" to VoiceProtocol.CallState.LISTENING,
            "thinking" to VoiceProtocol.CallState.THINKING,
            "speaking" to VoiceProtocol.CallState.SPEAKING,
            "idle" to VoiceProtocol.CallState.IDLE,
        )
        for ((wire, expected) in states) {
            val parsed = VoiceProtocol.parseServerMessage("""{"type":"state","state":"$wire"}""")
            assertEquals(VoiceProtocol.ServerMessage.State(expected), parsed)
        }

        val partial = VoiceProtocol.parseServerMessage("""{"type":"partial","turn":2,"text":"testing mic"}""")
        assertEquals(VoiceProtocol.ServerMessage.Partial(2, "testing mic"), partial)

        val assistant = VoiceProtocol.parseServerMessage("""{"type":"assistant","turn":2,"text":"All good","done":true}""")
        assertEquals(VoiceProtocol.ServerMessage.Assistant(2, "All good", true), assistant)

        val approval = VoiceProtocol.parseServerMessage(
            """{"type":"approval","request":{"id":"a1","kind":"tool","title":"Run tests","detail":"./gradlew test"}}""",
        ) as VoiceProtocol.ServerMessage.Approval
        assertEquals("a1", approval.request?.id)
        assertEquals("Allow", approval.request?.allowLabel)
        assertEquals("Deny", approval.request?.denyLabel)

        val nullApproval = VoiceProtocol.parseServerMessage("""{"type":"approval","request":null}""")
        assertEquals(VoiceProtocol.ServerMessage.Approval(null), nullApproval)

        val err = VoiceProtocol.parseServerMessage("""{"type":"error","code":"rate_limit","message":"Slow down"}""")
        assertEquals(VoiceProtocol.ServerMessage.Error("rate_limit", "Slow down"), err)
    }

    @Test
    fun `T1 F5 VoiceProtocol round-trips AUDIO_IN and AUDIO_OUT binary frames`() {
        val pcmIn = shortArrayOf(0, 1200, -3400, 32767, -32768)
        val encodedIn = VoiceProtocol.encodeAudioIn(pcmIn)
        assertEquals(VoiceProtocol.AUDIO_IN, encodedIn[0])
        assertArrayEquals(pcmIn, VoiceProtocol.parseAudioIn(encodedIn))

        val pcmOut = shortArrayOf(500, -500, 1024)
        val encodedOut = VoiceProtocol.encodeAudioOut(
            utterance = 0x12345678L,
            chunk = 42L,
            firstSample = 16000L,
            pcm = pcmOut,
        )
        assertEquals(VoiceProtocol.AUDIO_OUT, encodedOut[0])
        val decodedOut = VoiceProtocol.decodeAudioOut(encodedOut)
        assertNotNull(decodedOut)
        assertEquals(0x12345678L, decodedOut!!.utterance)
        assertEquals(42L, decodedOut.chunk)
        assertEquals(16000L, decodedOut.firstSample)
        assertArrayEquals(pcmOut, decodedOut.pcm)
    }

    @Test
    fun `T2 F5 VoiceProtocol rejects oversized payloads, malformed JSON, unknown states, and invalid audio frames`() {
        // MAX_TEXT_CHARS boundary & MAX_PAYLOAD clamp
        val exactText = "a".repeat(VoiceProtocol.MAX_TEXT_CHARS)
        val serializedExact = VoiceProtocol.serializeClientMessage(VoiceProtocol.ClientMessage.Text(exactText))
        assertTrue(serializedExact.length < VoiceProtocol.MAX_PAYLOAD)

        val oversized = """{"type":"partial","turn":1,"text":"${"x".repeat(VoiceProtocol.MAX_PAYLOAD)}"}"""
        assertNull(VoiceProtocol.parseServerMessage(oversized))

        // Malformed / missing required fields
        assertNull(VoiceProtocol.parseServerMessage("not-json"))
        assertNull(VoiceProtocol.parseServerMessage("{}"))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"unknown_type"}"""))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"state","state":"invalid_state"}"""))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"ready","sampleRate":16000}"""))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"partial","turn":1}"""))
        assertNull(VoiceProtocol.parseServerMessage("""{"type":"pong","t":"bad"}"""))

        // Malformed binary audio frames
        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf()))
        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf(VoiceProtocol.AUDIO_IN, 0x01))) // <3 bytes
        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf(VoiceProtocol.AUDIO_OUT, 0x00, 0x00))) // wrong tag
        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf(VoiceProtocol.AUDIO_IN, 0x00, 0x00, 0x01))) // odd PCM byte length
        assertNull(VoiceProtocol.parseAudioIn(ByteArray(VoiceProtocol.MAX_AUDIO_FRAME_BYTES + 2) { VoiceProtocol.AUDIO_IN }))

        assertNull(VoiceProtocol.decodeAudioOut(byteArrayOf(VoiceProtocol.AUDIO_OUT, 0x01))) // <13 bytes
        assertNull(VoiceProtocol.decodeAudioOut(ByteArray(14) { VoiceProtocol.AUDIO_OUT })) // odd trailing byte
        assertNull(VoiceProtocol.decodeAudioOut(ByteArray(15) { VoiceProtocol.AUDIO_IN })) // wrong tag
    }

    // ========================================================================
    // F6: AncillaFormatters & SessionSummary Resolution Contracts
    // ========================================================================

    @Test
    fun `T1 F6 SessionSummary resolves id, project, updatedAt, and status fallbacks`() {
        val fallbackSession = SessionSummary(
            id = "",
            sessionId = "sess-fallback",
            project = null,
            cwd = "/home/user/ancilla",
            status = "idle",
            settled = false,
            updatedAt = 0L,
            activityAt = 1_764_200_000_000L,
        )
        assertEquals("sess-fallback", fallbackSession.resolvedId())
        assertEquals("/home/user/ancilla", fallbackSession.resolvedProject())
        assertEquals(1_764_200_000_000L, fallbackSession.resolvedUpdatedAt())
        assertEquals("running", fallbackSession.resolvedStatus())

        val settledSession = SessionSummary(
            id = "sess-1",
            project = "ancilla",
            cwd = "/ignored",
            status = "idle",
            settled = true,
            updatedAt = 5000L,
            activityAt = 1000L,
        )
        assertEquals("sess-1", settledSession.resolvedId())
        assertEquals("ancilla", settledSession.resolvedProject())
        assertEquals(5000L, settledSession.resolvedUpdatedAt())
        assertEquals("idle", settledSession.resolvedStatus())
    }

    @Test
    fun `T2 F6 SessionSummary parses ISO-8601, numeric, and null timestamps flexibly`() {
        val raw = """
            {
              "sessionId": "sess-iso",
              "cwd": "/repo",
              "createdAt": "2026-12-12T19:00:00Z",
              "updatedAt": "2026-12-12T19:05:00+00:00",
              "activityAt": 1765000000000,
              "settledAt": null,
              "settled": false
            }
        """.trimIndent()
        val decoded = CompanionJson.decodeFromString(SessionSummary.serializer(), raw)
        assertEquals("sess-iso", decoded.resolvedId())
        assertTrue(decoded.createdAt > 0L)
        assertTrue(decoded.updatedAt > decoded.createdAt)
        assertNull(decoded.settledAt)
        assertEquals("running", decoded.resolvedStatus())
    }

    @Test
    fun `T2 F6 AncillaFormatters handles negative bytes, zero or future timestamps, and blank or prefixed thread IDs`() {
        assertEquals("0 B", AncillaFormatters.formatBytes(-1024L))
        assertEquals("512 B", AncillaFormatters.formatBytes(512L))
        assertEquals("1 KB", AncillaFormatters.formatBytes(1024L))

        val now = 1_764_200_000_000L
        assertEquals("", AncillaFormatters.formatRelativeTime(0L, now))
        assertEquals("", AncillaFormatters.formatRelativeTime(-500L, now))
        // Future timestamps clamp to 0 diff -> "Just now"
        assertEquals("Just now", AncillaFormatters.formatRelativeTime(now + 60_000L, now))
        assertEquals("4d ago", AncillaFormatters.formatRelativeTime(now - 4 * 86_400_000L, now))
        assertFalse(AncillaFormatters.formatRelativeTime(now - 14 * 86_400_000L, now).isBlank())

        assertEquals("Main Conversation", AncillaFormatters.humanConversationTitle("default", "   "))
        assertEquals("Thread abc12345", AncillaFormatters.humanConversationTitle("mob-abc123456789", ""))
        assertEquals("Thread deadbeef", AncillaFormatters.humanConversationTitle("cv_deadbeefcafe", "\n"))
        assertEquals("Custom Title", AncillaFormatters.humanConversationTitle("default", "  Custom Title  "))
    }

    @Test
    fun `T2 F4 F5 real 8-band spectrum analyzer maps silence to zero and isolates speech frequency bands`() {
        val sampleRate = 16_000
        // 1. Exact silence produces exact zero bands (PCM16 and Float)
        val silentPcm = ShortArray(512) { 0 }
        val silentBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(silentPcm, sampleRate)
        assertEquals(8, silentBands.size)
        assertTrue("Silence must produce exact 0f bands", silentBands.all { it == 0f })

        val silentFloatBands = VoiceLevelSmoother.compute8BandSpectrum(FloatArray(512), sampleRate)
        assertTrue("Zero FloatArray samples must produce exact 0f bands", silentFloatBands.all { it == 0f })

        // 2. 1450 Hz sine wave (band index 4) concentrates energy in mid-speech band 4
        val sineMidPcm = ShortArray(512) { i ->
            (kotlin.math.sin(2.0 * kotlin.math.PI * 1450.0 * i / sampleRate) * 14_000.0).toInt().toShort()
        }
        val midBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(sineMidPcm, sampleRate)
        val peakIdx = midBands.indices.maxByOrNull { midBands[it] } ?: -1
        assertEquals(4, peakIdx)
        assertTrue(midBands[4] > midBands[0] * 3f)
        assertTrue(midBands[4] > midBands[7] * 3f)
        assertTrue(midBands.all { it.isFinite() && it in 0f..1f })

        // 3. NaN/Inf float samples are safely sanitized
        val noisyFloat = FloatArray(256) { if (it % 2 == 0) Float.NaN else Float.POSITIVE_INFINITY }
        val sanitized = AudioSpectrumAnalyzer.compute8BandFromFloat(noisyFloat, sampleRate)
        assertTrue(sanitized.all { it == 0f })

        // 4. Backward-compatible SpeechLevel default constructor preserves 8-element bands
        val compatEvent = VoiceEngineEvent.SpeechLevel(rms = 0.4f, speaking = true)
        assertEquals(8, compatEvent.bands.size)
        assertTrue(compatEvent.bands.all { it == 0f })
        val customEvent = VoiceEngineEvent.SpeechLevel(rms = 0.4f, speaking = true, bands = midBands)
        assertFalse(compatEvent == customEvent)
    }
}
