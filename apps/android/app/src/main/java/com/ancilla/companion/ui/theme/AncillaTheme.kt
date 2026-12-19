package com.ancilla.companion.ui.theme

import android.content.res.Configuration
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.TweenSpec
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs

/**
 * AMAZONIA WORKS Dark palette tokens aligned with `apps/web/src/theme.css`,
 * preserving existing `AncillaPalette` property names for backward compatibility.
 */
object AncillaPalette {
    val ObsidianVoid = Color(0xFF040908)
    val PureBlack = Color(0xFF010403)
    val DeepSlate = Color(0xFF08110F)
    val SurfaceLow = Color(0xFF08110F)
    val SurfaceMid = Color(0xFF0D1815)
    val SurfaceHigh = Color(0xFF13211D)
    val SurfaceHighest = Color(0xFF1B2C27)
    val SurfaceBright = Color(0xFF182924)

    val InkPrimary = Color(0xFFEBF2EF)
    val InkMuted = Color(0xFFADB7B3)
    val InkSubtle = Color(0xFF87928F)

    val BioEmerald = Color(0xFF18DB9E)
    val OnEmerald = Color(0xFF010F0A)
    val EmeraldDeep = Color(0xFF093326)
    val EmeraldTint = Color(0xFFB7FCE1)

    val LuminousCyan = Color(0xFF00CAD3)
    val OnCyan = Color(0xFF001F24)
    val CyanDeep = Color(0xFF073035)
    val CyanTint = Color(0xFFB5F6FA)

    val ElectricIndigo = Color(0xFF9AA4FF)
    val OnIndigo = Color(0xFF0E1348)
    val IndigoDeep = Color(0xFF1E2457)
    val IndigoTint = Color(0xFFDEE2FF)

    val CoralRed = Color(0xFFF75D59)
    val OnCoral = Color(0xFF3D0707)
    val CoralDeep = Color(0xFF3D1212)
    val CoralTint = Color(0xFFFFDAD8)

    val AmberWarning = Color(0xFFF5AE39)
    val AmberContainer = Color(0xFF332506)
    val OnAmberContainer = Color(0xFFFEF3C7)

    val Outline = Color(0xFF283A35)
    val OutlineVariant = Color(0xFF162420)
}

/**
 * AMAZONIA WORKS Light palette counterparts for tests and Light-mode surface references.
 */
object AncillaLightPalette {
    val Canvas = Color(0xFFF8FBFA)
    val Sidebar = Color(0xFFEDF2F1)
    val Raised = Color(0xFFFFFFFF)
    val Sunken = Color(0xFFEBF0EF)
    val SurfaceMid = Color(0xFFEDF2F1)
    val SurfaceHigh = Color(0xFFE3EAE8)
    val SurfaceHighest = Color(0xFFDAE3E0)

    val InkPrimary = Color(0xFF0C1512)
    val InkMuted = Color(0xFF45504C)
    val InkSubtle = Color(0xFF5B6663)

    val BrandEmerald = Color(0xFF007A57)
    val OnEmerald = Color(0xFFFFFFFF)
    val EmeraldDeep = Color(0xFFD5F3E8)
    val OnEmeraldContainer = Color(0xFF003826)

    val CyberCyan = Color(0xFF008392)
    val CyberM3Secondary = Color(0xFF008190)
    val OnCyan = Color(0xFFFFFFFF)
    val CyanDeep = Color(0xFFD4F2F6)
    val OnCyanContainer = Color(0xFF00363D)

    val IonIndigo = Color(0xFF606AC5)
    val IonM3Tertiary = Color(0xFF535DB6)
    val OnIndigo = Color(0xFFFFFFFF)
    val IndigoDeep = Color(0xFFE4E7FB)
    val OnIndigoContainer = Color(0xFF1B2163)

    val DangerRed = Color(0xFFDB2C2B)
    val DangerText = Color(0xFFBE2323)
    val OnDanger = Color(0xFFFFFFFF)
    val DangerDeep = Color(0xFFFCE4E3)
    val OnDangerContainer = Color(0xFF5F0E0E)

