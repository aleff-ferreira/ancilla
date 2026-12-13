package com.ancilla.companion.ui.components

import android.content.res.Configuration
import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.StartOffsetType
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.ui.theme.AncillaDarkExtendedColors
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaLightExtendedColors
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors
import com.ancilla.companion.ui.theme.orbColorsForHue
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

enum class AncillaOrbToneMode {
    SYNAPTIC,
    BRAND,
    CYBER,
    ION,
}

enum class VoiceOrbState {
    IDLE,
    LISTENING,
    THINKING,
    SPEAKING,
    ERROR,
}

internal enum class SynapseTone {
    CYBER,
    BRAND,
    ION,
}

internal data class SynapseArmSpec(
    val id: Int,
    val startX: Float,
    val startY: Float,
    val c1X: Float,
    val c1Y: Float,
    val c2X: Float,
    val c2Y: Float,
    val endX: Float,
    val endY: Float,
    val branchStartX: Float,
    val branchStartY: Float,
    val branchEndX: Float,
    val branchEndY: Float,
    val gateX: Float,
    val gateY: Float,
    val durMs: Int,
    val beginMs: Int,
    val inward: Boolean,
    val tone: SynapseTone,
    val traceDelayFraction: Float,
)

internal const val HEX_DIE_PATH_DATA =
    "M 16 3.2 L 27.1 9.6 L 27.1 22.4 L 16 28.8 L 4.9 22.4 L 4.9 9.6 Z"
internal const val HEX_RIPPLE_PATH_DATA =
    "M 16 5.2 L 25.4 10.6 L 25.4 21.4 L 16 26.8 L 6.6 21.4 L 6.6 10.6 Z"
internal const val INNER_GATE_LATTICE_DATA =
    "M 16 7.8 L 23.1 11.9 L 23.1 20.1 L 16 24.2 L 8.9 20.1 L 8.9 11.9 Z"
internal const val SOMA_COLLAR_PATH_DATA =
    "M 16 11.2 L 19.4 12.6 L 20.8 16 L 19.4 19.4 L 16 20.8 L 12.6 19.4 L 11.2 16 L 12.6 12.6 Z"
internal const val SOMA_CORE_PATH_DATA =
    "M 16 12.6 L 19.4 16 L 16 19.4 L 12.6 16 Z"

internal val SYNAPSE_ARMS: List<SynapseArmSpec> = listOf(
    SynapseArmSpec(
        id = 0,
        startX = 16f, startY = 11.4f,
        c1X = 16f, c1Y = 9.1f,
        c2X = 14.5f, c2Y = 7.4f,
        endX = 16f, endY = 3.2f,
        branchStartX = 15.4f, branchStartY = 7.7f,
        branchEndX = 18.6f, branchEndY = 6.2f,
        gateX = 15.4f, gateY = 7.7f,
        durMs = 1480, beginMs = 0,
        inward = false, tone = SynapseTone.CYBER,
        traceDelayFraction = 0f / 2.10f,
    ),
    SynapseArmSpec(
        id = 1,
        startX = 19.9f, startY = 13.7f,
        c1X = 21.9f, c1Y = 12.6f,
        c2X = 23.2f, c2Y = 10.6f,
        endX = 27.1f, endY = 9.6f,
        branchStartX = 22.8f, branchStartY = 11.5f,
        branchEndX = 24.4f, branchEndY = 14.4f,
        gateX = 22.8f, gateY = 11.5f,
        durMs = 1780, beginMs = 320,
        inward = false, tone = SynapseTone.BRAND,
        traceDelayFraction = 0.35f / 2.10f,
    ),
    SynapseArmSpec(
        id = 2,
        startX = 19.9f, startY = 18.3f,
        c1X = 21.9f, c1Y = 19.4f,
        c2X = 23.7f, c2Y = 19.8f,
        endX = 27.1f, endY = 22.4f,
        branchStartX = 22.9f, branchStartY = 19.8f,
        branchEndX = 21.3f, branchEndY = 22.6f,
        gateX = 22.9f, gateY = 19.8f,
        durMs = 2120, beginMs = 640,
        inward = true, tone = SynapseTone.ION,
        traceDelayFraction = 0.70f / 2.10f,
    ),
    SynapseArmSpec(
        id = 3,
        startX = 16f, startY = 20.6f,
        c1X = 16f, c1Y = 22.9f,
        c2X = 17.5f, c2Y = 24.6f,
        endX = 16f, endY = 28.8f,
        branchStartX = 16.6f, branchStartY = 24.3f,
        branchEndX = 13.4f, branchEndY = 25.8f,
        gateX = 16.6f, gateY = 24.3f,
        durMs = 1640, beginMs = 940,
        inward = false, tone = SynapseTone.CYBER,
        traceDelayFraction = 1.05f / 2.10f,
    ),
    SynapseArmSpec(
        id = 4,
        startX = 12.1f, startY = 18.3f,
        c1X = 10.1f, c1Y = 19.4f,
        c2X = 8.8f, c2Y = 21.4f,
        endX = 4.9f, endY = 22.4f,
        branchStartX = 9.2f, branchStartY = 20.5f,
        branchEndX = 7.6f, branchEndY = 17.6f,
        gateX = 9.2f, gateY = 20.5f,
        durMs = 1940, beginMs = 480,
        inward = false, tone = SynapseTone.BRAND,
        traceDelayFraction = 1.40f / 2.10f,
    ),
    SynapseArmSpec(
        id = 5,
        startX = 12.1f, startY = 13.7f,
        c1X = 10.1f, c1Y = 12.6f,
        c2X = 8.3f, c2Y = 12.2f,
        endX = 4.9f, endY = 9.6f,
        branchStartX = 9.1f, branchStartY = 12.2f,
        branchEndX = 10.7f, branchEndY = 9.4f,
        gateX = 9.1f, gateY = 12.2f,
        durMs = 2260, beginMs = 1180,
        inward = true, tone = SynapseTone.ION,
        traceDelayFraction = 1.75f / 2.10f,
    ),
)

private val AxonFireEase = CubicBezierEasing(0.32f, 0.04f, 0.28f, 1f)
private val RippleEase = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)

private const val AGSL_ORB_SHADER = """
uniform float2 iResolution;
uniform float iTime;
uniform float iEnergy;
uniform float iBargeFlash;
uniform float4 iCoreColor;
uniform float4 iHaloColor;
uniform float4 iCoralColor;

half4 main(float2 fragCoord) {
    float minDim = max(min(iResolution.x, iResolution.y), 1.0);
    float2 uv = (fragCoord - 0.5 * iResolution) / minDim;
    float d = length(uv);
    float angle = atan(uv.y, uv.x);

    float w1 = sin(angle * 3.0 + iTime * 2.1) * (0.015 + 0.035 * iEnergy);
    float w2 = cos(angle * 5.0 - iTime * 1.6) * (0.010 + 0.025 * iEnergy);
    float radialWarp = d + w1 + w2;

    float coreMask = smoothstep(0.32 + 0.05 * iEnergy, 0.03, radialWarp);
    float rimRadius = 0.25 + 0.06 * iEnergy;
    float rim = exp(-pow((radialWarp - rimRadius) * 14.5, 2.0));
    float outerHalo = smoothstep(0.49, 0.14, d) * (0.30 + 0.40 * iEnergy);

    float mixWave = 0.5 + 0.5 * sin(angle * 2.0 - iTime * 1.4 + d * 8.0);
    float3 baseCol = mix(iCoreColor.rgb, iHaloColor.rgb, mixWave);
    float3 flashCol = mix(baseCol, iCoralColor.rgb, clamp(iBargeFlash, 0.0, 1.0));

    float3 rgb = flashCol * (coreMask * 0.72 + rim * 0.95 + outerHalo * 0.45);
    float alpha = clamp(coreMask * 0.85 + rim * 0.90 + outerHalo * 0.55, 0.0, 1.0);
    alpha *= smoothstep(0.50, 0.40, d);
    return half4(rgb * alpha, alpha);
}
"""

/**
 * Pure mapping from Companion voice call props to [VoiceOrbState] for UI rendering and unit testing.
 */
