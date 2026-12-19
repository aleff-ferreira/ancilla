package com.ancilla.companion.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.roundToInt

val CompanionJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
    isLenient = true
}

@Serializable
data class QrPairingPayload(
    val v: Int = 1,
    val serverId: String,
    val pairCode: String,
    val lanUrls: List<String> = emptyList(),
    val remoteUrl: String? = null,
    val certPinSha256: String? = null,
    val expiresAt: Long = 0L,
)

@Serializable
data class PairCompleteRequest(
    val pairCode: String,
    val name: String,
    val platform: String = "android",
)

@Serializable
data class PairCompleteResponse(
    val deviceId: String,
    val deviceToken: String,
    val serverId: String,
    val certPinSha256: String? = null,
    val lanUrls: List<String>? = null,
    val remoteUrl: String? = null,
)

@Serializable
data class CompanionConnectivity(
    val version: String? = null,
    val lanUrls: List<String> = emptyList(),
    val tlsPort: Int? = null,
    val certPinSha256: String? = null,
    val remoteUrl: String? = null,
    val tunnelStatus: String = "inactive",
    val tunnelMode: String? = null,
    val tunnelError: String? = null,
    val serverRole: String? = null,
    val hotspotReadyAt: Long? = null,
)

@Serializable
data class FleetGpuInfoView(
    val index: Int = 0,
    val name: String = "",
    val memoryUsedMiB: Int = 0,
    val memoryTotalMiB: Int = 0,
    val utilizationPct: Int = 0,
    val temperatureC: Int = 0,
    val powerDrawW: Double? = null,
)

@Serializable
data class FleetHardwareSummaryView(
    val hostname: String = "",
    val platform: String = "",
    val arch: String = "",
    val cpuCount: Int = 0,
    val totalMemoryMiB: Int = 0,
    val freeMemoryMiB: Int = 0,
    val gpus: List<FleetGpuInfoView> = emptyList(),
)

@Serializable
data class ResidentInstanceView(
    val instanceId: String = "",
    val modelId: String = "",
    val canonicalId: String = "",
    val aliases: List<String> = emptyList(),
    val backend: String = "llama.cpp",
    val port: Int? = null,
    val gpuIds: List<Int> = emptyList(),
    val contextLength: Int = 0,
    val requestedContextLength: Int? = null,
    val effectiveContextLength: Int? = null,
    val fitAdjusted: Boolean = false,
    val parallelSlots: Int = 1,
    val kvCacheType: String? = null,
    val estimatedVramMiB: Int = 0,
    val status: String = "ready",
    val startedAt: Long = 0L,
    val lastUsedAt: Long = 0L,
    val activeRequests: Int = 0,
    val sharedSibling: Boolean = false,
) {
    fun effectiveContext(): Int = effectiveContextLength ?: contextLength
}

@Serializable
data class LocalRuntimeModelView(
    val id: String = "",
    val canonicalId: String = "",
    val aliasFor: String? = null,
    val displayName: String = "",
    val description: String = "",
    val backend: String = "llama.cpp",
    val quantization: String? = null,
    val sizeBytes: Long = 0L,
    val contextLength: Int = 0,
    val isMoe: Boolean = false,
    val hasVision: Boolean = false,
    val hasMtp: Boolean = false,
    val supportsTools: Boolean = false,
    val isConversational: Boolean = true,
    val ready: Boolean = false,
    val resident: Boolean = false,
    val residentGpus: List<Int> = emptyList(),
    val activeRequests: Int = 0,
    val effectiveContextLength: Int? = null,
    val estimatedVramMiB: Int? = null,
)

@Serializable
data class LocalRuntimeStatusView(
    val ok: Boolean = true,
    val enabled: Boolean = true,
    val hardware: FleetHardwareSummaryView? = null,
    val models: List<LocalRuntimeModelView> = emptyList(),
    val instances: List<ResidentInstanceView> = emptyList(),
    val queueDepth: Int = 0,
    val updatedAt: Long = 0L,
    val sampledAt: Long? = null,
)

@Serializable
data class LocalRuntimeLoadRequest(
    val model: String,
    val gpuIds: List<Int>? = null,
    val contextLength: Int? = null,
    val parallelSlots: Int? = null,
    val kvCacheType: String? = null,
    val keepExisting: Boolean? = null,
)

@Serializable
data class LocalRuntimeUnloadRequest(
    val model: String? = null,
    val instanceKey: String? = null,
    val all: Boolean? = null,
)

@Serializable
data class LocalRuntimeActionResponse(
    val ok: Boolean = true,
    val unloaded: Int? = null,
    val instance: ResidentInstanceView? = null,
    val status: LocalRuntimeStatusView? = null,
)

@Serializable
data class FleetModelDetailsView(
    val displayName: String? = null,
    val description: String? = null,
    val contextLength: Int? = null,
    val canonicalId: String? = null,
    val aliasFor: String? = null,
    val hasVision: Boolean = false,
    val parallelSlots: Int? = null,
    val supportsTools: Boolean = false,
    val modelFamily: String? = null,
    val ready: Boolean = true,
    val resident: Boolean? = null,
    val residentGpus: List<Int> = emptyList(),
    val activeRequests: Int = 0,
    val effectiveContextLength: Int? = null,
    val estimatedVramMiB: Int? = null,
)

@Serializable
data class FleetModelServerView(
    val id: String = "",
    val kind: String = "",
    val label: String = "",
    val baseUrl: String = "",
    val reachable: Boolean = false,
    val models: List<String> = emptyList(),
    val modelDetails: Map<String, FleetModelDetailsView> = emptyMap(),
    val activeModel: String? = null,
    val requiresAuth: Boolean = false,
    val residentInstances: List<ResidentInstanceView> = emptyList(),
    val queueDepth: Int = 0,
)

@Serializable
data class FleetMachineView(
    val id: String = "",
    val hostname: String = "",
    val dnsName: String? = null,
    val tailscaleIp: String? = null,
    val os: String = "",
    val online: Boolean = false,
    val isSelf: Boolean = false,
    val lastSeen: String? = null,
    val ancillaUrl: String? = null,
    val studioUrl: String? = null,
    val hardware: FleetHardwareSummaryView? = null,
    val modelServers: List<FleetModelServerView> = emptyList(),
    val residentInstances: List<ResidentInstanceView> = emptyList(),
    val queueDepth: Int = 0,
)

