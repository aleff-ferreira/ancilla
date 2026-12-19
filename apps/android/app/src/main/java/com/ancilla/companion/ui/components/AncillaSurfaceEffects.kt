package com.ancilla.companion.ui.components

import android.animation.ValueAnimator
import android.content.res.Configuration
import android.database.ContentObserver
import android.graphics.Matrix
import android.graphics.SweepGradient
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.takeOrElse
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors
import java.math.BigDecimal
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Observes system reduced-motion preferences (`ANIMATOR_DURATION_SCALE == 0f` or
 * `!ValueAnimator.areAnimatorsEnabled()`). Under `LocalInspectionMode.current`, returns
 * `false` so Compose previews decide their own deterministic mid-flight snapshot.
 */
@Composable
fun rememberAncillaReducedMotion(): Boolean {
    if (LocalInspectionMode.current) {
        return false
    }
    val context = LocalContext.current
    var reduced by remember(context) { mutableStateOf(readSystemReducedMotion(context)) }

    DisposableEffect(context) {
        val resolver = context.contentResolver
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reduced = readSystemReducedMotion(context)
            }
        }
        val uri = runCatching {
            Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)
        }.getOrNull()
        if (uri != null) {
            runCatching { resolver.registerContentObserver(uri, false, observer) }
        }
        onDispose {
            runCatching { resolver.unregisterContentObserver(observer) }
        }
    }
    return reduced
}

private fun readSystemReducedMotion(context: android.content.Context): Boolean =
    runCatching {
        val scale = Settings.Global.getFloat(
            context.contentResolver,
            Settings.Global.ANIMATOR_DURATION_SCALE,
            1f,
        )
        scale == 0f || !ValueAnimator.areAnimatorsEnabled()
    }.getOrDefault(false)

object AncillaOrbitDefaults {
    val DefaultStrokeWidth: Dp = 1.75.dp
    const val PreviewFreezeDegrees: Float = 35f
    const val ReducedMotionDegrees: Float = 0f
}

/**
 * Builds the exact 15-stop twin-comet conic sweep gradient from `apps/web/src/theme.css:463-480`.
 */
fun buildOrbitGradientStops(colors: AncillaExtendedColors): List<Pair<Float, Color>> = listOf(
    0f / 360f to colors.orbitBase,
    24f / 360f to colors.brand.copy(alpha = 0.54f),
    52f / 360f to colors.brand,
    76f / 360f to colors.cyber,
    88f / 360f to colors.orbitCrest,
    100f / 360f to colors.cyber,
    128f / 360f to colors.cyber.copy(alpha = 0.44f),
    160f / 360f to colors.orbitBase,
    200f / 360f to colors.brand.copy(alpha = 0.50f),
    232f / 360f to colors.brand,
    256f / 360f to colors.cyber,
    268f / 360f to colors.orbitCrest,
    280f / 360f to colors.cyber,
    312f / 360f to colors.brand.copy(alpha = 0.44f),
    360f / 360f to colors.orbitBase,
)

/**
 * Renders the infinite twin-comet photonic perimeter orbit around a rounded shell when [active].
 *
 * Modifier ordering note: chain `.ancillaOrbitBorder(...)` **before** `.ancillaCardSurface(...)`
 * so the dark-mode outer cyber halo is not clipped by `ancillaCardSurface`'s `.clip(shape)`.
 */