    val AmberWarning = Color(0xFF915200)
    val AmberContainer = Color(0xFFFEF2DC)
    val OnAmberContainer = Color(0xFF915200)

    val Outline = Color(0xFF8B9794)
    val OutlineVariant = Color(0xFFD2DCDA)
}

val AncillaDarkColors: ColorScheme = darkColorScheme(
    primary = AncillaPalette.BioEmerald,
    onPrimary = AncillaPalette.OnEmerald,
    primaryContainer = AncillaPalette.EmeraldDeep,
    onPrimaryContainer = AncillaPalette.EmeraldTint,
    inversePrimary = AncillaLightPalette.BrandEmerald,
    secondary = AncillaPalette.LuminousCyan,
    onSecondary = AncillaPalette.OnCyan,
    secondaryContainer = AncillaPalette.CyanDeep,
    onSecondaryContainer = AncillaPalette.CyanTint,
    tertiary = AncillaPalette.ElectricIndigo,
    onTertiary = AncillaPalette.OnIndigo,
    tertiaryContainer = AncillaPalette.IndigoDeep,
    onTertiaryContainer = AncillaPalette.IndigoTint,
    background = AncillaPalette.ObsidianVoid,
    onBackground = AncillaPalette.InkPrimary,
    surface = AncillaPalette.DeepSlate,
    onSurface = AncillaPalette.InkPrimary,
    surfaceVariant = AncillaPalette.SurfaceHigh,
    onSurfaceVariant = AncillaPalette.InkMuted,
    surfaceTint = AncillaPalette.BioEmerald,
    inverseSurface = AncillaPalette.InkPrimary,
    inverseOnSurface = Color(0xFF050B09),
    surfaceDim = AncillaPalette.ObsidianVoid,
    surfaceBright = AncillaPalette.SurfaceBright,
    surfaceContainerLowest = AncillaPalette.PureBlack,
    surfaceContainerLow = AncillaPalette.SurfaceLow,
    surfaceContainer = AncillaPalette.SurfaceMid,
    surfaceContainerHigh = AncillaPalette.SurfaceHigh,
    surfaceContainerHighest = AncillaPalette.SurfaceHighest,
    outline = AncillaPalette.Outline,
    outlineVariant = AncillaPalette.OutlineVariant,
    error = AncillaPalette.CoralRed,
    onError = AncillaPalette.OnCoral,
    errorContainer = AncillaPalette.CoralDeep,
    onErrorContainer = AncillaPalette.CoralTint,
    scrim = Color(0xFF000000),
)

val AncillaLightColors: ColorScheme = lightColorScheme(
    primary = AncillaLightPalette.BrandEmerald,
    onPrimary = AncillaLightPalette.OnEmerald,
    primaryContainer = AncillaLightPalette.EmeraldDeep,
    onPrimaryContainer = AncillaLightPalette.OnEmeraldContainer,
    inversePrimary = AncillaPalette.BioEmerald,
    secondary = AncillaLightPalette.CyberM3Secondary,
    onSecondary = AncillaLightPalette.OnCyan,
    secondaryContainer = AncillaLightPalette.CyanDeep,
    onSecondaryContainer = AncillaLightPalette.OnCyanContainer,
    tertiary = AncillaLightPalette.IonM3Tertiary,
    onTertiary = AncillaLightPalette.OnIndigo,
    tertiaryContainer = AncillaLightPalette.IndigoDeep,
    onTertiaryContainer = AncillaLightPalette.OnIndigoContainer,
    background = AncillaLightPalette.Canvas,
    onBackground = AncillaLightPalette.InkPrimary,
    surface = AncillaLightPalette.Raised,
    onSurface = AncillaLightPalette.InkPrimary,
    surfaceVariant = AncillaLightPalette.SurfaceHigh,
    onSurfaceVariant = AncillaLightPalette.InkMuted,
    surfaceTint = AncillaLightPalette.BrandEmerald,
    inverseSurface = Color(0xFF0C1614),
    inverseOnSurface = AncillaLightPalette.Canvas,
    surfaceDim = AncillaLightPalette.Sunken,
    surfaceBright = AncillaLightPalette.Raised,
    surfaceContainerLowest = AncillaLightPalette.Sunken,
    surfaceContainerLow = AncillaLightPalette.Raised,
    surfaceContainer = AncillaLightPalette.SurfaceMid,
    surfaceContainerHigh = AncillaLightPalette.SurfaceHigh,
    surfaceContainerHighest = AncillaLightPalette.SurfaceHighest,
    outline = AncillaLightPalette.Outline,
    outlineVariant = AncillaLightPalette.OutlineVariant,
    error = AncillaLightPalette.DangerRed,
    onError = AncillaLightPalette.OnDanger,
    errorContainer = AncillaLightPalette.DangerDeep,
    onErrorContainer = AncillaLightPalette.OnDangerContainer,
    scrim = Color(0xFF000000),
)