@Serializable
data class CompanionFleetSnapshot(
    val ok: Boolean = true,
    val tailscaleInstalled: Boolean? = null,
    val tailscaleConnected: Boolean = false,
    val accountLogin: String? = null,
    val accountName: String? = null,
    val tailnet: String? = null,
    val selfMachineId: String? = null,
    val localHardware: FleetHardwareSummaryView? = null,
    val machines: List<FleetMachineView> = emptyList(),
    val residentInstances: List<ResidentInstanceView> = emptyList(),
    val queueDepth: Int = 0,
    val updatedAt: Long = 0L,
    val checkedAt: Long = 0L,
    val error: String? = null,
) {
    fun effectiveUpdatedAt(): Long = if (updatedAt > 0L) updatedAt else checkedAt
}

@Serializable
data class CompanionProviderSummary(
    val id: String = "",
    val displayName: String = "",
    val vendorName: String = "",
    val subscriptionSummary: String? = null,
    val installed: Boolean = false,
    val autoProvision: Boolean = false,
    val supportsInAppLogin: Boolean = false,
    val authState: String = "unknown",
    val authSummary: String? = null,
    val accountEmail: String? = null,
    val planTier: String? = null,
    val accountCount: Int = 0,
)

@Serializable
data class CompanionActiveDefaultProvider(
    val providerId: String = "",
    val accountLabel: String? = null,
    val modelId: String? = null,
)

@Serializable
data class CompanionProvidersResponse(
    val version: String = "",
    val providers: List<CompanionProviderSummary> = emptyList(),
    val activeDefault: CompanionActiveDefaultProvider? = null,
)

@Serializable
data class OrchestratorLeadSummary(
    val displayLabel: String = "Lead",
    val providerId: String = "api",
    val locality: String = "cloud",
)

@Serializable
data class OrchestratorExecutorSummary(
    val agentKey: String = "",
    val callsign: String = "",
    val displayLabel: String = "",
    val providerId: String = "",
    val locality: String = "cloud",
    val mode: String = "read-only",
    val hasVision: Boolean = false,
)

@Serializable
data class OrchestratorDispatchSummary(
    val dispatchId: String = "",
    val callsign: String = "",
    val displayLabel: String = "",
    val mode: String = "read-only",
    val status: String = "queued",
    val activity: String? = null,
    val toolCalls: Int = 0,
    val verdict: String? = null,
    val error: String? = null,
    val artifactId: String? = null,
    val dependsOnArtifacts: List<String> = emptyList(),
    val verifyArtifactId: String? = null,
    val abortedStale: Boolean = false,
    val outputTokens: Long = 0L,
)

@Serializable
data class OrchestratorWaveSummary(
    val wave: Int = 1,
    val kind: String = "dispatch",
    val goal: String = "",
    val dispatches: List<OrchestratorDispatchSummary> = emptyList(),
)

@Serializable
data class OrchestratorFaultLineSummary(
    val faultLineId: String = "",
    val topic: String = "",
    val opposingArtifactIds: List<String> = emptyList(),
    val severity: String = "medium",
    val status: String = "open",
    val resolutionSummary: String? = null,
)

@Serializable
data class OrchestratorClaimPoolSummary(
    val faultLines: List<OrchestratorFaultLineSummary> = emptyList(),
    val effectiveIndependentFamilies: Int = 0,
)

@Serializable
data class OrchestratorHypothesisSummary(
    val id: String = "",
    val statement: String = "",
    val status: String = "proposed",
    val supportingArtifacts: List<String> = emptyList(),
    val challengingArtifacts: List<String> = emptyList(),
)

@Serializable
data class OrchestratorSynthesisCoherenceSummary(
    val passed: Boolean = true,
    val fragmentationRiskScore: Double = 0.0,
    val unsharedEvidenceRecall: Double = 1.0,
    val unresolvedFaultLinesCount: Int = 0,
    val detectedIssues: List<String> = emptyList(),
    val repaired: Boolean = false,
)

@Serializable
data class OrchestratorRecoveryDecisionSummary(
    val epoch: Int = 1,
    val action: String = "",
    val blastRadius: Double = 0.0,
    val rationale: String = "",
    val timestamp: String = "",
)

@Serializable
data class OrchestratorConvergenceSummary(
    val score: Double = 0.0,
    val status: String = "exploring",
    val recommendation: String = "continue-exploring",
    val verificationCoverage: Double = 0.0,
    val agreementScore: Double = 0.0,
    val diversityScore: Double = 0.0,
    val certaintyScore: Double? = null,
    val missionCoverage: Double = 0.0,
    val unresolvedContradictions: Int = 0,
    val openUncertainties: Int = 0,
) {
    /**
     * Daemon `OrchestratorConvergenceMetrics.score` is on a 0..100 scale.
     * Normalize safely while still tolerating legacy fractional (0, 1) values.
     */
    fun scorePercent(): Int {
        if (!score.isFinite()) return 0
        val normalized = if (score > 0.0 && score < 1.0) score * 100.0 else score
        return normalized.roundToInt().coerceIn(0, 100)
    }
}

@Serializable
data class OrchestratorResilienceSummary(
    val stateEpoch: Int = 1,
    val activeRegime: String = "coordinated-team",
    val validUnderLatestState: Boolean = true,
    val recoveryCount: Int = 0,
    val hedgeDriftSuspended: Boolean = false,
    val recoveryDecisions: List<OrchestratorRecoveryDecisionSummary> = emptyList(),
)

@Serializable
data class OrchestratorHarborSummary(
    val stage: String = "E_strict",
    val status: String = "skipped",
    val passedTests: Int? = null,
    val executedTests: Int? = null,
    val baselineTests: Int? = null,
    val hostEscapeDetected: Boolean = false,
    val durationMs: Long = 0L,
    val tamperedPaths: List<String> = emptyList(),
)