fun resolveVoiceOrbState(
    callState: VoiceProtocol.CallState,
    isCallActive: Boolean,
    isMuted: Boolean,
    hasError: Boolean = false,
): VoiceOrbState = when {
    hasError -> VoiceOrbState.ERROR
    isMuted && isCallActive -> VoiceOrbState.ERROR
    callState == VoiceProtocol.CallState.LISTENING -> VoiceOrbState.LISTENING
    callState == VoiceProtocol.CallState.THINKING -> VoiceOrbState.THINKING
    callState == VoiceProtocol.CallState.SPEAKING -> VoiceOrbState.SPEAKING
    else -> VoiceOrbState.IDLE
}

/**
 * Pure palette & copy resolution for [AncillaOrbPanel], keeping luminous non-text accents
 * ([accentColor]) separate from WCAG AA-accessible state title ink ([titleColor]).
 */
internal data class OrbPanelPalette(
    val title: String,
    val hint: String,
    val compactHint: String,
    val accentColor: Color,
    val titleColor: Color,
)

internal fun resolveOrbPanelPalette(
    orbState: VoiceOrbState,
    hasError: Boolean,
    isMuted: Boolean,
    isCallActive: Boolean,
    extended: AncillaExtendedColors,
    isBargeIn: Boolean = false,
): OrbPanelPalette = when {
    isBargeIn -> OrbPanelPalette(
        title = "Interrupted",
        hint = "Listening for your next words",
        compactHint = "Listening for next words",
        accentColor = extended.bargeInCoral,
        titleColor = extended.bargeInCoral,
    )
    hasError -> OrbPanelPalette(
        title = "Voice Error",
        hint = "Audio stream interrupted · Tap orb to retry",
        compactHint = "Voice error · Tap to retry",
        accentColor = extended.danger,
        titleColor = extended.dangerText,
    )
    orbState == VoiceOrbState.ERROR && isMuted && isCallActive -> OrbPanelPalette(
        title = "Muted",
        hint = "Tap mic to resume listening",
        compactHint = "Mic muted",
        accentColor = extended.danger,
        titleColor = extended.dangerText,
    )
    orbState == VoiceOrbState.ERROR -> OrbPanelPalette(
        title = "Voice Error",
        hint = "Audio stream interrupted · Tap orb to retry",
        compactHint = "Voice error · Tap to retry",
        accentColor = extended.danger,
        titleColor = extended.dangerText,
    )
    orbState == VoiceOrbState.LISTENING -> OrbPanelPalette(
        title = "Listening",
        hint = "Speak naturally · Tap orb to stop",
        compactHint = "Speak naturally",
        accentColor = extended.brand,
        titleColor = extended.brandText,
    )
    orbState == VoiceOrbState.THINKING -> OrbPanelPalette(
        title = "Thinking",
        hint = "Assembling context & reply...",
        compactHint = "Thinking...",
        accentColor = extended.cyber,
        titleColor = extended.cyberText,
    )
    orbState == VoiceOrbState.SPEAKING -> OrbPanelPalette(
        title = "Speaking",
        hint = "Tap orb or speak to interrupt",
        compactHint = "Tap orb to interrupt",
        accentColor = extended.cyber,
        titleColor = extended.cyberText,
    )
    isCallActive -> OrbPanelPalette(
        title = "Call Active",
        hint = "Hands-free voice ready",
        compactHint = "Voice active",
        accentColor = extended.brand,
        titleColor = extended.brandText,
    )
    else -> OrbPanelPalette(
        title = "Voice Ready",
        hint = "Tap orb to start hands-free call",
        compactHint = "Tap orb to call",
        accentColor = extended.brandText,
        titleColor = extended.brandText,
    )
}

private class SynapticDieGeometry {
    val hexDiePath = Path().apply {
        moveTo(16f, 3.2f)
        lineTo(27.1f, 9.6f)
        lineTo(27.1f, 22.4f)
        lineTo(16f, 28.8f)
        lineTo(4.9f, 22.4f)
        lineTo(4.9f, 9.6f)
        close()
    }
    val hexRipplePath = Path().apply {
        moveTo(16f, 5.2f)
        lineTo(25.4f, 10.6f)
        lineTo(25.4f, 21.4f)
        lineTo(16f, 26.8f)
        lineTo(6.6f, 21.4f)
        lineTo(6.6f, 10.6f)
        close()
    }
    val innerLatticePath = Path().apply {
        moveTo(16f, 7.8f)
        lineTo(23.1f, 11.9f)
        lineTo(23.1f, 20.1f)
        lineTo(16f, 24.2f)
        lineTo(8.9f, 20.1f)
        lineTo(8.9f, 11.9f)
        close()
    }
    val somaCollarPath = Path().apply {
        moveTo(16f, 11.2f)
        lineTo(19.4f, 12.6f)
        lineTo(20.8f, 16f)
        lineTo(19.4f, 19.4f)
        lineTo(16f, 20.8f)
        lineTo(12.6f, 19.4f)
        lineTo(11.2f, 16f)
        lineTo(12.6f, 12.6f)
        close()
    }
    val somaCorePath = Path().apply {
        moveTo(16f, 12.6f)
        lineTo(19.4f, 16f)
        lineTo(16f, 19.4f)
        lineTo(12.6f, 16f)
        close()
    }

    val hexDieMeasure = PathMeasure().apply { setPath(hexDiePath, false) }
    val hexDieLength: Float = hexDieMeasure.length

    val innerLatticeMeasure = PathMeasure().apply { setPath(innerLatticePath, false) }
    val innerLatticeLength: Float = innerLatticeMeasure.length

    val armPaths: List<Path> = SYNAPSE_ARMS.map { arm ->
        Path().apply {
            moveTo(arm.startX, arm.startY)
            cubicTo(arm.c1X, arm.c1Y, arm.c2X, arm.c2Y, arm.endX, arm.endY)
        }
    }
    val armBranchPaths: List<Path> = SYNAPSE_ARMS.map { arm ->
        Path().apply {
            moveTo(arm.branchStartX, arm.branchStartY)
            lineTo(arm.branchEndX, arm.branchEndY)
        }
    }
    val armMeasures: List<PathMeasure> = armPaths.map { path ->
        PathMeasure().apply { setPath(path, false) }
    }
    val armLengths: FloatArray = FloatArray(SYNAPSE_ARMS.size) { index ->
        armMeasures[index].length
    }

    // Reusable scratch paths for PathMeasure.getSegment to eliminate per-frame allocations
    val scratchSegmentA = Path()
    val scratchSegmentB = Path()
}

internal data class SynapticDiePalette(
    val brand: Color,
    val cyber: Color,
    val ion: Color,
    val orbitCrest: Color,
    val orbCoreHi: Color,
    val bgRaised: Color,
)

