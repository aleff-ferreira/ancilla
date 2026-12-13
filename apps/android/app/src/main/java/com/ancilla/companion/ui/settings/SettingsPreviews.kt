package com.ancilla.companion.ui.settings

import android.content.res.Configuration
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewFontScale
import androidx.compose.ui.unit.dp
import com.ancilla.companion.core.model.CompanionActiveDefaultProvider
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.FleetGpuInfoView
import com.ancilla.companion.core.model.FleetHardwareSummaryView
import com.ancilla.companion.core.model.FleetMachineView
import com.ancilla.companion.core.model.FleetModelDetailsView
import com.ancilla.companion.core.model.FleetModelServerView
import com.ancilla.companion.ui.components.ancillaCanvasGlow
import com.ancilla.companion.ui.preview.PreviewFixtures
import com.ancilla.companion.ui.theme.AncillaTheme
import com.ancilla.companion.ui.theme.LocalAncillaColors

internal object SettingsPreviewFixtures {
    val unauthAndMultiStateProviders = CompanionProvidersResponse(
        version = "0.48.3",
        activeDefault = CompanionActiveDefaultProvider(
            providerId = "gemini",
            accountLabel = "user@example.com",
            modelId = "gemini-2.5-pro",
        ),
        providers = listOf(
            CompanionProviderSummary(
                id = "gemini",
                displayName = "Gemini CLI",
                vendorName = "Google",
                subscriptionSummary = "Google AI Pro / Ultra",
                installed = true,
                autoProvision = true,
                supportsInAppLogin = true,
                authState = "authenticated",
                accountEmail = "user@example.com",
                planTier = "Google AI Ultra",
                accountCount = 2,
            ),
            CompanionProviderSummary(
                id = "claude",
                displayName = "Claude Code",
                vendorName = "Anthropic",
                subscriptionSummary = "Claude Pro / Max",
                installed = false,
                autoProvision = true,
                supportsInAppLogin = true,
                authState = "unauthenticated",
                accountCount = 0,
            ),
            CompanionProviderSummary(
                id = "codex",
                displayName = "Codex CLI",
                vendorName = "OpenAI",
                subscriptionSummary = "ChatGPT Plus / Pro",
                installed = true,
                autoProvision = true,
                supportsInAppLogin = true,
                authState = "unauthenticated",
                authSummary = "OAuth session expired on Desktop",
                accountCount = 1,
            ),
            CompanionProviderSummary(
                id = "opencode",
                displayName = "OpenCode",
                vendorName = "OpenCode",
                subscriptionSummary = "OpenCode CLI runtime",
                installed = false,
                autoProvision = false,
                supportsInAppLogin = false,
                authState = "unauthenticated",
                accountCount = 0,
            ),
            CompanionProviderSummary(
                id = "api",
                displayName = "Direct API & Local Models",
                vendorName = "OpenAI-compatible / Local",
                subscriptionSummary = "BYOK API keys & local inference",
                installed = true,
                autoProvision = false,
                supportsInAppLogin = false,
                authState = "missing-key",
                authSummary = "1 endpoint missing API key · 2 local endpoints ready",
                accountCount = 3,
            ),
            CompanionProviderSummary(
                id = "acp:goose",
                displayName = "Goose ACP",
                vendorName = "ACP stdio",
                subscriptionSummary = "Custom Agent Client Protocol runtime",
                installed = true,
                autoProvision = false,
                supportsInAppLogin = false,
                authState = "ready",
                authSummary = "goose acp --stdio",
                accountCount = 1,
            ),
        ),
    )