@Serializable
data class OrchestratorBudgetSummary(
    val totalTokens: Long = 0L,
    val estimatedCostUsd: Double = 0.0,
    val maxTotalTokens: Long? = null,
    val maxCostUsd: Double? = null,
    val exceeded: Boolean = false,
)

@Serializable
data class OrchestratorRunSummary(
    val runId: String,
    val sessionId: String = "",
    val sessionTitle: String? = null,
    val status: String = "queued",
    val phase: String = "initializing",
    val prompt: String = "",
    val wave: Int = 0,
    val maxWaves: Int = 1,
    val topologyName: String = "Coordinated Team",
    val strategy: String = "adaptive",
    val lead: OrchestratorLeadSummary = OrchestratorLeadSummary(),
    val executors: List<OrchestratorExecutorSummary> = emptyList(),
    val waves: List<OrchestratorWaveSummary> = emptyList(),
    val synergiesTriggered: List<String> = emptyList(),
    val convergence: OrchestratorConvergenceSummary? = null,
    val resilience: OrchestratorResilienceSummary? = null,
    val txnMode: String? = null,
    val harborSummary: OrchestratorHarborSummary? = null,
    val budgetLedger: OrchestratorBudgetSummary? = null,
    val claimPool: OrchestratorClaimPoolSummary? = null,
    val hypotheses: List<OrchestratorHypothesisSummary> = emptyList(),
    val synthesisCoherence: OrchestratorSynthesisCoherenceSummary? = null,
    val outputTokens: Long = 0L,
    val synthesisPreview: String? = null,
    val failure: String? = null,
    val createdAt: String = "",
    val startedAt: String? = null,
    val endedAt: String? = null,
) {
    val isLive: Boolean
        get() = status.equals("running", ignoreCase = true) || status.equals("queued", ignoreCase = true)

    val isIsolatedTxn: Boolean
        get() = txnMode.equals("git-worktree", ignoreCase = true) ||
            txnMode.equals("nongit-shadow", ignoreCase = true) ||
            txnMode.equals("worktree", ignoreCase = true)

    fun txnBadgeLabel(): String? = when (txnMode?.lowercase()) {
        "git-worktree", "worktree" -> "Worktree Txn"
        "nongit-shadow" -> "Shadow Txn"
        "degraded-in-place" -> "In-Place"
        else -> null
    }
}

@Serializable
data class CompanionOrchestratorRunsResponse(
    val runs: List<OrchestratorRunSummary> = emptyList(),
)

@Serializable
data class PairedDeviceSummary(
    val deviceId: String,
    val name: String,
    val platform: String,
    val createdAt: Long,
    val lastSeenAt: Long? = null,
    val revokedAt: Long? = null,
)

