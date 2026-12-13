package com.ancilla.companion.ui.components

import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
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
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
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
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaPalette
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaExtendedColors
import com.ancilla.companion.ui.theme.orbColorsForHue
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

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

@Composable
fun AncillaHaloMark(
    modifier: Modifier = Modifier,
    size: Dp = 36.dp,
    avatarHue: Int = 232,
    animated: Boolean = true,
) {
    val extended = orbColorsForHue(avatarHue)
    val inspection = LocalInspectionMode.current
    val phase = if (animated && !inspection) {
        val transition = rememberInfiniteTransition(label = "halo_mark")
        val p by transition.animateFloat(
            initialValue = 0f,
            targetValue = (2.0 * PI).toFloat(),
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 5200, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "halo_phase",
        )
        p
    } else {
        0.8f
    }

    val hexPath = remember { Path() }
    val diamondPath = remember { Path() }

    Canvas(
        modifier = modifier
            .size(size)
            .semantics { contentDescription = "Ancilla Halo Emblem" },
    ) {
        val radius = this.size.minDimension / 2f
        val c = center
        val pulse = 0.94f + 0.06f * sin(phase)
        val emerald = AncillaPalette.BioEmerald
        val deg = (phase * 180.0 / PI).toFloat()

        // Ambient synaptic neural glow
        drawCircle(
            brush = Brush.radialGradient(
                colors = listOf(
                    extended.orbCore.copy(alpha = 0.34f),
                    emerald.copy(alpha = 0.16f),
                    extended.orbHalo.copy(alpha = 0.14f),
                    Color.Transparent,
                ),
                center = c,
                radius = radius,
            ),
            radius = radius,
            center = c,
        )

        // Hexagonal CMOS silicon die ring
        val dieRadius = radius * 0.78f * pulse
        hexPath.rewind()
        for (i in 0 until 6) {
            val a = (i * 60.0 - 30.0) * PI / 180.0
            val vx = c.x + (dieRadius * cos(a)).toFloat()
            val vy = c.y + (dieRadius * sin(a)).toFloat()
            if (i == 0) hexPath.moveTo(vx, vy) else hexPath.lineTo(vx, vy)
        }
        hexPath.close()
        drawPath(
            path = hexPath,
            color = extended.orbCore.copy(alpha = 0.55f),
            style = Stroke(width = (radius * 0.065f).coerceAtLeast(1.1.dp.toPx())),
        )

        // Counter-flowing perimeter bus currents
        val busRadius = radius * 0.70f
        rotate(degrees = deg, pivot = c) {
            drawArc(
                brush = Brush.sweepGradient(
                    colors = listOf(
                        Color.Transparent,
                        emerald,
                        extended.orbCore,
                        Color.Transparent,
                    ),
                    center = c,
                ),
                startAngle = 0f,
                sweepAngle = 165f,
                useCenter = false,
                topLeft = Offset(c.x - busRadius, c.y - busRadius),
                size = Size(busRadius * 2f, busRadius * 2f),
                style = Stroke(width = (radius * 0.09f).coerceAtLeast(1.4.dp.toPx()), cap = StrokeCap.Round),
            )
        }
        rotate(degrees = -deg * 0.85f, pivot = c) {
            drawArc(
                brush = Brush.sweepGradient(
                    colors = listOf(
                        Color.Transparent,
                        extended.orbHalo,
                        extended.orbPulse,
                        Color.Transparent,
                    ),
                    center = c,
                ),
                startAngle = 180f,
                sweepAngle = 150f,
                useCenter = false,
                topLeft = Offset(c.x - busRadius * 0.90f, c.y - busRadius * 0.90f),
                size = Size(busRadius * 1.80f, busRadius * 1.80f),
                style = Stroke(width = (radius * 0.07f).coerceAtLeast(1.1.dp.toPx()), cap = StrokeCap.Round),
            )
        }

        // 6 dendritic-transistor axonal pathways with midpoint gate diamonds & peripheral terminal nodes
        val strokePx = (radius * 0.055f).coerceAtLeast(0.9.dp.toPx())
        for (i in 0 until 6) {
            val a = (i * 60.0 - 30.0) * PI / 180.0
            val cosA = cos(a).toFloat()
            val sinA = sin(a).toFloat()
            val innerStart = Offset(c.x + radius * 0.24f * cosA, c.y + radius * 0.24f * sinA)
            val gatePt = Offset(c.x + radius * 0.50f * cosA, c.y + radius * 0.50f * sinA)
            val termPt = Offset(c.x + dieRadius * cosA, c.y + dieRadius * sinA)
            val traceColor = if (i % 2 == 0) emerald else extended.orbCore
            val nodePulse = 0.55f + 0.45f * sin(phase * 1.6f + i * 1.05f)

            drawLine(
                color = traceColor.copy(alpha = 0.45f + 0.35f * nodePulse),
                start = innerStart,
                end = termPt,
                strokeWidth = strokePx,
                cap = StrokeCap.Round,
            )

            // Midpoint transistor gate diamond
            val gateSize = (radius * 0.095f).coerceAtLeast(1.3.dp.toPx())
            diamondPath.rewind()
            diamondPath.moveTo(gatePt.x, gatePt.y - gateSize)
            diamondPath.lineTo(gatePt.x + gateSize, gatePt.y)
            diamondPath.lineTo(gatePt.x, gatePt.y + gateSize)
            diamondPath.lineTo(gatePt.x - gateSize, gatePt.y)
            diamondPath.close()
            drawPath(path = diamondPath, color = Color(0xFFE0F2FE).copy(alpha = 0.60f + 0.35f * nodePulse))

            // Peripheral terminal node
            drawCircle(
                color = traceColor.copy(alpha = 0.65f + 0.35f * nodePulse),
                radius = (radius * 0.065f).coerceAtLeast(1.1.dp.toPx()),
                center = termPt,
            )
        }

        // Incandescent diamond CMOS-soma core
        val coreR = radius * 0.25f * pulse
        diamondPath.rewind()
        diamondPath.moveTo(c.x, c.y - coreR)
        diamondPath.lineTo(c.x + coreR, c.y)
        diamondPath.lineTo(c.x, c.y + coreR)
        diamondPath.lineTo(c.x - coreR, c.y)
        diamondPath.close()
        drawPath(
            path = diamondPath,
            brush = Brush.radialGradient(
                colors = listOf(
                    Color(0xFFF0FDFA),
                    extended.orbCore,
                    extended.orbHalo.copy(alpha = 0.85f),
                ),
                center = c,
                radius = coreR * 1.25f,
            ),
        )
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
) {
    val extended = LocalAncillaExtendedColors.current
    val haptics = LocalHapticFeedback.current
    val inspection = LocalInspectionMode.current

    val bargeInFlash = remember { Animatable(0f) }
    var lastHandledBargeInTick by remember { mutableLongStateOf(bargeInTick) }
    LaunchedEffect(bargeInTick) {
        if (bargeInTick > lastHandledBargeInTick) {
            lastHandledBargeInTick = bargeInTick
            haptics.performHapticFeedback(HapticFeedbackType.Reject)
            bargeInFlash.snapTo(1f)
            bargeInFlash.animateTo(0f, animationSpec = AncillaMotion.BargeInSnap)
        }
    }

    val targetOrbHeight = if (compact) 76.dp else 194.dp
    val animatedHeight by animateDpAsState(
        targetValue = targetOrbHeight,
        animationSpec = tween(durationMillis = 260, easing = AncillaMotion.StandardEasing),
        label = "orb_panel_height",
    )

    val (stateTitle, stateHint, compactHint, targetAccent) = when {
        bargeInFlash.value > 0.15f -> QuadState(
            "Interrupted",
            "Listening for your next words",
            "Listening for next words",
            extended.bargeInCoral,
        )
        isMuted && isCallActive -> QuadState(
            "Muted",
            "Tap mic to resume listening",
            "Mic muted",
            MaterialTheme.colorScheme.error,
        )
        callState == VoiceProtocol.CallState.LISTENING -> QuadState(
            "Listening",
            "Speak naturally · Tap orb to stop",
            "Speak naturally",
            extended.orbCore,
        )
        callState == VoiceProtocol.CallState.THINKING -> QuadState(
            "Thinking",
            "Assembling context & reply...",
            "Thinking...",
            extended.orbHalo,
        )
        callState == VoiceProtocol.CallState.SPEAKING -> QuadState(
            "Speaking",
            "Tap orb or speak to interrupt",
            "Tap orb to interrupt",
            extended.orbPulse,
        )
        isCallActive -> QuadState(
            "Call Active",
            "Hands-free voice ready",
            "Voice active",
            extended.orbCore,
        )
        else -> QuadState(
            "Voice Ready",
            "Tap orb to start hands-free call",
            "Tap orb to call",
            extended.orbCore.copy(alpha = 0.85f),
        )
    }

    val accentColor by animateColorAsState(
        targetValue = targetAccent,
        animationSpec = tween(durationMillis = 240, easing = AncillaMotion.StandardEasing),
        label = "orb_accent_color",
    )

    val timeAngleState: State<Float> = if (!inspection) {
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

    val containerBg = if (callState == VoiceProtocol.CallState.SPEAKING || callState == VoiceProtocol.CallState.LISTENING) {
        MaterialTheme.colorScheme.surfaceContainerLow
    } else {
        MaterialTheme.colorScheme.surfaceContainerLowest
    }

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(animationSpec = AncillaMotion.SpatialGentleSize),
        shape = MaterialTheme.shapes.large,
        color = containerBg,
        border = BorderStroke(
            width = 1.dp,
            color = if (isCallActive) {
                accentColor.copy(alpha = 0.42f)
            } else {
                MaterialTheme.colorScheme.outlineVariant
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
                    callState = callState,
                    isCallActive = isCallActive,
                    isMuted = isMuted,
                    timeDegProvider = { timeAngleState.value },
                    bargeFlashProvider = { bargeInFlash.value },
                    speechLevelProvider = speechLevelProvider,
                    coreColor = accentColor,
                    haloColor = extended.orbHalo,
                    coralColor = extended.bargeInCoral,
                    onClick = {
                        haptics.performHapticFeedback(
                            if (callState == VoiceProtocol.CallState.SPEAKING) {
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
                            color = accentColor,
                            maxLines = 1,
                        )
                        if (isCallActive) {
                            Icon(
                                imageVector = Icons.Default.GraphicEq,
                                contentDescription = null,
                                tint = accentColor,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                    Text(
                        text = partialTranscript.ifBlank { compactHint },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (partialTranscript.isNotBlank()) {
                            MaterialTheme.colorScheme.onSurface
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                OrbQuickActions(
                    isMuted = isMuted,
                    isSpeaking = callState == VoiceProtocol.CallState.SPEAKING,
                    onToggleMute = onToggleMute,
                    onInterrupt = onInterrupt,
                )
            }
        } else {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                // Quick utility controls anchored top-right inside the orb stage
                Row(
                    modifier = Modifier.align(Alignment.TopEnd),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OrbQuickActions(
                        isMuted = isMuted,
                        isSpeaking = callState == VoiceProtocol.CallState.SPEAKING,
                        onToggleMute = onToggleMute,
                        onInterrupt = onInterrupt,
                    )
                }

                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    ReactiveOrbCanvas(
                        callState = callState,
                        isCallActive = isCallActive,
                        isMuted = isMuted,
                        timeDegProvider = { timeAngleState.value },
                        bargeFlashProvider = { bargeInFlash.value },
                        speechLevelProvider = speechLevelProvider,
                        coreColor = accentColor,
                        haloColor = extended.orbHalo,
                        coralColor = extended.bargeInCoral,
                        onClick = {
                            haptics.performHapticFeedback(
                                if (callState == VoiceProtocol.CallState.SPEAKING) {
                                    HapticFeedbackType.Reject
                                } else {
                                    HapticFeedbackType.ToggleOn
                                },
                            )
                            onOrbTap()
                        },
                        stateDescriptionText = stateTitle,
                        modifier = Modifier.size(110.dp),
                    )

                    Text(
                        text = stateTitle,
                        style = MaterialTheme.typography.titleMedium,
                        color = accentColor,
                        maxLines = 1,
                    )
                    Text(
                        text = stateHint,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )

                    AnimatedVisibility(
                        visible = partialTranscript.isNotBlank(),
                        enter = fadeIn() + expandVertically(),
                        exit = fadeOut() + shrinkVertically(),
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
    Row(
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FilledTonalIconButton(
            onClick = {
                haptics.performHapticFeedback(
                    if (isMuted) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn,
                )
                onToggleMute()
            },
            colors = IconButtonDefaults.filledTonalIconButtonColors(
                containerColor = if (isMuted) {
                    MaterialTheme.colorScheme.errorContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerHigh
                },
                contentColor = if (isMuted) {
                    MaterialTheme.colorScheme.onErrorContainer
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
            ),
            modifier = Modifier
                .minimumInteractiveComponentSize()
                .size(40.dp),
        ) {
            Icon(
                imageVector = if (isMuted) Icons.Default.MicOff else Icons.Default.Mic,
                contentDescription = if (isMuted) "Unmute" else "Mute",
                modifier = Modifier.size(18.dp),
            )
        }

        FilledTonalIconButton(
            onClick = {
                haptics.performHapticFeedback(HapticFeedbackType.Reject)
                onInterrupt()
            },
            colors = IconButtonDefaults.filledTonalIconButtonColors(
                containerColor = if (isSpeaking) {
                    MaterialTheme.colorScheme.errorContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerHigh
                },
                contentColor = if (isSpeaking) {
                    MaterialTheme.colorScheme.onErrorContainer
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            ),
            modifier = Modifier
                .minimumInteractiveComponentSize()
                .size(40.dp),
        ) {
            Icon(
                imageVector = Icons.Default.Stop,
                contentDescription = "Interrupt reply",
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun ReactiveOrbCanvas(
    callState: VoiceProtocol.CallState,
    isCallActive: Boolean,
    isMuted: Boolean,
    timeDegProvider: () -> Float,
    bargeFlashProvider: () -> Float,
    speechLevelProvider: () -> Float,
    coreColor: Color,
    haloColor: Color,
    coralColor: Color,
    onClick: () -> Unit,
    stateDescriptionText: String,
    modifier: Modifier = Modifier,
) {
    val inspection = LocalInspectionMode.current
    val useAgsl = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !inspection
    val shader = remember(useAgsl) {
        if (useAgsl) {
            runCatching { createAgslShader() }.getOrNull()
        } else {
            null
        }
    }
    val interactionSource = remember { MutableInteractionSource() }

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
                    val level = speechLevelProvider().coerceIn(0f, 1f)
                    val flash = bargeFlashProvider().coerceIn(0f, 1f)
                    val timeDeg = timeDegProvider()
                    val timeRad = (timeDeg * PI / 180.0).toFloat()
                    val stateEnergy = when (callState) {
                        VoiceProtocol.CallState.LISTENING -> if (isMuted) 0.08f else (0.25f + level * 0.75f)
                        VoiceProtocol.CallState.THINKING -> 0.45f
                        VoiceProtocol.CallState.SPEAKING -> (0.38f + level * 0.62f + 0.14f * sin(timeRad * 4f).coerceAtLeast(0f)).coerceIn(0f, 1f)
                        VoiceProtocol.CallState.IDLE -> if (isCallActive) 0.22f else 0.10f + 0.06f * sin(timeRad * 2f)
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

                    // Crisp outer orbital ring + hexagonal synaptic terminal lattice + thinking sweep
                    val ringRadius = maxRadius * (0.62f + 0.08f * stateEnergy)
                    drawCircle(
                        color = coreColor.copy(alpha = 0.25f + 0.45f * stateEnergy),
                        radius = ringRadius,
                        center = c,
                        style = Stroke(width = 1.5.dp.toPx()),
                    )

                    if (callState == VoiceProtocol.CallState.THINKING || callState == VoiceProtocol.CallState.SPEAKING) {
                        val nodeRing = ringRadius * 1.14f
                        for (i in 0 until 6) {
                            val angle = ((i * 60.0 + timeDeg * 0.45) * PI / 180.0)
                            val nx = c.x + (nodeRing * cos(angle)).toFloat()
                            val ny = c.y + (nodeRing * sin(angle)).toFloat()
                            val nPulse = 0.45f + 0.55f * sin(timeRad * 2.6f + i * 1.05f)
                            val dotColor = if (i % 2 == 0) AncillaPalette.BioEmerald else coreColor
                            drawCircle(
                                color = dotColor.copy(alpha = (0.35f + 0.50f * nPulse).coerceIn(0f, 1f)),
                                radius = (1.6.dp.toPx() + 1.1.dp.toPx() * stateEnergy),
                                center = Offset(nx, ny),
                            )
                        }
                    }

                    if (callState == VoiceProtocol.CallState.THINKING) {
                        rotate(degrees = timeDeg * 2f, pivot = c) {
                            drawArc(
                                brush = Brush.sweepGradient(
                                    colors = listOf(
                                        Color.Transparent,
                                        haloColor,
                                        coreColor,
                                        Color.Transparent,
                                    ),
                                    center = c,
                                ),
                                startAngle = 0f,
                                sweepAngle = 220f,
                                useCenter = false,
                                topLeft = Offset(c.x - ringRadius, c.y - ringRadius),
                                size = Size(ringRadius * 2f, ringRadius * 2f),
                                style = Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round),
                            )
                        }
                    }

                    // Multi-band harmonic waveform bars when active or listening/speaking
                    if (callState == VoiceProtocol.CallState.LISTENING ||
                        callState == VoiceProtocol.CallState.SPEAKING
                    ) {
                        drawHarmonicBars(
                            path = waveformPath,
                            center = c,
                            spanWidth = maxRadius * 1.12f,
                            maxHalfHeight = maxRadius * 0.28f,
                            energy = stateEnergy,
                            phase = timeRad * 4f,
                            color = Color.White.copy(alpha = 0.88f),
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
    val innerR = maxRadius * (0.46f + 0.10f * energy)
    drawCircle(
        brush = Brush.radialGradient(
            colors = listOf(
                Color.White.copy(alpha = 0.72f),
                activeCore.copy(alpha = 0.88f),
                haloColor.copy(alpha = 0.35f),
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
                    activeCore.copy(alpha = 0.65f),
                    haloColor.copy(alpha = 0.50f),
                    activeCore.copy(alpha = 0.0f),
                ),
                center = center,
            ),
            radius = innerR * 1.15f,
            center = center,
            style = Stroke(width = 2.dp.toPx()),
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
        val harmonic = 0.45f + 0.55f * kotlin.math.abs(sin(phase + i * 0.65f))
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

private data class QuadState(
    val title: String,
    val hint: String,
    val compactHint: String,
    val color: Color,
)

@Preview(showBackground = true, backgroundColor = 0xFF04060A)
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