@Immutable
data class AncillaExtendedColors(
    val isDark: Boolean = true,
    // Brand / Cyber / Ion
    val brand: Color = Color(0xFF18DB9E),
    val brandText: Color = Color(0xFF57E8B5),
    val brandSoft: Color = Color(0xFF18DB9E).copy(alpha = 0.12f),
    val brandLine: Color = Color(0xFF18DB9E).copy(alpha = 0.38f),
    val brandHover: Color = Color(0xFF5BECB8),
    val brandFg: Color = Color(0xFF010F0A),
    val cyber: Color = Color(0xFF00CAD3),
    val cyberText: Color = Color(0xFF50DFE3),
    val cyberSoft: Color = Color(0xFF00CAD3).copy(alpha = 0.12f),
    val cyberLine: Color = Color(0xFF00CAD3).copy(alpha = 0.38f),
    val ion: Color = Color(0xFF9AA4FF),
    val ionText: Color = Color(0xFFB6C0FF),
    val ionSoft: Color = Color(0xFF9AA4FF).copy(alpha = 0.14f),
    val ionLine: Color = Color(0xFF9AA4FF).copy(alpha = 0.40f),
    // Orbit & Orb Photonic Tokens
    val orbitBase: Color = Color(0xFF18DB9E).copy(alpha = 0.24f),
    val orbitCrest: Color = Color(0xFFCFF9EF),
    val photonCore: Color = Color(0xFFFFFFFF),
    val orbCoreHi: Color = Color(0xFFFFFFFF),
    // Semantic Status
    val warn: Color = Color(0xFFF5AE39),
    val warnText: Color = Color(0xFFF3BD5C),
    val warnSoft: Color = Color(0xFFF5AE39).copy(alpha = 0.12f),
    val warnLine: Color = Color(0xFFF5AE39).copy(alpha = 0.35f),
    val danger: Color = Color(0xFFF75D59),
    val dangerText: Color = Color(0xFFFB817A),
    val dangerSoft: Color = Color(0xFFF75D59).copy(alpha = 0.12f),
    val ok: Color = Color(0xFF4BC680),
    val okText: Color = Color(0xFF72D699),
    val okSoft: Color = Color(0xFF4BC680).copy(alpha = 0.14f),
    val statusInput: Color = Color(0xFFA9A6FA),
    val accent: Color = Color(0xFF2477E2),
    val accentText: Color = Color(0xFF77B5FB),
    // Surfaces & Neutrals
    val bg: Color = Color(0xFF040908),
    val bgSidebar: Color = Color(0xFF010504),
    val bgRaised: Color = Color(0xFF08110F),
    val bgSunken: Color = Color(0xFF010403),
    val bgHover: Color = Color(0xFFF1FBF7).copy(alpha = 0.055f),
    val bgActive: Color = Color(0xFFF0FCF7).copy(alpha = 0.095f),
    val bgInverse: Color = Color(0xFFEBF2EF),
    val fgInverse: Color = Color(0xFF050B09),
    val fg: Color = Color(0xFFEBF2EF),
    val fgMuted: Color = Color(0xFFADB7B3),
    val fgSubtle: Color = Color(0xFF87928F),
    val border: Color = Color(0xFFF1FBF7).copy(alpha = 0.085f),
    val borderStrong: Color = Color(0xFFEFFCF7).copy(alpha = 0.16f),
    // Run Monitor & Timeline Mixes
    val hatch: Color = Color(0xFF00CAD3).copy(alpha = 0.55f),
    val laneDone: Color = Color(0xFF2E704D),
    // 2036 Optical Surface Tokens
    val rimTop: Color = Color.White.copy(alpha = 0.085f),
    val rimBorder: Color = Color(0xFFF1FBF7).copy(alpha = 0.11f),
    val aoContact: Color = Color.Black.copy(alpha = 0.28f),
    val glassBg: Color = Color(0xFF08110F).copy(alpha = 0.78f),
    val warnGlow: Color = Color(0xFFF5AE39).copy(alpha = 0.18f),
    // Legacy Orb & Caller Compatibility Fields
    val orbCore: Color = AncillaPalette.LuminousCyan,
    val orbHalo: Color = AncillaPalette.ElectricIndigo,
    val orbPulse: Color = AncillaPalette.BioEmerald,
    val amberWarning: Color = AncillaPalette.AmberWarning,
    val amberContainer: Color = AncillaPalette.AmberContainer,
    val onAmberContainer: Color = AncillaPalette.OnAmberContainer,
    val bargeInCoral: Color = AncillaPalette.CoralRed,
    val glowIntensity: Float = 0.6f,
)

