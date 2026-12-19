package com.ancilla.companion.ui.pairing

import android.Manifest
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview as CameraPreview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Code
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.WarningAmber
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.ancilla.companion.ui.components.AncillaHaloMark
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.components.rememberAncillaReducedMotion
import com.ancilla.companion.ui.theme.AncillaMotion
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

internal enum class PairingMode(val label: String) {
    SCAN_QR("Scan QR"),
    PAIR_CODE("Pair Code"),
    PASTE_JSON("Paste JSON"),
}

internal fun canSubmitManualPairing(
    busy: Boolean,
    serverUrl: String,
    pairCode: String,
): Boolean = !busy && serverUrl.isNotBlank() && pairCode.isNotBlank()

internal fun canSubmitJsonPairing(
    busy: Boolean,
    qrJson: String,
): Boolean = !busy && qrJson.isNotBlank()

internal fun normalizePairCodeInput(raw: String): String = raw.uppercase()

private fun isLikelyEmulator(): Boolean {
    val fp = Build.FINGERPRINT.orEmpty()
    val model = Build.MODEL.orEmpty()
    val product = Build.PRODUCT.orEmpty()
    return fp.contains("generic", ignoreCase = true) ||
        fp.contains("emulator", ignoreCase = true) ||
        model.contains("sdk_gphone", ignoreCase = true) ||
        model.contains("Emulator", ignoreCase = true) ||
        product.contains("sdk_gphone", ignoreCase = true)
}

