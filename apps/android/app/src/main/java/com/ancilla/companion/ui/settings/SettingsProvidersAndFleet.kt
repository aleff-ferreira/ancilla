package com.ancilla.companion.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.CompanionActiveDefaultProvider
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.FleetHardwareSummaryView
import com.ancilla.companion.core.model.FleetMachineView
import com.ancilla.companion.core.model.FleetModelDetailsView
import com.ancilla.companion.core.model.FleetModelServerView
import com.ancilla.companion.core.model.LocalRuntimeStatusView
import com.ancilla.companion.core.model.ResidentInstanceView
import com.ancilla.companion.ui.components.AncillaFormatters
import com.ancilla.companion.ui.components.RollingDigits
import com.ancilla.companion.ui.components.ancillaCardSurface
import com.ancilla.companion.ui.components.ancillaSunkenSurface
import com.ancilla.companion.ui.theme.AncillaExtendedColors
import com.ancilla.companion.ui.theme.AncillaRadii
import com.ancilla.companion.ui.theme.AncillaTextStyles
import com.ancilla.companion.ui.theme.LocalAncillaColors
import java.util.Locale
import kotlin.math.roundToLong

internal enum class SettingsBadgeTone {
    OK,
    WARN,
    NEUTRAL,
}

internal data class PartitionedProviders(
    val subscriptions: List<CompanionProviderSummary>,
    val directApi: List<CompanionProviderSummary>,
    val customAcp: List<CompanionProviderSummary> = emptyList(),
)

internal data class MachineServerClassification(
    val meshServer: FleetModelServerView?,
    val openServer: FleetModelServerView?,
    val authOnlyServer: FleetModelServerView?,
)

internal object SettingsStatusFormatters {
    const val ZERO_FRICTION_ASSURANCE =
        "Just sign in on Desktop — Ancilla sets up each vendor's official runtime automatically and never reads or copies OAuth tokens."

    fun providerBadgeLabel(provider: CompanionProviderSummary): String {
        if (!provider.installed) {
            return if (provider.autoProvision) "Ready to connect" else "Not installed"
        }
        return when (provider.authState.lowercase(Locale.US)) {
            "authenticated" -> provider.planTier
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?.let { "Signed in ($it)" }
                ?: "Signed in"
            "ready" -> "Ready"
            "unauthenticated", "missing-key" -> "Sign in required"
            else -> "Ready to connect"
        }
    }

    fun providerBadgeTone(provider: CompanionProviderSummary): SettingsBadgeTone {
        if (!provider.installed) return SettingsBadgeTone.NEUTRAL
        return when (provider.authState.lowercase(Locale.US)) {
            "authenticated", "ready" -> SettingsBadgeTone.OK
            "unauthenticated", "missing-key" -> SettingsBadgeTone.WARN
            else -> SettingsBadgeTone.NEUTRAL
        }
    }

    internal fun isDirectApiProvider(provider: CompanionProviderSummary): Boolean =
        provider.id.equals("api", ignoreCase = true)

    internal fun isCustomAcpProvider(provider: CompanionProviderSummary): Boolean =
        provider.id.equals("acp-custom", ignoreCase = true) ||
            provider.id.startsWith("acp:", ignoreCase = true)

    fun partitionProviders(providers: List<CompanionProviderSummary>): PartitionedProviders = PartitionedProviders(
        subscriptions = providers.filter { !isDirectApiProvider(it) && !isCustomAcpProvider(it) },
        directApi = providers.filter { isDirectApiProvider(it) },
        customAcp = providers.filter { isCustomAcpProvider(it) },
    )

    fun resolveProviderDescription(provider: CompanionProviderSummary): String {
        val summary = provider.subscriptionSummary
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.let { if (it.last() in charArrayOf('.', '!', '?')) it else "$it." }
        val detail = if (provider.installed) {
            val email = provider.accountEmail?.trim()?.takeIf { it.isNotEmpty() }
            val authSummary = provider.authSummary?.trim()?.takeIf { it.isNotEmpty() }
            when {
                email != null -> "Signed in as $email."
                authSummary != null -> if (authSummary.last() in charArrayOf('.', '!', '?')) authSummary else "$authSummary."
                provider.autoProvision -> "Managed automatically by Ancilla."
                else -> null
            }
        } else {
            val vendor = provider.vendorName.trim().ifEmpty {
                provider.displayName.trim().ifEmpty {
                    provider.id.trim().ifEmpty { "Desktop provider" }
                }
            }
            val authSummary = provider.authSummary?.trim()?.takeIf { it.isNotEmpty() }
            when {
                provider.autoProvision ->
                    "Sign in with $vendor on Desktop — Ancilla sets up everything automatically."
                authSummary != null ->
                    if (authSummary.last() in charArrayOf('.', '!', '?')) authSummary else "$authSummary."
                else -> "Install runtime on Desktop to connect."
            }
        }
        return listOfNotNull(summary, detail).joinToString(" ")
    }

    fun resolveActiveDefaultSummary(
        activeDefault: CompanionActiveDefaultProvider?,
        providers: List<CompanionProviderSummary> = emptyList(),
    ): String? {
        val active = activeDefault?.takeIf { it.providerId.isNotBlank() } ?: return null
        val matchedName = providers.firstOrNull { it.id.equals(active.providerId, ignoreCase = true) }
            ?.displayName
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: active.providerId
        val modelPart = active.modelId?.trim()?.takeIf { it.isNotEmpty() }?.let { " · $it" }.orEmpty()
        return "Default: $matchedName$modelPart"
    }

    fun fleetSubtitle(fleet: CompanionFleetSnapshot?, online: Boolean): String = when {
        fleet == null -> if (online) "Inspect machines, GPUs & local model servers" else "Offline — reconnect to inspect fleet"
        fleet.tailscaleConnected -> {
            val onlineCount = fleet.machines.count { it.online }
            val tailnetLabel = fleet.tailnet?.trim()?.takeIf { it.isNotEmpty() } ?: "Tailscale"
            "$tailnetLabel · $onlineCount/${fleet.machines.size} online"
        }
        fleet.tailscaleInstalled == true -> "Tailscale installed · not signed in"
        !fleet.error.isNullOrBlank() -> "Tailscale unavailable · local host ready"
        else -> "Local host & private LAN model mesh"
    }