val AncillaDarkExtendedColors = AncillaExtendedColors()

val AncillaLightExtendedColors = AncillaExtendedColors(
    isDark = false,
    brand = Color(0xFF007A57),
    brandText = Color(0xFF006443),
    brandSoft = Color(0xFF007A57).copy(alpha = 0.10f),
    brandLine = Color(0xFF007A57).copy(alpha = 0.34f),
    brandHover = Color(0xFF006746),
    brandFg = Color(0xFFFFFFFF),
    cyber = Color(0xFF008392),
    cyberText = Color(0xFF005E6C),
    cyberSoft = Color(0xFF008392).copy(alpha = 0.10f),
    cyberLine = Color(0xFF008392).copy(alpha = 0.34f),
    ion = Color(0xFF606AC5),
    ionText = Color(0xFF414899),
    ionSoft = Color(0xFF606AC5).copy(alpha = 0.10f),
    ionLine = Color(0xFF606AC5).copy(alpha = 0.34f),
    orbitBase = Color(0xFF007A57).copy(alpha = 0.22f),
    orbitCrest = Color(0xFF008B7D),
    photonCore = Color(0xFF007779),
    orbCoreHi = Color(0xFFEBFDF9),
    warn = Color(0xFFEA9602),
    warnText = Color(0xFF915200),
    warnSoft = Color(0xFFF7B83D).copy(alpha = 0.18f),
    warnLine = Color(0xFFD98B09).copy(alpha = 0.45f),
    danger = Color(0xFFDB2C2B),
    dangerText = AncillaLightPalette.DangerText,
    dangerSoft = Color(0xFFE6443D).copy(alpha = 0.10f),
    ok = Color(0xFF2E9E52),
    okText = Color(0xFF146D34),
    okSoft = Color(0xFF2E9E52).copy(alpha = 0.14f),
    statusInput = Color(0xFF6353C5),
    accent = Color(0xFF0A6DDD),
    accentText = Color(0xFF005EC7),
    bg = Color(0xFFF8FBFA),
    bgSidebar = Color(0xFFEDF2F1),
    bgRaised = Color(0xFFFFFFFF),
    bgSunken = Color(0xFFEBF0EF),
    bgHover = Color(0xFF13231F).copy(alpha = 0.055f),
    bgActive = Color(0xFF13231F).copy(alpha = 0.09f),
    bgInverse = Color(0xFF0C1614),
    fgInverse = Color(0xFFF8FBFA),
    fg = Color(0xFF0C1512),
    fgMuted = Color(0xFF45504C),
    fgSubtle = Color(0xFF5B6663),
    border = Color(0xFF101E1A).copy(alpha = 0.10f),
    borderStrong = Color(0xFF101E1A).copy(alpha = 0.19f),
    hatch = Color(0xFF008392).copy(alpha = 0.55f),
    laneDone = Color(0xFF4F936A),
    rimTop = Color.White.copy(alpha = 0.72f),
    rimBorder = Color(0xFF101E1A).copy(alpha = 0.12f),
    aoContact = Color(0xFF0A1411).copy(alpha = 0.08f),
    glassBg = Color(0xFFFFFFFF).copy(alpha = 0.84f),
    warnGlow = Color(0xFFEA9602).copy(alpha = 0.16f),
    orbCore = Color(0xFF008392),
    orbHalo = Color(0xFF606AC5),
    orbPulse = Color(0xFF007A57),
    amberWarning = AncillaLightPalette.AmberWarning,
    amberContainer = AncillaLightPalette.AmberContainer,
    onAmberContainer = AncillaLightPalette.OnAmberContainer,
    bargeInCoral = AncillaLightPalette.DangerText,
    glowIntensity = 0.6f,
)