@Serializable
data class MemoryItemDelta(
    val id: String,
    val assistantId: String = "default",
    val kind: String = "fact",
    val scope: Scope? = null,
    val scopeKind: String = "global",
    val scopeKey: String = "",
    val status: String = "active",
    val slot: String? = null,
    val pinned: Boolean = false,
    val text: String = "",
    val basis: String = "explicit",
    val confidence: Double = 1.0,
    val observedAt: Long = 0L,
    val validFrom: Long? = null,
    val validTo: Long? = null,
    val dueAt: Long? = null,
    val commitment: String? = null,
    val revalidateAfterMs: Long? = null,
    val lastConfirmedAt: Long = 0L,
    val supersededBy: String? = null,
    val rev: Int = 1,
    val identifiers: List<String> = emptyList(),
    val digest: String = "",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class UtteranceSyncRecord(
    val id: Long = 0L,
    val conversationId: String,
    val turn: Int,
    val role: String,
    val source: String,
    val text: String,
    val heard: String? = null,
    val interrupted: Int = 0,
    val at: Long,
    val clientTurnId: String? = null,
    val deviceId: String? = null,
    val serverSeq: Long = 0L,
    val originAt: Long? = null,
    val deletedAt: Long? = null,
)

@Serializable
data class SummaryDelta(
    val id: String = "",
    val period: String = "",
    val count: Int = 0,
    val text: String = "",
)

@Serializable
data class PendingApprovalItem(
    val id: String,
    val source: String = "authorization_hub",
    val kind: String = "tool",
    val title: String,
    val detail: String = "",
    val sessionId: String? = null,
    val approvalId: String? = null,
    val requirementId: JsonElement? = null,
    val taskId: String? = null,
    val allowChoiceId: String? = "once",
    val denyChoiceId: String? = "deny",
    val allowLabel: String = "Allow",
    val denyLabel: String = "Deny",
    val approvalHash: String? = null,
    val createdAt: Long = 0L,
    val createdTurn: Int = 0,
    val inFlightMuse: Boolean = false,
)

@Serializable
data class PendingTaskApprovalView(
    val taskId: String,
    val title: String = "",
    val status: String = "",
    val reason: String = "",
    val stepId: String? = null,
    val approvalHash: String? = null,
)

@Serializable
data class SessionApprovalView(
    val sessionId: String,
    val approvalId: String,
    val requirementId: JsonElement? = null,
    val params: JsonObject? = null,
)

@Serializable
data class ConnectorCardField(
    val name: String = "",
    val value: String = "",
)

@Serializable
data class ConnectorCardFlag(
    val code: String = "",
    val text: String = "",
)

@Serializable
data class ConnectorWriteCardView(
    val id: String,
    val taskId: String? = null,
    val connector: String = "",
    val connectorName: String = "",
    val tool: String = "",
    val what: String = "",
    val target: String? = null,
    val fields: List<ConnectorCardField> = emptyList(),
    val flags: List<ConnectorCardFlag> = emptyList(),
    val hash: String = "",
    val at: Long = 0L,
    val expiresAt: Long = 0L,
    val proposal: Boolean = false,
) {
    fun toPendingApprovalItem(): PendingApprovalItem {
        val src = if (proposal) "connector_proposal" else "connector_question"
        val mappedId = "$src:$id"
        val titleText = buildString {
            append(connectorName.ifBlank { connector }.ifBlank { "Connector" })
            append(": ")
            append(tool.ifBlank { "action" })
            if (!target.isNullOrBlank()) {
                append(" (")
                append(target)
                append(")")
            }
        }
        val prioritizedFields = fields.sortedBy { f ->
            when (f.name) {
                "estimated_cost" -> 0
                "expiration_policy" -> 1
                else -> 2
            }
        }
        val summaryParts = buildList {
            if (what.isNotBlank()) add(what)
            for (f in prioritizedFields.take(10)) {
                if (f.name.isNotBlank() && f.value.isNotBlank()) {
                    add("${f.name}=${f.value.take(160)}")
                }
            }
            for (fl in flags.take(3)) {
                if (fl.text.isNotBlank()) add("Warning: ${fl.text}")
            }
        }
        return PendingApprovalItem(
            id = mappedId,
            source = src,
            kind = if (proposal) "connector-proposal" else "connector-write",
            title = titleText,
            detail = summaryParts.joinToString("\n"),
            approvalId = id,
            taskId = taskId,
            approvalHash = hash.ifBlank { null },
            allowLabel = "Approve",
            denyLabel = "Deny",
            createdAt = at,
        )
    }
}

@Serializable
data class CompanionSyncResponse(
    val serverSeq: Long = 0L,
    val hasMore: Boolean = false,
    val sessionCursor: Long = 0L,
    val nextSessionCursor: Long? = null,
    val wipeBefore: Long = 0L,
    val wipeConversationsBefore: Long = 0L,
    val profile: AssistantProfile? = null,
    val memoryItems: List<MemoryItemDelta> = emptyList(),
    val memoryTombstones: List<String> = emptyList(),
    val deletedMemoryIds: List<String> = emptyList(),
    val tombstoneKey: String? = null,
    val userModelBlocks: List<UserModelBlock> = emptyList(),
    val goals: List<Goal> = emptyList(),
    val conversations: List<ConversationMeta> = emptyList(),
    val utterances: List<UtteranceSyncRecord> = emptyList(),
    val sessions: List<SessionSummary> = emptyList(),
    val sessionEvents: List<SessionEventDelta> = emptyList(),
    val deletedSessions: List<String> = emptyList(),
    val pendingApprovals: List<PendingApprovalItem> = emptyList(),
    val pendingTaskApprovals: List<PendingTaskApprovalView> = emptyList(),
    val sessionApprovals: List<SessionApprovalView> = emptyList(),
    val pendingConnectorApprovals: List<ConnectorWriteCardView> = emptyList(),
    val pendingConnectorProposals: List<ConnectorWriteCardView> = emptyList(),
) {
    fun effectiveSessionCursor(): Long = nextSessionCursor ?: sessionCursor

    fun allPendingApprovals(): List<PendingApprovalItem> {
        val out = LinkedHashMap<String, PendingApprovalItem>()
        for (ap in pendingApprovals) {
            out[ap.id] = ap
        }
        for (task in pendingTaskApprovals) {
            val mappedId = "task:${task.taskId}"
            if (mappedId !in out) {
                out[mappedId] = PendingApprovalItem(
                    id = mappedId,
                    source = "assistant_task",
                    kind = "task",
                    title = task.title.ifBlank { "Task ${task.taskId}" },
                    detail = task.reason,
                    taskId = task.taskId,
                    approvalHash = task.approvalHash,
                    allowLabel = "Approve",
                    denyLabel = "Cancel",
                )
            }
        }
        for (sess in sessionApprovals) {
            val mappedId = "muse:${sess.sessionId}:${sess.approvalId}"
            if (mappedId !in out) {
                out[mappedId] = sess.toPendingApprovalItem(mappedId)
            }
        }
        for (card in pendingConnectorApprovals) {
            val item = card.toPendingApprovalItem()
            if (item.id !in out) out[item.id] = item
        }
        for (prop in pendingConnectorProposals) {
            val item = prop.toPendingApprovalItem()
            if (item.id !in out) out[item.id] = item
        }
        return out.values.toList()
    }
}

private data class OfferedSessionChoice(
    val choiceId: String,
    val label: String?,
    val decision: String?,
    val scope: String?,
)

private fun JsonElement?.asNonBlankString(): String? =
    (this as? JsonPrimitive)
        ?.takeIf { it.isString }
        ?.content
        ?.trim()
        ?.takeIf { it.isNotEmpty() }

fun SessionApprovalView.toPendingApprovalItem(
    mappedId: String = "muse:$sessionId:$approvalId",
): PendingApprovalItem {
    val p = params
    val subjectEl = p?.get("subject")
    val subjectString = subjectEl.asNonBlankString()
    val subjectObj = subjectEl as? JsonObject

    val subjectKind = subjectObj?.get("kind").asNonBlankString()
    val subjectCmd = subjectObj?.get("command").asNonBlankString()
    val subjectPath = subjectObj?.get("path").asNonBlankString()
        ?: subjectObj?.get("filePath").asNonBlankString()
    val subjectHost = subjectObj?.get("host").asNonBlankString()
        ?: subjectObj?.get("url").asNonBlankString()
    val subjectTool = subjectObj?.get("toolName").asNonBlankString()
        ?: subjectObj?.get("tool").asNonBlankString()
    val subjectTitle = subjectObj?.get("title").asNonBlankString()
    val subjectDesc = subjectObj?.get("description").asNonBlankString()
        ?: subjectObj?.get("detail").asNonBlankString()

    val paramTitle = p?.get("title").asNonBlankString()
    val paramCmd = p?.get("command").asNonBlankString()
    val paramPath = p?.get("path").asNonBlankString()
    val paramUrl = p?.get("url").asNonBlankString()
    val paramTool = p?.get("toolName").asNonBlankString()
        ?: p?.get("tool").asNonBlankString()
    val paramMethod = p?.get("method").asNonBlankString()
    val paramReason = p?.get("reason").asNonBlankString()
    val paramDetail = p?.get("detail").asNonBlankString()
    val paramRawArgs = p?.get("rawArgs").asNonBlankString()

    val cmd = subjectCmd ?: paramCmd
    val path = subjectPath ?: paramPath
    val host = subjectHost ?: paramUrl
    val tool = subjectTool ?: paramTool

    val title = paramTitle
        ?: subjectTitle
        ?: subjectString
        ?: when {
            cmd != null -> "Allow command in thread"
            path != null -> if (subjectKind == "fileWrite") "Allow file write" else "Allow file access"
            host != null -> "Allow network access"
            tool != null -> "Allow $tool"
            paramMethod != null -> paramMethod
            else -> "Session approval ($approvalId)"
        }

    val rawDetail = paramReason
        ?: paramDetail
        ?: subjectDesc
        ?: cmd?.take(220)
        ?: path?.take(220)
        ?: host?.take(220)
        ?: paramRawArgs?.take(220)
        ?: subjectKind
        ?: ""
    val detail = if (rawDetail == title) "" else rawDetail

    val choicesArray = (p?.get("availableChoices") as? JsonArray)?.takeIf { it.isNotEmpty() }
        ?: (p?.get("choices") as? JsonArray)
    val offeredChoices = choicesArray?.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val cid = obj["choiceId"].asNonBlankString() ?: return@mapNotNull null
        OfferedSessionChoice(
            choiceId = cid,
            label = obj["label"].asNonBlankString(),
            decision = obj["decision"].asNonBlankString(),
            scope = obj["scope"].asNonBlankString(),
        )
    }.orEmpty()

    val allowChoice = pickSessionChoice(offeredChoices, allow = true)
    val denyChoice = pickSessionChoice(offeredChoices, allow = false)

    return PendingApprovalItem(
        id = mappedId,
        source = "muse_session",
        kind = "muse-approval",
        title = title,
        detail = detail,
        sessionId = sessionId,
        approvalId = approvalId,
        requirementId = requirementId,
        allowChoiceId = allowChoice?.choiceId ?: "once",
        denyChoiceId = denyChoice?.choiceId ?: "deny",
        allowLabel = allowChoice?.label ?: "Allow",
        denyLabel = denyChoice?.label ?: "Deny",
    )
}