fun Modifier.ancillaOrbitBorder(
    active: Boolean,
    cornerRadius: Dp,
    strokeWidth: Dp = AncillaOrbitDefaults.DefaultStrokeWidth,
    durationMillis: Int = AncillaMotion.DurOrbitComposerMs,
    colors: AncillaExtendedColors? = null,
): Modifier = composed {
    if (!active) {
        return@composed this
    }
    val resolvedColors = colors ?: LocalAncillaColors.current
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()

    val safeDurationMs = durationMillis.coerceAtLeast(1)
    val orbitDegreesState: State<Float> = if (!inspection && !reducedMotion) {
        val transition = rememberInfiniteTransition(label = "ancilla_orbit_border")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = safeDurationMs, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "orbit_degrees",
        )
    } else {
        val fixedDegrees = if (inspection) {
            AncillaOrbitDefaults.PreviewFreezeDegrees
        } else {
            AncillaOrbitDefaults.ReducedMotionDegrees
        }
        rememberUpdatedState(fixedDegrees)
    }

    val matrix = remember { Matrix() }

    drawWithCache {
        val stops = buildOrbitGradientStops(resolvedColors)
        val intColors = IntArray(stops.size) { index -> stops[index].second.toArgb() }
        val positions = FloatArray(stops.size) { index -> stops[index].first }

        onDrawWithContent {
            drawContent()
            if (size.width <= 0f || size.height <= 0f) return@onDrawWithContent

            val orbitDegrees = orbitDegreesState.value
            val strokePx = strokeWidth.toPx()
            val halfStroke = strokePx / 2f
            val insetWidth = (size.width - strokePx).coerceAtLeast(0f)
            val insetHeight = (size.height - strokePx).coerceAtLeast(0f)
            val insetSize = Size(insetWidth, insetHeight)
            val insetTopLeft = Offset(halfStroke, halfStroke)
            val insetRadius = (cornerRadius.toPx() - halfStroke).coerceAtLeast(0f)
            val corner = CornerRadius(insetRadius, insetRadius)

            if (resolvedColors.isDark) {
                drawRoundRect(
                    color = resolvedColors.cyber.copy(alpha = 0.14f),
                    topLeft = insetTopLeft,
                    size = insetSize,
                    cornerRadius = corner,
                    style = Stroke(width = strokePx * 2.5f),
                )
                drawRoundRect(
                    color = resolvedColors.cyber.copy(alpha = 0.22f),
                    topLeft = insetTopLeft,
                    size = insetSize,
                    cornerRadius = corner,
                    style = Stroke(width = strokePx * 1.5f),
                )
            }

            val cx = size.width * 0.5f
            val cy = size.height * 0.5f
            matrix.reset()
            matrix.setRotate(orbitDegrees - 90f, cx, cy)
            val shader = SweepGradient(cx, cy, intColors, positions).apply {
                setLocalMatrix(matrix)
            }

            drawRoundRect(
                brush = ShaderBrush(shader),
                topLeft = insetTopLeft,
                size = insetSize,
                cornerRadius = corner,
                style = Stroke(width = strokePx),
            )
        }
    }
}

/**
 * Draws the `--canvas-glow` atmospheric dual-lobe radial backdrop (`theme.css:81-83, 176-178`).
 */
fun Modifier.ancillaCanvasGlow(
    isDark: Boolean? = null,
    colors: AncillaExtendedColors? = null,
): Modifier = composed {
    val resolvedColors = colors ?: LocalAncillaColors.current
    val dark = isDark ?: resolvedColors.isDark

    drawBehind {
        drawRect(color = resolvedColors.bg)
        if (size.width <= 0f || size.height <= 0f) return@drawBehind

        val w = size.width
        val h = size.height

        clipRect {
            // Lobe 1: Brand emerald atmospheric top-center wash
            val lobe1Center = if (dark) Offset(0.50f * w, -0.10f * h) else Offset(0.48f * w, -0.08f * h)
            val lobe1Rx = 0.85f * w * 0.72f
            val lobe1Ry = 0.46f * h * 0.72f
            val lobe1MaxR = max(lobe1Rx, lobe1Ry).coerceAtLeast(1f)
            val lobe1Alpha = if (dark) 0.105f else 0.07f

            scale(
                scaleX = lobe1Rx / lobe1MaxR,
                scaleY = lobe1Ry / lobe1MaxR,
                pivot = lobe1Center,
            ) {
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            resolvedColors.brand.copy(alpha = lobe1Alpha),
                            Color.Transparent,
                        ),
                        center = lobe1Center,
                        radius = lobe1MaxR,
                    ),
                    radius = lobe1MaxR,
                    center = lobe1Center,
                )
            }

            // Lobe 2: Cyber cyan top-right telemetry wash
            val lobe2Center = if (dark) Offset(0.88f * w, 0.04f * h) else Offset(0.92f * w, 0.04f * h)
            val lobe2Rx = 0.58f * w * 0.72f
            val lobe2Ry = 0.40f * h * 0.72f
            val lobe2MaxR = max(lobe2Rx, lobe2Ry).coerceAtLeast(1f)
            val lobe2Alpha = if (dark) 0.075f else 0.055f

            scale(
                scaleX = lobe2Rx / lobe2MaxR,
                scaleY = lobe2Ry / lobe2MaxR,
                pivot = lobe2Center,
            ) {
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            resolvedColors.cyber.copy(alpha = lobe2Alpha),
                            Color.Transparent,
                        ),
                        center = lobe2Center,
                        radius = lobe2MaxR,
                    ),
                    radius = lobe2MaxR,
                    center = lobe2Center,
                )
            }
        }
    }
}