    fun fleetNarrative(fleet: CompanionFleetSnapshot?): String = when {
        fleet?.tailscaleConnected == true -> {
            val account = fleet.accountLogin?.trim()?.takeIf { it.isNotEmpty() }
                ?: fleet.accountName?.trim()?.takeIf { it.isNotEmpty() }
            val tailnetSuffix = fleet.tailnet?.trim()?.takeIf { it.isNotEmpty() }?.let { " · $it" }.orEmpty()
            if (account != null) {
                "Signed in on Tailscale as $account$tailnetSuffix. Online machines running Ancilla share their GPU models automatically with no API key required."
            } else {
                "Tailscale is connected$tailnetSuffix. Online machines running Ancilla share their GPU models automatically with no API key required."
            }
        }
        fleet != null ->
            "Sign in to Tailscale on this device and your workstation to share GPU models automatically across all your machines."
        else ->
            "Online machines running Ancilla share their GPU models automatically with no API key required."
    }

    fun classifyMachineServers(machine: FleetMachineView): MachineServerClassification {
        val meshServer = machine.modelServers.firstOrNull { it.kind == "ancilla-mesh" && it.reachable }
        val openServer = meshServer ?: machine.modelServers.firstOrNull {
            it.reachable && (!it.requiresAuth || machine.isSelf)
        }
        val authOnlyServer = if (openServer == null) {
            machine.modelServers.firstOrNull { it.reachable && it.requiresAuth }
        } else {
            null
        }
        return MachineServerClassification(
            meshServer = meshServer,
            openServer = openServer,
            authOnlyServer = authOnlyServer,
        )
    }

    fun isAutoConnectedMesh(machine: FleetMachineView): Boolean {
        val classification = classifyMachineServers(machine)
        return classification.meshServer != null ||
            (machine.isSelf && classification.openServer != null && classification.openServer.models.isNotEmpty())
    }

    fun formatMemorySummary(hardware: FleetHardwareSummaryView?): String? {
        if (hardware == null || hardware.totalMemoryMiB <= 0) return null
        val totalMiB = hardware.totalMemoryMiB.toLong()
        val safeFreeMiB = hardware.freeMemoryMiB.toLong().coerceIn(0L, totalMiB)
        if (totalMiB < 1024L) {
            return "RAM $safeFreeMiB/$totalMiB MiB free"
        }
        val totalGiB = (totalMiB / 1024.0).roundToLong().coerceAtLeast(1L)
        val freeGiB = (safeFreeMiB / 1024.0).roundToLong().coerceIn(0L, totalGiB)
        return "RAM $freeGiB/$totalGiB GiB free"
    }
}