private fun pickSessionChoice(
    choices: List<OfferedSessionChoice>,
    allow: Boolean,
): OfferedSessionChoice? {
    if (choices.isEmpty()) return null
    val byDecision = choices.filter { c ->
        val d = c.decision?.lowercase() ?: return@filter false
        if (allow) {
            d.startsWith("approved") || d == "allow"
        } else {
            d.startsWith("denied") || d == "deny" || d.startsWith("reject") || d.startsWith("cancel")
        }
    }
    if (byDecision.isNotEmpty()) {
        return byDecision.firstOrNull { it.scope.equals("once", ignoreCase = true) }
            ?: byDecision.firstOrNull { it.scope.equals("session", ignoreCase = true) }
            ?: byDecision.first()
    }
    return if (allow) {
        choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id == "once" || id == "allow_once"
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            (id.startsWith("allow") || id.startsWith("approve")) &&
                (it.scope.equals("once", ignoreCase = true) || id.contains("once"))
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id.startsWith("allow") || id.startsWith("approve")
        } ?: choices.firstOrNull {
            val lbl = it.label?.lowercase().orEmpty()
            lbl.startsWith("allow") || lbl.startsWith("approve")
        }
    } else {
        choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id == "deny" || id == "deny_once"
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            (id.startsWith("deny") || id.startsWith("reject") || id.startsWith("cancel")) &&
                (it.scope.equals("once", ignoreCase = true) || id.contains("once"))
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id.startsWith("deny") || id.startsWith("reject") || id.startsWith("cancel")
        } ?: choices.firstOrNull {
            val lbl = it.label?.lowercase().orEmpty()
            lbl.startsWith("deny") || lbl.startsWith("reject") || lbl.startsWith("cancel")
        }
    }
}

@Serializable
data class SyncTurnInput(
    val clientTurnId: String,
    val conversationId: String,
    val project: String? = null,
    val title: String? = null,
    val museSessionId: String? = null,
    val parentServerSeq: Long = 0L,
    val originAt: Long,
    val userText: String,
    val assistantText: String,
    val heard: String? = null,
    val interrupted: Boolean = false,
)

@Serializable
data class SyncTurnsRequest(
    val deviceId: String,
    val turns: List<SyncTurnInput>,
)

@Serializable
data class SyncTurnsCommitted(
    val clientTurnId: String,
    val conversationId: String,
    val serverSeq: Long,
    val turnNumbers: List<Int> = emptyList(),
    val deduplicated: Boolean = false,
    val skipped: String? = null,
)

@Serializable
data class SyncTurnsResponse(
    val ok: Boolean = true,
    val serverSeq: Long = 0L,
    val committed: List<SyncTurnsCommitted> = emptyList(),
)

@Serializable
data class ConversationTurnRequest(
    val text: String,
    val deviceId: String,
    val clientTurnId: String,
    val source: String = "text",
    val project: String? = null,
    val museSessionId: String? = null,
    val activeSessionId: String? = null,
    val createIfMissing: Boolean = true,
    val title: String? = null,
)

@Serializable
data class ConnectedTurnUtterance(
    val id: Long = 0L,
    val turn: Int = 0,
    val text: String = "",
    val serverSeq: Long = 0L,
)

@Serializable
data class ConversationTurnResponse(
    val ok: Boolean = true,
    val conversationId: String,
    val serverSeq: Long = 0L,
    val replyText: String = "",
    val turn: Int = 0,
    val assistantUtterance: ConnectedTurnUtterance? = null,
    val toolsRan: List<String> = emptyList(),
    val pendingApprovals: List<PendingApprovalItem> = emptyList(),
    val deduplicated: Boolean = false,
) {
    fun effectiveReplyText(): String = replyText.ifBlank { assistantUtterance?.text.orEmpty() }
}

@Serializable
data class ApprovalsDecideRequest(
    val sessionId: String,
    val approvalId: String,
    val requirementId: JsonElement,
    val choiceId: String,
    val feedback: String? = null,
)

@Serializable
data class CompanionApprovalDecideRequest(
    val allow: Boolean,
)