/**
 * Applies `--elev-card` surface styling: rounded fill, subtle perimeter border,
 * rounded-corner top specular arc highlight, and subtle contact AO shadow.
 *
 * Note: applies `.clip(RoundedCornerShape(cornerRadius))`; place `.ancillaOrbitBorder(...)`
 * before `.ancillaCardSurface(...)` when the dark-mode outer halo should remain unclipped.
 */
fun Modifier.ancillaCardSurface(
    cornerRadius: Dp = AncillaRadii.runCard,
    containerColor: Color? = null,
    borderColor: Color? = null,
    specularHighlight: Boolean = true,
    colors: AncillaExtendedColors? = null,
): Modifier = composed {
    val resolvedColors = colors ?: LocalAncillaColors.current
    val resolvedContainer = containerColor ?: resolvedColors.bgRaised
    val resolvedBorder = borderColor ?: resolvedColors.rimBorder
    val shape = RoundedCornerShape(cornerRadius)

    val borderBrush = if (resolvedColors.isDark && specularHighlight) {
        Brush.verticalGradient(
            colors = listOf(
                resolvedColors.rimTop,
                resolvedBorder,
            ),
        )
    } else {
        Brush.verticalGradient(listOf(resolvedBorder, resolvedBorder))
    }

    this
        .clip(shape)
        .background(resolvedContainer, shape)
        .border(width = 1.dp, brush = borderBrush, shape = shape)
        .drawWithCache {
            val topArcPath = Path()
            val hairlineColor = if (resolvedColors.isDark) {
                resolvedColors.rimTop
            } else {
                resolvedColors.rimTop.copy(alpha = 0.78f)
            }
            val aoColor = resolvedColors.aoContact
            onDrawWithContent {
                drawContent()
                if (size.width <= 0f || size.height <= 0f) return@onDrawWithContent

                val inset = 0.8.dp.toPx()
                val crPx = cornerRadius.toPx().coerceIn(0f, min(size.width, size.height) * 0.48f)
                val arcR = (crPx - inset).coerceAtLeast(1f)

                if (specularHighlight) {
                    topArcPath.rewind()
                    topArcPath.arcTo(
                        rect = Rect(inset, inset, inset + 2f * arcR, inset + 2f * arcR),
                        startAngleDegrees = 192f,
                        sweepAngleDegrees = 78f,
                        forceMoveTo = true,
                    )
                    topArcPath.lineTo(size.width - inset - arcR, inset)
                    topArcPath.arcTo(
                        rect = Rect(
                            size.width - inset - 2f * arcR,
                            inset,
                            size.width - inset,
                            inset + 2f * arcR,
                        ),
                        startAngleDegrees = 270f,
                        sweepAngleDegrees = 78f,
                        forceMoveTo = false,
                    )
                    val arcBrush = Brush.horizontalGradient(
                        0f to hairlineColor.copy(alpha = hairlineColor.alpha * 0.30f),
                        0.16f to hairlineColor,
                        0.84f to hairlineColor,
                        1f to hairlineColor.copy(alpha = hairlineColor.alpha * 0.30f),
                    )
                    drawPath(
                        path = topArcPath,
                        brush = arcBrush,
                        style = Stroke(width = 0.85.dp.toPx(), cap = StrokeCap.Round),
                    )
                }

                // Subtle bottom contact ambient occlusion
                val aoHeight = 3.dp.toPx().coerceAtMost(size.height * 0.25f)
                if (aoHeight > 0.5f) {
                    drawRect(
                        brush = Brush.verticalGradient(
                            colors = listOf(Color.Transparent, aoColor.copy(alpha = aoColor.alpha * 0.45f)),
                            startY = size.height - aoHeight,
                            endY = size.height,
                        ),
                        topLeft = Offset(0f, size.height - aoHeight),
                        size = Size(size.width, aoHeight),
                    )
                }
            }
        }
}