@Composable
internal fun SettingsSectionEyebrow(
    title: String,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(colors.brand),
        )
        Text(
            text = title.uppercase(Locale.US),
            style = AncillaTextStyles.microLabel,
            color = colors.fgMuted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun SettingsStatusPill(
    label: String,
    tone: SettingsBadgeTone,
    parentSurface: Color,
    colors: AncillaExtendedColors,
    modifier: Modifier = Modifier,
) {
    val (bg, textColor, borderColor) = when (tone) {
        SettingsBadgeTone.OK -> Triple(
            colors.okSoft.compositeOver(parentSurface),
            colors.okText,
            colors.ok.copy(alpha = 0.35f),
        )
        SettingsBadgeTone.WARN -> Triple(
            colors.warnSoft.compositeOver(parentSurface),
            colors.warnText,
            colors.warnLine,
        )
        SettingsBadgeTone.NEUTRAL -> Triple(
            if (parentSurface == colors.bgSunken) colors.bgRaised else colors.bgSunken,
            colors.fgMuted,
            colors.border,
        )
    }
    SettingsAccentPill(
        label = label,
        fillColor = bg,
        textColor = textColor,
        borderColor = borderColor,
        parentSurface = parentSurface,
        modifier = modifier,
    )
}

@Composable
internal fun SettingsAccentPill(
    label: String,
    fillColor: Color,
    textColor: Color,
    borderColor: Color,
    parentSurface: Color,
    modifier: Modifier = Modifier,
) {
    val resolvedFill = if (fillColor.alpha < 0.99f) fillColor.compositeOver(parentSurface) else fillColor
    Surface(
        color = resolvedFill,
        shape = RoundedCornerShape(AncillaRadii.chip),
        border = BorderStroke(1.dp, borderColor),
        modifier = modifier,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = textColor,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun DesktopProvidersCard(
    providers: CompanionProvidersResponse?,
    busy: Boolean,
    online: Boolean,
    onRefresh: () -> Unit,
) {
    val colors = LocalAncillaColors.current
    val haptics = LocalHapticFeedback.current
    var selectedProvider by remember { mutableStateOf<CompanionProviderSummary?>(null) }

    val allProviders = providers?.providers.orEmpty()
    val partitioned = remember(allProviders) { SettingsStatusFormatters.partitionProviders(allProviders) }
    val activeDefault = providers?.activeDefault
    val activeDefaultSummary = remember(activeDefault, allProviders) {
        SettingsStatusFormatters.resolveActiveDefaultSummary(activeDefault, allProviders)
    }

    Column(
        verticalArrangement = Arrangement.spacedBy(14.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        // Section A: AI Subscriptions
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
                SettingsSectionEyebrow(title = "AI Subscriptions", colors = colors)

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier
                            .weight(1f)
                            .padding(end = 8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.AutoAwesome,
                            contentDescription = null,
                            tint = colors.brandText,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = "Connected Subscriptions",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.fg,
                            )
                            Text(
                                text = activeDefaultSummary ?: if (online) {
                                    "Zero-friction OAuth subscriptions synced from Desktop"
                                } else {
                                    "Connect to Desktop to inspect configured providers"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = if (activeDefaultSummary != null) colors.brandText else colors.fgMuted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    IconButton(
                        onClick = onRefresh,
                        enabled = online && !busy,
                        modifier = Modifier
                            .size(48.dp)
                            .semantics {
                                contentDescription = "Refresh desktop providers"
                            },
                    ) {
                        if (busy) {
                            CircularProgressIndicator(
                                strokeWidth = 2.dp,
                                color = colors.cyberText,
                                modifier = Modifier.size(18.dp),
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Default.Refresh,
                                contentDescription = null,
                                tint = if (online) colors.fg else colors.fgSubtle,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }

                Surface(
                    color = colors.brandSoft.compositeOver(colors.bgRaised),
                    shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                    border = BorderStroke(1.dp, colors.brandLine),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Shield,
                            contentDescription = null,
                            tint = colors.brandText,
                            modifier = Modifier
                                .padding(top = 2.dp)
                                .size(15.dp),
                        )
                        Text(
                            text = SettingsStatusFormatters.ZERO_FRICTION_ASSURANCE,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fg,
                        )
                    }
                }

                if (providers == null || partitioned.subscriptions.isEmpty()) {
                    Text(
                        text = when {
                            providers != null && partitioned.directApi.isNotEmpty() ->
                                "No subscription CLIs detected yet — see Direct API & Local Models below."
                            providers != null && partitioned.customAcp.isNotEmpty() ->
                                "No subscription CLIs detected yet — see Custom ACP Agents below."
                            online -> "Tap refresh to inspect Desktop subscription readiness."
                            else -> "Offline — provider summary refreshes when connected."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                } else {
                    for (provider in partitioned.subscriptions) {
                        val isDefault = activeDefault?.providerId?.equals(provider.id, ignoreCase = true) == true
                        ProviderStatusRow(
                            provider = provider,
                            isDefault = isDefault,
                            activeDefaultModel = if (isDefault) activeDefault.modelId else null,
                            colors = colors,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                selectedProvider = provider
                            },
                        )
                    }
                }
            }
        }

        // Section B: Direct API & Local Models (visually separated)
        if (partitioned.directApi.isNotEmpty()) {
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
                    SettingsSectionEyebrow(title = "Direct API & Local Models", colors = colors)

                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "Direct API & Local Models",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.fg,
                        )
                        Text(
                            text = "BYOK keys, aggregators, and localhost / Tailnet model endpoints configured on Desktop.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                    }

                    for (provider in partitioned.directApi) {
                        val isDefault = activeDefault?.providerId?.equals(provider.id, ignoreCase = true) == true
                        ProviderStatusRow(
                            provider = provider,
                            isDefault = isDefault,
                            activeDefaultModel = if (isDefault) activeDefault.modelId else null,
                            colors = colors,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                selectedProvider = provider
                            },
                        )
                    }
                }
            }
        }

        // Section C: Custom ACP Agents (visually separated)
        if (partitioned.customAcp.isNotEmpty()) {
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
                    SettingsSectionEyebrow(title = "Custom ACP Agents", colors = colors)

                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "Custom ACP Agents",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.fg,
                        )
                        Text(
                            text = "Third-party or custom coding agents speaking JSON-RPC 2.0 ACP over stdio on Desktop.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                        )
                    }

                    for (provider in partitioned.customAcp) {
                        val isDefault = activeDefault?.providerId?.equals(provider.id, ignoreCase = true) == true
                        ProviderStatusRow(
                            provider = provider,
                            isDefault = isDefault,
                            activeDefaultModel = if (isDefault) activeDefault.modelId else null,
                            colors = colors,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                selectedProvider = provider
                            },
                        )
                    }
                }
            }
        }
    }

    val inspectingProvider = selectedProvider
    if (inspectingProvider != null) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { selectedProvider = null },
            sheetState = sheetState,
            containerColor = colors.bgRaised,
            contentColor = colors.fg,
            dragHandle = {
                Box(
                    modifier = Modifier
                        .padding(vertical = 10.dp)
                        .width(36.dp)
                        .height(4.dp)
                        .clip(RoundedCornerShape(50))
                        .background(colors.borderStrong),
                )
            },
        ) {
            ProviderDetailSheetContent(
                provider = inspectingProvider,
                activeDefault = activeDefault,
                onClose = { selectedProvider = null },
                colors = colors,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProviderStatusRow(
    provider: CompanionProviderSummary,
    isDefault: Boolean,
    activeDefaultModel: String?,
    colors: AncillaExtendedColors,
    onClick: () -> Unit,
) {
    val tone = SettingsStatusFormatters.providerBadgeTone(provider)
    val dotColor = when (tone) {
        SettingsBadgeTone.OK -> colors.okText
        SettingsBadgeTone.WARN -> colors.warnText
        SettingsBadgeTone.NEUTRAL -> colors.fgSubtle
    }
    val statusBadge = SettingsStatusFormatters.providerBadgeLabel(provider)
    val description = SettingsStatusFormatters.resolveProviderDescription(provider)
    val shape = RoundedCornerShape(AncillaRadii.phaseCapsule)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(shape)
            .background(colors.bgSunken)
            .border(
                width = 1.dp,
                color = if (isDefault) colors.brandLine else colors.border,
                shape = shape,
            )
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                        Text(
                            text = provider.displayName.trim().ifEmpty {
                                provider.id.trim().ifEmpty { "Desktop provider" }
                            },
                            style = MaterialTheme.typography.labelLarge,
                            color = colors.fg,
                        )
                    }
                    if (provider.vendorName.isNotBlank()) {
                        SettingsAccentPill(
                            label = provider.vendorName,
                            fillColor = colors.bgRaised,
                            textColor = colors.fgMuted,
                            borderColor = colors.border,
                            parentSurface = colors.bgSunken,
                        )
                    }
                    SettingsStatusPill(
                        label = statusBadge,
                        tone = tone,
                        parentSurface = colors.bgSunken,
                        colors = colors,
                    )
                    if (isDefault) {
                        SettingsAccentPill(
                            label = activeDefaultModel?.takeIf { it.isNotBlank() }?.let { "Default · $it" } ?: "Default",
                            fillColor = colors.brandSoft,
                            textColor = colors.brandText,
                            borderColor = colors.brandLine,
                            parentSurface = colors.bgSunken,
                        )
                    }
                    if (provider.accountCount > 0) {
                        val profileWord = if (provider.accountCount == 1) "profile" else "profiles"
                        SettingsAccentPill(
                            label = "${provider.accountCount} $profileWord",
                            fillColor = colors.cyberSoft,
                            textColor = colors.cyberText,
                            borderColor = colors.cyberLine,
                            parentSurface = colors.bgSunken,
                        )
                    }
                }

                if (description.isNotBlank()) {
                    Text(
                        text = description,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = "Inspect provider details",
                tint = colors.fgSubtle,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProviderDetailSheetContent(
    provider: CompanionProviderSummary,
    activeDefault: CompanionActiveDefaultProvider?,
    onClose: () -> Unit,
    colors: AncillaExtendedColors,
) {
    val isApi = SettingsStatusFormatters.isDirectApiProvider(provider)
    val isCustomAcp = SettingsStatusFormatters.isCustomAcpProvider(provider)
    val isDefault = activeDefault?.providerId?.equals(provider.id, ignoreCase = true) == true
    val badgeLabel = SettingsStatusFormatters.providerBadgeLabel(provider)
    val badgeTone = SettingsStatusFormatters.providerBadgeTone(provider)
    val description = SettingsStatusFormatters.resolveProviderDescription(provider)
    val runtimeStatus = when {
        provider.installed -> "Installed & ready on Desktop"
        provider.autoProvision -> "Auto-provisions official runtime on first Desktop sign-in"
        else -> "Not installed on Desktop"
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(horizontal = 18.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsSectionEyebrow(
            title = when {
                isApi -> "Direct API & Local Models"
                isCustomAcp -> "Custom ACP Agent"
                else -> "Connected Subscription"
            },
            colors = colors,
        )

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = provider.displayName.trim().ifEmpty {
                    provider.id.trim().ifEmpty { "Desktop provider" }
                },
                style = MaterialTheme.typography.titleLarge,
                color = colors.fg,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (provider.vendorName.isNotBlank()) {
                    SettingsAccentPill(
                        label = provider.vendorName,
                        fillColor = colors.bgSunken,
                        textColor = colors.fgMuted,
                        borderColor = colors.border,
                        parentSurface = colors.bgRaised,
                    )
                }
                SettingsStatusPill(
                    label = badgeLabel,
                    tone = badgeTone,
                    parentSurface = colors.bgRaised,
                    colors = colors,
                )
                if (isDefault) {
                    SettingsAccentPill(
                        label = "Active Default",
                        fillColor = colors.brandSoft,
                        textColor = colors.brandText,
                        borderColor = colors.brandLine,
                        parentSurface = colors.bgRaised,
                    )
                }
            }
        }

        if (description.isNotBlank()) {
            Text(
                text = description,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.fgMuted,
            )
        }

        Surface(
            color = colors.brandSoft.compositeOver(colors.bgRaised),
            shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
            border = BorderStroke(1.dp, colors.brandLine),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(
                text = when {
                    isApi ->
                        "Direct API keys and local endpoints remain stored locally on your Desktop host. Companion devices inspect readiness in read-only mode."
                    isCustomAcp ->
                        "Custom ACP agents speak JSON-RPC 2.0 over stdio on your Desktop host. Companion devices inspect readiness in read-only mode."
                    else -> SettingsStatusFormatters.ZERO_FRICTION_ASSURANCE
                },
                style = MaterialTheme.typography.bodySmall,
                color = colors.fg,
                modifier = Modifier.padding(12.dp),
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .ancillaSunkenSurface(
                    cornerRadius = AncillaRadii.phaseCapsule,
                    colors = colors,
                ),
        ) {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                DetailRowItem("Status", badgeLabel, colors)
                DetailRowItem("Runtime", runtimeStatus, colors)
                DetailRowItem(
                    "In-App Login",
                    if (provider.supportsInAppLogin) "Supported on Desktop" else "Desktop CLI / API configuration",
                    colors,
                )
                provider.planTier?.trim()?.takeIf { it.isNotEmpty() }?.let {
                    DetailRowItem("Plan Tier", it, colors)
                }
                provider.accountEmail?.trim()?.takeIf { it.isNotEmpty() }?.let {
                    DetailRowItem("Signed-In Account", it, colors)
                }
                DetailRowItem("Configured Profiles", "${provider.accountCount}", colors)
                provider.authSummary?.trim()?.takeIf { it.isNotEmpty() }?.let {
                    DetailRowItem("Auth Summary", it, colors)
                }
                if (isDefault) {
                    activeDefault.modelId?.trim()?.takeIf { it.isNotEmpty() }?.let { model ->
                        DetailRowItem("Default Model", model, colors)
                    }
                    activeDefault.accountLabel?.trim()?.takeIf { it.isNotEmpty() }?.let { acct ->
                        DetailRowItem("Default Account", acct, colors)
                    }
                }
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .ancillaSunkenSurface(
                    cornerRadius = AncillaRadii.phaseCapsule,
                    colors = colors,
                ),
        ) {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "Manage on Ancilla Desktop",
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.fg,
                )
                Text(
                    text = "To sign in, add subscription profiles, or change your default model, open Ancilla Desktop → Settings → Providers. Changes sync automatically over the companion stream.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgMuted,
                )
            }
        }

        OutlinedButton(
            onClick = onClose,
            border = BorderStroke(1.dp, colors.borderStrong),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
        ) {
            Text("Close", color = colors.fg)
        }

        Spacer(modifier = Modifier.height(6.dp))
    }
}

@Composable
private fun DetailRowItem(
    label: String,
    value: String,
    colors: AncillaExtendedColors,
) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            text = label.uppercase(Locale.US),
            style = AncillaTextStyles.microLabel,
            color = colors.fgSubtle,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            color = colors.fg,
        )
    }
}