@Serializable
data class AssistantTaskApproveRequest(
    val action: String = "approve",
    val note: String? = null,
    val approvalHash: String? = null,
)

@Serializable
data class ConnectorWriteAnswerRequest(
    val answer: String,
)

@Serializable
data class SseEnvelope(
    val type: String,
    val version: String? = null,
    val sessionId: String? = null,
    val taskId: String? = null,
    val deviceId: String? = null,
    val status: JsonElement? = null,
    val fleetInvalidated: Boolean? = null,
    val approval: PendingApprovalItem? = null,
    val current: PendingApprovalItem? = null,
    val pending: List<PendingApprovalItem>? = null,
    val conversationId: String? = null,
    val turn: Int? = null,
    val role: String? = null,
    val serverSeq: Long? = null,
    val source: String? = null,
    val run: JsonObject? = null,
)

data class SseReductionResult(
    val pendingApprovals: List<PendingApprovalItem>,
    val shouldSync: Boolean,
    val shouldRefreshProviders: Boolean = false,
    val shouldRefreshLocalRuntime: Boolean = false,
    val shouldRefreshFleet: Boolean = false,
    val localRuntimeStatusUpdate: LocalRuntimeStatusView? = null,
    val orchestratorRunUpdate: OrchestratorRunSummary? = null,
    val hotspotReady: Boolean = false,
    val revokedDeviceId: String? = null,
)

