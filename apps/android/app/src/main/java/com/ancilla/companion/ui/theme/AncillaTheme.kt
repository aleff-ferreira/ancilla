package com.ancilla.companion.ui.theme

import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.TweenSpec
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs

object AncillaPalette {
    val ObsidianVoid = Color(0xFF04060A)
    val PureBlack = Color(0xFF000000)
    val DeepSlate = Color(0xFF080C14)
    val SurfaceLow = Color(0xFF0B101B)
    val SurfaceMid = Color(0xFF111827)
    val SurfaceHigh = Color(0xFF182235)
    val SurfaceHighest = Color(0xFF212E45)
    val SurfaceBright = Color(0xFF1A2436)

    val InkPrimary = Color(0xFFF1F5F9)
    val InkMuted = Color(0xFF9BAAC0)

    val LuminousCyan = Color(0xFF4CD8FF)
    val OnCyan = Color(0xFF002633)
    val CyanDeep = Color(0xFF0A3852)
    val CyanTint = Color(0xFFD7F5FF)

    val ElectricIndigo = Color(0xFF919CFF)
    val OnIndigo = Color(0xFF10164A)
    val IndigoDeep = Color(0xFF1F2758)
    val IndigoTint = Color(0xFFE0E5FF)

    val BioEmerald = Color(0xFF34E0A1)
    val OnEmerald = Color(0xFF002B1B)
    val EmeraldDeep = Color(0xFF0A3B2B)
    val EmeraldTint = Color(0xFFC7FBE4)

    val CoralRed = Color(0xFFFF6B7A)
    val OnCoral = Color(0xFF470812)
    val CoralDeep = Color(0xFF3F1018)
    val CoralTint = Color(0xFFFFD9DD)

    val AmberWarning = Color(0xFFFBBF24)
    val AmberContainer = Color(0xFF332506)
    val OnAmberContainer = Color(0xFFFEF3C7)

    val Outline = Color(0xFF384863)
    val OutlineVariant = Color(0xFF1C2638)
}

private val AncillaDarkColors = darkColorScheme(
    primary = AncillaPalette.LuminousCyan,
    onPrimary = AncillaPalette.OnCyan,
    primaryContainer = AncillaPalette.CyanDeep,
    onPrimaryContainer = AncillaPalette.CyanTint,
    inversePrimary = Color(0xFF006783),
    secondary = AncillaPalette.ElectricIndigo,
    onSecondary = AncillaPalette.OnIndigo,
    secondaryContainer = AncillaPalette.IndigoDeep,
    onSecondaryContainer = AncillaPalette.IndigoTint,
    tertiary = AncillaPalette.BioEmerald,
    onTertiary = AncillaPalette.OnEmerald,
    tertiaryContainer = AncillaPalette.EmeraldDeep,
    onTertiaryContainer = AncillaPalette.EmeraldTint,
    background = AncillaPalette.ObsidianVoid,
    onBackground = AncillaPalette.InkPrimary,
    surface = AncillaPalette.DeepSlate,
    onSurface = AncillaPalette.InkPrimary,
    surfaceVariant = AncillaPalette.SurfaceHigh,
    onSurfaceVariant = AncillaPalette.InkMuted,
    surfaceTint = AncillaPalette.LuminousCyan,
    inverseSurface = AncillaPalette.InkPrimary,
    inverseOnSurface = AncillaPalette.DeepSlate,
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
    scrim = AncillaPalette.PureBlack,
)

@Immutable
data class AncillaExtendedColors(
    val orbCore: Color = AncillaPalette.LuminousCyan,
    val orbHalo: Color = AncillaPalette.ElectricIndigo,
    val orbPulse: Color = AncillaPalette.BioEmerald,
    val amberWarning: Color = AncillaPalette.AmberWarning,
    val amberContainer: Color = AncillaPalette.AmberContainer,
    val onAmberContainer: Color = AncillaPalette.OnAmberContainer,
    val bargeInCoral: Color = AncillaPalette.CoralRed,
    val glowIntensity: Float = 0.6f,
)

val LocalAncillaExtendedColors = staticCompositionLocalOf { AncillaExtendedColors() }

/**
 * Derives a luminous AMOLED-friendly (core, halo, pulse) palette from the synced
 * desktop `AssistantProfile.character.avatar.hue` (`0..360`, default `232`).
 */
fun orbColorsForHue(hue: Int, glow: Int = 60): AncillaExtendedColors {
    val normHue = ((hue % 360) + 360) % 360
    // Default desktop hue 232 maps directly to Ancilla's signature cyan-indigo signature.
    val (core, halo, pulse) = if (abs(normHue - 232) <= 6) {
        Triple(
            AncillaPalette.LuminousCyan,
            AncillaPalette.ElectricIndigo,
            AncillaPalette.BioEmerald,
        )
    } else {
        val coreHue = normHue.toFloat()
        val haloHue = ((normHue + 38) % 360).toFloat()
        val pulseHue = ((normHue + 315) % 360).toFloat()
        Triple(
            hslColor(coreHue, 0.92f, 0.66f),
            hslColor(haloHue, 0.86f, 0.72f),
            hslColor(pulseHue, 0.82f, 0.64f),
        )
    }
    return AncillaExtendedColors(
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
        fontSize = 32.sp,
        lineHeight = 38.sp,
        letterSpacing = (-0.5).sp,
    ),
    headlineMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 26.sp,
        lineHeight = 32.sp,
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
        lineHeight = 26.sp,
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
        fontSize = 16.sp,
        lineHeight = 24.sp,
        letterSpacing = 0.15.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        letterSpacing = 0.15.sp,
    ),
    bodySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.25.sp,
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
        lineHeight = 14.sp,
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
}

@Composable
fun AncillaTheme(
    avatarHue: Int = 232,
    avatarGlow: Int = 60,
    content: @Composable () -> Unit,
) {
    val extended = orbColorsForHue(hue = avatarHue, glow = avatarGlow)
    CompositionLocalProvider(LocalAncillaExtendedColors provides extended) {
        MaterialTheme(
            colorScheme = AncillaDarkColors,
            typography = AncillaTypography,
            shapes = AncillaShapes,
            content = content,
        )
    }
}