/**
 * Applies `.ancilla-surface-sunken` recessed well styling: `--bg-sunken` fill, calibrated top
 * inset ambient occlusion shadow, and subtle perimeter border.
 */
fun Modifier.ancillaSunkenSurface(
    cornerRadius: Dp = AncillaRadii.promptWell,
    containerColor: Color? = null,
    borderColor: Color? = null,
    colors: AncillaExtendedColors? = null,
): Modifier = composed {
    val resolvedColors = colors ?: LocalAncillaColors.current
    val resolvedContainer = containerColor ?: resolvedColors.bgSunken
    val resolvedBorder = borderColor ?: resolvedColors.border
    val shape = RoundedCornerShape(cornerRadius)

    this
        .clip(shape)
        .background(resolvedContainer, shape)
        .border(width = 1.dp, color = resolvedBorder, shape = shape)
        .drawWithCache {
            val insetShadowColor = Color.Black.copy(alpha = if (resolvedColors.isDark) 0.18f else 0.06f)
            val bottomCatchlight = if (resolvedColors.isDark) {
                Color.White.copy(alpha = 0.04f)
            } else {
                Color.White.copy(alpha = 0.55f)
            }
            val bottomArcPath = Path()
            onDrawWithContent {
                drawContent()
                if (size.width <= 0f || size.height <= 0f) return@onDrawWithContent

                val shadowH = 4.dp.toPx().coerceAtMost(size.height * 0.3f)
                if (shadowH > 0.5f) {
                    drawRect(
                        brush = Brush.verticalGradient(
                            colors = listOf(insetShadowColor, Color.Transparent),
                            startY = 0f,
                            endY = shadowH,
                        ),
                        topLeft = Offset.Zero,
                        size = Size(size.width, shadowH),
                    )
                }

                val inset = 0.8.dp.toPx()
                val crPx = cornerRadius.toPx().coerceIn(0f, min(size.width, size.height) * 0.48f)
                val arcR = (crPx - inset).coerceAtLeast(1f)
                bottomArcPath.rewind()
                bottomArcPath.arcTo(
                    rect = Rect(
                        inset,
                        size.height - inset - 2f * arcR,
                        inset + 2f * arcR,
                        size.height - inset,
                    ),
                    startAngleDegrees = 165f,
                    sweepAngleDegrees = -75f,
                    forceMoveTo = true,
                )
                bottomArcPath.lineTo(size.width - inset - arcR, size.height - inset)
                bottomArcPath.arcTo(
                    rect = Rect(
                        size.width - inset - 2f * arcR,
                        size.height - inset - 2f * arcR,
                        size.width - inset,
                        size.height - inset,
                    ),
                    startAngleDegrees = 90f,
                    sweepAngleDegrees = -75f,
                    forceMoveTo = false,
                )
                drawPath(
                    path = bottomArcPath,
                    color = bottomCatchlight,
                    style = Stroke(width = 0.75.dp.toPx(), cap = StrokeCap.Round),
                )
            }
        }
}

/**
 * Applies `.ancilla-surface-glass` translucent optical panel styling: calibrated glass fill,
 * perimeter rim border, rounded-corner top specular arc, and subtle contact AO.
 */