val LocalAncillaColors = staticCompositionLocalOf { AncillaDarkExtendedColors }
val LocalAncillaExtendedColors = LocalAncillaColors

/**
 * Derives a luminous (core, halo, pulse) orb palette from the synced
 * desktop `AssistantProfile.character.avatar.hue` (`0..360`, default `232`).
 */
fun orbColorsForHue(hue: Int, glow: Int = 60, isDark: Boolean = true): AncillaExtendedColors {
    val base = if (isDark) AncillaDarkExtendedColors else AncillaLightExtendedColors
    val normHue = ((hue % 360) + 360) % 360
    // Default desktop hue 232 maps directly to Ancilla's signature cyan-indigo-emerald signature.
    val (core, halo, pulse) = if (abs(normHue - 232) <= 6) {
        if (isDark) {
            Triple(
                AncillaPalette.LuminousCyan,
                AncillaPalette.ElectricIndigo,
                AncillaPalette.BioEmerald,
            )
        } else {
            Triple(base.cyber, base.ion, base.brand)
        }
    } else {
        val coreHue = normHue.toFloat()
        val haloHue = ((normHue + 38) % 360).toFloat()
        val pulseHue = ((normHue + 315) % 360).toFloat()
        if (isDark) {
            Triple(
                hslColor(coreHue, 0.92f, 0.66f),
                hslColor(haloHue, 0.86f, 0.72f),
                hslColor(pulseHue, 0.82f, 0.64f),
            )
        } else {
            Triple(
                hslColor(coreHue, 0.85f, 0.40f),
                hslColor(haloHue, 0.72f, 0.48f),
                hslColor(pulseHue, 0.78f, 0.38f),
            )
        }
    }
    return base.copy(
        orbCore = core,
        orbHalo = halo,
        orbPulse = pulse,
        glowIntensity = (glow.coerceIn(20, 100)) / 100f,
    )
}

internal fun hslColor(hue: Float, saturation: Float, lightness: Float): Color {
    val h = ((hue % 360f) + 360f) % 360f
    val s = saturation.coerceIn(0f, 1f)
    val l = lightness.coerceIn(0f, 1f)
    val c = (1f - abs(2f * l - 1f)) * s
    val x = c * (1f - abs((h / 60f) % 2f - 1f))
    val m = l - c / 2f
    val (r1, g1, b1) = when {
        h < 60f -> Triple(c, x, 0f)
        h < 120f -> Triple(x, c, 0f)
        h < 180f -> Triple(0f, c, x)
        h < 240f -> Triple(0f, x, c)
        h < 300f -> Triple(x, 0f, c)
        else -> Triple(c, 0f, x)
    }
    return Color(
        red = (r1 + m).coerceIn(0f, 1f),
        green = (g1 + m).coerceIn(0f, 1f),
        blue = (b1 + m).coerceIn(0f, 1f),
        alpha = 1f,
    )
}