internal fun resolveDiePalette(
    extended: AncillaExtendedColors,
    toneMode: AncillaOrbToneMode,
    avatarHue: Int,
    overridePrimary: Color? = null,
): SynapticDiePalette {
    val defaultScheme = if (extended.isDark) AncillaDarkExtendedColors else AncillaLightExtendedColors
    val hasExtendedCustomOrbColors =
        extended.orbCore != defaultScheme.orbCore ||
            extended.orbHalo != defaultScheme.orbHalo ||
            extended.orbPulse != defaultScheme.orbPulse
    val normHue = ((avatarHue % 360) + 360) % 360
    val hasExplicitCustomHue = abs(normHue - 232) > 6
    val useCustomHue = toneMode == AncillaOrbToneMode.SYNAPTIC &&
        (hasExplicitCustomHue || hasExtendedCustomOrbColors)
    val hueColors = if (hasExplicitCustomHue) {
        orbColorsForHue(avatarHue, isDark = extended.isDark)
    } else {
        extended
    }

    return when {
        overridePrimary != null -> SynapticDiePalette(
            brand = overridePrimary,
            cyber = overridePrimary,
            ion = extended.bargeInCoral,
            orbitCrest = extended.orbCoreHi,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
        toneMode == AncillaOrbToneMode.BRAND -> SynapticDiePalette(
            brand = extended.brand,
            cyber = extended.brandHover,
            ion = extended.cyber,
            orbitCrest = extended.orbitCrest,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
        toneMode == AncillaOrbToneMode.CYBER -> SynapticDiePalette(
            brand = extended.cyber,
            cyber = extended.cyber,
            ion = extended.brand,
            orbitCrest = extended.orbitCrest,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
        toneMode == AncillaOrbToneMode.ION -> SynapticDiePalette(
            brand = extended.ion,
            cyber = extended.cyber,
            ion = extended.ion,
            orbitCrest = extended.orbitCrest,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
        useCustomHue -> SynapticDiePalette(
            brand = hueColors.orbPulse,
            cyber = hueColors.orbCore,
            ion = hueColors.orbHalo,
            orbitCrest = extended.orbitCrest,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
        else -> SynapticDiePalette(
            brand = extended.brand,
            cyber = extended.cyber,
            ion = extended.ion,
            orbitCrest = extended.orbitCrest,
            orbCoreHi = extended.orbCoreHi,
            bgRaised = extended.bgRaised,
        )
    }
}

private data class SynapticAnimationState(
    val isLive: Boolean,
    val showDynamicLayers: Boolean,
    val staticOpacityMultiplier: Float,
    val haloPhase: Float,
    val ripplePhaseA: Float,
    val ripplePhaseB: Float,
    val perimCwPhase: Float,
    val perimCcwPhase: Float,
    val latticePhase: Float,
    val traceClock: Float,
    val gatePhase: Float,
    val corePhase: Float,
    val armImpulses: FloatArray,
)

@Composable
private fun rememberSynapticAnimationState(
    animated: Boolean,
    speedMultiplier: Float = 1f,
): SynapticAnimationState {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val isAnimating = animated && !reducedMotion && !inspection

    if (!isAnimating) {
        if (inspection && animated) {
            // Deterministic rich mid-flight snapshot so all 7 layers render crisply in previews
            val snapImpulses = FloatArray(SYNAPSE_ARMS.size) { index ->
                (0.35f + index * 0.14f) % 1f
            }
            return SynapticAnimationState(
                isLive = true,
                showDynamicLayers = true,
                staticOpacityMultiplier = 1f,
                haloPhase = 0.55f,
                ripplePhaseA = 0.35f,
                ripplePhaseB = 0.85f,
                perimCwPhase = 0.35f,
                perimCcwPhase = 0.35f,
                latticePhase = 0.65f,
                traceClock = 0.35f,
                gatePhase = 0.60f,
                corePhase = 0.55f,
                armImpulses = snapImpulses,
            )
        }
        // Static / reduced-motion fallback (theme.css:5871-5888): hide ripples & impulses, 0.85f opacity
        return SynapticAnimationState(
            isLive = false,
            showDynamicLayers = false,
            staticOpacityMultiplier = 0.85f,
            haloPhase = 0.5f,
            ripplePhaseA = 0f,
            ripplePhaseB = 0f,
            perimCwPhase = 0.35f,
            perimCcwPhase = 0.35f,
            latticePhase = 0.6f,
            traceClock = 0.35f,
            gatePhase = 0.5f,
            corePhase = 0.5f,
            armImpulses = FloatArray(SYNAPSE_ARMS.size) { 0f },
        )
    }

    val safeSpeed = speedMultiplier.coerceIn(0.5f, 2.5f)
    fun scaledDur(ms: Int): Int = (ms / safeSpeed).toInt().coerceAtLeast(350)

    val transition = rememberInfiniteTransition(label = "synaptic_die")

    val haloPhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2700), easing = AncillaMotion.EaseInOut),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "halo_phase",
    )
    val ripplePhaseA by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2800), easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "ripple_a",
    )
    val ripplePhaseB by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2800), easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
            initialStartOffset = StartOffset(scaledDur(1400), StartOffsetType.FastForward),
        ),
        label = "ripple_b",
    )
    val perimCwPhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2800), easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "perim_cw",
    )
    val perimCcwPhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(3600), easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "perim_ccw",
    )
    val latticePhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(3200), easing = AncillaMotion.EaseInOut),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "lattice",
    )
    val traceClock by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2100), easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "trace_clock",
    )
    val gatePhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2600), easing = AncillaMotion.EaseInOut),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "gate_phase",
    )
    val corePhase by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(scaledDur(2200), easing = AncillaMotion.EaseInOut),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "core_phase",
    )

    val armImpulses = FloatArray(SYNAPSE_ARMS.size)
    for (i in SYNAPSE_ARMS.indices) {
        val arm = SYNAPSE_ARMS[i]
        val armAnim by transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(scaledDur(arm.durMs), easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
                initialStartOffset = StartOffset(scaledDur(arm.beginMs), StartOffsetType.FastForward),
            ),
            label = "impulse_$i",
        )
        armImpulses[i] = armAnim
    }

    return SynapticAnimationState(
        isLive = true,
        showDynamicLayers = true,
        staticOpacityMultiplier = 1f,
        haloPhase = haloPhase,
        ripplePhaseA = ripplePhaseA,
        ripplePhaseB = ripplePhaseB,
        perimCwPhase = perimCwPhase,
        perimCcwPhase = perimCcwPhase,
        latticePhase = latticePhase,
        traceClock = traceClock,
        gatePhase = gatePhase,
        corePhase = corePhase,
        armImpulses = armImpulses,
    )
}

/**
 * Ancilla Synaptic Transistor Neural Orb Emblem (`PixelLoader` from `sourced.tsx:47-429`):
 * 7-layer `32x32`-scaled hexagonal CMOS silicon-neural processor die with dual ripples,
 * counter-flowing perimeter buses, inner crossbar gate lattice, 6 curved cubic-Bezier axons
 * + micro-branches + 45°-rotated gate vias, 6 bidirectional charge packets + igniting
 * terminal boutons, and an octagonal soma collar + diamond CMOS-soma core.
 */
@Composable
fun AncillaHaloMark(
    modifier: Modifier = Modifier,
    size: Dp = 19.dp,
    animated: Boolean = true,
    toneMode: AncillaOrbToneMode = AncillaOrbToneMode.SYNAPTIC,
    avatarHue: Int = 232,
) {
    val extended = LocalAncillaColors.current
    val palette = remember(extended, toneMode, avatarHue) {
        resolveDiePalette(extended = extended, toneMode = toneMode, avatarHue = avatarHue)
    }
    val geometry = remember { SynapticDieGeometry() }
    val animState = rememberSynapticAnimationState(animated = animated)
    val isSmall = size <= 16.dp

    Canvas(
        modifier = modifier
            .size(size)
            .semantics { contentDescription = "Ancilla Halo Emblem" },
    ) {
        if (this.size.width <= 0f || this.size.height <= 0f) return@Canvas
        scale(
            scaleX = this.size.width / 32f,
            scaleY = this.size.height / 32f,
            pivot = Offset.Zero,
        ) {
            drawSynapticDie(
                geometry = geometry,
                palette = palette,
                anim = animState,
                isSmall = isSmall,
            )
        }
    }
}