@Composable
fun PairingScreen(
    busy: Boolean,
    errorMessage: String?,
    onPairQrJson: (json: String, deviceName: String) -> Unit,
    onPairManual: (url: String, code: String, pin: String?, deviceName: String) -> Unit,
    initialShowScannerPreview: Boolean = false,
) {
    PairingScreenContent(
        busy = busy,
        errorMessage = errorMessage,
        onPairQrJson = onPairQrJson,
        onPairManual = onPairManual,
        initialShowScannerPreview = initialShowScannerPreview,
        initialMode = PairingMode.SCAN_QR,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun PairingScreenContent(
    busy: Boolean,
    errorMessage: String?,
    onPairQrJson: (json: String, deviceName: String) -> Unit,
    onPairManual: (url: String, code: String, pin: String?, deviceName: String) -> Unit,
    initialShowScannerPreview: Boolean = false,
    initialMode: PairingMode = PairingMode.SCAN_QR,
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val inspection = LocalInspectionMode.current
    val colors = LocalAncillaColors.current
    val reducedMotion = rememberAncillaReducedMotion()

    val emulatorDefault = remember { isLikelyEmulator() }
    var selectedMode by remember(initialMode) { mutableStateOf(initialMode) }
    var deviceName by remember { mutableStateOf(Build.MODEL?.ifBlank { null } ?: "Android Companion") }
    var qrJson by remember { mutableStateOf("") }
    var serverUrl by remember { mutableStateOf(if (emulatorDefault) "http://10.0.2.2:3127" else "") }
    var pairCode by remember { mutableStateOf("") }
    var certPin by remember { mutableStateOf("") }
    var showAdvancedPin by remember { mutableStateOf(false) }
    var showScanner by remember { mutableStateOf(initialShowScannerPreview) }

    var hasCameraPermission by remember {
        mutableStateOf(
            inspection || ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasCameraPermission = granted
        if (granted) showScanner = true
    }

    val fieldColors = OutlinedTextFieldDefaults.colors(
        focusedContainerColor = colors.bgSunken,
        unfocusedContainerColor = colors.bgSunken,
        focusedBorderColor = colors.brand,
        unfocusedBorderColor = colors.borderStrong,
        focusedLabelColor = colors.brandText,
        unfocusedLabelColor = colors.fgMuted,
        focusedTextColor = colors.fg,
        unfocusedTextColor = colors.fg,
        focusedPlaceholderColor = colors.fgSubtle,
        unfocusedPlaceholderColor = colors.fgSubtle,
        cursorColor = colors.brand,
    )

    val ctaButtonColors = ButtonDefaults.buttonColors(
        containerColor = colors.brand,
        contentColor = colors.brandFg,
        disabledContainerColor = colors.bgActive,
        disabledContentColor = colors.fgSubtle,
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .ancillaCanvasGlow(isDark = colors.isDark, colors = colors),
    ) {
        Scaffold(
            containerColor = Color.Transparent,
        ) { padding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding(),
                contentAlignment = Alignment.TopCenter,
            ) {
                Column(
                    modifier = Modifier
                        .widthIn(max = 600.dp)
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp, vertical = 18.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    // Atmospheric Branded Hero Header
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        AncillaHaloMark(size = 58.dp)
                        Text(
                            text = "Connect to Ancilla Desktop",
                            style = MaterialTheme.typography.headlineMedium,
                            color = colors.fg,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = "Syncs your memory, voice calls, live Orchestrator runs, and Tailnet fleet over encrypted LAN, Private Wi-Fi, or Tailscale remote access.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.fgMuted,
                            textAlign = TextAlign.Center,
                        )
                    }

                    // Device Name Field
                    OutlinedTextField(
                        value = deviceName,
                        onValueChange = { deviceName = it },
                        label = { Text("This device name") },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Default.PhoneAndroid,
                                contentDescription = null,
                                tint = colors.brand,
                            )
                        },
                        singleLine = true,
                        shape = RoundedCornerShape(AncillaRadii.promptWell),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth(),
                    )

                    // Error Banner
                    AnimatedVisibility(
                        visible = errorMessage != null,
                        enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                        exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
                    ) {
                        errorMessage?.let { err ->
                            Surface(
                                color = colors.dangerSoft.compositeOver(colors.bgRaised),
                                shape = RoundedCornerShape(AncillaRadii.runCard),
                                border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.45f)),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(12.dp),
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Default.WarningAmber,
                                        contentDescription = null,
                                        tint = colors.danger,
                                        modifier = Modifier.size(20.dp),
                                    )
                                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = "Could not pair with desktop",
                                            style = MaterialTheme.typography.labelLarge,
                                            color = colors.dangerText,
                                        )
                                        Text(
                                            text = err,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.fg,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Segmented Pairing Mode Selector (wraps cleanly to FilterChips at >= 1.5x font scale)
                    val fontScale = LocalDensity.current.fontScale
                    if (fontScale >= 1.5f) {
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            PairingMode.entries.forEach { mode ->
                                val isSelected = selectedMode == mode
                                FilterChip(
                                    selected = isSelected,
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                        selectedMode = mode
                                    },
                                    label = {
                                        Text(
                                            text = mode.label,
                                            style = MaterialTheme.typography.labelMedium,
                                            maxLines = 2,
                                        )
                                    },
                                    border = FilterChipDefaults.filterChipBorder(
                                        enabled = true,
                                        selected = isSelected,
                                        borderColor = colors.borderStrong,
                                        selectedBorderColor = colors.brandLine,
                                    ),
                                    colors = FilterChipDefaults.filterChipColors(
                                        containerColor = colors.bgRaised,
                                        labelColor = colors.fgMuted,
                                        selectedContainerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                                        selectedLabelColor = colors.brandText,
                                    ),
                                    modifier = Modifier.heightIn(min = 48.dp),
                                )
                            }
                        }
                    } else {
                        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                            PairingMode.entries.forEachIndexed { index, mode ->
                                SegmentedButton(
                                    selected = selectedMode == mode,
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                        selectedMode = mode
                                    },
                                    icon = {},
                                    shape = SegmentedButtonDefaults.itemShape(
                                        index = index,
                                        count = PairingMode.entries.size,
                                    ),
                                    colors = SegmentedButtonDefaults.colors(
                                        activeContainerColor = colors.brandSoft.compositeOver(colors.bgRaised),
                                        activeContentColor = colors.brandText,
                                        activeBorderColor = colors.brandLine,
                                        inactiveContainerColor = colors.bgRaised,
                                        inactiveContentColor = colors.fgMuted,
                                        inactiveBorderColor = colors.borderStrong,
                                    ),
                                    modifier = Modifier.heightIn(min = 48.dp),
                                    label = {
                                        Text(
                                            text = mode.label,
                                            style = MaterialTheme.typography.labelMedium,
                                            maxLines = 1,
                                            softWrap = false,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    },
                                )
                            }
                        }
                    }

                    // Progressive Mode Content
                    AnimatedContent(
                        targetState = selectedMode,
                        transitionSpec = {
                            if (reducedMotion) {
                                EnterTransition.None togetherWith ExitTransition.None
                            } else {
                                fadeIn(AncillaMotion.EffectsFast) togetherWith fadeOut(AncillaMotion.EffectsFast)
                            }
                        },
                        label = "pairing_mode_content",
                    ) { mode ->
                        when (mode) {
                            PairingMode.SCAN_QR -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .ancillaCardSurface(
                                            cornerRadius = AncillaRadii.runCard,
                                            containerColor = colors.bgRaised,
                                            borderColor = colors.border,
                                            colors = colors,
                                        )
                                        .let { if (reducedMotion) it else it.animateContentSize(AncillaMotion.SpatialGentleSize) },
                                ) {
                                    Column(
                                        modifier = Modifier.padding(16.dp),
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Default.QrCodeScanner,
                                                contentDescription = null,
                                                tint = colors.brand,
                                            )
                                            Text(
                                                text = "Fastest setup · Scan QR",
                                                style = MaterialTheme.typography.titleMedium,
                                                color = colors.fg,
                                            )
                                        }

                                        Text(
                                            text = "On Ancilla Desktop, open Settings -> Android phone -> Pair phone, then point your camera at the QR code.",
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.fgMuted,
                                        )

                                        if (!hasCameraPermission) {
                                            Text(
                                                text = "Camera access stays on-device and is used only to read the pairing QR code.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.brandText,
                                            )
                                        }

                                        if (showScanner && hasCameraPermission) {
                                            Box(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .height(260.dp)
                                                    .ancillaSunkenSurface(
                                                        cornerRadius = AncillaRadii.composerOuter,
                                                        colors = colors,
                                                    ),
                                            ) {
                                                QrScannerPreview(
                                                    onDecoded = { decoded ->
                                                        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                                                        qrJson = decoded
                                                        showScanner = false
                                                        onPairQrJson(decoded, deviceName)
                                                    },
                                                )
                                                QrViewfinderOverlay()
                                            }
                                            Text(
                                                text = "Align the QR code inside the glowing frame",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = colors.fgMuted,
                                                textAlign = TextAlign.Center,
                                                modifier = Modifier.fillMaxWidth(),
                                            )
                                        }

                                        Button(
                                            onClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                                if (hasCameraPermission) {
                                                    showScanner = !showScanner
                                                } else {
                                                    permissionLauncher.launch(Manifest.permission.CAMERA)
                                                }
                                            },
                                            enabled = !busy,
                                            colors = ctaButtonColors,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .heightIn(min = 52.dp),
                                        ) {
                                            if (busy) {
                                                CircularProgressIndicator(
                                                    strokeWidth = 2.dp,
                                                    color = colors.brandFg,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                                Spacer(modifier = Modifier.width(8.dp))
                                            }
                                            Text(
                                                text = when {
                                                    !hasCameraPermission -> "Enable Camera & Scan QR"
                                                    showScanner -> "Hide Camera Viewfinder"
                                                    else -> "Scan Desktop QR"
                                                },
                                                maxLines = 2,
                                                textAlign = TextAlign.Center,
                                            )
                                        }
                                    }
                                }
                            }

                            PairingMode.PAIR_CODE -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .ancillaCardSurface(
                                            cornerRadius = AncillaRadii.runCard,
                                            containerColor = colors.bgRaised,
                                            borderColor = colors.border,
                                            colors = colors,
                                        )
                                        .let { if (reducedMotion) it else it.animateContentSize(AncillaMotion.SpatialGentleSize) },
                                ) {
                                    Column(
                                        modifier = Modifier.padding(16.dp),
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Default.Key,
                                                contentDescription = null,
                                                tint = colors.brand,
                                            )
                                            Text(
                                                text = "Pair with code",
                                                style = MaterialTheme.typography.titleMedium,
                                                color = colors.fg,
                                            )
                                        }

                                        OutlinedTextField(
                                            value = serverUrl,
                                            onValueChange = { serverUrl = it },
                                            label = { Text("Desktop Address (LAN IP or HTTPS URL)") },
                                            placeholder = { Text("https://192.168.1.42:37701 or https://...ts.net") },
                                            singleLine = true,
                                            shape = RoundedCornerShape(AncillaRadii.promptWell),
                                            colors = fieldColors,
                                            modifier = Modifier.fillMaxWidth(),
                                        )

                                        if (emulatorDefault) {
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                AssistChip(
                                                    onClick = { serverUrl = "http://10.0.2.2:3127" },
                                                    label = { Text("Emulator 10.0.2.2:3127") },
                                                    colors = AssistChipDefaults.assistChipColors(
                                                        containerColor = colors.bgSunken,
                                                        labelColor = colors.fg,
                                                    ),
                                                    border = BorderStroke(1.dp, colors.borderStrong),
                                                    modifier = Modifier.heightIn(min = 48.dp),
                                                )
                                            }
                                        } else if (serverUrl.isBlank()) {
                                            Text(
                                                text = "Tip: Use your computer's local Wi-Fi IP, Private Wi-Fi address, or Tailscale HTTPS URL.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.fgMuted,
                                            )
                                        }

                                        OutlinedTextField(
                                            value = pairCode,
                                            onValueChange = { pairCode = normalizePairCodeInput(it) },
                                            label = { Text("Pair Code (XXXX-XXXX)") },
                                            placeholder = { Text("ABCD-EFGH") },
                                            singleLine = true,
                                            keyboardOptions = KeyboardOptions(
                                                keyboardType = KeyboardType.Ascii,
                                                capitalization = KeyboardCapitalization.Characters,
                                                autoCorrectEnabled = false,
                                            ),
                                            shape = RoundedCornerShape(AncillaRadii.promptWell),
                                            colors = fieldColors,
                                            modifier = Modifier.fillMaxWidth(),
                                        )

                                        TextButton(
                                            onClick = { showAdvancedPin = !showAdvancedPin },
                                            colors = ButtonDefaults.textButtonColors(
                                                contentColor = colors.brandText,
                                            ),
                                            modifier = Modifier
                                                .align(Alignment.Start)
                                                .heightIn(min = 48.dp),
                                        ) {
                                            Text(
                                                text = "Security Pin (optional, auto-filled by QR)",
                                                style = MaterialTheme.typography.labelMedium,
                                            )
                                            Spacer(modifier = Modifier.width(4.dp))
                                            Icon(
                                                imageVector = if (showAdvancedPin) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                                                contentDescription = null,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }

                                        AnimatedVisibility(
                                            visible = showAdvancedPin,
                                            enter = if (reducedMotion) EnterTransition.None else fadeIn() + expandVertically(),
                                            exit = if (reducedMotion) ExitTransition.None else fadeOut() + shrinkVertically(),
                                        ) {
                                            OutlinedTextField(
                                                value = certPin,
                                                onValueChange = { certPin = it },
                                                label = { Text("LAN TLS SPKI SHA-256 Pin") },
                                                placeholder = { Text("sha256/...") },
                                                singleLine = true,
                                                shape = RoundedCornerShape(AncillaRadii.promptWell),
                                                colors = fieldColors,
                                                modifier = Modifier.fillMaxWidth(),
                                            )
                                        }

                                        Button(
                                            onClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                                onPairManual(serverUrl, pairCode, certPin, deviceName)
                                            },
                                            enabled = canSubmitManualPairing(busy, serverUrl, pairCode),
                                            colors = ctaButtonColors,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .heightIn(min = 52.dp),
                                        ) {
                                            if (busy) {
                                                CircularProgressIndicator(
                                                    strokeWidth = 2.dp,
                                                    color = colors.brandFg,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                                Spacer(modifier = Modifier.width(8.dp))
                                            }
                                            Text(
                                                text = "Pair Manually",
                                                maxLines = 2,
                                                textAlign = TextAlign.Center,
                                            )
                                        }
                                    }
                                }
                            }

                            PairingMode.PASTE_JSON -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .ancillaCardSurface(
                                            cornerRadius = AncillaRadii.runCard,
                                            containerColor = colors.bgRaised,
                                            borderColor = colors.border,
                                            colors = colors,
                                        ),
                                ) {
                                    Column(
                                        modifier = Modifier.padding(16.dp),
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Default.Code,
                                                contentDescription = null,
                                                tint = colors.brand,
                                            )
                                            Text(
                                                text = "Paste Pairing JSON",
                                                style = MaterialTheme.typography.titleMedium,
                                                color = colors.fg,
                                            )
                                        }

                                        OutlinedTextField(
                                            value = qrJson,
                                            onValueChange = { qrJson = it },
                                            label = { Text("Pairing JSON payload") },
                                            placeholder = { Text("{\"v\":1,\"serverId\":\"...\",\"pairCode\":\"...\",\"lanUrls\":[...]}") },
                                            minLines = 3,
                                            maxLines = 5,
                                            shape = RoundedCornerShape(AncillaRadii.promptWell),
                                            colors = fieldColors,
                                            modifier = Modifier.fillMaxWidth(),
                                        )

                                        Button(
                                            onClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                                                onPairQrJson(qrJson, deviceName)
                                            },
                                            enabled = canSubmitJsonPairing(busy, qrJson),
                                            colors = ctaButtonColors,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .heightIn(min = 52.dp),
                                        ) {
                                            if (busy) {
                                                CircularProgressIndicator(
                                                    strokeWidth = 2.dp,
                                                    color = colors.brandFg,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                                Spacer(modifier = Modifier.width(8.dp))
                                            }
                                            Text(
                                                text = "Pair Using JSON Payload",
                                                maxLines = 2,
                                                textAlign = TextAlign.Center,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Spacer(modifier = Modifier.height(12.dp))
                }
            }
        }
    }
}