fun Modifier.ancillaGlassPanel(
    cornerRadius: Dp = AncillaRadii.composerOuter,
    containerColor: Color? = null,
    borderColor: Color? = null,
    colors: AncillaExtendedColors? = null,
): Modifier = composed {
    val resolvedColors = colors ?: LocalAncillaColors.current
    val resolvedContainer = containerColor ?: resolvedColors.glassBg
    val resolvedBorder = borderColor ?: resolvedColors.rimBorder
    val shape = RoundedCornerShape(cornerRadius)

    val borderBrush = Brush.verticalGradient(
        colors = listOf(
            resolvedColors.rimTop,
            resolvedBorder,
        ),
    )

    this
        .clip(shape)
        .background(resolvedContainer, shape)
        .border(width = 1.dp, brush = borderBrush, shape = shape)
        .drawWithCache {
            val topArcPath = Path()
            val hairline = resolvedColors.rimTop
            val aoColor = resolvedColors.aoContact
            onDrawWithContent {
                drawContent()
                if (size.width <= 0f || size.height <= 0f) return@onDrawWithContent

                val inset = 0.8.dp.toPx()
                val crPx = cornerRadius.toPx().coerceIn(0f, min(size.width, size.height) * 0.48f)
                topArcPath.rewind()
                if (crPx > inset) {
                    val arcR = (crPx - inset).coerceAtLeast(1f)
                    topArcPath.arcTo(
                        rect = Rect(inset, inset, inset + 2f * arcR, inset + 2f * arcR),
                        startAngleDegrees = 192f,
                        sweepAngleDegrees = 78f,
                        forceMoveTo = true,
                    )
                    topArcPath.lineTo(size.width - inset - arcR, inset)
                    topArcPath.arcTo(
                        rect = Rect(
                            size.width - inset - 2f * arcR,
                            inset,
                            size.width - inset,
                            inset + 2f * arcR,
                        ),
                        startAngleDegrees = 270f,
                        sweepAngleDegrees = 78f,
                        forceMoveTo = false,
                    )
                } else {
                    topArcPath.moveTo(inset, inset)
                    topArcPath.lineTo(size.width - inset, inset)
                }
                drawPath(
                    path = topArcPath,
                    color = hairline,
                    style = Stroke(width = 0.85.dp.toPx(), cap = StrokeCap.Round),
                )

                val aoH = 4.dp.toPx().coerceAtMost(size.height * 0.25f)
                if (aoH > 0.5f) {
                    drawRect(
                        brush = Brush.verticalGradient(
                            colors = listOf(Color.Transparent, aoColor.copy(alpha = aoColor.alpha * 0.35f)),
                            startY = size.height - aoH,
                            endY = size.height,
                        ),
                        topLeft = Offset(0f, size.height - aoH),
                        size = Size(size.width, aoH),
                    )
                }
            }
        }
}

internal object RollingDigitsPolicy {
    enum class RollDirection {
        Up,
        Down,
    }

    private val leadingNumberRegex = Regex("""^[+-]?\d[\d,]*(?:\.\d+)?""")

    private fun parseLeadingNumber(raw: String): BigDecimal? {
        val match = leadingNumberRegex.find(raw.trim()) ?: return null
        return match.value.replace(",", "").toBigDecimalOrNull()
    }

    fun resolveDirection(previous: String, next: String): RollDirection {
        val prevNum = parseLeadingNumber(previous)
        val nextNum = parseLeadingNumber(next)
        return if (prevNum != null && nextNum != null && nextNum < prevNum) {
            RollDirection.Down
        } else {
            RollDirection.Up
        }
    }

    fun splitCodePoints(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val units = ArrayList<String>(text.codePointCount(0, text.length))
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            val count = Character.charCount(cp)
            units.add(text.substring(i, i + count))
            i += count
        }
        return units
    }

    fun shouldAnimate(elapsedSinceLastMs: Long, reducedMotion: Boolean): Boolean =
        !reducedMotion && elapsedSinceLastMs >= AncillaMotion.DurDigitsCooldownMs
}

internal fun resolveSafeLineHeightSp(style: TextStyle): TextUnit {
    val safeFontSize = style.fontSize.takeOrElse { 14.sp }
    return when {
        style.lineHeight.isSp && style.lineHeight.value.isFinite() && style.lineHeight.value > 0f ->
            style.lineHeight
        style.lineHeight.isEm &&
            style.lineHeight.value.isFinite() &&
            style.lineHeight.value > 0f &&
            safeFontSize.isSp &&
            safeFontSize.value.isFinite() &&
            safeFontSize.value > 0f ->
            (safeFontSize.value * style.lineHeight.value).sp
        safeFontSize.isSp && safeFontSize.value.isFinite() && safeFontSize.value > 0f ->
            (safeFontSize.value * 1.3f).sp
        else -> (14f * 1.3f).sp
    }
}

/**
 * Animated tabular-numeric counter display that rolls changed digits vertically, snapping
 * immediately when updates arrive within the 700ms cooldown or when reduced motion is active.
 */