private fun DrawScope.drawSynapticDie(
    geometry: SynapticDieGeometry,
    palette: SynapticDiePalette,
    anim: SynapticAnimationState,
    isSmall: Boolean,
    globalAlpha: Float = 1f,
) {
    val dieCenter = Offset(16f, 16f)
    val opMult = anim.staticOpacityMultiplier * globalAlpha

    val ringBrush = Brush.linearGradient(
        0f to palette.brand.copy(alpha = 0.95f * opMult),
        0.52f to palette.cyber.copy(alpha = opMult),
        1f to palette.orbitCrest.copy(alpha = 0.95f * opMult),
        start = Offset(4f, 3f),
        end = Offset(28f, 29f),
    )
    val ringRevBrush = Brush.linearGradient(
        0f to palette.ion.copy(alpha = 0.88f * opMult),
        0.50f to palette.cyber.copy(alpha = 0.95f * opMult),
        1f to palette.brand.copy(alpha = 0.85f * opMult),
        start = Offset(28f, 4f),
        end = Offset(4f, 28f),
    )

    // Layer 1: Ambient bio-silicon luminescence field
    val haloScale = if (anim.showDynamicLayers) 0.85f + 0.27f * anim.haloPhase else 1f
    val haloAlpha = if (anim.showDynamicLayers) 0.48f + 0.44f * anim.haloPhase else 0.85f
    scale(scaleX = haloScale, scaleY = haloScale, pivot = dieCenter) {
        drawCircle(
            brush = Brush.radialGradient(
                0f to palette.cyber.copy(alpha = 0.40f * haloAlpha * globalAlpha),
                0.46f to palette.brand.copy(alpha = 0.20f * haloAlpha * globalAlpha),
                0.78f to palette.ion.copy(alpha = 0.07f * haloAlpha * globalAlpha),
                1f to Color.Transparent,
                center = dieCenter,
                radius = 14.8f,
            ),
            radius = 14.8f,
            center = dieCenter,
        )
    }

    // Layer 2: Dual staggered hexagonal action-potential wavefronts (hidden in reduced motion)
    if (anim.showDynamicLayers) {
        drawHexRipple(
            path = geometry.hexRipplePath,
            pivot = dieCenter,
            rawPhase = anim.ripplePhaseA,
            color = palette.cyber,
            strokeWidth = if (isSmall) 0.85f else 0.72f,
            globalAlpha = globalAlpha,
        )
        drawHexRipple(
            path = geometry.hexRipplePath,
            pivot = dieCenter,
            rawPhase = anim.ripplePhaseB,
            color = palette.brand,
            strokeWidth = if (isSmall) 0.80f else 0.68f,
            globalAlpha = globalAlpha,
        )
    }

    // Layer 3: Silicon die transistor perimeter frame + seamless counter-flowing buses
    drawPath(
        path = geometry.hexDiePath,
        color = palette.brand.copy(alpha = 0.26f * opMult),
        style = Stroke(
            width = if (isSmall) 0.7f else 0.6f,
            join = StrokeJoin.Round,
        ),
    )
    // CW bus: 2 dashes of 0.18 separated by 0.32 gaps, moving forward
    val cwShift = anim.perimCwPhase * 0.50f
    for (k in 0..1) {
        drawWrappedSegment(
            measure = geometry.hexDieMeasure,
            totalLength = geometry.hexDieLength,
            startFrac = (cwShift + k * 0.50f) % 1f,
            spanFrac = 0.18f,
            scratchA = geometry.scratchSegmentA,
            scratchB = geometry.scratchSegmentB,
            brush = ringBrush,
            strokeWidth = if (isSmall) 1.15f else 1.05f,
        )
    }
    // CCW bus: 2 dashes of 0.11 separated by 0.39 gaps, moving reverse
    val ccwShift = ((1f - anim.perimCcwPhase * 0.50f) % 1f + 1f) % 1f
    for (k in 0..1) {
        drawWrappedSegment(
            measure = geometry.hexDieMeasure,
            totalLength = geometry.hexDieLength,
            startFrac = (ccwShift + k * 0.50f) % 1f,
            spanFrac = 0.11f,
            scratchA = geometry.scratchSegmentA,
            scratchB = geometry.scratchSegmentB,
            brush = ringRevBrush,
            strokeWidth = if (isSmall) 0.90f else 0.82f,
            alpha = 0.76f,
        )
    }

    // Layer 4: Inner synaptic crossbar / micro-transistor gate coupling lattice
    val latticeOpacity = if (anim.showDynamicLayers) 0.42f + 0.48f * anim.latticePhase else 0.85f
    val latticeColor = palette.cyber.copy(alpha = 0.28f * latticeOpacity * globalAlpha)
    val latticeStroke = if (isSmall) 0.62f else 0.55f
    for (seg in 0 until 6) {
        val segStartFrac = seg / 6f + 0.053f
        drawWrappedSegment(
            measure = geometry.innerLatticeMeasure,
            totalLength = geometry.innerLatticeLength,
            startFrac = segStartFrac,
            spanFrac = 0.060f,
            scratchA = geometry.scratchSegmentA,
            scratchB = geometry.scratchSegmentB,
            color = latticeColor,
            strokeWidth = latticeStroke,
            cap = StrokeCap.Butt,
            join = StrokeJoin.Round,
        )
    }

    // Layer 5: Six branching dendritic-transistor axonal pathways + 45°-rotated gate vias
    for (i in SYNAPSE_ARMS.indices) {
        val arm = SYNAPSE_ARMS[i]
        val armColor = when (arm.tone) {
            SynapseTone.BRAND -> palette.brand
            SynapseTone.ION -> palette.ion
            SynapseTone.CYBER -> palette.cyber
        }

        // Secondary dendritic silicon micro-branch
        drawPath(
            path = geometry.armBranchPaths[i],
            color = armColor.copy(alpha = 0.30f * opMult),
            style = Stroke(
                width = if (isSmall) 0.65f else 0.55f,
                cap = StrokeCap.Round,
            ),
        )

        // Base axonal substrate
        drawPath(
            path = geometry.armPaths[i],
            color = armColor.copy(alpha = 0.26f * opMult),
            style = Stroke(
                width = if (isSmall) 0.90f else 0.80f,
                cap = StrokeCap.Round,
            ),
        )

        // Traveling axonal discharge wave along cubic-Bezier path
        val traceT = (anim.traceClock + arm.traceDelayFraction) % 1f
        val easedTrace = AxonFireEase.transform(traceT)
        val traceAlpha = if (anim.showDynamicLayers) {
            piecewiseKeyframes(
                t = traceT,
                t0 = 0f, v0 = 0.28f,
                t1 = 0.38f, v1 = 1.0f,
                t2 = 0.82f, v2 = 0.92f,
                t3 = 1f, v3 = 0.25f,
            ) * globalAlpha
        } else {
            0.85f * globalAlpha
        }
        val armLen = geometry.armLengths[i]
        val segStart = ((easedTrace - 0.28f) * armLen).coerceAtLeast(0f)
        val segEnd = (easedTrace * armLen).coerceAtMost(armLen)
        if (segEnd > segStart + 0.01f) {
            geometry.scratchSegmentA.rewind()
            if (geometry.armMeasures[i].getSegment(segStart, segEnd, geometry.scratchSegmentA, true)) {
                val traceBrush = when (arm.tone) {
                    SynapseTone.BRAND -> Brush.radialGradient(
                        0.22f to palette.cyber.copy(alpha = 0.96f * traceAlpha),
                        0.68f to palette.brand.copy(alpha = traceAlpha),
                        1f to palette.orbitCrest.copy(alpha = 0.96f * traceAlpha),
                        center = dieCenter,
                        radius = 14f,
                    )
                    SynapseTone.ION -> Brush.radialGradient(
                        0.24f to palette.cyber.copy(alpha = 0.95f * traceAlpha),
                        0.70f to palette.ion.copy(alpha = 0.98f * traceAlpha),
                        1f to palette.orbitCrest.copy(alpha = 0.94f * traceAlpha),
                        center = dieCenter,
                        radius = 14f,
                    )
                    SynapseTone.CYBER -> Brush.radialGradient(
                        0.22f to palette.brand.copy(alpha = 0.95f * traceAlpha),
                        0.68f to palette.cyber.copy(alpha = traceAlpha),
                        1f to palette.orbitCrest.copy(alpha = traceAlpha),
                        center = dieCenter,
                        radius = 14f,
                    )
                }
                drawPath(
                    path = geometry.scratchSegmentA,
                    brush = traceBrush,
                    style = Stroke(
                        width = if (isSmall) 1.25f else 1.12f,
                        cap = StrokeCap.Round,
                    ),
                )
            }
        }

        // Miniature 45°-rotated transistor gate switching via along the dendrite
        val gateCenter = Offset(arm.gateX, arm.gateY)
        val viaOp = 0.82f * opMult
        rotate(degrees = 45f, pivot = gateCenter) {
            drawRoundRect(
                color = palette.bgRaised.copy(alpha = viaOp),
                topLeft = Offset(arm.gateX - 0.85f, arm.gateY - 0.85f),
                size = Size(1.7f, 1.7f),
                cornerRadius = CornerRadius(0.3f, 0.3f),
            )
            drawRoundRect(
                color = armColor.copy(alpha = viaOp),
                topLeft = Offset(arm.gateX - 0.85f, arm.gateY - 0.85f),
                size = Size(1.7f, 1.7f),
                cornerRadius = CornerRadius(0.3f, 0.3f),
                style = Stroke(width = 0.55f),
            )
        }
    }

    // Layer 6a: Blazing action-potential charge packets zipping along synaptic pathways
    if (anim.showDynamicLayers) {
        for (i in SYNAPSE_ARMS.indices) {
            val arm = SYNAPSE_ARMS[i]
            val t = anim.armImpulses[i]
            val impAlpha = piecewiseKeyframes(
                t = t,
                t0 = 0f, v0 = 0f,
                t1 = 0.12f, v1 = 1f,
                t2 = 0.84f, v2 = 1f,
                t3 = 1f, v3 = 0f,
            ) * globalAlpha
            if (impAlpha > 0.01f) {
                val u = if (arm.inward) 1f - t else t
                val pos = geometry.armMeasures[i].getPosition(u * geometry.armLengths[i])
                val armColor = when (arm.tone) {
                    SynapseTone.BRAND -> palette.brand
                    SynapseTone.ION -> palette.ion
                    SynapseTone.CYBER -> palette.cyber
                }
                val r = if (isSmall) 1.4f else 1.3f
                drawCircle(
                    color = palette.orbCoreHi.copy(alpha = impAlpha),
                    radius = r,
                    center = pos,
                )
                drawCircle(
                    color = armColor.copy(alpha = impAlpha),
                    radius = r,
                    center = pos,
                    style = Stroke(width = if (isSmall) 0.8f else 0.72f),
                )
            }
        }
    }

    // Layer 6b: Six peripheral synaptic terminal boutons synchronized to ignite on impact
    for (i in SYNAPSE_ARMS.indices) {
        val arm = SYNAPSE_ARMS[i]
        val armColor = when (arm.tone) {
            SynapseTone.BRAND -> palette.brand
            SynapseTone.ION -> palette.ion
            SynapseTone.CYBER -> palette.cyber
        }
        val termCenter = Offset(arm.endX, arm.endY)

        if (anim.showDynamicLayers) {
            val t = anim.armImpulses[i]
            val glowRadius = if (arm.inward) {
                piecewiseKeyframes(t, 0f, 2.6f, 0.24f, 1.5f, 0.82f, 1.6f, 1f, 2.6f)
            } else {
                piecewiseKeyframes(t, 0f, 1.5f, 0.74f, 1.7f, 0.90f, 2.8f, 1f, 1.5f)
            }
            val glowAlpha = if (arm.inward) {
                piecewiseKeyframes(t, 0f, 0.95f, 0.24f, 0.32f, 0.82f, 0.35f, 1f, 0.95f)
            } else {
                piecewiseKeyframes(t, 0f, 0.28f, 0.74f, 0.36f, 0.90f, 0.96f, 1f, 0.28f)
            }
            val nodeEnvelope = piecewiseKeyframes(
                t = (anim.traceClock + arm.traceDelayFraction + 0.18f / 2.10f) % 1f,
                t0 = 0f, v0 = 0.42f,
                t1 = 0.42f, v1 = 1.0f,
                t2 = 0.65f, v2 = 0.88f,
                t3 = 1f, v3 = 0.42f,
            )
            drawCircle(
                brush = Brush.radialGradient(
                    0f to palette.orbCoreHi.copy(alpha = 0.96f * glowAlpha * nodeEnvelope * globalAlpha),
                    0.48f to palette.cyber.copy(alpha = 0.82f * glowAlpha * nodeEnvelope * globalAlpha),
                    1f to Color.Transparent,
                    center = termCenter,
                    radius = glowRadius,
                ),
                radius = glowRadius,
                center = termCenter,
            )
        }

        val dotRadius = if (isSmall) 1.15f else 1.02f
        drawCircle(
            color = armColor.copy(alpha = opMult),
            radius = dotRadius,
            center = termCenter,
        )
        drawCircle(
            color = palette.orbCoreHi.copy(alpha = opMult),
            radius = dotRadius,
            center = termCenter,
            style = Stroke(width = 0.45f),
        )
    }

    // Layer 7: Central chamfered CMOS Transistor Gate / Neural Soma Core
    val coreScale = if (anim.showDynamicLayers) 0.88f + 0.24f * anim.corePhase else 1f
    val coreAlpha = if (anim.showDynamicLayers) (0.86f + 0.14f * anim.corePhase) * globalAlpha else 0.85f * globalAlpha
    val gateScale = if (anim.showDynamicLayers) 0.96f + 0.09f * anim.gatePhase else 1f
    val gateAlpha = if (anim.showDynamicLayers) (0.72f + 0.28f * anim.gatePhase) * coreAlpha else 0.85f * globalAlpha

    scale(scaleX = coreScale, scaleY = coreScale, pivot = dieCenter) {
        drawCircle(
            brush = Brush.radialGradient(
                0f to palette.orbCoreHi.copy(alpha = 0.94f * coreAlpha),
                0.44f to palette.cyber.copy(alpha = 0.68f * coreAlpha),
                0.78f to palette.brand.copy(alpha = 0.24f * coreAlpha),
                1f to Color.Transparent,
                center = dieCenter,
                radius = 5.4f,
            ),
            radius = 5.4f,
            center = dieCenter,
        )

        scale(scaleX = gateScale, scaleY = gateScale, pivot = dieCenter) {
            drawPath(
                path = geometry.somaCollarPath,
                color = palette.bgRaised.copy(alpha = 0.46f * gateAlpha),
            )
            drawPath(
                path = geometry.somaCollarPath,
                brush = Brush.linearGradient(
                    0f to palette.brand.copy(alpha = 0.95f * gateAlpha),
                    0.52f to palette.cyber.copy(alpha = gateAlpha),
                    1f to palette.orbitCrest.copy(alpha = 0.95f * gateAlpha),
                    start = Offset(4f, 3f),
                    end = Offset(28f, 29f),
                ),
                style = Stroke(
                    width = if (isSmall) 1.0f else 0.9f,
                    join = StrokeJoin.Round,
                ),
            )
        }

        drawPath(
            path = geometry.somaCorePath,
            brush = Brush.radialGradient(
                0f to palette.orbCoreHi.copy(alpha = coreAlpha),
                0.48f to palette.cyber.copy(alpha = 0.96f * coreAlpha),
                1f to palette.brand.copy(alpha = 0.94f * coreAlpha),
                center = dieCenter,
                radius = 3.4f,
            ),
        )
        drawCircle(
            color = palette.orbCoreHi.copy(alpha = 0.98f * coreAlpha),
            radius = if (isSmall) 1.45f else 1.30f,
            center = dieCenter,
        )
    }
}