object OrchestratorRunNormalizer {
    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }

    private fun JsonObject.int(key: String): Int? =
        (this[key] as? JsonPrimitive)?.content?.toIntOrNull()

    private fun JsonObject.long(key: String): Long? =
        (this[key] as? JsonPrimitive)?.content?.toLongOrNull()

    private fun JsonObject.double(key: String): Double? =
        (this[key] as? JsonPrimitive)?.content?.toDoubleOrNull()

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.content?.toBooleanStrictOrNull()

    private fun sanitizeFraction(value: Double?): Double =
        value?.takeIf { it.isFinite() }?.coerceIn(0.0, 1.0) ?: 0.0

    private fun sanitizeNullableFraction(value: Double?): Double? =
        value?.takeIf { it.isFinite() }?.coerceIn(0.0, 1.0)

    private fun sanitizeScore(value: Double?): Double =
        value?.takeIf { it.isFinite() }?.coerceIn(0.0, 100.0) ?: 0.0

    private fun sanitizeNonNegativeDouble(value: Double?): Double =
        value?.takeIf { it.isFinite() }?.coerceAtLeast(0.0) ?: 0.0

    private fun sanitizeNullableNonNegativeDouble(value: Double?): Double? =
        value?.takeIf { it.isFinite() }?.coerceAtLeast(0.0)

    fun fromSseJson(obj: JsonObject, fallbackSessionId: String? = null): OrchestratorRunSummary? {
        val runId = obj.str("runId") ?: return null
        val blueprint = obj["blueprint"] as? JsonObject
        val config = obj["config"] as? JsonObject
        val leadObj = (obj["lead"] as? JsonObject) ?: (blueprint?.get("orchestrator") as? JsonObject)
        val lead = OrchestratorLeadSummary(
            displayLabel = leadObj?.str("displayLabel")
                ?: (config?.get("orchestrator") as? JsonObject)?.str("modelId")
                ?: "Lead",
            providerId = leadObj?.str("providerId")
                ?: (config?.get("orchestrator") as? JsonObject)?.str("providerId")
                ?: "api",
            locality = leadObj?.str("locality") ?: "cloud",
        )

        val execArray = (obj["executors"] as? JsonArray) ?: (blueprint?.get("executors") as? JsonArray)
        val executors = execArray?.mapNotNull { el ->
            val ex = el as? JsonObject ?: return@mapNotNull null
            val profile = ex["profile"] as? JsonObject
            OrchestratorExecutorSummary(
                agentKey = ex.str("agentKey").orEmpty(),
                callsign = ex.str("callsign") ?: ex.str("agentKey").orEmpty(),
                displayLabel = ex.str("displayLabel") ?: ex.str("modelId").orEmpty(),
                providerId = ex.str("providerId").orEmpty(),
                locality = ex.str("locality") ?: "cloud",
                mode = ex.str("mode") ?: ex.str("executionMode") ?: "read-only",
                hasVision = ex.bool("hasVision") ?: profile?.bool("hasVision") ?: false,
            )
        }.orEmpty()

        val verdictsByDispatch = HashMap<String, String>()
        val artifactIdByDispatch = HashMap<String, String>()
        (obj["blackboard"] as? JsonArray)?.forEach { el ->
            val art = el as? JsonObject ?: return@forEach
            val did = art.str("dispatchId")
            val verdict = art.str("verdict")
            val artId = art.str("artifactId")
            if (did != null && verdict != null) {
                verdictsByDispatch[did] = verdict
            }
            if (did != null && artId != null) {
                artifactIdByDispatch[did] = artId
            }
        }

        val waves = (obj["waves"] as? JsonArray)?.mapNotNull { wEl ->
            val w = wEl as? JsonObject ?: return@mapNotNull null
            val dispatches = (w["dispatches"] as? JsonArray)?.mapNotNull { dEl ->
                val d = dEl as? JsonObject ?: return@mapNotNull null
                val did = d.str("dispatchId").orEmpty()
                val usageObj = d["usage"] as? JsonObject
                val outTok = (d.long("outputTokens") ?: usageObj?.long("outputTokens") ?: 0L).coerceAtLeast(0L)
                val deps = (d["dependsOnArtifacts"] as? JsonArray)
                    ?.mapNotNull { it.asNonBlankString() }
                    .orEmpty()
                OrchestratorDispatchSummary(
                    dispatchId = did,
                    callsign = d.str("callsign") ?: d.str("agentKey").orEmpty(),
                    displayLabel = d.str("displayLabel") ?: d.str("modelId").orEmpty(),
                    mode = d.str("mode") ?: "read-only",
                    status = d.str("status") ?: "queued",
                    activity = d.str("activity")?.take(180),
                    toolCalls = (d.int("toolCalls") ?: 0).coerceAtLeast(0),
                    verdict = d.str("verdict") ?: verdictsByDispatch[did],
                    error = d.str("error")?.take(200),
                    artifactId = d.str("artifactId") ?: artifactIdByDispatch[did],
                    dependsOnArtifacts = deps,
                    verifyArtifactId = d.str("verifyArtifactId"),
                    abortedStale = d.bool("abortedStale") ?: false,
                    outputTokens = outTok,
                )
            }.orEmpty()
            OrchestratorWaveSummary(
                wave = (w.int("wave") ?: 1).coerceAtLeast(1),
                kind = w.str("kind") ?: "dispatch",
                goal = w.str("goal").orEmpty().take(200),
                dispatches = dispatches,
            )
        }.orEmpty()

        val synergies = (obj["synergiesTriggered"] as? JsonArray)
            ?.mapNotNull { it.asNonBlankString() }
            ?.take(12)
            .orEmpty()

        val convObj = obj["convergence"] as? JsonObject
        val convergence = convObj?.let {
            OrchestratorConvergenceSummary(
                score = sanitizeScore(it.double("score")),
                status = it.str("status") ?: "exploring",
                recommendation = it.str("recommendation") ?: "continue-exploring",
                verificationCoverage = sanitizeFraction(it.double("verificationCoverage")),
                agreementScore = sanitizeFraction(it.double("agreementScore")),
                diversityScore = sanitizeFraction(it.double("diversityScore")),
                certaintyScore = sanitizeNullableFraction(it.double("certaintyScore")),
                missionCoverage = sanitizeFraction(it.double("missionCoverage")),
                unresolvedContradictions = (it.int("unresolvedContradictions") ?: 0).coerceAtLeast(0),
                openUncertainties = (it.int("openUncertainties") ?: 0).coerceAtLeast(0),
            )
        }

        val resObj = obj["resilience"] as? JsonObject
        val resilience = resObj?.let {
            val recoveryDecisions = (it["recoveryDecisions"] as? JsonArray)?.mapNotNull { rEl ->
                val rec = rEl as? JsonObject ?: return@mapNotNull null
                OrchestratorRecoveryDecisionSummary(
                    epoch = (rec.int("epoch") ?: 1).coerceAtLeast(1),
                    action = rec.str("action") ?: rec.str("id").orEmpty(),
                    blastRadius = sanitizeNullableNonNegativeDouble(rec.double("blastRadius")) ?: 0.0,
                    rationale = rec.str("rationale").orEmpty().take(200),
                    timestamp = rec.str("timestamp").orEmpty(),
                )
            }.orEmpty()
            val recoveryCount = (it.int("recoveryCount")
                ?: (it["recoveryDecisions"] as? JsonArray)?.size
                ?: 0).coerceAtLeast(0)
            OrchestratorResilienceSummary(
                stateEpoch = (it.int("stateEpoch") ?: 1).coerceAtLeast(1),
                activeRegime = it.str("activeRegime") ?: "coordinated-team",
                validUnderLatestState = it.bool("validUnderLatestState") ?: true,
                recoveryCount = recoveryCount,
                hedgeDriftSuspended = it.bool("hedgeDriftSuspended") ?: false,
                recoveryDecisions = recoveryDecisions,
            )
        }

        val harborObj = obj["harborSummary"] as? JsonObject
        val harbor = harborObj?.let {
            val tampered = (it["tamperedPaths"] as? JsonArray)
                ?.mapNotNull { p -> p.asNonBlankString() }
                ?.take(32)
                .orEmpty()
            OrchestratorHarborSummary(
                stage = it.str("stage") ?: "E_strict",
                status = it.str("status") ?: "skipped",
                passedTests = it.int("passedTests")?.coerceAtLeast(0),
                executedTests = it.int("executedTests")?.coerceAtLeast(0),
                baselineTests = it.int("baselineTests")?.coerceAtLeast(0),
                hostEscapeDetected = it.bool("hostEscapeDetected") ?: false,
                durationMs = (it.long("durationMs") ?: 0L).coerceAtLeast(0L),
                tamperedPaths = tampered,
            )
        }

        val budgetObj = obj["budgetLedger"] as? JsonObject
        val budget = budgetObj?.let {
            OrchestratorBudgetSummary(
                totalTokens = (it.long("totalTokens") ?: 0L).coerceAtLeast(0L),
                estimatedCostUsd = sanitizeNonNegativeDouble(it.double("estimatedCostUsd")),
                maxTotalTokens = it.long("maxTotalTokens")?.coerceAtLeast(0L),
                maxCostUsd = sanitizeNullableNonNegativeDouble(it.double("maxCostUsd")),
                exceeded = it.bool("exceeded") ?: false,
            )
        }

        val claimPoolObj = obj["claimPool"] as? JsonObject
        val claimPool = claimPoolObj?.let { cp ->
            val faultLines = (cp["faultLines"] as? JsonArray)?.mapNotNull { fEl ->
                val fl = fEl as? JsonObject ?: return@mapNotNull null
                OrchestratorFaultLineSummary(
                    faultLineId = fl.str("faultLineId").orEmpty(),
                    topic = fl.str("topic") ?: fl.str("claim").orEmpty(),
                    opposingArtifactIds = (fl["opposingArtifactIds"] as? JsonArray)
                        ?.mapNotNull { it.asNonBlankString() }
                        .orEmpty(),
                    severity = fl.str("severity") ?: "medium",
                    status = fl.str("status") ?: "open",
                    resolutionSummary = fl.str("resolutionSummary")?.take(200),
                )
            }.orEmpty()
            OrchestratorClaimPoolSummary(
                faultLines = faultLines,
                effectiveIndependentFamilies = (cp.int("effectiveIndependentFamilies") ?: 0).coerceAtLeast(0),
            )
        }

        val hypotheses = (obj["hypotheses"] as? JsonArray)?.mapNotNull { hEl ->
            val h = hEl as? JsonObject ?: return@mapNotNull null
            val stmt = (h.str("statement") ?: h.str("claim")).orEmpty()
            OrchestratorHypothesisSummary(
                id = h.str("id").orEmpty(),
                statement = stmt.take(240),
                status = h.str("status") ?: "proposed",
                supportingArtifacts = (h["supportingArtifacts"] as? JsonArray)
                    ?.mapNotNull { it.asNonBlankString() }
                    .orEmpty(),
                challengingArtifacts = (h["challengingArtifacts"] as? JsonArray)
                    ?.mapNotNull { it.asNonBlankString() }
                    .orEmpty(),
            )
        }.orEmpty()

        val cohObj = obj["synthesisCoherence"] as? JsonObject
        val synthesisCoherence = cohObj?.let { coh ->
            OrchestratorSynthesisCoherenceSummary(
                passed = coh.bool("passed") ?: true,
                fragmentationRiskScore = sanitizeFraction(coh.double("fragmentationRiskScore")),
                unsharedEvidenceRecall = sanitizeFraction(coh.double("unsharedEvidenceRecall") ?: 1.0),
                unresolvedFaultLinesCount = (coh.int("unresolvedFaultLinesCount") ?: 0).coerceAtLeast(0),
                detectedIssues = (coh["detectedIssues"] as? JsonArray)
                    ?.mapNotNull { it.asNonBlankString()?.take(200) }
                    ?.take(12)
                    .orEmpty(),
                repaired = coh.bool("repaired") ?: false,
            )
        }

        val runUsageObj = obj["usage"] as? JsonObject
        val runOutputTokens = (obj.long("outputTokens") ?: runUsageObj?.long("outputTokens") ?: 0L).coerceAtLeast(0L)

        return OrchestratorRunSummary(
            runId = runId,
            sessionId = obj.str("sessionId") ?: fallbackSessionId.orEmpty(),
            sessionTitle = obj.str("sessionTitle"),
            status = obj.str("status") ?: "queued",
            phase = obj.str("phase") ?: "initializing",
            prompt = obj.str("prompt").orEmpty().take(400),
            wave = (obj.int("wave") ?: 0).coerceAtLeast(0),
            maxWaves = (obj.int("maxWaves") ?: 1).coerceAtLeast(1),
            topologyName = obj.str("topologyName") ?: blueprint?.str("topologyName") ?: "Coordinated Team",
            strategy = obj.str("strategy") ?: config?.str("strategy") ?: "adaptive",
            lead = lead,
            executors = executors,
            waves = waves,
            synergiesTriggered = synergies,
            convergence = convergence,
            resilience = resilience,
            txnMode = obj.str("txnMode"),
            harborSummary = harbor,
            budgetLedger = budget,
            claimPool = claimPool,
            hypotheses = hypotheses,
            synthesisCoherence = synthesisCoherence,
            outputTokens = runOutputTokens,
            synthesisPreview = (obj.str("synthesisPreview") ?: obj.str("synthesis"))?.take(600),
            failure = obj.str("failure")?.take(300),
            createdAt = obj.str("createdAt").orEmpty(),
            startedAt = obj.str("startedAt"),
            endedAt = obj.str("endedAt"),
        )
    }
}