    val multiMachineFleet = CompanionFleetSnapshot(
        ok = true,
        tailscaleInstalled = true,
        tailscaleConnected = true,
        accountLogin = "calderon@ancilla.ai",
        tailnet = "ancilla.ts.net",
        selfMachineId = "node-workstation",
        updatedAt = 1_764_200_000_000L,
        machines = listOf(
            FleetMachineView(
                id = "node-workstation",
                hostname = "workstation-rtx",
                dnsName = "workstation-rtx.ancilla.ts.net",
                tailscaleIp = "100.64.0.10",
                os = "linux",
                online = true,
                isSelf = true,
                ancillaUrl = "https://workstation-rtx.ancilla.ts.net:37701",
                hardware = FleetHardwareSummaryView(
                    hostname = "workstation-rtx",
                    platform = "linux",
                    arch = "x64",
                    cpuCount = 32,
                    totalMemoryMiB = 131_072,
                    freeMemoryMiB = 82_000,
                    gpus = listOf(
                        FleetGpuInfoView(
                            index = 0,
                            name = "NVIDIA GeForce RTX 4090",
                            memoryUsedMiB = 16_384,
                            memoryTotalMiB = 24_576,
                            utilizationPct = 42,
                            temperatureC = 58,
                            powerDrawW = 245.0,
                        ),
                    ),
                ),
                modelServers = listOf(
                    FleetModelServerView(
                        id = "mesh-local",
                        kind = "ancilla-mesh",
                        label = "Ancilla Mesh",
                        baseUrl = "http://100.64.0.10:37701/mesh",
                        reachable = true,
                        models = listOf("medgemma-27b-it", "qwen3-32b"),
                        activeModel = "medgemma-27b-it",
                        modelDetails = mapOf(
                            "medgemma-27b-it" to FleetModelDetailsView(
                                displayName = "MedGemma 27B",
                                hasVision = true,
                                parallelSlots = 4,
                                supportsTools = true,
                            ),
                            "qwen3-32b" to FleetModelDetailsView(
                                displayName = "Qwen3 32B",
                                parallelSlots = 2,
                                supportsTools = true,
                            ),
                        ),
                    ),
                ),
            ),
            FleetMachineView(
                id = "node-studio-mac",
                hostname = "mac-studio-ultra",
                tailscaleIp = "100.64.0.22",
                os = "darwin",
                online = true,
                isSelf = false,
                hardware = FleetHardwareSummaryView(
                    hostname = "mac-studio-ultra",
                    platform = "darwin",
                    arch = "arm64",
                    cpuCount = 24,
                    totalMemoryMiB = 196_608,
                    freeMemoryMiB = 128_000,
                    gpus = listOf(
                        FleetGpuInfoView(
                            index = 0,
                            name = "Apple M2 Ultra GPU",
                            memoryUsedMiB = 49_152,
                            memoryTotalMiB = 147_456,
                            utilizationPct = 28,
                            temperatureC = 49,
                        ),
                    ),
                ),
                modelServers = listOf(
                    FleetModelServerView(
                        id = "mesh-mac",
                        kind = "ancilla-mesh",
                        label = "Ancilla Mesh",
                        baseUrl = "http://100.64.0.22:37701/mesh",
                        reachable = true,
                        models = listOf("deepseek-r1-70b", "qwen2.5-vl-32b"),
                        activeModel = "qwen2.5-vl-32b",
                        modelDetails = mapOf(
                            "qwen2.5-vl-32b" to FleetModelDetailsView(
                                displayName = "Qwen2.5 VL 32B",
                                hasVision = true,
                                parallelSlots = 2,
                                supportsTools = true,
                            ),
                        ),
                    ),
                ),
            ),
            FleetMachineView(
                id = "node-garage-rig",
                hostname = "garage-dual-3090",
                tailscaleIp = "100.64.0.31",
                os = "linux",
                online = false,
                isSelf = false,
                hardware = FleetHardwareSummaryView(
                    hostname = "garage-dual-3090",
                    platform = "linux",
                    arch = "x64",
                    cpuCount = 16,
                    totalMemoryMiB = 65_536,
                    freeMemoryMiB = 54_000,
                    gpus = listOf(
                        FleetGpuInfoView(
                            index = 0,
                            name = "NVIDIA GeForce RTX 3090",
                            memoryUsedMiB = 0,
                            memoryTotalMiB = 24_576,
                            utilizationPct = 0,
                            temperatureC = 31,
                        ),
                    ),
                ),
            ),
        ),
    )

    val readyMultiState = PreviewFixtures.settingsReadyState.copy(
        providers = unauthAndMultiStateProviders,
        fleet = multiMachineFleet,
    )
}