val AncillaTypography = Typography(
    displaySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 34.sp,
        lineHeight = 40.sp,
        letterSpacing = (-0.5).sp,
    ),
    headlineMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 26.sp,
        lineHeight = 34.sp,
        letterSpacing = (-0.3).sp,
    ),
    headlineSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 22.sp,
        lineHeight = 28.sp,
        letterSpacing = (-0.2).sp,
    ),
    titleLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 20.sp,
        lineHeight = 28.sp,
        letterSpacing = (-0.1).sp,
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
        letterSpacing = 0.sp,
    ),
    titleSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        letterSpacing = 0.1.sp,
    ),
    bodyLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 15.sp,
        lineHeight = 24.sp,
        letterSpacing = 0.1.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 22.sp,
        letterSpacing = 0.1.sp,
    ),
    bodySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 12.sp,
        lineHeight = 18.sp,
        letterSpacing = 0.2.sp,
        fontFeatureSettings = "tnum",
    ),
    labelLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 14.sp,
        lineHeight = 18.sp,
        letterSpacing = 0.1.sp,
        fontFeatureSettings = "tnum",
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.35.sp,
        fontFeatureSettings = "tnum",
    ),
    labelSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 11.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.4.sp,
        fontFeatureSettings = "tnum",
    ),
)

object AncillaTextStyles {
    val numericMono = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.sp,
        fontFeatureSettings = "tnum",
    )

    val metricHero = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 22.sp,
        lineHeight = 26.sp,
        letterSpacing = (-0.25).sp,
        fontFeatureSettings = "tnum",
    )

    val promptInput = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 15.sp,
        lineHeight = 24.sp,
        letterSpacing = 0.sp,
    )

    val microLabel = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        fontSize = 10.sp,
        lineHeight = 14.sp,
        letterSpacing = 0.6.sp,
        fontFeatureSettings = "tnum",
    )

    val captionMono = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Normal,
        fontSize = 11.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.15.sp,
        fontFeatureSettings = "tnum",
    )
}

object AncillaRadii {
    val chip = 8.dp
    val phaseCapsule = 9.dp
    val promptWell = 13.dp
    val runCard = 16.dp
    val composerOuter = 20.dp
}

val AncillaShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(14.dp),
    medium = RoundedCornerShape(20.dp),
    large = RoundedCornerShape(26.dp),
    extraLarge = RoundedCornerShape(32.dp),
)

object AncillaMotion {
    val SpatialSnappy: SpringSpec<Float> = spring(dampingRatio = 0.78f, stiffness = 520f)
    val SpatialGentle: SpringSpec<Float> = spring(dampingRatio = 0.85f, stiffness = 320f)
    val SpatialGentleSize: SpringSpec<IntSize> = spring(dampingRatio = 0.85f, stiffness = 320f)
    val BargeInSnap: SpringSpec<Float> = spring(dampingRatio = 0.65f, stiffness = 750f)
    val EffectsFast: TweenSpec<Float> = tween(durationMillis = 160, easing = FastOutSlowInEasing)
    val StandardEasing: Easing = FastOutSlowInEasing

    val EaseOut: Easing = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
    val EaseInOut: Easing = CubicBezierEasing(0.77f, 0f, 0.175f, 1f)
    val EaseDrawer: Easing = CubicBezierEasing(0.32f, 0.72f, 0f, 1f)
    val EaseDigits: Easing = CubicBezierEasing(0.4f, 0f, 0.2f, 1f)

    const val DurMicroMs = 120
    const val DurSwapMs = 180
    const val DurFillMs = 200
    const val DurCollapseMs = 260
    const val DurDisclosureMs = 260
    const val DurDigitsMs = 320
    const val DurPlanStepMs = 440
    const val DurDigitsCooldownMs = 700L
    const val DurSheenMs = 900
    const val DurBreatheMs = 2400
    const val DurOrbitComposerMs = 4200
    const val DurOrbitOrchestratorMs = 3800
    const val DurOrbitRunCardMs = 3900
}

@Composable
fun AncillaTheme(
    darkTheme: Boolean = true,
    avatarHue: Int = 232,
    avatarGlow: Int = 60,
    content: @Composable () -> Unit,
) {
    val extended = orbColorsForHue(hue = avatarHue, glow = avatarGlow, isDark = darkTheme)
    val colorScheme = if (darkTheme) AncillaDarkColors else AncillaLightColors
    CompositionLocalProvider(LocalAncillaColors provides extended) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = AncillaTypography,
            shapes = AncillaShapes,
            content = content,
        )
    }
}