@Composable
fun RollingDigits(
    value: String,
    modifier: Modifier = Modifier,
    style: TextStyle = LocalTextStyle.current,
    color: Color = Color.Unspecified,
) {
    val reducedMotion = rememberAncillaReducedMotion()
    val inspection = LocalInspectionMode.current
    val resolvedStyle = remember(style) { style.copy(fontFeatureSettings = "tnum") }
    val resolvedColor = if (color != Color.Unspecified) color else LocalContentColor.current

    var prevText by remember { mutableStateOf(value) }
    var currentText by remember { mutableStateOf(value) }
    var rollDirection by remember { mutableStateOf(RollingDigitsPolicy.RollDirection.Up) }
    var lastAnimationMs by remember { mutableLongStateOf(Long.MIN_VALUE / 2) }
    val progress = remember { Animatable(1f) }

    LaunchedEffect(value, reducedMotion, inspection) {
        if (value == currentText) return@LaunchedEffect

        val now = System.currentTimeMillis()
        val elapsed = if (lastAnimationMs < 0L) Long.MAX_VALUE else now - lastAnimationMs
        val shouldRoll = !inspection && RollingDigitsPolicy.shouldAnimate(elapsed, reducedMotion)

        if (!shouldRoll) {
            prevText = value
            currentText = value
            progress.snapTo(1f)
            return@LaunchedEffect
        }

        lastAnimationMs = now
        rollDirection = RollingDigitsPolicy.resolveDirection(currentText, value)
        prevText = currentText
        currentText = value
        progress.snapTo(0f)
        progress.animateTo(
            targetValue = 1f,
            animationSpec = tween(
                durationMillis = AncillaMotion.DurDigitsMs,
                easing = AncillaMotion.EaseDigits,
            ),
        )
        prevText = value
    }

    val density = LocalDensity.current
    val lineHeightSp = resolveSafeLineHeightSp(resolvedStyle)
    val cellHeightPx = with(density) { lineHeightSp.toPx() }.let { px ->
        if (px.isFinite() && px > 0f) px else 1f
    }
    val animFraction = progress.value
    val isRolling = animFraction < 1f && prevText != currentText

    val currentUnits = remember(currentText) { RollingDigitsPolicy.splitCodePoints(currentText) }
    val prevUnits = remember(prevText) { RollingDigitsPolicy.splitCodePoints(prevText) }

    Row(
        modifier = modifier.semantics { contentDescription = value },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for (idx in currentUnits.indices) {
            val newChar = currentUnits[idx]
            val oldChar = prevUnits.getOrNull(idx) ?: ""

            if (!isRolling || oldChar == newChar) {
                Text(
                    text = newChar,
                    style = resolvedStyle,
                    color = resolvedColor,
                    softWrap = false,
                )
            } else {
                val isDown = rollDirection == RollingDigitsPolicy.RollDirection.Down
                val oldOffsetY = if (isDown) {
                    (animFraction * cellHeightPx).roundToInt()
                } else {
                    (-animFraction * cellHeightPx).roundToInt()
                }
                val newOffsetY = if (isDown) {
                    ((animFraction - 1f) * cellHeightPx).roundToInt()
                } else {
                    ((1f - animFraction) * cellHeightPx).roundToInt()
                }

                Box(
                    modifier = Modifier.clipToBounds(),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = oldChar,
                        style = resolvedStyle,
                        color = resolvedColor.copy(alpha = (1f - animFraction).coerceIn(0f, 1f)),
                        softWrap = false,
                        modifier = Modifier.offset { IntOffset(0, oldOffsetY) },
                    )
                    Text(
                        text = newChar,
                        style = resolvedStyle,
                        color = resolvedColor.copy(alpha = animFraction.coerceIn(0f, 1f)),
                        softWrap = false,
                        modifier = Modifier.offset { IntOffset(0, newOffsetY) },
                    )
                }
            }
        }
    }
}

private class SwapMountFlag(var mounted: Boolean = false)

/**
 * Transitions between icon glyphs with a 180ms scale + fade (and optional API 31+ blur dissolve)
 * matching `SwapIcon` in `sourced.tsx:552-580`, disabled cleanly under reduced motion.
 */