@Preview(
    name = "Settings Ready - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 900,
)
@Composable
private fun SettingsScreenReadyDarkPreview() {
    AncillaTheme(darkTheme = true) {
        SettingsScreen(
            state = PreviewFixtures.settingsReadyState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@Preview(
    name = "Settings Ready - Light (360dp)",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 900,
)
@Composable
private fun SettingsScreenReadyLightPreview() {
    AncillaTheme(darkTheme = false) {
        SettingsScreen(
            state = PreviewFixtures.settingsReadyState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@Preview(
    name = "Settings Phone - Dark (412dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 412,
    heightDp = 900,
)
@Composable
private fun SettingsScreenPhoneDarkPreview() {
    AncillaTheme(darkTheme = true) {
        SettingsScreen(
            state = SettingsPreviewFixtures.readyMultiState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@Preview(
    name = "Settings Downloading - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 900,
)
@Composable
private fun SettingsScreenDownloadingDarkPreview() {
    AncillaTheme(darkTheme = true) {
        SettingsScreen(
            state = PreviewFixtures.settingsDownloadingState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@PreviewFontScale
@Preview(
    name = "Settings Font Scale - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 900,
)
@Composable
private fun SettingsScreenFontScalePreview() {
    AncillaTheme(darkTheme = true) {
        SettingsScreen(
            state = SettingsPreviewFixtures.readyMultiState,
            onReconnectSync = {},
            onPreviewContext = {},
            onClearPreview = {},
            onDownloadRecommendedModels = {},
            onDownloadModel = {},
            onCancelDownload = {},
            onDeleteModel = {},
            onSelectLlm = {},
            onSelectAsr = {},
            onUnpair = {},
        )
    }
}

@Preview(
    name = "Providers & Fleet Multi-State - Dark (360dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 360,
    heightDp = 1960,
)
@Composable
private fun SettingsProvidersAndFleetUnauthDarkPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        Column(
            modifier = Modifier
                .fillMaxSize()
                .ancillaCanvasGlow(isDark = true, colors = colors)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            DesktopProvidersCard(
                providers = SettingsPreviewFixtures.unauthAndMultiStateProviders,
                busy = false,
                online = true,
                onRefresh = {},
            )
            TailnetFleetCard(
                fleet = SettingsPreviewFixtures.multiMachineFleet,
                busy = false,
                online = true,
                onRefresh = {},
            )
        }
    }
}

@Preview(
    name = "Providers & Fleet Multi-State - Light (360dp)",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 360,
    heightDp = 1960,
)
@Composable
private fun SettingsProvidersAndFleetUnauthLightPreview() {
    AncillaTheme(darkTheme = false) {
        val colors = LocalAncillaColors.current
        Column(
            modifier = Modifier
                .fillMaxSize()
                .ancillaCanvasGlow(isDark = false, colors = colors)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            DesktopProvidersCard(
                providers = SettingsPreviewFixtures.unauthAndMultiStateProviders,
                busy = false,
                online = true,
                onRefresh = {},
            )
            TailnetFleetCard(
                fleet = SettingsPreviewFixtures.multiMachineFleet,
                busy = false,
                online = true,
                onRefresh = {},
            )
        }
    }
}

@Preview(
    name = "Provider Detail Sheet - Dark (412dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 412,
    heightDp = 760,
)
@Composable
private fun SettingsProviderDetailSheetDarkPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.56f)),
        ) {
            Surface(
                color = colors.bgRaised,
                shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .border(1.dp, colors.borderStrong, RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .padding(top = 12.dp),
            ) {
                ProviderDetailSheetContent(
                    provider = SettingsPreviewFixtures.unauthAndMultiStateProviders.providers[1],
                    activeDefault = SettingsPreviewFixtures.unauthAndMultiStateProviders.activeDefault,
                    onClose = {},
                    colors = colors,
                )
            }
        }
    }
}

@Preview(
    name = "Provider Detail Sheet - Light (412dp)",
    showBackground = true,
    backgroundColor = 0xFFF8FBFA,
    uiMode = Configuration.UI_MODE_NIGHT_NO,
    widthDp = 412,
    heightDp = 760,
)
@Composable
private fun SettingsProviderDetailSheetLightPreview() {
    AncillaTheme(darkTheme = false) {
        val colors = LocalAncillaColors.current
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.35f)),
        ) {
            Surface(
                color = colors.bgRaised,
                shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .border(1.dp, colors.borderStrong, RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .padding(top = 12.dp),
            ) {
                ProviderDetailSheetContent(
                    provider = SettingsPreviewFixtures.unauthAndMultiStateProviders.providers.first(),
                    activeDefault = SettingsPreviewFixtures.unauthAndMultiStateProviders.activeDefault,
                    onClose = {},
                    colors = colors,
                )
            }
        }
    }
}

@Preview(
    name = "Machine Detail Sheet - Dark (412dp)",
    showBackground = true,
    backgroundColor = 0xFF040908,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
    widthDp = 412,
    heightDp = 780,
)
@Composable
private fun SettingsMachineDetailSheetDarkPreview() {
    AncillaTheme(darkTheme = true) {
        val colors = LocalAncillaColors.current
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.56f)),
        ) {
            Surface(
                color = colors.bgRaised,
                shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .border(1.dp, colors.borderStrong, RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .padding(top = 12.dp),
            ) {
                FleetMachineDetailSheetContent(
                    machine = SettingsPreviewFixtures.multiMachineFleet.machines.first(),
                    onClose = {},
                    colors = colors,
                )
            }
        }
    }
}