@Composable
private fun AncillaThemePalettePreviewContent(title: String) {
    val colors = LocalAncillaColors.current
    Surface(
        color = colors.bg,
        contentColor = colors.fg,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                color = colors.fg,
            )
            Text(
                text = "Surface Hierarchy · Contrast & Semantic Tokens",
                style = MaterialTheme.typography.bodySmall,
                color = colors.fgMuted,
            )
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                SurfaceSwatch("bg", colors.bg, colors.fg, colors.border, Modifier.weight(1f))
                SurfaceSwatch("sidebar", colors.bgSidebar, colors.fg, colors.border, Modifier.weight(1f))
                SurfaceSwatch("raised", colors.bgRaised, colors.fg, colors.borderStrong, Modifier.weight(1f))
                SurfaceSwatch("sunken", colors.bgSunken, colors.fg, colors.border, Modifier.weight(1f))
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                TokenPill("BRAND", colors.brandSoft, colors.brandText, colors.brandLine, Modifier.weight(1f))
                TokenPill("CYBER", colors.cyberSoft, colors.cyberText, colors.cyberLine, Modifier.weight(1f))
                TokenPill("ION", colors.ionSoft, colors.ionText, colors.ionLine, Modifier.weight(1f))
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                TokenPill("OK", colors.okSoft, colors.okText, colors.ok.copy(alpha = 0.35f), Modifier.weight(1f))
                TokenPill("WARN", colors.warnSoft, colors.warnText, colors.warnLine, Modifier.weight(1f))
                TokenPill("DANGER", colors.dangerSoft, colors.dangerText, colors.danger.copy(alpha = 0.35f), Modifier.weight(1f))
            }
            Row(
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(AncillaRadii.promptWell))
                    .background(colors.bgRaised)
                    .border(1.dp, colors.border, RoundedCornerShape(AncillaRadii.promptWell))
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("Prompt Input 15sp", style = AncillaTextStyles.promptInput, color = colors.fg)
                    Text("MICRO LABEL 10SP", style = AncillaTextStyles.microLabel, color = colors.fgSubtle)
                }
                Text("1,248 tok", style = AncillaTextStyles.captionMono, color = colors.cyberText)
            }
        }
    }
}

@Composable
private fun SurfaceSwatch(
    label: String,
    fill: Color,
    fg: Color,
    border: Color,
    modifier: Modifier = Modifier,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(height = 44.dp, width = 72.dp)
            .clip(RoundedCornerShape(AncillaRadii.chip))
            .background(fill)
            .border(1.dp, border, RoundedCornerShape(AncillaRadii.chip)),
    ) {
        Text(
            text = label,
            style = AncillaTextStyles.captionMono,
            color = fg,
        )
    }
}

@Composable
private fun TokenPill(
    label: String,
    fill: Color,
    fg: Color,
    border: Color,
    modifier: Modifier = Modifier,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .clip(RoundedCornerShape(AncillaRadii.phaseCapsule))
            .background(fill)
            .border(1.dp, border, RoundedCornerShape(AncillaRadii.phaseCapsule))
            .padding(horizontal = 8.dp, vertical = 6.dp),
    ) {
        Text(
            text = label,
            style = AncillaTextStyles.microLabel,
            color = fg,
        )
    }
}

@Preview(
    name = "Theme Palette - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 380,
)
@Composable
private fun AncillaThemePaletteDarkPreview() {
    AncillaTheme(darkTheme = true) {
        AncillaThemePalettePreviewContent(title = "AMAZONIA WORKS · Dark")
    }
}

@Preview(
    name = "Theme Palette - Light",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 380,
)
@Composable
private fun AncillaThemePaletteLightPreview() {
    AncillaTheme(darkTheme = false) {
        AncillaThemePalettePreviewContent(title = "AMAZONIA WORKS · Light")
    }
}