private fun DrawScope.drawHexRipple(
    path: Path,
    pivot: Offset,
    rawPhase: Float,
    color: Color,
    strokeWidth: Float,
    globalAlpha: Float,
) {
    val eased = RippleEase.transform(rawPhase.coerceIn(0f, 1f))
    val rippleScale = 0.38f + (1.06f - 0.38f) * eased
    val alpha = if (eased <= 0.65f) {
        0.56f + (0.18f - 0.56f) * (eased / 0.65f)
    } else {
        0.18f * (1f - (eased - 0.65f) / 0.35f)
    } * globalAlpha

    if (alpha <= 0.01f) return
    scale(scaleX = rippleScale, scaleY = rippleScale, pivot = pivot) {
        drawPath(
            path = path,
            color = color.copy(alpha = alpha.coerceIn(0f, 1f)),
            style = Stroke(width = strokeWidth, join = StrokeJoin.Round),
        )
    }
}

private fun DrawScope.drawWrappedSegment(
    measure: PathMeasure,
    totalLength: Float,
    startFrac: Float,
    spanFrac: Float,
    scratchA: Path,
    scratchB: Path,
    brush: Brush? = null,
    color: Color = Color.Unspecified,
    strokeWidth: Float,
    alpha: Float = 1f,
    cap: StrokeCap = StrokeCap.Round,
    join: StrokeJoin = StrokeJoin.Round,
) {
    if (totalLength <= 0f || spanFrac <= 0f) return
    val normStart = ((startFrac % 1f) + 1f) % 1f
    val startDist = normStart * totalLength
    val spanDist = spanFrac.coerceAtMost(1f) * totalLength
    val endDist = startDist + spanDist
    val stroke = Stroke(width = strokeWidth, cap = cap, join = join)

    scratchA.rewind()
    if (endDist <= totalLength) {
        if (measure.getSegment(startDist, endDist, scratchA, true)) {
            if (brush != null) {
                drawPath(path = scratchA, brush = brush, alpha = alpha, style = stroke)
            } else {
                drawPath(path = scratchA, color = color, alpha = alpha, style = stroke)
            }
        }
    } else {
        val wrapEnd = endDist - totalLength
        // Combine tail -> wraparound head into one path when startWithMoveTo=false on second segment
        // so round caps only appear at the true segment ends, not at the path closure vertex.
        val okTail = measure.getSegment(startDist, totalLength, scratchA, true)
        val okHead = measure.getSegment(0f, wrapEnd, scratchA, !okTail)
        if (okTail || okHead) {
            if (brush != null) {
                drawPath(path = scratchA, brush = brush, alpha = alpha, style = stroke)
            } else {
                drawPath(path = scratchA, color = color, alpha = alpha, style = stroke)
            }
        }
    }
}