private fun formatResidentVram(mib: Int): String =
    if (mib >= 1024) String.format(Locale.US, "%.1f GB", mib / 1024.0) else "${mib} MiB"

private fun formatCompactContext(tokens: Int): String =
    if (tokens >= 1024) "${tokens / 1024}K" else "$tokens"

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun TailnetFleetCard(
    fleet: CompanionFleetSnapshot?,
    busy: Boolean,
    online: Boolean,
    onRefresh: () -> Unit,
    localRuntime: LocalRuntimeStatusView? = null,
    localRuntimeBusy: Boolean = false,
    onLoadModel: ((String) -> Unit)? = null,
    onUnloadModel: ((String?) -> Unit)? = null,
) {
    val colors = LocalAncillaColors.current
    val haptics = LocalHapticFeedback.current
    var selectedMachine by remember { mutableStateOf<FleetMachineView?>(null) }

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
            SettingsSectionEyebrow(title = "Tailnet Fleet & Local Model Mesh", colors = colors)

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Dns,
                        contentDescription = null,
                        tint = colors.brandText,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "Connected Machines (Tailscale)",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.fg,
                        )
                        val sub = SettingsStatusFormatters.fleetSubtitle(fleet, online)
                        Text(
                            text = sub,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.fgMuted,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                IconButton(
                    onClick = onRefresh,
                    enabled = online && !busy,
                    modifier = Modifier
                        .size(48.dp)
                        .semantics {
                            contentDescription = "Refresh Tailnet fleet"
                        },
                ) {
                    if (busy) {
                        CircularProgressIndicator(
                            strokeWidth = 2.dp,
                            color = colors.cyberText,
                            modifier = Modifier.size(18.dp),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Default.Refresh,
                            contentDescription = null,
                            tint = if (online) colors.fg else colors.fgSubtle,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }

            if (fleet != null) {
                val updatedAt = fleet.effectiveUpdatedAt()
                val onlineCount = fleet.machines.count { it.online }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (fleet.tailscaleConnected && fleet.machines.isNotEmpty()) {
                        Surface(
                            color = colors.okSoft.compositeOver(colors.bgRaised),
                            shape = RoundedCornerShape(AncillaRadii.chip),
                            border = BorderStroke(1.dp, colors.ok.copy(alpha = 0.35f)),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                RollingDigits(
                                    value = "$onlineCount/${fleet.machines.size}",
                                    style = AncillaTextStyles.numericMono,
                                    color = colors.okText,
                                )
                                Text(
                                    text = "online",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.okText,
                                )
                            }
                        }
                    }
                    val maxQueue = maxOf(fleet.queueDepth, localRuntime?.queueDepth ?: 0)
                    if (maxQueue > 0) {
                        SettingsAccentPill(
                            label = "$maxQueue queued",
                            fillColor = colors.warnSoft,
                            textColor = colors.warnText,
                            borderColor = colors.warn.copy(alpha = 0.38f),
                            parentSurface = colors.bgRaised,
                        )
                    }
                    if (updatedAt > 0L) {
                        val rel = AncillaFormatters.formatRelativeTime(updatedAt)
                        if (rel.isNotBlank()) {
                            SettingsAccentPill(
                                label = "Updated $rel",
                                fillColor = colors.bgSunken,
                                textColor = colors.fgMuted,
                                borderColor = colors.border,
                                parentSurface = colors.bgRaised,
                            )
                        }
                    }
                }
            }

            Text(
                text = SettingsStatusFormatters.fleetNarrative(fleet),
                style = MaterialTheme.typography.bodySmall,
                color = colors.fgMuted,
            )

            if (localRuntime != null && (localRuntime.instances.isNotEmpty() || localRuntime.models.isNotEmpty())) {
                Surface(
                    color = colors.bgSunken,
                    shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                    border = BorderStroke(1.dp, colors.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "Host Local Runtime",
                                style = MaterialTheme.typography.labelLarge,
                                color = colors.fg,
                            )
                            if (localRuntime.instances.isNotEmpty() && onUnloadModel != null) {
                                OutlinedButton(
                                    onClick = { onUnloadModel(null) },
                                    enabled = online && !localRuntimeBusy,
                                    border = BorderStroke(1.dp, colors.borderStrong),
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                    modifier = Modifier.heightIn(min = 36.dp),
                                ) {
                                    Text("Unload all", style = MaterialTheme.typography.labelSmall, color = colors.fg)
                                }
                            }
                        }
                        if (localRuntime.instances.isNotEmpty()) {
                            for (inst in localRuntime.instances) {
                                val statusText = when {
                                    inst.status == "starting" -> "Loading..."
                                    inst.activeRequests > 0 -> "Busy (${inst.activeRequests} active)"
                                    inst.gpuIds.isNotEmpty() -> "Loaded · GPU ${inst.gpuIds.joinToString(",")}"
                                    else -> "Loaded · CPU"
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(
                                        modifier = Modifier
                                            .weight(1f)
                                            .padding(end = 8.dp),
                                        verticalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Text(
                                            text = inst.modelId,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = colors.fg,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = listOfNotNull(
                                                statusText,
                                                inst.estimatedVramMiB.takeIf { it > 0 }?.let { formatResidentVram(it) },
                                                inst.effectiveContext().takeIf { it > 0 }?.let { "${formatCompactContext(it)} eff ctx" },
                                            ).joinToString(" · "),
                                            style = AncillaTextStyles.numericMono,
                                            color = if (inst.status == "starting") colors.warnText else colors.okText,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (onUnloadModel != null) {
                                        OutlinedButton(
                                            onClick = { onUnloadModel(inst.modelId) },
                                            enabled = online && !localRuntimeBusy,
                                            border = BorderStroke(1.dp, colors.borderStrong),
                                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                            modifier = Modifier.heightIn(min = 36.dp),
                                        ) {
                                            Text("Unload", style = MaterialTheme.typography.labelSmall, color = colors.fg)
                                        }
                                    }
                                }
                            }
                        }
                        val coldModels = localRuntime.models.filter { model ->
                            localRuntime.instances.none {
                                it.modelId == model.id || it.canonicalId == model.canonicalId || model.id in it.aliases
                            }
                        }
                        if (coldModels.isNotEmpty() && onLoadModel != null) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                for (m in coldModels.take(6)) {
                                    OutlinedButton(
                                        onClick = { onLoadModel(m.id) },
                                        enabled = online && !localRuntimeBusy,
                                        border = BorderStroke(1.dp, colors.border),
                                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                        modifier = Modifier.heightIn(min = 36.dp),
                                    ) {
                                        Text(
                                            text = "Load ${m.displayName.ifBlank { m.id }}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = colors.brandText,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (fleet == null) {
                Text(
                    text = if (online) {
                        "Tap refresh to discover Tailscale peers, GPUs, and local model servers."
                    } else {
                        "Connect to desktop to inspect your machine fleet."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.fgSubtle,
                )
            } else {
                fleet.error?.takeIf { it.isNotBlank() }?.let { err ->
                    Surface(
                        color = colors.dangerSoft.compositeOver(colors.bgRaised),
                        shape = RoundedCornerShape(AncillaRadii.chip),
                        border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = err,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.dangerText,
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }

                val displayMachines = if (fleet.machines.isNotEmpty()) {
                    fleet.machines
                } else {
                    fleet.localHardware?.let { hw ->
                        listOf(
                            FleetMachineView(
                                id = fleet.selfMachineId ?: "self",
                                hostname = hw.hostname.ifBlank { "Desktop Host" },
                                os = hw.platform,
                                online = true,
                                isSelf = true,
                                hardware = hw,
                            ),
                        )
                    }.orEmpty()
                }

                if (displayMachines.isEmpty()) {
                    Text(
                        text = "No Tailnet machines discovered yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.fgMuted,
                    )
                } else {
                    for (machine in displayMachines.take(8)) {
                        val effectiveHardware = machine.hardware ?: fleet.localHardware.takeIf { machine.isSelf }
                        FleetMachineRow(
                            machine = machine,
                            effectiveHardware = effectiveHardware,
                            colors = colors,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                selectedMachine = machine.copy(hardware = effectiveHardware)
                            },
                        )
                    }
                }
            }
        }
    }

    val inspectingMachine = selectedMachine
    if (inspectingMachine != null) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { selectedMachine = null },
            sheetState = sheetState,
            containerColor = colors.bgRaised,
            contentColor = colors.fg,
            dragHandle = {
                Box(
                    modifier = Modifier
                        .padding(vertical = 10.dp)
                        .width(36.dp)
                        .height(4.dp)
                        .clip(RoundedCornerShape(50))
                        .background(colors.borderStrong),
                )
            },
        ) {
            FleetMachineDetailSheetContent(
                machine = inspectingMachine,
                onClose = { selectedMachine = null },
                colors = colors,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FleetMachineRow(
    machine: FleetMachineView,
    effectiveHardware: FleetHardwareSummaryView?,
    colors: AncillaExtendedColors,
    onClick: () -> Unit,
) {
    val dotColor = if (machine.online) colors.okText else colors.fgSubtle
    val classification = remember(machine) { SettingsStatusFormatters.classifyMachineServers(machine) }
    val autoConnected = remember(machine) { SettingsStatusFormatters.isAutoConnectedMesh(machine) }
    val shape = RoundedCornerShape(AncillaRadii.phaseCapsule)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(shape)
            .background(colors.bgSunken)
            .border(1.dp, colors.border, shape)
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                FlowRow(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                        Text(
                            text = machine.hostname.ifBlank { machine.id },
                            style = MaterialTheme.typography.labelLarge,
                            color = colors.fg,
                        )
                    }
                    SettingsStatusPill(
                        label = if (machine.online) "Online" else "Offline",
                        tone = if (machine.online) SettingsBadgeTone.OK else SettingsBadgeTone.NEUTRAL,
                        parentSurface = colors.bgSunken,
                        colors = colors,
                    )
                    if (machine.isSelf) {
                        SettingsAccentPill(
                            label = "This machine",
                            fillColor = colors.bgRaised,
                            textColor = colors.fgMuted,
                            borderColor = colors.border,
                            parentSurface = colors.bgSunken,
                        )
                    }
                    if (autoConnected) {
                        SettingsAccentPill(
                            label = "Auto-connected · No key needed",
                            fillColor = colors.okSoft,
                            textColor = colors.okText,
                            borderColor = colors.ok.copy(alpha = 0.35f),
                            parentSurface = colors.bgSunken,
                        )
                    }
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = "Inspect machine details",
                    tint = colors.fgSubtle,
                    modifier = Modifier.size(18.dp),
                )
            }

            val metaParts = buildList {
                machine.os.trim().takeIf { it.isNotEmpty() }?.let { add(it) }
                machine.tailscaleIp?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
                SettingsStatusFormatters.formatMemorySummary(effectiveHardware)?.let { add(it) }
            }
            if (metaParts.isNotEmpty()) {
                Text(
                    text = metaParts.joinToString(" · "),
                    style = AncillaTextStyles.numericMono,
                    color = colors.fgMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // GPU telemetry chips
            val gpus = effectiveHardware?.gpus.orEmpty()
            if (gpus.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    for (gpu in gpus.take(4)) {
                        val vramGbUsed = gpu.memoryUsedMiB / 1024.0
                        val vramGbTotal = gpu.memoryTotalMiB / 1024.0
                        Surface(
                            color = colors.bgRaised,
                            shape = RoundedCornerShape(AncillaRadii.chip),
                            border = BorderStroke(1.dp, colors.border),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Memory,
                                    contentDescription = null,
                                    tint = colors.brandText,
                                    modifier = Modifier.size(12.dp),
                                )
                                Text(
                                    text = String.format(
                                        Locale.US,
                                        "%s · %.1f/%.0f GiB · %d%% · %d°C",
                                        gpu.name.removePrefix("NVIDIA GeForce "),
                                        vramGbUsed,
                                        vramGbTotal,
                                        gpu.utilizationPct,
                                        gpu.temperatureC,
                                    ),
                                    style = AncillaTextStyles.numericMono,
                                    color = colors.fg,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                            }
                        }
                    }
                }
            }

            val residentInstances = remember(machine) {
                (machine.residentInstances + machine.modelServers.flatMap { it.residentInstances })
                    .distinctBy { "${it.modelId}:${it.gpuIds.joinToString(",")}" }
            }
            val machineQueueDepth = maxOf(
                machine.queueDepth,
                machine.modelServers.maxOfOrNull { it.queueDepth } ?: 0,
            )

            // Resident GPU models & active VRAM allocations
            if (residentInstances.isNotEmpty() || machineQueueDepth > 0) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    for (inst in residentInstances.take(6)) {
                        val stateTag = when {
                            inst.status == "starting" || inst.status == "unloading" -> "Loading"
                            inst.activeRequests > 0 -> "Busy (${inst.activeRequests})"
                            else -> "Loaded"
                        }
                        val gpuTag = if (inst.gpuIds.isNotEmpty()) "GPU ${inst.gpuIds.joinToString(",")}" else "CPU"
                        val vramTag = inst.estimatedVramMiB.takeIf { it > 0 }?.let { " · ${formatResidentVram(it)}" }.orEmpty()
                        val ctxTag = inst.effectiveContext().takeIf { it > 0 }?.let { " · ${formatCompactContext(it)}" }.orEmpty()
                        SettingsAccentPill(
                            label = "$stateTag: ${inst.modelId} · $gpuTag$vramTag$ctxTag",
                            fillColor = if (inst.status == "starting") colors.warnSoft else colors.okSoft,
                            textColor = if (inst.status == "starting") colors.warnText else colors.okText,
                            borderColor = (if (inst.status == "starting") colors.warn else colors.ok).copy(alpha = 0.35f),
                            parentSurface = colors.bgSunken,
                        )
                    }
                    if (machineQueueDepth > 0) {
                        SettingsAccentPill(
                            label = "$machineQueueDepth queued",
                            fillColor = colors.warnSoft,
                            textColor = colors.warnText,
                            borderColor = colors.warn.copy(alpha = 0.35f),
                            parentSurface = colors.bgSunken,
                        )
                    }
                }
            }

            // Reachable model servers & wrapped model chips
            val reachableServers = machine.modelServers.filter { it.reachable }
            if (reachableServers.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    for (srv in reachableServers.take(4)) {
                        val models = srv.models.ifEmpty {
                            listOfNotNull(srv.activeModel?.takeIf { it.isNotBlank() })
                        }
                        if (models.isNotEmpty()) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                SettingsAccentPill(
                                    label = srv.label.ifBlank { srv.kind.ifBlank { "local" } },
                                    fillColor = colors.brandSoft,
                                    textColor = colors.brandText,
                                    borderColor = colors.brandLine,
                                    parentSurface = colors.bgSunken,
                                )
                                for (modelId in models.take(8)) {
                                    val modelResident = residentInstances.firstOrNull {
                                        it.modelId == modelId || it.canonicalId == modelId || modelId in it.aliases
                                    }
                                    FleetModelChip(
                                        modelId = modelId,
                                        details = srv.modelDetails[modelId],
                                        isActive = srv.activeModel == modelId || modelResident != null,
                                        residentInstance = modelResident,
                                        parentSurface = colors.bgSunken,
                                        colors = colors,
                                    )
                                }
                                if (models.size > 8) {
                                    SettingsAccentPill(
                                        label = "+${models.size - 8} more",
                                        fillColor = colors.bgRaised,
                                        textColor = colors.fgMuted,
                                        borderColor = colors.border,
                                        parentSurface = colors.bgSunken,
                                    )
                                }
                            }
                        } else {
                            SettingsAccentPill(
                                label = "${srv.kind.ifBlank { "local" }}: ${srv.label.ifBlank { "reachable" }}",
                                fillColor = colors.okSoft,
                                textColor = colors.okText,
                                borderColor = colors.ok.copy(alpha = 0.35f),
                                parentSurface = colors.bgSunken,
                            )
                        }
                    }
                }
            }

            if (classification.openServer == null && classification.authOnlyServer != null) {
                Text(
                    text = "Ancilla mesh not detected yet — update Ancilla on this machine or tap refresh to retry.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.warnText,
                )
            }
        }
    }
}