@Composable
fun <T> SwapIcon(
    targetState: T,
    modifier: Modifier = Modifier,
    label: String = "swap_icon",
    content: @Composable (T) -> Unit,
) {
    val reducedMotion = rememberAncillaReducedMotion()
    val inspection = LocalInspectionMode.current
    val mountFlag = remember { SwapMountFlag() }
    SideEffect {
        mountFlag.mounted = true
    }

    AnimatedContent(
        targetState = targetState,
        modifier = modifier,
        transitionSpec = {
            if (reducedMotion) {
                EnterTransition.None togetherWith ExitTransition.None
            } else {
                (
                    fadeIn(tween(AncillaMotion.DurSwapMs, easing = AncillaMotion.EaseOut)) +
                        scaleIn(
                            initialScale = 0.4f,
                            animationSpec = tween(AncillaMotion.DurSwapMs, easing = AncillaMotion.EaseOut),
                        )
                    ) togetherWith (
                    fadeOut(tween(AncillaMotion.DurSwapMs, easing = AncillaMotion.EaseOut)) +
                        scaleOut(
                            targetScale = 0.4f,
                            animationSpec = tween(AncillaMotion.DurSwapMs, easing = AncillaMotion.EaseOut),
                        )
                    )
            }
        },
        contentAlignment = Alignment.Center,
        label = label,
    ) { state ->
        val canBlur = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !inspection && !reducedMotion
        val isExiting = state != targetState
        val blurRadius = if (canBlur) {
            val anim = remember(state) { Animatable(if (mountFlag.mounted) 6f else 0f) }
            LaunchedEffect(state, isExiting) {
                val targetBlur = if (isExiting) 6f else 0f
                if (anim.value != targetBlur) {
                    anim.animateTo(
                        targetValue = targetBlur,
                        animationSpec = tween(AncillaMotion.DurSwapMs, easing = AncillaMotion.EaseOut),
                    )
                }
            }
            anim.value
        } else {
            0f
        }

        Box(
            contentAlignment = Alignment.Center,
            modifier = if (canBlur && blurRadius > 0.15f) {
                Modifier.graphicsLayer {
                    renderEffect = BlurEffect(blurRadius, blurRadius, TileMode.Decal)
                }
            } else {
                Modifier
            },
        ) {
            content(state)
        }
    }
}

@Composable
private fun SurfaceEffectsPreviewContent(isDark: Boolean) {
    val colors = LocalAncillaColors.current
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .ancillaCanvasGlow(isDark = isDark, colors = colors)
            .padding(16.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .ancillaOrbitBorder(
                        active = true,
                        cornerRadius = AncillaRadii.composerOuter,
                        colors = colors,
                    )
                    .ancillaCardSurface(
                        cornerRadius = AncillaRadii.composerOuter,
                        colors = colors,
                    )
                    .padding(16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = if (isDark) "Perimeter Orbit · Dark" else "Perimeter Orbit · Light",
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.fg,
                        )
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "ACTIVE WAVES",
                                style = AncillaTextStyles.microLabel,
                                color = colors.cyberText,
                            )
                            RollingDigits(
                                value = "42",
                                style = AncillaTextStyles.numericMono,
                                color = colors.brandText,
                            )
                        }
                    }
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(colors.brand),
                    ) {
                        SwapIcon(targetState = isDark) { dark ->
                            Icon(
                                imageVector = if (dark) Icons.Default.Stop else Icons.AutoMirrored.Filled.Send,
                                contentDescription = "Action",
                                tint = colors.brandFg,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .ancillaCardSurface(
                        cornerRadius = AncillaRadii.runCard,
                        colors = colors,
                    )
                    .padding(14.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = "Specular Top-Hairline Card",
                        style = MaterialTheme.typography.titleSmall,
                        color = colors.fg,
                    )
                    Text(
                        text = "Canvas glow backdrop + raised shell elevation",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                }
            }
        }
    }
}

@Preview(
    name = "Surface Effects & Primitives - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 380,
)
@Composable
private fun AncillaSurfaceEffectsDarkPreview() {
    AncillaTheme(darkTheme = true) {
        SurfaceEffectsPreviewContent(isDark = true)
    }
}

@Preview(
    name = "Surface Effects & Primitives - Light",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 380,
)
@Composable
private fun AncillaSurfaceEffectsLightPreview() {
    AncillaTheme(darkTheme = false) {
        SurfaceEffectsPreviewContent(isDark = false)
    }
}