private fun piecewiseKeyframes(
    t: Float,
    t0: Float, v0: Float,
    t1: Float, v1: Float,
    t2: Float, v2: Float,
    t3: Float, v3: Float,
): Float {
    val x = t.coerceIn(t0, t3)
    return when {
        x <= t1 -> {
            val f = if (t1 > t0) (x - t0) / (t1 - t0) else 0f
            v0 + (v1 - v0) * f
        }
        x <= t2 -> {
            val f = if (t2 > t1) (x - t1) / (t2 - t1) else 0f
            v1 + (v2 - v1) * f
        }
        else -> {
            val f = if (t3 > t2) (x - t2) / (t3 - t2) else 0f
            v2 + (v3 - v2) * f
        }
    }
}

@Composable
fun AncillaOrbPanel(
    callState: VoiceProtocol.CallState,
    isCallActive: Boolean,
    isMuted: Boolean,
    bargeInTick: Long,
    speechLevelProvider: () -> Float,
    partialTranscript: String,
    compact: Boolean,
    onOrbTap: () -> Unit,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
    modifier: Modifier = Modifier,
    hasError: Boolean = false,
) {
    val extended = LocalAncillaColors.current
    val haptics = LocalHapticFeedback.current
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()

    val bargeInFlash = remember { Animatable(0f) }
    var lastHandledBargeInTick by remember { mutableLongStateOf(bargeInTick) }
    LaunchedEffect(bargeInTick, reducedMotion) {
        if (bargeInTick > lastHandledBargeInTick) {
            lastHandledBargeInTick = bargeInTick
            haptics.performHapticFeedback(HapticFeedbackType.Reject)
            if (reducedMotion) {
                bargeInFlash.snapTo(0f)
            } else {
                bargeInFlash.snapTo(1f)
                bargeInFlash.animateTo(0f, animationSpec = AncillaMotion.BargeInSnap)
            }
        }
    }

    val targetOrbHeight = if (compact) 76.dp else 194.dp
    val animatedHeight by animateDpAsState(
        targetValue = targetOrbHeight,
        animationSpec = if (reducedMotion) {
            snap()
        } else {
            tween(durationMillis = AncillaMotion.DurCollapseMs, easing = AncillaMotion.EaseOut)
        },
        label = "orb_panel_height",
    )

    val orbState = resolveVoiceOrbState(
        callState = callState,
        isCallActive = isCallActive,
        isMuted = isMuted,
        hasError = hasError,
    )

    val palette = resolveOrbPanelPalette(
        orbState = orbState,
        hasError = hasError,
        isMuted = isMuted,
        isCallActive = isCallActive,
        extended = extended,
        isBargeIn = bargeInFlash.value > 0.15f,
    )
    val stateTitle = palette.title
    val stateHint = palette.hint
    val compactHint = palette.compactHint

    val accentColor by animateColorAsState(
        targetValue = palette.accentColor,
        animationSpec = if (reducedMotion) {
            snap()
        } else {
            tween(durationMillis = 240, easing = AncillaMotion.StandardEasing)
        },
        label = "orb_accent_color",
    )

    val titleColor by animateColorAsState(
        targetValue = palette.titleColor,
        animationSpec = if (reducedMotion) {
            snap()
        } else {
            tween(durationMillis = 240, easing = AncillaMotion.StandardEasing)
        },
        label = "orb_title_color",
    )

    val timeAngleState: State<Float> = if (!inspection && !reducedMotion) {
        val infiniteTransition = rememberInfiniteTransition(label = "orb_time")
        infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 7200, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "orb_rotation",
        )
    } else {
        remember { mutableFloatStateOf(45f) }
    }

    val containerBg = if (orbState == VoiceOrbState.LISTENING || orbState == VoiceOrbState.SPEAKING) {
        extended.bgRaised
    } else {
        extended.bgSunken
    }
    val liveOrbitActive = isCallActive && orbState != VoiceOrbState.ERROR

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(
                animationSpec = if (reducedMotion) snap() else AncillaMotion.SpatialGentleSize,
            )
            .ancillaOrbitBorder(
                active = liveOrbitActive,
                cornerRadius = 26.dp,
                colors = extended,
            ),
        shape = MaterialTheme.shapes.large,
        color = containerBg,
        border = BorderStroke(
            width = 1.dp,
            color = when {
                orbState == VoiceOrbState.ERROR -> extended.danger.copy(alpha = 0.55f)
                liveOrbitActive -> Color.Transparent
                else -> extended.border
            },
        ),
    ) {
        if (compact) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = animatedHeight)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ReactiveOrbCanvas(
                    orbState = orbState,
                    isCallActive = isCallActive,
                    timeDegProvider = { timeAngleState.value },
                    bargeFlashProvider = { bargeInFlash.value },
                    speechLevelProvider = speechLevelProvider,
                    coreColor = accentColor,
                    haloColor = if (orbState == VoiceOrbState.THINKING) extended.ion else extended.cyber,
                    coralColor = extended.bargeInCoral,
                    extendedColors = extended,
                    onClick = {
                        haptics.performHapticFeedback(
                            if (orbState == VoiceOrbState.SPEAKING) {
                                HapticFeedbackType.Reject
                            } else {
                                HapticFeedbackType.ToggleOn
                            },
                        )
                        onOrbTap()
                    },
                    stateDescriptionText = stateTitle,
                    modifier = Modifier.size(54.dp),
                )

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = stateTitle,
                            style = MaterialTheme.typography.titleSmall,
                            color = titleColor,
                            maxLines = 1,
                        )
                        if (isCallActive) {
                            Icon(
                                imageVector = Icons.Default.GraphicEq,
                                contentDescription = null,
                                tint = titleColor,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                    Text(
                        text = partialTranscript.ifBlank { compactHint },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (partialTranscript.isNotBlank()) {
                            extended.fg
                        } else {
                            extended.fgMuted
                        },
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                OrbQuickActions(
                    isMuted = isMuted,
                    isSpeaking = orbState == VoiceOrbState.SPEAKING,
                    onToggleMute = onToggleMute,
                    onInterrupt = onInterrupt,
                )
            }
        } else {
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                val stackQuickActions = maxWidth < 296.dp
                val orbSize = when {
                    maxWidth < 296.dp -> 96.dp
                    maxWidth < 312.dp -> 96.dp
                    else -> 110.dp
                }

                val expandedOrbContent: @Composable ColumnScope.() -> Unit = {
                    ReactiveOrbCanvas(
                        orbState = orbState,
                        isCallActive = isCallActive,
                        timeDegProvider = { timeAngleState.value },
                        bargeFlashProvider = { bargeInFlash.value },
                        speechLevelProvider = speechLevelProvider,
                        coreColor = accentColor,
                        haloColor = if (orbState == VoiceOrbState.THINKING) extended.ion else extended.cyber,
                        coralColor = extended.bargeInCoral,
                        extendedColors = extended,
                        onClick = {
                            haptics.performHapticFeedback(
                                if (orbState == VoiceOrbState.SPEAKING) {
                                    HapticFeedbackType.Reject
                                } else {
                                    HapticFeedbackType.ToggleOn
                                },
                            )
                            onOrbTap()
                        },
                        stateDescriptionText = stateTitle,
                        modifier = Modifier.size(orbSize),
                    )

                    Text(
                        text = stateTitle,
                        style = MaterialTheme.typography.titleMedium,
                        color = titleColor,
                        maxLines = 1,
                    )
                    Text(
                        text = stateHint,
                        style = MaterialTheme.typography.bodySmall,
                        color = extended.fgMuted,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )

                    AnimatedVisibility(
                        visible = partialTranscript.isNotBlank(),
                        enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                        exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
                    ) {
                        Surface(
                            shape = MaterialTheme.shapes.small,
                            color = MaterialTheme.colorScheme.secondaryContainer,
                            border = BorderStroke(1.dp, accentColor.copy(alpha = 0.35f)),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                text = partialTranscript,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSecondaryContainer,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                if (stackQuickActions) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            OrbQuickActions(
                                isMuted = isMuted,
                                isSpeaking = orbState == VoiceOrbState.SPEAKING,
                                onToggleMute = onToggleMute,
                                onInterrupt = onInterrupt,
                            )
                        }
                        expandedOrbContent()
                    }
                } else {
                    Box(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            expandedOrbContent()
                        }

                        Row(
                            modifier = Modifier.align(Alignment.TopEnd),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            OrbQuickActions(
                                isMuted = isMuted,
                                isSpeaking = orbState == VoiceOrbState.SPEAKING,
                                onToggleMute = onToggleMute,
                                onInterrupt = onInterrupt,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OrbQuickActions(
    isMuted: Boolean,
    isSpeaking: Boolean,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val muteLabel = if (isMuted) "Unmute" else "Mute"
    Row(
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(48.dp)
                .clip(CircleShape)
                .semantics(mergeDescendants = true) {
                    role = Role.Button
                    contentDescription = muteLabel
                }
                .clickable(role = Role.Button) {
                    haptics.performHapticFeedback(
                        if (isMuted) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn,
                    )
                    onToggleMute()
                },
        ) {
            Surface(
                shape = CircleShape,
                color = if (isMuted) {
                    MaterialTheme.colorScheme.errorContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerHigh
                },
                contentColor = if (isMuted) {
                    MaterialTheme.colorScheme.onErrorContainer
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
                modifier = Modifier.size(40.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = if (isMuted) Icons.Default.MicOff else Icons.Default.Mic,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(48.dp)
                .clip(CircleShape)
                .semantics(mergeDescendants = true) {
                    role = Role.Button
                    contentDescription = "Interrupt reply"
                }
                .clickable(role = Role.Button) {
                    haptics.performHapticFeedback(HapticFeedbackType.Reject)
                    onInterrupt()
                },
        ) {
            Surface(
                shape = CircleShape,
                color = if (isSpeaking) {
                    MaterialTheme.colorScheme.errorContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerHigh
                },
                contentColor = if (isSpeaking) {
                    MaterialTheme.colorScheme.onErrorContainer
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                modifier = Modifier.size(40.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Default.Stop,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

@Composable
internal fun ReactiveOrbCanvas(
    orbState: VoiceOrbState,
    isCallActive: Boolean,
    timeDegProvider: () -> Float,
    bargeFlashProvider: () -> Float,
    speechLevelProvider: () -> Float,
    coreColor: Color,
    haloColor: Color,
    coralColor: Color,
    extendedColors: AncillaExtendedColors,
    onClick: () -> Unit,
    stateDescriptionText: String,
    modifier: Modifier = Modifier,
) {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val useAgsl = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !inspection && !reducedMotion
    val shader = remember(useAgsl) {
        if (useAgsl) {
            runCatching { createAgslShader() }.getOrNull()
        } else {
            null
        }
    }
    val interactionSource = remember { MutableInteractionSource() }
    val geometry = remember { SynapticDieGeometry() }

    val dieToneMode = when (orbState) {
        VoiceOrbState.LISTENING -> AncillaOrbToneMode.BRAND
        VoiceOrbState.THINKING -> AncillaOrbToneMode.ION
        VoiceOrbState.SPEAKING -> AncillaOrbToneMode.CYBER
        VoiceOrbState.IDLE, VoiceOrbState.ERROR -> AncillaOrbToneMode.SYNAPTIC
    }
    val diePalette = remember(extendedColors, dieToneMode, orbState) {
        resolveDiePalette(
            extended = extendedColors,
            toneMode = dieToneMode,
            avatarHue = 232,
            overridePrimary = if (orbState == VoiceOrbState.ERROR) extendedColors.danger else null,
        )
    }
    val dieAnim = rememberSynapticAnimationState(
        animated = orbState != VoiceOrbState.ERROR && (isCallActive || orbState != VoiceOrbState.IDLE),
        speedMultiplier = when (orbState) {
            VoiceOrbState.THINKING -> 1.85f
            VoiceOrbState.SPEAKING -> 1.35f
            VoiceOrbState.LISTENING -> 1.15f
            VoiceOrbState.IDLE, VoiceOrbState.ERROR -> 1f
        },
    )

    Box(
        modifier = modifier
            .minimumInteractiveComponentSize()
            .clip(CircleShape)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                onClick = onClick,
            )
            .semantics {
                role = Role.Button
                contentDescription = "Ancilla Voice Orb: $stateDescriptionText"
                stateDescription = stateDescriptionText
            }
            .drawWithCache {
                val waveformPath = Path()
                val agslBrush = shader?.let { ShaderBrush(it) }
                onDrawBehind {
                    val level = speechLevelProvider().takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0f
                    val flash = bargeFlashProvider().takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0f
                    val timeDeg = timeDegProvider().takeIf { it.isFinite() } ?: 0f
                    val timeRad = (timeDeg * PI / 180.0).toFloat()
                    val stateEnergy = when (orbState) {
                        VoiceOrbState.ERROR -> 0.14f
                        VoiceOrbState.LISTENING -> (0.25f + level * 0.75f)
                        VoiceOrbState.THINKING -> 0.52f
                        VoiceOrbState.SPEAKING -> (0.38f + level * 0.62f + 0.14f * sin(timeRad * 4f).coerceAtLeast(0f)).coerceIn(0f, 1f)
                        VoiceOrbState.IDLE -> if (isCallActive) 0.24f else 0.12f + 0.05f * sin(timeRad * 2f)
                    }

                    val c = center
                    val minDim = size.minDimension
                    val maxRadius = minDim * 0.5f

                    if (shader != null && agslBrush != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        try {
                            shader.setFloatUniform("iResolution", size.width, size.height)
                            shader.setFloatUniform("iTime", timeRad)
                            shader.setFloatUniform("iEnergy", stateEnergy)
                            shader.setFloatUniform("iBargeFlash", flash)
                            shader.setFloatUniform("iCoreColor", coreColor.red, coreColor.green, coreColor.blue, 1f)
                            shader.setFloatUniform("iHaloColor", haloColor.red, haloColor.green, haloColor.blue, 1f)
                            shader.setFloatUniform("iCoralColor", coralColor.red, coralColor.green, coralColor.blue, 1f)
                            drawCircle(brush = agslBrush, radius = maxRadius, center = c)
                        } catch (_: Throwable) {
                            drawFallbackOrb(c, maxRadius, stateEnergy, flash, timeDeg, coreColor, haloColor, coralColor)
                        }
                    } else {
                        drawFallbackOrb(c, maxRadius, stateEnergy, flash, timeDeg, coreColor, haloColor, coralColor)
                    }

                    // Overlay the 7-layer hexagonal Synaptic Silicon CMOS die centered inside the orb
                    val dieSizePx = maxRadius * 2f * 0.84f
                    val dieScale = dieSizePx / 32f
                    val offsetX = c.x - dieSizePx * 0.5f
                    val offsetY = c.y - dieSizePx * 0.5f
                    val dieAlpha = when (orbState) {
                        VoiceOrbState.ERROR -> 0.45f
                        VoiceOrbState.IDLE -> if (isCallActive) 0.85f else 0.65f
                        VoiceOrbState.LISTENING, VoiceOrbState.THINKING, VoiceOrbState.SPEAKING -> 0.96f
                    }
                    translate(left = offsetX, top = offsetY) {
                        scale(scaleX = dieScale, scaleY = dieScale, pivot = Offset.Zero) {
                            drawSynapticDie(
                                geometry = geometry,
                                palette = diePalette,
                                anim = dieAnim,
                                isSmall = minDim < 120f,
                                globalAlpha = dieAlpha,
                            )
                        }
                    }

                    // Multi-band harmonic waveform bars when listening or speaking
                    if (orbState == VoiceOrbState.LISTENING || orbState == VoiceOrbState.SPEAKING) {
                        drawHarmonicBars(
                            path = waveformPath,
                            center = c,
                            spanWidth = maxRadius * 0.92f,
                            maxHalfHeight = maxRadius * 0.24f,
                            energy = stateEnergy,
                            phase = timeRad * 4f,
                            color = extendedColors.orbCoreHi.copy(alpha = 0.88f),
                        )
                    }

                    // Barge-in shockwave ring
                    if (flash > 0.02f) {
                        val shockR = maxRadius * (0.55f + (1f - flash) * 0.42f)
                        drawCircle(
                            color = coralColor.copy(alpha = flash * 0.85f),
                            radius = shockR,
                            center = c,
                            style = Stroke(width = (3.5.dp.toPx() * flash).coerceAtLeast(1f)),
                        )
                    }
                }
            },
    )
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private fun createAgslShader(): RuntimeShader = RuntimeShader(AGSL_ORB_SHADER)

private fun DrawScope.drawFallbackOrb(
    center: Offset,
    maxRadius: Float,
    energy: Float,
    flash: Float,
    timeDeg: Float,
    coreColor: Color,
    haloColor: Color,
    coralColor: Color,
) {
    val activeCore = if (flash > 0.1f) {
        Color(
            red = coreColor.red * (1f - flash) + coralColor.red * flash,
            green = coreColor.green * (1f - flash) + coralColor.green * flash,
            blue = coreColor.blue * (1f - flash) + coralColor.blue * flash,
            alpha = 1f,
        )
    } else {
        coreColor
    }

    // Outer ambient bloom
    drawCircle(
        brush = Brush.radialGradient(
            colors = listOf(
                activeCore.copy(alpha = 0.34f + 0.28f * energy),
                haloColor.copy(alpha = 0.18f + 0.16f * energy),
                Color.Transparent,
            ),
            center = center,
            radius = maxRadius,
        ),
        radius = maxRadius,
        center = center,
    )

    // Inner luminous core
    val innerR = maxRadius * (0.48f + 0.10f * energy)
    drawCircle(
        brush = Brush.radialGradient(
            colors = listOf(
                Color.White.copy(alpha = 0.48f),
                activeCore.copy(alpha = 0.68f),
                haloColor.copy(alpha = 0.28f),
                Color.Transparent,
            ),
            center = center,
            radius = innerR,
        ),
        radius = innerR,
        center = center,
    )

    rotate(degrees = timeDeg, pivot = center) {
        drawCircle(
            brush = Brush.sweepGradient(
                colors = listOf(
                    activeCore.copy(alpha = 0.0f),
                    activeCore.copy(alpha = 0.55f),
                    haloColor.copy(alpha = 0.40f),
                    activeCore.copy(alpha = 0.0f),
                ),
                center = center,
            ),
            radius = innerR * 1.15f,
            center = center,
            style = Stroke(width = 1.6.dp.toPx()),
        )
    }
}

private fun DrawScope.drawHarmonicBars(
    path: Path,
    center: Offset,
    spanWidth: Float,
    maxHalfHeight: Float,
    energy: Float,
    phase: Float,
    color: Color,
) {
    val barCount = 15
    val step = spanWidth / (barCount - 1)
    val startX = center.x - spanWidth / 2f
    val barWidth = (step * 0.45f).coerceIn(1.5.dp.toPx(), 3.dp.toPx())

    path.rewind()
    for (i in 0 until barCount) {
        val norm = (i - (barCount - 1) / 2f) / ((barCount - 1) / 2f)
        val envelope = 1f - norm * norm * 0.72f
        val harmonic = 0.45f + 0.55f * abs(sin(phase + i * 0.65f))
        val halfH = (maxHalfHeight * envelope * (0.20f + 0.80f * energy) * harmonic)
            .coerceAtLeast(2.dp.toPx())
        val x = startX + i * step
        drawRoundRect(
            color = color,
            topLeft = Offset(x - barWidth / 2f, center.y - halfH),
            size = Size(barWidth, halfH * 2f),
            cornerRadius = CornerRadius(barWidth / 2f, barWidth / 2f),
        )
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF040908)
@Composable
private fun AncillaOrbExpandedListeningPreview() {
    AncillaTheme {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.LISTENING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.68f },
                partialTranscript = "Check what tasks are queued on my desktop",
                compact = false,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.SPEAKING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.55f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
        }
    }
}

@Preview(
    name = "Halo Mark Sizes - Dark",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
)
@Composable
private fun AncillaHaloMarkSizesDarkPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        Row(
            modifier = Modifier
                .background(colors.bg)
                .padding(16.dp),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            listOf(
                15.dp to "15dp",
                19.dp to "19dp",
                23.dp to "23dp",
                48.dp to "48dp",
                64.dp to "64dp",
            ).forEach { (sz, label) ->
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    AncillaHaloMark(size = sz)
                    Text(label, style = AncillaTextStyles.microLabel, color = colors.fgMuted)
                }
            }
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                AncillaHaloMark(size = 28.dp, animated = false)
                Text("Static", style = AncillaTextStyles.microLabel, color = colors.fgSubtle)
            }
        }
    }
}

@Preview(
    name = "Halo Mark Sizes - Light",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
)
@Composable
private fun AncillaHaloMarkSizesLightPreview() {
    AncillaTheme(darkTheme = false) {
        val colors = LocalAncillaColors.current
        Row(
            modifier = Modifier
                .background(colors.bg)
                .padding(16.dp),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            listOf(
                15.dp to "15dp",
                19.dp to "19dp",
                23.dp to "23dp",
                48.dp to "48dp",
                64.dp to "64dp",
            ).forEach { (sz, label) ->
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    AncillaHaloMark(size = sz)
                    Text(label, style = AncillaTextStyles.microLabel, color = colors.fgMuted)
                }
            }
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                AncillaHaloMark(size = 28.dp, animated = false)
                Text("Static", style = AncillaTextStyles.microLabel, color = colors.fgSubtle)
            }
        }
    }
}

@Preview(
    name = "Orb Panel States",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 380,
)
@Composable
private fun AncillaOrbPanelStatesPreview() {
    AncillaTheme(darkTheme = true) {
        Column(
            modifier = Modifier
                .ancillaCanvasGlow(isDark = true)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.IDLE,
                isCallActive = false,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.LISTENING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.72f },
                partialTranscript = "Inspect orchestrator wave progress",
                compact = false,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.THINKING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.45f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.SPEAKING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.65f },
                partialTranscript = "Two waves completed cleanly.",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.IDLE,
                isCallActive = false,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
                hasError = true,
            )
        }
    }
}

@Preview(
    name = "Orb Panel States - Light",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 380,
)
@Composable
private fun AncillaOrbPanelStatesLightPreview() {
    AncillaTheme(darkTheme = false) {
        Column(
            modifier = Modifier
                .ancillaCanvasGlow(isDark = false)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.IDLE,
                isCallActive = false,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.LISTENING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.72f },
                partialTranscript = "Inspect orchestrator wave progress",
                compact = false,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.THINKING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.45f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.SPEAKING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.65f },
                partialTranscript = "Two waves completed cleanly.",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.LISTENING,
                isCallActive = true,
                isMuted = true,
                bargeInTick = 0L,
                speechLevelProvider = { 0f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.IDLE,
                isCallActive = false,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0f },
                partialTranscript = "",
                compact = true,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
                hasError = true,
            )
        }
    }
}

@Preview(
    name = "Orb Panel Ultra-Narrow 320dp",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 320,
)
@Composable
private fun AncillaOrbExpandedUltraNarrow320Preview() {
    AncillaTheme(darkTheme = true) {
        Column(
            modifier = Modifier
                .ancillaCanvasGlow(isDark = true)
                .padding(14.dp),
        ) {
            AncillaOrbPanel(
                callState = VoiceProtocol.CallState.LISTENING,
                isCallActive = true,
                isMuted = false,
                bargeInTick = 0L,
                speechLevelProvider = { 0.65f },
                partialTranscript = "Compact 320dp screen quick actions stacked above orb",
                compact = false,
                onOrbTap = {},
                onToggleMute = {},
                onInterrupt = {},
            )
        }
    }
}