@Composable
private fun FleetModelChip(
    modelId: String,
    details: FleetModelDetailsView?,
    isActive: Boolean,
    residentInstance: ResidentInstanceView? = null,
    parentSurface: Color,
    colors: AncillaExtendedColors,
) {
    val label = details?.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: modelId
    val isLoaded = isActive || details?.resident == true || details?.residentGpus?.isNotEmpty() == true || residentInstance != null
    val isBusy = (residentInstance?.activeRequests ?: details?.activeRequests ?: 0) > 0
    val isStarting = residentInstance?.status == "starting"
    val fill = when {
        isStarting -> colors.warnSoft.compositeOver(parentSurface)
        isLoaded -> colors.okSoft.compositeOver(parentSurface)
        else -> colors.bgRaised
    }
    val border = when {
        isStarting -> colors.warn.copy(alpha = 0.38f)
        isLoaded -> colors.ok.copy(alpha = 0.38f)
        else -> colors.border
    }
    val textColor = when {
        isStarting -> colors.warnText
        isLoaded -> colors.okText
        else -> colors.fg
    }

    Surface(
        color = fill,
        shape = RoundedCornerShape(AncillaRadii.chip),
        border = BorderStroke(1.dp, border),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = label,
                style = AncillaTextStyles.numericMono,
                color = textColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            val vramMiB = residentInstance?.estimatedVramMiB?.takeIf { it > 0 } ?: details?.estimatedVramMiB?.takeIf { it > 0 }
            if (isLoaded && vramMiB != null) {
                Text(
                    text = formatResidentVram(vramMiB),
                    style = AncillaTextStyles.microLabel,
                    color = textColor,
                    maxLines = 1,
                )
            } else if (isBusy) {
                Text(
                    text = "Busy",
                    style = AncillaTextStyles.microLabel,
                    color = colors.warnText,
                    maxLines = 1,
                )
            }
            if (details?.hasVision == true) {
                Surface(
                    color = colors.ionSoft.compositeOver(fill),
                    shape = RoundedCornerShape(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Visibility,
                        contentDescription = "Vision model",
                        tint = colors.ionText,
                        modifier = Modifier
                            .padding(2.dp)
                            .size(12.dp),
                    )
                }
            }
            val slots = details?.parallelSlots
            if (slots != null && slots > 1) {
                Surface(
                    color = colors.cyberSoft.compositeOver(fill),
                    shape = RoundedCornerShape(4.dp),
                ) {
                    Text(
                        text = "${slots}x",
                        style = AncillaTextStyles.microLabel,
                        color = colors.cyberText,
                        modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.dp),
                    )
                }
            }
            if (details?.supportsTools == true) {
                Surface(
                    color = colors.brandSoft.compositeOver(fill),
                    shape = RoundedCornerShape(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.Build,
                        contentDescription = "Supports tools",
                        tint = colors.brandText,
                        modifier = Modifier
                            .padding(2.dp)
                            .size(11.dp),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun FleetMachineDetailSheetContent(
    machine: FleetMachineView,
    onClose: () -> Unit,
    colors: AncillaExtendedColors,
) {
    val autoConnected = remember(machine) { SettingsStatusFormatters.isAutoConnectedMesh(machine) }
    val hw = machine.hardware

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(horizontal = 18.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsSectionEyebrow(title = "Tailnet Machine Telemetry", colors = colors)

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Hub,
                    contentDescription = null,
                    tint = colors.brandText,
                    modifier = Modifier.size(20.dp),
                )
                Text(
                    text = machine.hostname.ifBlank { machine.id },
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.fg,
                )
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                SettingsStatusPill(
                    label = if (machine.online) "Online" else "Offline",
                    tone = if (machine.online) SettingsBadgeTone.OK else SettingsBadgeTone.NEUTRAL,
                    parentSurface = colors.bgRaised,
                    colors = colors,
                )
                if (machine.isSelf) {
                    SettingsAccentPill(
                        label = "This machine",
                        fillColor = colors.bgSunken,
                        textColor = colors.fgMuted,
                        borderColor = colors.border,
                        parentSurface = colors.bgRaised,
                    )
                }
                if (autoConnected) {
                    SettingsAccentPill(
                        label = "Auto-connected · No key needed",
                        fillColor = colors.okSoft,
                        textColor = colors.okText,
                        borderColor = colors.ok.copy(alpha = 0.35f),
                        parentSurface = colors.bgRaised,
                    )
                }
            }
        }

        Surface(
            color = colors.bgSunken,
            shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
            border = BorderStroke(1.dp, colors.border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val osLabel = listOfNotNull(
                    machine.os.takeIf { it.isNotBlank() },
                    hw?.arch?.takeIf { it.isNotBlank() },
                ).joinToString(" · ").ifBlank { "Unknown" }
                DetailRowItem("Operating System", osLabel, colors)
                machine.tailscaleIp?.takeIf { it.isNotBlank() }?.let {
                    DetailRowItem("Tailscale IP", it, colors)
                }
                machine.dnsName?.takeIf { it.isNotBlank() }?.let {
                    DetailRowItem("DNS Name", it, colors)
                }
                if (hw != null && hw.cpuCount > 0) {
                    DetailRowItem("CPU Cores", "${hw.cpuCount}", colors)
                }
                SettingsStatusFormatters.formatMemorySummary(hw)?.let {
                    DetailRowItem("System Memory", it, colors)
                }
                machine.ancillaUrl?.takeIf { it.isNotBlank() }?.let {
                    DetailRowItem("Ancilla Mesh URL", it, colors)
                }
            }
        }

        val gpus = hw?.gpus.orEmpty()
        if (gpus.isNotEmpty()) {
            Text(
                text = "GPUs & VRAM",
                style = MaterialTheme.typography.labelLarge,
                color = colors.fg,
            )
            for (gpu in gpus) {
                Surface(
                    color = colors.bgSunken,
                    shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                    border = BorderStroke(1.dp, colors.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = gpu.name,
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.fg,
                        )
                        val vramUsed = gpu.memoryUsedMiB / 1024.0
                        val vramTotal = gpu.memoryTotalMiB / 1024.0
                        val power = gpu.powerDrawW?.let { String.format(Locale.US, " · %.0fW", it) }.orEmpty()
                        Text(
                            text = String.format(
                                Locale.US,
                                "VRAM %.1f / %.1f GiB · Util %d%% · %d°C%s",
                                vramUsed,
                                vramTotal,
                                gpu.utilizationPct,
                                gpu.temperatureC,
                                power,
                            ),
                            style = AncillaTextStyles.numericMono,
                            color = colors.cyberText,
                        )
                    }
                }
            }
        }

        val sheetResidents = remember(machine) {
            (machine.residentInstances + machine.modelServers.flatMap { it.residentInstances })
                .distinctBy { "${it.modelId}:${it.gpuIds.joinToString(",")}" }
        }
        if (sheetResidents.isNotEmpty()) {
            Text(
                text = "Resident GPU Instances",
                style = MaterialTheme.typography.labelLarge,
                color = colors.fg,
            )
            for (inst in sheetResidents) {
                Surface(
                    color = colors.bgSunken,
                    shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                    border = BorderStroke(1.dp, colors.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = inst.modelId,
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.fg,
                        )
                        val gpuLabel = if (inst.gpuIds.isNotEmpty()) "GPU ${inst.gpuIds.joinToString(",")}" else "CPU"
                        val vramLabel = inst.estimatedVramMiB.takeIf { it > 0 }?.let { formatResidentVram(it) }
                        val effCtxLabel = inst.effectiveContext().takeIf { it > 0 }?.let {
                            if (inst.fitAdjusted && inst.requestedContextLength != null && inst.requestedContextLength != it) {
                                "${formatCompactContext(it)} eff ctx (fit from ${formatCompactContext(inst.requestedContextLength)})"
                            } else {
                                "${formatCompactContext(it)} eff ctx"
                            }
                        }
                        val statusLabel = when {
                            inst.status == "starting" -> "Loading..."
                            inst.activeRequests > 0 -> "Busy (${inst.activeRequests} active)"
                            else -> "Loaded"
                        }
                        Text(
                            text = listOfNotNull(statusLabel, gpuLabel, vramLabel, effCtxLabel, inst.backend).joinToString(" · "),
                            style = AncillaTextStyles.numericMono,
                            color = if (inst.status == "starting") colors.warnText else colors.okText,
                        )
                    }
                }
            }
        }

        if (machine.modelServers.isNotEmpty()) {
            Text(
                text = "Model Servers",
                style = MaterialTheme.typography.labelLarge,
                color = colors.fg,
            )
            for (srv in machine.modelServers) {
                Surface(
                    color = colors.bgSunken,
                    shape = RoundedCornerShape(AncillaRadii.phaseCapsule),
                    border = BorderStroke(1.dp, colors.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = srv.label.ifBlank { srv.kind.ifBlank { srv.id } },
                                style = MaterialTheme.typography.titleSmall,
                                color = colors.fg,
                            )
                            SettingsStatusPill(
                                label = if (srv.reachable) "Reachable" else "Unreachable",
                                tone = if (srv.reachable) SettingsBadgeTone.OK else SettingsBadgeTone.NEUTRAL,
                                parentSurface = colors.bgSunken,
                                colors = colors,
                            )
                            if (srv.requiresAuth) {
                                SettingsStatusPill(
                                    label = "Auth Required",
                                    tone = SettingsBadgeTone.WARN,
                                    parentSurface = colors.bgSunken,
                                    colors = colors,
                                )
                            }
                        }
                        if (srv.baseUrl.isNotBlank()) {
                            Text(
                                text = srv.baseUrl,
                                style = AncillaTextStyles.captionMono,
                                color = colors.fgMuted,
                            )
                        }
                        val models = srv.models.ifEmpty {
                            listOfNotNull(srv.activeModel?.takeIf { it.isNotBlank() })
                        }
                        if (models.isNotEmpty()) {
                            HorizontalDivider(color = colors.border)
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                for (modelId in models) {
                                    val modelResident = sheetResidents.firstOrNull {
                                        it.modelId == modelId || it.canonicalId == modelId || modelId in it.aliases
                                    }
                                    FleetModelChip(
                                        modelId = modelId,
                                        details = srv.modelDetails[modelId],
                                        isActive = srv.activeModel == modelId || modelResident != null,
                                        residentInstance = modelResident,
                                        parentSurface = colors.bgSunken,
                                        colors = colors,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        OutlinedButton(
            onClick = onClose,
            border = BorderStroke(1.dp, colors.borderStrong),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
        ) {
            Text("Close", color = colors.fg)
        }

        Spacer(modifier = Modifier.height(6.dp))
    }
}