object CompanionSseReducer {
    fun reduce(
        existingApprovals: List<PendingApprovalItem>,
        envelope: SseEnvelope,
    ): SseReductionResult = when (envelope.type) {
        "approval" -> {
            val ap = envelope.approval
            val updated = if (ap != null) {
                existingApprovals.filterNot { it.id == ap.id } + ap
            } else {
                existingApprovals
            }
            SseReductionResult(pendingApprovals = updated, shouldSync = false)
        }

        "companion-approval" -> {
            val incomingPending = envelope.pending
            val updated = if (incomingPending != null) {
                val normalized = incomingPending.map { it.copy(source = "authorization_hub") }
                existingApprovals.filterNot { it.source == "authorization_hub" } + normalized
            } else {
                val current = envelope.current?.copy(source = "authorization_hub")
                if (current != null) {
                    existingApprovals.filterNot { it.id == current.id } + current
                } else {
                    existingApprovals
                }
            }
            SseReductionResult(pendingApprovals = updated, shouldSync = false)
        }

        "orchestrator-run" -> {
            val parsedRun = envelope.run?.let {
                OrchestratorRunNormalizer.fromSseJson(it, fallbackSessionId = envelope.sessionId)
            }
            SseReductionResult(
                pendingApprovals = existingApprovals,
                shouldSync = false,
                orchestratorRunUpdate = parsedRun,
            )
        }

        "companion-hotspot-ready" -> {
            SseReductionResult(
                pendingApprovals = existingApprovals,
                shouldSync = true,
                hotspotReady = true,
            )
        }

        "companion-device-revoked" -> {
            SseReductionResult(
                pendingApprovals = existingApprovals,
                shouldSync = false,
                revokedDeviceId = envelope.deviceId,
            )
        }

        "providers-changed", "login-completed" -> {
            SseReductionResult(
                pendingApprovals = existingApprovals,
                shouldSync = false,
                shouldRefreshProviders = true,
            )
        }

        "local-runtime-changed" -> {
            val statusObj = envelope.status as? JsonObject
            val hasCompleteSnapshot = statusObj != null &&
                statusObj.containsKey("models") &&
                statusObj.containsKey("hardware") &&
                statusObj.containsKey("instances")
            val parsedRuntime = if (hasCompleteSnapshot) {
                runCatching {
                    CompanionJson.decodeFromJsonElement(LocalRuntimeStatusView.serializer(), statusObj)
                }.getOrNull()
            } else {
                null
            }
            SseReductionResult(
                pendingApprovals = existingApprovals,
                shouldSync = false,
                shouldRefreshLocalRuntime = parsedRuntime == null,
                shouldRefreshFleet = envelope.fleetInvalidated != false,
                localRuntimeStatusUpdate = parsedRuntime,
            )
        }

        "companion-turn", "session-status", "sessions-changed", "assistant" -> {
            SseReductionResult(pendingApprovals = existingApprovals, shouldSync = true)
        }

        else -> {
            SseReductionResult(pendingApprovals = existingApprovals, shouldSync = false)
        }
    }
}