@Composable
private fun QrViewfinderOverlay() {
    val inspection = LocalInspectionMode.current
    val reducedMotion = rememberAncillaReducedMotion()
    val colors = LocalAncillaColors.current

    val scanProgress = if (!inspection && !reducedMotion) {
        val transition = rememberInfiniteTransition(label = "qr_scan_line")
        val y by transition.animateFloat(
            initialValue = 0.16f,
            targetValue = 0.84f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 2200, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "qr_line_y",
        )
        y
    } else {
        0.45f
    }

    Canvas(modifier = Modifier.fillMaxSize()) {
        val w = size.width
        val h = size.height
        val boxSide = minOf(w, h) * 0.72f
        val left = (w - boxSide) / 2f
        val top = (h - boxSide) / 2f
        val right = left + boxSide
        val bottom = top + boxSide
        val cornerLen = boxSide * 0.18f
        val stroke = 3.dp.toPx()

        // Dark camera viewfinder scrim
        drawRect(color = Color.Black.copy(alpha = 0.40f))

        // Glowing cyan corner brackets
        val bracketColor = colors.cyber
        // Top-left
        drawLine(bracketColor, Offset(left, top), Offset(left + cornerLen, top), stroke, StrokeCap.Round)
        drawLine(bracketColor, Offset(left, top), Offset(left, top + cornerLen), stroke, StrokeCap.Round)
        // Top-right
        drawLine(bracketColor, Offset(right, top), Offset(right - cornerLen, top), stroke, StrokeCap.Round)
        drawLine(bracketColor, Offset(right, top), Offset(right, top + cornerLen), stroke, StrokeCap.Round)
        // Bottom-left
        drawLine(bracketColor, Offset(left, bottom), Offset(left + cornerLen, bottom), stroke, StrokeCap.Round)
        drawLine(bracketColor, Offset(left, bottom), Offset(left, bottom - cornerLen), stroke, StrokeCap.Round)
        // Bottom-right
        drawLine(bracketColor, Offset(right, bottom), Offset(right - cornerLen, bottom), stroke, StrokeCap.Round)
        drawLine(bracketColor, Offset(right, bottom), Offset(right, bottom - cornerLen), stroke, StrokeCap.Round)

        // Animated laser scan line
        val lineY = top + (bottom - top) * scanProgress
        drawLine(
            brush = Brush.horizontalGradient(
                colors = listOf(
                    Color.Transparent,
                    colors.cyber,
                    colors.photonCore,
                    colors.brand,
                    Color.Transparent,
                ),
                startX = left,
                endX = right,
            ),
            start = Offset(left + 8.dp.toPx(), lineY),
            end = Offset(right - 8.dp.toPx(), lineY),
            strokeWidth = 2.5.dp.toPx(),
            cap = StrokeCap.Round,
        )
    }
}

@Composable
private fun QrScannerPreview(onDecoded: (String) -> Unit) {
    val colors = LocalAncillaColors.current
    if (LocalInspectionMode.current) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.bgSunken),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = "Camera Viewfinder Preview",
                style = MaterialTheme.typography.bodySmall,
                color = colors.fgMuted,
            )
        }
        return
    }

    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val executor = remember { Executors.newSingleThreadExecutor() }
    val reader = remember {
        MultiFormatReader().apply {
            setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE)))
        }
    }
    var delivered by remember { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            executor.shutdownNow()
        }
    }

    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            val previewView = PreviewView(ctx)
            val providerFuture = ProcessCameraProvider.getInstance(ctx)
            providerFuture.addListener(
                {
                    try {
                        val cameraProvider = providerFuture.get()
                        val preview = CameraPreview.Builder().build().also {
                            it.surfaceProvider = previewView.surfaceProvider
                        }
                        val analysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                            .also { imageAnalysis ->
                                imageAnalysis.setAnalyzer(executor) { imageProxy ->
                                    try {
                                        if (delivered) return@setAnalyzer
                                        val plane = imageProxy.planes.firstOrNull() ?: return@setAnalyzer
                                        val buf = plane.buffer
                                        val bytes = ByteArray(buf.remaining())
                                        buf.get(bytes)
                                        val dataWidth = plane.rowStride.coerceAtLeast(imageProxy.width)
                                        val source = PlanarYUVLuminanceSource(
                                            bytes,
                                            dataWidth,
                                            imageProxy.height,
                                            0,
                                            0,
                                            imageProxy.width,
                                            imageProxy.height,
                                            false,
                                        )
                                        val bitmap = BinaryBitmap(HybridBinarizer(source))
                                        val result = reader.decodeWithState(bitmap)
                                        if (!result.text.isNullOrBlank()) {
                                            delivered = true
                                            ContextCompat.getMainExecutor(context).execute {
                                                onDecoded(result.text)
                                            }
                                        }
                                    } catch (_: Throwable) {
                                    } finally {
                                        reader.reset()
                                        imageProxy.close()
                                    }
                                }
                            }
                        cameraProvider.unbindAll()
                        cameraProvider.bindToLifecycle(
                            lifecycleOwner,
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            preview,
                            analysis,
                        )
                    } catch (_: Throwable) {
                    }
                },
                ContextCompat.getMainExecutor(ctx),
            )
            previewView
        },
    )
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun PairingScreenDefaultPreview() {
    AncillaTheme(darkTheme = true) {
        PairingScreen(
            busy = false,
            errorMessage = null,
            onPairQrJson = { _, _ -> },
            onPairManual = { _, _, _, _ -> },
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun PairingScreenLightPreview() {
    AncillaTheme(darkTheme = false) {
        PairingScreen(
            busy = false,
            errorMessage = null,
            onPairQrJson = { _, _ -> },
            onPairManual = { _, _, _, _ -> },
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun PairingScreenScannerPreview() {
    AncillaTheme(darkTheme = true) {
        PairingScreen(
            busy = false,
            errorMessage = null,
            onPairQrJson = { _, _ -> },
            onPairManual = { _, _, _, _ -> },
            initialShowScannerPreview = true,
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@Composable
private fun PairingScreenPairCodeErrorPreview() {
    AncillaTheme(darkTheme = true) {
        PairingScreenContent(
            busy = false,
            errorMessage = "Could not reach desktop at 192.168.1.42:37701. Check LAN connectivity or Tailscale.",
            onPairQrJson = { _, _ -> },
            onPairManual = { _, _, _, _ -> },
            initialMode = PairingMode.PAIR_CODE,
        )
    }
}

@Preview(
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 780,
)
@PreviewFontScale
@Composable
private fun PairingScreenFontScalePreview() {
    AncillaTheme(darkTheme = true) {
        PairingScreen(
            busy = false,
            errorMessage = null,
            onPairQrJson = { _, _ -> },
            onPairManual = { _, _, _, _ -> },
        )
    }
}
